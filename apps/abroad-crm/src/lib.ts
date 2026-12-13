// 浏览器和云函数共用的纯函数：阶段、服务项、金额与佣金、日期（按北京时间）、CSV、周报文案。tests/lib.test.ts 覆盖。

export const STAGES = [
  { key: "consulting", label: "顾问对接中" },
  { key: "writing", label: "文书撰写中" },
  { key: "writing_complete", label: "文书已完成" },
  { key: "submitted", label: "申请已递交" },
  { key: "offer", label: "已有 Offer" },
  { key: "visa", label: "签证办理中" },
  { key: "completed", label: "结单" },
] as const;
export type Stage = (typeof STAGES)[number]["key"];
export const stageIndex = (s: string) => Math.max(0, STAGES.findIndex((x) => x.key === s));
export const stageLabel = (s: string) => STAGES[stageIndex(s)].label;

export const SERVICES = [
  { key: "personal_statement", label: "个人陈述", qty: "方向" },
  { key: "recommendation", label: "推荐信" },
  { key: "resume", label: "个人简历" },
  { key: "school_selection", label: "择校定校", note: "含5个专业志愿名额" },
  { key: "extra_selection", label: "附加择校定校", qty: "次" },
  { key: "visa", label: "签证服务" },
  { key: "tracking", label: "申请追踪" },
] as const;
export interface ServiceItem { type: string; qty: number }

export function serviceSummary(items: ServiceItem[] | null | undefined): string {
  return (items ?? []).map((it) => {
    const def = SERVICES.find((d) => d.key === it.type);
    if (!def) return it.type;
    return "qty" in def && it.qty > 1 ? `${def.label}×${it.qty}` : def.label;
  }).join("、");
}

// ---- 金额：一律按分算，避免 0.1 + 0.2 ----

export const cents = (yuan: number | string) => Math.round(Number(yuan) * 100);

/** 佣金 = 金额 × 比例%，四舍五入到分。金额换成分、比例换成万分之一（基点），全程整数乘法，没有浮点误差 */
export function commissionOf(amount: number | string, ratePct: number | string): number {
  const bp = Math.round(Number(ratePct) * 100);
  return Math.round((cents(amount) * bp) / 10000) / 100;
}

export function money(yuan: number | string | null | undefined): string {
  const n = Number(yuan ?? 0);
  return `¥${n.toLocaleString("zh-CN", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

export interface LedgerEntry {
  id: string; student_id: string; student_name?: string; paid_on: string; amount: number | string;
  channel: string | null; commission_rate: number | string; commission: number | string; notes: string | null;
  created_by: string | null; created_at: string;
}

export function ledgerTotals(rows: LedgerEntry[]) {
  const amount = rows.reduce((s, r) => s + cents(r.amount), 0);
  const commission = rows.reduce((s, r) => s + cents(r.commission), 0);
  return { amount: amount / 100, commission: commission / 100, net: (amount - commission) / 100, count: rows.length };
}

export interface PaymentSummary { total: number; lastPaid: string | null; byMonth: Record<string, number> }

/** 按学生汇总总收款、最近收款日、各月收款（YYYY-MM → 实收元），全程按分累加无浮点误差 */
export function summarizePayments(rows: { student_id: string; paid_on: string; amount: number | string }[]): Map<string, PaymentSummary> {
  const acc = new Map<string, { total: number; lastPaid: string | null; byMonth: Map<string, number> }>();
  for (const r of rows) {
    let cur = acc.get(r.student_id);
    if (!cur) { cur = { total: 0, lastPaid: null, byMonth: new Map() }; acc.set(r.student_id, cur); }
    const c = cents(r.amount);
    cur.total += c;
    if (r.paid_on && (!cur.lastPaid || r.paid_on > cur.lastPaid)) cur.lastPaid = r.paid_on;
    const m = r.paid_on?.slice(0, 7);
    if (m) cur.byMonth.set(m, (cur.byMonth.get(m) ?? 0) + c);
  }
  const out = new Map<string, PaymentSummary>();
  for (const [sid, v] of acc) {
    const byMonth: Record<string, number> = {};
    for (const [m, c] of v.byMonth) byMonth[m] = c / 100;
    out.set(sid, { total: v.total / 100, lastPaid: v.lastPaid, byMonth });
  }
  return out;
}

export type PaidFilter = "all" | "paid" | "unpaid";

export interface DashboardStudentLike {
  name: string; status: string; channel: string | null;
  paid: boolean; paid_total?: number; paid_by_month?: Record<string, number>;
}

export interface DashboardFilter {
  search: string; channel: string; status: string; paid: PaidFilter; month: string;
}

/** 学生列表筛选与统计：支持姓名、渠道、申请状态、已付/未付、付款月份；金额按分累加 */
export function filterDashboardStudents<T extends DashboardStudentLike>(students: T[], f: DashboardFilter, thisMonth = shMonth()) {
  const q = f.search.trim().toLocaleLowerCase();
  const matchBase = (s: T) => (!q || s.name.toLocaleLowerCase().includes(q)) && (f.channel === "all" || s.channel?.trim() === f.channel);
  const matchPay = (s: T) => {
    if (f.month !== "all") return (s.paid_by_month?.[f.month] ?? 0) > 0;
    if (f.paid === "paid") return s.paid;
    if (f.paid === "unpaid") return !s.paid;
    return true;
  };
  const base = students.filter(matchBase);
  const payScoped = base.filter(matchPay);
  const statusCounts: Record<string, number> = { all: payScoped.length };
  for (const s of payScoped) statusCounts[s.status] = (statusCounts[s.status] ?? 0) + 1;

  const summaryScope = base.filter((s) => f.status === "all" || s.status === f.status);
  const totalCount = summaryScope.length;
  const paidCount = summaryScope.filter((s) => s.paid).length;
  const unpaidCount = totalCount - paidCount;

  const filtered = payScoped.filter((s) => f.status === "all" || s.status === f.status);
  const filteredAmountCents = filtered.reduce((sum, s) => sum + cents(f.month !== "all" ? (s.paid_by_month?.[f.month] ?? 0) : (s.paid_total ?? 0)), 0);

  let thisMonthCount = 0;
  let thisMonthAmountCents = 0;
  for (const s of summaryScope) {
    const amt = s.paid_by_month?.[thisMonth] ?? 0;
    if (amt > 0) { thisMonthCount++; thisMonthAmountCents += cents(amt); }
  }

  const monthSet = new Set<string>([thisMonth]);
  if (f.month !== "all") monthSet.add(f.month);
  for (const s of students) {
    if (!s.paid_by_month) continue;
    for (const [m, amt] of Object.entries(s.paid_by_month)) if (amt > 0) monthSet.add(m);
  }
  const paymentMonths = [...monthSet].sort().reverse();

  return {
    filtered,
    statusCounts,
    totalCount,
    paidCount,
    unpaidCount,
    filteredAmount: filteredAmountCents / 100,
    thisMonthCount,
    thisMonthAmount: thisMonthAmountCents / 100,
    paymentMonths,
  };
}

// ---- 日期：业务都按北京时间 ----

const SH = 8 * 3600_000;
/** 北京时间的 YYYY-MM-DD */
export const shDate = (d: Date | string | number = Date.now()) => new Date(new Date(d).getTime() + SH).toISOString().slice(0, 10);
export const shMonth = (d: Date | string | number = Date.now()) => shDate(d).slice(0, 7);
/** 北京时间某天 0 点对应的时刻 */
export const shMidnight = (ymd: string) => new Date(`${ymd}T00:00:00+08:00`);
export const addDays = (ymd: string, n: number) => shDate(shMidnight(ymd).getTime() + n * 86400_000);
/** 本周一（北京时间） */
export function weekStart(now: Date | number = Date.now()): string {
  const today = shDate(now);
  return addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
}
export const md = (ymd: string) => `${+ymd.slice(5, 7)}月${+ymd.slice(8, 10)}日`;
export const mdShort = (ymd: string) => `${ymd.slice(5, 7)}-${ymd.slice(8, 10)}`;

// ---- CSV：带 BOM，Excel 直接打开不乱码 ----

export function toCsv(rows: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && typeof v === "string") s = `'${s}`; // 防 Excel 把内容当公式执行
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export function ledgerCsv(rows: LedgerEntry[]): string {
  const t = ledgerTotals(rows);
  return toCsv([
    ["收款日期", "学生", "实收款项", "渠道方", "渠道方比例(%)", "渠道方款项", "净收入", "备注", "录入人", "录入时间"],
    ...rows.map((r) => [
      r.paid_on, r.student_name ?? "", (cents(r.amount) / 100).toFixed(2), r.channel ?? "", Number(r.commission_rate),
      (cents(r.commission) / 100).toFixed(2), ((cents(r.amount) - cents(r.commission)) / 100).toFixed(2),
      r.notes ?? "", r.created_by ?? "", r.created_at ? `${shDate(r.created_at)} ${new Date(new Date(r.created_at).getTime() + SH).toISOString().slice(11, 16)}` : "",
    ]),
    ["合计", `${t.count} 笔`, t.amount.toFixed(2), "", "", t.commission.toFixed(2), t.net.toFixed(2), "", "", ""],
  ]);
}

// ---- 周报 ----

/** status / touched_at 应是截止时刻的值（云函数用 abroad_digest_state 按时间线取）；updated 给了就以它为准 */
export interface DigestStudent { id: string; name: string; status: string; touched_at: string; created_at?: string; current_school?: string | null; updated?: boolean }
export interface DigestLog { student_id: string; kind: string; at: string; text?: string }

const KIND_TEXT: Record<string, string> = {
  task_done: "完成任务", task: "更新日程", application: "更新院校", score: "更新成绩",
  file: "更新材料", student: "更新资料", form: "学生提交表单", deadline: "调整文书截止",
};

/** 统计 until 之前的 7×24 小时（定时器传本周二 10:00，就是上周二 10:00 到本周二 10:00，每周首尾相接）。
 *  「有没有更新」以 touched_at（数据库触发器和主数据同一事务写入）或动态为准，动态只用来写「改了什么」。
 *  结单的学生不算「没更新」，收款不算进度，until 之后才建档的学生不出现。 */
export function buildDigest(students: DigestStudent[], logs: DigestLog[], untilAt: Date | number = Date.now(), sinceAt?: Date | number) {
  const until = new Date(untilAt).getTime();
  const since = sinceAt === undefined ? until - 7 * 86400_000 : new Date(sinceAt).getTime();
  const recent = logs.filter((l) => { const t = new Date(l.at).getTime(); return t >= since && t < until && l.kind in KIND_TEXT; });
  const updated: { name: string; text: string }[] = [];
  const idle: { name: string; last: string }[] = [];
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "zh-CN");
  // 重名时在名字后加在读学校，群里分得清是谁
  const label = (s: DigestStudent) => (students.filter((x) => x.name === s.name).length > 1 ? `${s.name}（${s.current_school || "未填学校"}）` : s.name);
  for (const s of students) {
    if (s.created_at && Date.parse(s.created_at) >= until) continue;
    const mine = recent.filter((l) => l.student_id === s.id);
    const touched = Date.parse(s.touched_at);
    const changed = s.updated ?? (touched >= since && touched < until);
    if (!mine.length && changed) {
      updated.push({ name: label(s), text: "更新资料" });
    } else if (mine.length && s.updated !== false) {
      // 任务完成状态只写「更新任务完成状态」不写项数：同名任务、勾了又取消都会让项数不准，周报只需要分出有没有更新
      const kinds = [...new Set(mine.map((l) => l.kind))];
      const text = kinds.map((k) => (k === "task_done" ? "更新任务完成状态" : KIND_TEXT[k])).join("、");
      updated.push({ name: label(s), text });
    } else if (s.status !== "completed") {
      idle.push({ name: label(s), last: mdShort(shDate(s.touched_at)) });
    }
  }
  const hm = (t: number) => new Date(t + SH).toISOString().slice(11, 16);
  return { from: shDate(since), to: shDate(until), fromTime: hm(since), toTime: hm(until), updated: updated.sort(byName), idle: idle.sort(byName) };
}

/** 最近一个已过去的周二 10:00（北京时间）：周报的报告期边界，平台延迟或重试也不会漂 */
export function lastTuesday10(now = Date.now()) {
  for (let back = 0; back < 8; back++) {
    const day = shDate(now - back * 86400_000);
    const at = shMidnight(day).getTime() + 10 * 3600_000;
    // 容忍定时器提前几分钟触发
    if (new Date(`${day}T00:00:00Z`).getUTCDay() === 2 && at <= now + 5 * 60_000) return new Date(at);
  }
  return new Date(now);
}

/** 周报统计窗口（定时器第一次处理某一期时算一次并存下，重试原样用存下的）：截止取 min(报告期边界, 现在)，
 *  起点接上一期发成功的截止（中间漏发了几期也接上，不丢更新），从没发过才往前 7 天。预览、手动发送传 boundary = now。 */
export function digestWindow(boundary: Date, now: Date, lastSentUntil?: Date | null) {
  const until = new Date(Math.min(boundary.getTime(), now.getTime()));
  const since = lastSentUntil && lastSentUntil < until ? lastSentUntil : new Date(until.getTime() - 7 * 86400_000);
  return { since, until };
}

/** 消息最后一行（@ 负责人之后的话），预览和真实消息共用 */
export const digestClosing = (d: { idle: unknown[] }) => (d.idle.length ? "请查阅并更新以上没有进展的学员" : "请查阅本周进展");

export function digestLines(d: ReturnType<typeof buildDigest>): string[] {
  const lines = [`统计时间：${mdShort(d.from)} ${d.fromTime} 至 ${mdShort(d.to)} ${d.toTime}（北京时间）`, ""];
  lines.push(`本周有更新（${d.updated.length} 人）`);
  lines.push(...(d.updated.length ? d.updated.map((u) => `· ${u.name}：${u.text}`) : ["· 无"]));
  lines.push("", `本周没有更新（${d.idle.length} 人）`);
  lines.push(...(d.idle.length ? d.idle.map((u) => `· ${u.name}（上次更新 ${u.last}）`) : ["· 无"]));
  return lines;
}

// ---- 院校确认表提交内容 ----

export const SCHOOL_KEYS = ["apply_type", "school", "major", "link", "academic_req", "ielts_req"] as const;
type AppLike = { id?: string; ver?: string | null } & Partial<Record<(typeof SCHOOL_KEYS)[number] | "app_status", string | null>>;
/** 已有志愿只带改过的字段和它们打开时的原值（长文没改就不重复上传，请求不会超过网关 100KB）；新志愿带全部字段；
 *  学生移除的志愿只带 id 和打开时的版本号，服务端核对老师期间没改过才删 */
export function schoolFormPayload(opened: AppLike[], apps: AppLike[]) {
  const norm = (x: unknown) => (x == null ? "" : String(x));
  const applications = apps.map((a) => {
    const o = opened.find((x) => x.id && x.id === a.id);
    if (!o) return Object.fromEntries(SCHOOL_KEYS.map((k) => [k, a[k] ?? ""]));
    const keys = SCHOOL_KEYS.filter((k) => norm(a[k]) !== norm(o[k]));
    return { id: a.id, ...Object.fromEntries(keys.map((k) => [k, a[k] ?? ""])), orig: Object.fromEntries(keys.map((k) => [k, o[k] ?? ""])) };
  });
  const removed = opened.filter((o) => o.id && !apps.some((a) => a.id === o.id)).map((o) => ({ id: o.id, ver: o.ver ?? null }));
  return { applications, removed };
}


/** 新记一笔要提交的字段：渠道、比例只在管理员手动改过时提交（否则服务端按学生此刻的默认值）；
 *  佣金只看框里有没有填（填 0 也算），清空就交给服务端按最新比例算 */
export function newLedgerRow(full: Record<string, string>, commissionInput: string, touched: Set<string>) {
  return Object.fromEntries(Object.entries(full).filter(([k]) =>
    k === "commission" ? commissionInput.trim() !== "" : !["channel", "commission_rate"].includes(k) || touched.has(k)));
}


/** 编辑中库内值变了：逐字段只判断一次——草稿和「原值」相同（我没改，或改了又改回来）就草稿、原值一起跟最新值；
 *  不同（我确实改了）就草稿、原值都不动，保存时服务端核对原值，别人同时改了同一字段会被拦下让我核对 */
export function rebaseEdit(draft: Record<string, string>, base: Record<string, string>, latest: Record<string, string>) {
  const n = (v: unknown) => (v == null || v === "" ? "" : String(v));
  // 「我改了」= 草稿和原值不同，且和库内最新值也不同（自己刚保存成功、或和别人填了同样的值，都不算待核对的改动）
  const mine = Object.keys(draft).filter((k) => n(draft[k]) !== n(base[k]) && n(draft[k]) !== n(latest[k]));
  const pick = (from: Record<string, string>) => Object.fromEntries(mine.map((k) => [k, from[k]]));
  return { draft: { ...latest, ...pick(draft) }, base: { ...latest, ...pick(base) } };
}

/** 服务端「第一次其实已经入库」的提示：草稿该清掉、换新编号（不然下一份新草稿会一直撞上旧编号）。文案和云函数一一对应，tests/api.test.ts 核对 */
export const isDupe = (msg: string) => /已经加上了|已经记上了|已经建好了/.test(msg);
/** 需要重新载入的提示：冲突、页面旧了、或第一次其实已入库 */
export const needsReload = (msg: string) => /刚才有人也改了|页面版本旧了/.test(msg) || isDupe(msg);
