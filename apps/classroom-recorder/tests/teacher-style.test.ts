/**
 * 老师的总结风格接口：权限、带版本条件的写入、试写只用目标老师的课、重建叠风格。
 * 函数里的 fetch 全部换成假的（数据库、DeepSeek 都不碰真的），没认出来的请求直接报错。
 */
import assert from "node:assert/strict";
import test from "node:test";

import * as L from "../src/server/logic";

Object.assign(process.env, {
  CLOUDBASE_ENV_ID: "env", CLOUDBASE_API_KEY: "key", REPORT_BASE_URL: "https://x/report.html", API_BASE_URL: "https://x/api",
  ADMIN_OPEN_IDS: "ou_boss0000001", AI_BASE_URL: "https://ai", AI_API_KEY: "k", AI_MODEL: "m",
});
const { main, sha256 } = await import("../functions/classroom-api/index");

const TEACHER = "ou_tang0000001";
const OTHER = "ou_wang0000001";
type Call = { method: string; url: string; body?: string };
const archive = {
  segments: [{ start: 0, end: 600, kind: "讲解", title: "复述", detail: "练习复述" }, { start: 600, end: 1200, kind: "练习", title: "造句", detail: "用新词造句" }],
  moments: [], facts: [], stats: { first: 0, last: 1200, learn: 1200, brk: 0, chat: 0, share: 1 },
};
const summary = JSON.stringify({
  parentSummary: "小宇爸爸妈妈好\n\n今天练了复述。",
  report: { topic: "复述", lead: "能复述", content: ["复述"], mastery: [{ name: "复述", status: "本课已学习", evidence: "老师讲解复述" }], performance: "好", issue: { title: "filler", fix: "列提纲" }, review: "复习", questions: [] },
});

function fakeCloud(o: { me?: string; style?: Record<string, unknown> | null; patchRows?: number; deleteRows?: number; insertStatus?: number; insertCode?: string; lesson?: Record<string, unknown>; promptVersion?: number } = {}) {
  const calls: Call[] = [];
  const ai: string[] = [];
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = decodeURIComponent(String(input)), method = init.method ?? "GET";
    const body = typeof init.body === "string" ? init.body : undefined;
    calls.push({ method, url, body });
    const ok = (b: unknown, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status });
    if (url.startsWith("https://ai/")) {
      const text = JSON.parse(body!).messages.map((m: { content: string }) => m.content).join("\n");
      ai.push(text);
      if (text.includes("切成环节")) return ok({ choices: [{ message: { content: JSON.stringify({ segments: [{ start: "00:00", end: "10:00", kind: "讲解", title: "复述", detail: "练习复述" }, { start: "10:00", end: "20:00", kind: "练习", title: "造句", detail: "造句" }], moments: [], facts: [] }) } }] });
      if (text.includes("归成")) return ok({ choices: [{ message: { content: JSON.stringify({ chapters: [{ from: 0, to: 0, cat: "新知讲解", title: "复述", point: "复述" }, { from: 1, to: 1, cat: "当堂练习", title: "造句", point: "复述" }] }) } }] });
      return ok({ choices: [{ message: { content: summary } }] });
    }
    if (url.includes("/rdb/rest/classroom_admin_sessions")) return ok([{ _id: sha256("tok"), openId: o.me ?? TEACHER, name: "唐老师", expiresAt: Date.now() + 60_000 }]);
    if (url.includes("/rdb/rest/classroom_admins")) return ok([]);
    if (url.includes("/rdb/rest/classroom_prompts")) return ok(o.promptVersion ? [{ ...L.DEFAULT_PROMPTS, version: o.promptVersion, createdAt: 0, createdBy: "x" }] : []);
    if (url.includes("/rdb/rest/classroom_teacher_styles")) {
      if (method === "GET") return ok(o.style ? [o.style] : []);
      if (method === "PATCH") return ok(Array.from({ length: o.patchRows ?? 0 }, () => ({ ...o.style, ...JSON.parse(body!) })));
      if (method === "DELETE") return ok(Array.from({ length: o.deleteRows ?? 0 }, () => o.style));
      if (method === "POST") return ok(o.insertStatus ? { code: o.insertCode ?? (o.insertStatus === 409 ? "23505" : "XX000"), message: "x", details: "23505" } : null, o.insertStatus ?? 201);
    }
    if (url.includes("/rdb/rest/classroom_lessons") && method === "GET") return ok(o.lesson ? [o.lesson] : []);
    if (url.includes("/rdb/rest/classroom_lessons") && method === "PATCH") return url.includes("lockedUntil=lt.") ? ok(o.lesson && !(Number(o.lesson.lockedUntil) > Date.now()) ? [o.lesson] : []) : ok(null, 204);
    if (url.includes("/rdb/rest/classroom_segments")) return ok([]);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  }) as typeof fetch;
  return { calls, ai };
}
const call = (method: string, path: string, body?: unknown, query: Record<string, string> = {}) =>
  main({ httpMethod: method, path: `/classroom-api${path}`, queryStringParameters: query, headers: { authorization: "Bearer tok" }, body: body === undefined ? undefined : JSON.stringify(body) })
    .then((res: any) => ({ status: res.statusCode as number, body: JSON.parse(res.body) }));
const style = { teacherOpenId: TEACHER, teacherName: "唐老师", parent: "写成一封信", updatedAt: 100, updatedBy: "唐老师" };

test("总结风格接口：老师只能改自己的；保存、恢复都带版本条件，撞上返回 409", async () => {
  fakeCloud();
  assert.equal((await call("PUT", `/admin/styles/${OTHER}`, { parent: "x", base: 0, baseVersion: 0 })).status, 403);

  // 更新：PATCH 带 updatedAt=eq.base，没命中 = 别人刚改过
  let f = fakeCloud({ style, patchRows: 0 });
  let r = await call("PUT", `/admin/styles/${TEACHER}`, { parent: "新写法", base: 100 });
  assert.deepEqual([r.status, r.body.error], [409, "STALE"]);
  assert.ok(f.calls.some((c) => c.method === "PATCH" && c.url.includes(`teacherOpenId=eq.${TEACHER}&updatedAt=eq.100`)));
  fakeCloud({ style, patchRows: 1 });
  r = await call("PUT", `/admin/styles/${TEACHER}`, { parent: "  新写法\r\n第二行 ", base: 100 });
  assert.equal(r.status, 200);
  assert.equal(r.body.style.parent, "新写法\n第二行");

  // 新建：通用版换过版本先提醒；主键冲突 = 别人先建了；其它数据库错误照实报，不当成冲突
  fakeCloud({ promptVersion: 7 });
  r = await call("PUT", `/admin/styles/${TEACHER}`, { parent: "新写法", base: 0, baseVersion: 6 });
  assert.deepEqual([r.status, r.body.error], [409, "STALE_BASE"]);
  fakeCloud({ promptVersion: 7, insertStatus: 409 });
  assert.equal((await call("PUT", `/admin/styles/${TEACHER}`, { parent: "新写法", base: 0, baseVersion: 7 })).body.error, "STALE");
  fakeCloud({ promptVersion: 7, insertStatus: 409, insertCode: "23503" });
  assert.equal((await call("PUT", `/admin/styles/${TEACHER}`, { parent: "新写法", base: 0, baseVersion: 7 })).status, 500, "409 但不是唯一键冲突（details 里碰巧有 23505 也不算）");
  fakeCloud({ promptVersion: 7, insertStatus: 500 });
  assert.equal((await call("PUT", `/admin/styles/${TEACHER}`, { parent: "新写法", base: 0, baseVersion: 7 })).status, 500);
  fakeCloud({ promptVersion: 7 });
  assert.equal((await call("PUT", `/admin/styles/${TEACHER}`, { parent: "新写法", base: 0, baseVersion: 7 })).status, 200);

  // 只收字符串、不能空、不超长
  fakeCloud({ style, patchRows: 1 });
  for (const parent of [{ a: 1 }, "   ", "字".repeat(L.STYLE_MAX + 1)]) assert.equal((await call("PUT", `/admin/styles/${TEACHER}`, { parent, base: 100 })).status, 400);

  // 恢复通用版：DELETE 同样带 base
  f = fakeCloud({ style, deleteRows: 0 });
  assert.equal((await call("DELETE", `/admin/styles/${TEACHER}`, undefined, { base: "100" })).status, 409);
  assert.ok(f.calls.some((c) => c.method === "DELETE" && c.url.includes("updatedAt=eq.100")));
  fakeCloud({ style, deleteRows: 1 });
  assert.equal((await call("DELETE", `/admin/styles/${TEACHER}`, undefined, { base: "100" })).status, 200);
});

test("试写：只能用目标老师自己的、有档案的课；没有风格时和通用版一字不差就按通用版跑", async () => {
  const transcript = "[老师 00:00-00:05] 今天复述";
  const current = { ...archive, rules: L.ARCHIVE_RULES, src: L.archiveSrc(transcript), promptSrc: L.archiveSrc(L.DEFAULT_PROMPTS.rules),
    segments: [{...archive.segments[0], focus:"复述",line:1}] };
  const lesson = { _id: "recA", teacherOpenId: TEACHER, stage: "done", kind: "lesson", student: "小宇", course: "初中英语", teacherName: "唐老师", startAt: 0, endAt: 3_600_000, transcript, archive: current, summary: "当时的总结" };
  for (const stale of [{ ...current,rules:2 },{ ...current,src:"other" }]) {
    const mock = fakeCloud({ lesson: {...lesson,archive:stale} });
    assert.equal((await call("POST", "/admin/styles/preview", { parent: "写成一封信", lessonId: "recA", openId: TEACHER })).status,400);
    assert.equal(mock.ai.length,0);
  }
  fakeCloud({ lesson: { ...lesson, teacherOpenId: OTHER } });
  assert.equal((await call("POST", "/admin/styles/preview", { parent: "写成一封信", lessonId: "recA", openId: TEACHER })).status, 404);
  fakeCloud({ me: "ou_boss0000001", lesson });
  assert.equal((await call("POST", "/admin/styles/preview", { parent: "写成一封信", lessonId: "recA", openId: OTHER })).status, 404, "超级管理员也要对上目标老师");
  fakeCloud({ lesson: { ...lesson, kind: "meeting" } });
  assert.equal((await call("POST", "/admin/styles/preview", { parent: "写成一封信", lessonId: "recA", openId: TEACHER })).status, 400);

  let f = fakeCloud({ lesson });
  let r = await call("POST", "/admin/styles/preview", { parent: "写成一封信", lessonId: "recA", openId: TEACHER });
  assert.deepEqual([r.status, r.body.sent], [200, "当时的总结"]);
  assert.match(f.ai[0], /写成一封信\n\n共同要求：/);
  f = fakeCloud({ lesson });
  await call("POST", "/admin/styles/preview", { parent: L.DEFAULT_PROMPTS.parent, lessonId: "recA", openId: TEACHER });
  assert.doesNotMatch(f.ai[0], /共同要求：/, "没有风格、又和通用版一样 = 通用版");
  f = fakeCloud({ lesson, style });
  await call("POST", "/admin/styles/preview", { parent: L.DEFAULT_PROMPTS.parent, lessonId: "recA", openId: TEACHER });
  assert.match(f.ai[0], /共同要求：/, "已经有风格时存下去仍是个人风格，试写也按个人风格");
});

test("重建：试跑的新提示词（override）也叠上这位老师的风格", async () => {
  const lesson = { _id: "recA", teacherOpenId: TEACHER, stage: "done", kind: "lesson", student: "小宇", course: "初中英语", teacherName: "唐老师", startAt: 0, endAt: 3_600_000, transcript: "[老师 00:00-00:05] 今天复述\n[学生 19:00-19:59] 好的", finalUploadAt: 1 };
  const f = fakeCloud({ lesson, style });
  const out = await main({ action: "rebuild", lessonId: "recA", prompts: { ...L.DEFAULT_PROMPTS, rules: "新的通用规则XYZ" } }) as any;
  assert.equal(out.ok, true);
  const write = f.ai.find((t) => t.includes("给家长的课堂总结"))!;
  assert.match(write, /新的通用规则XYZ/);
  assert.match(write, /写成一封信\n\n共同要求：/);
});

test("改转写：写总结前失败的课（有档案没总结）清掉档案，重试按新转写重抽；已有总结的不动档案", async () => {
  const base = { _id: "merged-0123456789abcdef", kind: "merged", teacherOpenId: TEACHER, teacherName: "唐老师", stage: "failed", transcript: "旧", archive };
  const lessonPatch = (calls: Call[]) => JSON.parse(calls.find((c) => c.method === "PATCH" && c.url.includes("classroom_lessons") && !c.body!.includes("lockedUntil"))!.body!);
  let { calls } = fakeCloud({ lesson: base });
  assert.equal((await call("PUT", `/admin/lessons/${base._id}/transcript`, { transcript: "新", base: sha256("旧") })).status, 200);
  assert.equal(lessonPatch(calls).archive, null);
  ({ calls } = fakeCloud({ lesson: { ...base, summary: "已发的总结" } }));
  assert.equal((await call("PUT", `/admin/lessons/${base._id}/transcript`, { transcript: "新", base: sha256("旧") })).status, 200);
  assert.ok(!("archive" in lessonPatch(calls)));
  // 正在出总结（租约被占）：不改，返回 BUSY，库里一个字段都不写
  ({ calls } = fakeCloud({ lesson: { ...base, lockedUntil: Date.now() + 60_000 } }));
  const busy = await call("PUT", `/admin/lessons/${base._id}/transcript`, { transcript: "新", base: sha256("旧") });
  assert.deepEqual([busy.status, busy.body.error], [409, "BUSY"]);
  assert.ok(!calls.some((c) => c.method === "PATCH" && !c.body!.includes("lockedUntil")));
});

test("试跑提示词非法时不退回线上版本", async () => {
  const out = await main({ action:"rebuild", lessonId:"recA", prompts:{ ...L.DEFAULT_PROMPTS, report:"" } });
  assert.deepEqual(out, {ok:false,error:"重建提示词无效，请检查试跑版本"});
});
