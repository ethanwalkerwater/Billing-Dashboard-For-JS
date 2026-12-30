import assert from "node:assert/strict";
import test from "node:test";
import { sniffContainer } from "../src/server/audio-container";

function box(type: string, ...content: Buffer[]) {
  const b = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...content]);
  b.writeUInt32BE(b.length);
  return b;
}
const ftyp = box("ftyp", Buffer.from("M4A "), Buffer.alloc(4));
const mdat = box("mdat", Buffer.alloc(100));
const track = (handler = "soun") =>
  box(
    "trak",
    box(
      "mdia",
      box("hdlr", Buffer.alloc(8), Buffer.from(handler)),
      box("minf", box("stbl", box("stsd", Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box("mp4a"))))
    )
  );
const sniff = async (buf: Buffer, ext = "m4a") =>
  sniffContainer(
    async (off, len) => {
      assert.ok(off >= 0 && off + len <= buf.length && len <= 2 * 1024 ** 2);
      return buf.subarray(off, off + len);
    },
    buf.length,
    ext
  );

test("前置 moov、含视频的音轨和 3gp", async () => {
  const b = Buffer.concat([ftyp, box("moov", track("vide"), track()), mdat]);
  for (const ext of ["m4a", "3gp", "mp4"]) assert.equal((await sniff(b, ext)).ok, true);
});
for (const size of [1_300_000, 2_200_000])
  test("59 MB 尾置 moov 跳过媒体数据，索引长度 " + size, async () => {
    const tail = box("moov", box("free", Buffer.alloc(size)), track());
    const start = 59_000_000 - tail.length;
    const header = Buffer.concat([ftyp, box("mdat")]);
    header.writeUInt32BE(start - ftyp.length, ftyp.length);
    let bytes = 0;
    const result = await sniffContainer(
      async (off, len) => {
        bytes += len;
        assert.ok(len <= 2 * 1024 ** 2 && off + len <= 59_000_000);
        if (off >= start) return tail.subarray(off - start, off - start + len);
        assert.ok(off <= ftyp.length);
        return Buffer.concat([header, Buffer.alloc(16)]).subarray(off, off + len);
      },
      59_000_000,
      "m4a"
    );
    assert.equal(result.ok, true);
    assert.ok(bytes < 2 * 1024 ** 2);
  });
test("纯视频、QuickTime、空文件、零长度、越界和损坏的轨道均拒收", async () => {
  for (const b of [
    Buffer.alloc(0),
    Buffer.concat([ftyp, mdat, box("moov", track("vide"))]),
    Buffer.concat([box("ftyp", Buffer.from("qt  ")), box("moov", track())]),
    Buffer.concat([ftyp, box("moov", Buffer.from("broken"))]),
    ...[0, 7, 100000].map((size) => {
      const moov = box("moov", track());
      moov.writeUInt32BE(size);
      return Buffer.concat([ftyp, moov]);
    }),
  ])
    assert.equal((await sniff(b)).ok, false);
  assert.equal((await sniff(mdat, "mov")).ok, false);
});
test("无标签 MP3 与超过 64 KiB 的 ID3 标签", async () => {
  const frame = Buffer.from([0xff, 0xfb, 0x90, 0]);
  const tag = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 5, 0, 0]), Buffer.alloc(5 * 16384)]);
  for (const b of [frame, Buffer.concat([tag, frame])]) assert.equal((await sniff(b, "mp3")).ok, true);
  assert.equal((await sniff(tag, "mp3")).ok, false);
});
test("Ogg 仅接收 Opus，并支持 WAV、FLAC、AMR、AAC", async () => {
  const ogg = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(24)]);
  assert.equal((await sniff(Buffer.concat([ogg, Buffer.from("vorbis")]), "ogg")).ok, false);
  for (const [ext, b] of [
    ["ogg", Buffer.concat([ogg, Buffer.from("OpusHead")])],
    ["wav", Buffer.from("RIFF0000WAVE")],
    ["flac", Buffer.from("fLaC")],
    ["amr", Buffer.from("#!AMR\n")],
    ["aac", Buffer.from([255, 241, 80, 0, 0, 0, 0])],
  ] as const)
    assert.equal((await sniff(b, ext)).ok, true, ext);
});

test("超大 moov 多轨道共享 64 次读取预算，首条合格音轨立即结束", async () => {
  const malformed = box("trak", ...Array.from({ length: 62 }, () => box("free", Buffer.alloc(600))));
  for (const valid of [false, true]) {
    const file = Buffer.concat([ftyp, box("moov", ...(valid ? [track()] : []), ...Array(60).fill(malformed))]);
    let reads = 0;
    const result = await sniffContainer(async (off, len) => {
      assert.ok(++reads <= 64);
      return file.subarray(off, off + len);
    }, file.length, "m4a");
    assert.equal(result.ok, valid);
    if (result.ok) assert.ok(reads < 20);
    else assert.deepEqual([result.code, reads], ["INVALID_CONTAINER", 64]);
  }
});
