/**
 * 本机分人 + 阶跃 Step Plan 转写的云端状态机（design §4）：finish 只建识别尝试并投递 stepAsr；事件认领后经转发分段识别、条件写结果；
 * 临时错误建第 2 次尝试，不会好的错误和第 2 次失败转腾讯；看门狗重投 / 兜底；投递明确失败当次兜底。
 * 假数据库按 PostgREST 的条件语义求值（写不到返回零行）；转发、阶跃、腾讯、飞书、函数投递都是假的。
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { asr } from "tencentcloud-sdk-nodejs-asr";
import { CommonClient } from "tencentcloud-sdk-nodejs-common/tencentcloud/common";

import { stepPieces, stepTranscript, encodeTimeline, FRAME_BYTES, FRAME_SEC, PIECE_TARGET, RETRY_TARGET, type Timeline } from "../src/server/local-diar";

Object.assign(process.env, {
  CLOUDBASE_ENV_ID: "env", CLOUDBASE_API_KEY: "key", REPORT_BASE_URL: "https://x/report.html", API_BASE_URL: "https://x/api",
  TENCENT_SECRET_ID: "tid", TENCENT_SECRET_KEY: "tkey", STEPFUN_API_KEY: "skey", FEISHU_APP_ID: "fid", FEISHU_APP_SECRET: "fsecret", ADMIN_OPEN_IDS: "ou_boss,ou_other",
  TENCENTCLOUD_SECRETID: "id", TENCENTCLOUD_SECRETKEY: "k", TENCENTCLOUD_SESSIONTOKEN: "tok",
  LOCAL_DIAR: "1", STEP_RELAY_URL: "https://relay.test/api/step-asr", STEP_RELAY_SECRET: "relay-secret",
});
const { main, sha256 } = await import("../functions/classroom-api/index");

const AUDIO = 30 * 120_000;
const short: Timeline = {
  header: { naming: "voiceprint" },
  segs: Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, mp3Bytes: 120_000, samples: 480_000 })),
  turns: [{ start: 0, end: 2, role: "老师" }, { start: 2, end: 4, role: "学生" }], silences: [],
};
const audioSha = "a".repeat(64);
const finishOf = (tl: Buffer) => ({ startedAt: "2026-12-04T08:00:00Z", endedAt: "2026-12-04T08:15:00Z", audio: { sha256: audioSha, bytes: AUDIO }, diar: { sha256: sha256(tl), bytes: tl.length } });
const W = (text: string, start: number, end: number) => ({ text, start, end });
const shortWords = [W("我", 0, 0.3), W("们", 0.3, 0.6), W("开", 0.6, 0.9), W("始。", 0.9, 1.2), W("好", 2.1, 2.4), W("的", 2.4, 2.7), W("老", 2.7, 3), W("师。", 3, 3.3)];

const explanation = "先观察图像和横轴的两个交点，记录它们的横坐标。接下来找对称轴和顶点，把顶点坐标代入顶点式，再用另一个已知点求出系数。最后把式子展开，分别代入上面找到的两个横坐标，检查函数值是不是都等于零。请把这几个步骤写在练习本上。";
const lessonTimeline = gzipSync(encodeTimeline({ ...short, turns: [...short.turns, { start: 5, end: 36, role: "老师" }] }));
const lessonWords = [...shortWords, ...Array.from(explanation, (c, i) => W(c, 5 + i * 0.25, 5.25 + i * 0.25))];

type Word = { text: string; start: number; end: number };
type Relay = { start: number; end: number; offset: number; sec: number };
type World = {
  row: Record<string, any>; calls: string[]; relays: Relay[]; dms: any[]; timeline: Buffer | null;
  /** 转发回什么：默认按 words 切出本段的字；返回字符串 = 一个错误事件的类型；返回数字 = HTTP 状态码 */
  relay: (r: Relay, n: number) => Word[] | string | number;
  words: Word[];
  /** 条件求值前改一下库（模拟别的实例抢先） */
  beforePatch?: (query: string, patch: any) => void;
  /** 签名链接请求失败几次（模拟存储网关瞬断） */
  signFails?: number;
  resume?: Uint8Array;
};

/** PostgREST 过滤的最小实现：eq / is.null / lt / in，路径支持 a->b->>c */
function matches(row: Record<string, any>, query: string) {
  for (const part of query.split("&")) {
    const i = part.indexOf("=");
    const key = part.slice(0, i), cond = decodeURIComponent(part.slice(i + 1));
    if (["select", "limit", "order"].includes(key)) continue;
    let v: any = row;
    for (const k of key.split(/->>?/)) v = v == null ? undefined : v[k];
    const text = v == null ? null : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (cond === "is.null") { if (text !== null) return false; }
    else if (cond.startsWith("eq.")) { if (text !== cond.slice(3)) return false; }
    else if (cond.startsWith("lt.")) { if (!(Number(v) < Number(cond.slice(3)))) return false; }
    else if (cond.startsWith("in.(")) { if (!cond.slice(4, -1).split(",").includes(text ?? "")) return false; }
    else throw new Error(`假数据库不认识的条件 ${part}`);
  }
  return true;
}

function sse(words: Word[], offset: number) {
  const ms = (x: number) => Math.round((x - offset) * 1000);
  return words.map((w) => `data: ${JSON.stringify({ type: "transcript.text.delta", delta: w.text, start_time: ms(w.start), end_time: ms(w.end) })}\n\n`).join("") +
    `data: ${JSON.stringify({ type: "transcript.text.done", text: words.map((w) => w.text).join(""), usage: { output_tokens: words.length } })}\n\n`;
}

function fake(t: any, opts: Partial<World> = {}): World {
  const tl = gzipSync(encodeTimeline(short));
  const w: World = {
    row: { _id: "recA", teacherOpenId: "ou_me", teacherName: "牛老师", course: "物理", student: "小雨", location: "文定", kind: "lesson", stage: "recording", attempts: 0,
      lockedUntil: 0, contentRevision: 0, startAt: Date.UTC(2026, 11, 4), endAt: 0, updatedAt: 0, device: "dev1", finalUploadAt: 1, diar: { mode: "local", modelReady: true } },
    calls: [], relays: [], dms: [], timeline: tl, words: shortWords, relay: (r) => w.words.filter((x) => x.start >= r.offset && x.start < r.offset + r.sec), ...opts,
  };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit = {}) => {
    const url = String(input), method = init.method ?? "GET";
    w.calls.push(`${method} ${url}`);
    if (url.includes("/classroom_admin_sessions")) return Response.json([{ _id: sha256("tok"), openId: "ou_boss", name: "管理员", expiresAt: Date.now() + 60_000 }]);
    if (url.includes("/classroom_sessions")) return Response.json([{ _id: sha256("tok"), openId: "ou_me", name: "牛老师", scheduleName: "牛" }]);
    if (url.includes("/rdb/rest/classroom_lessons")) {
      const query = url.split("?")[1] ?? "";
      if (method === "GET" && url.includes("createdAt=gte.")) return Response.json([]); // 本周统计
      if (method === "GET" && (url.includes("attempts=lt.") || url.includes("notifiedAt=is.null") || url.includes("diar->dm->>status"))) return Response.json([]);
      if (method === "PATCH") {
        const patch = JSON.parse(String(init.body));
        w.beforePatch?.(query, patch);
        if (!matches(w.row, query)) return Response.json([]);
        if ("transcript" in patch && patch.transcript !== w.row.transcript) w.row.contentRevision++;
        Object.assign(w.row, structuredClone(patch));
      } else {
        // 读也按条件求值；假库不认识的条件（or=…）照旧返回整行
        try { if (!matches(w.row, query)) return Response.json([]); } catch { /* 不认识的条件 */ }
      }
      return Response.json([structuredClone(w.row)]);
    }
    if (url.includes("/rdb/rest/classroom_segments")) return Response.json([]);
    if (method === "HEAD") return new Response(null, { headers: { "content-length": String(AUDIO) } });
    if (url.includes("/object/sign/") && w.signFails && w.signFails-- > 0) throw new Error("fetch failed");
    if (url.includes("/object/sign/")) return Response.json({ fullSignedURL: "https://storage.test/v1/storages/object/signed/audio" });
    if (url.includes("/object/authenticated/classroom/recA/diar-")) return w.timeline ? new Response(new Uint8Array(w.timeline)) : new Response(null, { status: 404 });
    if (url.endsWith("/recA/step-resume.gz")) {
      if (method === "PUT") { w.resume = new Uint8Array(init.body as Uint8Array); return Response.json({}); }
      return w.resume ? new Response(new Uint8Array(w.resume)) : new Response(null, { status: 404 });
    }
    if (method === "DELETE") {
      if (JSON.parse(String(init.body)).prefixes.includes("recA/step-resume.gz")) delete w.resume;
      return Response.json([]);
    }
    if (url === process.env.STEP_RELAY_URL) {
      const body = String(init.body);
      assert.equal((init.headers as Record<string, string>)["x-relay-sig"], createHmac("sha256", "relay-secret").update(body).digest("hex"));
      const { url: audio, start, end } = JSON.parse(body);
      assert.equal(audio, "https://storage.test/v1/storages/object/signed/audio");
      const r = { start, end, offset: (start / FRAME_BYTES) * FRAME_SEC, sec: ((end - start) / FRAME_BYTES) * FRAME_SEC };
      w.relays.push(r);
      const out = w.relay(r, w.relays.length);
      if (typeof out === "number") return Response.json({ error: { status: out, type: "busy" } }, { status: out });
      if (typeof out === "string") return new Response(`data: ${JSON.stringify({ type: "error", code: out })}\n\n`);
      return new Response(sse(out, r.offset));
    }
    if (url.includes("open.feishu.cn") && url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "ft", expire: 7200 });
    if (url.includes("open.feishu.cn") && url.includes("/im/v1/messages")) { w.dms.push(JSON.parse(String(init.body))); return Response.json({ code: 0, data: {} }); }
    throw new Error(`意外的请求 ${method} ${url}`);
  });
  return w;
}

/** 函数投递：记下事件；fail = 明确失败（带错误码），timeout = 结果未知 */
function invoker(t: any, mode: { fail?: boolean; timeout?: boolean } = {}) {
  const events: any[] = [];
  t.mock.method(CommonClient.prototype, "request", async (_action: string, params: any) => {
    const e = JSON.parse(params.ClientContext);
    if (e.action === "stepAsr" && mode.fail) throw Object.assign(new Error("函数不存在"), { code: "ResourceNotFound.Function" });
    if (e.action === "stepAsr" && mode.timeout) throw new Error("timeout of 2000ms exceeded");
    events.push(e);
    return {};
  });
  return { events, steps: () => events.filter((e) => e.action === "stepAsr"), ticks: () => events.filter((e) => e.action === "tick") };
}
/** 腾讯提交成功；之后查状态一律「还在跑」（不碰真的腾讯） */
const tencentOk = (t: any, id = 77) => {
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { Status: 1 } }));
  return t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: id } }));
};
const finishCall = async (tl: Buffer) => (await main({ httpMethod: "POST", path: "/classroom-api/lessons/recA/finish", headers: { authorization: "Bearer tok", "x-device": "dev1" }, body: JSON.stringify(finishOf(tl)) })) as { statusCode: number };
/** 已提交、等识别的课（run 由测试给定） */
function transcribing(w: World, step: Record<string, unknown>, audioBytes = AUDIO, audioSec = 900) {
  Object.assign(w.row, { stage: "transcribing", mergedFileId: "recA/merged.mp3", audioSec, asrTaskId: null,
    diar: { mode: "local", modelReady: true, audioSha256: audioSha, audioBytes, usedParts: null, timeline: { object: `recA/diar-${audioSha.slice(0, 16)}.bin`, sha256: sha256(w.timeline!), bytes: w.timeline!.length }, step } });
}
const RUN = "0123456789abcdef";
const stepEvent = (run: string, delay = 0, issuedAt = Date.now()) =>
  ({ action: "stepAsr", lessonId: "recA", run, delay, issuedAt, signature: createHmac("sha256", "key").update(`classroom-step/3/${issuedAt}/recA/${run}/${delay}`).digest("hex") });
const tick = () => main({ action: "tick", lessonId: "recA" });
const MIN = 60_000;

test("finish：本机分人课只建识别尝试、不提交腾讯也不调转发；放锁后投递 stepAsr（第 1 次、不延迟）", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  const inv = invoker(t);
  assert.equal((await finishCall(w.timeline!)).statusCode, 200);
  assert.equal(tencent.mock.callCount(), 0);
  assert.equal(w.relays.length, 0);
  assert.equal(w.row.stage, "transcribing");
  const step = w.row.diar.step;
  assert.match(step.run, /^[0-9a-f]{16}$/);
  assert.equal(step.attempt, 1);
  assert.deepEqual(inv.steps().map((e) => [e.run, e.delay]), [[step.run, 0]]);
  assert.equal(w.row.lockedUntil, 0, "投递前已放锁");
});

test("stepAsr：认领、经转发识别、写转写进 summarizing、记每段细节，交新的 tick 出总结；签名不对、重复事件不处理", async (t) => {
  const w = fake(t, { words: lessonWords, timeline: lessonTimeline });
  const inv = invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() });
  assert.deepEqual(await main({ ...stepEvent(RUN), signature: "0".repeat(64) }), { ok: false, error: "UNAUTHORIZED" });
  await main(stepEvent(RUN));
  assert.equal(w.row.stage, "summarizing");
  assert.ok(w.row.transcript.startsWith("[老师 00:00-00:01] 我们开始。\n[学生 00:02-00:03] 好的老师。"));
  assert.ok(w.row.transcript.includes("请把这几个步骤写在练习本上"));
  assert.equal(w.relays.length, 1);
  const step = w.row.diar.step;
  assert.ok(step.claimedAt > 0);
  assert.deepEqual(step.pieces.map((p: any) => [p.bytes, p.cut, p.out, p.rerun]), [[[0, AUDIO], "start", lessonWords.length, false]]);
  assert.deepEqual(step.seams, []);
  assert.equal(inv.ticks().length, 1);
  assert.equal(w.row.attempts, 0);
  assert.deepEqual(await main(stepEvent(RUN)), { ok: true, skipped: true }); // 已出结果：重复事件退出
  assert.equal(w.relays.length, 1);
});

test("临时错误（转发忙 503）：第 1 次 → 建第 2 次尝试（忙不缩短段长）延迟 10–30 秒投递；第 1 次晚到的事件退出；第 2 次也失败 → 转腾讯一次", async (t) => {
  const w = fake(t, { relay: () => 503 });
  const tencent = tencentOk(t);
  const inv = invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() });
  await main(stepEvent(RUN));
  const r2 = w.row.diar.step;
  assert.equal(r2.attempt, 2);
  assert.notEqual(r2.run, RUN);
  assert.equal(r2.claimedAt, undefined, "整段替换，不带第 1 次的认领");
  assert.equal(r2.target, PIECE_TARGET, "转发忙：段数翻倍只会更挤，不缩短");
  const [ev] = inv.steps();
  assert.equal(ev.run, r2.run);
  assert.ok(ev.delay >= 10 && ev.delay <= 30);
  assert.deepEqual(await main(stepEvent(RUN)), { ok: true, skipped: true });
  await main(stepEvent(r2.run));
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.diar.fallback.reason, "阶跃识别失败");
  assert.equal(w.row.stage, "transcribing");
  assert.equal(w.row.attempts, 0);
  assert.equal(w.row.diar.dm.status, "sent");
  assert.deepEqual(await main(stepEvent(r2.run)), { ok: true, skipped: true }); // 已兜底：晚到的事件认领不到
  assert.equal(tencent.mock.callCount(), 1);
});

test("不会自己好的错误直接转腾讯、不建第 2 次：内容拦截、额度", async (t) => {
  for (const [out, reason] of [["risk_blocked", "阶跃内容拦截"], [402, "阶跃额度或鉴权"]] as const) {
    const w = fake(t, { relay: () => out });
    const tencent = tencentOk(t);
    invoker(t);
    transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() });
    await main(stepEvent(RUN));
    assert.equal(w.row.diar.fallback.reason, reason);
    assert.equal(w.row.diar.step.attempt, 1);
    assert.equal(tencent.mock.callCount(), 1);
    t.mock.restoreAll();
  }
});

test("旧认领者的结果晚到：认领已换（claimedAt 不同）→ 写结果零行，不写转写、不投 tick", async (t) => {
  const w = fake(t);
  const inv = invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() });
  const relay = w.relay;
  w.relay = (r, n) => { w.row.diar.step.claimedAt = 1; return relay(r, n); }; // 识别途中，库里的认领被换了
  await main(stepEvent(RUN));
  assert.equal(w.row.transcript, undefined);
  assert.equal(w.row.stage, "transcribing");
  assert.equal(inv.ticks().length, 0);
});

test("看门狗：5 分钟未认领 → 抢到 nudgedAt 重投同一个 run；接着再扫只等；重投后 90 秒仍未认领 → 转腾讯一次", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  const inv = invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() - 6 * MIN });
  await tick();
  assert.ok(w.row.diar.step.nudgedAt > 0);
  assert.deepEqual(inv.steps().map((e) => e.run), [RUN]);
  await tick();
  assert.equal(inv.steps().length, 1, "已重投：不再投");
  assert.equal(tencent.mock.callCount(), 0);
  w.row.diar.step.nudgedAt = Date.now() - 91_000;
  await tick();
  await tick();
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.diar.fallback.reason, "阶跃投递失败");
});

test("看门狗：已认领不满 6 分钟只等；认领后 6 分钟没结果（调用被硬杀）→ 转腾讯", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() - 7 * MIN, claimedAt: Date.now() - 2 * MIN });
  await tick();
  assert.equal(tencent.mock.callCount(), 0);
  w.row.diar.step.claimedAt = Date.now() - 6 * MIN;
  await tick();
  assert.equal(w.row.diar.fallback.reason, "阶跃识别超时");
  assert.equal(tencent.mock.callCount(), 1);
});

test("没有运行角色凭据：未满 5 分钟只等，该重投时转腾讯", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  invoker(t);
  const saved = process.env.TENCENTCLOUD_SESSIONTOKEN;
  delete process.env.TENCENTCLOUD_SESSIONTOKEN;
  try {
    transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() - 2 * MIN });
    await tick();
    assert.equal(tencent.mock.callCount(), 0);
    w.row.diar.step.startedAt = Date.now() - 6 * MIN;
    await tick();
    assert.equal(tencent.mock.callCount(), 1);
    assert.equal(w.row.diar.fallback.reason, "阶跃投递失败");
  } finally {
    process.env.TENCENTCLOUD_SESSIONTOKEN = saved;
  }
});

test("finish 后投递明确失败（接口报错码）：本次就记 dispatchFailed 并转腾讯一次", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  invoker(t, { fail: true });
  assert.equal((await finishCall(w.timeline!)).statusCode, 200);
  assert.equal(w.row.diar.step.dispatchFailed, true);
  assert.equal(w.row.diar.fallback.reason, "阶跃投递失败");
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.lockedUntil, 0);
});

test("投递超时（结果未知）：什么都不写，交看门狗；5 分钟后重投", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  const mode = { timeout: true };
  invoker(t, mode);
  await finishCall(w.timeline!);
  const run = w.row.diar.step.run;
  assert.equal(w.row.diar.step.dispatchFailed, undefined);
  assert.equal(w.row.diar.fallback, undefined);
  t.mock.restoreAll();
  fake(t, { row: w.row }); // 同一行，新的假世界
  const inv = invoker(t);
  w.row.diar.step.startedAt = Date.now() - 6 * MIN;
  await tick();
  assert.deepEqual(inv.steps().map((e) => e.run), [run]);
  assert.equal(tencent.mock.callCount(), 0);
});

test("转腾讯之后阶跃事件才到：认领写不到，腾讯只提交一次", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() - 11 * MIN });
  await tick(); // 10 分钟未认领 → 兜底
  assert.equal(tencent.mock.callCount(), 1);
  assert.deepEqual(await main(stepEvent(RUN)), { ok: true, skipped: true });
  assert.equal(w.relays.length, 0);
  assert.equal(tencent.mock.callCount(), 1);
});

test("首次转腾讯是条件写：别处刚兜底（库里已有 fallback）→ 本次不提交腾讯", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() - 11 * MIN });
  w.beforePatch = (query, patch) => { if (patch.diar?.tencentSubmit === "started") w.row.diar = { ...w.row.diar, fallback: { reason: "阶跃识别失败", at: 1 } }; };
  await tick();
  assert.equal(tencent.mock.callCount(), 0);
});

test("腾讯拒单后的重提是条件写：两个重试者只有一个把 failed 改成 started", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t, 9);
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: 0 });
  Object.assign(w.row.diar, { fallback: { reason: "阶跃识别失败", at: 1 }, tencentSubmit: "failed", dm: { uuid: "u", text: "t", to: "ou_boss", status: "sent", firstAt: 1 } });
  let raced = false;
  w.beforePatch = (query, patch) => { if (!raced && patch.diar?.tencentSubmit === "started") { raced = true; w.row.diar = { ...w.row.diar, tencentSubmit: "started" }; } };
  await tick();
  assert.equal(tencent.mock.callCount(), 0, "别人先抢到：本次不提交");
  w.beforePatch = undefined;
  w.row.diar.tencentSubmit = "failed";
  await tick();
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.asrTaskId, 9);
});

test("服务端开关在识别前关了：认领后转腾讯（原因「服务端已关」），不私信", async (t) => {
  const w = fake(t);
  const tencent = tencentOk(t);
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() });
  process.env.LOCAL_DIAR = "0";
  try {
    await main(stepEvent(RUN));
  } finally {
    process.env.LOCAL_DIAR = "1";
  }
  assert.equal(w.row.diar.fallback.reason, "服务端已关");
  assert.equal(w.row.diar.dm, undefined);
  assert.equal(tencent.mock.callCount(), 1);
});

// 110 分钟连续说话、每 10 秒换人：切 3 段，切点落在换人处（没有停顿），接缝核对必报
const LONG_SEGS = 220, LONG_FRAMES = 834; // 每段 834 帧 = 30.024 秒
const long: Timeline = {
  header: { naming: "voiceprint" },
  segs: Array.from({ length: LONG_SEGS }, (_, i) => ({ seq: i + 1, mp3Bytes: LONG_FRAMES * FRAME_BYTES, samples: LONG_FRAMES * 576 })),
  turns: Array.from({ length: 660 }, (_, i) => ({ start: i * 10, end: i * 10 + 10, role: i % 2 ? "学生" : "老师" })), silences: [],
};
const LONG_BYTES = LONG_SEGS * LONG_FRAMES * FRAME_BYTES, LONG_SEC = LONG_SEGS * LONG_FRAMES * FRAME_SEC;
const HAN = "天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光果珍李柰菜重芥姜";
/** 每 0.25 秒一个字；pause 里留空（真实的停顿） */
const speak = (pauses: [number, number][]) => {
  const out: Word[] = [];
  for (let i = 0, x = 0; x < LONG_SEC - 0.3; i++, x = i * 0.25) if (!pauses.some(([a, b]) => x + 0.2 > a && x < b)) out.push(W(HAN[(i * 7) % HAN.length], x, x + 0.2));
  return out;
};

test("直连三段：第二段先断线，第一段仍可完成；新任务仅发送第二、三段，逐字稿与一次成功一致", { timeout: 15000 }, async t => {
  const w = fake(t, { timeline: gzipSync(encodeTimeline(long)), words: speak([]) });
  invoker(t);
  const parts = stepPieces(long, LONG_BYTES)!;
  const results = parts.map(p => ({ words: w.words.filter(x => x.start >= p.offset && x.start < p.offset + p.sec) }));
  const sent: number[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      const i = parts.findIndex(p => req.headers.range === `bytes=${p.start}-${p.end - 1}`);
      assert.ok(i >= 0);
      const p = parts[i];
      res.writeHead(206, { "Content-Range": `bytes ${p.start}-${p.end - 1}/${LONG_BYTES}` });
      return res.end(Buffer.alloc(p.end - p.start, i));
    }
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const { data, input } = JSON.parse(Buffer.concat(body).toString()).audio;
    assert.equal(input.transcription.model, "stepaudio-2.5-asr");
    const i = Buffer.from(data.slice(0, 4), "base64")[0];
    sent.push(i);
    if (i === 1 && sent.filter(n => n === 1).length === 1) return res.destroy();
    if (i === 0) {
      while (!sent.includes(1) && !res.destroyed) await new Promise(resolve => setTimeout(resolve, 5));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    res.end(sse(results[i].words, parts[i].offset));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const previous = process.env.STEP_DIRECT;
  process.env.STEP_DIRECT = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.STEP_DIRECT; else process.env.STEP_DIRECT = previous;
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const local = `http://127.0.0.1:${address.port}`;
  t.mock.method(https, "get", (_: URL, opts: http.RequestOptions, cb: (r: http.IncomingMessage) => void) => http.get(local, opts, cb));
  t.mock.method(https, "request", (_: URL, opts: http.RequestOptions) => http.request(local, opts));
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() }, LONG_BYTES, Math.round(LONG_SEC));
  await main(stepEvent(RUN));
  assert.deepEqual(sent.slice().sort(), [0, 1]);
  assert.ok(w.row.diar.step.resumeSha);
  await main(stepEvent(w.row.diar.step.run));
  assert.deepEqual(sent.slice(2).sort(), [1, 2]);
  assert.equal(w.row.stage, "summarizing");
  assert.equal(w.row.transcript, stepTranscript(long, Math.round(LONG_SEC), parts, results));
});

for (const failure of ["断网", "限流", "写入断网", "暂存损坏", "录音已换"] as const) {
  test(`长课跨任务恢复：${failure}，按原顺序拼接，重复投递不会再识别`, async (t) => {
    const w = fake(t, { timeline: gzipSync(encodeTimeline(long)), words: speak([]) });
    const base = w.relay;
    let failWrite = failure === "写入断网";
    w.beforePatch = (_, patch) => {
      if (failWrite && patch.transcript) { failWrite = false; throw new Error("fetch failed"); }
    };
    w.relay = (r, n) => {
      if (n === 2 && failure !== "写入断网") {
        if (failure === "限流") return 429;
        throw new Error("fetch failed");
      }
      return base(r, n);
    };
    invoker(t);
    transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() }, LONG_BYTES, Math.round(LONG_SEC));
    await main(stepEvent(RUN));
    const step = w.row.diar.step;
    assert.equal(step.attempt, 2);
    assert.equal(step.target, PIECE_TARGET);
    assert.ok(step.resumeSha && w.resume);
    assert.equal(w.relays.length, 3);
    if (failure === "暂存损坏") w.resume[0] ^= 1;
    if (failure === "录音已换") w.row.diar.audioSha256 = "d".repeat(64);
    await main(stepEvent(step.run));
    assert.equal(w.row.stage, "summarizing");
    assert.equal(w.row.diar.step.resumeSha, undefined);
    assert.equal(w.resume, undefined);
    const original = w.relays.slice(0, 3);
    assert.deepEqual(w.relays.slice(3), failure === "写入断网" ? [] :
      failure === "暂存损坏" || failure === "录音已换" ? original : [original[1]]);
    assert.deepEqual(w.row.diar.step.pieces.map((p: any) => p.bytes), original.map(p => [p.start, p.end]));
    assert.deepEqual(await main(stepEvent(step.run)), { ok: true, skipped: true });
  });
}

test("长课接缝切在说话上：按第一遍逐字的空档换切点，只重跑一侧，用重跑后的结果；记下哪段重跑、接缝是否仍报", async (t) => {
  const tl = gzipSync(encodeTimeline(long));
  const w = fake(t, { timeline: tl, words: speak([[2230, 2231.5]]) });
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() }, LONG_BYTES, Math.round(LONG_SEC));
  await main(stepEvent(RUN));
  assert.equal(w.row.stage, "summarizing");
  const step = w.row.diar.step;
  assert.equal(w.relays.length, 4, "3 段 + 重跑前一段");
  assert.deepEqual(step.pieces.map((p: any) => p.rerun), [true, false, false]);
  assert.equal(step.pieces[1].cut, "word");
  assert.ok(Math.abs(step.pieces[1].bytes[0] / FRAME_BYTES * FRAME_SEC - 2230.75) < 0.04);
  assert.deepEqual(step.seams.map((s: any) => s.still), [false, true], "第 2 条接缝附近没有空档，照用");
  assert.equal(w.relays[3].start, 0);
});

test("长课换切点后重跑出错：用第一遍（已通过验收）的结果，不建第 2 次、不转腾讯", async (t) => {
  const tl = gzipSync(encodeTimeline(long));
  const w = fake(t, { timeline: tl, words: speak([[2230, 2231.5]]) });
  const base = w.relay;
  w.relay = (r, n) => (n === 4 ? "server_error" : base(r, n));
  const tencent = tencentOk(t);
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() }, LONG_BYTES, Math.round(LONG_SEC));
  await main(stepEvent(RUN));
  assert.equal(w.row.stage, "summarizing");
  assert.equal(w.row.diar.step.attempt, 1);
  assert.deepEqual(w.row.diar.step.pieces.map((p: any) => [p.cut, p.rerun]), [["start", false], ["turn", false], ["turn", false]]);
  assert.equal(tencent.mock.callCount(), 0);
});

test("长课第一遍有一段漏识别（说话 10 分钟零字）：拼接验收不过 → 当临时错误建第 2 次尝试", async (t) => {
  const tl = gzipSync(encodeTimeline(long));
  const w = fake(t, { timeline: tl, words: speak([[3000, 3600]]) });
  invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() }, LONG_BYTES, Math.round(LONG_SEC));
  await main(stepEvent(RUN));
  assert.equal(w.row.stage, "transcribing");
  assert.equal(w.row.diar.step.attempt, 2);
  assert.equal(w.row.diar.step.target, RETRY_TARGET, "识别质量问题：第 2 次切短");
});

test("认领后抛错（签名链接请求瞬断）：当临时错误建第 2 次尝试，不等 6 分钟看门狗；第 2 次正常出结果", async (t) => {
  const w = fake(t, { signFails: 1, words: lessonWords, timeline: lessonTimeline });
  const tencent = tencentOk(t);
  const inv = invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() });
  await main(stepEvent(RUN));
  const r2 = w.row.diar.step;
  assert.equal(r2.attempt, 2);
  assert.equal(w.row.lockedUntil, 0);
  assert.deepEqual(inv.steps().map((e) => e.run), [r2.run]);
  await main(stepEvent(r2.run));
  assert.equal(w.row.stage, "summarizing");
  assert.equal(tencent.mock.callCount(), 0);
});

test("时间线没传上：finish 时直接转腾讯，不提交阶跃", async (t) => {
  const w = fake(t, { timeline: null });
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 5 } }));
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  assert.equal((await finishCall(gzipSync(encodeTimeline(short)))).statusCode, 200);
  assert.equal(w.relays.length, 0);
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.diar.fallback.reason, "时间线没传上");
  // 飞书客户端在模块里缓存了第一次构造时的 fetch，私信条数看库里的送达状态
  assert.equal(w.row.diar.dm.status, "sent");
});

test("兜底时录音签名链接拿不到（腾讯还没收到请求）：记 failed 可自动重提，不进人工核对；私信照发", async (t) => {
  const w = fake(t, { timeline: null, signFails: 1 });
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 5 } }));
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  await finishCall(gzipSync(encodeTimeline(short)));
  assert.equal(tencent.mock.callCount(), 0);
  assert.equal(w.row.diar.tencentSubmit, "failed");
  assert.equal(w.row.diar.dm.status, "sent");
  await tick();
  assert.equal(tencent.mock.callCount(), 1, "重提成功");
  assert.equal(w.row.diar.tencentSubmit, "ok");
});

test("兜底时腾讯提交连接中断（没有错误码，可能已收单）：留「待核对」，tick 不自动重提，管理员核对", async (t) => {
  const w = fake(t, { timeline: null });
  let hangUp = true, wrongLength = false;
  let describe = async (_p: any): Promise<any> => ({ Data: { Status: 1 } });
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => { if (hangUp) throw new Error("socket hang up"); return { Data: { TaskId: 9 } }; });
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", (p: any) => describe(p));
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  await finishCall(gzipSync(encodeTimeline(short)));
  assert.equal(w.row.diar.tencentSubmit, "started");
  w.row.lockedUntil = 0;
  await main({ action: "tick", lessonId: "recA" });
  await main({ action: "tick", lessonId: "recA" });
  assert.equal(tencent.mock.callCount(), 1);
  hangUp = false;
  const retry = async (body: unknown) => {
    const res: any = await main({ httpMethod: "POST", path: "/classroom-api/admin/lessons/recA/retry", headers: { authorization: "Bearer tok" }, body: JSON.stringify(body) });
    if (res.statusCode === 200) { w.row.lockedUntil = 0; await tick(); } // 投给另一次调用时，由那次 tick 推进
    return res.statusCode;
  };
  for (const stage of ["transcribing", "failed"]) {
    const unsure = () => Object.assign(w.row, { stage, failedStage: "transcribing", attempts: 3, asrTaskId: null, lockedUntil: 0, diar: { ...w.row.diar, tencentSubmit: "started" } });
    // 普通「重新处理」：不动待核对，不重提（可能已收单）
    unsure();
    let before = tencent.mock.callCount();
    assert.equal(await retry({}), 200);
    assert.equal(tencent.mock.callCount(), before, `${stage}：普通重试不重提`);
    assert.equal(w.row.diar.tencentSubmit, "started");
    // 管理员核对没收单：明确选「重新提交」才重提一次
    unsure();
    before = tencent.mock.callCount();
    assert.equal(await retry({ tencent: "resubmit" }), 200);
    assert.equal(tencent.mock.callCount(), before + 1, `${stage}：确认没收单后重提`);
    assert.equal(w.row.diar.tencentSubmit, "ok");
    // 管理员核对已收单：接回原任务号，不重提。先向腾讯核对：查不到、时长对不上都拒绝，课仍待核对
    unsure();
    before = tencent.mock.callCount();
    describe = async ({ TaskId }: any) => { if (TaskId !== 4321) throw Object.assign(new Error("任务不存在"), { code: "InvalidParameter" }); return { Data: { Status: 1, AudioDuration: w.row.audioSec + (wrongLength ? 300 : 0.4) } }; };
    assert.equal(await retry({ tencent: "4320" }), 400, "查不到的任务号");
    wrongLength = true;
    assert.equal(await retry({ tencent: "4321" }), 400, "时长对不上（别的课）");
    wrongLength = false;
    assert.deepEqual([w.row.asrTaskId, w.row.diar.tencentSubmit], [null, "started"], "拒绝后仍待核对");
    assert.equal(await retry({ tencent: "4321" }), 200);
    assert.equal(tencent.mock.callCount(), before, `${stage}：接回原任务不重提`);
    assert.deepEqual([w.row.asrTaskId, w.row.diar.tencentSubmit, w.row.stage], [4321, "ok", "transcribing"]);
  }
  // 已不在待核对：明确操作返回 409，不写
  assert.equal(await retry({ tencent: "resubmit" }), 409);
});

for (const sec of [60, 600]) test(`几乎没人说话（只识别出「嗯」，录音 ${sec} 秒）：验收通过的空稿按没录到处理，不建第 2 次、不转腾讯、不进注定失败的总结`, async (t) => {
  const w = fake(t, { words: [W("嗯。", 0.5, 0.8)] });
  const tencent = tencentOk(t);
  const inv = invoker(t);
  transcribing(w, { run: RUN, attempt: 1, startedAt: Date.now() }, AUDIO, sec);
  await main(stepEvent(RUN));
  assert.equal(w.row.stage, "empty");
  assert.equal(w.row.diar.step.attempt, 1);
  assert.equal(tencent.mock.callCount(), 0);
  assert.equal(inv.ticks().length, 0);
});

test("兜底时腾讯提交抛错：记 failed 但 failedStage = transcribing；重试直接重提腾讯，不再提交阶跃、不重拼", async (t) => {
  const w = fake(t, { timeline: null });
  let fail = true;
  // 腾讯明确拒单（带错误码）才自动重提
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => { if (fail) throw Object.assign(new Error("腾讯忙"), { code: "FailedOperation" }); return { Data: { TaskId: 9 } }; });
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { Status: 1 } }));
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  await finishCall(gzipSync(encodeTimeline(short)));
  assert.equal(w.row.stage, "failed");
  assert.equal(w.row.failedStage, "transcribing");
  assert.equal(w.row.diar.tencentSubmit, "failed");
  const uuid = w.row.diar.dm.uuid;
  fail = false;
  w.row.lockedUntil = 0;
  await main({ action: "tick", lessonId: "recA" });
  assert.equal(tencent.mock.callCount(), 2);
  assert.equal(w.row.asrTaskId, 9);
  assert.equal(w.relays.length, 0);
  assert.equal(w.row.diar.dm.uuid, uuid); // 原因和私信不重新生成（同一 uuid，飞书只出一条）
  assert.equal(w.row.diar.fallback.reason, "时间线没传上");
});

test("兜底课腾讯 Status 3：清掉任务号、保持 transcribing；重试只重提腾讯", async (t) => {
  const w = fake(t);
  let status = 3;
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 11 } }));
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { Status: status, ErrorMsg: "x", ResultDetail: [] } }));
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  Object.assign(w.row, { stage: "transcribing", mergedFileId: "recA/merged.mp3", audioSec: 900, finish: finishOf(gzipSync(encodeTimeline(short))), asrTaskId: 10,
    diar: { mode: "local", fallback: { reason: "阶跃识别失败", at: 1 }, tencentSubmit: "ok", dm: { uuid: "u", text: "t", to: "ou_boss", status: "sent", firstAt: 1 } } });
  await main({ action: "tick", lessonId: "recA" });
  assert.equal(w.row.stage, "failed");
  assert.equal(w.row.failedStage, "transcribing");
  assert.equal(w.row.asrTaskId, null);
  w.row.lockedUntil = 0;
  status = 1; // 重提后的腾讯任务还在跑
  await main({ action: "tick", lessonId: "recA" });
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.asrTaskId, 11);
  assert.equal(w.relays.length, 0);
});

test("兜底课的腾讯转写按句整理；普通腾讯课原样", async (t) => {
  const w = fake(t);
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  const detail = [{ StartMs: 0, EndMs: 2000, SpeakerId: 0, FinalSentence: "嗯嗯。" }, { StartMs: 2000, EndMs: 5000, SpeakerId: 0, FinalSentence: "嗯，我们看这题。" },
    { StartMs: 6000, EndMs: 8000, SpeakerId: 0, FinalSentence: "先算面积。" }, { StartMs: 9000, EndMs: 9500, SpeakerId: 1, FinalSentence: "对。" }];
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { Status: 2, ResultDetail: detail } }));
  Object.assign(w.row, { stage: "transcribing", kind: "meeting", mergedFileId: "recA/merged.mp3", audioSec: 900, asrTaskId: 10, finish: finishOf(gzipSync(encodeTimeline(short))),
    diar: { mode: "local", fallback: { reason: "阶跃识别失败", at: 1 }, tencentSubmit: "ok", dm: { uuid: "u", text: "t", to: "ou_boss", status: "sent", firstAt: 1 } } });
  await main({ action: "tick", lessonId: "recA" }).catch(() => undefined);
  assert.equal(w.row.transcript, "[说话人1 00:02-00:08] 我们看这题。先算面积。");
  assert.equal(w.row.contentRevision, 1);
  assert.ok(w.calls.some(c=>c.includes("contentRevision=eq.1")));
  const w2 = fake(t);
  Object.assign(w2.row, { stage: "transcribing", kind: "meeting", mergedFileId: "recA/merged.mp3", audioSec: 900, asrTaskId: 10, finish: finishOf(gzipSync(encodeTimeline(short))), diar: null });
  await main({ action: "tick", lessonId: "recA" }).catch(() => undefined);
  assert.equal(w2.row.transcript, "[说话人1 00:00-00:02] 嗯嗯。\n[说话人1 00:02-00:05] 嗯，我们看这题。\n[说话人1 00:06-00:08] 先算面积。\n[说话人2 00:09-00:09] 对。");
});

test("建课：服务端开关开 + 新客户端 + 面授地点才是本机分人；老客户端不带 diar", async () => {
  const { diarModeFor } = await import("../src/server/local-diar");
  assert.equal(diarModeFor(true, true, "徐滨"), "local");
  assert.equal(diarModeFor(true, true, "网课"), "tencent");
});
