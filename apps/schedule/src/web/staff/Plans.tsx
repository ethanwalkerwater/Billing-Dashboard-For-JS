import { Check, CircleAlert, CircleDashed, Clock, Plus, Send, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { checkPlan } from "@/domain/plan";
import { DAY, WEEKDAYS, addMonths, at, clock, dateKey, dayLabel, monthKey, monthRange, span, toMinutes, weekStart, weekday } from "@/domain/time";
import { KINDS, PLACES, PLAN_STATUS } from "@/domain/types";
import type { PlanItem, PlanStatus } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import type { PlanRow } from "../client";
import { ConflictMark, Failed, Glyph, PeoplePicker, Skeleton, SureButton, useToast } from "../ui";
import { useEntries } from "./Board";
import { conflictText, useStaff } from "./model";

const ICON: Record<PlanStatus, typeof Check> = { draft: CircleDashed, sent: Clock, changes: CircleAlert, confirmed: Check, published: Check };
const ORDER: PlanStatus[] = ["changes", "confirmed", "sent", "draft", "published"];
export const PlanBadge = ({ status }: { status: PlanStatus }) => { const I = ICON[status]; return <span className={`mark p-${status}`}><I size={12} strokeWidth={2.4} />{PLAN_STATUS[status]}</span>; };

/** 改了没保存的草稿：切去看别的学生、别的页面，回来还在 */
const unsaved = new Map<string, PlanItem[]>();
const keyOf = (p: PlanRow) => `${p.id}-${p.rev}`;
addEventListener("beforeunload", (e) => { if (unsaved.size) e.preventDefault(); });

/** 下个月的课单独放着：起草、发给家长、改、确认之后才进正式课表 */
export function Plans() {
  const { people, name, now, me } = useStaff();
  const toast = useToast();
  const [month, setMonth] = useState(addMonths(monthKey(now), 1));
  const { data, error, reload } = useGet<{ plans: PlanRow[] }>(`/plans?month=${month}`);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const kids = useMemo(() => people.filter((p) => p.role === "student" && p.active), [people]);
  // 进来时排一次，之后保存、发送都不换位置，正在看的那位不会跳走
  const seat = useRef<{ month: string; ids: string[] }>({ month: "", ids: [] });
  const plans = useMemo(() => {
    const list = [...(data?.plans ?? [])].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || (b.repliedAt ?? 0) - (a.repliedAt ?? 0));
    const kept = seat.current.month === month ? seat.current.ids : [];
    const at = (id: string) => { const i = kept.indexOf(id); return i < 0 ? kept.length : i; };
    list.sort((a, b) => at(a.id) - at(b.id));
    if (list.length) seat.current = { month, ids: list.map((p) => p.id) };
    return list;
  }, [data, month]);
  const cur = plans.find((p) => p.id === open);
  useEffect(() => { if (!cur && plans.length) setOpen(plans[0].id); }, [cur, plans]);
  const [, redraw] = useState(0);
  const without = kids.filter((k) => !plans.some((p) => p.studentId === k.id));
  const m = Number(month.slice(5));

  const run = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    try { toast({ text: await fn() }); } catch (e) { toast({ text: (e as Error).message, bad: true }); }
    setBusy(""); invalidate("/plans"); 
  };
  const draftAll = () => run("draft", async () => { const r = await call<{ made: number; skipped: string[] }>("POST", "/plans/draft", { month, students: without.map((k) => k.id) }); return r.made ? `起草了 ${r.made} 份${r.skipped.length ? `，${r.skipped.length} 位学生没有固定的上课规律` : ""}` : "剩下的学生都没有固定的上课规律，请单独加"; });
  const ready = plans.filter((p) => p.status === "confirmed" && !Object.values(p.conflicts).flat().some((c) => c.level === "stop"));
  const publishAll = () => run("publish", async () => {
    let done = 0; const left: string[] = [];
    // 一份一份发：前一份占了的时间，后一份才查得到
    for (const p of ready) try { await call("POST", "/plans/publish", { id: p.id, rev: p.rev, requestId: `pub-${p.id}-${p.rev}` }); done++; } catch { left.push(name(p.studentId)); }
    invalidate("/entries");
    return left.length ? `${done} 份进了课表，${left.join("、")}没成，请单独看` : `${done} 份进了课表`;
  });

  return (
    <section className="plans">
      <div className="bar">
        <h1>{m} 月排课</h1>
        <select className="btn sm" aria-label="月份" value={month} onChange={(e) => { setMonth(e.target.value); setOpen(null); }}>{[0, 1, 2].map((i) => { const k = addMonths(monthKey(now), i); return <option key={k} value={k}>{Number(k.slice(5))} 月</option>; })}</select>
        <div className="grow" />
        {without.length > 0 && data && <button className="btn" disabled={!!busy} onClick={draftAll}>{busy === "draft" ? "正在起草" : `给其余 ${without.length} 位起草`}</button>}
        {ready.length > 0 && <button className="btn primary" disabled={!!busy || me.phase < 2} onClick={publishAll}>{busy === "publish" ? "正在写入" : `发布已确认的 ${ready.length} 份`}</button>}
      </div>
      {!data ? error ? <Failed text={error} retry={reload} /> : <Skeleton /> : !plans.length ? <div className="empty"><p>{m} 月还没有排课草稿</p><button className="btn primary" disabled={!!busy} onClick={draftAll}>按最近四周的规律起草</button></div> : (
        <div className="split">
          <ul className="plan-list">{plans.map((p) => { const bad = Object.values(p.conflicts).flat().filter((c) => c.level === "stop").length; return (
            <li key={p.id}><button aria-current={p.id === cur?.id} onClick={() => setOpen(p.id)}><b>{name(p.studentId)}</b><span className="n">{p.items.length} 节</span>{unsaved.has(keyOf(p)) ? <span className="mark">没保存</span> : <PlanBadge status={p.status} />}{bad > 0 && <ConflictMark />}</button></li>); })}</ul>
          {cur && <PlanDetail key={keyOf(cur)} plan={cur} all={plans} busy={busy} run={run} touched={() => redraw((n) => n + 1)} />}
        </div>)}
    </section>
  );
}

function PlanDetail({ plan, all, busy, run, touched }: { all: PlanRow[]; touched: () => void; plan: PlanRow; busy: string; run: (k: string, fn: () => Promise<string>) => Promise<void> }) {
  const { name, people, now, me } = useStaff();
  const [items, set] = useState<PlanItem[]>(unsaved.get(keyOf(plan)) ?? plan.items);
  const setItems = (next: PlanItem[]) => { const same = JSON.stringify(next) === JSON.stringify(plan.items); if (same) unsaved.delete(keyOf(plan)); else unsaved.set(keyOf(plan), next); set(next); touched(); };
  const [note, setNote] = useState(plan.note);
  const [edit, setEdit] = useState<string | null>(null);
  const [warn, setWarn] = useState(false);
  const dirty = JSON.stringify(items) !== JSON.stringify(plan.items);
  const [from, to] = monthRange(plan.month);
  const weeks: number[] = [];
  for (let w = weekStart(from); w < to; w += 7 * DAY) weeks.push(w);
  const locked = plan.status === "published";
  // 边改边查，不等保存
  const live = useEntries(from, to);
  const conflicts = useMemo(() => (live.entries ? Object.fromEntries(checkPlan({ ...plan, items }, live.entries, all)) : plan.conflicts), [items, live.entries, plan, all]);
  const stop = Object.values(conflicts).flat().some((c) => c.level === "stop");
  const cal = useRef<HTMLDivElement>(null);
  // 编辑条贴在底边，选中的那节要让到它上面
  useEffect(() => { if (edit) requestAnimationFrame(() => { const el = cal.current?.querySelector("[aria-current=true]"), bar = document.querySelector(".slot-edit"); if (!el || !bar) return; const over = el.getBoundingClientRect().bottom + 16 - bar.getBoundingClientRect().top; if (over > 0) scrollBy({ top: over, behavior: "smooth" }); }); }, [edit]);
  const staff = people.filter((p) => p.role === "teacher");
  const patch = (id: string, p: Partial<PlanItem>) => setItems(items.map((i) => (i.id === id ? { ...i, ...p } : i)).sort((a, b) => a.startsAt - b.startsAt));
  const add = () => { const base = items[items.length - 1]; const id = requestId(); const s = Math.max(base ? base.startsAt + 7 * DAY : from + 5 * DAY + 10 * 3600e3, now); const startsAt = s < to ? s : from + 5 * DAY + 10 * 3600e3; setItems([...items, { ...(base ?? { kind: "one", title: "", place: PLACES[0], teachers: [], types: [], method: "1v1", price: "" }), id, startsAt, endsAt: startsAt + (base ? base.endsAt - base.startsAt : 2 * 3600e3), reply: null, entryId: null }].sort((a, b) => a.startsAt - b.startsAt)); setEdit(id); };
  const body = { id: plan.id, rev: plan.rev };
  const save = () => run("save", async () => { await call("PUT", "/plans", { ...body, items, note }); unsaved.delete(keyOf(plan)); return "已保存"; });
  const send = () => run("send", async () => { await call("POST", "/plans/send", { ...body, note }); return `已发给${name(plan.studentId)}的家长`; });
  const publish = () => run("publish", async () => {
    try { await call("POST", "/plans/publish", { ...body, requestId: `pub-${plan.id}-${plan.rev}`, allowWarn: warn }); } catch (e) { if (e instanceof ApiError && e.extra.confirm) setWarn(true); throw e; }
    invalidate("/entries"); return `${plan.items.length} 节课进了课表`;
  });
  const drop = () => run("drop", async () => { await call("POST", "/plans/drop", body); return "草稿已删除"; });

  return (
    <div className="plan">
      <header><h2>{name(plan.studentId)}</h2><PlanBadge status={plan.status} /><div className="grow" />
        {dirty ? <><button className="btn sm" onClick={() => { setItems(plan.items); setEdit(null); }}>放弃修改</button><button className="btn sm primary" disabled={!!busy || items.some((x) => !x.title || !x.teachers.length)} onClick={save}>保存</button></> : !locked && <>
          <button className="btn sm" onClick={add}><Plus size={14} />加一节</button>
          {(plan.status === "draft" || plan.status === "sent") && <SureButton className="btn sm ghost" label="删除草稿" sure={plan.status === "sent" ? "家长已经看到了，仍然删除" : "确定删除"} disabled={!!busy} onSure={drop}><Trash2 size={15} /></SureButton>}
          {(plan.status === "sent" || plan.status === "changes") && <SureButton sure="家长还没同意，仍然发布" disabled={!!busy || stop || me.phase < 2} onSure={publish}>发布到课表</SureButton>}
          {(plan.status === "draft" || plan.status === "changes") && <button className="btn sm primary" disabled={!!busy || stop || !items.length} onClick={send}><Send size={14} />{plan.status === "changes" ? "回复并再发一次" : "发给家长"}</button>}
          {plan.status === "confirmed" && <button className="btn sm primary" disabled={!!busy || stop || me.phase < 2} onClick={publish}>{warn ? "知道了，仍然发布" : "发布到课表"}</button>}</>}
      </header>
      {plan.message && <blockquote>{plan.message}</blockquote>}
      {stop && !locked && <p className="why">有课撞上了，改好才能发给家长</p>}
      {(plan.status === "draft" || plan.status === "changes") && <input className="note" value={note} onChange={(e) => setNote(e.target.value)} placeholder={plan.status === "changes" ? "回家长一句" : "给家长带一句话"} aria-label="给家长的话" />}
      <div className="plan-cal" ref={cal}><div className="mo-head">{WEEKDAYS.map((w) => <span key={w}>{w}</span>)}</div>
        {weeks.map((w) => <div className="plan-week" key={w}>{WEEKDAYS.map((_, i) => { const d = w + i * DAY, out = d < from || d >= to; return (
          <div key={d} className={`plan-day${out ? " out" : ""}`}><b>{Number(dateKey(d).slice(8))}</b>{!out && items.filter((x) => dateKey(x.startsAt) === dateKey(d)).map((x) => { const cs = conflicts[x.id] ?? []; const no = x.reply && !x.reply.ok; return (
            <button key={x.id} disabled={locked} aria-current={edit === x.id} className={`slot k-${x.kind}${no ? " no" : ""}${cs.some((c) => c.level === "stop") ? " clash" : ""}`} onClick={() => setEdit(edit === x.id ? null : x.id)}><span><Glyph kind={x.kind} /><time>{clock(x.startsAt)}</time></span><b>{x.title || "选科目"}</b>{no && <em>{x.reply!.note || "想换时间"}</em>}</button>); })}</div>); })}</div>)}
      </div>
      {items.filter((x) => x.id === edit).map((x) => { const cs = conflicts[x.id] ?? []; const set = (day: string, a: string, len = x.endsAt - x.startsAt) => { const s = at(day, a); if (Number.isFinite(s)) patch(x.id, { startsAt: s, endsAt: s + len }); }; return (
        <div className="slot-edit" key={x.id}>
          <label className="field"><span>科目</span><input value={x.title} onChange={(e) => patch(x.id, { title: e.target.value, types: [e.target.value] })} /></label>
          <div className="field"><span>老师</span><PeoplePicker people={staff} value={x.teachers} onChange={(v) => patch(x.id, { teachers: v })} label="老师" placeholder="老师" /></div>
          <label className="field"><span>日期</span><input type="date" min={dateKey(from)} max={dateKey(to - DAY)} value={dateKey(x.startsAt)} onChange={(e) => e.target.value && set(e.target.value, clock(x.startsAt))} /></label>
          <label className="field"><span>开始</span><input type="time" step={900} value={clock(x.startsAt)} onChange={(e) => e.target.value && set(dateKey(x.startsAt), e.target.value)} /></label>
          <label className="field"><span>结束</span><input type="time" step={900} value={clock(x.endsAt)} onChange={(e) => { const len = (toMinutes(e.target.value) - toMinutes(clock(x.startsAt))) * 60000; if (len > 0) patch(x.id, { endsAt: x.startsAt + len }); }} /></label>
          <label className="field"><span>地点</span><select value={x.place} onChange={(e) => patch(x.id, { place: e.target.value })}>{PLACES.map((p) => <option key={p}>{p}</option>)}</select></label>
          <button className="btn sm ghost" onClick={() => { setItems(items.filter((i) => i.id !== x.id)); setEdit(null); }}><Trash2 size={15} />去掉这节</button>
          {cs.length > 0 && <ul className="why">{cs.map((c, i) => <li key={i}>{conflictText(c, name)}</li>)}</ul>}
          <span className="sr">{KINDS[x.kind].label} {dayLabel(x.startsAt)} {WEEKDAYS[weekday(x.startsAt)]} {span(x.startsAt, x.endsAt)}</span>
        </div>); })}
    </div>
  );
}
