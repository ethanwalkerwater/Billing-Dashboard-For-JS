import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import {
  alignTimeline, cleanTencent, diarModeFor, dropSilentSentences, encodeTimeline, fallbackText, localTranscript, parseTimeline,
  stepAction, weekStartShanghai, type Timeline,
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

test("长静音里的整句删掉，静音刚结束的学生短答保留", () => {
  const W = (t: string, a: number, b: number) => ({ text: t, start: a, end: b });
  const words = [W("编", 300, 300.2), W("的。", 300.2, 300.4), W("好", 599.8, 600.2), W("的。", 600.2, 600.6)];
  const out = dropSilentSentences(words, [{ start: 290, end: 600 }]);
  assert.deepEqual(out.map((w) => w.text), ["好", "的。"]);
});

test("长课有话段却零字 → 不可用；字越出录音也不可用；正常结果输出 [老师 mm:ss-mm:ss] 行", () => {
  assert.equal(localTranscript([], base, 900), null);
  const t: Timeline = { header: {}, segs: [], turns: [{ start: 0, end: 2, role: "老师" }, { start: 2, end: 4, role: "学生" }], silences: [] };
  const W = (text: string, a: number, b: number) => ({ text, start: a, end: b });
  const words = [W("我", 0, 0.3), W("们", 0.3, 0.6), W("开", 0.6, 0.9), W("始。", 0.9, 1.2), W("好", 2.1, 2.4), W("的", 2.4, 2.7), W("老", 2.7, 3), W("师。", 3, 3.3)];
  assert.equal(localTranscript(words, t, 4), "[老师 00:00-00:01] 我们开始。\n[学生 00:02-00:03] 好的老师。");
  assert.equal(localTranscript([...words, W("多", 99, 99.5)], t, 4), null);
});

test("成稿验收：拼接过了、整理后不够字（字都落在长静音里被删）→ 不可用；调用方这时退回第一遍", async () => {
  const { stepStitch, stepTranscript, FRAME_SEC, FRAME_BYTES } = await import("../src/server/local-diar");
  // 0–100 秒有人说话、100–400 秒八轨全静；第二遍的字（重跑那段）全落在静音里
  const t: Timeline = { header: {}, segs: [], turns: [{ start: 0, end: 100, role: "老师" }], silences: [{ start: 100, end: 400 }] };
  const f = Math.round(400 / FRAME_SEC), P = [{ start: 0, end: f * FRAME_BYTES, offset: 0, sec: f * FRAME_SEC, cut: "start" as const, quiet: 0 }];
  const zh = "我们今天学习一元二次方程的解法先看配方再看公式";
  const say = (a: number, b: number) => Array.from({ length: Math.round((b - a) / 0.25) }, (_, i) => ({ text: zh[i % zh.length], start: a + i * 0.25, end: a + i * 0.25 + 0.2 }));
  const good = [{ words: say(0, 100) }], bad = [{ words: [...say(0, 1), ...say(101, 200)] }];
  assert.ok(stepTranscript(t, 400, P, good));
  // 第二遍：0–100 秒每说话分钟字数够（按段算）、没有 120 秒空洞 → 拼接过；整理后只剩 1 秒的字 → 不可用
  const loose = [{ words: [...say(0, 1), ...say(60, 61), ...say(101, 300)] }];
  assert.ok(stepStitch(t, P, loose));
  assert.equal(stepTranscript(t, 400, P, loose), null);
  assert.equal(stepTranscript(t, 400, P, bad), null);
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
  const run = { run: "R1", attempt: 1 as const, startedAt: 0 };
  assert.deepEqual(stepAction({ mode: "tencent" }, 0, false, true), { do: "tencent" });
  assert.deepEqual(stepAction({ mode: "local", step: run }, 60_000, false, true), { do: "wait" });
  assert.deepEqual(stepAction({ mode: "local" }, 0, false, true), { do: "fallback", reason: "阶跃提交结果未知" });
  assert.deepEqual(stepAction({ mode: "local", appFailed: "分人程序崩溃或超时" }, 0, false, true), { do: "fallback", reason: "分人程序崩溃或超时" });
  assert.deepEqual(stepAction({ mode: "local", fallback: { reason: "阶跃识别失败", at: 0 }, tencentSubmit: "started" }, 0, false, true), { do: "review" });
  assert.deepEqual(stepAction({ mode: "local", fallback: { reason: "阶跃识别失败", at: 0 }, tencentSubmit: "failed" }, 0, false, true), { do: "tencent" });
});

test("兜底私信正文与周起点", () => {
  assert.equal(fallbackText({ teacher: "张老师", course: "物理", student: "王同学", monthDay: "12-05", reason: "电脑太慢被跳过", weekFallback: 3, weekLocal: 41, id: "rec1" }),
    "【腾讯兜底】张老师 的「物理 · 王同学」（12-05）：电脑太慢被跳过。本周兜底 3 节 / 本机成功 41 节。课程编号 rec1");
  // 2026-12-03（周四）北京时间 12:00 → 周一 11-30 00:00 北京时间
  const now = Date.UTC(2026, 11, 3, 4, 0);
  assert.equal(weekStartShanghai(now), Date.UTC(2026, 10, 29, 16, 0));
});

test("第 12 轮补：逐块核对、无标点编造句按停顿切开、时间线内容校验", async () => {
  const { partsMatch } = await import("../src/server/local-diar");
  assert.ok(partsMatch(base, [{ n: 0, bytes: 1_200_000 }, { n: 1, bytes: 1_200_000 }, { n: 2, bytes: 1_200_000 }]));
  assert.ok(!partsMatch(base, [{ n: 0, bytes: 1_300_000 }, { n: 1, bytes: 1_100_000 }, { n: 2, bytes: 1_200_000 }])); // 总量不变但一块多一块少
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
  // 阶跃内容拦截：识别到一半出 error 事件（code=risk_blocked），算不会自己好的错误
  const risk = sseCollector(0, 60); risk.push(d("x", 0, 100) + `data: ${JSON.stringify({ type: "error", code: "risk_blocked", message: "risk blocked" })}\n\n`);
  const riskEnd = risk.end();
  assert.deepEqual(riskEnd, { error: { status: 0, type: "risk_blocked" } });
  assert.equal(stepErrorPermanent((riskEnd as { error: { status: number; type: string } }).error), true);
  // 逐字起点倒退：拒收
  const backward = sseCollector(0, 60); backward.push(d("你", 2, 2100) + d("好", 1, 1100) + done("你好"));
  assert.deepEqual(backward.end(), { error: { status: 0, type: "逐字时间倒退" } });
  // done 没带正文：不能当空串放过
  const noText = sseCollector(0, 60); noText.push(d("x", 0, 100) + `data: ${JSON.stringify({ type: "transcript.text.done" })}\n\n`);
  assert.deepEqual(noText.end(), { error: { status: 0, type: "完成信号没有正文" } });
});

test("长课切段：帧级切在停顿里、每段 ≤ 54 分钟、首尾相接、编码不对返回 null；重试每段 ≤ 29 分钟", async () => {
  const { stepPieces, alignTimeline, FRAME_BYTES, FRAME_SEC } = await import("../src/server/local-diar");
  // App 每段 30 秒 = 833.33 帧：实际段长 833 / 834 帧交替（每 3 段 2500 帧），字节 = 帧 × 144
  const segFrames = (i: number) => (i % 3 === 2 ? 834 : 833);
  const mkSegs = (n: number) => Array.from({ length: n }, (_, i) => ({ seq: i + 1, mp3Bytes: segFrames(i) * 144, samples: segFrames(i) * 576 }));
  const mk = (n: number, turns: Timeline["turns"], silences: Timeline["silences"] = []): [Timeline, number] => { const segs = mkSegs(n); return [{ header: {}, segs, turns, silences }, segs.reduce((a, x) => a + x.mp3Bytes, 0)]; };
  const MAX = 54 * 60;
  const check = (p: ReturnType<typeof stepPieces>, bytes: number, maxSec: number) => {
    assert.ok(p && p.length);
    assert.equal(p![0].start, 0); assert.equal(p![0].cut, "start"); assert.equal(p!.at(-1)!.end, bytes);
    p!.forEach((x, i) => {
      assert.equal(x.start % FRAME_BYTES, 0); assert.ok(x.end > x.start); assert.ok(x.sec <= maxSec + 1e-6, `第 ${i} 段 ${x.sec} 秒`);
      assert.ok(Math.abs(x.offset - (x.start / FRAME_BYTES) * FRAME_SEC) < 1e-9);
      if (i) assert.equal(x.start, p![i - 1].end);
    });
  };
  const away = (turns: Timeline["turns"], at: number) => Math.min(...turns.map((x) => (at < x.start ? x.start - at : at > x.end ? at - x.end : -1)));
  // ≤ 54 分钟不切：108 段 = 54.0 分钟；109 段 → 2 段（各约 27 分钟）
  assert.equal(stepPieces(...mk(108, []))!.length, 1);
  assert.equal(stepPieces(...mk(109, []))!.length, 2);
  // 编码不对：字节不是 144 的倍数、或帧数和时间线时长差 > 0.5 秒 → null（转腾讯）
  assert.equal(stepPieces(mk(100, [])[0], mk(100, [])[1] + 7), null);
  assert.equal(stepPieces(mk(100, [])[0], mk(100, [])[1] + 20 * 144), null);
  const [t0, b0] = mk(268, []); const total = (b0 / 144) * FRAME_SEC;
  // 134 分钟（等分点约 2680 / 5360）：老师一直说话，只有 2650–2652.5、5390–5391 两处停顿；2700 处有一个 0.2 秒的换人
  const turns: Timeline["turns"] = [{ start: 0, end: 2650, role: "老师" }, { start: 2652.5, end: 2700, role: "学生" }, { start: 2700.2, end: 5390, role: "老师" }, { start: 5391, end: total, role: "学生" }];
  const p = stepPieces({ ...t0, turns }, b0)!;
  check(p, b0, MAX);
  assert.equal(p.length, 3);
  assert.ok(Math.abs(p[1].offset - 2651.5) <= FRAME_SEC, `切点 ${p[1].offset}`); // 2.5 秒停顿（> 2 秒）切在下一句开口前 1 秒，不选更近的 0.2 秒换人
  assert.deepEqual([p[1].cut, p[1].quiet], ["pause", 2.5]);
  assert.ok(Math.abs(p[2].offset - 5390.5) <= FRAME_SEC);
  // 停顿长：切在下一句开口前 1 秒；八轨全静区间优先
  const p2 = stepPieces({ ...t0, turns: [{ start: 0, end: 2600, role: "老师" }, { start: 2640, end: total, role: "学生" }], silences: [{ start: 2600, end: 2640 }] }, b0)!;
  check(p2, b0, MAX); assert.equal(p2[1].cut, "silence"); assert.ok(Math.abs(p2[1].offset - 2639) <= FRAME_SEC);
  // 没有 ≥ 0.7 秒的停顿、但有换人：切在换人处；一直有人说话就切在等分点；整节没人说话也切在等分点
  const p3 = stepPieces({ ...t0, turns: [{ start: 0, end: 2700, role: "老师" }, { start: 2700.3, end: total, role: "学生" }] }, b0)!;
  check(p3, b0, MAX); assert.equal(p3[1].cut, "turn"); assert.ok(Math.abs(p3[1].offset - 2700.15) <= FRAME_SEC);
  for (const ts of [[{ start: 0, end: total, role: "老师" as const }], []]) {
    const q = stepPieces({ ...t0, turns: ts }, b0)!;
    check(q, b0, MAX); assert.equal(q.length, 3);
    assert.deepEqual(q.slice(1).map((x) => x.cut), ["even", "even"]);
    q.slice(1).forEach((x, k) => assert.ok(Math.abs(x.offset - (total * (k + 1)) / 3) <= FRAME_SEC));
  }
  // 缺块的课：alignTimeline 去掉第 3 块（段 21–30）后再切，字节和时间都对应拼好的录音
  const [tm] = mk(268, turns);
  const kept = Array.from({ length: 27 }, (_, k) => k).filter((k) => k !== 2);
  const aligned = alignTimeline(tm, tm.segs.filter((x) => kept.includes(Math.floor((x.seq - 1) / 10))).reduce((a, x) => a + x.mp3Bytes, 0), kept)!;
  const ab = aligned.segs.reduce((a, x) => a + x.mp3Bytes, 0);
  const pa = stepPieces(aligned, ab)!;
  check(pa, ab, MAX);
  for (const x of pa.slice(1)) if (x.cut === "pause") assert.ok(away(aligned.turns, x.offset) >= 0.3);
  // 停顿只露出一部分在窗口里也要用：90 分钟课等分点 45:00、窗口到 48:00，唯一停顿 47:55–48:20 → 切在 [47:55.3, 48:00] 里，不退回说话中的 45:00
  const [t90, b90] = mk(180, []), end90 = (b90 / 144) * FRAME_SEC;
  const p90 = stepPieces({ ...t90, turns: [{ start: 0, end: 2875, role: "老师" }, { start: 2900, end: end90, role: "学生" }] }, b90)!;
  assert.equal(p90.length, 2); assert.equal(p90[1].cut, "pause");
  assert.ok(p90[1].offset >= 2875.3 - FRAME_SEC && p90[1].offset <= 2880 + FRAME_SEC, `切点 ${p90[1].offset}`);
  // 重试 25 分钟一段：每段 ≤ 29 分钟
  check(stepPieces({ ...t0, turns }, b0, 25 * 60), b0, 29 * 60);
  // 随机课长和停顿：首尾相接、不超上限；切成 pause 的离两边说话 ≥ 0.3 秒；窗口里有 ≥ 0.7 秒的空档就不会切在说话中间
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let k = 0; k < 300; k++) {
    const n = 1 + Math.floor(rnd() * 500), [tk, bk] = mk(n, []), end = (bk / 144) * FRAME_SEC, ts: Timeline["turns"] = [];
    for (let x = rnd() * 5; x < end; ) { const len = 1 + rnd() * 40, gap = rnd() < 0.3 ? rnd() * 3 : 0; ts.push({ start: x, end: Math.min(end, x + len), role: rnd() < 0.5 ? "老师" : "学生" }); x += len + gap; }
    const tt = { ...tk, turns: ts.filter((x) => x.end > x.start) };
    for (const [target, max] of [[undefined, MAX], [25 * 60, 29 * 60]] as const) {
      const pk = stepPieces(tt, bk, target)!;
      check(pk, bk, max);
      const tot = (bk / 144) * FRAME_SEC, n = pk.length;
      pk.slice(1).forEach((x, k) => {
        if (x.cut === "pause") assert.ok(away(tt.turns, x.offset) >= 0.28, `停顿切点离说话 ${away(tt.turns, x.offset)}`);
        // 等分点前后 60 秒一定在可切窗口里：那里只要有停顿（两边各留 0.3 秒后的可切区间碰到这 120 秒），就不该退到换人或等分点
        const ideal = (tot * (k + 1)) / n;
        if (x.cut === "turn" || x.cut === "even") assert.ok(!tt.turns.some((y, i) => i + 1 < tt.turns.length && tt.turns[i + 1].start - y.end >= 0.7 && y.end + 0.3 <= ideal + 60 && tt.turns[i + 1].start - 0.3 >= ideal - 60), "有停顿却没切在停顿里");
      });
    }
  }
});

test("逐段验收：某段有人说话却没识别出来、或一段里连续 2 分钟没字，整节不可用；真正没人说话的段零字可以", async () => {
  const { stepStitch } = await import("../src/server/local-diar");
  const t: Timeline = { header: {}, segs: [], silences: [], turns: [{ start: 0, end: 600, role: "老师" }, { start: 1300, end: 1900, role: "学生" }] };
  const pieces = [0, 600, 1200].map((offset) => ({ start: 0, end: 1, offset, sec: 600, cut: "pause" as const, quiet: 1 }));
  // n 个字均匀铺在 [a, b) 里
  const say = (n: number, a: number, b: number) => Array.from({ length: n }, (_, i) => ({ text: "好", start: a + ((b - a) * i) / n, end: a + ((b - a) * (i + 0.5)) / n }));
  // 中间段（600–1200）没人说话，零字没关系
  assert.equal(stepStitch(t, pieces, [{ words: say(400, 0, 600) }, { words: [] }, { words: say(400, 1300, 1900) }])!.length, 800);
  // 第 3 段学生说了 10 分钟，识别出零字 → 整节不可用（哪怕前两段字数够整节过线）
  assert.equal(stepStitch(t, pieces, [{ words: say(4000, 0, 600) }, { words: [] }, { words: [] }]), null);
  // 第 3 段只有 20 字（每说话分钟 2 字，低于 30）→ 不可用
  assert.equal(stepStitch(t, pieces, [{ words: say(400, 0, 600) }, { words: [] }, { words: say(20, 1300, 1900) }]), null);
  // 字数够，但全挤在前 1 秒，后面 9 分钟连续说话一个字没有 → 不可用
  assert.equal(stepStitch(t, pieces, [{ words: say(400, 0, 1) }, { words: [] }, { words: say(400, 1300, 1900) }]), null);
  // 中间漏了 1 分 50 秒（< 2 分钟）还算过；英文那种一个逐字盖住 150 秒的长块算覆盖
  assert.ok(stepStitch(t, pieces, [{ words: [...say(200, 0, 200), ...say(200, 310, 600)] }, { words: [] }, { words: say(400, 1300, 1900) }]));
  assert.ok(stepStitch(t, pieces, [{ words: [{ text: "x".repeat(800), start: 0, end: 150 }, ...say(400, 150, 600)] }, { words: [] }, { words: say(400, 1300, 1900) }]));
  // 跨接缝：学生 300–900 连续作答，前一段末尾、后一段开头各漏 70 秒（各段字数都够）→ 不可用
  const t2: Timeline = { header: {}, segs: [], silences: [], turns: [{ start: 0, end: 1200, role: "学生" }] };
  const p2 = [0, 600].map((offset) => ({ start: 0, end: 1, offset, sec: 600, cut: "pause" as const, quiet: 1 }));
  assert.equal(stepStitch(t2, p2, [{ words: say(500, 0, 530) }, { words: say(500, 670, 1200) }]), null);
  assert.ok(stepStitch(t2, p2, [{ words: say(500, 0, 560) }, { words: say(500, 640, 1200) }]));
});

test("接缝核对：后一段首字紧贴切点、或前一段尾字贴着切点结束，算切在说话上；英文长块不算", async () => {
  const { seamsInSpeech } = await import("../src/server/local-diar");
  const P = [0, 2000].map((offset) => ({ start: 0, end: 1, offset, sec: 2000, cut: "pause" as const, quiet: 2 }));
  const w = (start: number, end: number) => ({ text: "字", start, end });
  // 实测好接缝：前尾字 −0.87 s 结束、后首字 +0.96 s 开始
  assert.deepEqual(seamsInSpeech(P, [{ words: [w(1998.8, 1999.13)] }, { words: [w(2000.96, 2001.12)] }]), []);
  // 实测坏接缝（中文 89.6 分）：后首字 +0.00 s
  assert.deepEqual(seamsInSpeech(P, [{ words: [w(1998.5, 1998.89)] }, { words: [w(2000, 2000.08)] }]), [1]);
  // 前尾字在切点前 0.1 s 才结束
  assert.deepEqual(seamsInSpeech(P, [{ words: [w(1999.5, 1999.9)] }, { words: [w(2001, 2001.2)] }]), [1]);
  // 英文粗逐字：一块从段首开始、长 80 秒，不当作切在说话上；某段没有字也不算
  assert.deepEqual(seamsInSpeech(P, [{ words: [] }, { words: [w(2000, 2080)] }]), []);
  // 后一段先是粗字、紧跟一个贴着切点的短字；前一段字有重叠、贴着切点结束的短字不是最后一项 → 都要报
  assert.deepEqual(seamsInSpeech(P, [{ words: [w(1990, 1991)] }, { words: [w(2000, 2003), w(2000.1, 2000.3)] }]), [1]);
  assert.deepEqual(seamsInSpeech(P, [{ words: [w(1999.2, 1999.9), w(1999.3, 1999.5)] }, { words: [w(2002, 2002.2)] }]), [1]);
});

test("换切点：按第一遍逐字里的真空档换，只重跑一侧；找不到空档、延长超上限就照用", async () => {
  const { reseam, FRAME_SEC, FRAME_BYTES } = await import("../src/server/local-diar");
  const fr = (sec: number) => Math.round(sec / FRAME_SEC);
  const piece = (a: number, b: number, cut = "pause" as const) => ({ start: fr(a) * FRAME_BYTES, end: fr(b) * FRAME_BYTES, offset: fr(a) * FRAME_SEC, sec: (fr(b) - fr(a)) * FRAME_SEC, cut, quiet: 2 });
  // 每 0.5 秒一个字，空档另加
  const talk = (a: number, b: number, skip: [number, number][] = []) => { const ws = []; for (let x = a; x < b; x += 0.5) if (!skip.some(([p, q]) => x >= p && x < q)) ws.push({ text: "字", start: x, end: x + 0.3 }); return ws; };
  const P = [piece(0, 1000), piece(1000, 2000, "pause"), piece(2000, 3000)];
  // 后一段 1030–1032 有 2 秒空档、1005–1006 有 1 秒空档（离原切点不到 10 秒，不能用）；前一段 960–961 有 1.3 秒空档
  const R = [{ words: talk(0, 1000, [[960, 961.3]]) }, { words: talk(1000, 2000, [[1005, 1006], [1030, 1032]]) }, { words: talk(2000, 3000) }];
  const r = reseam(P, R, [1])!;
  const cut = r.pieces[1].offset;
  assert.ok(cut > 1029.8 && cut < 1032, `新切点 ${cut}`); assert.equal(r.pieces[1].cut, "word"); assert.ok(r.pieces[1].quiet > 2);
  assert.equal(r.results[0], null); // 前一段延长到新切点，要重跑
  assert.ok(r.results[1]!.words.every((w) => w.start >= cut) && r.results[1]!.words.length > 0); // 后一段只留新切点之后的字
  assert.equal(r.pieces[0].end, r.pieces[1].start); assert.equal(r.pieces[1].end, P[1].end);
  assert.ok(Math.abs(r.pieces[0].sec - cut) < 1e-6 && Math.abs(r.pieces[1].offset + r.pieces[1].sec - 2000) < 0.05);
  assert.equal(r.results[2], R[2]); assert.deepEqual(r.pieces[2], P[2]); // 第 3 段不动
  // 只有前一段里有空档：重跑后一段，前一段截到新切点
  const r2 = reseam(P, [R[0], { words: talk(1000, 2000) }, R[2]], [1])!;
  assert.ok(r2.pieces[1].offset > 960 && r2.pieces[1].offset < 961.3); assert.equal(r2.results[1], null); assert.ok(r2.results[0]!.words.every((w) => w.start < r2.pieces[1].offset));
  // 空档从此前所有字的最晚结束算：一个长字（1.9 秒）盖住了后面两个字之间的「空档」，不能切在那里
  const covered = [...talk(1000, 1030), { text: "长", start: 1030, end: 1031.9 }, { text: "字", start: 1030.2, end: 1030.4 }, ...talk(1031.95, 2000)];
  assert.equal(reseam(P, [{ words: talk(0, 1000) }, { words: covered }, R[2]], [1]), null);
  // 粗字（3 秒）定下的最晚结束后夹一个重叠短字再空 1.5 秒：左边界是粗字的结束，时间不可信，不能切在这里
  const afterCoarse = [...talk(1000, 1030), { text: "粗", start: 1030, end: 1033 }, { text: "字", start: 1031, end: 1031.2 }, ...talk(1034.5, 2000)];
  assert.equal(reseam(P, [{ words: talk(0, 1000) }, { words: afterCoarse }, R[2]], [1]), null);
  // 一次最多重跑 2 段：4 条接缝都能换时，只换前面能换的，其余照用第一遍
  {
    const P5 = [0, 1, 2, 3, 4].map((i) => piece(i * 1000, (i + 1) * 1000));
    const R5 = [0, 1, 2, 3, 4].map((i) => ({ words: talk(i * 1000, (i + 1) * 1000, [[i * 1000 + 30, i * 1000 + 31.5]]) }));
    const capped = reseam(P5, R5, [1, 2, 3, 4])!;
    assert.equal(capped.results.filter((r) => !r).length, 2);
  }
  // 找不到空档 / 英文粗逐字 / 延长后超上限 → 照用
  assert.equal(reseam(P, [{ words: talk(0, 1000) }, { words: talk(1000, 2000) }, R[2]], [1]), null);
  assert.equal(reseam(P, [{ words: [{ text: "x", start: 900, end: 990 }] }, { words: [{ text: "y", start: 1000, end: 1080 }, { text: "z", start: 1090, end: 1170 }] }, R[2]], [1]), null);
  assert.equal(reseam(P, [{ words: talk(0, 1000) }, R[1], R[2]], [1], 1010 - 240), null);
  // 两条接缝都报：第 1 条让第 1 段重跑后，第 2 条不能再用第 1 段（第 2 段里）的旧逐字……这里第 2 条用的是第 2、3 段
  const both = reseam(P, [R[0], R[1], { words: talk(2000, 3000, [[2050, 2052]]) }], [1, 2])!;
  assert.equal(both.results[0], null); assert.equal(both.results[1], null); // 第 2 条接缝新切点在第 3 段里 → 重跑第 2 段
  assert.ok(both.pieces[2].offset > 2049 && both.pieces[2].offset < 2052);
  // 第 1 条把第 2 段标成重跑后（新切点在第 1 段里），第 2 条接缝的前一段没有可用逐字 → 跳过，第 3 段不动
  const skip = reseam(P, [R[0], { words: talk(1000, 2000, [[1960, 1962]]) }, R[2]], [1, 2])!;
  assert.equal(skip.results[1], null); assert.deepEqual(skip.pieces[2], P[2]);
});

test("看门狗：每种状态的动作，只有 nudge 会投递且只一次，各规则不重叠", async () => {
  const { stepWatch } = await import("../src/server/local-diar");
  const t0 = 1_000_000_000, m = 60_000;
  const w = (step: any, dt: number, creds = true) => stepWatch(step, t0 + dt, creds).do;
  assert.equal(w(undefined, 0), "fallback");
  assert.equal(w({}, 0), "fallback"); // 没有 run（不该出现的状态）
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
  assert.equal(w({ ...r, dispatchFailed: true }, m), "fallback"); // 投递明确失败：不等 5 分钟
  assert.equal(w({ ...r, dispatchFailed: true, claimedAt: t0 + m }, 2 * m), "wait"); // 事件其实到了、已认领：按认领算
});
