/**
 * 本机分人 + 阶跃转写的云端流程：finish 只提交阶跃并投递专门查询；查到结果写转写、交给新的 tick 出总结；
 * 阶跃失败、时间线没传上时转腾讯兜底（阶段保持 transcribing、不计重试、私信创建者一次）。所有外部请求都是假的。
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { asr } from "tencentcloud-sdk-nodejs-asr";
import { CommonClient } from "tencentcloud-sdk-nodejs-common/tencentcloud/common";

import { encodeTimeline } from "../src/server/local-diar";

Object.assign(process.env, {
  CLOUDBASE_ENV_ID: "env", CLOUDBASE_API_KEY: "key", REPORT_BASE_URL: "https://x/report.html", API_BASE_URL: "https://x/api",
  TENCENT_SECRET_ID: "tid", TENCENT_SECRET_KEY: "tkey", STEPFUN_API_KEY: "skey", FEISHU_APP_ID: "fid", FEISHU_APP_SECRET: "fsecret", ADMIN_OPEN_IDS: "ou_boss,ou_other",
  TENCENTCLOUD_SECRETID: "id", TENCENTCLOUD_SECRETKEY: "k", TENCENTCLOUD_SESSIONTOKEN: "tok",
});
const { main, sha256 } = await import("../functions/classroom-api/index");

const AUDIO = 30 * 120_000;
const timeline = gzipSync(encodeTimeline({
  header: { naming: "voiceprint" },
  segs: Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, mp3Bytes: 120_000, samples: 480_000 })),
  turns: [{ start: 0, end: 2, role: "老师" }, { start: 2, end: 4, role: "学生" }], silences: [],
}));
const audioSha = "a".repeat(64);
const finish = { startedAt: "2026-12-04T08:00:00Z", endedAt: "2026-12-04T08:15:00Z", audio: { sha256: audioSha, bytes: AUDIO }, diar: { sha256: sha256(timeline), bytes: timeline.length } };
const words = [["我", 0, 300], ["们", 300, 600], ["开", 600, 900], ["始。", 900, 1200], ["好", 2100, 2400], ["的", 2400, 2700], ["老", 2700, 3000], ["师。", 3000, 3300]]
  .map(([text, start_time, end_time]) => ({ text, start_time, end_time }));

type World = { row: Record<string, any>; calls: string[]; stepSubmits: number; stepStatus: string; dms: any[]; timelineStored: boolean };
function fake(t: any, opts: Partial<World> = {}): World {
  const w: World = {
    row: { _id: "recA", teacherOpenId: "ou_me", teacherName: "牛老师", course: "物理", student: "小雨", location: "文定", kind: "lesson", stage: "recording", attempts: 0,
      lockedUntil: 0, startAt: Date.UTC(2026, 11, 4), endAt: 0, updatedAt: 0, device: "dev1", finalUploadAt: 1, diar: { mode: "local", modelReady: true } },
    calls: [], stepSubmits: 0, stepStatus: "SUCCESS", dms: [], timelineStored: true, ...opts,
  };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit = {}) => {
    const url = String(input), method = init.method ?? "GET";
    w.calls.push(`${method} ${url}`);
    if (url.includes("/classroom_sessions")) return Response.json([{ _id: sha256("tok"), openId: "ou_me", name: "牛老师", scheduleName: "牛" }]);
    if (url.includes("/rdb/rest/classroom_lessons")) {
      if (method === "GET" && url.includes("createdAt=gte.")) return Response.json([]); // 本周统计
      if (method === "GET" && url.includes("attempts=lt.")) return Response.json([]);
      if (method === "GET" && url.includes("notifiedAt=is.null")) return Response.json([]);
      if (method === "PATCH") Object.assign(w.row, JSON.parse(String(init.body)));
      return Response.json([w.row]);
    }
    if (url.includes("/rdb/rest/classroom_segments")) return Response.json([]);
    if (method === "HEAD") return new Response(null, { headers: { "content-length": String(AUDIO) } });
    if (url.includes("/object/sign/")) return Response.json({ fullSignedURL: "https://signed/audio" });
    if (url.includes("/object/authenticated/classroom/recA/diar-")) return w.timelineStored ? new Response(timeline) : new Response(null, { status: 404 });
    if (method === "DELETE") return Response.json([]);
    if (url === "https://api.stepfun.com/v1/audio/asr/file/submit") {
      w.stepSubmits++;
      const body = JSON.parse(String(init.body));
      assert.equal(body.audio.url, "https://signed/audio");
      assert.equal(body.request.enable_speaker_info, false);
      return Response.json({ task_id: "task-1" });
    }
    if (url === "https://api.stepfun.com/v1/audio/asr/file/query") {
      if (w.stepStatus === "SUCCESS") return Response.json({ duration: 4, result: [{ text: "", utterances: [{ words }] }] });
      return Response.json({ status: w.stepStatus, ...(w.stepStatus === "FAILED" ? { error: { stage: "asr", message: "x" } } : {}) });
    }
    if (url.includes("open.feishu.cn") && url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "ft", expire: 7200 });
    if (url.includes("open.feishu.cn") && url.includes("/im/v1/messages")) { w.dms.push(JSON.parse(String(init.body))); return Response.json({ code: 0, data: {} }); }
    throw new Error(`意外的请求 ${method} ${url}`);
  });
  return w;
}
const finishCall = async () => (await main({ httpMethod: "POST", path: "/classroom-api/lessons/recA/finish", headers: { authorization: "Bearer tok", "x-device": "dev1" }, body: JSON.stringify(finish) })) as { statusCode: number };
const stepPollEvent = (window: number) => {
  const issuedAt = Date.now();
  return { action: "stepPoll", lessonId: "recA", window, issuedAt, signature: createHmac("sha256", "key").update(`classroom-step/1/${issuedAt}/recA/${window}`).digest("hex") };
};

test("finish：本机分人课只提交阶跃、不提交腾讯，释放租约后投递第 1 个查询窗口", async (t) => {
  const w = fake(t);
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 1 } }));
  const invoke = t.mock.method(CommonClient.prototype, "request", async () => ({}));
  const res = await finishCall();
  assert.equal(res.statusCode, 200);
  assert.equal(w.stepSubmits, 1);
  assert.equal(tencent.mock.callCount(), 0);
  assert.equal(w.row.stage, "transcribing");
  assert.equal(w.row.diar.step.taskId, "task-1");
  assert.equal(w.row.diar.audioSha256, audioSha);
  assert.equal(w.row.diar.timeline.sha256, sha256(timeline));
  const events = invoke.mock.calls.map((c: any) => JSON.parse(c.arguments[1].ClientContext));
  assert.ok(events.some((e: any) => e.action === "stepPoll" && e.window === 1));
});

test("stepPoll：查到结果写转写、进 summarizing，交给新的 tick 出总结；签名不对不处理", async (t) => {
  const w = fake(t);
  t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => { throw new Error("不该提交腾讯"); });
  const invoke = t.mock.method(CommonClient.prototype, "request", async () => ({}));
  Object.assign(w.row, { stage: "transcribing", mergedFileId: "recA/merged.mp3", audioSec: 900, finish,
    diar: { mode: "local", modelReady: true, audioSha256: audioSha, audioBytes: AUDIO, usedParts: null, timeline: { object: `recA/diar-${audioSha.slice(0, 16)}.bin`, sha256: sha256(timeline), bytes: timeline.length },
      step: { submit: "ok", taskId: "task-1", submittedAt: Date.now(), polls: 0 } } });
  assert.deepEqual(await main({ ...stepPollEvent(1), signature: "0".repeat(64) }), { ok: false, error: "UNAUTHORIZED" });
  await main(stepPollEvent(1));
  assert.equal(w.row.stage, "summarizing");
  assert.match(w.row.transcript, /^\[老师 00:00-00:01\] 我们开始。\n\[学生 00:02-00:03\] 好的老师。$/);
  assert.equal(w.row.diar.step.polls, 1);
  const events = invoke.mock.calls.map((c: any) => JSON.parse(c.arguments[1].ClientContext));
  assert.ok(events.some((e: any) => e.action === "tick" && e.lessonId === "recA"));
  assert.equal(w.row.attempts, 0);
});

test("阶跃识别失败：转腾讯兜底一次，阶段保持 transcribing、不计重试，私信只发创建者", async (t) => {
  const w = fake(t, { stepStatus: "FAILED" });
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 77 } }));
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  Object.assign(w.row, { stage: "transcribing", mergedFileId: "recA/merged.mp3", audioSec: 900, finish,
    diar: { mode: "local", audioSha256: audioSha, audioBytes: AUDIO, step: { submit: "ok", taskId: "task-1", submittedAt: Date.now(), polls: 0 } } });
  await main(stepPollEvent(1));
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.asrTaskId, 77);
  assert.equal(w.row.stage, "transcribing");
  assert.equal(w.row.attempts, 0);
  assert.equal(w.row.diar.fallback.reason, "阶跃识别失败");
  assert.equal(w.row.diar.tencentSubmit, "ok");
  assert.equal(w.dms.length, 1);
  assert.equal(w.row.diar.dm.status, "sent");
  assert.match(JSON.parse(w.dms[0].content).text, /^【腾讯兜底】牛老师 的「物理 · 小雨」（12月4日）：阶跃识别失败。本周兜底 1 节 \/ 本机成功 0 节。课程编号 recA$/);
});

test("时间线没传上：finish 时直接转腾讯，不提交阶跃", async (t) => {
  const w = fake(t, { timelineStored: false });
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 5 } }));
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  assert.equal((await finishCall()).statusCode, 200);
  assert.equal(w.stepSubmits, 0);
  assert.equal(tencent.mock.callCount(), 1);
  assert.equal(w.row.diar.fallback.reason, "时间线没传上");
  // 飞书客户端在模块里缓存了第一次构造时的 fetch，私信条数看库里的送达状态
  assert.equal(w.row.diar.dm.status, "sent");
});

test("兜底时腾讯提交抛错：记 failed 但 failedStage = transcribing；重试直接重提腾讯，不再提交阶跃、不重拼", async (t) => {
  const w = fake(t, { timelineStored: false });
  let fail = true;
  const tencent = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => { if (fail) throw new Error("腾讯忙"); return { Data: { TaskId: 9 } }; });
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  await finishCall();
  assert.equal(w.row.stage, "failed");
  assert.equal(w.row.failedStage, "transcribing");
  assert.equal(w.row.diar.tencentSubmit, "failed");
  const uuid = w.row.diar.dm.uuid;
  fail = false;
  w.row.lockedUntil = 0;
  await main({ action: "tick", lessonId: "recA" });
  assert.equal(tencent.mock.callCount(), 2);
  assert.equal(w.row.asrTaskId, 9);
  assert.equal(w.stepSubmits, 0);
  assert.equal(w.row.diar.dm.uuid, uuid); // 原因和私信不重新生成（同一 uuid，飞书只出一条）
  assert.equal(w.row.diar.fallback.reason, "时间线没传上");
});

test("建课：服务端开关开 + 新客户端 + 面授地点才是本机分人；老客户端不带 diar", async () => {
  const { diarModeFor } = await import("../src/server/local-diar");
  assert.equal(diarModeFor(true, true, "徐滨"), "local");
  assert.equal(diarModeFor(true, true, "网课"), "tencent");
});
