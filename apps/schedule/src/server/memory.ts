import type { FeishuRow } from "../domain/feishu";
import type { ChangeRequest, Entry, LogRow, Person, Plan } from "../domain/types";
import type { Account, Commit, Feishu, OpRow, Settings, Snap, Store } from "./ports";

const copy = <T>(v: T): T => structuredClone(v);
export const defaultSettings = (): Settings => ({ phase: 1, aiAuto: false, syncedAt: {}, checked: null, moved: [], rests: [] });

/** 内存版数据库：测试和本地演示用，规则和迁移里的 schedule_commit 一致 */
export class MemoryStore implements Store {
  entries = new Map<string, Entry>(); ops = new Map<string, OpRow>(); log: LogRow[] = []; planRows = new Map<string, Plan>();
  reqs: ChangeRequest[] = []; persons: Person[] = []; accs = new Map<string, Account>(); set = defaultSettings();
  reads = 0;
  async between(from: number, to: number) { this.reads++; return copy([...this.entries.values()].filter((e) => e.startsAt < to && e.endsAt > from)); }
  async byIds(ids: string[]) { return copy(ids.flatMap((i) => this.entries.get(i) ?? [])); }
  async byRids(rids: string[]) { const want = new Set(rids); return copy([...this.entries.values()].filter((e) => e.seats.some((s) => s.rid && want.has(s.rid)))); }
  async commit(c: Commit) {
    const cur = (id: string) => this.entries.get(id)?.rev ?? 0;
    if (c.upserts.some((e) => cur(e.id) !== e.rev - 1) || c.removes.some((r) => cur(r.id) !== r.rev)) return false;
    if (c.plan && this.planRows.get(c.plan.id)?.rev !== c.plan.rev - 1) return false;
    for (const e of c.upserts) this.entries.set(e.id, copy(e));
    for (const r of c.removes) this.entries.delete(r.id);
    this.log.push(...copy(c.logs));
    if (c.op) this.ops.set(c.op.id, copy(c.op));
    if (c.plan) this.planRows.set(c.plan.id, copy(c.plan));
    return true;
  }
  async op(id: string) { return copy(this.ops.get(id) ?? null); }
  async startOp(op: OpRow) { this.ops.set(op.id, copy(op)); }
  async logs(limit: number) { return copy(this.log.slice(-limit).reverse()); }
  async logById(id: string) { return copy(this.log.find((l) => l.id === id) ?? null); }
  async plans(month: string) { return copy([...this.planRows.values()].filter((p) => p.month === month)); }
  async plan(id: string) { return copy(this.planRows.get(id) ?? null); }
  async savePlan(p: Plan) {
    if ((this.planRows.get(p.id)?.rev ?? 0) !== p.rev - 1) return false;
    if (p.rev === 1 && [...this.planRows.values()].some((x) => x.studentId === p.studentId && x.month === p.month)) return false;
    this.planRows.set(p.id, copy(p)); return true;
  }
  async dropPlan(id: string, rev: number) { return this.planRows.get(id)?.rev === rev && this.planRows.delete(id); }
  async requests() { return copy([...this.reqs].reverse()); }
  async addRequest(r: ChangeRequest) { this.reqs.push(copy(r)); }
  async closeRequest(id: string, patch: Pick<ChangeRequest, "status" | "reply" | "result">) { const r = this.reqs.find((x) => x.id === id && x.status === "open"); if (r) Object.assign(r, patch); return !!r; }
  async reopenRequest(id: string) { const r = this.reqs.find((x) => x.id === id && (x.status === "done" || x.status === "rejected")); if (!r || this.reqs.some((x) => x.status === "open" && x.entryId === r.entryId && x.personId === r.personId)) return false; Object.assign(r, { status: "open", reply: "", result: "", logs: [] }); return true; }
  async people() { return copy(this.persons); }
  async savePeople(p: Person[]) { this.persons = copy(p); }
  async accounts() { return copy([...this.accs.values()]); }
  async saveAccount(a: Account) { this.accs.set(a.id, copy(a)); }
  async settings() { return copy(this.set); }
  async saveSettings(s: Settings) { this.set = copy(s); }
}

export class MemorySnap implements Snap {
  data = new Map<string, string>();
  async get(k: string) { const v = this.data.get(k); return v === undefined ? null : JSON.parse(v); }
  async put(k: string, v: unknown) { if (v === null) this.data.delete(k); else this.data.set(k, JSON.stringify(v)); }
}

/** 假飞书：和真表一样按 record_id 存行，create 按 token 去重；fail 用来演断网 */
export class FakeFeishu implements Feishu {
  rows = new Map<string, Record<string, unknown>>(); made = new Map<string, string[]>(); roster: Person[] = []; n = 0; writes = 0;
  failOn: "create" | "update" | "remove" | null = null;
  private trip(step: string) { if (this.failOn === step) { this.failOn = null; throw new Error("飞书接口超时"); } this.writes++; }
  private out = ([record_id, fields]: [string, Record<string, unknown>]): FeishuRow => ({ record_id, fields: copy(fields) });
  async pull(from: number, to: number) { return [...this.rows].filter(([, f]) => Number(f["上课时间"]) >= from && Number(f["上课时间"]) < to).map(this.out); }
  async get(rids: string[]) { return rids.flatMap((r) => (this.rows.has(r) ? [this.out([r, this.rows.get(r)!])] : [])); }
  async create(fields: Record<string, unknown>[], token: string) {
    this.trip("create");
    if (!this.made.has(token)) this.made.set(token, fields.map((f) => { const id = `rec${String(++this.n).padStart(6, "0")}`; this.rows.set(id, copy(f)); return id; }));
    return this.made.get(token)!;
  }
  async update(rows: { rid: string; fields: Record<string, unknown> }[]) { this.trip("update"); for (const r of rows) this.rows.set(r.rid, { ...this.rows.get(r.rid), ...copy(r.fields) }); }
  async remove(rids: string[]) { this.trip("remove"); for (const r of rids) this.rows.delete(r); }
  async people() { return copy(this.roster); }
}
