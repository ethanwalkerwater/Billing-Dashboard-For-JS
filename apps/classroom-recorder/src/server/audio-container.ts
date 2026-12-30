/**
 * 音频容器有界嗅探（纯函数、无 Node 专属 API，前后端共用）。
 * - MP4 / M4A / 3GP：顶层 Box 跳跃遍历（上限 32 跳，按 size 直接跳过 mdat 定位尾置 moov），
 *   并在 moov 内有界解析 trak -> mdia -> hdlr('soun') + minf -> stbl -> stsd，拒绝纯视频与畸形长度。
 * - OGG：校验 OggS 头并在前 64 KiB 内包含 OpusHead。
 * - MP3：允许无 ID3 头的合法 MPEG 帧同步（0xFF 0xE0 掩码）。
 */

export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

export type SniffResult =
  | { ok: true; container: 'mp4' | 'mp3' | 'wav' | 'aac' | 'ogg-opus' | 'flac' | 'amr' | '3gp' }
  | { ok: false; code: 'INVALID_CONTAINER' | 'UNSUPPORTED_FORMAT'; message: string };

export const SUPPORTED_AUDIO_EXTS = new Set([
  'm4a',
  'mp3',
  'wav',
  'aac',
  'ogg',
  'flac',
  'amr',
  'mp4',
  '3gp',
]);

const MAX_READ_OPS = 64;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_TOP_BOX_HOPS = 32;
const MAX_SUB_BOX_HOPS = 64;
const MAX_MOOV_SINGLE_READ = 2 * 1024 * 1024; // 2 MiB
const MAX_SCAN_BYTES = 65536;

function ascii(buf: Uint8Array, start: number, len: number): string {
  if (start < 0 || start + len > buf.length) return '';
  let out = '';
  for (let i = 0; i < len; i++) out += String.fromCharCode(buf[start + i]);
  return out;
}

function u32be(buf: Uint8Array, off: number): number {
  return (
    ((buf[off] << 24) >>> 0) +
    ((buf[off + 1] << 16) >>> 0) +
    ((buf[off + 2] << 8) >>> 0) +
    (buf[off + 3] >>> 0)
  );
}

function u64be(buf: Uint8Array, off: number): number {
  const hi = u32be(buf, off);
  const lo = u32be(buf, off + 4);
  if (hi > 0x001fffff) return Number.POSITIVE_INFINITY; // exceeds safe integer
  return hi * 4294967296 + lo;
}

interface BoxHeader {
  type: string;
  offset: number;
  headerSize: number;
  boxSize: number;
}

function parseBoxHeader(buf: Uint8Array, relOff: number, absOff: number, limitEnd: number): BoxHeader | null {
  if (relOff + 8 > buf.length) return null;
  const size32 = u32be(buf, relOff);
  const type = ascii(buf, relOff + 4, 4);
  if (!/^[\x20-\x7e]{4}$/.test(type)) return null;

  let headerSize = 8;
  let boxSize = size32;
  if (size32 === 1) {
    if (relOff + 16 > buf.length) return null;
    headerSize = 16;
    boxSize = u64be(buf, relOff + 8);
  } else if (size32 === 0) {
    return null;
  }

  if (!Number.isFinite(boxSize) || boxSize < headerSize) return null;
  if (absOff + boxSize > limitEnd) return null;
  return { type, offset: absOff, headerSize, boxSize };
}

function parseBufferChildren(buf: Uint8Array, start: number, end: number): Array<{ type: string; payloadStart: number; payloadEnd: number }> | null {
  const boxes: Array<{ type: string; payloadStart: number; payloadEnd: number }> = [];
  let pos = start;
  let hops = 0;
  while (pos < end) {
    if (++hops > MAX_SUB_BOX_HOPS) break;
    if (pos + 8 > end) return null;
    const size32 = u32be(buf, pos);
    const type = ascii(buf, pos + 4, 4);
    if (!/^[\x20-\x7e]{4}$/.test(type)) return null;
    let headerSize = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (pos + 16 > end) return null;
      headerSize = 16;
      boxSize = u64be(buf, pos + 8);
    } else if (size32 === 0) {
      return null;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize || pos + boxSize > end) return null;
    boxes.push({ type, payloadStart: pos + headerSize, payloadEnd: pos + boxSize });
    pos += boxSize;
  }
  return boxes;
}

function inspectTrakInBuffer(buf: Uint8Array, start: number, end: number): { handler: string; hasValidStsd: boolean } {
  const trakChildren = parseBufferChildren(buf, start, end);
  if (!trakChildren) return { handler: '', hasValidStsd: false };
  const mdia = trakChildren.find((b) => b.type === 'mdia');
  if (!mdia) return { handler: '', hasValidStsd: false };
  const mdiaChildren = parseBufferChildren(buf, mdia.payloadStart, mdia.payloadEnd);
  if (!mdiaChildren) return { handler: '', hasValidStsd: false };

  let handler = '';
  const hdlr = mdiaChildren.find((b) => b.type === 'hdlr');
  if (hdlr && hdlr.payloadStart + 12 <= hdlr.payloadEnd) {
    // FullBox: version(1) + flags(3) + pre_defined(4) + handler_type(4)
    handler = ascii(buf, hdlr.payloadStart + 8, 4);
  }

  let hasValidStsd = false;
  const minf = mdiaChildren.find((b) => b.type === 'minf');
  if (minf) {
    const minfChildren = parseBufferChildren(buf, minf.payloadStart, minf.payloadEnd);
    const stbl = minfChildren?.find((b) => b.type === 'stbl');
    if (stbl) {
      const stblChildren = parseBufferChildren(buf, stbl.payloadStart, stbl.payloadEnd);
      const stsd = stblChildren?.find((b) => b.type === 'stsd');
      if (stsd && stsd.payloadStart + 16 <= stsd.payloadEnd) {
        // FullBox: version(1) + flags(3) + entry_count(4) + first entry header(8)
        const entryCount = u32be(buf, stsd.payloadStart + 4);
        const firstEntrySize = u32be(buf, stsd.payloadStart + 8);
        if (entryCount >= 1 && firstEntrySize >= 8 && stsd.payloadStart + 8 + firstEntrySize <= stsd.payloadEnd) {
          hasValidStsd = true;
        }
      }
    }
  }
  return { handler, hasValidStsd };
}

async function inspectTrakByRange(
  read: ReadRange,
  start: number,
  end: number,
): Promise<{ handler: string; hasValidStsd: boolean }> {
  // Walk trak -> mdia -> (hdlr, minf -> stbl -> stsd) via bounded range reads (when moov > 2 MiB)
  const findChild = async (parentStart: number, parentEnd: number, targetType: string): Promise<BoxHeader | null> => {
    let pos = parentStart;
    let hops = 0;
    while (pos < parentEnd && hops < MAX_SUB_BOX_HOPS) {
      hops++;
      const hdrBytes = await read(pos, Math.min(16, parentEnd - pos));
      const box = parseBoxHeader(hdrBytes, 0, pos, parentEnd);
      if (!box) return null;
      if (box.type === targetType) return box;
      pos += box.boxSize;
    }
    return null;
  };

  const mdia = await findChild(start, end, 'mdia');
  if (!mdia) return { handler: '', hasValidStsd: false };
  const mdiaStart = mdia.offset + mdia.headerSize;
  const mdiaEnd = mdia.offset + mdia.boxSize;

  let handler = '';
  const hdlr = await findChild(mdiaStart, mdiaEnd, 'hdlr');
  if (hdlr && hdlr.boxSize - hdlr.headerSize >= 12) {
    const hdlrData = await read(hdlr.offset + hdlr.headerSize, 12);
    handler = ascii(hdlrData, 8, 4);
  }

  let hasValidStsd = false;
  const minf = await findChild(mdiaStart, mdiaEnd, 'minf');
  if (minf) {
    const stbl = await findChild(minf.offset + minf.headerSize, minf.offset + minf.boxSize, 'stbl');
    if (stbl) {
      const stsd = await findChild(stbl.offset + stbl.headerSize, stbl.offset + stbl.boxSize, 'stsd');
      if (stsd && stsd.boxSize - stsd.headerSize >= 16) {
        const stsdData = await read(stsd.offset + stsd.headerSize, 16);
        const entryCount = u32be(stsdData, 4);
        const firstEntrySize = u32be(stsdData, 8);
        if (entryCount >= 1 && firstEntrySize >= 8 && 8 + firstEntrySize <= stsd.boxSize - stsd.headerSize) {
          hasValidStsd = true;
        }
      }
    }
  }
  return { handler, hasValidStsd };
}

async function sniffMp4(read: ReadRange, size: number, ext: string): Promise<SniffResult> {
  let offset = 0;
  let hops = 0;
  let sawFtyp = false;
  let isQuickTimeOnly = false;
  let foundSoun = false;
  let foundVide = false;

  while (offset < size && hops < MAX_TOP_BOX_HOPS) {
    hops++;
    const hdrLen = Math.min(16, size - offset);
    if (hdrLen < 8) {
      return {
        ok: false,
        code: 'INVALID_CONTAINER',
        message: '文件头部不完整或已损坏，请换 M4A / MP3 再试',
      };
    }
    const hdrBytes = await read(offset, hdrLen);
    const box = parseBoxHeader(hdrBytes, 0, offset, size);
    if (!box) {
      return {
        ok: false,
        code: 'INVALID_CONTAINER',
        message: '文件结构异常或已损坏，请换 M4A / MP3 再试',
      };
    }

    if (box.type === 'ftyp') {
      sawFtyp = true;
      const ftypLen = Math.min(64, box.boxSize - box.headerSize);
      if (ftypLen >= 4) {
        const ftypPayload = await read(box.offset + box.headerSize, ftypLen);
        const major = ascii(ftypPayload, 0, 4);
        const brands: string[] = [major];
        for (let i = 8; i + 4 <= ftypPayload.length; i += 4) {
          brands.push(ascii(ftypPayload, i, 4));
        }
        const hasMp4Brand = brands.some((b) =>
          b.startsWith('M4A') ||
          b.startsWith('M4B') ||
          b.startsWith('mp4') ||
          b.startsWith('iso') ||
          b.startsWith('3gp') ||
          b.startsWith('3g2') ||
          b === 'avc1' ||
          b === 'dash',
        );
        if (major === 'qt  ' && !hasMp4Brand) {
          isQuickTimeOnly = true;
        }
      }
    } else if (box.type === 'moov') {
      const payloadStart = box.offset + box.headerSize;
      const payloadLen = box.boxSize - box.headerSize;
      if (!payloadLen) break;
      if (payloadLen <= MAX_MOOV_SINGLE_READ) {
        const moovBuf = await read(payloadStart, payloadLen);
        const children = parseBufferChildren(moovBuf, 0, moovBuf.length);
        if (!children) {
          return {
            ok: false,
            code: 'INVALID_CONTAINER',
            message: '这个文件结构损坏，无法读取音轨，请换 M4A / MP3 再试',
          };
        }
        for (const child of children) {
          if (child.type !== 'trak') continue;
          const { handler, hasValidStsd } = inspectTrakInBuffer(moovBuf, child.payloadStart, child.payloadEnd);
          if (handler === 'soun' && hasValidStsd) { foundSoun = true; break; }
          else if (handler === 'vide') foundVide = true;
        }
      } else {
        // Oversized moov (> 2 MiB): walk trak boxes with bounded range reads
        let pos = payloadStart;
        const moovEnd = payloadStart + payloadLen;
        let subHops = 0;
        while (pos < moovEnd && subHops < MAX_SUB_BOX_HOPS) {
          subHops++;
          const childHdr = await read(pos, Math.min(16, moovEnd - pos));
          const child = parseBoxHeader(childHdr, 0, pos, moovEnd);
          if (!child) {
            return {
              ok: false,
              code: 'INVALID_CONTAINER',
              message: '这个文件结构损坏，无法读取音轨，请换 M4A / MP3 再试',
            };
          }
          if (child.type === 'trak') {
            const { handler, hasValidStsd } = await inspectTrakByRange(
              read,
              child.offset + child.headerSize,
              child.offset + child.boxSize,
            );
            if (handler === 'soun' && hasValidStsd) { foundSoun = true; break; }
            else if (handler === 'vide') foundVide = true;
          }
          pos += child.boxSize;
        }
      }
      break;
    }

    offset += box.boxSize;
  }

  if (isQuickTimeOnly) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT',
      message: '暂不支持 QuickTime (.mov) 格式，请先导出为 M4A 或 MP3 再上传',
    };
  }
  if (!sawFtyp) {
    return {
      ok: false,
      code: 'INVALID_CONTAINER',
      message: '这个文件不是有效的 M4A / MP4 音频，请换 M4A / MP3 再试',
    };
  }
  if (!foundSoun) {
    return {
      ok: false,
      code: 'INVALID_CONTAINER',
      message: foundVide
        ? '这个文件里只有视频画面、没有找到音轨（可能是无声录屏）。请换 M4A / MP3 再试'
        : '这个文件里没有找到可识别的音轨（可能是纯视频、录屏或文件损坏）。请换 M4A / MP3 再试',
    };
  }

  return { ok: true, container: ext === '3gp' ? '3gp' : 'mp4' };
}

function hasValidMp3Sync(buf: Uint8Array, start = 0): boolean {
  for (let i = start; i + 3 < buf.length; i++) {
    if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) {
      const version = (buf[i + 1] >> 3) & 0x03;
      const layer = (buf[i + 1] >> 1) & 0x03;
      const bitrateIdx = (buf[i + 2] >> 4) & 0x0f;
      const sampleRateIdx = (buf[i + 2] >> 2) & 0x03;
      if (version !== 1 && layer !== 0 && bitrateIdx !== 0 && bitrateIdx !== 0x0f && sampleRateIdx !== 0x03) {
        return true;
      }
    }
  }
  return false;
}

function id3v2TagSize(buf: Uint8Array): number {
  if (buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return 0; // "ID3"
  if ((buf[6] & 0x80) || (buf[7] & 0x80) || (buf[8] & 0x80) || (buf[9] & 0x80)) return 0;
  const tagBody =
    ((buf[6] & 0x7f) << 21) |
    ((buf[7] & 0x7f) << 14) |
    ((buf[8] & 0x7f) << 7) |
    (buf[9] & 0x7f);
  const footer = (buf[5] & 0x10) ? 10 : 0;
  return 10 + tagBody + footer;
}

async function sniffMp3(read: ReadRange, size: number): Promise<SniffResult> {
  const head = await read(0, Math.min(MAX_SCAN_BYTES, size));
  const tagEnd = id3v2TagSize(head);
  if (tagEnd > 0) {
    if (tagEnd >= size) {
      return { ok: false, code: 'INVALID_CONTAINER', message: '这个 MP3 文件只有标签、没有音频数据，请换文件再试' };
    }
    if (tagEnd + 4 <= head.length && hasValidMp3Sync(head, tagEnd)) {
      return { ok: true, container: 'mp3' };
    }
    const afterTag = await read(tagEnd, Math.min(16384, size - tagEnd));
    if (hasValidMp3Sync(afterTag, 0)) {
      return { ok: true, container: 'mp3' };
    }
    return { ok: false, code: 'INVALID_CONTAINER', message: '这个 MP3 文件没有找到有效的音频帧，请换文件再试' };
  }
  if (hasValidMp3Sync(head, 0)) {
    return { ok: true, container: 'mp3' };
  }
  return { ok: false, code: 'INVALID_CONTAINER', message: '这个文件不是有效的 MP3 音频，请换 M4A / MP3 再试' };
}

function hasValidAdtsSync(buf: Uint8Array, start = 0): boolean {
  for (let i = start; i + 6 < buf.length; i++) {
    if (buf[i] === 0xff && (buf[i + 1] & 0xf6) === 0xf0) {
      const sampleRateIdx = (buf[i + 2] >> 2) & 0x0f;
      if (sampleRateIdx < 13) return true;
    }
  }
  return false;
}

async function sniffAac(read: ReadRange, size: number): Promise<SniffResult> {
  const head = await read(0, Math.min(16384, size));
  // 有些设备导出为 .aac 但实际是 MP4/M4A 封装
  if (head.length >= 8 && ascii(head, 4, 4) === 'ftyp') {
    return sniffMp4(read, size, 'm4a');
  }
  const tagEnd = id3v2TagSize(head);
  if (tagEnd > 0 && tagEnd < size) {
    const afterTag = tagEnd + 7 <= head.length ? head.subarray(tagEnd) : await read(tagEnd, Math.min(16384, size - tagEnd));
    if (hasValidAdtsSync(afterTag, 0)) return { ok: true, container: 'aac' };
  }
  if (hasValidAdtsSync(head, 0)) {
    return { ok: true, container: 'aac' };
  }
  return { ok: false, code: 'INVALID_CONTAINER', message: '这个文件不是有效的 AAC 音频，请换 M4A / MP3 再试' };
}

async function sniffOgg(read: ReadRange, size: number): Promise<SniffResult> {
  const head = await read(0, Math.min(MAX_SCAN_BYTES, size));
  if (head.length < 28 || ascii(head, 0, 4) !== 'OggS') {
    return { ok: false, code: 'INVALID_CONTAINER', message: '这个文件不是有效的 OGG 音频，请换 M4A / MP3 再试' };
  }
  // Search for "OpusHead" in first 64 KiB
  const needle = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]; // OpusHead
  for (let i = 0; i <= head.length - needle.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (head[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) return { ok: true, container: 'ogg-opus' };
  }
  return {
    ok: false,
    code: 'UNSUPPORTED_FORMAT',
    message: '仅支持 Opus 编码的 OGG 音频，这个 OGG 文件请先转成 M4A 或 MP3 再上传',
  };
}

async function sniffWav(read: ReadRange, size: number): Promise<SniffResult> {
  const head = await read(0, Math.min(16, size));
  if (head.length >= 12) {
    const riff = ascii(head, 0, 4);
    const wave = ascii(head, 8, 4);
    if ((riff === 'RIFF' || riff === 'RF64') && wave === 'WAVE') {
      return { ok: true, container: 'wav' };
    }
  }
  return { ok: false, code: 'INVALID_CONTAINER', message: '这个文件不是有效的 WAV 音频，请换 M4A / MP3 再试' };
}

async function sniffFlac(read: ReadRange, size: number): Promise<SniffResult> {
  const head = await read(0, Math.min(8, size));
  if (head.length >= 4 && ascii(head, 0, 4) === 'fLaC') {
    return { ok: true, container: 'flac' };
  }
  return { ok: false, code: 'INVALID_CONTAINER', message: '这个文件不是有效的 FLAC 音频，请换 M4A / MP3 再试' };
}

async function sniffAmr(read: ReadRange, size: number): Promise<SniffResult> {
  const head = await read(0, Math.min(16, size));
  const s6 = ascii(head, 0, 6);
  const s9 = ascii(head, 0, 9);
  if (s6 === '#!AMR\n' || s9 === '#!AMR-WB\n') {
    return { ok: true, container: 'amr' };
  }
  return { ok: false, code: 'INVALID_CONTAINER', message: '这个文件不是有效的 AMR 音频，请换 M4A / MP3 再试' };
}

export async function sniffContainer(read: ReadRange, size: number, extRaw: string): Promise<SniffResult> {
  let ops = 0, bytes = 0;
  const limit = new Error('音频索引过大或结构异常，请换 M4A / MP3 再试');
  try {
    return await inspect(async (offset, length) => {
      bytes += length;
      if (++ops > MAX_READ_OPS || bytes > MAX_READ_BYTES) throw limit;
      return read(offset, length);
    }, size, extRaw);
  } catch (error) {
    if (error !== limit) throw error;
    return { ok: false, code: 'INVALID_CONTAINER', message: limit.message };
  }
}

async function inspect(read: ReadRange, size: number, extRaw: string): Promise<SniffResult> {
  const ext = String(extRaw || '').trim().toLowerCase().replace(/^\./, '');
  if (!ext || !SUPPORTED_AUDIO_EXTS.has(ext)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT',
      message: ext
        ? `暂不支持 .${ext} 文件。请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频`
        : '无法识别文件格式，请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频',
    };
  }
  if (!Number.isFinite(size) || size <= 0) {
    return {
      ok: false,
      code: 'INVALID_CONTAINER',
      message: '文件是空的（0 字节），请重新选择音频文件',
    };
  }

  switch (ext) {
    case 'm4a':
    case 'mp4':
    case '3gp':
      return sniffMp4(read, size, ext);
    case 'mp3':
      return sniffMp3(read, size);
    case 'aac':
      return sniffAac(read, size);
    case 'ogg':
      return sniffOgg(read, size);
    case 'wav':
      return sniffWav(read, size);
    case 'flac':
      return sniffFlac(read, size);
    case 'amr':
      return sniffAmr(read, size);
    default:
      return {
        ok: false,
        code: 'UNSUPPORTED_FORMAT',
        message: `暂不支持 .${ext} 文件`,
      };
  }
}
