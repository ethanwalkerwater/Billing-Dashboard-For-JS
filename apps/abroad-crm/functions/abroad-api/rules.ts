// 云函数的字段白名单和取值校验（纯函数，tests/rules.test.ts 覆盖）。所有写库的字段都要先过这里。
import { SERVICES, STAGES, cents } from "../../src/lib";

export class Fail extends Error {}
export const fail = (message: string): never => { throw new Fail(message); };

export interface Member { user_id: string; name: string; role: "admin" | "staff" | null; active: boolean }

type Rule = "text" | "long" | "url" | "seq" | "stage" | "pct" | "money" | "date" | "ts" | "services" | "teachers";
export const COLUMNS: Record<string, Record<string, Rule>> = {
  students: {
    name: "text", current_school: "text", major: "text", graduation_date: "text", status: "stage", consultant: "text",
    writer: "text", channel: "text", commission_rate: "pct", notes: "long", services: "services", service_teachers: "teachers",
  },
  applications: { seq: "seq", apply_type: "text", school: "text", major: "text", link: "url", academic_req: "long", ielts_req: "text", app_status: "text" },
  scores: { subject: "text", estimated: "text", actual: "text" },
  tasks: { title: "text", due: "date", done_at: "ts" },
  ledger: { paid_on: "date", amount: "money", channel: "text", commission_rate: "pct", commission: "money", notes: "long" },
};
const REQUIRED: Record<string, string[]> = { students: ["name"], scores: ["subject"], tasks: ["title"], ledger: ["paid_on", "amount"] };
const LABEL: Record<string, string> = {
  name: "姓名", subject: "科目", title: "任务", paid_on: "收款日期", amount: "金额", commission: "佣金", commission_rate: "佣金比例",
  link: "专业链接", due: "截止日期", seq: "序号", status: "阶段",
};
const ADMIN_ONLY = new Set(["students.commission_rate", "students.channel"]); // 渠道决定佣金归属

export function value(rule: Rule, raw: unknown, key: string): unknown {
  const bad = () => fail(`${LABEL[key] ?? key}格式不对`);
  if (raw === null || raw === undefined || raw === "") {
    return rule === "services" ? [] : rule === "teachers" ? {} : rule === "pct" ? 0 : null;
  }
  switch (rule) {
    case "text":
    case "long":
    case "url": {
      if (typeof raw !== "string") return bad();
      const s = raw.trim();
      if (s.length > (rule === "text" ? 200 : rule === "url" ? 1000 : 5000)) return fail(`${LABEL[key] ?? key}太长了`);
      if (rule === "url" && s && !/^https?:\/\//i.test(s)) return fail("专业链接要以 http:// 或 https:// 开头");
      return s || null;
    }
    case "seq": return Number.isInteger(raw) && (raw as number) >= 1 && (raw as number) <= 99 ? raw : bad();
    case "stage": return STAGES.some((s) => s.key === raw) ? raw : bad();
    case "pct": {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 100) return fail("佣金比例要在 0–100 之间");
      if (!/^\d{1,3}(\.\d{1,2})?$/.test(String(raw).trim())) return fail("佣金比例最多两位小数");
      return n;
    }
    case "money": {
      // 最多两位小数，多了直接拒绝（不悄悄舍入）
      if (!/^\d{1,9}(\.\d{1,2})?$/.test(String(raw).trim())) return fail(`${LABEL[key] ?? key}要是正数，最多两位小数`);
      return cents(String(raw).trim()) / 100;
    }
    case "date": {
      // 日历往返校验：2026-02-30 这类不存在的日期也拒绝
      const t = typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00Z`) : null;
      const ok = !!t && !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === raw;
      return ok ? raw : bad();
    }
    case "ts": return typeof raw === "string" && !Number.isNaN(Date.parse(raw)) ? new Date(raw).toISOString() : bad();
    case "services": {
      if (!Array.isArray(raw) || raw.length > SERVICES.length) return bad();
      return raw.map((it) => {
        const item = it as { type?: unknown; qty?: unknown };
        if (!SERVICES.some((s) => s.key === item.type)) return bad();
        const qty = Number(item.qty ?? 1);
        return { type: item.type, qty: Number.isInteger(qty) && qty >= 1 && qty <= 20 ? qty : 1 };
      });
    }
    case "teachers": {
      if (typeof raw !== "object" || Array.isArray(raw)) return bad();
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!SERVICES.some((s) => s.key === k)) continue;
        if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, 50);
      }
      return out;
    }
  }
}

export function clean(table: string, row: Record<string, unknown>, creating: boolean, me: Member): Record<string, unknown> {
  const cols = COLUMNS[table] ?? fail("未知数据");
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(row ?? {})) {
    const rule = cols[key] ?? fail(`不能改 ${key}`);
    if (ADMIN_ONLY.has(`${table}.${key}`) && me.role !== "admin") fail("只有管理员可以改推荐渠道和佣金");
    out[key] = value(rule, raw, key);
  }
  for (const key of REQUIRED[table] ?? []) {
    if ((creating || key in out) && (out[key] === null || out[key] === undefined)) fail(`请填写${LABEL[key] ?? key}`);
  }
  return out;
}

/** 要写的字段和库里现值有没有不同（数字按值比，JSON 按内容比） */
export function changes(table: string, data: Record<string, unknown>, row: Record<string, unknown>) {
  const numeric = (k: string) => ["money", "pct", "seq"].includes(COLUMNS[table]?.[k] ?? "");
  // 时间按时刻比（库里是 +08:00 写法，前端/清洗后是 Z 写法）
  const norm = (k: string, v: unknown) => (v === undefined || v === "" ? null : v === null ? null : numeric(k) ? Number(v) : COLUMNS[table]?.[k] === "ts" ? Date.parse(String(v)) : v);
  const same = (k: string, a: unknown, b: unknown) => {
    const x = norm(k, a), y = norm(k, b);
    if (x && y && typeof x === "object" && typeof y === "object") return JSON.stringify(sortKeys(x)) === JSON.stringify(sortKeys(y));
    return x === y;
  };
  return Object.entries(data).some(([k, v]) => !same(k, v, row[k]));
}
export const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)])) : v;
