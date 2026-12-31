import type { ChangeRequest, Entry, LogRow, Person, Plan } from "../../src/domain/types";
import { defaultSettings } from "../../src/server/memory";
import type { Account, Commit, OpRow, Settings, Snap, Store } from "../../src/server/ports";

type Rest = <T>(path: string, init?: RequestInit) => Promise<T[]>;
export function createRest(origin: string, key: string, fetchImpl: typeof fetch = fetch): Rest {
  return async <T,>(path: string, init: RequestInit = {}) => {
    const r = await fetchImpl(`${origin}/${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json", "accept-profile": "public", "content-profile": "public", prefer: "return=representation", ...(init.headers as Record<string, string>) } });
    const text = await r.text();
    if (!r.ok) throw Object.assign(new Error(`数据库请求失败：${r.status} ${text.slice(0, 200)}`), { status: r.status });
    const body = text ? JSON.parse(text) : [];
    return (Array.isArray(body) ? body : [body]) as T[];
  };
}
const eq = (v: string | number) => `eq.${encodeURIComponent(String(v))}`;
const list = (v: string[]) => v.map((x) => `"${x.replace(/["\\]/g, "")}"`).join(",");
const iso = (t: number) => encodeURIComponent(new Date(t).toISOString());
const body = (v: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(v) });
const upsert = { prefer: "return=minimal,resolution=merge-duplicates" };

interface EntryRow { id: string; kind: Entry["kind"]; title: string; starts_at: string; ends_at: string; place: string; seats: Entry["seats"]; series_id: string | null; rev: number }
const toEntry = (r: EntryRow): Entry => ({ id: r.id, kind: r.kind, title: r.title, startsAt: Date.parse(r.starts_at), endsAt: Date.parse(r.ends_at), place: r.place, seats: r.seats, rev: r.rev, ...(r.series_id ? { seriesId: r.series_id } : {}) });
interface LogRowDb { id: string; at: string; actor: string; via: string; summary: string; entry_id: string; before: Entry | null; after: Entry | null }
const toLog = (r: LogRowDb): LogRow => ({ id: r.id, at: Date.parse(r.at), actor: r.actor, via: r.via, summary: r.summary, entryId: r.entry_id, before: r.before, after: r.after });

export function createStore(rest: Rest): Store {
  /** 网关默认最多回 1000 行，按页取全，不能悄悄少几节课 */
  async function all<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    for (;;) { const page = await rest<T>(`${path}&limit=1000&offset=${out.length}`); out.push(...page); if (page.length < 1000) return out; }
  }
  const chunks = async <T>(ids: string[], path: (part: string) => string): Promise<T[]> => {
    const out: T[] = [];
    for (let i = 0; i < ids.length; i += 80) out.push(...(await all<T>(path(encodeURIComponent(list(ids.slice(i, i + 80)))))));
    return out;
  };
  const cols = "select=id,kind,title,starts_at,ends_at,place,seats,series_id,rev&order=starts_at.asc,id.asc";
  const kv = async <T,>(key: string, empty: T) => (await rest<{ value: T }>(`sched_kv?select=value&key=${eq(key)}`))[0]?.value ?? empty;
  const put = async (key: string, value: unknown) => { await rest("sched_kv", { ...body([{ key, value, updated_at: new Date().toISOString() }]), headers: upsert }); };
  return {
    between: async (from, to) => (await all<EntryRow>(`sched_entries?${cols}&starts_at=lt.${iso(to)}&ends_at=gt.${iso(from)}`)).map(toEntry),
    byIds: async (ids) => (await chunks<EntryRow>(ids, (p) => `sched_entries?${cols}&id=in.(${p})`)).map(toEntry),
    async byRids(rids) {
      const rows = await chunks<EntryRow>(rids, (p) => `sched_entries?${cols}&rids=ov.{${p}}`);
      return [...new Map(rows.map((r) => [r.id, toEntry(r)])).values()];
    },
    commit: async (c: Commit) => (await rest<boolean>("rpc/sched_commit", body({ c })))[0] === true,
    op: async (id) => (await rest<OpRow>(`sched_ops?select=id,state,actor,result&id=${eq(id)}`))[0] ?? null,
    startOp: async (op) => { await rest("sched_ops", { ...body([op]), headers: { prefer: "return=minimal,resolution=ignore-duplicates" } }); },
    logs: async (limit) => (await rest<LogRowDb>(`sched_logs?order=at.desc,id.desc&limit=${limit}`)).map(toLog),
    logById: async (id) => (await rest<LogRowDb>(`sched_logs?id=${eq(id)}`)).map(toLog)[0] ?? null,
    plans: async (month) => (await all<{ data: Plan }>(`sched_plans?select=data&order=id.asc&month=${eq(month)}`)).map((r) => r.data),
    plan: async (id) => (await rest<{ data: Plan }>(`sched_plans?select=data&id=${eq(id)}`))[0]?.data ?? null,
    async savePlan(p) {
      const row = { id: p.id, student_id: p.studentId, month: p.month, status: p.status, rev: p.rev, data: p, updated_at: new Date().toISOString() };
      if (p.rev > 1) return (await rest(`sched_plans?id=${eq(p.id)}&rev=${eq(p.rev - 1)}`, { method: "PATCH", body: JSON.stringify(row) })).length === 1;
      // 同一位学生同一个月只能有一份：撞上唯一约束时不插入，返回 0 行
      return (await rest("sched_plans?on_conflict=student_id,month", { ...body([row]), headers: { prefer: "return=representation,resolution=ignore-duplicates" } })).length === 1;
    },
    dropPlan: async (id, rev) => (await rest(`sched_plans?id=${eq(id)}&rev=${eq(rev)}`, { method: "DELETE" })).length === 1,
    requests: async () => (await rest<{ data: ChangeRequest }>("sched_requests?select=data&order=created_at.desc&limit=300")).map((r) => r.data),
    addRequest: async (r) => { await rest("sched_requests", body([{ id: r.id, entry_id: r.entryId, person_id: r.personId, status: r.status, created_at: new Date(r.createdAt).toISOString(), data: r }])); },
    async closeRequest(id, patch) {
      const cur = (await rest<{ data: ChangeRequest }>(`sched_requests?select=data&id=${eq(id)}&status=eq.open`))[0]?.data;
      return !!cur && (await rest(`sched_requests?id=${eq(id)}&status=eq.open`, { method: "PATCH", body: JSON.stringify({ status: patch.status, data: { ...cur, ...patch } }) })).length === 1;
    },
    async reopenRequest(id) {
      const cur = (await rest<{ data: ChangeRequest }>(`sched_requests?select=data&id=${eq(id)}&status=in.(done,rejected)`))[0]?.data;
      if (!cur || (await rest(`sched_requests?select=id&entry_id=${eq(cur.entryId)}&person_id=${eq(cur.personId)}&status=eq.open`)).length) return false;
      return (await rest(`sched_requests?id=${eq(id)}&status=in.(done,rejected)`, { method: "PATCH", body: JSON.stringify({ status: "open", data: { ...cur, status: "open", reply: "", result: "", logs: [] } }) })).length === 1;
    },
    people: () => kv<Person[]>("people", []), savePeople: (p) => put("people", p),
    accounts: async () => (await all<{ data: Account }>("sched_accounts?select=data&order=id.asc")).map((r) => r.data),
    saveAccount: async (a) => { await rest("sched_accounts", { ...body([{ id: a.id, feishu_uid: a.feishuUid, data: a, updated_at: new Date().toISOString() }]), headers: upsert }); },
    settings: async () => ({ ...defaultSettings(), ...(await kv<Partial<Settings>>("settings", {})) }), saveSettings: (s) => put("settings", s),
  };
}

/** 快照放云存储：看课表的人只读文件，不碰数据库 */
export function createSnap(origin: string, key: string, bucket: string, fetchImpl: typeof fetch = fetch): Snap {
  const auth = { authorization: `Bearer ${key}` };
  const name = (k: string) => `${k.replace(/[^\w-]/g, "_")}.json`;
  return {
    async get(k) {
      const r = await fetchImpl(`${origin}/object/authenticated/${bucket}/${name(k)}`, { headers: auth });
      if (r.status === 404 || r.status === 400) return null;
      if (!r.ok) throw new Error(`读快照失败：${r.status}`);
      return ((await r.json()) as { v: unknown }).v;
    },
    async put(k, v) {
      const r = await fetchImpl(`${origin}/object/${bucket}/${name(k)}`, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ v }) });
      if (!r.ok) throw new Error(`写快照失败：${r.status} ${(await r.text()).slice(0, 120)}`);
    },
  };
}
