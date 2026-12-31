/**
 * 合并反馈「重新选课程」：原编号上只能同一组课重出，换课 409 且不写库；首次新建并发撞号时先到的那组算数。
 * 数据库是内存里的假表，大模型不碰（processLesson 的租约拿不到，直接返回）。
 */
import assert from "node:assert/strict";
import test from "node:test";

Object.assign(process.env, { CLOUDBASE_ENV_ID: "env", CLOUDBASE_API_KEY: "key", REPORT_BASE_URL: "https://x/report.html", API_BASE_URL: "https://x/api" });
const { main, sha256 } = await import("../functions/classroom-api/index");

const ME = "ou_tang0000001";
const now = Date.now();
const lesson = (id: string, student: string, kind = "lesson") => ({ _id: id, teacherOpenId: ME, student, studentIds: kind === "lesson" ? ["recStudent"] : null, course: "雅思", kind, stage: "done", startAt: now - 3600_000 + id.length, endAt: now });
type Call = { method: string; url: string; body?: any };

function fakeDb(o: { lessons: Record<string, any>[]; merged?: Record<string, any>; insertWinner?: Record<string, any> }) {
  const calls: Call[] = [];
  let merged = o.merged;
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = decodeURIComponent(String(input)), method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.includes("/rdb/rest/classroom_sessions")) return ok([{ _id: sha256("tok"), openId: ME, name: "唐老师", expiresAt: now + 60_000 }]);
    if (!url.includes("/rdb/rest/classroom_lessons")) throw new Error(`没有预料到的请求 ${method} ${url}`);
    if (method === "GET" && url.includes("_id=in.")) return ok(o.lessons.filter((l) => url.includes(l._id)));
    if (method === "GET" && url.includes("select=stage")) return ok([{ stage: "summarizing" }]);
    if (method === "GET") return ok(merged ? [merged] : []);
    if (method === "POST") {
      if (o.insertWinner) { merged = o.insertWinner; return ok({ code: "23505", message: "duplicate key" }, 409); }
      merged = body[0]; return ok(null, 201);
    }
    if (method === "PATCH" && url.includes("lockedUntil=lt.") && body.lockedUntil) return ok([]); // processLesson 拿租约：假装别的实例在处理
    if (method === "PATCH") return ok([{ _id: body._id }]);
    throw new Error(`没有预料到的请求 ${method} ${url}`);
  }) as typeof fetch;
  return calls;
}
const post = (id: string, lessonIds: string[]) =>
  main({ httpMethod: "POST", path: `/classroom-api/merges/${id}`, queryStringParameters: {}, headers: { authorization: "Bearer tok" }, body: JSON.stringify({ lessonIds }) })
    .then((res: any) => ({ status: res.statusCode as number, body: JSON.parse(res.body) }));
const writes = (calls: Call[]) => calls.filter((c) => (c.method === "POST" || c.method === "PATCH") && c.url.includes("classroom_lessons") && !c.body?.lockedUntil);
const ID = "merged-0123456789abcdef";
const old = (sources: string[]) => ({ _id: ID, teacherOpenId: ME, kind: "merged", sources, lockedUntil: 0, reportToken: "t".repeat(32), report: { topic: "旧" } });

test("同名课缺历史学生 ID 或双方 ID 不同均不能合并", async () => {
  for (const studentIds of [null, [], ["recOther"]]) {
    const calls = fakeDb({ lessons: [lesson("recA", "示例学生"), { ...lesson("recB", "示例学生"), studentIds }] });
    assert.equal((await post(ID, ["recA", "recB"])).body.error, "NOT_MERGEABLE");
    assert.equal(writes(calls).length, 0);
  }
});

test("同一学生改名或多人组 ID 顺序不同，只要规范化 studentIds 一致即可合并（取较晚一节的显示名）", async () => {
  const renamed = [
    { ...lesson("recA", "示例学生甲"), studentIds: ["recStu01"], startAt: now - 7200_000 },
    { ...lesson("recB", "示例学生甲-新名"), studentIds: ["recStu01"], startAt: now - 3600_000 },
  ];
  let calls = fakeDb({ lessons: renamed });
  const r1 = await post(ID, ["recA", "recB"]);
  assert.equal(r1.status, 200);
  const w1 = writes(calls).find((c) => c.method === "POST")!.body[0];
  assert.equal(w1.student, "示例学生甲-新名");
  assert.deepEqual(w1.studentIds, ["recStu01"]);

  const reorderedGroup = [
    { ...lesson("recA", "甲、乙"), studentIds: ["recStu2", "recStu1"], startAt: now - 7200_000 },
    { ...lesson("recB", "乙、甲"), studentIds: ["recStu1", "recStu2"], startAt: now - 3600_000 },
  ];
  calls = fakeDb({ lessons: reorderedGroup });
  const r2 = await post(ID, ["recA", "recB"]);
  assert.equal(r2.status, 200);
  const w2 = writes(calls).find((c) => c.method === "POST")!.body[0];
  assert.deepEqual(w2.studentIds, ["recStu1", "recStu2"]);
});

test("合并反馈重新选课程：换了课一律 409、不写库，旧链接不动", async () => {
  // 两节课表课都没填学生名（从前靠学生名判断不出来）；同名异人；全是随时录制
  const cases = [
    [lesson("recA", ""), lesson("recB", ""), lesson("recC", "")],
    [lesson("recA", "小明"), lesson("recB", "小明"), lesson("recC", "小明")],
    [lesson("adhoc-0000000000000001", "", "adhoc"), lesson("adhoc-0000000000000002", "", "adhoc"), lesson("adhoc-0000000000000003", "", "adhoc")],
  ];
  for (const ls of cases) {
    const [a, b, c] = ls.map((l) => l._id);
    for (const pick of [[a, c], [a, b, c], [a]]) {
      if (pick.length < 2) continue;
      const calls = fakeDb({ lessons: ls, merged: old([a, b]) });
      const r = await post(ID, pick);
      assert.deepEqual([r.status, r.body.error], [409, "SOURCES_CHANGED"], JSON.stringify(pick));
      assert.equal(writes(calls).length, 0);
    }
  }
});

test("合并反馈同一组课重出：顺序不同也算同一组；只改表头和状态，不碰报告和链接", async () => {
  const ls = [lesson("recA", "小明"), lesson("recB", "小明")];
  const calls = fakeDb({ lessons: ls, merged: old(["recA", "recB"]) });
  const r = await post(ID, ["recB", "recA"]);
  assert.equal(r.status, 200);
  const w = writes(calls);
  assert.equal(w.length, 1); assert.equal(w[0].method, "PATCH");
  assert.match(w[0].url, /lockedUntil=lt\./);
  assert.ok(!("report" in w[0].body) && !("reportToken" in w[0].body) && !("createdAt" in w[0].body));
  assert.deepEqual(w[0].body.sources, ["recA", "recB"]);
});

test("合并反馈首次新建：普通插入；同号并发时先到的那组算数，不同组 409", async () => {
  const ls = [lesson("recA", "小明"), lesson("recB", "小明"), lesson("recC", "小明")];
  let calls = fakeDb({ lessons: ls });
  assert.equal((await post(ID, ["recA", "recB"])).status, 200);
  const ins = writes(calls).filter((c) => c.method === "POST");
  assert.equal(ins.length, 1); assert.ok(!ins[0].url.includes("on_conflict"));
  assert.equal(ins[0].body[0].reportToken, null);

  calls = fakeDb({ lessons: ls, insertWinner: old(["recA", "recC"]) });
  const r = await post(ID, ["recA", "recB"]);
  assert.deepEqual([r.status, r.body.error], [409, "SOURCES_CHANGED"]);
  assert.equal(writes(calls).filter((c) => c.method === "PATCH").length, 0);

  fakeDb({ lessons: ls, insertWinner: old(["recB", "recA"]) });
  assert.equal((await post(ID, ["recA", "recB"])).status, 200); // 同一组课的两次提交：都接受，生成只跑一份（租约）
});

test("合并重出不提前擦掉手改总结，手改学情直接保留", async () => {
  const lessons = [lesson("recA","小明"),lesson("recB","小明")];
  const ids = lessons.map(l=>l._id);
  const merged = { ...old(ids), editedSummary: "手改版", contentRevision: 9 };
  let calls = fakeDb({ lessons, merged });
  assert.equal((await post(ID,ids)).status,200);
  const [save] = writes(calls);
  assert.match(save.url,/contentRevision=eq.9/);
  for(const k of ["rawReport","editedSummary","report","reportToken","summary","copied"]) assert.ok(!(k in save.body));
  calls = fakeDb({ lessons, merged: { ...merged, rawReport: {} } });
  assert.equal((await post(ID,ids)).status,409);
  assert.equal(writes(calls).length,0);
});
