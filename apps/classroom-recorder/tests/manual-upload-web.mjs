// 课程手动上传音频 Playwright E2E + 四档视口截图自验
// 先 npm run build:report -w @jingshi/classroom-recorder，再 node apps/classroom-recorder/tests/manual-upload-web.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const dist = new URL('../dist-report/', import.meta.url);
const fixturesDir = new URL('./fixtures/manual-upload/', import.meta.url);
const SCREENSHOT_DIR =
  process.env.SCREENSHOT_DIR || join(tmpdir(), 'classroom-manual-upload-screenshots');

await mkdir(SCREENSHOT_DIR, { recursive: true });
const tmpDir = join(tmpdir(), `manual-upload-e2e-${Date.now()}`);
await mkdir(tmpDir, { recursive: true });

// ---------- 构造合法与非法真实音频二进制（走真实 sniffContainer） ----------

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}
function mp4Box(type, ...chunks) {
  const payload = Buffer.concat(chunks);
  return Buffer.concat([u32be(8 + payload.length), Buffer.from(type, 'ascii'), payload]);
}
function makeValidM4a(totalSize = 65536) {
  const ftyp = mp4Box('ftyp', Buffer.from('M4A \0\0\0\0M4A isom', 'ascii'));
  const hdlr = mp4Box('hdlr', Buffer.alloc(8), Buffer.from('soun', 'ascii'), Buffer.alloc(12));
  const stsdEntry = mp4Box('mp4a', Buffer.alloc(20));
  const stsd = mp4Box('stsd', Buffer.alloc(4), u32be(1), stsdEntry);
  const stbl = mp4Box('stbl', stsd);
  const minf = mp4Box('minf', stbl);
  const mdia = mp4Box('mdia', hdlr, minf);
  const trak = mp4Box('trak', mdia);
  const moov = mp4Box('moov', trak);
  const padLen = Math.max(16, totalSize - ftyp.length - moov.length - 8);
  const mdat = mp4Box('mdat', Buffer.alloc(padLen, 0x22));
  // 尾置 moov（顺便验证尾置 moov 跳跃！）
  return Buffer.concat([ftyp, mdat, moov]);
}
function makePureVideoMp4() {
  const ftyp = mp4Box('ftyp', Buffer.from('isom\0\0\0\0isommp41', 'ascii'));
  const hdlr = mp4Box('hdlr', Buffer.alloc(8), Buffer.from('vide', 'ascii'), Buffer.alloc(12));
  const stsdEntry = mp4Box('avc1', Buffer.alloc(20));
  const stsd = mp4Box('stsd', Buffer.alloc(4), u32be(1), stsdEntry);
  const moov = mp4Box('moov', mp4Box('trak', mp4Box('mdia', hdlr, mp4Box('minf', mp4Box('stbl', stsd)))));
  return Buffer.concat([ftyp, moov]);
}
function makeValidMp3(size = 32768) {
  const buf = Buffer.alloc(size, 0);
  // 合法 MPEG1 Layer3 帧头 0xFF 0xFB 0x90 0x00
  buf[0] = 0xff;
  buf[1] = 0xfb;
  buf[2] = 0x90;
  buf[3] = 0x00;
  return buf;
}

const smallM4aPath = join(tmpDir, '甲同学_雅思口语.m4a');
const bigTusM4aPath = join(tmpDir, '甲同学_完整大录音.m4a');
const diffFilePath = join(tmpDir, '乙同学_另一份录音.m4a');
const long125M4aPath = join(tmpDir, `${'a'.repeat(121)}.m4a`);
const zeroFilePath = join(tmpDir, 'empty.m4a');
const movFilePath = join(tmpDir, '录屏.mov');
const pureVideoPath = join(tmpDir, '无声录屏.mp4');
const mp3FilePath = join(tmpDir, '批传音频.mp3');

await writeFile(smallM4aPath, makeValidM4a(128 * 1024));
await writeFile(bigTusM4aPath, makeValidM4a(21 * 1024 * 1024)); // > 20 MiB 触发 TUS 分片
await writeFile(diffFilePath, makeValidM4a(96 * 1024));
await writeFile(long125M4aPath, makeValidM4a(64 * 1024));
await writeFile(zeroFilePath, Buffer.alloc(0));
await writeFile(movFilePath, Buffer.from('not-allowed'));
await writeFile(pureVideoPath, makePureVideoMp4());
await writeFile(mp3FilePath, makeValidMp3(128 * 1024));

// ---------- 加载占位名 Fixtures ----------

async function loadFixture(name) {
  return JSON.parse(await readFile(new URL(name, fixturesDir), 'utf8'));
}

const now = Date.now();
const DAY = 86_400_000;
const recentStart = (hoursAgo) => now - hoursAgo * 3_600_000;

async function buildInitialState() {
  const fUnrec = await loadFixture('unrecorded.json');
  const fReplacing = await loadFixture('replacing.json');
  const fFailed = await loadFixture('failed.json');
  const fDual = await loadFixture('dual-slot.json');
  const fCurOrig = await loadFixture('current-is-original.json');
  const fUnsure = await loadFixture('unsure.json');
  const fProxy = await loadFixture('proxy.json');

  // 保证 startAt 都在近 30 天内，以便前端列表预判可上传
  fUnrec.startAt = recentStart(4); fUnrec.endAt = recentStart(2);
  fReplacing.startAt = recentStart(10); fReplacing.endAt = recentStart(8);
  fFailed.startAt = recentStart(18); fFailed.endAt = recentStart(16);
  fDual.startAt = recentStart(26); fDual.endAt = recentStart(24);
  fCurOrig.startAt = recentStart(34); fCurOrig.endAt = recentStart(32);
  fUnsure.startAt = recentStart(42); fUnsure.endAt = recentStart(40);
  fProxy.startAt = recentStart(50); fProxy.endAt = recentStart(48);

  const fUnrec2 = structuredClone(fUnrec);
  fUnrec2._id = 'recEXAMPLE08'; fUnrec2.student = '辛同学'; fUnrec2.studentIds = ['stu_xin']; fUnrec2.course = '托福听力';
  fUnrec2.startAt = recentStart(5); fUnrec2.endAt = recentStart(3);

  const fUnrec3 = structuredClone(fUnrec);
  fUnrec3._id = 'recEXAMPLE09'; fUnrec3.student = '壬同学'; fUnrec3.course = 'SAT 数学';
  fUnrec3.startAt = recentStart(6); fUnrec3.endAt = recentStart(4);

  const fUnrec4 = structuredClone(fUnrec);
  fUnrec4._id = 'recEXAMPLE10'; fUnrec4.student = '癸同学'; fUnrec4.course = 'AP 经济';
  fUnrec4.startAt = recentStart(7); fUnrec4.endAt = recentStart(5);

  const fWait = structuredClone(fUnrec);
  fWait._id = 'recEXAMPLE11'; fWait.student = '子同学'; fWait.course = 'IG 化学';
  fWait.stage = 'recording'; fWait.startAt = recentStart(8); fWait.endAt = recentStart(6);
  fWait.capabilities.canUpload = true;

  const fEmpty = structuredClone(fDual);
  fEmpty._id = 'recEXAMPLE12'; fEmpty.student = '丑同学'; fEmpty.course = '雅思阅读';
  fEmpty.stage = 'empty'; fEmpty.audioSec = 198; fEmpty.audioSource = 'app'; fEmpty.audioExt = 'mp3';
  fEmpty.audioVersion = 1; fEmpty.stats = null; fEmpty.summary = ''; fEmpty.editedSummary = '';
  fEmpty.versions = { original: null, previous: null, currentIsOriginal: false };
  fEmpty.capabilities = { canUpload: false, canReplace: true, canRollback: false, canRemove: false, uploadAsProxy: false, ownerName: '示例老师', reason: '' };
  fEmpty.startAt = recentStart(12); fEmpty.endAt = recentStart(10);

  const list = [fUnrec, fUnrec2, fUnrec3, fUnrec4, fWait, fReplacing, fEmpty, fFailed, fDual, fCurOrig, fUnsure, fProxy];
  return new Map(list.map((d) => [d._id, d]));
}

let lessonsMap = await buildInitialState();
let currentRole = 'teacher'; // teacher | admin
let putDelayMs = 0;
let detailDelayMs = 0;
let cancelDelayMs = 0;
let tusFailOnceAtChunk = 0; // 第几个 PATCH 失败一次（测试退避重试）
let tusCreateFailCount = 0; // POST /mock-tus 失败次数（测试 tusUrl===null 杀页续传）
let tusPatchCount = 0;
let tusCreateCount = 0;
let commitFailOnce = false; // 触发 commit-failed 卡片
let commitRejectCode = ''; // 触发指定终态错误码（如 INVALID_CONTAINER）
let signBusyMineOnce = null; // { lessonId, uploadId } 触发 UPLOAD_BUSY mine:true
let forceNullPage = false; // 触发 page == null 降级提示条
let forceStaleSync = false; // 触发 sync-foot 过期琥珀态
let putRequestCount = 0;
let lastSignPayload = null;
let lastRollbackPayload = null;
let lastRemovePayload = null;
const commitViewAsHeaders = [];
const tusOffsetsObserved = [];
const cancelledUploadIds = [];
const tusSessions = new Map(); // sid -> { uploadId, lessonId, offset, length }
const uploadsById = new Map(); // uploadId -> { lessonId, status, isReplace, mode, fileName, ext, sizeBytes }
let uploadSeq = 1;
let checkCallCount = 0;

function toRow(d) {
  return {
    _id: d._id,
    student: d.student,
    course: d.course,
    kind: d.kind,
    teacherName: d.teacherName,
    startAt: d.startAt,
    endAt: d.endAt,
    audioSec: d.audioSec,
    audioDeletedAt: d.audioDeletedAt,
    stage: d.stage,
    attempts: d.attempts,
    promptVersion: d.promptVersion,
    stats: d.stats ?? null,
    audioSource: d.audioSource,
    audioVersion: d.audioVersion,
    uploadedByName: d.uploadedByName,
    uploadedByProxy: d.uploadedByProxy,
    replaced: Boolean(d.versions?.original),
    activeManualUpload: d.activeManualUpload
      ? {
          uploadId: d.activeManualUpload.uploadId,
          status: d.activeManualUpload.status,
          uploadMode: d.activeManualUpload.uploadMode,
          isReplace: d.activeManualUpload.isReplace,
          updatedAt: d.activeManualUpload.updatedAt,
          unsure: Boolean(d.activeManualUpload.unsure),
        }
      : null,
  };
}

function pageMeta() {
  let needsUpload = 0;
  let unrecorded = 0;
  for (const d of lessonsMap.values()) {
    if (d.stage === 'unrecorded') unrecorded++;
    const st = d.activeManualUpload?.status;
    if (
      d.kind === 'lesson' &&
      !['uploaded', 'submitting', 'transcribing', 'summarizing'].includes(st || '') &&
      (d.stage === 'unrecorded' ||
        d.stage === 'empty' ||
        (d.stage === 'recording' && Date.now() > d.endAt + 30 * 60_000) ||
        st === 'signing' ||
        st === 'failed')
    ) {
      needsUpload++;
    }
  }
  return {
    nextCursor: null,
    syncedAt: forceStaleSync ? Date.now() - 3 * 3_600_000 : Date.now() - 5 * 60_000,
    stale: forceStaleSync,
    scheduleMissing: false,
    counts: { needsUpload, unrecorded },
  };
}

function filterRows(query, viewAsHeader = '') {
  const stage = query.get('stage') || '';
  const q = (query.get('q') || '').trim();
  const isAllAdmin = currentRole === 'admin' && !viewAsHeader;
  const rows = [...lessonsMap.values()]
    .sort((a, b) => b.startAt - a.startAt)
    .filter((d) => {
      if (isAllAdmin && d.stage === 'unrecorded' && stage !== 'needs-upload' && stage !== 'unrecorded') {
        return false;
      }
      if (stage === 'unrecorded' && d.stage !== 'unrecorded') return false;
      if (stage === 'needs-upload') {
        const st = d.activeManualUpload?.status;
        if (['uploaded', 'submitting', 'transcribing', 'summarizing'].includes(st || '')) return false;
        const ok =
          d.stage === 'unrecorded' ||
          d.stage === 'empty' ||
          (d.stage === 'recording' && Date.now() > d.endAt + 30 * 60_000) ||
          st === 'signing' ||
          st === 'failed';
        if (!ok) return false;
      }
      if (q && !`${d.student}${d.course}${d.teacherName}`.includes(q)) return false;
      return true;
    })
    .map(toRow);
  return rows;
}

let serverPort = 0;

const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', png: 'image/png' };
const server = createServer(async (req, res) => {
  try {
  const url = new URL(req.url, 'http://127.0.0.1');
  const origin = `http://localhost:${serverPort}`;

  // Mock PUT 直传端点
  if (url.pathname.startsWith('/mock-put/')) {
    putRequestCount++;
    for await (const _chunk of req) { /* drain */ }
    if (putDelayMs > 0) await new Promise((r) => setTimeout(r, putDelayMs));
    return res.writeHead(200, { 'access-control-allow-origin': '*' }).end();
  }

  // Mock TUS 1.0.0 端点
  if (url.pathname === '/mock-tus' && req.method === 'POST') {
    tusCreateCount++;
    if (tusCreateFailCount > 0) {
      tusCreateFailCount--;
      return res.writeHead(502).end('create session transient error');
    }
    const len = Number(req.headers['upload-length'] || 0);
    const sid = `tus_${uploadSeq++}`;
    tusSessions.set(sid, { offset: 0, length: len });
    return res
      .writeHead(201, {
        'tus-resumable': '1.0.0',
        location: `${origin}/mock-tus/${sid}`,
      })
      .end();
  }
  if (url.pathname.startsWith('/mock-tus/')) {
    const sid = url.pathname.slice('/mock-tus/'.length);
    const sess = tusSessions.get(sid);
    if (!sess) return res.writeHead(404).end();
    if (req.method === 'HEAD') {
      return res
        .writeHead(200, {
          'tus-resumable': '1.0.0',
          'upload-offset': String(sess.offset),
          'upload-length': String(sess.length),
        })
        .end();
    }
    if (req.method === 'PATCH') {
      tusPatchCount++;
      let bytes = 0;
      for await (const c of req) bytes += c.length;
      const reqOff = Number(req.headers['upload-offset'] || 0);
      tusOffsetsObserved.push(reqOff);
      if (tusFailOnceAtChunk > 0 && tusPatchCount === tusFailOnceAtChunk) {
        tusFailOnceAtChunk = 0;
        return res.writeHead(502).end('transient error');
      }
      if (reqOff !== sess.offset) {
        return res.writeHead(409, { 'tus-resumable': '1.0.0', 'upload-offset': String(sess.offset) }).end();
      }
      sess.offset += bytes;
      return res
        .writeHead(204, {
          'tus-resumable': '1.0.0',
          'upload-offset': String(sess.offset),
        })
        .end();
    }
  }

  // Mock 音频文件（防 audio 标签报错）
  if (url.pathname.startsWith('/mock-audio/')) {
    return res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(makeValidMp3(2048));
  }

  // Mock /classroom-api/*
  if (url.pathname.startsWith('/classroom-api')) {
    const path = decodeURIComponent(url.pathname.slice('/classroom-api'.length));
    let rawBody = '';
    for await (const c of req) rawBody += c;
    const body = rawBody ? JSON.parse(rawBody) : {};

    const send = (status, data, extraHeaders = {}) =>
      res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders }).end(JSON.stringify(data));

    if (path === '/admin/boot') {
      const rows = url.searchParams.get('lessons') ? filterRows(url.searchParams, req.headers['x-view-as']) : null;
      return send(200, {
        me: {
          name: currentRole === 'admin' ? '某管理员' : '示例老师',
          role: currentRole,
          openId: currentRole === 'admin' ? 'ou_admin000' : 'ou_teacher0',
          expiresAt: Date.now() + DAY,
        },
        people: [
          ...[...lessonsMap.values()].map((d) => ({
            teacherName: d.teacherName,
            teacherOpenId: 'ou_teacher0',
            student: d.student,
          })),
          { teacherName: '李老师', teacherOpenId: 'ou_teacher1', student: '卯同学' },
        ],
        lessons: rows,
        page: rows ? (forceNullPage ? null : pageMeta()) : null,
      });
    }

    if (path === '/admin/lessons') {
      return send(200, { lessons: filterRows(url.searchParams, req.headers['x-view-as']), page: forceNullPage ? null : pageMeta() });
    }

    if (path === '/admin/schedule-sync' && req.method === 'POST') {
      if (forceStaleSync) {
        return send(429, {
          error: 'RATE_LIMITED',
          retryAfterSec: 45,
          message: '刚刷新过课表，45 秒后再试',
        });
      }
      return send(200, { changed: false, syncedAt: Date.now() });
    }

    const mDetail = path.match(/^\/admin\/lessons\/([^/]+)$/);
    if (mDetail && req.method === 'GET') {
      if (detailDelayMs > 0) await new Promise((r) => setTimeout(r, detailDelayMs));
      const d = lessonsMap.get(mDetail[1]);
      if (!d) return send(404, { error: 'LESSON_NOT_FOUND', message: '没有找到这节课' });
      const keyObj = { ...d, audioUrl: d.audioUrl ? '' : d.audioUrl };
      const etag = createHash('sha256').update(JSON.stringify(keyObj)).digest('hex').slice(0, 20);
      if (req.headers['x-etag'] === etag) {
        return send(200, { unchanged: true, audioUrl: d.audioUrl }, { etag, 'x-unchanged': '1' });
      }
      return send(200, d, { etag });
    }

    const mPreview = path.match(/^\/admin\/lessons\/([^/]+)\/version-preview$/);
    if (mPreview && req.method === 'GET') {
      const d = lessonsMap.get(mPreview[1]);
      const slot = url.searchParams.get('slot');
      const v = slot === 'original' ? d?.versions?.original : d?.versions?.previous;
      if (!d || !v) return send(404, { error: 'NO_VERSION', message: '这个历史版本已不存在，请刷新' });
      return send(200, {
        slot,
        version: v.version,
        savedAt: v.savedAt,
        stage: v.stage,
        audioSource: v.audioSource,
        audioFileName: v.audioFileName,
        audioExt: v.audioExt,
        audioSec: v.audioSec,
        audioDeletedAt: v.audioExpired ? Date.now() : null,
        audioUrl: v.audioExpired ? null : `/mock-audio/${d._id}_${slot}.${v.audioExt}`,
        transcript: `[老师 00:10-00:30] （${slot === 'original' ? '最初原版' : '上一版'}转写内容）这里讲解核心概念。`,
        summary: `${d.student}家长您好，这是${slot === 'original' ? '最初原版' : '上一版'}的家长总结。`,
        editedSummary: '',
        report: {
          topic: `${d.course}（${slot === 'original' ? '最初原版' : '上一版'}）`,
          lead: '历史版本只读简卡预览。',
          mins: Math.round((v.audioSec || 3600) / 60),
          homework: '复习课堂例题 3 道',
          mastery: [
            { name: '核心概念', status: '基本掌握', evidence: '例题回答准确' },
            { name: '综合应用', status: '需要巩固', evidence: '变式题需要提示' },
          ],
        },
        archive: null,
        uploadedByName: v.uploadedByName,
      });
    }

    const mSign = path.match(/^\/admin\/lessons\/([^/]+)\/audio-sign$/);
    if (mSign && req.method === 'POST') {
      lastSignPayload = body;
      const d = lessonsMap.get(mSign[1]);
      if (!d) return send(404, { error: 'NOT_FOUND', message: '课不存在' });
      if (signBusyMineOnce && signBusyMineOnce.lessonId === d._id) {
        const uid = signBusyMineOnce.uploadId;
        signBusyMineOnce = null;
        return send(409, {
          error: 'UPLOAD_BUSY',
          mine: true,
          actorName: '示例老师',
          upload: { uploadId: uid, status: 'signing' },
          message: '你上次的上传还没完成',
        });
      }
      const uploadId = `mu_test_${String(uploadSeq++).padStart(4, '0')}`;
      const ext = (body.fileName.split('.').pop() || 'm4a').toLowerCase();
      const uploadMode = body.sizeBytes > 20 * 1024 * 1024 ? 'tus' : 'put';
      const upload = {
        uploadId,
        status: 'signing',
        uploadMode,
        isReplace: Boolean(body.isReplace),
        updatedAt: Date.now(),
        fileName: body.fileName,
        ext,
        sizeBytes: body.sizeBytes,
        clientDurationSec: body.clientDurationSec ?? null,
        audioSec: null,
        error: '',
        errorCode: null,
        attempts: 0,
        unsure: false,
        canResubmit: false,
        actorName: currentRole === 'admin' ? '某管理员' : '示例老师',
        isProxy: currentRole === 'admin',
        createdAt: Date.now(),
        expiresAt: Date.now() + DAY,
      };
      d.activeManualUpload = upload;
      uploadsById.set(uploadId, { lessonId: d._id, upload });
      const resBody = {
        uploadId,
        objectKey: `${d._id}/manual-${uploadId}.${ext}`,
        uploadMode,
        baseVersion: d.audioVersion ?? 0,
        expiresAt: upload.expiresAt,
        upload,
      };
      if (uploadMode === 'put') {
        resBody.putUrl = `${origin}/mock-put/${uploadId}`;
        resBody.putExpiresAt = Date.now() + 30 * 60_000;
        resBody.putHeaders = { 'content-type': 'application/octet-stream' };
      } else {
        resBody.tus = {
          endpoint: `${origin}/mock-tus`,
          headers: { 'x-mock-tus-token': 'tok-1' },
          metadata: { bucketName: 'audio', objectName: resBody.objectKey },
          chunkSize: 6_291_456,
          tokenExpiresAt: Date.now() + 10 * 60_000,
        };
      }
      return send(200, resBody);
    }

    const mPartSign = path.match(/^\/admin\/lessons\/([^/]+)\/audio-part-sign$/);
    if (mPartSign && req.method === 'POST') {
      if (body.kind === 'tus-renew') {
        return send(200, {
          tus: { headers: { 'x-mock-tus-token': 'tok-renewed' }, tokenExpiresAt: Date.now() + 10 * 60_000 },
        });
      }
      if (body.kind === 'put-renew') {
        return send(200, {
          putUrl: `${origin}/mock-put/${body.uploadId}`,
          putExpiresAt: Date.now() + 30 * 60_000,
        });
      }
    }

    const mCommit = path.match(/^\/admin\/lessons\/([^/]+)\/audio-commit$/);
    if (mCommit && req.method === 'POST') {
      commitViewAsHeaders.push({ lessonId: mCommit[1], viewAs: req.headers['x-view-as'] ?? '' });
      const d = lessonsMap.get(mCommit[1]);
      if (!d || !d.activeManualUpload) return send(404, { error: 'NOT_FOUND', message: '任务不存在' });
      if (commitRejectCode) {
        const code = commitRejectCode;
        commitRejectCode = '';
        d.activeManualUpload = null;
        return send(400, { error: code, message: '这个文件里没有找到可识别的音轨' });
      }
      if (commitFailOnce) {
        commitFailOnce = false;
        return send(502, { error: 'GATEWAY_ERROR', message: '确认超时' });
      }
      d.activeManualUpload = {
        ...d.activeManualUpload,
        status: 'transcribing',
        updatedAt: Date.now(),
      };
      return send(200, { upload: d.activeManualUpload });
    }

    const mCancel = path.match(/^\/admin\/lessons\/([^/]+)\/audio-cancel$/);
    if (mCancel && req.method === 'POST') {
      if (cancelDelayMs > 0) await new Promise((r) => setTimeout(r, cancelDelayMs));
      const d = lessonsMap.get(mCancel[1]);
      if (!d) return send(404, { error: 'NOT_FOUND', message: '课不存在' });
      const prev = d.activeManualUpload;
      if (body.uploadId) cancelledUploadIds.push(body.uploadId);
      d.activeManualUpload = null;
      return send(200, { ok: true, upload: { ...(prev || { uploadId: body.uploadId }), status: 'cancelled' } });
    }

    const mCheck = path.match(/^\/admin\/lessons\/([^/]+)\/audio-check$/);
    if (mCheck && req.method === 'POST') {
      const d = lessonsMap.get(mCheck[1]);
      if (!d || !d.activeManualUpload) return send(404, { error: 'NOT_FOUND', message: '任务不存在' });
      checkCallCount++;
      if (checkCallCount === 1) {
        d.activeManualUpload = { ...d.activeManualUpload, status: 'summarizing', updatedAt: Date.now() };
        return send(200, { upload: d.activeManualUpload });
      }
      // 第 2 次发布完成
      const u = d.activeManualUpload;
      d.activeManualUpload = null;
      d.stage = 'done';
      d.hasRow = true;
      d.audioSource = 'manual';
      d.audioVersion = (d.audioVersion || 0) + 1;
      d.audioFileName = u.fileName;
      d.audioExt = u.ext;
      d.audioSec = 5400;
      d.audioUrl = `/mock-audio/${d._id}_manual.${u.ext}`;
      d.uploadedByName = u.actorName;
      d.uploadedAt = Date.now();
      d.transcript = '[老师 00:12-00:35] 新上传的录音转写完成。';
      d.summary = `${d.student}家长您好，本次手动上传的录音已生成总结。`;
      d.editHash = `hash_${d._id}_v${d.audioVersion}`;
      d.capabilities = { ...d.capabilities, canUpload: false, canReplace: true, canRemove: !d.versions?.original };
      return send(200, { upload: { ...u, status: 'published' } });
    }

    const mRollback = path.match(/^\/admin\/lessons\/([^/]+)\/audio-rollback$/);
    if (mRollback && req.method === 'POST') {
      lastRollbackPayload = body;
      const d = lessonsMap.get(mRollback[1]);
      if (!d) return send(404, { error: 'NOT_FOUND', message: '课不存在' });
      if (body.slot === 'original' && d.versions?.currentIsOriginal) {
        return send(409, { error: 'ALREADY_ORIGINAL', message: '当前已经是最初原版了' });
      }
      const target = body.slot === 'original' ? d.versions.original : d.versions.previous;
      d.versions.previous = {
        slot: 'previous',
        version: d.audioVersion,
        savedAt: Date.now(),
        stage: d.stage,
        audioSource: d.audioSource,
        audioFileName: d.audioFileName,
        audioExt: d.audioExt,
        audioSec: d.audioSec,
        share: d.stats?.share ?? null,
        uploadedByName: d.uploadedByName,
        audioExpired: false,
        sameAsCurrent: false,
        sameAsOriginal: d.versions.currentIsOriginal,
      };
      d.stage = target.stage;
      d.audioSource = target.audioSource;
      d.audioFileName = target.audioFileName;
      d.audioExt = target.audioExt;
      d.audioSec = target.audioSec;
      d.audioVersion += 1;
      d.versions.currentIsOriginal = body.slot === 'original';
      d.summary = `${d.student}家长您好，这是已撤回恢复的「${body.slot === 'original' ? '最初原版' : '上一版'}」家长总结。`;
      d.editedSummary = '';
      d.transcript = `[老师 00:05-00:15] 已撤回恢复的「${body.slot === 'original' ? '最初原版' : '上一版'}」转写。`;
      d.editHash = `hash_${d._id}_v${d.audioVersion}`;
      return send(200, { ok: true, audioVersion: d.audioVersion, stage: d.stage });
    }

    const mRemove = path.match(/^\/admin\/lessons\/([^/]+)\/audio-remove$/);
    if (mRemove && req.method === 'POST') {
      lastRemovePayload = body;
      const d = lessonsMap.get(mRemove[1]);
      if (!d) return send(404, { error: 'NOT_FOUND', message: '课不存在' });
      d.stage = 'unrecorded';
      d.audioSource = null;
      d.audioUrl = null;
      d.audioSec = null;
      d.audioExt = '';
      d.audioFileName = null;
      d.transcript = '';
      d.summary = '';
      d.editedSummary = '';
      d.stats = null;
      d.audioVersion += 1;
      d.capabilities = {
        canUpload: true,
        canReplace: false,
        canRollback: false,
        canRemove: false,
        uploadAsProxy: false,
        ownerName: d.teacherName,
        reason: '',
      };
      return send(200, { ok: true, audioVersion: d.audioVersion, stage: 'unrecorded' });
    }

    const mPutTx = path.match(/^\/admin\/lessons\/([^/]+)\/transcript$/);
    if (mPutTx && req.method === 'PUT') {
      const d = lessonsMap.get(mPutTx[1]);
      if (body.audioVersion !== d.audioVersion) {
        return send(409, { error: 'STALE', message: '录音刚被替换或撤回，你改的是旧版本，存不上' });
      }
      d.transcript = body.transcript;
      return send(200, {});
    }

    return send(404, { error: 'NOT_FOUND', message: path });
  }

  // 静态文件
  let path = url.pathname.replace(/\/$/, '/index.html').replace(/^\/classroom\//, '');
  try {
    const file = await readFile(new URL(path, dist));
    res.writeHead(200, { 'content-type': TYPES[path.split('.').pop()] ?? 'application/octet-stream' }).end(file);
  } catch {
    res.writeHead(404).end();
  }
  } catch (err) {
    if (err?.code === 'ECONNRESET' || err?.message === 'aborted') return;
    throw err;
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
serverPort = server.address().port;
const root = `http://localhost:${serverPort}`;

const browser = await chromium.launch(
  process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' },
);

const consoleErrors = [];
const pageErrors = [];
let allowNetworkErrors = false;

async function openPage(opts = {}) {
  const context = await browser.newContext({
    viewport: opts.viewport ?? { width: 1280, height: 800 },
    timezoneId: 'Asia/Shanghai',
    hasTouch: Boolean(opts.hasTouch),
    isMobile: Boolean(opts.isMobile),
    userAgent: opts.userAgent,
  });
  await context.addInitScript(() => {
    try {
      if (!sessionStorage.seeded) {
        sessionStorage.seeded = '1';
        localStorage.setItem('classroom-admin-token', 'tok_manual_e2e');
      }
    } catch { /* about:blank 等无 origin 文档跳过 */ }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text();
      if (allowNetworkErrors && /Failed to load resource|ERR_INTERNET_DISCONNECTED|502|409|429/.test(txt)) return;
      consoleErrors.push(txt);
    }
  });
  page.on('pageerror', (e) => pageErrors.push(e.stack || e.message));
  return { context, page };
}

async function assertValidSvgs(page, label) {
  const bad = await page.evaluate(() => {
    const issues = [];
    for (const svg of document.querySelectorAll('svg')) {
      const r = svg.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue; // hidden parent
      if (r.width < 8 || r.height < 8 || r.width > 48 || r.height > 48) {
        issues.push(`${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return issues;
  });
  assert.deepEqual(bad, [], `${label} SVG 尺寸异常: ${bad.join(', ')}`);
}

try {
  // ===== 1. 列表页 + 1280 / 1080 / 728 响应式核验与截图 =====
  const { context, page } = await openPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${root}/classroom/admin/`);
  await page.locator('#rows tr', { hasText: '甲同学' }).waitFor();
  assert.equal(await page.locator('#navCnt').textContent(), '7', '侧栏待上传计数应为 7');
  assert.equal(await page.locator('#manualPicker').getAttribute('accept'), null, '文件选择器不得设窄 accept');
  await assertValidSvgs(page, 'list-1280');
  await page.screenshot({ path: join(SCREENSHOT_DIR, '01-list-1280.png'), fullPage: false });

  // 1080 老师视图无横向滚动 + 表头「学习占比」不折行（Opus P2-R7）
  await page.setViewportSize({ width: 1080, height: 800 });
  const overflow1080 = await page.evaluate(() => {
    const tw = document.querySelector('.tablewrap');
    const shareTh = document.querySelector('th.col-share');
    return {
      doc: document.documentElement.scrollWidth - window.innerWidth,
      tbl: tw ? tw.scrollWidth - tw.clientWidth : 0,
      shareThHeight: shareTh ? Math.round(shareTh.getBoundingClientRect().height) : 0,
    };
  });
  assert.ok(overflow1080.doc <= 0 && overflow1080.tbl <= 0, `1080 老师视图不得横向溢出: ${JSON.stringify(overflow1080)}`);
  assert.ok(overflow1080.shareThHeight <= 44, `1080 表头「学习占比」不得折出孤字，实际高 ${overflow1080.shareThHeight}px`);
  await page.screenshot({ path: join(SCREENSHOT_DIR, '02-list-1080.png'), fullPage: false });

  // 728 视口（用独立 context 避免 headless Chrome setViewportSize 瓦片回卷）
  const ctx728List = await openPage({ viewport: { width: 728, height: 800 } });
  await ctx728List.page.goto(`${root}/classroom/admin/`);
  await ctx728List.page.locator('#rows tr', { hasText: '甲同学' }).waitFor();
  await ctx728List.page.screenshot({ path: join(SCREENSHOT_DIR, '03-list-728.png'), fullPage: false });
  await ctx728List.context.close();

  // 切回 1280 测交互
  await page.setViewportSize({ width: 1280, height: 800 });

  // ===== 2. 详情页阻断态（0 字节、.mov、无音轨纯视频 MP4）+ 正常核对弹窗 =====
  await page.locator('#rows tr', { hasText: '甲同学' }).click();
  await page.locator('.upload-box').waitFor();
  await page.screenshot({ path: join(SCREENSHOT_DIR, '04-detail-unrecorded.png'), fullPage: false });

  // 2a. 0 字节阻断
  const [fc0] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fc0.setFiles(zeroFilePath);
  await page.locator('dialog.manual-dialog .alert-box.bad', { hasText: '0 字节' }).waitFor();
  assert.equal(await page.locator('#confirmStartUploadBtn').count(), 0, '阻断态不得有主按钮');
  await page.click('dialog.manual-dialog [data-close]');

  // 2b. .mov 阻断
  const [fcMov] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fcMov.setFiles(movFilePath);
  await page.locator('dialog.manual-dialog .alert-box.bad', { hasText: '.mov' }).waitFor();
  await page.click('dialog.manual-dialog [data-close]');

  // 2c. 纯视频 MP4 走真实 sniffContainer 阻断
  const [fcVid] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fcVid.setFiles(pureVideoPath);
  await page.locator('dialog.manual-dialog .alert-box.bad', { hasText: '没有找到音轨' }).waitFor();
  await page.screenshot({ path: join(SCREENSHOT_DIR, '05-confirm-blocked.png'), fullPage: false });
  await page.click('dialog.manual-dialog [data-close]');

  // ===== 3. 未录音列表直接上传（PUT）+ commitFailOnce 跨刷新重试确认 + 检查进度 30s 倒计时 =====
  await page.click('.crumb a');
  await page.locator('#rows tr', { hasText: '辛同学' }).waitFor();
  const [fcPut] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('#rows tr', { hasText: '辛同学' }).locator('[data-up]').click(),
  ]);
  await fcPut.setFiles(smallM4aPath);
  await page.locator('dialog.manual-dialog', { hasText: '确认上传课程音频' }).waitFor();
  // Opus P1-6: 粗体目标课程 + 跨学生名提醒
  await page.locator('dialog.manual-dialog .target-lesson-line', { hasText: '传到：辛同学 · 托福听力' }).waitFor();
  await page.locator('dialog.manual-dialog .alert-box.warn', { hasText: '文件名里是「甲同学」' }).waitFor();
  await page.screenshot({ path: join(SCREENSHOT_DIR, '06-confirm-upload.png'), fullPage: false });

  // Grok P0-1 + Grok R2: 实测 commitFailOnce -> commit-failed（徽章「待确认」）-> 刷新页面 -> 仍显示「待确认」与「重试确认」-> 点击成功且不再发 PUT
  commitFailOnce = true;
  allowNetworkErrors = true;
  const putBeforeCommitFail = putRequestCount;
  await page.click('#confirmStartUploadBtn');
  await page.locator('#rows tr', { hasText: '辛同学' }).locator('[data-resume]', { hasText: '重试确认' }).waitFor({ timeout: 8000 });
  await page.locator('#rows tr', { hasText: '辛同学' }).locator('.badge.b-warn', { hasText: '待确认' }).waitFor();
  assert.equal(lastSignPayload?.expectedStudent, '辛同学', 'Astra P0-B: audio-sign 应携带 expectedStudent');
  assert.deepEqual(lastSignPayload?.expectedStudentIds, ['stu_xin'], 'Astra P0-B: audio-sign 应携带 expectedStudentIds');
  assert.equal(lastSignPayload?.expectedGeneration, 1, 'audio-sign 应默认携带 expectedGeneration=1');
  assert.equal(putRequestCount, putBeforeCommitFail + 1, '首次 PUT 应执行 1 次');
  allowNetworkErrors = false;
  // 刷新页面后，列表和详情仍显示「待确认」与「重试确认」
  await page.reload();
  await page.locator('#rows tr', { hasText: '辛同学' }).locator('.badge.b-warn', { hasText: '待确认' }).waitFor();
  await page.locator('#rows tr', { hasText: '辛同学' }).locator('[data-resume]', { hasText: '重试确认' }).waitFor();
  await page.locator('#rows tr', { hasText: '辛同学' }).click();
  await page.locator('#detailBadgeSlot .badge.b-warn', { hasText: '待确认' }).waitFor();
  await page.locator('#retryCommitBtn', { hasText: '重试确认' }).waitFor();
  await page.click('#retryCommitBtn');
  await page.locator('.safe-close', { hasText: '现在可以安全关掉页面' }).waitFor();
  assert.equal(putRequestCount, putBeforeCommitFail + 1, '刷新后点「重试确认」绝不得再发 PUT');
  await page.screenshot({ path: join(SCREENSHOT_DIR, '07-processing-safe-close.png'), fullPage: false });
  await page.click('#checkProgressBtn');
  await page.locator('#checkProgressBtn', { hasText: '秒后可再查' }).waitFor();
  assert.equal(await page.locator('#checkProgressBtn').isDisabled(), true, '检查进度后应进入 30s 倒计时禁用');
  // Opus R3 P2-2: 30s 冷却倒计时期间仅原地更新 #checkProgressBtn，不重画整个进度卡
  const checkTextBeforeTick = await page.locator('#checkProgressBtn').textContent();
  await page.evaluate(() => {
    window.__procCardRef = document.querySelector('#manualProgressSlot .proc-card');
    window.__checkBtnRef = document.querySelector('#checkProgressBtn');
  });
  await page.waitForTimeout(1150);
  const checkTickState = await page.evaluate(() => ({
    cardSame: window.__procCardRef === document.querySelector('#manualProgressSlot .proc-card'),
    btnSame: window.__checkBtnRef === document.querySelector('#checkProgressBtn'),
    textAfter: document.querySelector('#checkProgressBtn')?.textContent ?? '',
    disabled: document.querySelector('#checkProgressBtn')?.disabled ?? false,
  }));
  assert.equal(checkTickState.cardSame, true, 'Opus R3 P2-2: 冷却倒计时每秒不得重画整个进度卡');
  assert.equal(checkTickState.btnSame, true, 'Opus R3 P2-2: 冷却倒计时每秒必须原地更新 #checkProgressBtn');
  assert.equal(checkTickState.disabled, true);
  assert.notEqual(checkTickState.textAfter, checkTextBeforeTick, '冷却倒计时文本应原地递减');

  // 3b. Grok P2-1 & XSS: 125 字符 .m4a 截断保留扩展名 + <script>alert(1)</script>.m4a 转义
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE09`);
  await page.locator('.upload-box').waitFor();
  // 先用 DataTransfer 注入字面量 <script>alert(1)</script>.m4a 验证 XSS 零执行
  await page.click('#uploadAudioBtn').catch(() => {}); // 仅确保页面活跃
  await page.evaluate(async () => {
    window.__xssTriggered = false;
    const picker = document.querySelector('#manualPicker');
    const mp3Bytes = new Uint8Array(4096);
    mp3Bytes[0] = 0xff; mp3Bytes[1] = 0xfb; mp3Bytes[2] = 0x90; mp3Bytes[3] = 0x00;
    const f = new File([mp3Bytes], '<script>window.__xssTriggered=true</script>.mp3', { type: 'audio/mpeg' });
    const dt = new DataTransfer();
    dt.items.add(f);
    // 手动触发 openPickerFor 等价上下文：点按钮后由文件事件替换
    picker.files = dt.files;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.locator('dialog.manual-dialog .file-name-2l', { hasText: '<script>window.__xssTriggered=true</script>.mp3' }).waitFor();
  assert.equal(await page.evaluate(() => window.__xssTriggered), false, 'XSS 文件名绝不得执行脚本');
  await page.click('dialog.manual-dialog [data-close]');

  // 125 字符 .m4a 保留扩展名上传
  const [fcLong] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fcLong.setFiles(long125M4aPath);
  await page.locator('#confirmStartUploadBtn').waitFor();
  await page.click('#confirmStartUploadBtn');
  await page.locator('.safe-close').waitFor();
  assert.equal(lastSignPayload.fileName.length, 120, '超长文件名应截断为 120 字符');
  assert.ok(lastSignPayload.fileName.endsWith('.m4a'), `超长文件名应保留 .m4a 扩展名，实际 ${lastSignPayload.fileName}`);

  // 3c. Grok P1-7: 换设备无本地断点 -> 详情显示「放弃旧进度并重传」-> 先 cancel 再新 sign 成功 commit
  const d9Reset = lessonsMap.get('recEXAMPLE09');
  d9Reset.activeManualUpload = {
    uploadId: 'mu_other_dev_1',
    status: 'signing',
    uploadMode: 'put',
    isReplace: false,
    updatedAt: Date.now() - 60_000,
    fileName: '手机录的.m4a',
    ext: 'm4a',
    sizeBytes: 128 * 1024,
    clientDurationSec: 600,
    audioSec: null,
    error: '',
    errorCode: null,
    attempts: 0,
    unsure: false,
    canResubmit: false,
    actorName: '示例老师',
    isProxy: false,
    createdAt: Date.now() - 120_000,
    expiresAt: Date.now() + DAY,
  };
  await page.evaluate(() => localStorage.removeItem('classroom-manual-upload:recEXAMPLE09'));
  await page.reload();
  await page.locator('#abandonAndReuploadBtn', { hasText: '放弃旧进度并重传' }).waitFor();
  await page.click('#abandonAndReuploadBtn');
  await page.locator('dialog.manual-dialog h2', { hasText: '放弃旧进度并重新上传？' }).waitFor();
  const [fcOtherDev] = await Promise.all([page.waitForEvent('filechooser'), page.click('#abandonPickBtn')]);
  await fcOtherDev.setFiles(smallM4aPath);
  await page.locator('#confirmStartUploadBtn').waitFor();
  await page.click('#confirmStartUploadBtn');
  await page.locator('.safe-close').waitFor();
  assert.ok(cancelledUploadIds.includes('mu_other_dev_1'), '换设备重传应先 audio-cancel 旧任务再新 sign');
  // 复位 recEXAMPLE09
  d9Reset.activeManualUpload = null;
  d9Reset.stage = 'unrecorded';

  // ===== 4. TUS 分片上传（>20 MiB）+ 断网退避重试 + 中断 + 刷新重选说明弹窗 + 同文件续传 =====
  await page.click('.crumb a');
  await page.locator('#rows tr', { hasText: '甲同学' }).click();
  await page.locator('.upload-box').waitFor();

  tusFailOnceAtChunk = 2; // 第 2 片触发一次 502 自动退避重试
  allowNetworkErrors = true;
  const [fcTus] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fcTus.setFiles(bigTusM4aPath);
  await page.locator('#confirmStartUploadBtn').waitFor();

  // 等第 2 片进入重试后再断网触发中断
  await page.click('#confirmStartUploadBtn');
  await page.locator('.proc-card', { hasText: '网络不稳' }).waitFor({ timeout: 10000 });

  // 立即模拟离线 -> 进入已中断状态
  await context.setOffline(true);
  await page.locator('#detailBadgeSlot .badge.b-warn', { hasText: '已中断' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.proc-card .badge.b-warn').count(), 0, 'N-4: 中断进度卡内不应再有重复的已中断徽章');
  // 清理残留 toast，避免截图中与中断态冲突
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await page.screenshot({ path: join(SCREENSHOT_DIR, '08-tus-interrupted.png'), fullPage: false });

  // 恢复网络并模拟杀页/刷新 -> 重开详情仍见「已中断」与「重选文件续传」按钮
  await context.setOffline(false);
  allowNetworkErrors = false;
  await page.reload();
  await page.locator('#resumeCheckpointBtn').waitFor();

  // Opus P1-3: 点击续传先弹说明弹窗，再点「选择这个文件」同步触发 filechooser
  const beforeOffsetsLen = tusOffsetsObserved.length;
  await page.click('#resumeCheckpointBtn');
  await page.locator('dialog.manual-dialog', { hasText: '请重新选择' }).waitFor();
  const [fcResume] = await Promise.all([page.waitForEvent('filechooser'), page.click('#reselectResumePickBtn')]);
  await fcResume.setFiles(bigTusM4aPath);
  await page.locator('.safe-close', { hasText: '现在可以安全关掉页面' }).waitFor({ timeout: 12000 });
  const resumedOffsets = tusOffsetsObserved.slice(beforeOffsetsLen);
  assert.ok(resumedOffsets.some((off) => off > 0), `续传应从非 0 Upload-Offset 开始，实际: ${JSON.stringify(resumedOffsets)}`);

  // ===== 5. 替换进行中：隐藏撤回但保留只读预览原版 =====
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE02`);
  await page.locator('.proc-card', { hasText: '新录音处理中' }).waitFor();
  assert.equal(await page.locator('#openRollbackBtn').count(), 0, '替换进行中必须隐藏撤回按钮');
  assert.equal(await page.locator('#replaceAudioBtn').count(), 0, '替换进行中必须隐藏替换按钮');
  await page.screenshot({ path: join(SCREENSHOT_DIR, '09-replacing-detail.png'), fullPage: false });

  await page.click('[data-vpreview="original"]');
  await page.locator('.viewas.is-info', { hasText: '正在只读预览' }).waitFor();
  assert.equal(await page.locator('#edStart').count(), 0, '只读预览态不得有编辑转写按钮');
  await page.click('[data-tab="summary"]');
  assert.equal(await page.locator('#tabbody .sumed[contenteditable]').count(), 0, '只读预览态总结不得可编辑');
  await page.click('[data-tab="report"]');
  await page.locator('#tabbody', { hasText: '历史版本简版' }).waitFor();
  await page.screenshot({ path: join(SCREENSHOT_DIR, '10-version-preview.png'), fullPage: false });

  // ===== 6. 双槽撤回弹窗（含局部切换不丢焦点 + 方向键 + 撤回清空旧总结编辑器 + Astra P1-10 版本号）+ 当前即原版单卡弹窗 =====
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE04`);
  await page.locator('#openRollbackBtn').waitFor();
  // Opus P0-2: 先切到家长总结标签页创建旧 sed，验证撤回后彻底清空旧内容
  await page.click('[data-tab="summary"]');
  await page.locator('#tabbody .sumed').waitFor();
  const oldSummaryBeforeRollback = await page.locator('#tabbody .sumed').textContent();
  await page.click('#openRollbackBtn');
  await page.locator('dialog.manual-dialog [role="radiogroup"]').waitFor();
  // Opus P2-14: 撤回说明拆两行（不能找回 + 可以反悔）
  await page.locator('dialog.manual-dialog', { hasText: '不能找回' }).waitFor();
  await page.locator('dialog.manual-dialog', { hasText: '可以反悔' }).waitFor();
  // P2-11: 点击 radio 与方向键切换不丢焦点
  const origRadio = page.locator('dialog.manual-dialog [data-slot="original"]');
  const prevRadio = page.locator('dialog.manual-dialog [data-slot="previous"]');
  await prevRadio.focus();
  await prevRadio.click();
  assert.equal(await prevRadio.getAttribute('aria-checked'), 'true');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await origRadio.getAttribute('aria-checked'), 'true');
  const activeSlot = await page.evaluate(() => document.activeElement?.getAttribute('data-slot'));
  assert.equal(activeSlot, 'original', '方向键切换后焦点应留在选中 radio 上');
  await page.screenshot({ path: join(SCREENSHOT_DIR, '11-rollback-dual-modal.png'), fullPage: false });
  await page.click('#confirmRollbackBtn');
  await page.locator('.toast', { hasText: '已切换为' }).waitFor();
  // Astra P1-10: audio-rollback 附带 expectedAudioVersion & expectedTargetVersion
  assert.equal(typeof lastRollbackPayload?.expectedAudioVersion, 'number');
  assert.equal(typeof lastRollbackPayload?.expectedTargetVersion, 'number');
  // Opus P0-2: 撤回后总结标签页必须显示恢复后的新内容，不再残留旧 sed！
  await page.locator('#tabbody .sumed', { hasText: '已撤回恢复的「最初原版」家长总结' }).waitFor();
  const newSummaryAfterRollback = await page.locator('#tabbody .sumed').textContent();
  assert.notEqual(newSummaryAfterRollback, oldSummaryBeforeRollback, '撤回后必须清空旧 sed 并展示恢复版本总结');

  // 当前已是原版（recEXAMPLE05）：弹窗标题为「恢复上一版？」，无「最初原版」单选（Opus P2-R3 统一版本叫法）
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE05`);
  await page.locator('#openRollbackBtn', { hasText: '恢复上一版' }).waitFor();
  await page.click('#openRollbackBtn');
  await page.locator('dialog.manual-dialog h2', { hasText: '恢复上一版？' }).waitFor();
  assert.equal(await page.locator('dialog.manual-dialog [data-slot="original"]').count(), 0, '当前即原版时不得提供撤回为最初原版');
  await page.screenshot({ path: join(SCREENSHOT_DIR, '22-rollback-single-original.png'), fullPage: false });
  await page.click('dialog.manual-dialog [data-close]');

  // ===== 6b. Astra P1-1: 替换上传在途期间编辑转写，后台终态 INVALID_CONTAINER 触发刷新绝不清空未保存转写编辑 =====
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE05`);
  await page.locator('#replaceAudioBtn').waitFor();
  await page.click('[data-tab="transcript"]');
  putDelayMs = 600;
  commitRejectCode = 'INVALID_CONTAINER';
  allowNetworkErrors = true;
  const [fcAsyncTerm] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('#replaceAudioBtn'),
  ]);
  await fcAsyncTerm.setFiles(smallM4aPath);
  await page.locator('#confirmStartUploadBtn').waitFor();
  await page.click('#confirmStartUploadBtn');
  // 上传在途期间立刻打开转写编辑并输入未保存内容
  await page.click('#edStart');
  await page.locator('#tabbody .tx').first().fill('老师正在编辑中的未保存转写内容-不可被终态清空');
  // 等待后台 commit 返回 INVALID_CONTAINER 并弹出 toast
  await page.locator('.toast', { hasText: '没有找到可识别的音轨' }).waitFor({ timeout: 8000 });
  await page.waitForTimeout(250);
  const keptTx = await page.locator('#tabbody .tx').first().textContent();
  assert.equal(keptTx, '老师正在编辑中的未保存转写内容-不可被终态清空', 'Astra P1-1: 异步终态刷新详情绝不得清空未保存转写编辑');
  assert.equal(await page.locator('#edSave').isDisabled(), false, '未保存转写仍可继续编辑保存');
  page.once('dialog', (d) => d.accept());
  await page.click('#edCancel');
  putDelayMs = 0;
  allowNetworkErrors = false;

  // ===== 6c. Astra R3 P1-1: 课 A 触发异步 audio-cancel -> 立即切到课 B 并编辑转写 -> A 返回后绝不跳回 A 或清空 B 编辑器 =====
  const dFail3 = lessonsMap.get('recEXAMPLE03');
  const savedFailActive = structuredClone(dFail3.activeManualUpload);
  cancelDelayMs = 500;
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE03`);
  await page.locator('#keepOriginalBtn').waitFor();
  await page.click('#keepOriginalBtn');
  // 在 A 的 audio-cancel 还在路上时立刻切到课 B（recEXAMPLE05）并编辑转写
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE05`);
  await page.locator('#edStart').waitFor();
  await page.click('#edStart');
  await page.locator('#tabbody .tx').first().fill('切到课 B 后正在编辑的转写-绝不可被课 A 异步刷新清空');
  // 等待课 A 的延迟 cancel + reopen 返回
  await page.waitForTimeout(750);
  assert.equal(await page.evaluate(() => location.hash), '#/lessons/recEXAMPLE05', '课 A 异步返回后页面必须仍停留在课 B');
  assert.equal(
    await page.locator('#tabbody .tx').first().textContent(),
    '切到课 B 后正在编辑的转写-绝不可被课 A 异步刷新清空',
    'Astra R3 P1-1: 课 A 异步旧刷新绝不得清空课 B 编辑器或 DOM',
  );
  page.once('dialog', (d) => d.accept());
  await page.click('#edCancel');
  cancelDelayMs = 0;
  dFail3.activeManualUpload = savedFailActive;

  // ===== 7. 首次手动上传「传错了，移除」软重置（附带 expectedAudioVersion） =====
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE07`);
  await page.locator('#removeManualBtn').waitFor();
  await page.click('#removeManualBtn');
  await page.locator('dialog.manual-dialog h2', { hasText: '移除这次手动上传？' }).waitFor();
  await page.click('#dangerConfirmBtn');
  await page.locator('.upload-box').waitFor();
  assert.equal(typeof lastRemovePayload?.expectedAudioVersion, 'number', 'audio-remove 应附带 expectedAudioVersion');

  // ===== 8. 编辑冲突保护（audioVersion 变化 + 吸顶横幅滚动 600px 可见 + 危险按钮禁用） =====
  const d4 = lessonsMap.get('recEXAMPLE04');
  // 扩充转写行数确保页面可向下滚动 > 600px（验证 P0-2 吸顶）
  d4.transcript = Array.from({ length: 45 }, (_, i) => {
    const mm = String(Math.floor((i * 15) / 60)).padStart(2, '0');
    const ss = String((i * 15) % 60).padStart(2, '0');
    const mm2 = String(Math.floor(((i * 15) + 12) / 60)).padStart(2, '0');
    const ss2 = String(((i * 15) + 12) % 60).padStart(2, '0');
    return `[${i % 2 === 0 ? '老师' : '学生'} ${mm}:${ss}-${mm2}:${ss2}] 第 ${i + 1} 句课堂讲解与练习讨论内容。`;
  }).join('\n');
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE04`);
  await page.locator('#audio[src]').waitFor();
  await page.click('[data-tab="transcript"]');
  await page.waitForTimeout(150); // 确保本机快照已写入 recEXAMPLE04
  await page.click('.crumb a');
  await page.locator('#rows tr', { hasText: '丁同学' }).waitFor();

  // 此时 recEXAMPLE04 已有快照，服务端升级版本并给详情接口加延迟
  d4.audioVersion += 1;
  d4.audioUrl = '/mock-audio/recEXAMPLE04_v_conflict.m4a';
  d4.transcript = '[老师 00:01-00:10] 刚替换好的最新转写';
  detailDelayMs = 600;

  // 点开丁同学（先画旧快照），立刻点编辑并改字，等云端新版回来触发编辑冲突保护！
  await page.locator('#rows tr', { hasText: '丁同学' }).click();
  await page.click('#edStart');
  await page.locator('#tabbody .tx').first().fill('老师正在编辑的旧版转写内容');
  await page.locator('#versionConflictAlert', { hasText: '你正在改的是旧版本' }).waitFor();
  // P0-2: 首次触发应弹 Toast 且横幅含警示图标并位于 .head 下方
  await page.locator('.toast', { hasText: '录音刚被替换或撤回' }).waitFor();
  assert.equal(await page.locator('#edSave').isDisabled(), true, '版本冲突后保存按钮必须禁用');
  // P1-1: 冲突态禁用替换/撤回/预览等按钮
  const conflictDisabled = await page.evaluate(() => {
    const ids = ['#replaceAudioBtn', '#openRollbackBtn', '[data-vpreview]'];
    const res = [];
    for (const sel of ids) {
      for (const el of document.querySelectorAll(sel)) {
        res.push({ sel, disabled: el.disabled, title: el.title });
      }
    }
    return res;
  });
  assert.ok(conflictDisabled.length > 0 && conflictDisabled.every((x) => x.disabled), `冲突态按钮应全部禁用: ${JSON.stringify(conflictDisabled)}`);
  assert.notEqual(await page.locator('#audio').getAttribute('src'), '/mock-audio/recEXAMPLE04_v_conflict.m4a', '冲突态绝不换新录音');
  // Opus P1-7: 冲突横幅包含「复制我改的内容」按钮并能复制旧草稿
  await page.evaluate(() => {
    window.__copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (t) => { window.__copiedText = t; } },
    });
  });
  await page.locator('#copyStaleDraft', { hasText: '复制我改的内容' }).waitFor();
  await page.click('#copyStaleDraft');
  await page.locator('.toast', { hasText: '已复制你改的内容' }).waitFor();
  assert.match(await page.evaluate(() => window.__copiedText), /老师正在编辑的旧版转写内容/);
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await page.screenshot({ path: join(SCREENSHOT_DIR, '12-edit-conflict.png'), fullPage: false });

  // P0-2 & Opus P2-7: 页面向下滚动 600px 后冲突横幅吸顶 top=0 无滚缝
  await page.evaluate(() => {
    // 若 .lines 有内滚同时撑开窗口滚动，确保文档高度足以滚动 600px
    const tabBody = document.querySelector('#tabbody');
    if (tabBody && document.documentElement.scrollHeight - window.innerHeight < 650) {
      const spacer = document.createElement('div');
      spacer.id = 'e2eScrollSpacer';
      spacer.style.height = '700px';
      tabBody.append(spacer);
    }
    window.scrollTo(0, 600);
  });
  await page.waitForTimeout(100);
  const stickyState = await page.evaluate(() => {
    const r = document.querySelector('#versionConflictAlert')?.getBoundingClientRect();
    return { scrollY: window.scrollY, top: r?.top ?? -999, bottom: r?.bottom ?? -999 };
  });
  assert.ok(stickyState.scrollY >= 550, `应已向下滚动 >= 550px，实际 ${stickyState.scrollY}`);
  assert.ok(stickyState.top >= -1 && stickyState.top <= 4, `滚动 600px 后冲突横幅应贴顶 top=0 无缝，实际 top=${stickyState.top}`);
  await page.screenshot({ path: join(SCREENSHOT_DIR, '23-conflict-scrolled.png'), fullPage: false });

  detailDelayMs = 0;
  page.once('dialog', (d) => d.accept());
  await page.click('#loadNewVersion');
  await page.locator('#tabbody', { hasText: '刚替换好的最新转写' }).waitFor();

  // ===== 8b. D2-P1-1: 杀页前 tusUrl===null 重选同文件仍恢复 tusEndpoint 成功续传 =====
  // + D2-P1-3 / P1-2: 重选不同文件弹自定义弹窗、核对弹窗取消保留原断点、确认后才 cancel 旧任务
  // + D2-P1-2 / P1-3: UPLOAD_BUSY mine:true 点「继续上次」真正触发续传
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE07`);
  await page.locator('.upload-box').waitFor();
  allowNetworkErrors = true;
  tusCreateFailCount = 4; // 首次 + 3 次退避均失败，使 tusUrl 保持 null 并进入 interrupted
  const [fcNullTus] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fcNullTus.setFiles(bigTusM4aPath);
  await page.click('#confirmStartUploadBtn');
  // 立即离线加速进入中断态，且 tusUrl 尚未建立
  await page.locator('.proc-card', { hasText: '网络不稳' }).waitFor({ timeout: 10000 });
  await context.setOffline(true);
  await page.locator('#detailBadgeSlot .badge.b-warn', { hasText: '已中断' }).waitFor({ timeout: 10000 });
  const cpBeforeReload = await page.evaluate(() => {
    const raw = localStorage.getItem('classroom-manual-upload:recEXAMPLE07');
    return raw ? JSON.parse(raw) : null;
  });
  assert.ok(cpBeforeReload, '应已保存断点');
  assert.equal(cpBeforeReload.tusUrl, null, '会话建立前中断时 tusUrl 应为 null');
  assert.ok(cpBeforeReload.tusEndpoint && cpBeforeReload.tusEndpoint.includes('/mock-tus'), `checkpoint 应持久化 tusEndpoint，实际 ${cpBeforeReload.tusEndpoint}`);
  assert.equal(cpBeforeReload.headers, undefined, 'checkpoint 绝不得存 token/headers');

  // 模拟杀页（先离开页面销毁内存任务）后再恢复网络并重新打开，确保 tusUrl 仍为 null
  await page.goto('about:blank');
  await context.setOffline(false);
  tusCreateFailCount = 0;
  allowNetworkErrors = false;
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE07`);
  await page.locator('#resumeCheckpointBtn').waitFor();
  const cpAfterReopen = await page.evaluate(() => JSON.parse(localStorage.getItem('classroom-manual-upload:recEXAMPLE07') || 'null'));
  assert.equal(cpAfterReopen?.tusUrl, null, '重开页面后断点 tusUrl 仍应为 null');

  // (i) 重选不同文件 -> 先点续传说明弹窗 -> 弹自定义弹窗「这不是刚才那个文件」-> 点放弃原进度进入核对弹窗 -> 点取消 -> 旧任务绝不被 cancel！
  const cancelCountBefore = cancelledUploadIds.length;
  await page.click('#resumeCheckpointBtn');
  const [fcDiff] = await Promise.all([page.waitForEvent('filechooser'), page.click('#reselectResumePickBtn')]);
  await fcDiff.setFiles(diffFilePath);
  await page.locator('dialog.manual-dialog h2', { hasText: '这不是刚才那个文件' }).waitFor();
  await page.click('#dangerConfirmBtn');
  await page.locator('dialog.manual-dialog h2', { hasText: '确认上传课程音频' }).waitFor();
  assert.equal(cancelledUploadIds.length, cancelCountBefore, '确认换文件后、核对弹窗确认前不得提前 cancel 旧任务');
  await page.click('dialog.manual-dialog [data-close]'); // 核对弹窗点取消
  assert.equal(cancelledUploadIds.length, cancelCountBefore, '核对弹窗点取消后应完整保留原断点');
  const cpStillThere = await page.evaluate(() => Boolean(localStorage.getItem('classroom-manual-upload:recEXAMPLE07')));
  assert.equal(cpStillThere, true, '核对弹窗取消后 localStorage 断点必须仍在');

  // (ii) 再选同文件 -> 即使 tusUrl===null 也能恢复 tusEndpoint 创建 TUS 会话并传完
  const createsBefore = tusCreateCount;
  await page.click('#resumeCheckpointBtn');
  const [fcSameNull] = await Promise.all([page.waitForEvent('filechooser'), page.click('#reselectResumePickBtn')]);
  await fcSameNull.setFiles(bigTusM4aPath);
  await page.locator('.safe-close', { hasText: '现在可以安全关掉页面' }).waitFor({ timeout: 12000 });
  assert.ok(tusCreateCount > createsBefore, 'tusUrl===null 杀页续传后应成功调用 POST /mock-tus 创建会话');

  // (iii) 再验证「重选不同文件 -> 核对弹窗点主按钮 -> 才 cancel 旧任务」以及 UPLOAD_BUSY mine:true「继续上次」
  const d9 = lessonsMap.get('recEXAMPLE09');
  d9.activeManualUpload = null;
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE09`);
  await page.locator('.upload-box').waitFor();
  allowNetworkErrors = true;
  tusFailOnceAtChunk = tusPatchCount + 1;
  const [fcPrep9] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fcPrep9.setFiles(bigTusM4aPath);
  await page.click('#confirmStartUploadBtn');
  await page.locator('.proc-card', { hasText: '网络不稳' }).waitFor({ timeout: 10000 });
  await context.setOffline(true);
  await page.locator('#detailBadgeSlot .badge.b-warn', { hasText: '已中断' }).waitFor({ timeout: 10000 });
  const oldUid9 = d9.activeManualUpload.uploadId;
  await page.goto('about:blank');
  await context.setOffline(false);
  allowNetworkErrors = false;
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE09`);
  await page.locator('#resumeCheckpointBtn').waitFor();

  // 测试 UPLOAD_BUSY mine:true -> 点「继续上次」弹出重选说明 -> 触发 filechooser 并完成续传
  const savedActive9 = d9.activeManualUpload;
  d9.activeManualUpload = null;
  signBusyMineOnce = { lessonId: 'recEXAMPLE09', uploadId: oldUid9 };
  allowNetworkErrors = true;
  await page.reload();
  await page.locator('#uploadAudioBtn').waitFor();
  const [fcBusy] = await Promise.all([page.waitForEvent('filechooser'), page.click('#uploadAudioBtn')]);
  await fcBusy.setFiles(diffFilePath);
  await page.locator('#confirmStartUploadBtn').waitFor();
  await page.click('#confirmStartUploadBtn');
  await page.locator('dialog.manual-dialog h2', { hasText: '你上次的上传还没完成' }).waitFor();
  // 点「继续上次」打开重选说明弹窗 -> 点「选择这个文件」打开选择器
  await page.click('#dangerCancelBtn');
  await page.locator('#reselectResumePickBtn').waitFor();
  const [fcContinueLast] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('#reselectResumePickBtn'),
  ]);
  allowNetworkErrors = false;
  d9.activeManualUpload = savedActive9;
  // 这次在续传选择器里选不同文件 -> 走完整确认 -> 验证旧任务在核对主按钮后才被 cancel！
  const cancelBeforeConfirm = cancelledUploadIds.length;
  await fcContinueLast.setFiles(diffFilePath);
  await page.locator('dialog.manual-dialog h2', { hasText: '这不是刚才那个文件' }).waitFor();
  await page.click('#dangerConfirmBtn');
  await page.locator('dialog.manual-dialog h2', { hasText: '确认上传课程音频' }).waitFor();
  assert.equal(cancelledUploadIds.length, cancelBeforeConfirm, '核对弹窗确认前仍未 cancel');
  await page.click('#confirmStartUploadBtn');
  await page.locator('.safe-close', { hasText: '现在可以安全关掉页面' }).waitFor({ timeout: 10000 });
  assert.ok(cancelledUploadIds.includes(oldUid9), '核对弹窗主按钮确认后应 cancel 旧任务');

  // 恢复 recEXAMPLE09 为未录音给后面批量托盘场景使用
  d9.activeManualUpload = null;
  d9.stage = 'unrecorded';
  await page.evaluate(() => localStorage.removeItem('classroom-manual-upload:recEXAMPLE09'));

  // ===== 9. 并发限制 2 + 高频 progress 按钮 DOM 引用稳定（Opus P0-1）+ 批量补传托盘 + Toast 不遮挡 =====
  putDelayMs = 2500;
  await page.goto(`${root}/classroom/admin/`);
  await page.locator('#rows tr', { hasText: '壬同学' }).waitFor();

  // 先发起第 1 个任务，然后抓住另一行按钮和托盘按钮的 DOM 引用，验证后续进度刷新不重建按钮
  const [fc1] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('#rows tr', { hasText: '壬同学' }).locator('[data-up]').click(),
  ]);
  await fc1.setFiles(mp3FilePath);
  await page.click('#confirmStartUploadBtn');
  await page.locator('.tray').waitFor();

  await page.evaluate(() => {
    window.__otherBtnRef = document.querySelector('#rows tr[data-id="recEXAMPLE10"] [data-up]');
    window.__trayToggleRef = document.querySelector('#trayToggle');
  });
  await page.waitForTimeout(400);
  const stableRefs = await page.evaluate(() => ({
    otherBtnSame: window.__otherBtnRef === document.querySelector('#rows tr[data-id="recEXAMPLE10"] [data-up]'),
    trayBtnSame: window.__trayToggleRef === document.querySelector('#trayToggle'),
  }));
  assert.equal(stableRefs.otherBtnSame, true, 'Opus P0-1: 上传进度刷新期间其他行上传按钮 DOM 节点不得被重建');
  assert.equal(stableRefs.trayBtnSame, true, 'Opus P0-1: 上传进度刷新期间托盘 #trayToggle DOM 节点不得被重建');

  for (const stu of ['癸同学', '子同学']) {
    const [fc] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('#rows tr', { hasText: stu }).locator('[data-up]').click(),
    ]);
    await fc.setFiles(mp3FilePath);
    await page.click('#confirmStartUploadBtn');
  }
  // 3 个任务同时发起：2 个上传中，第 3 个排队中且 toast 提示排队；托盘出现且 Toast 在托盘上方不重叠
  await page.locator('.toast', { hasText: '已加入队列，前面还有' }).waitFor();
  await page.locator('#trayList', { hasText: '排队中' }).waitFor();
  const overlap = await page.evaluate(() => {
    const tray = document.querySelector('.tray')?.getBoundingClientRect();
    const toast = document.querySelector('.toast')?.getBoundingClientRect();
    const trayH = getComputedStyle(document.documentElement).getPropertyValue('--tray-h').trim();
    const mainPadBottom = parseFloat(getComputedStyle(document.querySelector('main')).paddingBottom);
    return { tray, toast, trayH, mainPadBottom };
  });
  assert.ok(overlap.tray && parseInt(overlap.trayH, 10) > 40, `--tray-h 应由 ResizeObserver 写入，实际: ${overlap.trayH}`);
  assert.ok(overlap.mainPadBottom >= parseInt(overlap.trayH, 10) + 28, `桌面端托盘应给 main 留足底部内边距: pad=${overlap.mainPadBottom}, trayH=${overlap.trayH}`);
  if (overlap.toast) {
    assert.ok(overlap.toast.bottom <= overlap.tray.top + 2, `Toast 不应被托盘遮挡: toast.bottom=${overlap.toast.bottom}, tray.top=${overlap.tray.top}`);
  }
  await page.screenshot({ path: join(SCREENSHOT_DIR, '13-batch-tray-toast.png'), fullPage: false });
  putDelayMs = 0;
  await page.waitForTimeout(3000);

  // ===== 9b. R2 补拍与断言：page==null 降级 / 16 已中断+首次失败行 / 17 unsure / 18 AMR+内置浏览器 / 19 超管 1080 / 20 728 详情 / 24 色弱三联 =====
  // D2-P1-4: page == null 降级提示条
  forceNullPage = true;
  await page.reload();
  await page.locator('#pageUnavailableBar', { hasText: '未录音列表暂不可用，请稍后刷新' }).waitFor();
  forceNullPage = false;

  // 16: 列表「已中断」行（清晰 ‖ 图标）+ 首次「上传失败」行 + 过期琥珀态 sync-foot
  const d10 = lessonsMap.get('recEXAMPLE10');
  d10.stage = 'unrecorded';
  d10.activeManualUpload = {
    uploadId: 'mu_interrupted_list_1',
    status: 'signing',
    uploadMode: 'tus',
    isReplace: false,
    updatedAt: Date.now() - 600_000,
    fileName: '癸同学_经济课.m4a',
    ext: 'm4a',
    sizeBytes: 62_000_000,
    clientDurationSec: 5400,
    audioSec: null,
    error: '',
    errorCode: null,
    attempts: 0,
    unsure: false,
    canResubmit: false,
    actorName: '示例老师',
    isProxy: false,
    createdAt: Date.now() - 900_000,
    expiresAt: Date.now() + DAY,
  };
  const d11 = lessonsMap.get('recEXAMPLE11');
  d11.stage = 'unrecorded';
  d11.activeManualUpload = {
    uploadId: 'mu_first_failed_1',
    status: 'failed',
    uploadMode: 'put',
    isReplace: false,
    updatedAt: Date.now() - 300_000,
    fileName: '子同学_损坏文件.m4a',
    ext: 'm4a',
    sizeBytes: 8_000_000,
    clientDurationSec: null,
    audioSec: null,
    error: '这个文件里没有找到可识别的音轨',
    errorCode: 'INVALID_CONTAINER',
    attempts: 1,
    unsure: false,
    canResubmit: false,
    actorName: '示例老师',
    isProxy: false,
    createdAt: Date.now() - 400_000,
    expiresAt: Date.now() + DAY,
  };
  forceStaleSync = true;
  allowNetworkErrors = true;
  await page.reload();
  await page.locator('#rows tr', { hasText: '癸同学' }).locator('.badge.b-warn', { hasText: '已中断' }).waitFor();
  await page.locator('#rows tr', { hasText: '子同学' }).locator('.badge.b-fail', { hasText: '上传失败' }).waitFor();
  // Opus §5: 429 之后同步栏不再矛盾地写「3 小时没更新」，而是用兜底时间更新为「刚刚」并带倒计时按钮
  await page.locator('#syncScheduleBtn', { hasText: '秒后可再刷新' }).waitFor();
  const syncText16 = await page.locator('#syncFoot').textContent();
  assert.doesNotMatch(syncText16, /小时没更新/, `429 刚刷新过后同步栏不应再显示「小时没更新」，实际: ${syncText16}`);
  await page.screenshot({ path: join(SCREENSHOT_DIR, '16-interrupted-row.png'), fullPage: false });
  allowNetworkErrors = false;
  forceStaleSync = false;

  // 24: 全部状态徽章集中一屏（含 录制中 / 重试中 / 失败 / 等待核对 / 已中断 / 上传失败 / 替换处理中 / 未录音 / 等待上传 / 未计入 / 已完成）
  // + 真实 Chrome CDP 灰度 & Deuteranopia 模拟（Opus P1-8）
  const extraRec = structuredClone(lessonsMap.get('recEXAMPLE01'));
  extraRec._id = 'recBADGE_REC'; extraRec.student = '寅同学'; extraRec.course = 'AP 物理';
  extraRec.stage = 'recording'; extraRec.startAt = Date.now() - 20 * 60_000; extraRec.endAt = Date.now() + 40 * 60_000;
  extraRec.activeManualUpload = null;
  const extraRetry = structuredClone(extraRec);
  extraRetry._id = 'recBADGE_RETRY'; extraRetry.student = '卯同学'; extraRetry.course = '雅思写作';
  extraRetry.stage = 'failed'; extraRetry.attempts = 1; extraRetry.startAt = recentStart(14); extraRetry.endAt = recentStart(12);
  const extraFail = structuredClone(extraRec);
  extraFail._id = 'recBADGE_FAIL'; extraFail.student = '辰同学'; extraFail.course = 'GRE 填空';
  extraFail.stage = 'failed'; extraFail.attempts = 3; extraFail.startAt = recentStart(15); extraFail.endAt = recentStart(13);
  const extraWait = structuredClone(extraRec);
  extraWait._id = 'recBADGE_WAIT'; extraWait.student = '巳同学'; extraWait.course = 'SAT 阅读';
  extraWait.stage = 'recording'; extraWait.startAt = recentStart(9); extraWait.endAt = recentStart(7);
  lessonsMap.set(extraRec._id, extraRec);
  lessonsMap.set(extraRetry._id, extraRetry);
  lessonsMap.set(extraFail._id, extraFail);
  lessonsMap.set(extraWait._id, extraWait);

  await page.reload();
  await page.locator('#rows tr', { hasText: '寅同学' }).locator('.badge.b-warn', { hasText: '录制中' }).waitFor();
  await page.locator('#rows tr', { hasText: '卯同学' }).locator('.badge.b-warn', { hasText: '重试中' }).waitFor();
  await page.locator('#rows tr', { hasText: '辰同学' }).locator('.badge.b-fail', { hasText: '失败' }).waitFor();
  await page.locator('#rows tr', { hasText: '己同学' }).locator('.badge.b-warn', { hasText: '等待核对' }).waitFor();
  await page.screenshot({ path: join(SCREENSHOT_DIR, '24-all-badges-colorblind.png'), fullPage: true });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setEmulatedVisionDeficiency', { type: 'achromatopsia' });
  await page.screenshot({ path: join(SCREENSHOT_DIR, '24b-all-badges-grayscale.png'), fullPage: true });
  await cdp.send('Emulation.setEmulatedVisionDeficiency', { type: 'deuteranopia' });
  await page.screenshot({ path: join(SCREENSHOT_DIR, '24c-all-badges-deuteranopia.png'), fullPage: true });
  await cdp.send('Emulation.setEmulatedVisionDeficiency', { type: 'none' });
  lessonsMap.delete(extraRec._id);
  lessonsMap.delete(extraRetry._id);
  lessonsMap.delete(extraFail._id);
  lessonsMap.delete(extraWait._id);

  // 17: unsure 面板（琥珀无红字、无「收单」术语、老师端单框无重复、停止转圈、去掉 5-10 分钟；超管视角 vs 老师视角）
  await page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE06`);
  await page.locator('#manualResubmitBtn').waitFor();
  assert.equal(await page.locator('.proc-card .safe-close').count(), 0, 'unsure 不应显示蓝色 safe-close');
  assert.equal(await page.locator('main .err').count(), 0, 'unsure 面板不应使用红字 .err');
  assert.doesNotMatch(await page.locator('main').textContent(), /收单/, 'Opus P2-R2: 不得出现「收单」内部术语');
  await page.locator('#detailBadgeSlot .badge.b-warn', { hasText: '等待核对' }).waitFor();
  await page.screenshot({ path: join(SCREENSHOT_DIR, '17-unsure-admin-vs-teacher.png'), fullPage: false });
  const d6 = lessonsMap.get('recEXAMPLE06');
  d6.activeManualUpload.canResubmit = false;
  await page.reload();
  await page.locator('.proc-card .keep-open', { hasText: '转写提交卡住了，正在等管理员核对' }).waitFor();
  assert.equal(await page.locator('main .alert-box.warn').count(), 0, 'Opus P2-R2: 老师视角 unsure 仅保留进度卡单框，不得出现重复顶部框');
  assert.doesNotMatch(await page.locator('main').textContent(), /收单/, 'Opus P2-R2: 老师视角不得出现「收单」');
  assert.equal(await page.locator('#manualResubmitBtn').count(), 0, '非超管/无权时不得显示重提按钮');
  await page.screenshot({ path: join(SCREENSHOT_DIR, '17b-unsure-teacher.png'), fullPage: false });
  d6.activeManualUpload.canResubmit = true;

  // 20: 728 详情页（播放器与信息条按钮换行）
  const ctx728Detail = await openPage({ viewport: { width: 728, height: 800 } });
  await ctx728Detail.page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE04`);
  await ctx728Detail.page.locator('#audio[src]').waitFor();
  await ctx728Detail.page.screenshot({ path: join(SCREENSHOT_DIR, '20-detail-728.png'), fullPage: false });
  await ctx728Detail.context.close();

  // 19: 超管「全部老师」视图 1080 截图 + 长课程名/长学生名截断不挤出操作列（Opus P1-5 / P2-R5）+ Astra P1-5 代传切视角固定 x-view-as
  const longCourseRow = structuredClone(lessonsMap.get('recEXAMPLE04'));
  longCourseRow._id = 'recLONG_NAME';
  longCourseRow.student = '欧阳轩辕超级长名字同学';
  longCourseRow.course = '托福听力进阶强化班与长难句精讲冲刺专题强化训练课程';
  longCourseRow.audioSource = 'manual';
  longCourseRow.startAt = recentStart(3);
  longCourseRow.endAt = recentStart(1);
  lessonsMap.set(longCourseRow._id, longCourseRow);
  currentRole = 'admin';
  const adminCtx = await openPage({ viewport: { width: 1080, height: 800 } });
  await adminCtx.page.goto(`${root}/classroom/admin/`);
  await adminCtx.page.locator('#rows tr', { hasText: '欧阳轩辕' }).waitFor();
  const adminCheck1080 = await adminCtx.page.evaluate(() => {
    const teacherVisible = getComputedStyle(document.querySelector('.col-teacher')).display !== 'none';
    const shareHidden = getComputedStyle(document.querySelector('.col-share')).display === 'none';
    const tw = document.querySelector('.tablewrap');
    const longRow = document.querySelector('#rows tr[data-id="recLONG_NAME"]');
    const wname = longRow?.querySelector('.wname');
    const cname = longRow?.querySelector('.cname');
    const actCell = longRow?.querySelector('.act-cell');
    const twRect = tw?.getBoundingClientRect();
    const actRect = actCell?.getBoundingClientRect();
    return {
      teacherVisible,
      shareHidden,
      tblOverflow: tw ? tw.scrollWidth - tw.clientWidth : 0,
      wnameTruncated: wname ? wname.scrollWidth > wname.clientWidth : false,
      cnameTruncated: cname ? cname.scrollWidth > cname.clientWidth : false,
      actVisibleInsideTable: Boolean(twRect && actRect && actRect.right <= twRect.right + 1),
    };
  });
  assert.equal(adminCheck1080.teacherVisible, true, '超管 1080 应显示老师列');
  assert.equal(adminCheck1080.shareHidden, true, '超管 1080 应隐藏学习占比列');
  assert.ok(adminCheck1080.tblOverflow <= 0, `超管 1080 不得横向溢出: ${adminCheck1080.tblOverflow}`);
  assert.equal(adminCheck1080.wnameTruncated, true, '长学生名应通过 .wname 截断');
  assert.equal(adminCheck1080.cnameTruncated, true, '长课程名应通过 .cname 截断');
  assert.equal(adminCheck1080.actVisibleInsideTable, true, '长课程名与长学生名不得将操作列挤出表格可视区域');
  await adminCtx.page.screenshot({ path: join(SCREENSHOT_DIR, '19-admin-1080.png'), fullPage: false });
  lessonsMap.delete(longCourseRow._id);

  // 切到示例老师视角发起代传，中途切到李老师视角，验证 commit 仍带 ou_teacher0
  d9.stage = 'unrecorded'; d9.activeManualUpload = null;
  putDelayMs = 800;
  await adminCtx.page.selectOption('#viewAs', 'ou_teacher0');
  await adminCtx.page.locator('#rows tr', { hasText: '壬同学' }).waitFor();
  const commitIdxBeforeProxy = commitViewAsHeaders.length;
  const [fcProxy] = await Promise.all([
    adminCtx.page.waitForEvent('filechooser'),
    adminCtx.page.locator('#rows tr', { hasText: '壬同学' }).locator('[data-up]').click(),
  ]);
  await fcProxy.setFiles(mp3FilePath);
  await adminCtx.page.click('#confirmStartUploadBtn');
  await adminCtx.page.locator('.tray').waitFor();
  // 切换视角到另一位老师（accept confirm）
  adminCtx.page.once('dialog', (d) => d.accept());
  await adminCtx.page.selectOption('#viewAs', 'ou_teacher1');
  await adminCtx.page.waitForTimeout(1400);
  const proxyCommit = commitViewAsHeaders.slice(commitIdxBeforeProxy).find((x) => x.lessonId === 'recEXAMPLE09');
  assert.equal(proxyCommit?.viewAs, 'ou_teacher0', `切视角后代传 commit 必须仍带固定 x-view-as=ou_teacher0，实际: ${JSON.stringify(proxyCommit)}`);
  putDelayMs = 0;
  await adminCtx.context.close();
  currentRole = 'teacher';

  // 18: AMR 不可试听提示 + 飞书内置浏览器引导条（模拟 Feishu UA）
  const dAmr = lessonsMap.get('recEXAMPLE05');
  const prevExt = dAmr.audioExt;
  dAmr.audioExt = 'amr';
  const inApp = await openPage({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Lark/7.10 Feishu/7.10',
  });
  await inApp.page.goto(`${root}/classroom/admin/#/lessons/recEXAMPLE05`);
  await inApp.page.locator('.webview-bar', { hasText: 'Safari / 系统浏览器' }).waitFor();
  await inApp.page.locator('.amr-note', { hasText: 'AMR 格式网页不能直接试听' }).waitFor();
  assert.match(await inApp.page.locator('#mp3').textContent(), /AMR/);
  await inApp.page.screenshot({ path: join(SCREENSHOT_DIR, '18-amr-and-inapp.png'), fullPage: false });
  await inApp.context.close();
  dAmr.audioExt = prevExt;

  // 恢复部分行给 390 手机端截图使用（包含未录音虚线卡 + 未计入替换弹窗）
  d9.stage = 'unrecorded'; d9.activeManualUpload = null;
  d10.stage = 'unrecorded'; d10.activeManualUpload = null;
  d11.stage = 'recording'; d11.activeManualUpload = null;
  await context.close();

  // ===== 10. 手机端 390x844（顶栏退出完整可见 + 无重复时长 + 托盘默认收起 + 展开托盘叠 toast 不重叠 + 抽屉） =====
  const mobile = await openPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await mobile.page.goto(`${root}/classroom/admin/`);
  await mobile.page.locator('.m-card', { hasText: '壬同学' }).waitFor();

  // P1-8: 390 顶栏不溢出且「退出」按钮完全在视口内
  const topbar390 = await mobile.page.evaluate(() => {
    const aside = document.querySelector('aside');
    const logout = document.querySelector('#logout')?.getBoundingClientRect();
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      asideScrollW: aside.scrollWidth,
      asideClientW: aside.clientWidth,
      logoutLeft: logout?.left ?? -1,
      logoutRight: logout?.right ?? 9999,
      vw: window.innerWidth,
    };
  });
  assert.ok(topbar390.docOverflow <= 0, `390 手机视图不得横向溢出: ${JSON.stringify(topbar390)}`);
  assert.ok(topbar390.asideScrollW <= topbar390.asideClientW, `390 顶栏 aside 不得横向溢出: ${JSON.stringify(topbar390)}`);
  assert.ok(topbar390.logoutLeft >= 0 && topbar390.logoutRight <= topbar390.vw, `390 顶栏「退出」必须完整在视口内: ${JSON.stringify(topbar390)}`);

  // P1-7: 390 卡片时长不重复出现两次
  const dupDurCards = await mobile.page.evaluate(() => {
    const dups = [];
    for (const card of document.querySelectorAll('.m-card')) {
      const foot = card.querySelector('.m-card-foot .muted')?.textContent?.trim();
      const meta = card.querySelector('.m-card-meta')?.textContent ?? '';
      if (foot && meta.includes(foot)) dups.push({ foot, meta });
    }
    return dups;
  });
  assert.deepEqual(dupDurCards, [], `390 卡片不应重复显示时长: ${JSON.stringify(dupDurCards)}`);

  const touchHeights = await mobile.page.evaluate(() => {
    const btn = document.querySelector('.m-card [data-up], #todoToggleM');
    return btn ? btn.getBoundingClientRect().height : 0;
  });
  assert.ok(touchHeights >= 44, `390 粗指针触控按钮高度应 >= 44px，实际 ${touchHeights}px`);
  await assertValidSvgs(mobile.page, 'list-390');
  await mobile.page.screenshot({ path: join(SCREENSHOT_DIR, '14-mobile-390-list.png'), fullPage: false });

  // 手机端打开「未计入」课替换核对弹窗 -> 底部抽屉（验证 P1-6 文案 + P2-2 先琥珀再灰）
  const [fcMob] = await Promise.all([
    mobile.page.waitForEvent('filechooser'),
    mobile.page.locator('.m-card', { hasText: '丑同学' }).locator('[data-up]').click(),
  ]);
  await fcMob.setFiles(smallM4aPath);
  await mobile.page.locator('dialog.manual-dialog').waitFor();
  const drawerInfoText = await mobile.page.locator('dialog.manual-dialog .alert-box.info').textContent();
  assert.match(drawerInfoText, /原录音保留 30 天，随时可以撤回。新录音处理好后会生成家长总结和学情报告/);
  await mobile.page.screenshot({ path: join(SCREENSHOT_DIR, '15-mobile-390-drawer.png'), fullPage: false });
  await mobile.page.click('dialog.manual-dialog [data-close]');

  // D2-P1-5: 390 下发起双任务 -> 托盘默认 aria-expanded="false" -> 展开托盘叠 toast 验证 toast.bottom <= tray.top
  putDelayMs = 2500;
  for (const stu of ['壬同学', '癸同学']) {
    const [fc] = await Promise.all([
      mobile.page.waitForEvent('filechooser'),
      mobile.page.locator('.m-card', { hasText: stu }).locator('[data-up]').click(),
    ]);
    await fc.setFiles(mp3FilePath);
    await mobile.page.click('#confirmStartUploadBtn');
  }
  await mobile.page.locator('.tray').waitFor();
  assert.equal(await mobile.page.locator('#trayToggle').getAttribute('aria-expanded'), 'false', '390 手机端托盘默认必须收起');
  // 展开托盘并立刻触发一条 toast（点刷新课表），断言 toastRect.bottom <= trayRect.top
  await mobile.page.click('#trayToggle');
  assert.equal(await mobile.page.locator('#trayToggle').getAttribute('aria-expanded'), 'true');
  await mobile.page.evaluate(() => document.querySelector('#syncScheduleBtn')?.click());
  await mobile.page.locator('.toast').waitFor();
  await mobile.page.waitForTimeout(80);
  const mobTrayToast = await mobile.page.evaluate(() => {
    const tray = document.querySelector('.tray')?.getBoundingClientRect();
    const toast = document.querySelector('.toast')?.getBoundingClientRect();
    return { tray, toast };
  });
  assert.ok(mobTrayToast.tray && mobTrayToast.toast, '应同时存在展开的托盘与 toast');
  assert.ok(
    mobTrayToast.toast.bottom <= mobTrayToast.tray.top + 2,
    `390 展开托盘时 toast 不得遮挡托盘: toast.bottom=${mobTrayToast.toast.bottom}, tray.top=${mobTrayToast.tray.top}`,
  );
  await mobile.page.waitForTimeout(300); // 等进度条 CSS transition 稳定后再截图（Opus P2-R8）
  await mobile.page.screenshot({ path: join(SCREENSHOT_DIR, '21-mobile-390-tray-toast.png'), fullPage: false });
  putDelayMs = 0;
  await mobile.page.waitForTimeout(2800);
  await mobile.context.close();

  assert.deepEqual(consoleErrors, [], `页面不应出现 console.error: ${consoleErrors.join('; ')}`);
  assert.deepEqual(pageErrors, [], `页面不应出现 pageerror: ${pageErrors.join('; ')}`);
  console.log('manual-upload-web.mjs Round 2 全部场景通过！已保存完整验收截图到:', SCREENSHOT_DIR);
} finally {
  await browser.close();
  server.close();
  server.closeAllConnections();
}
