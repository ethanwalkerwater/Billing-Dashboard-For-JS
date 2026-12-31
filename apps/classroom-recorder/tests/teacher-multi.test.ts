/**
 * 课表「老师」改多选后的合上的课：谁先开始谁录、一节课一份录音和报告；课上列出的老师都能看、都收到私信。
 * 函数里的 fetch 全部换成假的（数据库、飞书都不碰真的），没认出来的请求直接报错。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { feishuGetStudent, feishuSearchStudent } from "./feishu-contract";

Object.assign(process.env, {
  CLOUDBASE_ENV_ID: "env", CLOUDBASE_API_KEY: "key", REPORT_BASE_URL: "https://x/report.html", API_BASE_URL: "https://x/api",
  FEISHU_APP_ID: "a", FEISHU_APP_SECRET: "s", SCHEDULE_APP_TOKEN: "schedule", SCHEDULE_TABLE_ID: "table",
  TEACHER_APP_TOKEN: "teacher", TEACHER_TABLE_ID: "tt", ADMIN_OPEN_IDS: "ou_boss0000001",
});
const { main, sha256 } = await import("../functions/classroom-api/index");

type Call = { method: string; url: string; body?: string };
// 飞书客户端在第一次用时记下 fetch，所以 globalThis.fetch 只换一次，每个用例换的是 handler
let handler: (url: string, method: string, body?: string) => Response | Promise<Response> = () => { throw new Error("没装假云"); };
const calls: Call[] = [];
globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
  const url = decodeURIComponent(String(input)), method = init.method ?? "GET", body = typeof init.body === "string" ? init.body : undefined;
  calls.push({ method, url, body });
  return handler(url, method, body);
}) as typeof fetch;
const ok = (b: unknown, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status });
const feishu = (data: unknown) => ok({ code: 0, data });
const session = { _id: sha256("tok"), openId: "ou_niu", name: "牛老师", scheduleName: "牛" };
const req = async (method: string, path: string, body?: unknown): Promise<any> =>
  main({ httpMethod: method, path: `/classroom-api${path}`, headers: { authorization: "Bearer tok" }, body: body === undefined ? undefined : JSON.stringify(body) });

test("App 课表：contains 查回来本地再确认；合上的课另一位老师在录，给同一份、报整理中", async () => {
  calls.length = 0;
  const at = Date.now() + 3_600_000;
  const rec = (record_id: string, 老师: unknown) => ({ record_id, fields: { 老师, 上课时间: at, 下课时间: at + 3_600_000, 课程类型: "IG数学", 学生: feishuSearchStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小雨｜IG数学｜1v1" } });
  handler = (url, method) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/records/search")) return feishu({ items: [rec("recA", ["王", "牛"]), rec("recB", ["牛二"]), rec("recC", "牛"), rec("recD", null)], has_more: false });
    if (url.includes("classroom_sessions")) return ok([session]);
    if (url.includes("classroom_lessons") && method === "GET") {
      return ok(url.includes("_id=in.") ? [{ _id: "recA", teacherOpenId: "ou_wang", teacherName: "王芳", student: "小雨", studentIds: ["recStudent"], stage: "recording", attempts: 0 }] : []);
    }
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const res = await req("GET", "/lessons");
  assert.equal(res.statusCode, 200);
  const lessons = JSON.parse(res.body).lessons as Array<Record<string, unknown>>;
  assert.deepEqual(lessons.map((l) => l.id), ["recA", "recC"], "牛二不是牛；空老师不算");
  assert.deepEqual([lessons[0].status, lessons[0].topic, lessons[0].recorded], ["processing", "王芳老师正在录", undefined]);
  assert.equal(lessons[1].status, "upcoming");
  const search = JSON.parse(calls.find((c) => c.url.includes("/records/search"))!.body!);
  assert.deepEqual(search.filter.conditions[0], { field_name: "老师", operator: "contains", value: ["牛"] });
  assert.equal(calls.filter((c) => c.url.includes("/records/search")).length, 1, "查课表次数不变");
  const lessonQueries = calls.filter((c) => c.url.includes("classroom_lessons")).map((c) => c.url);
  assert.ok(!lessonQueries.find((u) => u.includes("_id=in."))!.includes("teacherOpenId="), "课表课按编号查，不按录课老师");
  assert.ok(lessonQueries.filter((u) => !u.includes("_id=in.")).every((u) => u.includes("teacherOpenId=eq.ou_niu")), "随时录制、合并反馈只看自己的");
});

test("合并反馈：合上的课另一位老师录的也能合，课表上没有我的不行", async () => {
  const sources = [
    { _id: "recA", teacherOpenId: "ou_wang", student: "小雨", studentIds: ["recStudent"], course: "IG数学", kind: "lesson", stage: "done", startAt: Date.now() - 3_600_000, endAt: Date.now() },
    { _id: "recB", teacherOpenId: "ou_niu", student: "小雨", studentIds: ["recStudent"], course: "IG数学", kind: "lesson", stage: "done", startAt: Date.now() - 7_200_000, endAt: Date.now() - 3_600_000 },
  ];
  let teachers: unknown = ["王", "牛"];
  handler = (url, method) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: teachers, 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小雨｜英语" } } });
    if (url.includes("classroom_sessions")) return ok([session]);
    if (url.includes("classroom_lessons") && method === "GET") return ok(url.includes("_id=in.") ? sources : url.includes("select=stage") ? [{ stage: "summarizing" }] : []);
    if (url.includes("classroom_lessons") && method === "POST") return ok(null, 201);
    if (url.includes("classroom_lessons") && method === "PATCH") return ok([]); // 租约拿不到：测试里不真的去生成
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  for (const t of [["王"], null, "王"]) {
    teachers = t;
    const res = await req("POST", "/merges/merged-0123456789abcdef", { lessonIds: ["recA", "recB"] });
    assert.equal(res.statusCode, 400, JSON.stringify(t));
  }
  teachers = ["王", "牛"];
  calls.length = 0;
  const res = await req("POST", "/merges/merged-0123456789abcdef", { lessonIds: ["recA", "recB"] });
  assert.equal(res.statusCode, 200, res.body);
  const row = JSON.parse(calls.find((c) => c.method === "POST" && c.url.includes("classroom_lessons"))!.body!)[0];
  assert.deepEqual([row.teacherOpenId, row.sources], ["ou_niu", ["recB", "recA"]]);
  assert.equal(calls.filter((c) => c.url.includes("/records/recA")).length, 1, "只回查不是自己录的那节");
});

test("总结私信：合上的课课上列出的老师都收到（每人一个 uuid）；没账号的告诉管理员；没全部送达不记送达", async () => {
  const doc = { _id: "recA", teacherOpenId: "ou_tang", teacherName: "唐老师", student: "小宇", studentIds: ["recStudent"], course: "英语", kind: "lesson", startAt: 0, stage: "done", attempts: 0, summary: "总结", reportToken: "T".repeat(32), notify: null, notifiedAt: null };
  let failLi = false;
  const fake = (row: Record<string, unknown>) => (url: string, method: string, body?: string) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: ["唐", "李", "赵"], 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小宇｜英语" } } });
    if (url.includes("/tables/tt/records")) return feishu({ has_more: false, items: [
      { record_id: "t1", fields: { 姓名: "唐老师", 课表名: "唐", 飞书账号: [{ id: "ou_tang" }] } },
      { record_id: "t2", fields: { 姓名: "李老师", 课表名: "李", 飞书账号: [{ id: "ou_li" }] } },
      { record_id: "t3", fields: { 姓名: "赵老师", 课表名: "赵" } },
    ] });
    if (url.includes("/im/v1/messages")) return failLi && JSON.parse(body!).receive_id === "ou_li" ? ok({ code: 230013, msg: "no permission" }) : feishu({});
    if (url.includes("classroom_lessons") && method === "GET") return ok(url.includes("notifiedAt=is.null") ? [row] : []);
    if (url.includes("classroom_lessons") && method === "PATCH") return ok(url.includes("notify=is.null") ? [{ _id: "recA" }] : null, url.includes("notify=is.null") ? 200 : 204);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const sent = () => calls.filter((c) => c.url.includes("/im/v1/messages")).map((c) => JSON.parse(c.body!));
  const patched = () => calls.filter((c) => c.method === "PATCH" && c.url.includes("classroom_lessons")).map((c) => JSON.parse(c.body!));

  calls.length = 0;
  handler = fake(doc);
  await main({ action: "ride", lessonIds: [], notices: true });
  const notify = patched().find((p) => p.notify)!.notify;
  assert.deepEqual(notify.to, ["ou_li"]);
  const m = sent();
  const to = (id: string) => m.find((x) => x.receive_id === id);
  assert.equal(to("ou_tang").uuid, notify.uuid);
  assert.equal(to("ou_li").uuid, `${notify.uuid}-1`);
  assert.equal(JSON.parse(to("ou_li").content).text, notify.text, "同一份正文");
  assert.match(JSON.parse(to("ou_boss0000001").content).text, /赵 在「老师信息」里没有飞书账号/);
  assert.equal(m.length, 3);
  assert.ok(patched().some((p) => p.notifiedAt > 0));

  // 重发：收件人已经定下，不再回查课表；有一位没送达就不记送达，下一次同 uuid 再发
  calls.length = 0;
  failLi = true;
  handler = fake({ ...doc, notify: { uuid: "cls-recA-aaaaaaaa", text: "固定的正文", firstAt: Date.now() - 60_000, to: ["ou_li"] } });
  await main({ action: "ride", lessonIds: [], notices: true });
  assert.deepEqual(sent().map((x) => [x.receive_id, x.uuid]), [["ou_tang", "cls-recA-aaaaaaaa"], ["ou_li", "cls-recA-aaaaaaaa-1"]]);
  assert.ok(!patched().some((p) => p.notifiedAt));
  assert.ok(!calls.some((c) => c.url.includes("/records")));

  // 只有一位老师 / 会议：不读老师表，只发录课老师
  calls.length = 0;
  handler = fake({ ...doc, kind: "meeting" });
  await main({ action: "ride", lessonIds: [], notices: true });
  assert.deepEqual(sent().map((x) => x.receive_id), ["ou_tang"]);
  assert.ok(!calls.some((c) => c.url.includes("/records")));
});

test("后台单节：合上的课课表上有这位老师也能看；管理员切到别人视角时不带自己的课表名", async () => {
  const doc = { _id: "recA", teacherOpenId: "ou_wang", teacherName: "王芳", kind: "lesson", student: "小雨", studentIds: ["recStudent"], course: "IG数学", startAt: 0, endAt: 3_600_000, stage: "done", attempts: 0, mergedFileId: null, reportToken: null };
  let teachers: unknown = ["王", "牛"], who = { openId: "ou_niu", scheduleName: "牛" };
  handler = (url, method) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: teachers, 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小雨｜英语" } } });
    if (url.includes("classroom_admin_sessions")) return ok([{ _id: sha256("tok"), name: "牛老师", expiresAt: Date.now() + 60_000, ...who }]);
    if (url.includes("classroom_admins")) return ok([]);
    if (url.includes("classroom_lessons") && method === "GET") return ok([doc]);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const get = async (headers: Record<string, string> = {}): Promise<any> => main({ httpMethod: "GET", path: "/classroom-api/admin/lessons/recA", headers: { authorization: "Bearer tok", ...headers } });
  assert.equal((await get()).statusCode, 200);
  for (const t of [["王"], null, "王"]) { teachers = t; assert.equal((await get()).statusCode, 404, JSON.stringify(t)); }
  teachers = ["王", "牛"];
  who = { openId: "ou_boss0000001", scheduleName: "牛" };
  calls.length = 0;
  assert.equal((await get({ "x-view-as": "ou_someone0001" })).statusCode, 404);
  assert.ok(!calls.some((c) => c.url.includes("/records/")), "切视角后没有课表名，不回查");
  assert.equal((await get()).statusCode, 200, "超级管理员本人照常看全部");
});

test("后台打开一次拿齐：老师只拿到自己的名单和课；管理员切视角时本人和名单是自己的、课是那位老师的；登录过期不往下查", async () => {
  let openId = "ou_niu", expiresAt = Date.now() + 60_000;
  handler = (url, method) => {
    if (url.includes("classroom_admin_sessions")) return ok([{ _id: sha256("tok"), name: "本人", scheduleName: "牛", openId, expiresAt }]);
    if (url.includes("classroom_admins")) return ok([]);
    if (url.endsWith("/rpc/admin_lessons_page")) return Response.json({ code: "PGRST202" }, { status: 404 });
    if (method === "GET" && /classroom_lesson_people|classroom_lessons/.test(url)) return ok([]);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const boot = async (query = {}, headers: Record<string, string> = {}) => {
    calls.length = 0;
    const res: any = await main({ httpMethod: "GET", path: "/classroom-api/admin/boot", queryStringParameters: query, headers: { authorization: "Bearer tok", ...headers } });
    const of = (table: string) => calls.map((c) => c.url).filter((u) => u.includes(`/${table}?`));
    return { status: res.statusCode, body: JSON.parse(res.body), people: of("classroom_lesson_people"), lessons: of("classroom_lessons"), total: calls.length };
  };
  let r = await boot({ lessons: "1" }, { "x-view-as": "ou_someone0001" }); // 老师带这个头也没用
  assert.deepEqual(r.body.me, { name: "本人", role: "teacher", openId: "ou_niu", expiresAt });
  assert.ok(r.people.length === 1 && r.people[0].includes("teacherOpenId=eq.ou_niu"));
  assert.ok(r.lessons.length === 1 && r.lessons[0].includes("teacherOpenId=eq.ou_niu"));
  r = await boot(); // 直接打开某节课：不带列表和名单
  assert.deepEqual([r.body.people, r.body.lessons, r.people.length, r.lessons.length], [null, null, 0, 0]);
  openId = "ou_boss0000001";
  r = await boot({ lessons: "1" }, { "x-view-as": "ou_someone0001" });
  assert.deepEqual([r.body.me.role, r.body.me.openId], ["admin", "ou_boss0000001"]);
  assert.ok(!r.people[0].includes("teacherOpenId=eq") && r.lessons[0].includes("teacherOpenId=eq.ou_someone0001"));
  expiresAt = Date.now() - 1;
  r = await boot({ lessons: "1" });
  assert.deepEqual([r.status, r.total], [401, 1]);
});

test("内容摘要校验（x-etag）与学生档案单次状态查询：未变化只回几十字节；工作台学生档案不再全表扫 lessonStates", async () => {
  const expiresAt = Date.now() + 60_000, now = Date.now();
  const month = new Date(now + 8 * 3_600_000).toISOString().slice(0, 7);
  const stuRow = ["recL1001", now - 3_600_000, now, ["recStu01"], "小雨", "数学", "牛", "A1", "面授课", "", 0];
  let summary = "第一版总结";
  handler = (url, method) => {
    if (url.includes("classroom_admin_sessions")) return ok([{ _id: sha256("tok"), name: "本人", scheduleName: "牛", openId: "ou_boss0000001", expiresAt }]);
    if (url.includes("classroom_admins") || url.includes("wb_roles")) return ok([]);
    if (url.includes("wb_cache")) return ok([
      { key: `m:${month}`, data: { h: "h1", rows: [stuRow] }, syncedAt: now },
      { key: "roster", data: { h: "h2", rows: [{ id: "recStu01", name: "小雨", school: "", system: "", grade: "", birth: "", contact: "", channel: "", owner: "", ownerTeacher: "", serviceTeacher: "", remind: "", status: "在读", note: "", created: 0 }] }, syncedAt: now },
    ]);
    if (url.includes("wb_students") || url.includes("wb_config") || url.includes("wb_marks") || url.includes("wb_todos") || url.includes("wb_grades") || url.includes("wb_monthly") || url.includes("wb_milestones") || url.includes("classroom_lesson_people")) return ok([]);
    if (url.includes("/object/sign/classroom/")) return ok({ fullSignedURL: `https://storage/audio?sign=${calls.length}` });
    if (method === "GET" && url.includes("classroom_lessons")) {
      if (url.includes("_id=eq.recA")) return ok([{ _id: "recA", teacherOpenId: "ou_niu", teacherName: "牛", student: "小雨", studentIds: ["recStudent"], course: "数学", kind: "lesson", startAt: now, endAt: now + 3_600_000, stage: "done", attempts: 0, mergedFileId: "recA/merged.mp3", transcript: "老师：好", summary, reportToken: null }]);
      if (url.includes("_id=in.")) return ok([{ _id: "recL1001", student: "小雨", studentIds: ["recStu01"], kind: "lesson", stage: "done", attempts: 0, report: { topic: "函数", mastery: [{ name: "一次函数", status: "基本掌握", evidence: "ok" }] }, summary: "好", reportToken: null }]);
      return ok([]);
    }
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const call = (path: string, headers: Record<string, string> = {}) =>
    main({ httpMethod: "GET", path: `/classroom-api${path}`, queryStringParameters: {}, headers: { authorization: "Bearer tok", ...headers } }) as Promise<any>;

  // /admin/lessons/:id 未变化只回新的 audioUrl，不重传转写
  const d1 = await call("/admin/lessons/recA");
  assert.ok(d1.headers.etag && JSON.parse(d1.body).transcript === "老师：好");
  const d2 = await call("/admin/lessons/recA", { "x-etag": d1.headers.etag });
  assert.equal(d2.headers["x-unchanged"], "1");
  assert.equal(JSON.parse(d2.body).unchanged, true);
  assert.ok(JSON.parse(d2.body).audioUrl.includes("sign=") && !("transcript" in JSON.parse(d2.body)));
  summary = "改过的总结";
  const d3 = await call("/admin/lessons/recA", { "x-etag": d1.headers.etag });
  assert.notEqual(d3.headers["x-unchanged"], "1");
  assert.equal(JSON.parse(d3.body).summary, "改过的总结");

  // /wb/boot 未变化忽略 now 差异，直接回 unchanged + 新 now
  const b1 = await call("/wb/boot");
  assert.ok(b1.headers.etag);
  assert.ok(calls.some(c => c.url.includes("limit=20000") && c.url.includes("stage=not.in.(empty,removed)")));
  const b2 = await call("/wb/boot", { "x-etag": b1.headers.etag });
  assert.equal(b2.headers["x-unchanged"], "1");
  assert.equal(JSON.parse(b2.body).unchanged, true);
  assert.equal(typeof JSON.parse(b2.body).now, "number");

  // /wb/students/:id 不再多查一次全校 classroom_lessons（lessonStates）
  calls.length = 0;
  const p1 = await call("/wb/students/recStu01");
  const lessonQueries = calls.map((c) => c.url).filter((u) => u.includes("/classroom_lessons?"));
  assert.equal(lessonQueries.length, 2, "只查本学生的 own + merged，不再全表扫 lessonStates");
  assert.ok(lessonQueries.every((u) => !u.includes("limit=20000") && u.includes("stage=not.in.(empty,removed)")));
  assert.equal(JSON.parse(p1.body).lessons.rows[0][10], "g");
  const p2 = await call("/wb/students/recStu01", { "x-etag": p1.headers.etag });
  assert.equal(p2.headers["x-unchanged"], "1");
  assert.equal(JSON.parse(p2.body).unchanged, true);
});

test("第一次碰到课表课：课表上有我才建档（两位 / 一位 / 空 / 旧字符串）；同时建档输给另一位老师 = 不收这份录音", async () => {
  let row: Record<string, unknown> | undefined, teachers: unknown, lost = false;
  handler = (url, method, body) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: teachers, 上课时间: Date.now(), 课程类型: "IG数学", 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小雨｜IG数学｜1v1" } } });
    if (url.includes("classroom_sessions")) return ok([session]);
    if (url.includes("classroom_lessons") && method === "GET") return ok(url.includes("attempts=lt.") || !row ? [] : [row]);
    if (url.includes("classroom_lessons") && method === "POST") { row = { ...JSON.parse(body!)[0], ...(lost ? { teacherOpenId: "ou_wang" } : {}) }; return ok(null, 201); }
    if (url.includes("classroom_lessons") && method === "PATCH") { Object.assign(row!, JSON.parse(body!)); return ok([row]); }
    if (url.includes("/object/upload/sign/classroom/")) return ok({ fullUrl: "https://storage/x?token=t" });
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const part = async (): Promise<any> => main({ httpMethod: "POST", path: "/classroom-api/lessons/recA/part-url", queryStringParameters: { n: "0", first: "1" }, headers: { authorization: "Bearer tok", "x-device": "dev1" } });
  for (const [t, status] of [[["王", "牛"], 200], [["牛"], 200], ["牛", 200], [null, 403], [[], 403], [["王"], 403], ["王", 403]] as const) {
    row = undefined; teachers = t;
    const res = await part();
    assert.equal(res.statusCode, status, JSON.stringify(t));
    assert.equal(Boolean(row), status === 200, "课表上没有我就不建档");
    const made = row as Record<string, unknown> | undefined; // handler 里建的档，TS 看不出来
    if (made) assert.deepEqual([made.teacherOpenId, made.device, JSON.parse(res.body).url], ["ou_niu", "dev1", "https://storage/x?token=t"]);
  }
  row = undefined; teachers = ["王", "牛"]; lost = true;
  const res = await part();
  assert.deepEqual(JSON.parse(res.body), { done: true, missing: [], ok: true });
  assert.equal(row!.device, undefined, "不占另一位老师那节课的电脑");
});

test("App 里改总结、标已复制：合上的课课表上的老师都能改同一份", async () => {
  const row = { _id: "recA", teacherOpenId: "ou_wang", student: "小雨", studentIds: ["recStudent"], kind: "lesson", stage: "done" };
  let teachers: unknown = ["王", "牛"];
  const patches: string[] = [];
  handler = (url, method, body) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: teachers, 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小雨｜英语" } } });
    if (url.includes("save_lesson_summary_guarded")) { patches.push(body!); return ok(true); }
    if (url.includes("classroom_sessions")) return ok([session]);
    if (url.includes("classroom_lessons") && method === "GET") return ok([row]);
    if (url.includes("classroom_lessons") && method === "PATCH") { patches.push(body!); return ok([row]); } // 和线上 PostgREST 一样回写入的行
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  assert.equal((await req("PUT", "/lessons/recA/summary", { text: "改过的总结" })).statusCode, 200);
  assert.equal((await req("POST", "/lessons/recA/copied")).statusCode, 200);
  assert.equal(patches.length, 2);
  teachers = ["王"];
  assert.equal((await req("POST", "/lessons/recA/copied")).statusCode, 404);
  assert.equal(patches.length, 2);
});

test("工作台：合上的课第二位老师也看得到课和学生；教务的老师筛选按人列；上线前「张+李」的快照照样认", async () => {
  const { workbenchRoute } = await import("../functions/classroom-api/workbench");
  const { monthOf } = await import("../src/server/workbench");
  const now = Date.now();
  const at = now + 3_600_000;
  let role = "teacher", rows: unknown[] = [];
  handler = (url, method) => {
    if (url.includes("classroom_admin_sessions")) return ok([{ openId: "ou_niu", name: "牛老师", scheduleName: "牛", expiresAt: now + 60_000 }]);
    if (url.includes("wb_roles")) return ok(role === "staff" && url.includes("openId=") ? [{ openId: "ou_niu" }] : []);
    if (url.includes("wb_cache")) return ok([{ key: `m:${monthOf(at)}`, data: { rows }, syncedAt: now }]);
    if (url.includes("/rdb/rest/")) return ok([]);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const boot = async () => JSON.parse((await workbenchRoute("GET", "/wb/boot", { headers: { authorization: "Bearer tok" } }, {})).body);
  for (const row of [
    ["recA", at, at + 3_600_000, ["stu1"], "小雨", "晚托班", "王", "", "班课", "", 0, ["王", "牛"]],
    ["recA", at, at + 3_600_000, ["stu1"], "小雨", "晚托班", "王+牛", "", "班课", "", 0],
  ]) {
    rows = [row, ["recB", at, at + 3_600_000, ["stu2"], "小明", "IG数学", "王", "", "1v1", "", 0]];
    role = "teacher";
    const b = await boot();
    assert.deepEqual(b.lessons.rows.map((r: unknown[]) => r[0]), ["recA"], "只有自己参与的课");
    assert.equal(b.lessons.dict[b.lessons.rows[0][5]], "王、牛");
    assert.deepEqual(b.list, ["stu1"], "合上的课的学生算「我的学员」");
    role = "staff";
    assert.deepEqual((await boot()).teachers, ["牛", "王"]);
  }
});

test("总结私信：读课表失败时先发录课老师、名单记待定，下一轮补上；按姓名也认人；没账号的提醒只在定名单那次发", async () => {
  const base = { _id: "recA", teacherOpenId: "ou_tang", teacherName: "唐老师", student: "小宇", studentIds: ["recStudent"], course: "英语", kind: "lesson", startAt: 0, stage: "done", attempts: 0, summary: "总结", reportToken: "T".repeat(32), notifiedAt: null };
  let scheduleDown = false, row: Record<string, unknown> = {}, winFill = true;
  handler = (url, method) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return scheduleDown ? ok({ code: 1254290, msg: "限流" }) : feishu({ record: { record_id: "recA", fields: { 老师: ["唐", "李", "赵"], 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小宇｜英语" } } });
    if (url.includes("/tables/tt/records")) return feishu({ has_more: false, items: [
      { record_id: "t1", fields: { 姓名: "唐老师", 课表名: "唐", 飞书账号: [{ id: "ou_tang" }] } },
      { record_id: "t2", fields: { 姓名: "李", 课表名: "小李", 飞书账号: [{ id: "ou_li" }] } }, // 课表上写的是姓名
      { record_id: "t3", fields: { 姓名: "赵老师", 课表名: "赵" } },
    ] });
    if (url.includes("/im/v1/messages")) return feishu({});
    if (url.includes("classroom_lessons") && method === "GET") return ok(url.includes("notifiedAt=is.null") ? [row] : [{ notify: { ...(row.notify as object), to: ["ou_li"] }, notifiedAt: null }]);
    if (url.includes("classroom_lessons") && method === "PATCH") {
      if (url.includes("notify=is.null")) return ok([{ _id: "recA" }]);
      if (url.includes("notify->>to=is.null")) return ok(winFill ? [{ _id: "recA" }] : []);
      return ok(null, 204);
    }
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const sent = () => calls.filter((c) => c.url.includes("/im/v1/messages")).map((c) => JSON.parse(c.body!));
  const patched = () => calls.filter((c) => c.method === "PATCH" && c.url.includes("classroom_lessons")).map((c) => ({ url: c.url, body: JSON.parse(c.body!) }));

  // 第一次：读课表失败。录课老师照常发（uuid 固定下来），名单记成待定，不算送达，不提醒管理员
  calls.length = 0; scheduleDown = true; row = { ...base, notify: null };
  await main({ action: "ride", lessonIds: [], notices: true });
  const notify = patched().find((p) => p.body.notify)!.body.notify;
  assert.equal(notify.to, null, "读失败 ≠ 只有一位老师");
  assert.deepEqual(sent().map((x) => [x.receive_id, x.uuid]), [["ou_tang", notify.uuid]]);
  assert.ok(!patched().some((p) => p.body.notifiedAt));

  // 下一轮：补上名单（条件写入），录课老师同 uuid（飞书不出第二条），李老师按姓名认上，赵老师没账号提醒一次
  calls.length = 0; scheduleDown = false; row = { ...base, notify };
  await main({ action: "ride", lessonIds: [], notices: true });
  const fill = patched().find((p) => p.url.includes("notify->>to=is.null"))!;
  assert.ok(fill.url.includes(`notify->>uuid=eq.${notify.uuid}`));
  assert.deepEqual(fill.body.notify, { ...notify, to: ["ou_li"] });
  assert.deepEqual(sent().filter((x) => x.receive_id !== "ou_boss0000001").map((x) => [x.receive_id, x.uuid]), [["ou_tang", notify.uuid], ["ou_li", `${notify.uuid}-1`]]);
  assert.equal(sent().filter((x) => x.receive_id === "ou_boss0000001").length, 1);
  assert.ok(patched().some((p) => p.body.notifiedAt > 0));

  // 两个兜底同时补名单：输的那个读已落库的名单照发，不再提醒管理员
  calls.length = 0; winFill = false;
  await main({ action: "ride", lessonIds: [], notices: true });
  assert.deepEqual(sent().map((x) => x.receive_id), ["ou_tang", "ou_li"]);
});

test("总结私信：两个兜底同时首发，输的那个不再提醒管理员「没有飞书账号」", async () => {
  const doc = { _id: "recA", teacherOpenId: "ou_tang", teacherName: "唐老师", student: "小宇", studentIds: ["recStudent"], course: "英语", kind: "lesson", startAt: 0, stage: "done", attempts: 0, summary: "总结", reportToken: "T".repeat(32), notify: null, notifiedAt: null };
  handler = (url, method) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: ["唐", "赵"], 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小宇｜英语" } } });
    if (url.includes("/tables/tt/records")) return feishu({ has_more: false, items: [{ record_id: "t3", fields: { 姓名: "赵老师", 课表名: "赵" } }] });
    if (url.includes("/im/v1/messages")) return feishu({});
    if (url.includes("classroom_lessons") && method === "GET") return ok(url.includes("notifiedAt=is.null") ? [doc] : [{ notify: { uuid: "cls-recA-bbbbbbbb", text: "正文", firstAt: Date.now() }, notifiedAt: null }]);
    if (url.includes("classroom_lessons") && method === "PATCH") return ok(url.includes("notify=is.null") ? [] : null, url.includes("notify=is.null") ? 200 : 204);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  calls.length = 0;
  await main({ action: "ride", lessonIds: [], notices: true });
  const sent = calls.filter((c) => c.url.includes("/im/v1/messages")).map((c) => JSON.parse(c.body!));
  assert.deepEqual(sent.map((x) => [x.receive_id, x.uuid]), [["ou_tang", "cls-recA-bbbbbbbb"]]);
});

test("App 里改总结：带 base 时和后台一样对不上就 STALE；旧 App 不带 base 照旧覆盖", async () => {
  const row = { _id: "recA", teacherOpenId: "ou_niu", kind: "lesson", stage: "done", summary: "原总结", editedSummary: null as string | null };
  const patches: string[] = [];
  handler = (url, method, body) => {
    if (url.includes("classroom_sessions")) return ok([session]);
    if (url.includes("classroom_lessons") && method === "GET") return ok([row]);
    if (url.includes("save_lesson_summary_guarded")) {
      const rpc = JSON.parse(body!);
      if (rpc.p_require_base && rpc.p_expected_base !== sha256(row.editedSummary ?? row.summary)) return ok(false);
      patches.push(body!);
      return ok(true);
    }
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  assert.equal((await req("PUT", "/lessons/recA/summary", { text: "我改的", base: sha256("原总结") })).statusCode, 200);
  row.editedSummary = "王老师改的";
  const stale = await req("PUT", "/lessons/recA/summary", { text: "我又改的", base: sha256("原总结") });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.body, /STALE/);
  assert.equal(patches.length, 1);
  assert.equal((await req("PUT", "/lessons/recA/summary", { text: "旧 App" })).statusCode, 200);
  assert.equal(patches.length, 2);
});

test("合上的课对方那份一点录音都没收到、也没在传：第一块时接管给这位老师（条件写入只一人成功）；收到过录音或刚开始传的不抢", async () => {
  const now = Date.now();
  const other = { _id: "recA", teacherOpenId: "ou_wang", teacherName: "王芳", kind: "lesson", student: "小雨", studentIds: ["recStudent"], course: "IG数学", startAt: now - 3_600_000, endAt: now, device: "devW", attempts: 0, lockedUntil: 0, createdAt: now - 3_600_000, updatedAt: now - 60_000 };
  let row: Record<string, unknown> = {}, blocks: unknown[] = [], segments: unknown[] = [], win = true;
  handler = (url, method, body) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: ["王", "牛"], 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小雨｜英语" } } });
    if (url.includes("classroom_sessions")) return ok([session]);
    if (url.includes("classroom_segments")) return ok(segments);
    if (url.includes("/object/list/classroom")) return ok({ objects: blocks });
    if (url.includes("classroom_lessons") && method === "GET") return ok([row]);
    if (url.includes("classroom_lessons") && method === "PATCH") {
      if (url.includes("teacherOpenId=eq.ou_wang")) { if (!win) return ok([]); Object.assign(row, JSON.parse(body!)); return ok([row]); }
      Object.assign(row, JSON.parse(body!)); return ok([row]);
    }
    if (url.includes("/object/upload/sign/classroom/")) return ok({ fullUrl: "https://storage/x?token=t" });
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const part = async (): Promise<any> => main({ httpMethod: "POST", path: "/classroom-api/lessons/recA/part-url", queryStringParameters: { n: "0", first: "1" }, headers: { authorization: "Bearer tok", "x-device": "dev1" } });
  const takeovers = () => calls.filter((c) => c.method === "PATCH" && c.url.includes("teacherOpenId=eq.ou_wang"));

  // 云端已判没录到、一块都没有：接管，录课老师、电脑换成我，旧的收尾状态清掉
  calls.length = 0; blocks = []; segments = []; win = true;
  row = { ...other, stage: "empty", audioSec: 0, partsAt: now - 3_000_000, finish: { parts: [] } };
  let res = await part();
  assert.deepEqual(JSON.parse(res.body), { url: "https://storage/x?token=t" });
  const [take] = takeovers();
  assert.ok(take, "要用条件写入接管");
  assert.ok(take.url.includes(`partsAt=eq.${now - 3_000_000}`), "对方这期间开始传了就不接管");
  assert.deepEqual([row.teacherOpenId, row.teacherName, row.device, row.stage, row.finish, row.partsAt != null], ["ou_niu", "牛老师", "dev1", "recording", null, true]);

  // 签第一块已过 10 分钟仍一块没有（对方没在传了）：也接管
  calls.length = 0;
  row = { ...other, stage: "recording", partsAt: now - 11 * 60_000 };
  res = await part();
  assert.equal(takeovers().length, 1);
  assert.equal(row.teacherOpenId, "ou_niu");

  // 两位老师同时来接管：条件写入输了就当别人在录，不再重试
  calls.length = 0; win = false;
  row = { ...other, stage: "empty", audioSec: 0, partsAt: now - 3_000_000 };
  res = await part();
  assert.deepEqual(JSON.parse(res.body), { done: true, missing: [], ok: true });
  assert.equal(row.teacherOpenId, "ou_wang");
  win = true;

  // 收到过录音的一律不抢：有块 / 整段直传 / 旧版分段 / 有时长
  for (const [label, patch, b, s] of [
    ["有块", { stage: "empty", audioSec: 0, partsAt: now - 3_000_000 }, [{ name: `recA/p-${sha256("ou_wang|devW").slice(0, 16)}/000.mp3`, metadata: { size: 1000 } }], []],
    ["整段直传", { stage: "recording", finalUploadAt: now - 3_000_000, createdAt: now - 3_600_000 }, [], []],
    ["旧版分段", { stage: "recording" }, [], [{ seq: 1 }]],
    ["有时长", { stage: "empty", audioSec: 30 }, [], []],
  ] as const) {
    calls.length = 0; blocks = [...b]; segments = [...s];
    row = { ...other, ...patch };
    res = await part();
    assert.deepEqual(JSON.parse(res.body), { done: true, missing: [], ok: true }, label);
    assert.equal(takeovers().length, 0, label);
  }

  // 对方刚签第一块（块还在路上）、刚建档：算他在录，不抢，也不去列目录
  for (const patch of [{ stage: "recording", partsAt: now - 30_000 }, { stage: "recording", createdAt: now - 30_000 }]) {
    calls.length = 0; blocks = []; segments = [];
    row = { ...other, ...patch };
    res = await part();
    assert.deepEqual(JSON.parse(res.body), { done: true, missing: [], ok: true });
    assert.equal(takeovers().length, 0);
    assert.ok(!calls.some((c) => c.url.includes("/object/list/")));
  }

  // 本机分人时间线不带录音，不触发接管
  calls.length = 0;
  row = { ...other, stage: "empty", audioSec: 0, partsAt: now - 3_000_000 };
  res = await main({ httpMethod: "POST", path: "/classroom-api/lessons/recA/diar-url", queryStringParameters: { sha: "a".repeat(64) }, headers: { authorization: "Bearer tok", "x-device": "dev1" } });
  assert.deepEqual(JSON.parse(res.body), { done: true, missing: [], ok: true });
  assert.equal(takeovers().length, 0);
});

test("登录：老师信息「课表名」带首尾空格，App 和后台 / 工作台会话里存的课表名都去掉空格（本地确认合上的课靠它）", async () => {
  let kind: string | undefined, written: Record<string, unknown> | undefined;
  handler = (url, method, body) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/authen/v2/oauth/token")) return ok({ code: 0, access_token: "u" });
    if (url.includes("/authen/v1/user_info")) return ok({ code: 0, data: { open_id: "ou_niu", name: "牛老师" } });
    if (url.includes("/tables/tt/records")) return feishu({ has_more: false, items: [{ record_id: "t1", fields: { 姓名: "牛老师", 课表名: " 牛 ", 飞书账号: [{ id: "ou_niu" }] } }] });
    if (url.includes("classroom_auth") && method === "GET") return ok([{ _id: "S", status: "pending", expiresAt: Date.now() + 60_000, ...(kind ? { kind } : {}) }]);
    if (url.includes("classroom_auth") && method === "PATCH") { written = JSON.parse(body!); return ok(null, 204); }
    if (url.includes("classroom_auth") && method === "DELETE") return ok([{ _id: "S" }]);
    if (url.includes("classroom_admin_sessions") && method === "POST") { written = JSON.parse(body!)[0]; return ok(null, 201); }
    if (url.includes("classroom_admins") || url.includes("wb_roles")) return ok([]);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  const login = () => main({ httpMethod: "GET", path: "/classroom-api/auth/callback", queryStringParameters: { state: "S", code: "C" }, headers: {} });
  for (const k of [undefined, "workbench"]) {
    kind = k; written = undefined;
    await login();
    assert.equal((written as Record<string, unknown> | undefined)?.scheduleName, "牛", String(k)); // handler 里写的，TS 看不出来
  }
});

test("接管也适用于整段直传：对方那份判了没录到，这位老师的 upload-url 接管后照常签到地址", async () => {
  const now = Date.now();
  const row: Record<string, unknown> = { _id: "recA", teacherOpenId: "ou_wang", teacherName: "王芳", kind: "lesson", student: "小雨", studentIds: ["recStudent"], course: "IG数学", startAt: now - 3_600_000, endAt: now, device: "devW", attempts: 0, lockedUntil: 0, createdAt: now - 3_600_000, updatedAt: now - 60_000, stage: "empty", audioSec: 0, partsAt: null };
  handler = (url, method, body) => {
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/tables/table/records/recA")) return feishu({ record: { record_id: "recA", fields: { 老师: ["王", "牛"], 上课时间: Date.now(), 学生: feishuGetStudent(["recStudent"]), 老师课程ID: "10:00-11:00｜小雨｜英语" } } });
    if (url.includes("classroom_sessions")) return ok([session]);
    if (url.includes("classroom_segments")) return ok([]);
    if (url.includes("classroom_lessons") && method === "GET") return ok([row]);
    if (url.includes("classroom_lessons") && method === "PATCH") { Object.assign(row, JSON.parse(body!)); return ok([row]); }
    if (url.includes("/object/upload/sign/classroom/recA/merged.mp3")) return ok({ fullUrl: "https://storage/final?token=t" });
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  };
  calls.length = 0;
  const res: any = await main({ httpMethod: "POST", path: "/classroom-api/lessons/recA/upload-url", queryStringParameters: { kind: "final" }, headers: { authorization: "Bearer tok", "x-device": "dev1" } });
  assert.deepEqual(JSON.parse(res.body), { url: "https://storage/final?token=t" });
  assert.ok(calls.some((c) => c.method === "PATCH" && c.url.includes("teacherOpenId=eq.ou_wang") && c.url.includes("partsAt=is.null")));
  assert.deepEqual([row.teacherOpenId, row.device, row.finalUploadAt != null], ["ou_niu", "dev1", true]);
});
