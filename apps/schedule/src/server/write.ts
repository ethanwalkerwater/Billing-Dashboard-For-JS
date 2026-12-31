import { teachersOf } from "../domain/types";
import { DAY, dayLabel, monthKey, monthRange, span } from "../domain/time";
import { findConflicts } from "../domain/conflict";
import type { Conflict } from "../domain/conflict";
import { assemble, readRow, reconcile, rowsOf, sameEntry, writeRow } from "../domain/feishu";
import type { Row, RowDiff } from "../domain/feishu";
import type { Change, Entry, LogRow, Plan, Seat } from "../domain/types";
import { fail } from "./ports";
import type { Deps, Settings } from "./ports";

const describe = (e: Entry) => `${e.title}，${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)}`;
function summary(before: Entry | null, after: Entry | null): string {
  if (!before) return `新建 ${describe(after!)}`;
  if (!after) return `删除 ${describe(before)}`;
  if (before.startsAt !== after.startsAt || before.endsAt !== after.endsAt) return `${before.title} 从 ${dayLabel(before.startsAt)} ${span(before.startsAt, before.endsAt)} 改到 ${dayLabel(after.startsAt)} ${span(after.startsAt, after.endsAt)}`;
  const cancelled = after.seats.filter((s, i) => s.cancel && s.cancel !== before.seats[i]?.cancel);
  if (cancelled.length) return `取消 ${describe(after)}`;
  return `修改 ${describe(after)}`;
}

/** logs 给「撤回」用：一次改了几个，就一起撤 */
export interface Applied { entries: Entry[]; logs: string[] }
export interface ApplyOptions { requestId: string; via: LogRow["via"]; allowWarn?: boolean; plan?: (made: Entry[]) => Plan }

/**
 * 改正式课表的唯一入口。顺序：查版本和撞课 → 确认飞书没被人改过 → 写飞书 → 一个事务落库。
 * 飞书是并行期的真源：中途断了，用同一个 requestId 重发会接着做；不重发，下次同步会把飞书的样子拉回来。
 */
export async function apply(deps: Deps, actor: string, changes: Change[], opt: ApplyOptions): Promise<Applied> {
  const { store, feishu } = deps;
  if (!changes.length || changes.length > 60) fail(400, "一次改 1 到 60 处");
  if (!/^[\w-]{8,64}$/.test(opt.requestId)) fail(400, "缺少这次保存的编号");
  const op = await store.op(opt.requestId);
  if (op?.state === "done") return op.result as Applied;
  const { phase } = await store.settings();

  if (phase < (opt.via === "plan" ? 2 : opt.via === "undo" ? 2 : 3)) fail(409, "当前阶段不允许改动正式课表");
  const ids = changes.flatMap((c) => (c.op === "create" ? [] : [c.id]));
  if (new Set(ids).size !== ids.length) fail(400, "同一个日程只能改一次");
  const before = new Map((await store.byIds(ids)).map((e) => [e.id, e]));
  for (const c of changes) if (c.op !== "create" && before.get(c.id)?.rev !== c.rev) fail(409, "这个日程刚被别人改过，已换成最新的，请看过再改", { stale: true });

  const after: Entry[] = changes.flatMap((c, i) => {
    if (c.op === "remove") return [];
    const { id: _i, ...e } = c.entry;
    if (!(e.endsAt > e.startsAt) || e.endsAt - e.startsAt > 14 * DAY) fail(400, "下课时间要晚于上课时间");
    if (!e.title.trim()) fail(400, "请填写课程或会议名称");
    if (!e.seats.length || !e.seats.some((s) => s.teachers.length || s.students.length)) fail(400, "请至少选一位老师或学生");
    return [{ ...e, id: c.op === "update" ? c.id : `e_${opt.requestId}_${i}`, rev: c.op === "update" ? c.rev + 1 : 1 }];
  });
  for (const c of changes) {
    const old = c.op === "remove" ? before.get(c.id)! : null;
    // 上过的课挂着录音、报告和账单，只能取消不能删
    if (old && old.startsAt < deps.now()) fail(400, "已经开始或上过的日程不能删除，请改为取消");
  }

  const times = [...after, ...before.values()];
  const from = Math.min(...times.map((e) => e.startsAt)) - DAY, to = Math.max(...times.map((e) => e.endsAt)) + DAY;
  const gone = new Set(ids);
  const rest = (await store.between(from, to)).filter((e) => !gone.has(e.id));
  const conflicts: Conflict[] = [];
  for (const e of after) {
    const old = before.get(e.id);
    // 时间和人都没动（只改了备注、单价、取消），不因为原来就有的撞课拦下
    const moved = !old || old.startsAt !== e.startsAt || old.endsAt !== e.endsAt || old.place !== e.place || JSON.stringify(old.seats.map((s) => [s.teachers, s.students, !!s.cancel])) !== JSON.stringify(e.seats.map((s) => [s.teachers, s.students, !!s.cancel]));
    if (moved) conflicts.push(...findConflicts(e, [...rest, ...after]));
  }
  // 撤回一律放行：回到原来的样子，原来就撞着的照旧标成撞课
  if (opt.via !== "undo" && conflicts.some((c) => c.level === "stop")) fail(409, "时间撞上了，没有保存", { conflicts });
  if (conflicts.length && !opt.allowWarn) fail(409, "有需要留意的地方", { conflicts, confirm: true });

  const creates: { entry: Entry; seat: Seat }[] = [];
  const updates: { rid: string; fields: Record<string, unknown> }[] = [];
  const removes: string[] = [];
  for (const e of after) {
    const old = before.get(e.id);
    const olds = new Map(old?.seats.map((s) => [s.rid, s]));
    for (const seat of e.seats) {
      const was = seat.rid ? olds.get(seat.rid) : undefined;
      if (seat.rid && !was) fail(400, "席位对不上，请刷新后再改");
      if (!was) { creates.push({ entry: e, seat }); continue; }
      const a = writeRow(old!, was), b = writeRow(e, seat);
      const fields = Object.fromEntries(Object.entries(b).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(a[k])));
      if (Object.keys(fields).length) updates.push({ rid: seat.rid!, fields });
    }
    const kept = new Set(e.seats.map((s) => s.rid));
    for (const s of old?.seats ?? []) if (s.rid && !kept.has(s.rid)) removes.push(s.rid);
  }
  for (const c of changes) if (c.op === "remove") for (const s of before.get(c.id)!.seats) if (s.rid) removes.push(s.rid);

  if (phase === 4) {
    for (const c of creates) c.seat.rid = `js${deps.newId()}`;
  } else {
    // 上次写到一半的，飞书已经是半新的样子，不再比
    if (!op) {
      const touched = [...updates.map((u) => u.rid), ...removes];
      const live = touched.length ? new Map((await feishu.get(touched)).map((r) => [r.record_id, readRow(r)])) : new Map<string, Row | null>();
      const known = [...before.values()].flatMap(rowsOf).filter((r) => touched.includes(r.rid));
      const drift = known.some((r) => { const now = live.get(r.rid); return !now || JSON.stringify(writeRow(now, now)) !== JSON.stringify(writeRow(r, r)); });
      if (drift) {
        await absorb(deps, touched);
        fail(409, "这个日程刚在飞书里被改过，已换成飞书的最新内容，请看过再改", { stale: true });
      }
      await store.startOp({ id: opt.requestId, state: "pending", actor, result: null });
    }
    if (creates.length) {
      const rids = await feishu.create(creates.map((c) => writeRow(c.entry, c.seat)), opt.requestId);
      creates.forEach((c, i) => { c.seat.rid = rids[i]; });
    }
    if (updates.length) await feishu.update(updates);
    if (removes.length) await feishu.remove(removes);
  }

  const logs: LogRow[] = [
    ...after.map((e) => ({ before: before.get(e.id) ?? null, after: e as Entry | null })),
    ...changes.filter((c) => c.op === "remove").map((c) => ({ before: before.get((c as { id: string }).id)!, after: null })),
  ].map((x) => ({ id: deps.newId(), at: deps.now(), actor, via: opt.via, summary: summary(x.before, x.after), entryId: (x.after ?? x.before)!.id, ...x }));
  const result: Applied = { entries: after, logs: logs.map((l) => l.id) };
  const ok = await store.commit({
    upserts: after, removes: changes.flatMap((c) => (c.op === "remove" ? [{ id: c.id, rev: c.rev }] : [])), logs,
    op: { id: opt.requestId, state: "done", actor, result }, plan: opt.plan?.(after),
  });
  if (!ok) {
    // 飞书已经写了、落库时版本变了：以飞书为准拉回来
    await absorb(deps, [...creates.map((c) => c.seat.rid!), ...updates.map((u) => u.rid), ...removes]);
    fail(409, "保存时有人同时改了这个日程，已换成最新的，请核对", { stale: true });
  }
  await refreshMonths(deps, times);
  return result;
}

/** 飞书里这几行变了（事件通知，或写入前发现被改过）：只重拼它们前后两天，不重读整月 */
export async function absorb(deps: Deps, rids: string[]): Promise<number> {
  const fresh = (await deps.feishu.get(rids)).map(readRow).filter((r): r is Row => r !== null);
  const owners = await deps.store.byRids(rids);
  const near = fresh.length ? await deps.store.between(Math.min(...fresh.map((r) => r.startsAt)), Math.max(...fresh.map((r) => r.endsAt))) : [];
  const existing = [...new Map([...owners, ...near].map((e) => [e.id, e])).values()];
  const changed = new Set(rids);
  return settle(deps, [...existing.flatMap(rowsOf).filter((r) => !changed.has(r.rid)), ...fresh], existing);
}

/** 整月从飞书拉一遍，教务点「同步」或第一次打开那个月时用 */
export async function pullMonth(deps: Deps, month: string): Promise<number> {
  const [from, to] = monthRange(month);
  const rows = (await deps.feishu.pull(from, to)).map(readRow).filter((r): r is Row => r !== null);
  const seen = new Set(rows.map((r) => r.rid));
  const existing = new Map((await deps.store.between(from, to)).filter((e) => monthKey(e.startsAt) === month).map((e) => [e.id, e]));
  const missing = [...existing.values()].flatMap((e) => e.seats.map((s) => s.rid!)).filter((r) => r && !seen.has(r));
  // 这个月里不见了的行：可能挪去了别的月份，也可能删了
  const moved = missing.length ? (await deps.feishu.get(missing)).map(readRow).filter((r): r is Row => r !== null) : [];
  for (const e of await deps.store.byRids([...seen])) existing.set(e.id, e);
  const mine = new Set([...seen, ...missing]);
  const others = [...existing.values()].flatMap(rowsOf).filter((r) => !mine.has(r.rid));
  const n = await settle(deps, [...rows, ...moved, ...others], [...existing.values()]);
  const s = await deps.store.settings();
  await deps.store.saveSettings({ ...s, syncedAt: { ...s.syncedAt, [month]: deps.now() } });
  await deps.snap.put("core", null);
  return n;
}

async function settle(deps: Deps, rows: Row[], existing: Entry[]): Promise<number> {
  const old = new Map(existing.map((e) => [e.id, e]));
  const next = assemble(rows, existing);
  const upserts = next.filter((e) => !old.has(e.id) || !sameEntry(old.get(e.id)!, e));
  const keep = new Set(next.map((e) => e.id));
  const removes = existing.filter((e) => !keep.has(e.id)).map((e) => ({ id: e.id, rev: e.rev }));
  if (!upserts.length && !removes.length) return 0;
  // 第一次导入不逐条记日志，之后飞书里的手工改动才留痕
  const logs: LogRow[] = [
    ...upserts.filter((e) => old.has(e.id)).map((e) => ({ before: old.get(e.id)!, after: e as Entry | null })),
    ...removes.map((r) => ({ before: old.get(r.id)!, after: null })),
  ].map((x) => ({ id: deps.newId(), at: deps.now(), actor: "飞书", via: "feishu", summary: summary(x.before, x.after), entryId: x.before.id, ...x }));
  if (!(await deps.store.commit({ upserts, removes, logs }))) fail(409, "同步时有人在改课表，请再同步一次");
  await refreshMonths(deps, [...upserts, ...existing]);
  return upserts.length + removes.length;
}

export async function refreshMonths(deps: Deps, entries: Pick<Entry, "startsAt">[]) {
  const months = new Set(entries.map((e) => monthKey(e.startsAt)));
  const settings = await deps.store.settings();
  if ([...months].some(m => settings.checks[m])) {
    const checks = { ...settings.checks };
    for (const m of months) delete checks[m];
    await deps.store.saveSettings({ ...settings, checks });
    await deps.snap.put("core", null);
  }
  for (const month of months) await deps.snap.put(`m:${month}`, await loadMonth(deps, month));
}
export async function loadMonth(deps: Deps, month: string): Promise<Entry[]> {
  const [from, to] = monthRange(month);
  return (await deps.store.between(from, to)).filter((e) => monthKey(e.startsAt) === month).sort((a, b) => a.startsAt - b.startsAt || a.id.localeCompare(b.id));
}

/** 名单从飞书重读。课表里有课、「老师信息」里却没登记的老师也补进来，不然选人时找不到 */
export async function syncPeople(deps: Deps): Promise<number> {
  const people = await deps.feishu.people();
  if (!people.length) fail(502, "飞书没有返回名单，没有更新");
  const known = new Set(people.map((p) => p.id));
  const used = new Set((await deps.store.between(deps.now() - 30 * DAY, deps.now() + 60 * DAY)).flatMap(teachersOf));
  for (const id of used) if (!known.has(id)) people.push({ id, role: "teacher", name: id, active: true });
  await deps.store.savePeople(people);
  await deps.snap.put("core", null);
  return people.length;
}

/** 并行对账：只比不改 */
export async function checkMonth(deps: Deps, month: string): Promise<{ rows: number; unreadable: number; diffs: RowDiff[] }> {
  const [from, to] = monthRange(month);
  const raw = await deps.feishu.pull(from, to);
  const rows = raw.map(readRow).filter((r): r is Row => r !== null);
  const diffs = reconcile(rows, await loadMonth(deps, month));
  const s = await deps.store.settings();
  const next: Settings = { ...s, checks: { ...s.checks, [month]: { at: deps.now(), rows: raw.length, diffs: diffs.length, unreadable: raw.length - rows.length } } };
  await deps.store.saveSettings(next);
  await deps.snap.put("core", null);
  return { rows: raw.length, unreadable: raw.length - rows.length, diffs };
}
