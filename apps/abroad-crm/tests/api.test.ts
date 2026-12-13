// 云函数入口级测试：abroad-api 的 main() 接一个内存里的 PostgREST 模拟（只实现用到的 eq/is.null/*_md5/jsonb 过滤），
// 两位管理员交错保存，核对乐观锁、收款三项核对、记账防重。不连线上。
import assert from "node:assert/strict";
import { test } from "node:test";
import { isDupe } from "../src/lib";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
const cloudbase = createRequire(new URL("../functions/abroad-api/index.ts", import.meta.url))("@cloudbase/node-sdk");

(cloudbase as any).init = () => ({ auth: () => ({ getUserInfo: () => ({ uid: current }) }) });
let current = "admin1";
process.env.CLOUDBASE_ENV_ID = "x"; process.env.CLOUDBASE_API_KEY = "k"; process.env.APP_URL = "http://x";

const SID = "11111111-1111-4111-8111-111111111111";
const LID = "22222222-2222-4222-8222-222222222222";
const db: Record<string, any[]> = {
  abroad_members: [{ user_id: "admin1", name: "甲", role: "admin", active: true }, { user_id: "admin2", name: "乙", role: "admin", active: true }],
  feedback_admins: [{ user_id: "admin1", feishu_open_id: "o1", display_name: "甲" }, { user_id: "admin2", feishu_open_id: "o2", display_name: "乙" }],
  abroad_students: [{ id: SID, name: "测", channel: null, commission_rate: 1, notes: null, services: [{ type: "visa", qty: 1 }, { type: "resume", qty: 1 }], service_teachers: { visa: "甲老师", resume: "乙老师" }, status: "consulting", touched_at: "2026-11-01T00:00:00Z" }],
  abroad_ledger: [{ id: LID, student_id: SID, amount: 10, commission_rate: 1, commission: 0.1, paid_on: "2026-11-01", channel: null, notes: null, request_id: "r0" }],
  abroad_logs: [],
  abroad_applications: [],
  abroad_tasks: [{ id: "44444444-4444-4444-8444-444444444444", student_id: SID, title: "递交网申", due: "2026-12-01", done_at: null }],
};
const sortKeys = (v: any): any => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)])) : v;
const md5 = (s: string) => createHash("md5").update(s).digest("hex");
function match(row: any, k: string, op: string) {
  if (["select", "limit", "offset", "order", "on_conflict"].includes(k)) return true;
  let col = k, val = row[k];
  if (k.endsWith("_md5")) { col = k.slice(0, -4); val = md5(row[col] == null ? "" : String(row[col])); }
  if (op === "is.null") return row[col] == null;
  const want = op.replace(/^eq\./, "");
  if (val !== null && typeof val === "object") return JSON.stringify(sortKeys(val)) === JSON.stringify(sortKeys(JSON.parse(want)));
  if (typeof val === "number") return val === Number(want);
  if (typeof val === "boolean") return String(val) === want;
  return String(val) === want;
}
const patches: string[] = [];
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const u = new URL(url);
  const table = u.pathname.split("/rest/")[1];
  const method = init.method ?? "GET";
  const filt = [...u.searchParams.entries()];
  const rows = (db[table] ??= []);
  let out: any[] = [];
  if (method === "GET") out = rows.filter((r) => filt.every(([k, v]) => match(r, k, v)));
  else if (method === "PATCH") { patches.push(decodeURIComponent(u.search)); out = rows.filter((r) => filt.every(([k, v]) => match(r, k, v))); out.forEach((r) => Object.assign(r, JSON.parse(init.body))); }
  else if (table === "rpc/abroad_add_template") { // 模拟数据库函数：已有日程就不加
    const { p_student, p_rows } = JSON.parse(init.body);
    if (db.abroad_tasks.some((t) => t.student_id === p_student)) return new Response("0", { status: 200 });
    for (const r of p_rows) db.abroad_tasks.push({ id: crypto.randomUUID(), student_id: p_student, title: r.title, due: null, done_at: null });
    return new Response(String(p_rows.length), { status: 200 });
  }
  else if (method === "DELETE") { out = rows.filter((r) => filt.every(([k, v]) => match(r, k, v))); db[table] = rows.filter((r) => !out.includes(r)); }
  else if (method === "POST") {
    for (const r of JSON.parse(init.body)) {
      if (r.request_id && rows.some((x) => x.request_id === r.request_id)) continue; // on_conflict=request_id 忽略重复
      const n = { id: crypto.randomUUID(), ...r }; rows.push(n); out.push(n);
    }
  }
  return new Response(JSON.stringify(out), { status: 200 });
};

const { main } = await import("../functions/abroad-api/index");
const call = (who: string, ev: Record<string, unknown>) => { current = who; return main(ev as never) as Promise<{ ok: boolean; error?: string }>; };

test("收款：旧页面缺原值被拒；改比例后别人按旧比例改金额被拒；只改备注照常；同编号记账只记一笔", async () => {
  let r = await call("admin2", { action: "save", table: "ledger", id: LID, row: { amount: "1000", commission: "10" }, orig: { amount: "10", commission: "0.1" } });
  assert.equal(r.ok, false); assert.match(r.error!, /页面版本旧了/);
  r = await call("admin1", { action: "save", table: "ledger", id: LID, row: { commission_rate: "1.04", commission: "0.1" }, orig: { amount: "10", commission_rate: "1", commission: "0.1" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  r = await call("admin2", { action: "save", table: "ledger", id: LID, row: { amount: "1000", commission: "10" }, orig: { amount: "10", commission_rate: "1", commission: "0.1" } });
  assert.equal(r.ok, false); assert.match(r.error!, /刚才有人也改了/);
  assert.deepEqual([db.abroad_ledger[0].amount, db.abroad_ledger[0].commission_rate, db.abroad_ledger[0].commission], [10, 1.04, 0.1]);
  r = await call("admin2", { action: "save", table: "ledger", id: LID, row: { notes: "第一期" }, orig: { notes: null } });
  assert.equal(r.ok, true, JSON.stringify(r));
  const add = { action: "save", table: "ledger", studentId: SID, row: { amount: "500", paid_on: "2026-11-20", commission_rate: "1", commission: "5" }, requestId: "33333333-3333-4333-8333-333333333333" };
  await call("admin1", add);
  r = await call("admin1", add);
  assert.equal(r.ok, true); assert.equal(db.abroad_ledger.length, 2);
});

test("负责老师、服务：后保存的旧底稿被拒，换成最新底稿能存；缺原值的旧页面被拒", async () => {
  const base = { visa: "甲老师", resume: "乙老师" };
  let r = await call("admin1", { action: "save", table: "students", id: SID, row: { service_teachers: { ...base, visa: "丙老师" } }, orig: { service_teachers: base } });
  assert.equal(r.ok, true, JSON.stringify(r));
  r = await call("admin2", { action: "save", table: "students", id: SID, row: { service_teachers: { ...base, resume: "丁老师" } }, orig: { service_teachers: base } });
  assert.equal(r.ok, false); assert.match(r.error!, /刚才有人也改了/);
  r = await call("admin2", { action: "save", table: "students", id: SID, row: { service_teachers: { resume: "丁老师", visa: "丙老师" } }, orig: { service_teachers: { resume: "乙老师", visa: "丙老师" } } });
  assert.equal(r.ok, true, JSON.stringify(r)); // 原值键顺序不同也算一样
  r = await call("admin1", { action: "save", table: "students", id: SID, row: { service_teachers: { visa: "戊老师" } } });
  assert.equal(r.ok, false); assert.match(r.error!, /页面版本旧了/);
  const svc = db.abroad_students[0].services.map((x: object) => ({ ...x }));
  r = await call("admin1", { action: "save", table: "students", id: SID, row: { services: [...svc, { type: "tracking", qty: 1 }] }, orig: { services: svc } });
  assert.equal(r.ok, true, JSON.stringify(r));
  r = await call("admin2", { action: "save", table: "students", id: SID, row: { services: [svc[0]] }, orig: { services: svc } });
  assert.equal(r.ok, false);
  assert.equal(db.abroad_students[0].services.length, 3);
});

test("改阶段带原值；撤销时阶段已被别人推进就撤不了", async () => {
  let r = await call("admin1", { action: "save", table: "students", id: SID, row: { status: "submitted" }, orig: { status: "consulting" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  r = await call("admin2", { action: "save", table: "students", id: SID, row: { status: "offer" }, orig: { status: "submitted" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  r = await call("admin1", { action: "save", table: "students", id: SID, row: { status: "consulting" }, orig: { status: "submitted" } }); // 甲点撤销
  assert.equal(r.ok, false);
  assert.equal(db.abroad_students[0].status, "offer");
  r = await call("admin1", { action: "save", table: "students", id: SID, row: { status: "visa" } }); // 旧页面不带原值
  assert.equal(r.ok, false); assert.match(r.error!, /页面版本旧了/);
});

test("两人选同一阶段：后点的人不算写入、不能撤销；渠道、日程截止日期、删收款都核对打开时的值", async () => {
  db.abroad_students[0].status = "consulting";
  let r = await call("admin1", { action: "save", table: "students", id: SID, row: { status: "submitted" }, orig: { status: "consulting" } });
  assert.equal(r.ok, true);
  r = await call("admin2", { action: "save", table: "students", id: SID, row: { status: "submitted" }, orig: { status: "consulting" } });
  assert.equal(r.ok, false); assert.match(r.error!, /刚才有人也改了/); // 不给乙撤销的机会
  r = await call("admin1", { action: "save", table: "students", id: SID, row: { channel: "渠道甲" }, orig: { channel: null } });
  assert.equal(r.ok, true);
  r = await call("admin2", { action: "save", table: "students", id: SID, row: { channel: "转介绍" }, orig: { channel: null } });
  assert.equal(r.ok, false); assert.equal(db.abroad_students[0].channel, "渠道甲");
  const TID = "44444444-4444-4444-8444-444444444444";
  r = await call("admin1", { action: "save", table: "tasks", id: TID, row: { due: "2026-12-12" }, orig: { due: "2026-12-01" } });
  assert.equal(r.ok, true);
  r = await call("admin2", { action: "save", table: "tasks", id: TID, row: { due: "2026-12-03" }, orig: { due: "2026-12-01" } });
  assert.equal(r.ok, false); assert.equal(db.abroad_tasks[0].due, "2026-12-12");
  // 删收款：确认框里是 10 元，期间被改成 1000 元 → 不删
  db.abroad_ledger[0].amount = 1000;
  r = await call("admin1", { action: "remove", table: "ledger", id: LID, orig: { amount: "10", paid_on: "2026-11-01", commission: String(db.abroad_ledger[0].commission) } });
  assert.equal(r.ok, false); assert.ok(db.abroad_ledger.some((x: { id: string }) => x.id === LID));
  r = await call("admin1", { action: "remove", table: "ledger", id: LID });
  assert.equal(r.ok, false); assert.match(r.error!, /页面版本旧了/);
  r = await call("admin1", { action: "remove", table: "ledger", id: LID, orig: { amount: "1000", paid_on: "2026-11-01", commission: String(db.abroad_ledger[0].commission) } });
  assert.equal(r.ok, true); assert.ok(!db.abroad_ledger.some((x: { id: string }) => x.id === LID));
});

test("旧页面不带原值改渠道、日程日期被拒；两人同时勾完成，只有一人算完成（周报只算一项）", async () => {
  const TID = "44444444-4444-4444-8444-444444444444";
  let r = await call("admin2", { action: "save", table: "students", id: SID, row: { channel: "旧页面" } });
  assert.equal(r.ok, false); assert.match(r.error!, /页面版本旧了/);
  r = await call("admin2", { action: "save", table: "tasks", id: TID, row: { due: "2026-12-03" } });
  assert.equal(r.ok, false); assert.match(r.error!, /页面版本旧了/);
  db.abroad_tasks[0].done_at = null;
  const before = db.abroad_logs.filter((l: { kind: string }) => l.kind === "task_done").length;
  const done = { action: "save", table: "tasks", id: TID, row: { done_at: new Date().toISOString() }, orig: { done_at: null } };
  const r1 = await call("admin1", done);
  const r2 = await call("admin2", done);
  assert.equal(r1.ok, true); assert.equal(r2.ok, false);
  assert.equal(db.abroad_logs.filter((l: { kind: string }) => l.kind === "task_done").length, before + 1);
});

test("添加常用日程连点两次只生成一套", async () => {
  const SID2 = "55555555-5555-4555-8555-555555555555";
  db.abroad_students.push({ id: SID2, name: "新生", status: "consulting", services: [], service_teachers: {}, touched_at: "2026-11-01T00:00:00Z" });
  const ev = { action: "add-tasks", studentId: SID2, titles: ["确定选校名单", "递交网申"] };
  const [a, b] = [await call("admin1", ev), await call("admin2", ev)];
  assert.equal(a.ok, true); assert.equal(b.ok, false);
  assert.equal(db.abroad_tasks.filter((t: { student_id: string }) => t.student_id === SID2).length, 2);
});

test("新记一笔不带渠道和比例时，按学生此刻的默认值算佣金", async () => {
  db.abroad_students[0].channel = "新渠道"; db.abroad_students[0].commission_rate = 15;
  const r = await call("admin1", { action: "save", table: "ledger", studentId: SID, row: { amount: "1000", paid_on: "2026-11-27" }, requestId: "66666666-6666-4666-8666-666666666666" }) as { ok: boolean; row?: Record<string, unknown> };
  assert.equal(r.ok, true);
  const row = db.abroad_ledger.find((x: { request_id?: string }) => x.request_id === "66666666-6666-4666-8666-666666666666");
  assert.equal(row.channel, "新渠道"); assert.equal(Number(row.commission_rate), 15); assert.equal(Number(row.commission), 150);
});

test("文书倒计时：调整、重置都核对打开时的截止时间；旧页面不带原值被拒", async () => {
  db.abroad_students[0].writing_deadline = "2026-12-12T15:59:00.000Z"; db.abroad_students[0].writing_started_at = "2026-12-05T00:00:00.000Z"; db.abroad_students[0].writing_days = 7;
  let r = await call("admin1", { action: "deadline", studentId: SID, op: "adjust", input: "2026-12-03T10:00", orig: { writing_deadline: "2026-12-01T15:59:00.000Z" } });
  assert.equal(r.ok, false); assert.match(r.error!, /刚才有人也改了/);
  r = await call("admin1", { action: "deadline", studentId: SID, op: "reset" });
  assert.equal(r.ok, false); assert.match(r.error!, /页面版本旧了/);
  r = await call("admin1", { action: "deadline", studentId: SID, op: "adjust", input: "2026-12-20T10:00", orig: { writing_deadline: "2026-12-12T15:59:00.000Z" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(db.abroad_students[0].writing_deadline, new Date("2026-12-20T10:00:00+08:00").toISOString());
});

test("后台新增志愿：同一个草稿编号重发只入库一条", async () => {
  const ev = { action: "save", table: "applications", studentId: SID, row: { school: "伦敦大学学院", major: "金融", seq: 1 }, requestId: "77777777-7777-4777-8777-777777777777" };
  const a = await call("admin1", ev), b = await call("admin1", ev);
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  assert.equal(db.abroad_applications.filter((x: { student_id: string }) => x.student_id === SID).length, 1);
  const c = await call("admin1", { ...ev, row: { ...ev.row, major: "统计" } }); // 第一次已入库，改了内容再重发
  assert.equal(c.ok, false); assert.ok(isDupe(c.error!));
});

test("新建学生、新增成绩、新增日程：同一个草稿编号重发只入库一条", async () => {
  const st = { action: "save", table: "students", row: { name: "重发测试" }, requestId: "88888888-8888-4888-8888-888888888888" };
  const s1 = await call("admin1", st), s2 = await call("admin1", st);
  assert.equal(s1.ok, true); assert.equal(s2.ok, true);
  assert.equal(db.abroad_students.filter((x: { name: string }) => x.name === "重发测试").length, 1);
  const s3 = await call("admin1", { ...st, row: { name: "重发测试", major: "改了" } }); // 第一次已建好又改了内容再发
  assert.equal(s3.ok, false); assert.ok(isDupe(s3.error!)); // 前端靠这句文案判断「第一次其实已入库」
  db.abroad_scores ??= [];
  const sc = { action: "save", table: "scores", studentId: SID, row: { subject: "雅思", estimated: "7" }, requestId: "99999999-9999-4999-8999-999999999999" };
  const c1 = await call("admin1", sc), c2 = await call("admin1", sc);
  assert.equal(c1.ok, true); assert.equal(c2.ok, true);
  assert.equal(db.abroad_scores.filter((x: { subject: string }) => x.subject === "雅思").length, 1);
  const c3 = await call("admin1", { ...sc, row: { subject: "雅思", estimated: "7.5" } });
  assert.equal(c3.ok, false); assert.ok(isDupe(c3.error!));
  const tk = { action: "save", table: "tasks", studentId: SID, row: { title: "重发日程" }, requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
  const t1 = await call("admin1", tk), t2 = await call("admin1", tk);
  assert.equal(t1.ok, true); assert.equal(t2.ok, true);
  const t3 = await call("admin1", { ...tk, row: { title: "重发日程（改过）" } });
  assert.equal(t3.ok, false); assert.ok(isDupe(t3.error!));
  assert.equal(db.abroad_tasks.filter((x: { title: string }) => x.title === "重发日程").length, 1);
});

test("渠道方默认 20%：新建或给学生设渠道、比例还是 0 时自动用 20%；单独填的比例照填的算", async () => {
  const n = await call("admin1", { action: "save", table: "students", row: { name: "渠道默认", channel: "渠道丙" } }) as { ok: boolean; row?: { id: string } };
  assert.equal(n.ok, true);
  const created = db.abroad_students.find((x: { name: string }) => x.name === "渠道默认");
  assert.equal(created.commission_rate, 20);
  const m = await call("admin1", { action: "save", table: "students", row: { name: "渠道乙学生", channel: "渠道乙", commission_rate: 10 } });
  assert.equal(m.ok, true);
  assert.equal(db.abroad_students.find((x: { name: string }) => x.name === "渠道乙学生").commission_rate, 10);
  db.abroad_students.push({ id: "bbbbbbbb-1111-4111-8111-111111111111", name: "后补渠道", channel: null, commission_rate: 0, status: "consulting", services: [], service_teachers: {}, touched_at: "2026-11-01T00:00:00Z" });
  const r = await call("admin1", { action: "save", table: "students", id: "bbbbbbbb-1111-4111-8111-111111111111", row: { channel: "渠道丁" }, orig: { channel: null } });
  assert.equal(r.ok, true);
  assert.equal(db.abroad_students.find((x: { name: string }) => x.name === "后补渠道").commission_rate, 20);
});

test("overview：管理员拿到各月收款汇总 paid_by_month，成员只拿到已付/未付（不含金额、日期和佣金比例）", async () => {
  db.abroad_members.push({ user_id: "staff1", name: "成员丙", role: "staff", active: true });
  db.feedback_admins.push({ user_id: "staff1", feishu_open_id: "o3", display_name: "成员丙" });
  db.abroad_ledger.push({ id: "cccccccc-1111-4111-8111-111111111111", student_id: SID, amount: 2500.5, commission_rate: 15, commission: 375.08, paid_on: "2026-12-03", channel: "新渠道", notes: null, request_id: "r-dec" });
  // 模拟数据库视图 abroad_paid，供成员分支读取
  db.abroad_paid = [{ student_id: SID }];

  const adminRes = await call("admin1", { action: "overview" }) as { ok: boolean; students?: Record<string, any>[] };
  assert.equal(adminRes.ok, true);
  const adminSid = adminRes.students!.find((s) => s.id === SID)!;
  const adminUnpaid = adminRes.students!.find((s) => s.name === "后补渠道")!;
  assert.equal(adminSid.paid, true);
  assert.equal(adminSid.last_paid, "2026-12-03");
  assert.equal(adminSid.paid_by_month["2026-12"], 2500.5);
  assert.equal(adminSid.paid_by_month["2026-11"], 1500);
  assert.equal(adminSid.paid_total, 4000.5);
  assert.equal(adminUnpaid.paid, false);
  assert.equal(adminUnpaid.paid_total, 0);
  assert.deepEqual(adminUnpaid.paid_by_month, {});

  const staffRes = await call("staff1", { action: "overview" }) as { ok: boolean; students?: Record<string, any>[] };
  assert.equal(staffRes.ok, true);
  const staffSid = staffRes.students!.find((s) => s.id === SID)!;
  const staffUnpaid = staffRes.students!.find((s) => s.name === "后补渠道")!;
  assert.equal(staffSid.paid, true);
  assert.equal(staffUnpaid.paid, false);
  assert.equal("paid_total" in staffSid, false);
  assert.equal("last_paid" in staffSid, false);
  assert.equal("paid_by_month" in staffSid, false);
  assert.equal("commission_rate" in staffSid, false);
});
