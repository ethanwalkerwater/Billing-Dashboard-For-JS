import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import {
  alignTimeline, cleanTencent, diarModeFor, dropSilentSentences, encodeTimeline, fallbackText, localTranscript, parseTimeline,
  stepAction, stepExpired, stepWords, weekStartShanghai, type Timeline,
} from "../src/server/local-diar";

// 30 段 × 30 秒；每段 120000 字节
const segs = Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, mp3Bytes: 120_000, samples: 480_000 }));
const base: Timeline = {
  header: { modelVersion: "t1", naming: "voiceprint" }, segs,
  turns: [{ start: 0, end: 290, role: "老师" }, { start: 600, end: 601.5, role: "学生" }, { start: 602, end: 900, role: "老师" }],
  silences: [{ start: 290, end: 600 }],
};

test("时间线编码解码往返", () => {
  const t = parseTimeline(gzipSync(encodeTimeline(base)));
  assert.equal(t.segs.length, 30);
  assert.deepEqual(t.turns.map((x) => [x.start, x.end, x.role]), [[0, 290, "老师"], [600, 601.5, "学生"], [602, 900, "老师"]]);
  assert.deepEqual(t.silences, [{ start: 290, end: 600 }]);
  assert.throws(() => parseTimeline(gzipSync(Buffer.from("XXXX"))), /格式/);
});

test("整段直传：字节总和对上才用", () => {
  assert.ok(alignTimeline(base, 30 * 120_000, null));
  assert.equal(alignTimeline(base, 30 * 120_000 - 1, null), null);
});

test("缺块 n=1（段 11–20）：后面整体前移，第 21 段开头的学生短答对齐；静音不跨缺口凑 30 秒", () => {
  const t = alignTimeline(base, 20 * 120_000, [0, 2])!;
  assert.ok(t);
  // 原 600–601.5（第 21 段开头）→ 新 300–301.5
  const stu = t.turns.find((x) => x.role === "学生")!;
  assert.deepEqual([stu.start, stu.end], [300, 301.5]);
  // 原 290–600 的静音：缺口前只剩 290–300（10 秒）丢掉，缺口后 600–600 没有 → 没有静音区间
  assert.deepEqual(t.silences, []);
  // 老师 0–290 不变；602–900 → 302–600
  assert.deepEqual(t.turns.filter((x) => x.role === "老师").map((x) => [x.start, x.end]), [[0, 290], [302, 600]]);
});

test("阶跃逐字：缺时间、倒置、越界都判不可用", () => {
  const ok = { result: [{ utterances: [{ words: [{ text: "你", start_time: 0, end_time: 200 }, { text: "好。", start_time: 200, end_time: 200 }] }] }] };
  assert.equal(stepWords(ok, 10)!.length, 2);
  assert.equal(stepWords({ result: [{ utterances: [{ words: [{ text: "你", start_time: 500, end_time: 100 }] }] }] }, 10), null);
  assert.equal(stepWords({ result: [{ utterances: [{ words: [{ text: "你" }] }] }] }, 10), null);
  assert.equal(stepWords({ result: [{ utterances: [{ words: [{ text: "你", start_time: 20_000, end_time: 20_500 }] }] }] }, 10), null);
});

test("长静音里的整句删掉，静音刚结束的学生短答保留", () => {
  const W = (t: string, a: number, b: number) => ({ text: t, start: a, end: b });
  const words = [W("编", 300, 300.2), W("的。", 300.2, 300.4), W("好", 599.8, 600.2), W("的。", 600.2, 600.6)];
  const out = dropSilentSentences(words, [{ start: 290, end: 600 }]);
  assert.deepEqual(out.map((w) => w.text), ["好", "的。"]);
});

test("长课有话段却零字 → 不可用；正常结果输出 [老师 mm:ss-mm:ss] 行", () => {
  const empty = { result: [{ utterances: [] }] };
  assert.equal(localTranscript(empty, base, 900), null);
  const t: Timeline = { header: {}, segs: [], turns: [{ start: 0, end: 2, role: "老师" }, { start: 2, end: 4, role: "学生" }], silences: [] };
  const r = { result: [{ utterances: [{ words: [
    { text: "我", start_time: 0, end_time: 300 }, { text: "们", start_time: 300, end_time: 600 }, { text: "开", start_time: 600, end_time: 900 }, { text: "始。", start_time: 900, end_time: 1200 },
    { text: "好", start_time: 2100, end_time: 2400 }, { text: "的", start_time: 2400, end_time: 2700 }, { text: "老", start_time: 2700, end_time: 3000 }, { text: "师。", start_time: 3000, end_time: 3300 },
  ] }] }] };
  assert.equal(localTranscript(r, t, 4), "[老师 00:00-00:01] 我们开始。\n[学生 00:02-00:03] 好的老师。");
});

test("腾讯兜底的句级整理：纯口水句删、句首口水词去掉、单字应答删、同人 8 秒内合段、长静音里整句删", () => {
  const S = (a: number, b: number, sp: number, t: string) => ({ StartMs: a * 1000, EndMs: b * 1000, SpeakerId: sp, FinalSentence: t });
  const out = cleanTencent([S(0, 2, 0, "嗯嗯。"), S(2, 5, 0, "嗯，我们看这题。"), S(6, 8, 0, "先算面积。"), S(9, 9.5, 1, "对。"), S(400, 402, 1, "编出来的句子。"), S(700, 703, 1, "老师我算出来了。")],
    [{ start: 300, end: 600 }]);
  assert.deepEqual(out.map((s) => [s.SpeakerId, s.FinalSentence]), [[0, "我们看这题。先算面积。"], [1, "老师我算出来了。"]]);
});

test("建课定模式：开关、客户端能力、面授地点都满足才 local", () => {
  assert.equal(diarModeFor(true, true, "文定"), "local");
  assert.equal(diarModeFor(true, true, "网课"), "tencent");
  assert.equal(diarModeFor(true, true, ""), "tencent");
  assert.equal(diarModeFor(true, false, "滨江"), "tencent");
  assert.equal(diarModeFor(false, true, "滨江"), "tencent");
});

test("本机分人课 poll 的分支", () => {
  assert.deepEqual(stepAction({ mode: "tencent" }, 0, false), { do: "tencent" });
  assert.deepEqual(stepAction({ mode: "local", step: { submit: "ok", taskId: "t", submittedAt: 0, polls: 1 } }, 0, false), { do: "query" });
  assert.deepEqual(stepAction({ mode: "local", step: { submit: "started", polls: 0 } }, 0, false), { do: "fallback", reason: "阶跃提交结果未知" });
  assert.deepEqual(stepAction({ mode: "local", appFailed: "分人程序崩溃或超时" }, 0, false), { do: "fallback", reason: "分人程序崩溃或超时" });
  assert.deepEqual(stepAction({ mode: "local", fallback: { reason: "阶跃识别失败", at: 0 }, tencentSubmit: "started" }, 0, false), { do: "review" });
  assert.deepEqual(stepAction({ mode: "local", fallback: { reason: "阶跃识别失败", at: 0 }, tencentSubmit: "failed" }, 0, false), { do: "tencent" });
  assert.ok(stepExpired({ mode: "local", step: { submit: "ok", taskId: "t", submittedAt: 0, polls: 1 } }, 2 * 3600_000));
});

test("兜底私信正文与周起点", () => {
  assert.equal(fallbackText({ teacher: "张老师", course: "物理", student: "王同学", monthDay: "12-05", reason: "电脑太慢被跳过", weekFallback: 3, weekLocal: 41, id: "rec1" }),
    "【腾讯兜底】张老师 的「物理 · 王同学」（12-05）：电脑太慢被跳过。本周兜底 3 节 / 本机成功 41 节。课程编号 rec1");
  // 2026-12-03（周四）北京时间 12:00 → 周一 11-30 00:00 北京时间
  const now = Date.UTC(2026, 11, 3, 4, 0);
  assert.equal(weekStartShanghai(now), Date.UTC(2026, 10, 29, 16, 0));
});

test("第 12 轮补：逐块核对、回包状态、每个字都要在录音范围内、无标点编造句按停顿切开、时间线内容校验", async () => {
  const { partsMatch, stepStatus } = await import("../src/server/local-diar");
  assert.ok(partsMatch(base, [{ n: 0, bytes: 1_200_000 }, { n: 1, bytes: 1_200_000 }, { n: 2, bytes: 1_200_000 }]));
  assert.ok(!partsMatch(base, [{ n: 0, bytes: 1_300_000 }, { n: 1, bytes: 1_100_000 }, { n: 2, bytes: 1_200_000 }])); // 总量不变但一块多一块少
  assert.equal(stepStatus({}), "pending");
  assert.equal(stepStatus({ status: "QUEUED" }), "pending");
  assert.equal(stepStatus({ status: "FAILED" }), "failed");
  assert.equal(stepStatus({ result: [] }), "ok");
  assert.equal(stepWords({ result: [{ utterances: [{ words: [{ text: "你", start_time: 0, end_time: 99_000 }, { text: "好", start_time: 1000, end_time: 1200 }] }] }] }, 10), null);
  const W = (t: string, a: number, b: number) => ({ text: t, start: a, end: b });
  const out = dropSilentSentences([W("编", 300, 300.2), W("的", 300.2, 300.4), W("老", 605, 605.2), W("师。", 605.2, 605.6)], [{ start: 290, end: 600 }]);
  assert.deepEqual(out.map((w) => w.text), ["老", "师。"]);
  const bad = { ...base, turns: [{ start: 5, end: 3, role: "老师" as const }] };
  assert.throws(() => parseTimeline(gzipSync(encodeTimeline(bad))), /内容不对/);
});

test("SSE 收集：逐字加 offset、行可断开、必须有 done 且全文对得上、时间在段内", async () => {
  const { sseCollector } = await import("../src/server/local-diar");
  const d = (t: string, a: number, b: number) => `data: ${JSON.stringify({ type: "transcript.text.delta", delta: t, start_time: a, end_time: b })}\n\n`;
  const done = (text: string) => `data: ${JSON.stringify({ type: "transcript.text.done", text, usage: { output_tokens: 7 } })}\n\n`;
  const ok = sseCollector(600, 60);
  const body = ": ping\n\n" + d("你", 1000, 1200) + d("好。", 1200, 1500) + done("你 好。");
  for (let i = 0; i < body.length; i += 7) ok.push(body.slice(i, i + 7));
  assert.deepEqual(ok.end(), { words: [{ text: "你", start: 601, end: 601.2 }, { text: "好。", start: 601.2, end: 601.5 }], out: 7 });

  const noDone = sseCollector(0, 60); noDone.push(d("你", 0, 100));
  assert.deepEqual(noDone.end(), { error: { status: 0, type: "没有收到完成信号" } });

  // 长课实测：增量到结尾后直接来一行非 SSE 的错误
  const broken = sseCollector(0, 60); broken.push(d("你", 0, 100) + `{"error":{"message":"x","type":"service_unavailable"}}`);
  assert.deepEqual(broken.end(), { error: { status: 0, type: "service_unavailable" } });
  // 转发写的错误行带上游状态码；401/402/403、额度类是永久错误
  const { stepErrorPermanent } = await import("../src/server/local-diar");
  const relay = sseCollector(0, 60); relay.push(`id: 1\nretry: 1000\n{"error":{"status":402,"type":"insufficient_quota"}}\n`);
  const e = relay.end() as { error: { status: number; type: string } };
  assert.deepEqual(e.error, { status: 402, type: "insufficient_quota" });
  assert.equal(stepErrorPermanent(e.error), true);
  assert.equal(stepErrorPermanent({ status: 503, type: "service_unavailable" }), false);

  const bad = sseCollector(0, 60); bad.push(d("x", 5, 1) + done("x"));
  assert.deepEqual(bad.end(), { error: { status: 0, type: "逐字时间不对" } });
  const late = sseCollector(0, 60); late.push(d("x", 0, 62_000) + done("x"));
  assert.deepEqual(late.end(), { error: { status: 0, type: "逐字时间不对" } });
  // done 有正文、逐字缺了一截
  const short = sseCollector(0, 60); short.push(d("你", 0, 100) + done("你好"));
  assert.deepEqual(short.end(), { error: { status: 0, type: "完成信号与逐字对不上" } });
});

test("长课切段：帧级切在最长停顿里、每段 ≤ 60 分钟、首尾相接、编码不对返回 null；重试每段 ≤ 30 分钟", async () => {
  const { stepPieces, FRAME_BYTES, FRAME_SEC } = await import("../src/server/local-diar");
  // 每段 834 帧（30.024 秒），和 App 一样字节 = 帧 × 144
  const SEG = { bytes: 834 * 144, samples: 834 * 576 }, segSec = 834 * FRAME_SEC;
  const mk = (n: number, turns: Timeline["turns"]): [Timeline, number] => [{ header: {}, segs: Array.from({ length: n }, (_, i) => ({ seq: i + 1, mp3Bytes: SEG.bytes, samples: SEG.samples })), turns, silences: [] }, n * SEG.bytes];
  const check = (p: ReturnType<typeof stepPieces>, bytes: number, maxSec: number) => {
    assert.ok(p && p.length);
    assert.equal(p![0].start, 0); assert.equal(p!.at(-1)!.end, bytes);
    p!.forEach((x, i) => {
      assert.equal(x.start % FRAME_BYTES, 0); assert.ok(x.end > x.start); assert.ok(x.sec <= maxSec + 1e-6, `第 ${i} 段 ${x.sec} 秒`);
      assert.ok(Math.abs(x.offset - (x.start / FRAME_BYTES) * FRAME_SEC) < 1e-9);
      if (i) assert.equal(x.start, p![i - 1].end);
    });
  };
  // ≤ 60 分钟（55 分钟 + 余量）：110 段 = 55.04 分钟 → 2 段；109 段 = 54.5 分钟 → 不切
  assert.equal(stepPieces(...mk(109, []))!.length, 1);
  assert.equal(stepPieces(...mk(110, []))!.length, 2);
  // 编码不对：字节不是 144 的倍数、或帧数和时间线时长差 > 1 秒 → null（转腾讯）
  assert.equal(stepPieces(mk(100, [])[0], 100 * SEG.bytes + 7), null);
  assert.equal(stepPieces(mk(100, [])[0], 90 * SEG.bytes), null);
  // 134 分钟、老师一直说话，只在 2660–2662.5、5390–5391 两处停顿（等分点约 2683 / 5366）：切在停顿里、下一句开口前 1 秒
  const total = 268 * segSec;
  const turns: Timeline["turns"] = [{ start: 0, end: 2660, role: "老师" }, { start: 2662.5, end: 5390, role: "学生" }, { start: 5391, end: total, role: "老师" }];
  const [t, bytes] = mk(268, turns);
  const p = stepPieces(t, bytes)!;
  check(p, bytes, 60 * 60);
  assert.equal(p.length, 3);
  assert.ok(Math.abs(p[1].offset - 2661.5) <= FRAME_SEC, `切点 ${p[1].offset}`);
  assert.ok(Math.abs(p[2].offset - 5390.5) <= FRAME_SEC, `切点 ${p[2].offset}`);
  // 没有停顿、但有换人（说话首尾相接）：切在换人处；什么都没有就切在等分点
  const [t2, b2] = mk(268, [{ start: 0, end: 2700, role: "老师" }, { start: 2700, end: total, role: "学生" }]);
  const p2 = stepPieces(t2, b2)!; check(p2, b2, 60 * 60);
  assert.ok(Math.abs(p2[1].offset - 2700) <= FRAME_SEC);
  const [t3, b3] = mk(268, [{ start: 0, end: total, role: "老师" }]);
  const p3 = stepPieces(t3, b3)!; check(p3, b3, 60 * 60);
  assert.ok(Math.abs(p3[1].offset - total / 3) <= FRAME_SEC);
  // 重试 25 分钟一段：每段 ≤ 30 分钟
  check(stepPieces(t, bytes, 25 * 60), bytes, 30 * 60);
  // 随机课长和停顿：不变式都成立
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let k = 0; k < 300; k++) {
    const n = 1 + Math.floor(rnd() * 500), end = n * segSec, ts: Timeline["turns"] = [];
    for (let x = rnd() * 5; x < end; ) { const len = rnd() * 40, gap = rnd() < 0.3 ? rnd() * 3 : 0; ts.push({ start: x, end: Math.min(end, x + len), role: rnd() < 0.5 ? "老师" : "学生" }); x += len + gap; }
    const [tk, bk] = mk(n, ts.filter((x) => x.end > x.start));
    check(stepPieces(tk, bk), bk, 60 * 60);
    check(stepPieces(tk, bk, 25 * 60), bk, 30 * 60);
  }
});

test("看门狗：每种状态的动作，只有 nudge 会投递且只一次，各规则不重叠", async () => {
  const { stepWatch } = await import("../src/server/local-diar");
  const t0 = 1_000_000_000, m = 60_000;
  const w = (step: any, dt: number, creds = true) => stepWatch(step, t0 + dt, creds).do;
  assert.equal(w(undefined, 0), "fallback");
  assert.equal(w({ submit: "started" }, 0), "fallback"); // 旧「提交中」无 run 无任务号
  assert.equal(w({ taskId: "x", submit: "ok" }, 0), "legacyQuery"); // 旧按量任务：沿用旧查询（还在跑就等，满 2 小时才兜底）
  const r = { run: "R1", attempt: 1, startedAt: t0 };
  assert.equal(w(r, 4 * m), "wait");
  assert.equal(w(r, 4 * m, false), "wait"); // 未满 5 分钟：没凭据也只等
  assert.equal(w(r, 6 * m), "nudge");
  assert.equal(w(r, 6 * m, false), "fallback"); // 该重投却没凭据
  assert.equal(w(r, 8.5 * m), "fallback"); // 过了重投窗口还没重投
  assert.equal(w(r, 10 * m), "fallback");
  assert.equal(w({ ...r, nudgedAt: t0 + 6 * m }, 6 * m + 60_000), "wait"); // 刚重投：等认领，不在同一轮兜底
  assert.equal(w({ ...r, nudgedAt: t0 + 6 * m }, 6 * m + 90_000), "fallback"); // 重投后 90 秒仍未认领
  // 最晚的重投（8.5 分钟前一刻）：90 秒等待在 10 分钟截止前结束
  const late = { ...r, nudgedAt: t0 + 8.5 * m - 1 };
  assert.equal(w(late, 8.5 * m + 80_000), "wait");
  assert.equal(w(late, 10 * m), "fallback");
  assert.equal(w({ ...r, claimedAt: t0 + m }, 6 * m), "wait");
  assert.equal(w({ ...r, claimedAt: t0 + m }, 7 * m), "fallback"); // 认领后被硬杀
  assert.equal(w({ ...r, claimedAt: t0 + 9 * m }, 12 * m), "wait"); // 已认领就不按未认领的 10 分钟截止
});
