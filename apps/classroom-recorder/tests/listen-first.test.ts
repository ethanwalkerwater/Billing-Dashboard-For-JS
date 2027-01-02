/**
 * 0.1.16 总结先于学情：总结和报告草稿先写库、发一条私信，再归章节出完整报告；重试从归章节接着做；私信只发一条。
 * 函数里的 fetch 全部换成假的（数据库、DeepSeek、飞书都不碰真的），没认出来的请求直接报错。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { feishuGetStudent } from "./feishu-contract";

import { CommonClient } from "tencentcloud-sdk-nodejs-common/tencentcloud/common";

import * as L from "../src/server/logic";

Object.assign(process.env, {
  CLOUDBASE_ENV_ID: "env", CLOUDBASE_API_KEY: "key", REPORT_BASE_URL: "https://x/report.html", API_BASE_URL: "https://x/api",
  ADMIN_OPEN_IDS: "ou_boss0000001", AI_BASE_URL: "https://ai", AI_API_KEY: "k", AI_MODEL: "m", FEISHU_APP_ID: "a", FEISHU_APP_SECRET: "s",
  SCHEDULE_APP_TOKEN: "schedule", SCHEDULE_TABLE_ID: "table",
});
const { main, sha256 } = await import("../functions/classroom-api/index");

type Call = { method: string; url: string; body?: string };
const TEACHER = "ou_tang0000001";
const summary = JSON.stringify({
  parentSummary: "小宇爸爸妈妈好\n\n今天练了复述。",
  report: { topic: "复述", lead: "能复述", content: ["复述"], mastery: [{ name: "复述", status: "本课已学习", evidence: "老师讲解复述" }], performance: "好", issue: { title: "filler", fix: "列提纲" }, review: "复习", questions: [] },
});
const archive = {
  segments: [{ start: 0, end: 600, kind: "讲解", focus: "复述", line: 1, title: "复述", detail: "练习复述" }, { start: 600, end: 1200, kind: "练习", title: "造句", detail: "用新词造句" }],
  moments: [], facts: [], stats: { first: 0, last: 1200, learn: 1200, brk: 0, chat: 0, share: 1 },
};
const base = {
  _id: "recA", teacherOpenId: TEACHER, teacherName: "唐老师", student: "小宇", course: "初中英语", kind: "lesson", stage: "summarizing", attempts: 0,
  lockedUntil: 0, startAt: 0, endAt: 3_600_000, segments: {}, updatedAt: 0, transcript: "[老师 00:00-00:05] 今天复述\n[学生 19:00-19:59] 好的",
};

// 飞书客户端在第一次用时记下 fetch，所以 globalThis.fetch 只换一次，每个用例换的是 handler
let handler: (url: string, method: string, body?: string) => Response | Promise<Response> = () => { throw new Error("没装假云"); };
globalThis.fetch = (async (input: string, init: RequestInit = {}) => handler(decodeURIComponent(String(input)), init.method ?? "GET", typeof init.body === "string" ? init.body : undefined)) as typeof fetch;

function fakeCloud(lesson: Record<string, unknown>, o: { feishuFails?: boolean; sessionOpenId?: string; raceNotify?: Record<string, unknown>; stepFails?: (text: string) => boolean; sources?: Record<string, unknown>[]; backfillConflict?: Record<string, unknown>; markFails?: boolean } = {}) {
  lesson = { ...lesson };
  const calls: Call[] = [];
  const ok = (b: unknown, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status });
  handler = (url0, method, body) => {
    let url = url0;
    calls.push({ method, url, body });
    if (url.startsWith("https://api.stepfun.com/step_plan/v1/chat/completions")) {
      const text = JSON.parse(body!).messages.map((m: { content: string }) => m.content).join("\n");
      if (o.stepFails?.(text)) return ok({ error: { message: "busy" } }, 503);
      url = "https://ai/"; // 内容和 DeepSeek 的假回复一样
    }
    if (url.startsWith("https://ai/")) {
      const text = JSON.parse(body!).messages.map((m: { content: string }) => m.content).join("\n");
      if (text.includes("切成环节")) return ok({ choices: [{ message: { content: JSON.stringify({ segments: [{ start: "00:00", end: "10:00", kind: "讲解", title: "复述", detail: "练习复述" }, { start: "10:00", end: "20:00", kind: "练习", title: "造句", detail: "造句" }], moments: [], facts: [] }) } }] });
      if (text.includes("归成")) return ok({ choices: [{ message: { content: JSON.stringify({ chapters: [{ from: 0, to: 0, cat: "新知讲解", title: "复述", point: "复述" }, { from: 1, to: 1, cat: "当堂练习", title: "造句", point: "复述" }] }) } }] });
      return ok({ choices: [{ message: { content: summary } }] });
    }
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    // 发私信前回查课表定收件名单（课表没读到不算送达）：这节只有唐老师
    if (url.includes("/tables/table/records/recA")) return ok({ code: 0, data: { record: { record_id: "recA", fields: { 老师: ["唐"], 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: [{ text: "10:00-11:00｜小雨｜英语", type: "text" }] } } } });
    if (url.includes("/open-apis/im/v1/messages")) return o.feishuFails ? ok({ code: 230002, msg: "bot not in chat" }) : ok({ code: 0, data: {} });
    if (url.includes("/rdb/rest/classroom_admin_sessions")) return ok([{openId:"ou_boss0000001",expiresAt:Date.now()+60000}]);
    if (url.includes("/rdb/rest/classroom_sessions")) return ok([{ _id: sha256("tok"), openId: o.sessionOpenId ?? TEACHER, name: "唐老师", scheduleName: "唐" }]);
    // 用老师自己的写法（不套标准版式的段名校验），测的是流水线顺序，不是总结格式
    if (url.includes("/rdb/rest/classroom_teacher_styles")) return ok([{ teacherOpenId: TEACHER, teacherName: "唐老师", parent: "写成一封信", updatedAt: 100, updatedBy: "唐老师" }]);
    if (url.includes("/rdb/rest/classroom_prompts") || url.includes("/rdb/rest/classroom_segments")) return ok([]);
    if (url.includes("/rdb/rest/classroom_lessons") && method === "GET" && url.includes("_id=in.")) return ok(o.sources ?? []);
    if (url.includes("/rdb/rest/classroom_lessons") && method === "GET" && url.includes("select=transcript,archive")) return ok([o.backfillConflict]);
    if (url.includes("/rdb/rest/classroom_lessons") && method === "PATCH" && url.includes("archive=is.null")) return ok(o.backfillConflict ? [] : [{ _id: "x" }]);
    if (url.includes("/rdb/rest/classroom_lessons") && method === "PATCH" && o.markFails && body!.includes("summaryModel")) return ok({ message: "upstream" }, 503);
    if (url.includes("/rdb/rest/classroom_lessons") && method === "GET") return ok([url.includes("select=notify,notifiedAt") ? { notify: o.raceNotify } : lesson]);
    if (url.includes("/rdb/rest/classroom_lessons") && method === "PATCH") {
      if (url.includes("lockedUntil=lt.") || body?.includes('"summaryModel"')) Object.assign(lesson, JSON.parse(body!));
      if (url.includes("select=contentRevision")) {
        const rev = Number(lesson.contentRevision ?? 0);
        const patch = JSON.parse(body!);
        const query = new URL(url).searchParams;
        if (query.get("contentRevision") !== "eq." + rev || query.get("lockedUntil") !== "eq." + lesson.lockedUntil) return ok([]);
        Object.assign(lesson, patch, {contentRevision:rev + Number(!!patch.report)});
        return ok([{contentRevision:lesson.contentRevision}]);
      }
      if (url.includes("notify=is.null")) return ok(o.raceNotify ? [] : [{ _id: lesson._id }]); // raceNotify：另一个兜底先写成了
      return ok(url.includes("lockedUntil=lt.") ? [{ _id: lesson._id }] : null, url.includes("lockedUntil=lt.") ? 200 : 204);
    }
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  return calls;
}
const checked = { ...archive, promptSrc: L.archiveSrc(L.DEFAULT_PROMPTS.rules), rules: L.ARCHIVE_RULES, src: L.archiveSrc(base.transcript) };
const patches = (calls: Call[]) => calls.filter((c) => c.method === "PATCH" && c.url.includes("classroom_lessons") && !c.url.includes("lockedUntil=lt.")).map((c) => JSON.parse(c.body!));
const messages = (calls: Call[]) => calls.filter((c) => c.url.includes("/open-apis/im/v1/messages")).map((c) => ({ to: c.url, ...JSON.parse(c.body!) }));

test("正式流水线：总结和报告草稿先写库、发一条私信（带固定 uuid 和报告链接），再归章节出完整报告", async () => {
  const calls = fakeCloud(base);
  await main({ action: "tick", lessonId: "recA" });
  const p = patches(calls);
  const early = p.find((x) => x.summary)!;
  assert.equal(early.summary, "小宇爸爸妈妈好\n\n今天练了复述。");
  assert.equal(early.report.draft, true);
  assert.ok(early.archive && early.reportToken);
  assert.equal(early.stage, undefined, "总结先出时 stage 仍是 summarizing");
  const firstChapterCall = calls.findIndex((c) => c.url.startsWith("https://ai/") && c.body!.includes("归成"));
  assert.ok(calls.indexOf(calls.find((c) => c.method === "PATCH" && c.body?.includes('"draft":true'))!) < firstChapterCall, "总结写库在归章节之前");
  const notify = p.find((x) => x.notify)!.notify;
  assert.match(notify.uuid, /^cls-recA-[0-9a-f]{8}$/);
  const [msg] = messages(calls);
  assert.equal(messages(calls).length, 1, "每节只发一条");
  assert.equal(msg.uuid, notify.uuid);
  assert.equal(JSON.parse(msg.content).text, notify.text);
  assert.match(notify.text, new RegExp(`小宇今天的课堂总结好了\\n\\n小宇爸爸妈妈好[\\s\\S]*完整报告：https://x/report.html\\?t=${early.reportToken}`));
  assert.ok(p.some((x) => x.notifiedAt > 0));
  const done = p.find((x) => x.stage === "done")!;
  assert.equal(done.report.draft, undefined);
  assert.ok(done.report.chapters.length > 0);
  assert.equal(done.summary, undefined, "完成时不再改总结");
  assert.equal(done.reportToken, undefined, "报告链接不换");
});

test("重试：已有草稿和档案就只归章节，不重写总结、不换链接、已送达的私信不再发", async () => {
  const lesson = { ...base, summaryChecked: true, summary: "老师已经复制的总结", editedSummary: "老师改过", archive: { ...archive, rules: 2 }, report: { ...JSON.parse(summary).report, draft: true }, reportToken: "T".repeat(32), notify: { uuid: "cls-recA-aaaaaaaa", text: "x", firstAt: Date.now() - 60_000 }, notifiedAt: Date.now() - 50_000 };
  const calls = fakeCloud(lesson);
  await main({ action: "tick", lessonId: "recA" });
  const ai = calls.filter((c) => c.url.startsWith("https://ai/"));
  assert.ok(ai.length >= 1 && ai.every((c) => c.body!.includes("归成")), "只调归章节");
  assert.equal(messages(calls).length, 0);
  const p = patches(calls);
  assert.ok(!p.some((x) => "summary" in x || "reportToken" in x || "notify" in x));
  assert.equal(p.find((x) => x.stage === "done")!.report.draft, undefined);
});

test("私信没确认送达：50 分钟内同 uuid、同正文重发；超过 50 分钟（比如发送后被杀、两小时后才恢复）不再发，转管理员核对", async () => {
  const draft = { ...base, summaryChecked: true, summary: "s", archive: checked, report: { ...JSON.parse(summary).report, draft: true }, reportToken: "T".repeat(32) };
  let calls = fakeCloud({ ...draft, notify: { uuid: "cls-recA-bbbbbbbb", text: "固定的正文", firstAt: Date.now() - 10 * 60_000 } });
  await main({ action: "tick", lessonId: "recA" });
  let m = messages(calls);
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].uuid, JSON.parse(m[0].content).text], ["cls-recA-bbbbbbbb", "固定的正文"], "老师之后改了总结也不变");

  calls = fakeCloud({ ...draft, notify: { uuid: "cls-recA-bbbbbbbb", text: "固定的正文", firstAt: Date.now() - 2 * 3_600_000 } });
  await main({ action: "tick", lessonId: "recA" });
  m = messages(calls);
  assert.equal(m.length, 1, "只发给管理员");
  assert.match(m[0].to, /receive_id_type=open_id/);
  assert.equal(m[0].receive_id, "ou_boss0000001");
  assert.ok(patches(calls).some((x) => x.notifiedAt > 0));
});

test("两个兜底同时首发：只有一份 uuid 和正文落库，后到的用已落库的那份", async () => {
  const raced = { uuid: "cls-recA-cccccccc", text: "先写成的正文", firstAt: Date.now() - 5_000 };
  const calls = fakeCloud(base, { raceNotify: raced });
  await main({ action: "tick", lessonId: "recA" });
  const m = messages(calls);
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].uuid, JSON.parse(m[0].content).text], [raced.uuid, raced.text]);
});

test("转人工时管理员消息没发出去：不记送达，下一次兜底接着发", async () => {
  const draft = { ...base, summaryChecked: true, summary: "s", archive: checked, report: { ...JSON.parse(summary).report, draft: true }, reportToken: "T".repeat(32), notify: { uuid: "u", text: "t", firstAt: Date.now() - 2 * 3_600_000 } };
  const calls = fakeCloud(draft, { feishuFails: true });
  await main({ action: "tick", lessonId: "recA" });
  assert.ok(messages(calls).length >= 1, "试过发给管理员");
  assert.ok(!patches(calls).some((x) => x.notifiedAt), "没发出去就不算结束");
});

test("私信发不出去不挡出报告：报告照常 done，notifiedAt 留空等兜底补发", async () => {
  const calls = fakeCloud(base, { feishuFails: true });
  await main({ action: "tick", lessonId: "recA" });
  const p = patches(calls);
  assert.ok(p.some((x) => x.stage === "done"));
  assert.ok(p.some((x) => x.notify), "正文和 uuid 已固定");
  assert.ok(!p.some((x) => x.notifiedAt));
});

test("公开报告：只有草稿时不给内容（生成中 / 没能生成），未知链接 404", async () => {
  const get = async (lesson: Record<string, unknown> | null) => {
    fakeCloud(lesson ?? {});
    if (!lesson) handler = (url) => (url.includes("classroom_lessons") ? new Response("[]") : new Response("{}", { status: 500 }));
    const res = await main({ httpMethod: "GET", path: "/classroom-api/report", queryStringParameters: { t: "T".repeat(32) }, headers: {} }) as any;
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  const draft = { ...base, archive: checked, report: { ...JSON.parse(summary).report, draft: true }, reportToken: "T".repeat(32) };
  assert.deepEqual((await get(draft)).body, { pending: true });
  assert.deepEqual((await get({ ...draft, stage: "failed", attempts: L.MAX_ATTEMPTS })).body, { failed: true });
  assert.equal((await get(null)).status, 404);
});

test("登录态给 App 稳定账号标识：同名的两位老师分得开", async () => {
  const me = async (openId: string) => {
    fakeCloud(base, { sessionOpenId: openId });
    const res = await main({ httpMethod: "GET", path: "/classroom-api/me", queryStringParameters: {}, headers: { authorization: "Bearer tok" } }) as any;
    return JSON.parse(res.body).teacher;
  };
  const a = await me("ou_a"), b = await me("ou_b");
  assert.equal(a.name, b.name);
  assert.match(a.id, /^[0-9a-f]{16}$/);
  assert.notEqual(a.id, b.id);
});

const ai = (calls: Call[]) => calls.filter((c) => c.url.startsWith("https://ai/") || c.url.includes("step_plan/v1/chat"));
const isStep = (c: Call) => c.url.includes("step_plan/v1/chat");

test("总结模型：SUMMARY_MODEL 没设只用 DeepSeek；设成 step-5 全程走订阅（low、32000），课上记 step-5", async () => {
  delete process.env.SUMMARY_MODEL;
  let calls = fakeCloud(base);
  await main({ action: "tick", lessonId: "recA" });
  assert.ok(ai(calls).length > 0 && !ai(calls).some(isStep));
  assert.ok(!patches(calls).some((x) => "summaryModel" in x), "开关关着不写新列（迁移前部署也不出错）");

  process.env.SUMMARY_MODEL = "step-5"; process.env.STEPFUN_API_KEY = "sk";
  calls = fakeCloud(base);
  await main({ action: "tick", lessonId: "recA" });
  assert.ok(ai(calls).every(isStep), "抽档案、写总结、归章节都走 step-5");
  const req = JSON.parse(ai(calls)[0].body!);
  assert.deepEqual([req.model, req.reasoning_effort, req.max_tokens], ["step-5", "low", 32000]);
  assert.ok(patches(calls).some((x) => x.summaryModel === "step-5"));
  assert.ok(patches(calls).some((x) => x.stage === "done"));
  delete process.env.SUMMARY_MODEL;
});

test("总结模型回退闸：step-5 写总结失败 → 当次改 DeepSeek 重写，后面归章节也直接用 DeepSeek；档案先单独写库", async () => {
  process.env.SUMMARY_MODEL = "step-5"; process.env.STEPFUN_API_KEY = "sk";
  const calls = fakeCloud(base, { stepFails: (text) => !text.includes("切成环节") });
  await main({ action: "tick", lessonId: "recA" });
  const seq = ai(calls).map((c) => (isStep(c) ? "step" : "ds") + ":" + (c.body!.includes("切成环节") ? "档案" : c.body!.includes("归成") ? "章节" : "总结"));
  assert.equal(seq[0], "step:档案");
  assert.ok(seq.includes("step:总结") && seq.includes("ds:总结"));
  assert.ok(!seq.some((x) => x === "step:章节"), "闸关了以后不再试 step-5");
  const p = patches(calls);
  const archiveAt = p.findIndex((x) => x.archive && !x.summary), summaryAt = p.findIndex((x) => x.summary);
  assert.ok(archiveAt >= 0 && archiveAt < summaryAt, "档案先单独写库");
  assert.deepEqual(p.filter((x) => x.summaryModel).map((x) => x.summaryModel), ["step-5", "mixed"]);
  assert.ok(p.some((x) => x.stage === "done"));
  delete process.env.SUMMARY_MODEL;
});

test("总结模型：这节课已回退过就不再试 step-5；有档案没总结（上次写总结失败）就从写总结续跑，不重抽档案", async () => {
  process.env.SUMMARY_MODEL = "step-5"; process.env.STEPFUN_API_KEY = "sk";
  const calls = fakeCloud({ ...base, archive: checked, summaryModel: "deepseek" });
  await main({ action: "tick", lessonId: "recA" });
  assert.ok(!ai(calls).some(isStep));
  assert.ok(!ai(calls).some((c) => c.body!.includes("切成环节")), "不重抽档案");
  assert.ok(patches(calls).some((x) => x.stage === "done"));
  delete process.env.SUMMARY_MODEL;
});

test("总结模型：剩余时间不够（< 40 s）不发请求、不算失败，档案已写库，放锁后投 tick 续跑", async (t) => {
  process.env.SUMMARY_MODEL = "step-5"; process.env.STEPFUN_API_KEY = "sk";
  Object.assign(process.env, { TENCENTCLOUD_SECRETID: "id", TENCENTCLOUD_SECRETKEY: "k", TENCENTCLOUD_SESSIONTOKEN: "tok" });
  const events: any[] = [];
  t.mock.method(CommonClient.prototype, "request", async (_a: string, params: any) => { events.push(JSON.parse(params.ClientContext)); return {}; });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const calls = fakeCloud(base);
  const inner = handler;
  // 抽档案这一步用掉 250 秒：写总结前只剩 30 秒
  handler = (url, method, body) => { const r = inner(url, method, body); if (url.includes("step_plan/v1/chat") && body!.includes("切成环节")) t.mock.timers.tick(250_000); return r; };
  try {
    await main({ action: "tick", lessonId: "recA" });
  } finally {
    t.mock.timers.reset();
    for (const k of ["SUMMARY_MODEL", "TENCENTCLOUD_SECRETID", "TENCENTCLOUD_SECRETKEY", "TENCENTCLOUD_SESSIONTOKEN"]) delete process.env[k];
  }
  const p = patches(calls);
  assert.ok(p.some((x) => x.archive && !x.summary), "档案已写库");
  assert.ok(!p.some((x) => x.summary || x.stage === "failed" || "attempts" in x), "没写总结、不算失败");
  assert.ok(!ai(calls).some((c) => !c.body!.includes("切成环节")), "时间不够不再发请求");
  assert.deepEqual(events.filter((e) => e.action === "tick").map((e) => e.lessonId), ["recA"]);
});

test("抽档案时请求出错（不是输出不合格）：不再用 step-5 重发，直接交回退闸改 DeepSeek", async () => {
  process.env.SUMMARY_MODEL = "step-5"; process.env.STEPFUN_API_KEY = "sk";
  const calls = fakeCloud(base, { stepFails: (text) => text.includes("切成环节") });
  await main({ action: "tick", lessonId: "recA" });
  delete process.env.SUMMARY_MODEL;
  const archiveCalls = ai(calls).filter((c) => c.body!.includes("切成环节"));
  assert.deepEqual(archiveCalls.map((c) => (isStep(c) ? "step" : "ds")), ["step", "ds"]);
  assert.ok(patches(calls).some((x) => x.stage === "done"));
});

test("合并反馈：旧规则抽的档案（没有 rules）重抽一次、只在本次合并用（不改已发出的那节课）；没档案的抽完写回；新规则的不动", async () => {
  const src = (id: string, extra: Record<string, unknown>) => ({ _id: id, student: "小宇", course: "初中英语", teacherName: "唐老师", startAt: id === "recX" ? 0 : 7_200_000, endAt: (id === "recX" ? 0 : 7_200_000) + 3_600_000, stage: "done", transcript: base.transcript, gapMinutes: 0, audioSec: 1200, ...extra });
  const merged = { ...base, _id: "merged-0123456789abcdef", kind: "merged", sources: ["recX", "recY"] };
  const usable = { ...checked };
  let calls = fakeCloud({ ...merged, copied: true, summary: "旧稿" }, { sources: [src("recX", { archive }), src("recY", { archive: usable })] });
  await main({ action: "tick", lessonId: merged._id });
  assert.equal(ai(calls).filter((c) => c.body!.includes("切成环节")).length, 1, "只重抽旧档案那节");
  assert.ok(!calls.some((c) => c.method === "PATCH" && c.url.includes("_id=eq.recX")), "已发出的那节课档案不动");
  const done = patches(calls).find(x => x.stage === "done");
  assert.equal(done.copied, false);
  for (const prior of [{ editedSummary: "老师修改", summary: "旧稿" }, { summary: done.summary }]) {
    const repeat = fakeCloud({ ...merged, ...prior, copied: true }, { sources: [src("recX", {archive: usable}),src("recY", {archive: usable})] });
    await main({ action: "tick", lessonId: merged._id });
    const published = patches(repeat).find(x => x.stage === "done");
    assert.ok(published && !("copied" in published) && !("editedSummary" in published));
  }
  // 没档案的那节：抽完写回源课
  calls = fakeCloud(merged, { sources: [src("recX", {}), src("recY", { archive: usable })] });
  await main({ action: "tick", lessonId: merged._id });
  const re = calls.find((c) => c.method === "PATCH" && c.url.includes("_id=eq.recX"));
  assert.equal(JSON.parse(re!.body!).archive.rules, L.ARCHIVE_RULES);
  assert.equal(JSON.parse(re!.body!).archive.src, L.archiveSrc(base.transcript));
  // 出总结后老师改过转写（档案指纹对不上）：按现在的转写重抽、只本次用，不写回
  calls = fakeCloud(merged, { sources: [src("recX", { archive: usable, transcript: "[老师 00:00-00:05] 删掉误识别的作业之后的转写。" }), src("recY", { archive: usable })] });
  await main({ action: "tick", lessonId: merged._id });
  const extracts = ai(calls).filter((c) => c.body!.includes("切成环节"));
  assert.equal(extracts.length, 1);
  assert.ok(extracts[0].body!.includes("删掉误识别的作业"));
  assert.ok(!calls.some((c) => c.method === "PATCH" && c.url.includes("_id=eq.recX")));
});

for (const how of ["连接超时", "读正文超时", "读正文中止"]) test(`总结模型：step-5 因本次剩余时间被截短而超时（${how}）→ 不关闸（不记 deepseek / mixed），交 tick 续跑`, async (t) => {
  process.env.SUMMARY_MODEL = "step-5"; process.env.STEPFUN_API_KEY = "sk";
  Object.assign(process.env, { TENCENTCLOUD_SECRETID: "id", TENCENTCLOUD_SECRETKEY: "k", TENCENTCLOUD_SESSIONTOKEN: "tok" });
  const events: any[] = [];
  t.mock.method(CommonClient.prototype, "request", async (_a: string, params: any) => { events.push(JSON.parse(params.ClientContext)); return {}; });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const calls = fakeCloud(base);
  const inner = handler;
  let timedOut = how === "连接超时" ? 0 : 1;
  // 抽档案用掉 140 秒（还剩约 140 秒，写总结仍用 step-5）；写总结那次被截到 hardStop − 20 s 超时
  handler = (url, method, body) => {
    if (url.includes("step_plan/v1/chat") && !body!.includes("切成环节")) {
      timedOut++; t.mock.timers.tick(120_000);
      // 一半情况连接就超时，一半是 200 已到、读正文时超时（不能被当成空正文关闸）
      if (timedOut % 2) throw new DOMException("超时", "TimeoutError");
      return new Response(new ReadableStream({ start(c) { c.error(new DOMException("超时", how === "读正文中止" ? "AbortError" : "TimeoutError")); } }), { status: 200 });
    }
    const r = inner(url, method, body);
    if (url.includes("step_plan/v1/chat")) t.mock.timers.tick(140_000);
    return r;
  };
  try {
    await main({ action: "tick", lessonId: "recA" });
  } finally {
    t.mock.timers.reset();
    for (const k of ["SUMMARY_MODEL", "TENCENTCLOUD_SECRETID", "TENCENTCLOUD_SECRETKEY", "TENCENTCLOUD_SESSIONTOKEN"]) delete process.env[k];
  }
  const p = patches(calls);
  assert.equal(timedOut, how === "连接超时" ? 1 : 2, "写总结试了一次 step-5");
  assert.ok(!p.some((x) => x.summaryModel === "deepseek" || x.summaryModel === "mixed"), "不关闸");
  assert.ok(!p.some((x) => x.stage === "failed" || "attempts" in x));
  assert.deepEqual(events.filter((e) => e.action === "tick").map((e) => e.lessonId), ["recA"]);
});

test("没开 step-5（线上现状）：DeepSeek 抽档案请求出错当场重发一次，照常出总结、不记失败", async () => {
  const calls = fakeCloud(base);
  const inner = handler;
  let failed = 0;
  handler = (url, method, body) => {
    if (!url.includes("step_plan") && body?.includes("切成环节") && !failed++) return new Response("{}", { status: 502 });
    return inner(url, method, body);
  };
  await main({ action: "tick", lessonId: "recA" });
  assert.equal(failed, 2, "抽档案请求两次：第 1 次 502，重发成功");
  const p = patches(calls);
  assert.ok(p.some((x) => x.stage === "done"));
  assert.ok(!p.some((x) => x.stage === "failed" || "attempts" in x));
});

test("合并反馈补档期间改了转写，停止生成并等待重选，不反复跑模型", async () => {
  const src = (id: string, extra: Record<string, unknown>) => ({ _id: id, student: "小宇", course: "初中英语", teacherName: "唐老师", startAt: id === "recX" ? 0 : 7_200_000, endAt: (id === "recX" ? 0 : 7_200_000) + 3_600_000, stage: "done", transcript: base.transcript, gapMinutes: 0, audioSec: 1200, updatedAt: 5, ...extra });
  const merged = { ...base, _id: "merged-0123456789abcdef", kind: "merged", sources: ["recX", "recY"] };
  const fixed = "[老师 00:00-00:05] 改过的转写，按新的来。";
  const calls = fakeCloud(merged, { sources: [src("recX", {}), src("recY", { archive: { ...checked } })], backfillConflict: { transcript: fixed, archive: null } });
  await main({ action: "tick", lessonId: merged._id });
  const extracts = ai(calls).filter((c) => c.body!.includes("切成环节"));
  assert.equal(extracts.length, 1);
  assert.equal(ai(calls).length, 1);
  assert.ok(patches(calls).some(x => x.stage === "failed" && x.error === "SOURCES_CHANGED" && x.attempts === L.MAX_ATTEMPTS));
  assert.ok(!patches(calls).some(x => x.stage === "done"));
});

test("总结模型：step-5 已成功、只是记模型名写库失败 → 不当成 step-5 失败，不再花一次 DeepSeek", async () => {
  process.env.SUMMARY_MODEL = "step-5"; process.env.STEPFUN_API_KEY = "sk";
  const calls = fakeCloud(base, { markFails: true });
  try {
    await main({ action: "tick", lessonId: "recA" });
  } finally {
    delete process.env.SUMMARY_MODEL;
  }
  assert.ok(!ai(calls).some((c) => !isStep(c)), "全程 step-5，没有 DeepSeek");
  assert.ok(patches(calls).some((x) => x.stage === "done"));
});

test("档案只有课堂交流，正式流水线和后台预览都不能凭课名生成反馈", async () => {
  const chatOnly: L.Archive = { ...checked, segments: [{ start: 0, end: 1200, kind: "课堂交流", title: "简短回应", detail: "不行" }] };
  const calls = fakeCloud({ ...base, archive: chatOnly });
  await main({ action: "tick", lessonId: "recA" });
  assert.ok(patches(calls).some(p => p.stage === "empty"));
  assert.ok(!patches(calls).some(p => p.summary || p.report));
  assert.ok(!calls.some(c => c.url.includes("chat/completions")));
  assert.equal(messages(calls).length, 0);
  assert.throws(() => L.reportMessages({ student: "小宇", course: "英语", teacher: "唐老师", monthDay: "12月1日" }, chatOnly), /学习环节/);
});

test("长课只重抽异常片段，保留原始时间，合并后再校验", async () => {
  const { extractArchive } = await import("../functions/classroom-api/index");
  const transcript = Array.from({ length: 35 }, (_, i) => `[学生 ${90+i}:00-${90+i}:20] 第${i}题`).join("\n");
  const calls: number[] = [];
  const a = await extractArchive(transcript, L.DEFAULT_PROMPTS, async messages => {
    const minutes = [...messages[0].content.matchAll(/^\[学生 (\d+):/gm)].map(m => Number(m[1]));
    calls.push(minutes[0]);
    const segments = [];
    const step = minutes.length > 15 && !messages[0].content.includes("注意：同一环节") ? 25 : 5;
    for (let i = 0; i < minutes.length; i += step) {
      segments.push({ kind: "讲题", title: "第"+(minutes[i]-90)+"题", start: minutes[i]+":00", end: minutes[Math.min(i+step, minutes.length)-1]+":20" });
    }
    return JSON.stringify({ segments });
  });
  assert.deepEqual(calls.sort((a,b) => a-b), [90, 90, 115]);
  assert.equal(a.stats.first, 5400);
  assert.equal(a.stats.last, 7460);
  assert.ok(L.archiveUsable(a, transcript));
});

test("验收失败或写入时人工版本变化，不能发布或通知", async () => {
  for (const conflict of [true,false]) {
    const calls = fakeCloud({...base, contentRevision: 7, audioVersion: 2});
    const inner = handler;
    handler = (url, method, body) => {
      if (conflict && method === "PATCH" && body?.includes('"summaryChecked":true')) {
        assert.match(url,/lockedUntil=eq\.\d+.*contentRevision=eq\.7.*rawReport=is.null/);
        return new Response("[]");
      }
      if (!conflict && url.startsWith("https://ai/") && !body?.includes("切成环节"))
        return Response.json({choices:[{message:{content:summary.replace("今天练了复述","今天只打印练习")}}]});
      return inner(url,method,body);
    };
    await main({action:"tick",lessonId:"recA"});
    assert.equal(messages(calls).length,0);
    assert.ok(!patches(calls).some(p=>p.summary || p.stage==="done" || p.notify));
    if (!conflict) assert.equal(patches(calls).find(p => p.stage === "failed")?.error, "正文缺少教学依据，请核对家长总结");
  }
});

test("非零版本按条件提交，草稿提交后用新版本归章", async () => {
  const calls = fakeCloud({...base, contentRevision:7});
  await main({ action:"tick",lessonId:"recA" });
  assert.ok(calls.some(c=>c.url.includes("contentRevision=eq.7") && c.body?.includes('"summaryChecked":true')));
  assert.ok(calls.some(c=>c.url.includes("contentRevision=eq.8") && c.body?.includes('"stage":"done"')));
});
test("提取后时间收紧切换供应商，混合用量可查", async t => {
  process.env.SUMMARY_MODEL = "step-5";
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const calls = fakeCloud(base);
  const inner = handler;
  handler = (url, method, body) => {
    const res = inner(url,method,body);
    if (url.includes("step_plan/v1/chat")) t.mock.timers.tick(155_000);
    return res;
  };
  try { await main({action:"tick",lessonId:"recA"}); }
  finally { delete process.env.SUMMARY_MODEL; t.mock.timers.reset(); }
  assert.deepEqual(ai(calls).map(isStep),[true,false,false]);
  assert.ok(patches(calls).some(p=>p.summaryModel==="mixed"));
});

test("旧版已开放草稿保留补发，未验的失败草稿不通知", async () => {
  const { sendNotice } = await import("../functions/classroom-api/index");
  for (const summaryChecked of [false,true]) {
    const doc = {...base,stage:"failed",attempts:L.MAX_ATTEMPTS,summary:"旧总结",summaryChecked,archive,
      notify:{ uuid:"cls-recA-aaaaaaaa",text:"固定的正文",firstAt:Date.now()-1000 }} as unknown as L.LessonDoc;
    const calls=fakeCloud({...doc});
    await sendNotice(doc);
    assert.equal(messages(calls).length,Number(summaryChecked));
  }
});

test("并行请求无论哪块先返回，回退后都应记混合模型", async () => {
  const {reportModel}=await import("../functions/classroom-api/index");
  process.env.SUMMARY_MODEL="step-5";
  process.env.STEPFUN_API_KEY="sk";
  try {
    for(const first of ["failed","success"]){
      const calls=fakeCloud(base,{stepFails:text=>text.includes("failed")});
      const inner=handler;
      let release!:()=>void;
      const gate=new Promise<void>(resolve=>{release=resolve;});
      handler=async(url,method,body)=>{
        const response=inner(url,method,body);
        if(url.includes("step_plan")&&!body!.includes(first)) await gate;
        return response;
      };
      const model=reportModel({_id:"recA"});
      const ask=(content:string)=>model([{role:"user",content}]);
      const failed=assert.rejects(ask("failed"),/busy|503/);
      const success=ask("success");
      await (first==="failed"?failed:success);
      release();
      await Promise.all([failed,success]);
      await ask("retry");
      assert.deepEqual(ai(calls).map(isStep),[true,true,false]);
      assert.equal(patches(calls).at(-1).summaryModel,"mixed");
    }
  } finally { delete process.env.SUMMARY_MODEL; }
});

test("会议生成后在本轮用递增后的版本首发通知", async()=>{
  const calls=fakeCloud({...base,kind:"meeting",contentRevision:7,audioVersion:0});
  const inner=handler;
  const content=JSON.stringify({title:"周会",lead:"试讲",sections:[{title:"安排",items:[{title:"试讲",start:"00:00",end:"01:00"}]}]});
  handler=(url,method,body)=>url.startsWith("https://ai/") ? Response.json({choices:[{message:{content}}]}) : inner(url,method,body);
  await main({action:"tick",lessonId:"recA"});
  assert.ok(calls.some(c=>c.url.includes("notify=is.null")&&c.url.includes("contentRevision=eq.8")));
  assert.equal(messages(calls).length,1);
});
test("管理员重试只补四块中失败的一块，合并归章失败也不重写草稿", async t => {
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  const retry = async (id: string) => {
    const response = await main({httpMethod:"POST",path:"/classroom-api/admin/lessons/"+id+"/retry",headers:{authorization:"Bearer tok"},body:"{}"});
    assert.ok("statusCode" in response && response.statusCode === 200);
    await main({action:"tick",lessonId:id});
  };
  const transcript=Array.from({length:40},(_,i)=>{
    const minute=Math.floor(i/10)*25 + i%10*2;
    return "[老师 "+minute+":00-"+(minute+1)+":00] 复述";
  }).join("\n");
  const calls=fakeCloud({...base,transcript});
  const inner=handler;
  const starts:number[]=[];
  handler=(url,method,body)=>{
    if (url.startsWith("https://ai/") && body!.includes("切成环节")) {
      const start=Number(JSON.parse(body!).messages[0].content.match(/^\[老师 (\d+):/m)[1]);
      starts.push(start);
      const segments=start===25 && starts.length<=5?[]:[{kind:"讲题",title:"复述",start:start+":00",end:(start+25)+":00"}];
      return Response.json({choices:[{message:{content:JSON.stringify({segments})}}]});
    }
    return inner(url,method,body);
  };
  await main({action:"tick",lessonId:"recA"});
  assert.deepEqual(starts,[0,25,50,75,25]);
  assert.ok(patches(calls).some(p=>p.stage==="failed" && p.attempts===L.MAX_ATTEMPTS));
  await retry("recA");
  assert.deepEqual(starts.slice(5),[25]);
  assert.ok(patches(calls).some(p=>p.stage==="done"));

  const merged={...base,_id:"merged-0123456789abcdef",kind:"merged",sources:["recX","recY"]};
  const sources=merged.sources.map((_id,i)=>({...base,_id,stage:"done",archive:checked,startAt:i*7200000,endAt:i*7200000+3600000}));
  const mergeCalls=fakeCloud(merged,{sources});
  const normal=handler;
  let failures=0;
  handler=(url,method,body)=>url.startsWith("https://ai/") && body!.includes("归成") && failures++<2
    ? Response.json({}, {status:503}) : normal(url,method,body);
  await main({action:"tick",lessonId:merged._id});
  // 归章连续两次 503 后确定性由程序生成章节，直接完成且不重写草稿
  assert.equal(failures, 2);
  assert.ok(!patches(mergeCalls).some(p=>p.stage==="failed"));
  assert.ok(patches(mergeCalls).some(p=>p.stage==="done"));
});

test("Step 四块内容均不合格，续跑仅用 DeepSeek 纠错并完成报告", async t => {
  process.env.SUMMARY_MODEL = "step-5";
  process.env.STEPFUN_API_KEY = "offline";
  t.after(()=>{ delete process.env.SUMMARY_MODEL; delete process.env.STEPFUN_API_KEY; });
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const transcript = Array.from({length:40},(_,i)=>{
    const minute = Math.floor(i/10)*25 + i%10*2;
    return `[老师 ${minute}:00-${minute+1}:00] 复述`;
  }).join("\n");
  const calls = fakeCloud({...base,transcript});
  const inner = handler;
  let steps = 0, repairs = 0;
  handler = (url,method,body)=>{
    if (url.includes("step_plan")) {
      if (++steps===4) t.mock.timers.tick(250_000);
      return Response.json({choices:[{message:{content:"{}"}}]});
    }
    if (url.startsWith("https://ai/") && body!.includes("切成环节")) {
      repairs++;
      const prompt = JSON.parse(body!).messages[0].content;
      assert.match(prompt,/注意：segments/);
      const start = Number(prompt.match(/^\[老师 (\d+):/m)[1]);
      const segments = [{kind:"讲解",title:"复述",start:start+":00",end:(start+25)+":00"}];
      return Response.json({choices:[{message:{content:JSON.stringify({segments})}}]});
    }
    return inner(url,method,body);
  };
  await main({action:"tick",lessonId:"recA"});
  assert.deepEqual([steps,repairs],[4,0]);
  assert.ok(patches(calls).some(p=>p.reportRun?.fallback));
  assert.ok(!patches(calls).some(p=>p.stage==="failed"));
  await main({action:"tick",lessonId:"recA"});
  assert.deepEqual([steps,repairs],[4,4]);
  assert.ok(patches(calls).some(p=>p.summaryModel==="mixed"));
  assert.ok(patches(calls).some(p=>p.stage==="done"));
});

test("正式课写作纠错跨 tick 时不丢提示，第二次仍能清理 A7 并发布",async t=>{
  t.mock.method(CommonClient.prototype, "request", async () => ({}));
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const calls = fakeCloud(base);
  const inner = handler;
  const requests: string[] = [];
  handler=(url,method,body)=>{
    if (url.startsWith("https://ai/") && !/切成环节|归成/.test(body!)) {
      requests.push(body!);
      if (requests.length===1) t.mock.timers.tick(250_000);
      const data=JSON.parse(summary);
      data.parentSummary+=requests.length===1?" 联系 teacher@example.com":"今天专注度很高。";
      return Response.json({choices:[{message:{content:JSON.stringify(data)}}]});
    }
    return inner(url,method,body);
  };
  await main({action:"tick",lessonId:"recA"});
  assert.equal(requests.length,1);
  const saved=patches(calls).find(p=>p.reportRun?.writingRetry)?.reportRun;
  assert.equal(saved.tries.writing,1);
  assert.doesNotMatch(JSON.stringify(saved),/teacher@example/);
  await main({action:"tick",lessonId:"recA"});
  assert.equal(requests.length,2);
  assert.match(JSON.parse(requests[1]).messages.at(-1).content,/上次.*联系方式/);
  assert.doesNotMatch(requests[1],/teacher@example/);
  assert.equal(patches(calls).find(p=>p.summary)?.summary,JSON.parse(summary).parentSummary);
  assert.ok(patches(calls).some(p=>p.stage==="done"));
});

test("归章预留时课程版本冲突直接停下，不降级发布",async()=>{
  const calls=fakeCloud(base);
  const inner=handler;
  let conflicts=0;
  handler=(url,method,body)=>{
    if(method==="PATCH" && url.includes("select=contentRevision") && JSON.parse(body!).reportRun?.tries.chapters){
      conflicts++;
      return Response.json([]);
    }
    return inner(url,method,body);
  };
  await main({action:"tick",lessonId:"recA"});
  assert.equal(conflicts,1);
  assert.ok(!patches(calls).some(p=>p.stage==="done" || p.stage==="failed"));
  assert.ok(!ai(calls).some(c=>c.body!.includes("归成")));
});

test("正式课首稿含评分、二稿漏主题，续跑只通知最终原因且不再写作", async () => {
  const calls = fakeCloud({...base, archive:checked});
  const inner = handler;
  let writes = 0;
  handler = (url, method, body) => {
    if (url.startsWith("https://ai/") && !/切成环节|归成/.test(body!)) {
      const text = ++writes === 1 ? "复述正确率90%" : "只打印练习";
      return Response.json({choices:[{message:{content:summary.replace("今天练了复述",text)}}]});
    }
    return inner(url,method,body);
  };
  await main({action:"tick",lessonId:"recA"});
  await main({action:"tick",lessonId:"recA"});
  assert.equal(writes,2);
  assert.ok(!patches(calls).some(p=>p.summary || p.notify || p.stage==="done"));
  const admin = messages(calls).find(m=>m.receive_id==="ou_boss0000001");
  assert.match(admin.content,/写作.*家长总结缺少教学主题/);
  assert.doesNotMatch(admin.content,/首次输出|正确率|打印练习/);
});

test("补跑只收到部分二稿时不得拼接发布，重复推进不多发消息", async () => {
  const calls = fakeCloud({...base, stage:"failed", failedStage:"summarizing", attempts:0, archive:checked});
  const inner = handler;
  let writes = 0;
  handler = (url, method, body) => {
    if (url.startsWith("https://ai/") && !/切成环节|归成/.test(body!)) {
      const data = JSON.parse(summary);
      data.report.performance = "学生十道题全部答错。";
      const content = JSON.stringify(++writes === 1
        ? {...data, parentSummary:"本课打印资料。"}
        : {parentSummary:"今天练了复述。学生十道题全部答对。"});
      return Response.json({choices:[{message:{content}}]});
    }
    return inner(url,method,body);
  };
  for (let i = 0; i < 3; i++) await main({action:"tick",lessonId:"recA"});
  assert.equal(writes,2);
  assert.ok(!patches(calls).some(p=>p.summary || p.notify || p.reportToken || p.stage==="done"));
  const sent = messages(calls);
  assert.equal(sent.filter(m=>m.receive_id===TEACHER).length,1);
  assert.equal(sent.filter(m=>m.receive_id==="ou_boss0000001").length,1);
  assert.match(sent.find(m=>m.receive_id==="ou_boss0000001").content,/学情报告缺失或格式错误/);
  assert.doesNotMatch(JSON.stringify(sent),/答对|答错|完整报告/);
});

test("安全计数伴随空正文时保留诊断，不能误报网络故障或输出上游私有内容", async () => {
  const { chat } = await import("../functions/classroom-api/index");
  const { ReportRun } = await import("../functions/classroom-api/report-run");
  handler = () => Response.json({ choices: [{ message: { content: "" } }], usage: { completion_tokens_details: { safety_tokens: 1 } }, error: {message: "私有内容"} });
  const run = new ReportRun();
  await assert.rejects(run.model("writing", chat)([]), /模型未返回正文（含安全计数）/);
  assert.equal(run.state.issues?.writing?.code, "EMPTY_WITH_SAFETY");
});
