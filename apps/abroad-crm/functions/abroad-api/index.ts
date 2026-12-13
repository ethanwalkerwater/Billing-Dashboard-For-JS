/**
 * abroad-api —— 留学 CRM 唯一的后端。所有表都开 RLS、不建 policy，只有这里（service_role）能读写。
 *
 * 后台（callFunction，必须飞书登录且已开通）：event.action 见 main() 的 switch。
 * 公开链接（HTTP 访问服务 app.jsjy.asia/abroad-api，按 token，不登录）：
 *   GET  /public?t=        家长进度页 / 院校确认表 / 材料上传页要的数据（只给白名单字段）
 *   POST /school-confirm   院校确认表提交
 *   POST /sign-upload      材料上传：签名，浏览器直接 PUT 到 Storage
 *   POST /add-files        上传完成后登记
 *   GET  /download?t=&id=  材料下载签名
 * 定时器：每周二 10:00 给飞书群发周报（cloudbaserc.json 的 weekly-digest）。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";

import cloudbase from "@cloudbase/node-sdk";

import { STAGES, buildDigest, commissionOf, cents, digestClosing, digestLines, digestWindow, lastTuesday10, shDate, summarizePayments } from "../../src/lib";
import { COLUMNS, Fail, changes, clean, fail, value } from "./rules";
import type { Member } from "./rules";

const app = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV });

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少服务端配置 ${name}`);
  return value;
}


// ---------- PostgREST（service_role）----------

const gateway = () => `https://${env("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1`;
const auth = () => ({ authorization: `Bearer ${env("CLOUDBASE_API_KEY")}`, "content-type": "application/json" });

async function rest<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<T[]> {
  const response = await fetch(`${gateway()}/rdb/rest/${path}`, {
    ...init,
    headers: { ...auth(), accept: "application/json", "accept-profile": "public", "content-profile": "public", prefer: "return=representation", ...init.headers },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`数据库请求失败：${response.status} ${text.slice(0, 200)}`);
  return text ? (JSON.parse(text) as T[]) : [];
}
/** 返回多行的数据库函数也按 1000 行分页取全（按 id 排稳） */
async function rpcAll<T>(fn: string, args: Record<string, unknown>): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await rest<T>(`rpc/${fn}?order=id.asc&limit=1000&offset=${offset}`, { method: "POST", body: JSON.stringify(args) });
    out.push(...page);
    if (page.length < 1000) return out;
  }
}
/** 列表读取按 1000 行分页取全，避免网关默认上限悄悄截断（账本合计、CSV、周报要完整） */
async function restAll<T = Record<string, unknown>>(path: string): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await rest<T>(`${path}${path.includes("?") ? "&" : "?"}limit=1000&offset=${offset}`);
    out.push(...page);
    if (page.length < 1000) return out;
  }
}
const eq = (value: string) => `eq.${encodeURIComponent(value)}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v: unknown, what = "记录") => (typeof v === "string" && UUID.test(v) ? v : fail(`缺少${what}`));

// ---------- 身份 ----------


/** 调用者身份：实名用户 / 匿名用户 / 没有任何身份 / 读身份出错，四种分开，不能混为「没登录」 */
function caller(): { kind: "user"; uid: string } | { kind: "anonymous" | "none" | "error" } {
  try {
    const user = app.auth().getUserInfo() as { uid?: string; customUserId?: string; isAnonymous?: boolean } | undefined;
    if (user?.uid && !user.isAnonymous) return { kind: "user", uid: user.uid };
    if (user?.uid || user?.customUserId || user?.isAnonymous) return { kind: "anonymous" };
    return { kind: "none" };
  } catch {
    return { kind: "error" };
  }
}

const memberOf = async (uid: string) => (await rest<Member>(`abroad_members?user_id=${eq(uid)}`))[0];

async function openIdOf(uid: string) {
  return (await rest<{ feishu_open_id: string | null }>(`feedback_admins?select=feishu_open_id&user_id=${eq(uid)}`))[0]?.feishu_open_id ?? undefined;
}

async function join(uid: string) {
  // 只接受飞书登录的人（教务网站登录时会写 feedback_admins 并绑定 open_id）；已登记的成员也要过这道
  const [existing, profile] = await Promise.all([
    memberOf(uid),
    rest<{ display_name: string | null; feishu_open_id: string | null }>(`feedback_admins?select=display_name,feishu_open_id&user_id=${eq(uid)}`).then((r) => r[0]),
  ]);
  if (!profile?.feishu_open_id) fail("请用飞书登录");
  if (existing) return existing;
  const name = profile!.display_name?.trim() || "未命名";
  const [row] = await rest<Member>("abroad_members", {
    method: "POST",
    headers: { prefer: "return=representation,resolution=ignore-duplicates" },
    body: JSON.stringify([{ user_id: uid, name }]),
  });
  // 通知管理员去开通；发不出去不影响申请本身
  const admins = await rest<Member>("abroad_members?role=eq.admin&active=eq.true");
  await Promise.all(admins.map(async (a) => {
    const openId = await openIdOf(a.user_id);
    if (openId) await feishuSend("open_id", openId, "text", { text: `${name} 申请使用留学 CRM，去「成员」里开通：\n${env("APP_URL")}#/members` }).catch(console.error);
  }));
  return row ?? (await memberOf(uid));
}

// ---------- 飞书 ----------

let token: { value: string; expiresAt: number } | undefined;
async function feishuAuthorization() {
  if (!token || token.expiresAt < Date.now() + 60_000) {
    const response = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: env("FEISHU_APP_ID"), app_secret: env("FEISHU_APP_SECRET") }),
    });
    const body = (await response.json()) as { code: number; msg: string; tenant_access_token?: string; expire?: number };
    if (body.code !== 0 || !body.tenant_access_token) throw new Error(`飞书鉴权失败：${body.msg}`);
    token = { value: body.tenant_access_token, expiresAt: Date.now() + (body.expire ?? 7200) * 1000 };
  }
  return `Bearer ${token.value}`;
}

/** dedupeKey：飞书按 uuid 对同一条消息去重（1 小时内），重试不会重复发 */
async function feishuSend(idType: "open_id" | "chat_id", id: string, msgType: "text" | "post", content: unknown, dedupeKey?: string) {
  const response = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${idType}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: await feishuAuthorization() },
    body: JSON.stringify({ receive_id: id, msg_type: msgType, content: JSON.stringify(content), ...(dedupeKey ? { uuid: dedupeKey } : {}) }),
  });
  const body = (await response.json()) as { code: number; msg: string };
  if (body.code !== 0) throw new Error(`飞书消息没发出去：${body.code} ${body.msg}`);
}

// ---------- 动态和「最近更新」 ----------

/** 动态只是说明「改了什么」：主数据写成功后再记，失败只写日志，不能让前端以为没保存而重复提交。
 *  「有没有更新」看 touched_at，由数据库触发器和主数据在同一个事务里维护（迁移 abroad_touch）。 */
async function log(studentId: string, actor: string, kind: string, text: string) {
  try {
    await rest("abroad_logs", { method: "POST", body: JSON.stringify([{ student_id: studentId, actor, kind, text: text.slice(0, 200) }]) });
  } catch (error) {
    console.error("log failed", studentId, kind, error);
  }
}

const TABLE = (t: string) => `abroad_${t}`;
const NOUN: Record<string, string> = { applications: "院校", scores: "成绩", tasks: "日程", ledger: "收款" };
function describe(table: string, row: Record<string, unknown>, verb: string) {
  const what = (row.school ?? row.subject ?? row.title ?? row.paid_on ?? "") as string;
  return `${verb}${NOUN[table] ?? "资料"}${what ? `「${what}」` : ""}`;
}

async function student(id: string) {
  return (await rest<Record<string, unknown> & { id: string; name: string; channel: string | null; commission_rate: number; writing_started_at: string | null; writing_days: number }>(`abroad_students?id=${eq(id)}`))[0] ?? fail("学生不存在");
}

// ---------- 后台操作 ----------

async function save(me: Member, table: string, id: string | undefined, studentId: string | undefined, row: Record<string, unknown>, requestId?: unknown, origRaw?: unknown) {
  if (table === "ledger" && me.role !== "admin") fail("只有管理员可以记账");
  const creating = !id;
  const data = clean(table, row, creating, me);
  // 乐观锁：前端带上这些字段打开时的原值，写库时一并作为条件；期间被别人（老师或学生表单）改过就写不进去
  // 原值全部作为 PATCH 的过滤条件，在同一条 UPDATE 里原子核对；长文（备注、学术要求）用数据库的摘要列（*_md5）比，原文不进 URL。
  // 收款的金额、比例、佣金互为计算依据：改其中任何一个，前端会把三个原值都带上
  const origs = creating || !origRaw ? [] : Object.entries(clean(table, Object.fromEntries(Object.entries(rowOf(origRaw)).filter(([k]) => k in data || (table === "ledger" && ["amount", "commission_rate", "commission"].includes(k)))), false, me));
  const cond = (k: string, v: unknown) => k === "done_at" ? `&done_at=${v === null ? "is.null" : "not.is.null"}` // 完成状态只核对「完成 / 没完成」，不比到毫秒
    : v !== null && typeof v === "object" ? `&${k}=eq.${encodeURIComponent(JSON.stringify(v))}` // jsonb（服务、负责老师）按内容相等
    : COLUMNS[table]?.[k] === "long" ? `&${k}_md5=eq.${createHash("md5").update(v == null ? "" : String(v)).digest("hex")}` : `&${k}=${v === null ? "is.null" : `eq.${encodeURIComponent(String(v))}`}`;
  let guard = origs.map(([k, v]) => cond(k, v)).join("");
  // 阶段、服务、负责老师这类整体覆盖的字段，改时必须带打开时的原值（旧页面不带就让它刷新），防止拿旧值盖掉别人刚改的
  // 这些字段会被别人同时改、改错了影响家长和佣金：改时必须带打开时的原值（原值可以是空），旧页面不带就让它刷新
  const NEED_ORIG: Record<string, string[]> = { students: ["status", "services", "service_teachers", "channel"], tasks: ["due", "done_at"] };
  if (!creating && (NEED_ORIG[table] ?? []).some((k) => k in data && !origs.some(([o]) => o === k))) fail("页面版本旧了，请刷新后再改");
  const STALE = "刚才有人也改了这条，已重新载入，请核对后再改";
  if (table === "tasks" && data.done_at) data.done_at = new Date().toISOString(); // 完成时刻按服务器时间，不信设备时钟
  // 渠道方默认分成 20%：设了渠道、又没单独填比例时自动用 20%（个别比例不同的，管理员手动改）
  const DEFAULT_CHANNEL_RATE = 20;

  if (table === "students") {
    if (creating) {
      // 只回 id：整行里有佣金比例，不能回给成员。带草稿编号：重发只建一份档案
      if (data.channel && !("commission_rate" in data)) data.commission_rate = DEFAULT_CHANNEL_RATE;
      const rid = requestId ? uuid(requestId, "请求编号") : null;
      const [created] = await rest<{ id: string }>(`abroad_students?select=id${rid ? "&on_conflict=request_id" : ""}`, {
        method: "POST", headers: rid ? { prefer: "return=representation,resolution=ignore-duplicates" } : {}, body: JSON.stringify([{ ...data, ...(rid ? { request_id: rid } : {}) }]),
      });
      if (!created && rid) {
        const [first] = await rest<Record<string, unknown> & { id: string }>(`abroad_students?request_id=${eq(rid)}`);
        if (first && changes("students", data, first)) fail("这个学生刚才已经建好了（第一次保存的内容），列表已刷新，请打开这个学生再改");
        return { id: first?.id };
      }
      await log(created.id, me.name, "student", "建档");
      return { id: created.id };
    }
    // 原样保存（打开编辑直接点保存）不算更新：不写库、不记动态，周报里仍算没更新
    const current = (await rest<Record<string, unknown>>(`abroad_students?id=${eq(uuid(id))}`))[0] ?? fail("学生不存在");
    if (origs.some(([k, v]) => changes("students", { [k]: v }, current))) fail(STALE); // 打开后被别人改过（哪怕改成和我一样）：不算我这次写入，不给撤销
    if (data.channel && !("commission_rate" in data) && !Number(current.commission_rate)) data.commission_rate = DEFAULT_CHANNEL_RATE;
    if (!changes("students", data, current)) return { id: id! };
    const [updated] = await rest<{ id: string }>(`abroad_students?id=${eq(id!)}${guard}&select=id`, { method: "PATCH", body: JSON.stringify(data) });
    if (!updated) fail(guard ? STALE : "学生不存在");
    await log(updated.id, me.name, "student", data.status ? `阶段改为「${STAGES.find((s) => s.key === data.status)?.label}」` : "更新基本信息");
    return { id: updated.id };
  }

  const before = creating ? undefined : (await rest<Record<string, unknown>>(`${TABLE(table)}?id=${eq(uuid(id))}`))[0] ?? fail("这条记录已经不在了");
  const sid = creating ? uuid(studentId, "学生") : (before!.student_id as string);
  if (table === "tasks" && data.done_at && before?.done_at) data.done_at = before.done_at; // 已完成的再存一次不改完成时间
  if (before && origs.some(([k, v]) => (k === "done_at" ? (v == null) !== (before.done_at == null) : changes(table, { [k]: v }, before)))) fail(STALE); // 打开后被别人改过
  if (before && table !== "ledger" && !changes(table, data, before)) return before; // 原样保存不算更新
  const s = await student(sid);

  if (table === "ledger") {
    const merged = { channel: s.channel, commission_rate: Number(s.commission_rate), ...before, ...data } as Record<string, unknown>;
    if (!("commission" in data) && (creating || "amount" in data || "commission_rate" in data)) {
      merged.commission = commissionOf(merged.amount as number, merged.commission_rate as number);
    }
    if (Number(merged.amount) <= 0) fail("金额要大于 0");
    if (cents(merged.commission as number) > cents(merged.amount as number)) fail("佣金不能超过收款金额");
    if (creating) Object.assign(data, { commission: merged.commission, commission_rate: merged.commission_rate, channel: merged.channel, created_by: me.name, request_id: uuid(requestId, "请求编号") });
    else if (["amount", "commission_rate", "commission"].some((k) => k in data) && !["amount", "commission_rate", "commission"].every((k) => origs.some(([o]) => o === k))) {
      fail("页面版本旧了，请刷新后再改这笔"); // 金额、比例、佣金互为计算依据，改任一项必须带齐三个原值一起核对
    } else if (!("commission" in data) && ("amount" in data || "commission_rate" in data)) {
      // 改了金额或比例、没给佣金 = 按比例重算；同时核对佣金没被别人改过。只写这些字段，备注、日期等不连带
      data.commission = merged.commission;
      for (const k of ["amount", "commission_rate", "commission"]) if (!origs.some(([o]) => o === k)) guard += cond(k, before![k]); // 计算依据都要没被别人改过
    }
  }

  let saved: Record<string, unknown>;
  if (creating && ["applications", "scores", "tasks"].includes(table) && requestId) {
    // 新增带草稿编号：回车、连点、网络重试都只入库一条
    [saved] = await rest(`${TABLE(table)}?on_conflict=request_id`, {
      method: "POST", headers: { prefer: "return=representation,resolution=ignore-duplicates" }, body: JSON.stringify([{ ...data, student_id: sid, request_id: uuid(requestId, "请求编号") }]),
    });
    if (!saved) {
      // 重发：内容一样算成功；第一次其实已入库、又改了内容再存，提示去那一条上改
      const [first] = await rest(`${TABLE(table)}?request_id=${eq(String(requestId))}`);
      if (first && (first.student_id !== sid || changes(table, data, first))) fail("这一条刚才已经加上了（第一次保存的内容）。请在列表里改那一条");
      return first;
    }
  } else if (creating && table === "ledger") {
    // 同一次保存（同一个 request_id）重发时不再多记一笔，直接返回第一次记下的那条
    [saved] = await rest(`abroad_ledger?on_conflict=request_id`, {
      method: "POST", headers: { prefer: "return=representation,resolution=ignore-duplicates" }, body: JSON.stringify([{ ...data, student_id: sid }]),
    });
    if (!saved) {
      // 重发：内容一样就当成功；改过金额等再点保存，第一次那笔已经记上了，提示去列表里改它
      const [first] = await rest(`abroad_ledger?request_id=${eq(data.request_id as string)}`);
      const { request_id: _r, created_by: _c, ...fields } = data;
      if (first && (first.student_id !== sid || changes("ledger", fields, first))) fail("这笔已经记上了（第一次保存的内容），明细已重新载入，请在明细里改这一笔");
      return first;
    }
  } else {
    [saved] = creating
      ? await rest<Record<string, unknown>>(TABLE(table), { method: "POST", body: JSON.stringify([{ ...data, student_id: sid }]) })
      : await rest<Record<string, unknown>>(`${TABLE(table)}?id=${eq(id!)}${guard}`, { method: "PATCH", body: JSON.stringify(data) });
    if (!saved) fail(STALE);
  }

  const finished = table === "tasks" && data.done_at && !before?.done_at;
  await log(sid, me.name, finished ? "task_done" : table === "applications" ? "application" : table.replace(/s$/, ""),
    finished ? `完成「${saved.title}」` : describe(table, saved, creating ? "新增" : "修改"));
  return saved;
}

/** 一次添加多条日程（「添加常用日程」），只记一条动态 */
async function addTasks(me: Member, studentId: string | undefined, titles: unknown) {
  const sid = uuid(studentId, "学生");
  if (!Array.isArray(titles) || !titles.length || titles.length > 30) fail("一次最多 30 条");
  const rows = (titles as unknown[]).map((t) => ({ ...clean("tasks", { title: t }, true, me), student_id: sid }));
  await student(sid);
  // 数据库函数锁住学生行、确认还没有日程才插入：连点两次或两位老师同时点，只会生成一套
  const added: unknown = await rest("rpc/abroad_add_template", { method: "POST", body: JSON.stringify({ p_student: sid, p_rows: rows }) });
  if (added === 0) fail("已经有日程了，没有重复添加");
  await log(sid, me.name, "task", `添加 ${rows.length} 条常用日程`);
  return [];
}

async function remove(me: Member, table: string, id: string | undefined, origRaw?: unknown) {
  if (table === "students") fail("未知数据");
  if (table === "ledger" && me.role !== "admin") fail("只有管理员可以删账");
  // 删收款要带确认时看到的金额、日期、佣金，在同一条 DELETE 里核对；期间被别人改过就不删
  let guard = "";
  if (table === "ledger") {
    const o = origRaw && typeof origRaw === "object" ? clean("ledger", Object.fromEntries(Object.entries(origRaw as Record<string, unknown>).filter(([k]) => ["amount", "paid_on", "commission"].includes(k))), false, me) : {};
    if (Object.keys(o).length < 3) fail("页面版本旧了，请刷新后再删");
    guard = Object.entries(o).map(([k, v]) => `&${k}=eq.${encodeURIComponent(String(v))}`).join("");
  }
  const [row] = await rest<Record<string, unknown>>(`${TABLE(table)}?id=${eq(uuid(id))}${guard}`, { method: "DELETE" });
  if (!row && guard && (await rest(`${TABLE(table)}?id=${eq(id!)}&select=id`)).length) fail("这笔刚被别人改过，已重新载入，请核对后再删");
  if (row) await log(row.student_id as string, me.name, table === "applications" ? "application" : table.replace(/s$/, ""), describe(table, row, "删除"));
  return { ok: true };
}

async function deleteStudent(me: Member, id: string | undefined) {
  if (me.role !== "admin") fail("只有管理员可以删除学生");
  const sid = uuid(id);
  // 数据库函数在一个事务里登记待清理目录并删学生（院校、成绩、日程、文件记录、账本、链接、动态级联删除）
  const removed: unknown = await rest("rpc/abroad_delete_student", { method: "POST", body: JSON.stringify({ p_student: sid, p_due: new Date(Date.now() + SIGN_TTL).toISOString() }) });
  if (removed !== true) fail("学生不存在");
  // 记录删完再删对象：删不掉的、删除前已签出稍后才传完的，由待清理记录在签名失效后（下次有人上传或删学生时）再扫一遍，扫空才销账
  await listObjects(`abroad/${sid}/`).then((left) => Promise.all(left.map((p) => removeObject(p)))).catch((e) => console.error("delete-student objects left", sid, e));
  await runSweeps().catch((e) => console.error("sweep failed", e));
  return { ok: true };
}

const SIGN_TTL = 24 * 3600_000; // shortcut: 上传签名有效期没查到文档，按 24 小时保守算；查到后改小
/** 到期的待清理目录（或单个对象）：列出全部删掉，全删成功才销账，失败下次再来 */
async function runSweeps() {
  const due = await rest<{ prefix: string }>(`abroad_sweeps?select=prefix&due_at=lt.${encodeURIComponent(new Date().toISOString())}&order=due_at.asc&limit=20`);
  for (const { prefix } of due) {
    const ok = await listObjects(prefix).then((left) => Promise.all(left.map((p) => removeObject(p)))).then(() => true, (e) => { console.error("sweep left", prefix, e); return false; });
    if (ok) await rest(`abroad_sweeps?prefix=${eq(prefix)}`, { method: "DELETE" });
  }
}

interface StudentRow { id: string; name: string; status: string; touched_at: string; writing_deadline: string | null; [k: string]: unknown }

const beforeWritingDone = (status: string) => status === "consulting" || status === "writing";

async function overview(me: Member) {
  // 管理员需要按月汇总收款金额（筛选某月实收），直接读账本三列；成员只看已付/未付，继续读汇总视图 abroad_paid，不暴露金额和日期
  if (me.role !== "admin") {
    const [students, paid] = await Promise.all([
      restAll<StudentRow>("abroad_students?select=id,name,current_school,major,graduation_date,status,consultant,writer,channel,services,writing_deadline,touched_at,created_at&order=name.asc,id.asc"),
      restAll<{ student_id: string }>("abroad_paid?select=student_id&order=student_id.asc"),
    ]);
    const paidIds = new Set(paid.map((p) => p.student_id));
    const now = Date.now();
    return students.map((s) => {
      const { commission_rate: _c, ...rest } = s;
      return {
        ...rest,
        paid: paidIds.has(s.id),
        overdue: !!s.writing_deadline && beforeWritingDone(s.status) && Date.parse(s.writing_deadline) < now,
      };
    });
  }
  const [students, ledgerRows] = await Promise.all([
    restAll<StudentRow>("abroad_students?select=id,name,current_school,major,graduation_date,status,consultant,writer,channel,commission_rate,services,writing_deadline,touched_at,created_at&order=name.asc,id.asc"),
    restAll<{ student_id: string; paid_on: string; amount: string }>("abroad_ledger?select=student_id,paid_on,amount&order=student_id.asc,paid_on.asc,id.asc"),
  ]);
  const summary = summarizePayments(ledgerRows);
  const now = Date.now();
  return students.map((s) => {
    const p = summary.get(s.id);
    return {
      ...s,
      paid: Boolean(p),
      paid_total: p?.total ?? 0,
      last_paid: p?.lastPaid ?? null,
      paid_by_month: p?.byMonth ?? {},
      overdue: !!s.writing_deadline && beforeWritingDone(s.status) && Date.parse(s.writing_deadline) < now,
    };
  });
}

async function detail(me: Member, id: string | undefined) {
  const sid = uuid(id, "学生");
  const by = `student_id=${eq(sid)}`;
  const [s, applications, scores, tasks, files, links, logs, ledger] = await Promise.all([
    student(sid),
    restAll(`abroad_applications?${by}&order=seq.asc,created_at.asc,id.asc`),
    restAll(`abroad_scores?${by}&order=created_at.asc,id.asc`),
    restAll(`abroad_tasks?${by}&order=due.asc.nullslast,created_at.asc,id.asc`),
    restAll(`abroad_files?${by}&pending=is.false&order=created_at.asc,id.asc`),
    rest(`abroad_links?${by}`),
    rest(`abroad_logs?${by}${me.role === "admin" ? "" : "&kind=neq.ledger"}&order=at.desc&limit=30`),
    // 管理员拿整本账；成员只知道付没付（右栏「缴费情况」）
    me.role === "admin" ? restAll(`abroad_ledger?${by}&order=paid_on.desc,created_at.desc,id.asc`) : rest(`abroad_ledger?select=id&${by}&limit=1`),
  ]);
  if (me.role !== "admin") delete (s as Record<string, unknown>).commission_rate;
  return { student: s, applications, scores, tasks, files, links, logs, ...(me.role === "admin" ? { ledger } : { ledger: null, paid: ledger.length > 0 }) };
}

const LINK_KINDS = ["progress", "school_confirm", "writing_files", "application_files"];
async function makeLink(me: Member, studentId: string | undefined, kind: string | undefined) {
  const sid = uuid(studentId, "学生");
  if (!kind || !LINK_KINDS.includes(kind)) fail("未知链接");
  const token = randomBytes(18).toString("base64url");
  // 已有就原地换 token（旧链接立即失效），没有就新建
  const [updated] = await rest(`abroad_links?student_id=${eq(sid)}&kind=${eq(kind!)}`, { method: "PATCH", body: JSON.stringify({ token, created_at: new Date().toISOString() }) });
  if (updated) return updated;
  await rest("abroad_links?on_conflict=student_id,kind", { method: "POST", headers: { prefer: "return=minimal,resolution=ignore-duplicates" }, body: JSON.stringify([{ token, student_id: sid, kind }]) });
  return (await rest(`abroad_links?student_id=${eq(sid)}&kind=${eq(kind!)}`))[0]; // 连点两次时以先写进去的为准
}

/** 开始文书倒计时（按学生的默认周期），手动「现在开始」和第一次上传材料共用 */
async function startCountdown(s: { id: string; writing_days: number }, actor: string, why: string) {
  const now = new Date();
  const [hit] = await rest(`abroad_students?id=${eq(s.id)}&writing_started_at=is.null&select=id`, {
    method: "PATCH",
    body: JSON.stringify({ writing_started_at: now.toISOString(), writing_deadline: new Date(now.getTime() + s.writing_days * 86400_000).toISOString() }),
  });
  if (hit) await log(s.id, actor, "deadline", `${why}，文书倒计时 ${s.writing_days} 天开始`); // 两次登记同时命中时只记一次
}

async function deadline(me: Member, studentId: string | undefined, op: string | undefined, input: unknown, origRaw?: unknown) {
  const s = await student(uuid(studentId, "学生"));
  // 调整、重置、改周期都带打开时的值（截止时间 / 周期），被别人改过就不覆盖
  const o = origRaw && typeof origRaw === "object" ? (origRaw as Record<string, unknown>) : null;
  const sameTime = (a: unknown, b: unknown) => (a == null && b == null) || (a != null && b != null && Date.parse(String(a)) === Date.parse(String(b)));
  if (op === "adjust" || op === "reset") {
    if (!o || !("writing_deadline" in o)) fail("页面版本旧了，请刷新后再改");
    if (!sameTime(o!.writing_deadline, s.writing_deadline)) fail("刚才有人也改了这条，已重新载入，请核对后再改");
  }
  if (op === "days") {
    if (!o || !("writing_days" in o)) fail("页面版本旧了，请刷新后再改");
    if (Number(o!.writing_days) !== Number(s.writing_days)) fail("刚才有人也改了这条，已重新载入，请核对后再改");
  }
  const guard = op === "days" ? `&writing_days=eq.${Number(s.writing_days)}` : op === "adjust" || op === "reset" ? (s.writing_deadline ? `&writing_deadline=eq.${encodeURIComponent(String(s.writing_deadline))}` : "&writing_deadline=is.null") : "";
  const now = new Date();
  let patch: Record<string, unknown>;
  let text: string;
  if (op === "start") {
    if (s.writing_started_at) fail("倒计时已经开始了，要改截止日期请点「调整」");
    await startCountdown(s, me.name, "手动开始");
    return { ok: true };
  } else if (op === "adjust") {
    // 和原系统一样精确到分钟（北京时间 YYYY-MM-DDTHH:mm）；只给日期的按当天 23:59
    const raw = typeof input === "string" ? input.trim() : "";
    const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw) && value("date", raw.slice(0, 10), "due") ? new Date(`${raw}:00+08:00`)
      : value("date", raw, "due") ? new Date(`${raw}T23:59:00+08:00`) : fail("请选择截止时间");
    if (Number.isNaN(at.getTime()) || Number(raw.slice(11, 13)) > 23 || Number(raw.slice(14, 16)) > 59) fail("截止时间格式不对");
    // 原样保存（显示的分钟没变）保留原来的时间戳，不算更新
    if (s.writing_deadline && Math.floor(Date.parse(String(s.writing_deadline)) / 60_000) === Math.floor(at.getTime() / 60_000)) return { ok: true };
    patch = { writing_deadline: at.toISOString(), writing_started_at: s.writing_started_at ?? now.toISOString() };
    text = `文书截止改为 ${raw.replace("T", " ")}`;
  } else if (op === "days") {
    const n = Number(input);
    if (!Number.isInteger(n) || n < 1 || n > 365) fail("天数要在 1–365 之间");
    patch = { writing_days: n };
    text = `文书周期改为 ${n} 天`;
  } else if (op === "reset") {
    patch = { writing_started_at: null, writing_deadline: null };
    text = "清除文书倒计时";
  } else return fail("未知操作");
  const same = (a: unknown, b: unknown) => (a == null && b == null) || (a != null && b != null && (typeof a === "number" ? a === Number(b) : Date.parse(String(a)) === Date.parse(String(b))));
  if (Object.entries(patch).every(([k, v]) => same(v, (s as Record<string, unknown>)[k]))) return { ok: true }; // 原值保存不算更新
  const [hit] = await rest(`abroad_students?id=${eq(s.id)}${guard}&select=id`, { method: "PATCH", body: JSON.stringify(patch) });
  if (!hit) fail("刚才有人也改了这条，已重新载入，请核对后再改");
  await log(s.id, me.name, "deadline", text);
  return { ok: true };
}

// ---------- 文件：对象在 planning 桶的 abroad/ 前缀下 ----------

const STORAGE = () => `${gateway()}/storages`;
const BUCKET = "planning";
const FILE_KINDS = ["writing", "application", "ps", "rl", "cv"];
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 300;
// 对象路径里带上学生和材料类别：登记时只认签给这个学生、这个类别的路径
const pathOk = (sid: string, kind: string, path: unknown) => typeof path === "string" && new RegExp(`^abroad/${sid}/${kind}/[0-9a-f-]{36}(\\.[a-z0-9]{1,8})?$`).test(path);
const fileKind = (kind: unknown) => (typeof kind === "string" && FILE_KINDS.includes(kind) ? kind : fail("未知材料类型"));

/** 签名前先在 abroad_files 里占位（pending）：名额在这一步就算上，没传完的对象也有记录，删学生或过期清理时能找到 */
async function signUpload(actor: string, studentId: string, kind: string, files: { name?: unknown }[] | undefined) {
  if (!Array.isArray(files) || !files.length || files.length > 20) fail("一次最多 20 个文件");
  await student(studentId);
  // 清掉这个学生 1 小时前签了却没登记的预留（对象若已传上也一起删）
  // 数据库函数一个事务里删 pending 行（和登记互斥，只有一边得手）并把路径转进清理队列，随后由 runSweeps 删对象
  // 认领后马上释放名额，但对象路径要等签名失效（可能还在传）才扫，扫空才销账
  await rest("rpc/abroad_claim_stale", { method: "POST", body: JSON.stringify({ p_student: studentId, p_before: new Date(Date.now() - 3600_000).toISOString(), p_due: new Date(Date.now() + SIGN_TTL).toISOString() }) });
  await runSweeps().catch((e) => console.error("sweep failed", e)); // 清理失败不挡上传
  const rows = files!.map(({ name }) => {
    const ext = typeof name === "string" ? /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() : undefined;
    const label = typeof name === "string" && name.trim() ? name.trim().slice(0, 200) : "未命名";
    return { kind, path: `abroad/${studentId}/${kind}/${randomUUID()}${ext ? `.${ext}` : ""}`, name: label, uploaded_by: actor };
  });
  try {
    // 数据库函数里锁住学生行再计数和插入，并发上传也不会超额
    await rest("rpc/abroad_reserve_files", { method: "POST", body: JSON.stringify({ p_student: studentId, p_rows: rows, p_max: MAX_FILES }) });
  } catch (error) {
    if (String(error).includes("too many files")) fail(`每位学生最多 ${MAX_FILES} 个文件，请先删掉不用的`);
    throw error;
  }
  return Promise.all(rows.map(async ({ path }) => {
    const response = await fetch(`${STORAGE()}/object/upload/sign/${BUCKET}/${path}`, { method: "POST", headers: auth(), body: "{}" });
    const body = (await response.json().catch(() => ({}))) as { fullUrl?: string };
    if (!response.ok || !body.fullUrl) throw new Error(`上传签名失败：${response.status}`);
    return { path, url: body.fullUrl };
  }));
}

/** 上传完成后登记：只认这个学生、这个类别的预留；核对对象真的在、不超过 50 MB，然后转成正式文件 */
async function addFiles(actor: string, studentId: string, kind: string, files: { path?: unknown }[] | undefined) {
  if (!Array.isArray(files) || !files.length || files.length > 20) fail("一次最多 20 个文件");
  const paths = files!.map((f) => (pathOk(studentId, kind, f.path) ? (f.path as string) : fail("文件路径不对")));
  const pending = await rest<{ id: string; path: string; name: string }>(
    `abroad_files?select=id,path,name&student_id=${eq(studentId)}&kind=eq.${kind}&pending=is.true&path=in.(${paths.map((p) => `"${p}"`).join(",")})`,
  );
  if (pending.length !== new Set(paths).size) fail("上传已过期或已登记过，请重新上传");
  const done: { id: string; size: number }[] = [];
  const problems: string[] = [];
  for (const f of pending) {
    const head = await fetch(`${STORAGE()}/object/authenticated/${BUCKET}/${f.path}`, { method: "HEAD", headers: auth() });
    const length = head.headers.get("content-length");
    const size = length && /^\d+$/.test(length) ? Number(length) : NaN;
    if (!head.ok) { problems.push(`${f.name} 没有传上去`); continue; }
    if (Number.isNaN(size)) { problems.push(`${f.name} 大小读不到，请稍后重试`); continue; } // 预留留着，重试或过期清理
    if (size > MAX_BYTES) {
      // 对象删成功才删预留；删不掉就留着预留行，下次清理还能找到它
      const removed = await removeObject(f.path).then(() => true, (e) => { console.error(e); return false; });
      if (removed) await rest(`abroad_files?id=${eq(f.id)}`, { method: "DELETE" });
      problems.push(`${f.name} 超过 50 MB`);
      continue;
    }
    done.push({ id: f.id, size });
  }
  for (const d of [...done]) {
    // 只转正仍是 pending 的行；被过期清理认领走了就算失败
    const [ok] = await rest(`abroad_files?id=${eq(d.id)}&pending=is.true`, { method: "PATCH", body: JSON.stringify({ pending: false, size: d.size, uploaded_by: actor }) });
    if (!ok) { done.splice(done.indexOf(d), 1); problems.push(`${pending.find((f) => f.id === d.id)?.name} 上传已过期，请重新上传`); }
  }
  if (done.length) {
    await log(studentId, actor, "file", `上传 ${done.length} 个文件：${pending.filter((f) => done.some((d) => d.id === f.id)).map((f) => f.name).join("、")}`);
    // 和原系统一样：第一次传文书或申请材料时自动开始文书倒计时
    const s = await student(studentId);
    // 原系统的条件：已有申请院校，并且已有正式的文书材料，才开始文书倒计时
    if ((kind === "writing" || kind === "application") && !s.writing_started_at) {
      const [apps, writing] = await Promise.all([
        rest(`abroad_applications?select=id&student_id=${eq(studentId)}&limit=1`),
        rest(`abroad_files?select=id&student_id=${eq(studentId)}&kind=eq.writing&pending=is.false&limit=1`),
      ]);
      if (apps.length && writing.length) await startCountdown(s, actor, "院校和文书材料都齐了");
    }
  }
  if (problems.length) fail(`${done.length ? `已上传 ${done.length} 个；` : ""}${problems.join("；")}`);
  return { ok: true, count: done.length };
}

/** 按前缀列出存储对象（平铺），跟着 nextCursor 翻页；游标不前进就报错，避免死循环 */
async function listObjects(prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const response = await fetch(`${STORAGE()}/object/list/${BUCKET}`, { method: "POST", headers: auth(), body: JSON.stringify({ prefix, limit: 100, ...(cursor ? { cursor } : {}) }) });
    if (!response.ok) throw new Error(`读取文件列表失败（${response.status}）`);
    const body = (await response.json()) as { objects?: { name: string }[]; hasNext?: boolean; nextCursor?: string };
    out.push(...(body.objects ?? []).map((o) => o.name).filter((n) => n.startsWith(prefix)));
    if (!body.hasNext) return out;
    if (!body.nextCursor || body.nextCursor === cursor) throw new Error("读取文件列表翻页失败");
    cursor = body.nextCursor;
  }
}

async function signDownload(file: { path: string; name: string }) {
  const response = await fetch(`${STORAGE()}/object/sign/${BUCKET}/${file.path}`, { method: "POST", headers: auth(), body: JSON.stringify({ expiresIn: 600 }) });
  const body = (await response.json().catch(() => ({}))) as { fullSignedURL?: string };
  if (!response.ok || !body.fullSignedURL) throw new Error(`文件打不开：${response.status}`);
  return `${body.fullSignedURL}${body.fullSignedURL.includes("?") ? "&" : "?"}download=${encodeURIComponent(file.name)}`;
}

/** 删 Storage 对象；已经不在（404）算成功，其他失败抛错，让调用方保留记录以便重试 */
async function removeObject(path: string) {
  const response = await fetch(`${STORAGE()}/object/${BUCKET}/${path}`, { method: "DELETE", headers: auth() });
  if (!response.ok && response.status !== 404) throw new Error(`文件删除失败（${response.status}），请稍后重试`);
}

async function removeFile(me: Member, id: string | undefined) {
  const row = (await rest<{ student_id: string; path: string; name: string }>(`abroad_files?id=${eq(uuid(id))}&pending=is.false`))[0];
  if (!row) return { ok: true };
  await removeObject(row.path); // 先删对象，失败就不删记录
  await rest(`abroad_files?id=${eq(id!)}`, { method: "DELETE" });
  await log(row.student_id, me.name, "file", `删除文件「${row.name}」`);
  return { ok: true };
}

// ---------- 账本、成员、周报 ----------

async function ledger() {
  const [rows, students] = await Promise.all([
    restAll<Record<string, unknown> & { student_id: string }>("abroad_ledger?order=paid_on.desc,created_at.desc,id.asc"),
    restAll<{ id: string; name: string }>("abroad_students?select=id,name&order=id.asc"),
  ]);
  const names = new Map(students.map((s) => [s.id, s.name]));
  return rows.map((r) => ({ ...r, student_name: names.get(r.student_id) ?? "" }));
}

async function setMember(me: Member, userId: unknown, patch: { role?: unknown; active?: unknown }) {
  if (typeof userId !== "string") fail("缺少成员");
  if (userId === me.user_id) fail("不能改自己的权限");
  const data: Record<string, unknown> = {};
  if (patch.role !== undefined) data.role = patch.role === "admin" || patch.role === "staff" ? patch.role : fail("未知身份");
  if (patch.active !== undefined) data.active = patch.active === true;
  if (!Object.keys(data).length) fail("没有要改的");
  if (data.role || data.active) {
    if (!(await openIdOf(userId as string))) fail("这个账号没有绑定飞书，不能开通");
  }
  const [row] = await rest(`abroad_members?user_id=${eq(userId as string)}`, { method: "PATCH", body: JSON.stringify(data) });
  return row ?? fail("成员不存在");
}

/** 周报取数：学生按截止时刻的状态（阶段、截止前最后一次更新、窗口内有没有更新）由数据库函数 abroad_digest_state 按时间线算，
 *  截止后才发生的修改不影响这一期；动态只用来写「改了什么」。 */
async function digest(since: Date, until: Date) {
  const [students, logs] = await Promise.all([
    rpcAll<{ id: string; name: string; current_school: string | null; status: string; touched_at: string; updated: boolean }>("abroad_digest_state", { p_since: since.toISOString(), p_until: until.toISOString() }),
    restAll<{ student_id: string; kind: string; at: string; text: string }>(`abroad_logs?select=student_id,kind,at,text&at=gte.${encodeURIComponent(since.toISOString())}&at=lt.${encodeURIComponent(until.toISOString())}&order=id.asc`),
  ]);
  const d = buildDigest(students, logs, until, since);
  return { ...d, lines: digestLines(d), closing: digestClosing(d) };
}

/** 最后一期发成功的定时周报的截止时刻（窗口规则见 lib 的 digestWindow） */
async function lastSentUntil(before: Date) {
  const [last] = await rest<{ window_until: string | null }>(`abroad_digest_runs?select=window_until&sent_at=not.is.null&window_until=lt.${encodeURIComponent(before.toISOString())}&order=window_until.desc&limit=1`);
  return last?.window_until ? new Date(last.window_until) : null;
}
const windowToNow = async () => { const now = new Date(); return digestWindow(now, now, await lastSentUntil(now)); };

const missingConfig = () => [["DIGEST_CHAT_ID", "周报群"], ["DIGEST_AT_OPEN_ID", "要 @ 的人"]].filter(([k]) => !process.env[k]?.trim()).map(([, label]) => label);

/** 飞书消息正文（富文本 post）。定时周报第一次生成后存进 abroad_digest_runs.content，重试原样发 */
async function digestMessage(since: Date, until: Date) {
  const missing = missingConfig();
  if (missing.length) fail(`还没配置${missing.join("和")}`);
  const d = await digest(since, until);
  return {
    zh_cn: { title: "留学学员周报", content: [
      ...d.lines.map((text) => [{ tag: "text", text }]),
      [],
      [{ tag: "at", user_id: env("DIGEST_AT_OPEN_ID") }, { tag: "text", text: ` ${d.closing}` }],
      [{ tag: "a", text: "打开留学 CRM", href: env("APP_URL") }],
    ] },
    counts: { updated: d.updated.length, idle: d.idle.length },
  };
}
type DigestMessage = Awaited<ReturnType<typeof digestMessage>>;
async function sendDigest(m: DigestMessage, dedupeKey?: string) {
  await feishuSend("chat_id", env("DIGEST_CHAT_ID"), "post", { zh_cn: m.zh_cn }, dedupeKey);
  return { ok: true, ...m.counts };
}

/** 定时器：报告期 = 最近一个周二 10:00（北京时间，容忍提前几分钟触发；周三重试也还是这一期）。
 *  第一次处理这一期时先把起止时刻存进 abroad_digest_runs（sent_at 为空 = 待发），重试一律用存下的窗口，
 *  所以重试的消息和第一次一字不差，飞书按期号 uuid 去重；发成功才写 sent_at，下一期从这一期的截止接着算。 */
async function timerDigest() {
  const boundary = lastTuesday10();
  const period = shDate(boundary);
  type Run = { sent_at: string | null; window_since: string | null; window_until: string | null; content: DigestMessage | null };
  const runOf = async () => (await rest<Run>(`abroad_digest_runs?sent_on=eq.${period}`))[0];
  let run = await runOf();
  if (run?.sent_at) return { ok: true, skipped: "这一期已经发过" };
  if (!run?.window_since || !run.window_until) {
    const now = new Date();
    const { since, until } = digestWindow(boundary, now, await lastSentUntil(now));
    await rest("abroad_digest_runs?on_conflict=sent_on", {
      method: "POST", headers: { prefer: "return=minimal,resolution=ignore-duplicates" },
      body: JSON.stringify([{ sent_on: period, sent_at: null, window_since: since.toISOString(), window_until: until.toISOString() }]),
    });
    run = await runOf(); // 两次触发撞在一起时以先写进去的窗口为准
  }
  let message = run!.content;
  if (!message) {
    // 第一次生成就存下正文（只在还没存过时写），之后的重试发同一份，截止后改名、删学生都不影响
    const made = await digestMessage(new Date(run!.window_since!), new Date(run!.window_until!));
    await rest(`abroad_digest_runs?sent_on=eq.${period}&content=is.null`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ content: made }) });
    message = (await runOf())?.content ?? made;
  }
  const result = await sendDigest(message, `abroad-digest-${period}`);
  await rest(`abroad_digest_runs?sent_on=eq.${period}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ sent_at: new Date().toISOString() }) });
  return result;
}

// ---------- 公开链接（HTTP） ----------

interface HttpEvent { path?: string; httpMethod?: string; queryStringParameters?: Record<string, string>; body?: string; isBase64Encoded?: boolean }

const json = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  body: JSON.stringify(body),
  isBase64Encoded: false,
});

async function linkOf(t: unknown, kinds: string[]) {
  if (typeof t !== "string" || !/^[A-Za-z0-9_-]{20,40}$/.test(t)) fail("链接无效");
  const link = (await rest<{ student_id: string; kind: string }>(`abroad_links?token=${eq(t as string)}`))[0];
  if (!link || !kinds.includes(link.kind)) fail("链接无效或已失效，请向老师要新链接");
  return link!;
}
const fileKindOf = (linkKind: string) => (linkKind === "writing_files" ? "writing" : "application");

async function publicView(t: unknown) {
  const link = await linkOf(t, LINK_KINDS);
  const s = await student(link.student_id);
  const by = `student_id=${eq(link.student_id)}`;
  if (link.kind === "progress") {
    const [tasks, applications] = await Promise.all([
      restAll(`abroad_tasks?select=title,due,done_at&${by}&order=due.asc.nullslast,created_at.asc,id.asc`),
      restAll(`abroad_applications?select=school,major,app_status&${by}&order=seq.asc,created_at.asc,id.asc`),
    ]);
    return { kind: link.kind, student: { name: s.name, status: s.status, touched_at: s.touched_at }, tasks, applications, today: shDate() };
  }
  if (link.kind === "school_confirm") {
    // 带上志愿 id（uuid，不可猜）：提交时按 id 认回原记录，学生改了专业名也不会丢老师填的申请状态
    // 每条志愿带版本号（序号、申请状态和各字段的摘要）：学生移除时交回，事务里核对老师期间没动过
    const applications = await restAll(`abroad_app_public?select=id,seq,apply_type,school,major,link,academic_req,ielts_req,app_status,ver&${by}&order=seq.asc,created_at.asc,id.asc`);
    return { kind: link.kind, student: { name: s.name, current_school: s.current_school, major: s.major, graduation_date: s.graduation_date }, applications };
  }
  // 和原系统一样：上传页顶部显示学生基本信息；申请材料页另列申请院校（学校、专业、类型，不含状态）
  const [files, applications] = await Promise.all([
    restAll(`abroad_files?select=id,name,size,created_at,uploaded_by&${by}&kind=eq.${fileKindOf(link.kind)}&pending=is.false&order=created_at.asc,id.asc`),
    link.kind === "application_files" ? restAll(`abroad_applications?select=id,seq,school,major,apply_type&${by}&order=seq.asc,created_at.asc,id.asc`) : Promise.resolve([]),
  ]);
  return { kind: link.kind, student: { name: s.name, current_school: s.current_school, major: s.major, graduation_date: s.graduation_date }, files, applications };
}

const PUBLIC_BASIC = ["current_school", "major", "graduation_date"];
const PUBLIC_APP = ["apply_type", "school", "major", "link", "academic_req", "ielts_req"]; // 申请状态只有老师能改

/** 院校确认表：先把整张表校验完，再交给数据库函数 abroad_school_confirm 在一个事务里写基本信息和志愿清单 */
async function schoolConfirm(body: { t?: unknown; student?: unknown; orig?: unknown; applications?: unknown; removed?: unknown; requestId?: unknown }) {
  const link = await linkOf(body.t, ["school_confirm"]);
  if (!Array.isArray(body.applications)) fail("志愿清单格式不对");
  if (!Array.isArray(body.removed)) fail("表单版本不对，请刷新后再填");
  const apps = body.applications as unknown[];
  const removedRaw = body.removed as unknown[];
  // 一次最多新加 20 个志愿；老师在后台录的已有志愿不限（只带 id，未改的原样保留）
  if (apps.length > 200 || removedRaw.length > 200 || apps.filter((a) => !rowOf(a).id).length > 20) fail("一次最多新加 20 个志愿");
  const form: Member = { user_id: "form", name: "院校确认表", role: null, active: true };
  const pick = (raw: unknown, keys: string[]) => Object.fromEntries(Object.entries(rowOf(raw)).filter(([k]) => keys.includes(k)));
  const basic = clean("students", pick(body.student ?? {}, PUBLIC_BASIC), false, form);
  // 打开表单时的原值：数据库按字段合并，只写学生真正改过的字段，不覆盖老师期间的修改
  const orig = clean("students", pick(body.orig ?? {}, PUBLIC_BASIC), false, form);
  // 已有志愿只带「改过的字段 + 这些字段的原值」（请求小，长文没改不重复上传）；新志愿带全部字段
  const rows = apps.map((raw): Record<string, unknown> => {
    const r = rowOf(raw);
    const id = r.id == null || r.id === "" ? null : uuid(r.id, "志愿");
    const fields = clean("applications", pick(r, PUBLIC_APP), true, form);
    return id ? { ...fields, id, orig: clean("applications", pick(r.orig ?? {}, PUBLIC_APP), true, form) } : fields;
  }).filter((r) => r.id || r.school || r.major);
  // 学生移除的志愿：只带 id 和打开时的版本号，老师期间改过就不删
  const removed = removedRaw.map((raw) => {
    const r = rowOf(raw);
    return { id: uuid(r.id, "志愿"), ver: typeof r.ver === "string" && /^[0-9a-f]{32}$/.test(r.ver) ? r.ver : fail("表单版本不对，请重新载入") };
  });
  const requestId = body.requestId ? uuid(body.requestId, "提交编号") : fail("页面版本旧了，请刷新后再填"); // 部署前打开的旧页面不带编号
  // 提交编号绑定内容：同编号同内容重发算成功；同编号但内容变了（第一次其实已保存、学生又改了）要重新载入核对
  const digestOf = createHash("sha256").update(JSON.stringify({ basic, orig, rows, removed })).digest("hex");
  const result: unknown = await rest("rpc/abroad_school_confirm", { method: "POST", body: JSON.stringify({ p_student: link.student_id, p_basic: basic, p_orig: orig, p_apps: rows, p_removed: removed, p_request: requestId, p_digest: digestOf }) });
  // 这两种都要学生重新载入已保存的版本再改（前端按「请重新载入」识别）
  if (result === "changed") fail("刚才那次其实已经提交成功了，请重新载入，核对后再修改");
  if (result === "conflict") fail("老师刚才也改动了这张表里你改的地方，请重新载入，核对后再提交");
  if (result === "first") await log(link.student_id, "学生", "form", "提交院校确认表"); // 同编号重发不再记
  return { ok: true };
}

async function http(event: HttpEvent) {
  const path = (event.path ?? "").replace(/^\/abroad-api(?=\/|$)/, "").replace(/\/$/, "") || "/";
  const q = event.queryStringParameters ?? {};
  const raw = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body) : "";
  const body = (() => { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } })();
  try {
    if (event.httpMethod === "GET" && path === "/public") return json(200, { ok: true, ...(await publicView(q.t)) });
    if (event.httpMethod === "POST" && path === "/school-confirm") return json(200, await schoolConfirm(body));
    if (event.httpMethod === "POST" && path === "/sign-upload") {
      const link = await linkOf(body.t, ["writing_files", "application_files"]);
      return json(200, { ok: true, uploads: await signUpload("上传链接", link.student_id, fileKindOf(link.kind), body.files) });
    }
    if (event.httpMethod === "POST" && path === "/add-files") {
      const link = await linkOf(body.t, ["writing_files", "application_files"]);
      await addFiles("上传链接", link.student_id, fileKindOf(link.kind), body.files);
      return json(200, { ok: true });
    }
    if (event.httpMethod === "GET" && path === "/download") {
      const link = await linkOf(q.t, ["writing_files", "application_files"]);
      const file = (await rest<{ path: string; name: string }>(`abroad_files?id=${eq(uuid(q.id, "文件"))}&student_id=${eq(link.student_id)}&kind=eq.${fileKindOf(link.kind)}&pending=is.false`))[0] ?? fail("文件不存在");
      return json(200, { ok: true, url: await signDownload(file) });
    }
    return json(404, { ok: false, error: "NOT_FOUND" });
  } catch (error) {
    if (error instanceof Fail) return json(400, { ok: false, error: error.message });
    console.error(error);
    return json(500, { ok: false, error: "服务暂时不可用，请稍后再试" });
  }
}

// ---------- 入口 ----------

interface Event extends HttpEvent {
  action?: string; Type?: string; TriggerName?: string;
  table?: unknown; id?: string; studentId?: string; row?: unknown; orig?: unknown; kind?: string; op?: string; input?: unknown;
  files?: { name?: unknown; path?: unknown; size?: unknown }[]; titles?: unknown; userId?: string; role?: string; active?: boolean; requestId?: unknown;
}

/** 入口统一校验表名和行：只接受白名单里的字符串和普通对象（数组之类会被隐式转成字符串，绕过后面的判断） */
const tableOf = (t: unknown) => (typeof t === "string" && Object.hasOwn(COLUMNS, t) ? t : fail("未知数据"));
const rowOf = (r: unknown) => (r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : fail("数据格式不对"));

export async function main(event: Event) {
  if (typeof event.httpMethod === "string") return http(event);
  const who = caller();
  // 定时器：平台注入 TRIGGER_SRC=timer，且调用里没有任何身份（实名、匿名都不行，读身份出错也不行）。前端 callFunction 两样都伪造不了
  if (process.env.TRIGGER_SRC === "timer" && who.kind === "none" && event.TriggerName === "weekly-digest") return timerDigest();
  // 看起来像定时器却没进去：打出原因，平台日志里能查（12-01 第一次真实触发时用来确认入口）
  if (event.Type === "Timer" || event.TriggerName) console.error("timer event rejected", { TRIGGER_SRC: process.env.TRIGGER_SRC, who: who.kind, trigger: event.TriggerName });
  const uid = who.kind === "user" ? who.uid : undefined;
  try {
    if (!uid) fail("请先登录");
    if (event.action === "join") return { ok: true, member: await join(uid!) };
    const [me, openId] = await Promise.all([memberOf(uid!), openIdOf(uid!)]);
    if (!me?.active || !me.role || !openId) fail("还没开通留学 CRM");
    const admin = () => { if (me!.role !== "admin") fail("只有管理员可以操作"); };
    switch (event.action) {
      case "overview": return { ok: true, me, students: await overview(me!) };
      case "student": return { ok: true, ...(await detail(me!, event.id)) };
      case "save": return { ok: true, row: await save(me!, tableOf(event.table), event.id, event.studentId, rowOf(event.row), event.requestId, event.orig) };
      case "add-tasks": return { ok: true, rows: await addTasks(me!, event.studentId, event.titles) };
      case "remove": return await remove(me!, tableOf(event.table), event.id, event.orig);
      case "delete-student": return await deleteStudent(me!, event.id);
      case "link": return { ok: true, link: await makeLink(me!, event.studentId, event.kind) };
      case "deadline": return await deadline(me!, event.studentId, event.op, event.input, event.orig);
      case "sign-upload": return { ok: true, uploads: await signUpload(me!.name, uuid(event.studentId, "学生"), fileKind(event.kind), event.files) };
      case "add-files": return await addFiles(me!.name, uuid(event.studentId, "学生"), fileKind(event.kind), event.files);
      case "remove-file": return await removeFile(me!, event.id);
      case "download": {
        const file = (await rest<{ path: string; name: string }>(`abroad_files?id=${eq(uuid(event.id, "文件"))}&pending=is.false`))[0] ?? fail("文件不存在");
        return { ok: true, url: await signDownload(file) };
      }
      case "ledger": admin(); return { ok: true, rows: await ledger() };
      case "members": admin(); return { ok: true, members: await restAll("abroad_members?order=created_at.asc,user_id.asc") };
      case "set-member": admin(); return { ok: true, member: await setMember(me!, event.userId, { role: event.role, active: event.active }) };
      case "digest-preview": {
        admin();
        const w = await windowToNow();
        return { ok: true, digest: await digest(w.since, w.until), missing: missingConfig() };
      }
      case "digest-send": { admin(); const w = await windowToNow(); return await sendDigest(await digestMessage(w.since, w.until)); } // 手动发送不带期号、不写记号
      default: return fail("未知操作");
    }
  } catch (error) {
    if (error instanceof Fail) return { ok: false, error: error.message };
    console.error(error); // 数据库、飞书的原始报错只进日志
    return { ok: false, error: "服务暂时不可用，请稍后再试" };
  }
}
