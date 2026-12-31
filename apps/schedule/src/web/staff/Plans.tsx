import { ArrowLeft, Check, CircleAlert, CircleDashed, Clock, Ellipsis, MessageCircle, MoveRight, Plus, Search, Send, Trash2, TriangleAlert, UserCheck } from "lucide-react";
import { createPortal } from "react-dom";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { matches } from "@/domain/pinyin";
import { changedFrom, checkPlan, inTable, itemSlot, patternsOf, planEntries, skippedText, spreadPlan, stillAsked } from "@/domain/plan";
import { DAY, HOUR, MINUTE, WEEKDAYS, addMonths, clock, dateKey, dayLabel, dayStart, minuteOfDay, monthKey, monthRange, calendarSpan as span, weekStart, weekday } from "@/domain/time";
import { PLACES, byPlan, familyOf, isCancelled, planLabel, planState, studentsOf, teachersOf } from "@/domain/types";
import type { PlanItem, Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import type { PlanRow } from "../client";
import { Combo, ConflictMark, DatePick, Failed, Glyph, PeoplePicker, Pop, Select, Sheet, Skeleton, SureButton, TimePick, useToast, Switch } from "../ui";
import { RULES, freeStarts, itemGap, shortTitle } from "@/domain/staff";
import { useFlip } from "../motion";
import { Bar } from "./Bar";
import { useEntries } from "./Board";
import { conflictText, short, useStaff } from "./model";

const ICON: Record<ReturnType<typeof planState>, typeof Check> = { stale: CircleAlert, draft: CircleDashed, sent: Clock, changes: CircleAlert, confirmed: Check, published: Check };
const SHORT_STATE: Record<ReturnType<typeof planState>, string> = { stale: "改过未发", draft: "未发送", sent: "等回复", changes: "想改", confirmed: "已确认", published: "已发布" };
const PlanBadge = ({ plan, compact }: { plan: PlanRow; compact?: boolean }) => { const s = planState(plan), I = ICON[s]; return <span className={`mark p-${s}`}><I size={12} strokeWidth={2.4} />{compact ? SHORT_STATE[s] : planLabel(plan)}</span>; };
/** 发布时要留意什么，一条一句 */
const reasons = (e: unknown, name: (id: string) => string) => (e instanceof ApiError ? [...new Set((e.extra.conflicts ?? []).map((c) => conflictText(c, name)))] : []);

/** 手机上先看名单再点进去，改一节课用底部面板 */
const narrow = () => matchMedia("(max-width: 900px)").matches;

/** 改了没保存的课和写了一半的话：切去看别的学生、别的页面，回来还在 */
const unsaved = new Map<string, PlanItem[]>(), notes = new Map<string, string>();
type Say = string | { text: string; bad?: boolean; action?: { label: string; run: () => void } };
const keyOf = (p: PlanRow) => `${p.id}-${p.rev}`;
addEventListener("beforeunload", (e) => { if (unsaved.size) e.preventDefault(); });

/** 下个月的课单独放着：起草、发给家长、改、确认之后才进正式课表 */
export function Plans({ month, setMonth, who, side }: { side: HTMLElement | null; /** 从 AI 过来：直接打开这位学生 */ who?: string; month: string; setMonth: (m: string) => void }) {
  const { people, name, now, me } = useStaff();
  const toast = useToast();
  const { data, error, reload } = useGet<{ plans: PlanRow[]; rests?: [number, number][] }>(`/plans?month=${month}`);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const kids = useMemo(() => people.filter((p) => p.role === "student" && p.active), [people]);
  // 进来时排一次，之后保存、发送都不换位置，正在看的那位不会跳走
  const seat = useRef<{ month: string; ids: string[] }>({ month: "", ids: [] });
  const plans = useMemo(() => {
    const list = [...(data?.plans ?? [])].sort(byPlan);
    const kept = seat.current.month === month ? seat.current.ids : [];
    const at = (id: string) => { const i = kept.indexOf(id); return i < 0 ? kept.length : i; };
    list.sort((a, b) => at(a.id) - at(b.id));
    if (list.length) seat.current = { month, ids: list.map((p) => p.id) };
    return list;
  }, [data, month]);
  // 进度只筛选学生名单
  const [only, setOnly] = useState<Step | null>(null);
  const fits = (id: Step, p: PlanRow) => (id === "clash" ? p.status !== "published" && Object.values(p.conflicts).flat().some((c) => c.level === "stop") : STEPS.find((s) => s.id === id)!.has.includes(planState(p)));
  const tally = STEPS.map((s) => ({ ...s, n: plans.filter((p) => fits(s.id, p)).length })).filter((s) => s.n);
  const [q, setQ] = useState(""), k = useDeferredValue(q).trim().toLowerCase();
  const listed = plans.filter((p) => (!only || fits(only, p)) && matches(name(p.studentId), k));
  // 看的那一种都办完了，回到全部
  useEffect(() => { if (only && data && !plans.some((p) => fits(only, p))) setOnly(null); }); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = plans.find((p) => p.id === open);
  const led = useRef("");
  useEffect(() => { const his = who && led.current !== who ? plans.find((p) => p.studentId === who) : undefined; if (his) { led.current = who!; setOpen(his.id); } else if (!cur && plans.length && !narrow()) setOpen(plans[0].id); }, [cur, plans, who]);
  const [turn, redraw] = useState(0), [fresh, renew] = useState(0);
  void turn;
  // 试过起草、没有固定规律的，不再算进「其余几位」
  const [none, setNone] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setNone(new Set()), [month]);
  const without = kids.filter((k) => !none.has(k.id) && !plans.some((p) => p.studentId === k.id));
  // 只数最近四周有固定规律的：没规律的起草不出来，不拿来凑数
  const edge = Math.min(monthRange(month)[0], dayStart(now) + 7 * DAY), recent = useEntries(edge - 28 * DAY, edge).entries;
  const usual = useMemo(() => (recent ? without.filter((k) => patternsOf(k.id, recent, edge).length) : []), [recent, data, none, kids]); // eslint-disable-line react-hooks/exhaustive-deps
  const missing = k && !only ? kids.filter((p) => !plans.some((x) => x.studentId === p.id) && matches(p.name, k)) : [];
  const [resting, setResting] = useState(false), [nudging, setNudging] = useState(false);
  const alone = (id: string) => run("draft", async () => { const r = await call<{ plans: { id: string }[] }>("POST", "/plans/draft", { month, students: [id], empty: true }); setQ(""); if (r.plans[0]) { setOpen(r.plans[0].id); } return `${name(id)} 的草稿建好了`; });
  const m = Number(month.slice(5));

  const run = async (key: string, fn: () => Promise<Say>) => {
    setBusy(key);
    try { const r = await fn(); toast(typeof r === "string" ? { text: r } : r); } catch (e) { toast({ text: (e as Error).message, bad: true }); }
    setBusy(""); invalidate("/plans"); 
  };
  /** 发布错了一起退回来：课撤掉，草稿回到发布之前 */
  const takeBack = (list: Published[]) => (list.some((x) => x.ids?.length) ? { action: { label: list.length > 1 ? `撤回这 ${list.length} 份` : "撤回", run: () => void run("undo", async () => { for (const x of [...list].reverse()) await call("POST", "/undo", x); invalidate("/entries"); return "已撤回，草稿还在"; }) } } : {});
  const draftAll = () => run("draft", async () => { const r = await call<{ made: number; plans: { id: string; rev: number }[]; skipped: string[]; settled: string[] }>("POST", "/plans/draft", { month, students: (usual.length ? usual : without).map((k) => k.id) }); setNone(new Set([...none, ...r.skipped])); return r.made ? { text: [`起草了 ${r.made} 份`, skippedText(r, m)].filter(Boolean).join("，"), action: { label: "撤回", run: () => void run("undo", async () => { let kept = 0; for (const p of r.plans) await call("POST", "/plans/drop", p).catch(() => { kept++; }); return kept ? `已撤回，改过的 ${kept} 份留着` : "已撤回"; }) } } : `没有要起草的：${skippedText(r, m)}`; });
  const ready = plans.filter((p) => p.status === "confirmed" && !unsaved.has(keyOf(p)) && !Object.values(p.conflicts).flat().some((c) => c.level === "stop"));
  const stuck = plans.filter((p) => p.status === "confirmed" && !ready.includes(p));
  const [asking, setAsking] = useState<"" | "publish" | "send">("");
  // 没发过的一起发：撞课的、没填完的、改了没保存的留下来单独看
  const why = (p: PlanRow) => (Object.values(p.conflicts).flat().some((c) => c.level === "stop") ? "撞课，这次不发" : unsaved.has(keyOf(p)) ? "改了没保存，这次不发" : p.items.some((x) => itemGap(x)) ? "没填完，这次不发" : !p.items.length ? "一节都没有，这次不发" : "");
  const toSend = plans.filter((p) => ["draft", "stale"].includes(planState(p))), sendable = toSend.filter((p) => !why(p));
  const sendAll = () => run("send", async () => {
    const r = await call<{ sent: { id: string; rev: number }[]; left: number }>("POST", "/plans/send-all", { month, list: sendable.map((p) => ({ id: p.id, rev: p.rev })) });
    setAsking("");
    return { text: `已发给 ${r.sent.length} 位家长${r.left ? `，${r.left} 位没发成，请单独看` : ""}`, bad: !r.sent.length, ...(r.sent.length ? { action: { label: "收回", run: () => void run("recall", async () => { const b = await call<{ back: number; left: number }>("POST", "/plans/recall-all", { month, list: r.sent }); return `收回了 ${b.back} 份${b.left ? `，${b.left} 位家长已经回复了` : ""}`; }) } } : {}) };
  });
  const publishAll = () => run("publish", async () => {
    const done: Published[] = [], left: string[] = [];
    // 一份一份发：前一份占了的时间，后一份才查得到
    for (const p of ready) try { done.push({ plan: p.id, ids: (await call<{ logs: string[] }>("POST", "/plans/publish", { id: p.id, rev: p.rev, requestId: `pub-${p.id}-${p.rev}` })).logs }); } catch (e) { left.push(`${name(p.studentId)}：${reasons(e, name)[0] ?? (e as Error).message}`); }
    invalidate("/entries"); setAsking("");
    if (!done.length) return { text: `${left.length} 份都没发布，课表没动`, bad: true, action: { label: "再试一次", run: () => void publishAll() } };
    return { text: left.length ? `${done.length} 份进了课表，${left.length} 份没发布成。${left.join("；")}` : `${done.length} 份进了课表`, bad: left.length > 0, ...takeBack(done) };
  });

  const [batch, setBatch] = useState(false), batchBtn = useRef<HTMLButtonElement>(null);
  const monthPicker = <Select className="plan-month" label="月份" value={month} onChange={(v) => { setMonth(v); setOpen(null); setOnly(null); setQ(""); }}
    options={[...new Set([...[0, 1, 2, 3, 4, 5].map((i) => addMonths(monthKey(now), i)), month])].map((k) => ({ id: k, label: `${k.slice(0, 4)} 年 ${Number(k.slice(5))} 月` }))} />;
  const roster = <div className="plan-side">
    <div className="plan-filter">
      <Select<Step | ""> className="plain" label="排课进度" value={only ?? ""} options={[{ id: "", label: `全部学生 · ${plans.length}` }, ...tally.map((s) => ({ id: s.id, label: `${s.label} · ${s.n}` }))]}
        onChange={(v) => { setOnly(v || null); setQ(""); if (!narrow()) setOpen(plans.find((p) => !v || fits(v, p))?.id ?? null); }} />
      <button className="btn sm ghost" ref={batchBtn} aria-expanded={batch} disabled={!!busy} onClick={() => setBatch(!batch)}>批量操作</button>
      {batch && <Pop at={batchBtn} focus className="action-list" label="批量操作" onClose={() => setBatch(false)}>
        {!!plans.length && usual.length > 0 && <button onClick={() => { setBatch(false); void draftAll(); }}>给其余 {usual.length} 位起草</button>}
        {sendable.length > 0 && <button onClick={() => { setBatch(false); setAsking("send"); }}>发给 {sendable.length} 位家长</button>}
        {plans.some((p) => p.status === "sent") && <button onClick={() => { setBatch(false); setNudging(true); }}>提醒未回复的家长</button>}
        {ready.length > 0 && <button disabled={me.phase < 2} onClick={() => { setBatch(false); setAsking("publish"); }}>发布已确认的 {ready.length} 份</button>}
        <button onClick={() => { setBatch(false); setResting(true); }}>设置放假日期</button>
      </Pop>}
    </div>
    <label className="search"><Search size={15} /><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索学生" aria-label="搜索学生" /></label>
    <ul className="plan-list" onKeyDown={(e) => { const d = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0, all = [...e.currentTarget.querySelectorAll("button")], to = all[all.indexOf(document.activeElement as HTMLButtonElement) + d]; if (d && to) { e.preventDefault(); to.focus(); if (!narrow()) to.click(); } }}>{listed.map((p) => { const bad = Object.values(p.conflicts).flat().filter((c) => c.level === "stop").length; return (
            <li key={p.id}><button aria-current={p.id === cur?.id} onClick={() => setOpen(p.id)}><b title={name(p.studentId)}>{short(name(p.studentId))}</b><span className="n">{p.items.length} 节{p.cut ? `，少 ${p.cut}` : ""}</span>{unsaved.has(keyOf(p)) ? <span className="mark">没保存</span> : <PlanBadge plan={p} compact />}{bad > 0 && <span className="mark stop only" title="撞课"><TriangleAlert size={13} strokeWidth={2.4} aria-label="撞课" /></span>}</button></li>); })}</ul>{missing.length > 0 && <ul className="plan-list new-one">{missing.map((p) => <li key={p.id}><button disabled={!!busy} onClick={() => void alone(p.id)}><b>{short(p.name)}</b><span className="n">还没有草稿</span><span className="mark"><Plus size={12} strokeWidth={2.4} />新建</span></button></li>)}</ul>}{!!plans.length && !listed.length && !missing.length && <p className="quiet none">没有找到</p>}</div>;
  return (
    <section className="plans">
      {resting && <Holiday month={month} plans={plans} rests={data?.rests ?? []} onClear={(from, to) => run("rest", async () => { const b = await call<{ plans: unknown[] }>("POST", "/plans/holiday", { month, from, to, clear: true }); return b.plans.length ? `不放假了，${b.plans.length} 份草稿的课放回来了。课表里取消过的不会自动恢复` : "这几天不放假了。课表里取消过的不会自动恢复"; })} busy={!!busy} onClose={() => setResting(false)} onGo={(from, to, list, live) => run("rest", async () => {
        // 先动正式课表：没成功就停在这里，不留一半
        const logs = live.length ? (await call<{ logs: string[] }>("POST", "/changes", { requestId: requestId(), allowWarn: true, changes: live.map((e) => ({ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => (s.cancel ? s : { ...s, cancel: "提前取消-0%" })) } })) })).logs : [];
        if (live.length) invalidate("/entries");
        const r = await call<{ plans: { id: string; rev: number; items: PlanItem[] }[]; left: number }>("POST", "/plans/holiday", { month, from, to, list }).catch(async (e) => { if (logs.length) await call("POST", "/undo", { ids: logs }); throw e; }); setResting(false);
        return { text: `${live.length ? `课表里取消了 ${live.length} 节，` : ""}${r.plans.length ? `草稿拿掉了 ${r.plans.reduce((n, p) => n + p.items.length, 0)} 节，${r.plans.length} 位学生` : live.length ? "记为放假" : "记下了"}${r.left ? `，${r.left} 份刚被改过，没动` : ""}，之后起草会避开`, bad: r.left > 0, action: { label: "撤回", run: () => void run("undo", async () => { if (logs.length) { await call("POST", "/undo", { ids: logs }); invalidate("/entries"); } const b = await call<{ plans: unknown[] }>("POST", "/plans/holiday", { month, from, to, list: r.plans, clear: true }); return b.plans.length ? `放回了 ${b.plans.length} 份` : "已撤回"; }) } };
      })} />}
      {nudging && <Nudge plans={plans.filter((p) => p.status === "sent")} m={m} onClose={() => setNudging(false)} />}
      {asking === "send" && <Sheet title={`发给 ${sendable.length} 位家长`} onClose={() => setAsking("")} footer={<><div className="grow" /><button className="btn primary" disabled={!!busy || !sendable.length} onClick={sendAll}><Send size={15} />{busy === "send" ? "正在发" : `发给这 ${sendable.length} 位`}</button></>}><ul className="to-publish">{toSend.filter(why).map((p) => <li key={p.id} className="stuck"><b>{name(p.studentId)}</b><span>{why(p)}</span></li>)}{sendable.map((p) => <li key={p.id}><b>{name(p.studentId)}</b><span>{p.items.length} 节</span></li>)}</ul></Sheet>}
      {asking === "publish" && <Sheet title={`发布 ${ready.length} 份到课表`} onClose={() => setAsking("")} footer={<><div className="grow" /><button className="btn primary" disabled={!!busy || !ready.length} onClick={publishAll}>{busy === "publish" ? "正在写入" : `发布 ${ready.reduce((n, p) => n + p.items.length, 0)} 节课`}</button></>}><ul className="to-publish">{ready.map((p) => <li key={p.id}><b>{name(p.studentId)}</b><span>{p.items.length} 节{p.cut ? `，确认后放假少 ${p.cut} 节` : ""}</span></li>)}{stuck.map((p) => <li key={p.id} className="stuck"><b>{name(p.studentId)}</b><span>{unsaved.has(keyOf(p)) ? "修改未保存" : "撞课"}，这次不发</span></li>)}</ul></Sheet>}
      {!data ? error ? <Failed text={error} retry={reload} /> : <Skeleton /> : (
        <div className={side ? "plan-workspace" : `split${cur ? " has-cur" : ""}`}>
          {!cur && <Bar title={monthPicker}><div className="grow" /></Bar>}
          {side ? createPortal(roster, side) : roster}
          {!plans.length && <div className="empty"><p>{m} 月还没有排课草稿</p><button className="btn primary" disabled={!!busy} onClick={draftAll}>按最近四周的规律起草</button></div>}
          {cur && <PlanDetail monthPicker={monthPicker} back={() => setOpen(null)} key={`${keyOf(cur)}#${fresh}`} plan={cur} renew={() => renew((n) => n + 1)} all={plans} busy={busy} run={run} onSent={() => { if (!only || narrow()) return; const i = listed.findIndex((p) => p.id === cur.id), next = listed[i + 1] ?? listed[i - 1]; if (next) setOpen(next.id); }} takeBack={takeBack} touched={() => redraw((n) => n + 1)} />}
        </div>)}
    </section>
  );
}

type Step = "clash" | "changes" | "draft" | "sent" | "confirmed" | "published";
const STEPS: { id: Step; label: string; has: ReturnType<typeof planState>[] }[] = [{ id: "clash", label: "撞课", has: [] }, { id: "changes", label: "想改课", has: ["changes"] }, { id: "draft", label: "未发送", has: ["draft", "stale"] }, { id: "sent", label: "等回复", has: ["sent"] }, { id: "confirmed", label: "已确认", has: ["confirmed"] }, { id: "published", label: "已发布", has: ["published"] }];
/** 家长要改的还没改就发，先拦一句 */
const SendBtn = ({ left, disabled, onSend, children }: { left: string; disabled: boolean; onSend: () => void; children: ReactNode }) => (left ? <SureButton className="btn sm primary" sure={`${left}还没改，仍然发`} disabled={disabled} onSure={onSend}><Send size={14} />{children}</SureButton> : <button className="btn sm primary" disabled={disabled} onClick={onSend}><Send size={14} />{children}</button>);
interface Published { plan: string; ids: string[] }

/** 放假：选好哪几天，先看清会拿掉几位学生的几节，再一起拿掉 */
function Holiday({ month, plans, rests, busy, onClose, onGo, onClear }: { rests: [number, number][]; onClear: (from: number, to: number) => void; month: string; plans: PlanRow[]; busy: boolean; onClose: () => void; onGo: (from: number, to: number, list: { id: string; rev: number }[], live: Entry[]) => void }) {
  const { now, me } = useStaff(), [first, end] = monthRange(month), [from, setFrom] = useState(first), [to, setTo] = useState(first);
  const hit = plans.filter((p) => p.status !== "published").map((p) => ({ p, items: p.items.filter((i) => i.startsAt >= from && i.startsAt < to + DAY) })).filter((x) => x.items.length), all = hit.flatMap((x) => x.items), days = [...new Set(all.map((i) => dayStart(i.startsAt)))].sort((a, b) => a - b);
  // 已经在正式课表里的也要交代：能改课表就顺手取消，不能就说清楚
  const live = (useEntries(from, to + DAY).entries ?? []).filter((e) => e.startsAt >= Math.max(from, now) && e.startsAt < to + DAY && familyOf(e.kind) === "lesson" && !isCancelled(e)), [too, setToo] = useState(false);
  return <Sheet title="放假" onClose={onClose} footer={<><div className="grow" /><button className="btn primary" disabled={busy} onClick={() => onGo(from, to + DAY, hit.map(({ p }) => ({ id: p.id, rev: p.rev })), too ? live : [])}>{[too && live.length ? `取消 ${live.length} 节` : "", all.length ? `拿掉草稿 ${all.length} 节，${hit.length} 位学生` : ""].filter(Boolean).join("，") || "记为放假"}</button></>}>
    {rests.length > 0 && <ul className="to-publish rested">{rests.map(([a, b]) => <li key={a}><b>{dayLabel(a)}{b - a > DAY && `到${dayLabel(b - DAY)}`}</b><span>已放假</span><button className="btn sm" disabled={busy} onClick={() => onClear(a, b)}>取消</button></li>)}</ul>}
    <div className="rest-days"><DatePick now={now} label="从" value={from} min={first} max={end - DAY} onChange={(d) => { setFrom(d); if (d > to) setTo(d); }} /><span>到</span><DatePick now={now} label="到" value={to} min={from} max={end - DAY} onChange={setTo} /></div>
    {live.length > 0 && (me.phase >= 3 ? <label className="rest-live"><span><b>课表里的 {live.length} 节也取消</b><small>按提前取消，不收费</small></span><Switch label={`课表里的 ${live.length} 节也取消`} on={too} onChange={setToo} /></label> : <p className="why"><TriangleAlert size={14} strokeWidth={2.4} />课表里还有 {live.length} 节，要在飞书里取消</p>)}
    {hit.some(({ p }) => p.sentAt) && <p className="quiet">已发给家长的草稿有变动，需要重新发送并确认。</p>}
    <ul className="to-publish">{days.map((d) => { const l = all.filter((i) => dayStart(i.startsAt) === d); return <li key={d}><b>{dayLabel(d)} {WEEKDAYS[weekday(d)]}</b><span>{l.length} 节</span></li>; })}</ul>
  </Sheet>;
}

/** 提醒家长看课表：一位一段话，复制了发微信；提醒过的当天打勾 */
function Nudge({ plans, m, onClose }: { plans: PlanRow[]; m: number; onClose: () => void }) {
  const { name, now } = useStaff(), toast = useToast(), KEY = "plan-nudged", today = dateKey(now);
  const [done, setDone] = useState<Record<string, string>>(() => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>; } catch { return {}; } });
  const copy = (p: PlanRow) => navigator.clipboard.writeText(`您好，${name(p.studentId)} ${m} 月的课表排好了，一共 ${p.items.length} 节。请打开「菁仕课表」看一下，都合适就点确认，哪节不方便直接在那一节上写。`).then(() => { const n = { ...done, [p.id]: today }; setDone(n); localStorage.setItem(KEY, JSON.stringify(n)); }, () => toast({ text: "没能复制", bad: true }));
  const days = (p: PlanRow) => Math.floor((now - (p.sentAt ?? now)) / DAY);
  return <Sheet title={`提醒 ${plans.length} 位家长`} onClose={onClose}><ul className="to-publish nudges">{[...plans].sort((a, b) => days(b) - days(a)).map((p) => <li key={p.id}><b>{name(p.studentId)}</b><span>{days(p) ? `发了 ${days(p)} 天` : "今天发的"}</span><button className="btn sm" onClick={() => void copy(p)}>{done[p.id] === today ? <><Check size={14} />复制过</> : "复制提醒"}</button></li>)}</ul></Sheet>;
}

function PlanDetail({ monthPicker, plan, all, busy, run, touched, takeBack, back, renew, onSent }: { monthPicker: ReactNode; /** 只看一种进度时，办完一位接着看下一位 */ onSent: () => void; renew: () => void; back: () => void; takeBack: (l: Published[]) => object; all: PlanRow[]; touched: () => void; plan: PlanRow; busy: string; run: (k: string, fn: () => Promise<Say>) => Promise<void> }) {
  const { name, people, now, me } = useStaff();
  const toast = useToast();
  const dragged = useRef(false), [, redraw] = useState(0);
  const [hold, setHold] = useState<{ x: number; y: number; at: number; bad: string; stop: boolean } | null>(null);
  const [items, set] = useState<PlanItem[]>(unsaved.get(keyOf(plan)) ?? plan.items);
  const setItems = (next: PlanItem[]) => { const same = JSON.stringify(next) === JSON.stringify(plan.items); if (same) unsaved.delete(keyOf(plan)); else unsaved.set(keyOf(plan), next); set(next); touched(); };
  // 每动一下都能单独退回去（提示条上的「撤回」或 ⌘Z），不用全部放弃
  const latest = useRef(items), alive = useRef(true);
  latest.current = items;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const undoable = (text: string, back: (now: PlanItem[]) => PlanItem[], bad = false) => toast({ text, bad, action: { label: "撤回", run: () => {
    const sort = (l: PlanItem[]) => l.sort((a, b) => a.startsAt - b.startsAt), kept = unsaved.get(keyOf(plan));
    if (alive.current) setItems(sort(back(latest.current)));
    else if (kept) { unsaved.set(keyOf(plan), sort(back(kept))); renew(); }
    else { toast({ text: "这份已经保存过，请直接拖回去", bad: true }); return; }
    toast({ text: "已撤回" });
  } } });
  const [note, write] = useState(notes.get(plan.id) ?? (plan.status === "changes" ? "" : plan.note));
  const setNote = (v: string) => { notes.set(plan.id, v); write(v); };
  const [edit, setEdit] = useState<string | null>(null);
  // 手机面板点 × 就回到打开之前；新加的一节也一起去掉
  const before = useRef<{ base: PlanItem[]; seen: string }>({ base: [], seen: "" });
  const show = (id: string, next = items) => { before.current = { base: items, seen: JSON.stringify(next) }; if (next !== items) setItems(next); setEdit(id); };
  const [warn, setWarn] = useState<string[] | null>(null);
  const dirty = JSON.stringify(items) !== JSON.stringify(plan.items);
  const [from, to] = monthRange(plan.month);
  const weeks: number[] = [];
  for (let w = weekStart(from); w < to; w += 7 * DAY) weeks.push(w);
  const locked = plan.status === "published";
  // 边改边查，不等保存
  const live = useEntries(from, to);
  const conflicts = useMemo(() => (live.entries ? Object.fromEntries(checkPlan({ ...plan, items }, live.entries, all)) : plan.conflicts), [items, live.entries, plan, all]);
  const placed = useMemo(() => inTable(plan, live.entries ?? []), [plan, live.entries]);
  const firstBad = items.flatMap((x) => (conflicts[x.id] ?? []).filter((c) => c.level === "stop").map((c) => conflictText(c, name)))[0], stop = !!firstBad;
  /** 这一节挪到 startsAt 会撞上什么 */
  const hits = (x: PlanItem, startsAt: number) => checkPlan({ ...plan, items: items.map((i) => (i.id === x.id ? { ...i, startsAt, endsAt: startsAt + x.endsAt - x.startsAt } : i)) }, live.entries ?? [], all).get(x.id) ?? [];
  const cal = useRef<HTMLDivElement>(null);
  useFlip(cal, plan.id);
  // 小卡片贴着选中的那节；改了日期，那节换了格子，卡片跟过去
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => { setAnchor(edit ? cal.current?.querySelector<HTMLElement>(`[data-item="${edit}"]`) ?? null : null); }, [edit, items]);
  const shut = () => { const id = edit; setEdit(null); requestAnimationFrame(() => cal.current?.querySelector<HTMLElement>(`[data-item="${id}"]`)?.focus({ preventScroll: true })); };
  const staff = people.filter((p) => p.role === "teacher" && p.active);
  // 按学生选老师排课：默认带出该生常用老师，可多选对比空档，在日历上直接点选时间排入
  const recent = useEntries(from - 35 * DAY, from).entries;
  const studentTeachers = useMemo(() => {
    const map = new Map<string, { teacher: string; title: string; place: string; price: string; len: number }>();
    for (const i of items) for (const t of i.teachers) if (!map.has(t)) map.set(t, { teacher: t, title: i.title, place: i.place, price: i.price, len: i.endsAt - i.startsAt });
    for (const e of recent ?? []) if (studentsOf(e).includes(plan.studentId) && !isCancelled(e)) for (const t of teachersOf(e)) if (!map.has(t)) map.set(t, { teacher: t, title: e.title, place: e.place || PLACES[0], price: e.seats.find((s) => s.students.includes(plan.studentId))?.price ?? "", len: e.endsAt - e.startsAt });
    return [...map.values()];
  }, [items, recent, plan.studentId]);
  const [pickTeachers, setPickTeachers] = useState<string[]>(() => studentTeachers.slice(0, 1).map((x) => x.teacher));
  useEffect(() => { setPickTeachers((cur) => (cur.length ? cur : studentTeachers.slice(0, 1).map((x) => x.teacher))); }, [studentTeachers.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const [more, setMore] = useState(false), moreBtn = useRef<HTMLButtonElement>(null);
  const [sending, setSending] = useState(false), sendBtn = useRef<HTMLButtonElement>(null);
  const [pickLen, setPickLen] = useState<number>(() => Math.round((studentTeachers[0]?.len ?? 2 * HOUR) / MINUTE));
  const [daySlotPick, setDaySlotPick] = useState<{ day: number; el: HTMLElement } | null>(null);
  const allMonthEntries = useMemo(() => [...(live.entries ?? []), ...all.filter((p) => p.id !== plan.id).flatMap((p) => planEntries({ ...p, items: unsaved.get(keyOf(p)) ?? p.items })), ...planEntries({ ...plan, items })], [live.entries, all, plan, items]);
  const slotFreeFor = (teacher: string, startsAt: number, endsAt: number) => {
    if (!live.entries || startsAt <= now) return false;
    return !allMonthEntries.some((e) => !isCancelled(e) && e.startsAt < endsAt && e.endsAt > startsAt && (teachersOf(e).includes(teacher) || studentsOf(e).includes(plan.studentId)));
  };
  const freeStartsOnDay = (teacher: string, d: number) => {
    const out: number[] = [], lenMs = pickLen * MINUTE;
    for (let m = 0; m + pickLen <= 24 * 60; m += 30) {
      const s = d + m * MINUTE;
      if (slotFreeFor(teacher, s, s + lenMs)) out.push(s);
    }
    return out;
  };
  const quickBook = (teacher: string, startsAt: number) => {
    if (busy || !slotFreeFor(teacher, startsAt, startsAt + pickLen * MINUTE)) return;
    const info = studentTeachers.find((x) => x.teacher === teacher);
    const tObj = staff.find((p) => p.id === teacher);
    const title = info?.title || tObj?.subjects?.[0] || "一对一";
    const id = requestId();
    const nextItem: PlanItem = { id, kind: "one", title, startsAt, endsAt: startsAt + pickLen * MINUTE, place: info?.place || PLACES[0], teachers: [teacher], types: [title], method: "1v1", price: info?.price || "", reply: null, entryId: null };
    setItems([...items, nextItem].sort((a, b) => a.startsAt - b.startsAt));
    setDaySlotPick(null);
    undoable(`已排 ${dayLabel(startsAt)} ${clock(startsAt)} ${title}（${teacher}）`, (l) => l.filter((x) => x.id !== id));
  };
  const patch = (id: string, p: Partial<PlanItem>) => setItems(items.map((i) => (i.id === id ? { ...i, ...p } : i)).sort((a, b) => a.startsAt - b.startsAt));
  // 手动填写时沿用上一节的科目和地点
  const add = (on: number) => { const base = items[items.length - 1]; const id = requestId(); const hour = base ? minuteOfDay(base.startsAt) * 60000 : 10 * 3600e3, startsAt = on + hour; show(id, [...items, { ...(base ?? { kind: "one", title: "", place: PLACES[0], teachers: [], types: [], method: "1v1", price: "" }), id, startsAt, endsAt: startsAt + (base ? base.endsAt - base.startsAt : 2 * 3600e3), reply: null, entryId: null }].sort((a, b) => a.startsAt - b.startsAt)); };
  const body = { id: plan.id, rev: plan.rev }, gapAt = items.find((x) => itemGap(x)), unfinished = !!gapAt;
  const save = () => run("save", async () => { await call("PUT", "/plans", { ...body, items, note }); unsaved.delete(keyOf(plan)); return "已保存"; });
  // 改过就先存再发，一步做完，不留「改了没发」
  const send = () => run("send", async () => {
    const rev = dirty ? (await call<{ plan: PlanRow }>("PUT", "/plans", { ...body, items, note })).plan.rev : plan.rev;
    unsaved.delete(keyOf(plan));
    const sent = (await call<{ plan: PlanRow }>("POST", "/plans/send", { id: plan.id, rev, note })).plan; notes.delete(plan.id); onSent();
    return { text: `已发给${name(plan.studentId)}的家长`, action: { label: "收回", run: () => void run("recall", async () => { await call("POST", "/plans/recall", { id: sent.id, rev: sent.rev }); return "已收回，家长看不到这一版了"; }) } };
  });
  // 家长点了不行、教务还没动过的那几节
  const asked = plan.status === "changes" ? stillAsked(items, plan.items) : [], days = asked.map((x) => dayLabel(x.startsAt)).join("、");
  const told = plan.status === "sent" && plan.before ? [plan.before.message, ...plan.before.items.filter((x) => x.reply && !x.reply.ok).map((x) => `${dayLabel(x.startsAt)}：${x.reply!.note || "想换时间"}`)].filter(Boolean) : [];
  const again = plan.status === "changes" || planState(plan) === "stale";
  const publish = () => run("publish", async () => {
    let ids: string[] = [];
    try { ids = (await call<{ logs: string[] }>("POST", "/plans/publish", { ...body, requestId: `pub-${plan.id}-${plan.rev}`, allowWarn: !!warn })).logs; } catch (e) { if (e instanceof ApiError && e.extra.confirm) { setWarn(reasons(e, name)); return { text: "先看一眼要留意的，再决定发不发", bad: true }; } throw e; }
    invalidate("/entries"); return { text: `${plan.items.length} 节课进了课表`, ...takeBack([{ plan: plan.id, ids }]) };
  });
  // 直接把一节拖到别的日期，时间不变
  const drag = (ev: React.PointerEvent<HTMLElement>, x: PlanItem) => {
    if (locked || ev.button !== 0 || ev.pointerType === "touch") return;
    const el = ev.currentTarget, x0 = ev.clientX, y0 = ev.clientY, sy = scrollY;
    let over: HTMLElement | null = null;
    const move = (m: PointerEvent) => {
      if (!dragged.current && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
      if (!dragged.current) { dragged.current = true; setEdit(null); el.classList.add("held"); el.dataset.drag = "1"; el.style.pointerEvents = "none"; }
      el.style.transform = `translate(${m.clientX - x0}px,${m.clientY - y0 + scrollY - sy}px)`;
      const c = document.elementFromPoint(m.clientX, m.clientY)?.closest<HTMLElement>("[data-pday]") ?? null;
      if (c !== over) { over?.classList.remove("over"); c?.classList.add("over"); over = c; }
      const s = c ? Number(c.dataset.pday) + x.startsAt - dayStart(x.startsAt) : 0, cs = !c || s === x.startsAt ? [] : hits(x, s), worst = cs.find((k) => k.level === "stop") ?? cs[0];
      setHold(c ? { x: m.clientX, y: m.clientY, at: s, stop: s <= now || worst?.level === "stop", bad: s <= now ? "这个时间已经过了" : worst ? conflictText(worst, name) : "" } : { x: m.clientX, y: m.clientY, at: 0, stop: true, bad: `只能在 ${Number(plan.month.slice(5))} 月里挪` });
    };
    const end = (keep: boolean) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", off); removeEventListener("keydown", key);
      over?.classList.remove("over"); setHold(null);
      if (!dragged.current) return;
      const day = over && Number(over.dataset.pday), s = day ? day + x.startsAt - dayStart(x.startsAt) : 0, go = keep && !!day && s !== x.startsAt && s > now;
      // 先记下手上的位置再松开，换格子时从手上滑过去
      redraw((n) => n + 1);
      requestAnimationFrame(() => { el.classList.remove("held"); delete el.dataset.drag; el.style.transform = ""; el.style.pointerEvents = ""; if (go) patch(x.id, { startsAt: s, endsAt: s + x.endsAt - x.startsAt }); else redraw((n) => n + 1); });
      if (go) { const hit = hits(x, s).find((k) => k.level === "stop"); undoable(`${hit ? "撞课，" : ""}已挪到${dayLabel(s)} ${clock(s)}`, (l) => l.map((i) => (i.id === x.id ? { ...i, startsAt: x.startsAt, endsAt: x.endsAt } : i)), !!hit); }
      else if (keep && !day) toast({ text: `没挪：只能在 ${Number(plan.month.slice(5))} 月里挪`, bad: true });
      else if (keep && day && s !== x.startsAt) toast({ text: "没挪：那个时间已经过了", bad: true });
      setTimeout(() => { dragged.current = false; }, 0);
    };
    const up = () => end(true), off = () => end(false), key = (k: KeyboardEvent) => { if (k.key === "Escape") end(false); };
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", off); addEventListener("keydown", key);
  };
  const recall = () => run("recall", async () => { await call("POST", "/plans/recall", body); return "已收回，家长看不到这一版了"; });
  const drop = () => run("drop", async () => { await call("POST", "/plans/drop", body); return "草稿已删除"; });

  const canSend = dirty || plan.status === "draft" || plan.status === "changes";
  const sendLabel = again ? "再发给家长" : "发给家长";
  return (
    <div className="plan">
      <Bar title={monthPicker}>
        <button className="icon all" aria-label="所有学生" onClick={back}><ArrowLeft size={16} /></button>
        <h2>{name(plan.studentId)}</h2><span className="quiet">{items.length} 节</span>
        {dirty ? <span className="mark p-changes">未保存</span> : <PlanBadge plan={plan} />}
        <div className="grow" />
        {!locked && <>
          <button className="btn sm ghost" disabled={!!busy} onClick={(e) => setDaySlotPick({ day: Math.max(from, dayStart(now)), el: e.currentTarget })}><UserCheck size={15} />查空档</button>
          {dirty && <button className="btn sm" disabled={!!busy || unfinished} onClick={save}>{busy === "save" ? "保存中" : "保存草稿"}</button>}
          {canSend && <button className="btn sm primary" ref={sendBtn} aria-expanded={sending} disabled={!!busy || unfinished || stop || !items.length} onClick={() => setSending(!sending)}>{sendLabel}</button>}
          {sending && <Pop at={sendBtn} focus label="发送课表" className="peek send-plan" onClose={() => setSending(false)}>
            <header><h2>{short(name(plan.studentId))} · {Number(plan.month.slice(5))} 月课表</h2><span className="quiet">{items.length} 节</span></header>
            <textarea rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="给家长留言（选填）" aria-label="给家长的话" />
            <footer><SendBtn left={days} disabled={!!busy || unfinished || stop || !items.length} onSend={send}>{dirty ? "保存并发送" : "确认发送"}</SendBtn></footer>
          </Pop>}
          {!dirty && plan.status === "confirmed" && <button className="btn sm primary" disabled={!!busy || stop || me.phase < 2} onClick={publish}>{warn ? "仍然发布" : "发布到课表"}</button>}
          {(dirty || plan.status !== "confirmed") && <button className="icon" ref={moreBtn} aria-label="更多排课操作" aria-expanded={more} onClick={() => setMore(!more)}><Ellipsis size={18} /></button>}
          {more && <Pop at={moreBtn} focus label="更多排课操作" className="action-list" onClose={() => setMore(false)}>
            {dirty ? <button disabled={!!busy} onClick={() => { setItems(plan.items); setEdit(null); setMore(false); }}>放弃修改</button> : <>
              {plan.status === "sent" && <button disabled={!!busy} onClick={recall}>收回课表</button>}
              {(plan.status === "draft" || plan.status === "sent") && <SureButton sure={plan.status === "sent" ? "家长已看到，仍然删除" : "确定删除"} disabled={!!busy} onSure={drop}>删除草稿</SureButton>}
            </>}
          </Pop>}
        </>}
      </Bar>
      {(plan.message || told.length > 0) && <p className="parent-note"><MessageCircle size={15} /><b>家长留言</b>{plan.message || told.join("；")}</p>}
      {plan.cut && <button className="btn sm ghost" onClick={() => void navigator.clipboard.writeText(`您好，因为放假，${name(plan.studentId)} ${Number(plan.month.slice(5))} 月少了 ${plan.cut} 节课：${(plan.rested ?? []).map((i) => `${dayLabel(i.startsAt)} ${clock(i.startsAt)} ${i.title}`).join("，")}。其余 ${plan.items.length} 节不变。`).then(() => toast({ text: "复制好了，去微信告诉家长" }), () => toast({ text: "没能复制", bad: true }))}>放假少了 {plan.cut} 节，复制告诉家长</button>}{placed.length > 0 && <span className="quiet">另有 {placed.length} 节已在课表里</span>}
      {!locked && (stop || warn?.length || gapAt) && <div className="plan-line">{stop && <p className="why"><TriangleAlert size={14} strokeWidth={2.4} />{firstBad}，改好才能{!dirty && (plan.status === "confirmed" || plan.status === "sent") ? "发布" : "发给家长"}</p>}{warn && warn.length > 0 && <div className="why heed">{warn.map((x) => <p key={x}><TriangleAlert size={14} strokeWidth={2.4} />{x}</p>)}</div>}{!stop && gapAt && <p className="why"><button onClick={() => show(gapAt.id)}>{dayLabel(gapAt.startsAt)} {itemGap(gapAt)}</button></p>}</div>}
      <div ref={cal}>{narrow() ? <div className="dl">{items.map((x) => { const cs = conflicts[x.id] ?? [], fixed = changedFrom(x, plan.items), no = x.reply && !x.reply.ok && !fixed; return (
        <button key={x.id} data-item={x.id} disabled={locked} onClick={() => show(x.id)}><time>{dayLabel(x.startsAt).replace(/^\d+月/, "")}<span>{WEEKDAYS[weekday(x.startsAt)]}</span></time><span className="g"><Glyph kind={x.kind} size={15} /></span><span><b>{span(x.startsAt, x.endsAt)} {x.title || "选科目"}</b><p>{x.teachers.join("、")}</p>{no && <p className="said-no">{x.reply!.note || "想换时间"}</p>}{fixed && <p className="fixed">已改</p>}</span>{cs.some((c) => c.level === "stop") && <ConflictMark />}</button>); })}</div> : <div className="plan-cal"><div className="mo-head">{WEEKDAYS.map((w) => <span key={w}>{w}</span>)}</div>
        {weeks.map((w) => <div className="plan-week" key={w}>{WEEKDAYS.map((_, i) => { const d = w + i * DAY, out = d < from || d >= to;
          const can = !out && !locked && d >= dayStart(now) && !busy;
          return (
          <div key={d} data-pday={out ? undefined : d} className={`plan-day${out ? " out" : can ? " can" : ""}${daySlotPick?.day === d ? " picking" : ""}`}>
            <b>{Number(dateKey(d).slice(8))}</b>
            {can && <button type="button" className="pick-day" aria-label={`${dayLabel(d)} 查空档`} onClick={(ev) => { if (!dragged.current) setDaySlotPick({ day: d, el: ev.currentTarget }); }}><Plus size={14} /></button>}
            {!out && placed.filter((e) => dateKey(e.startsAt) === dateKey(d)).map((e) => <div key={e.id} className="slot set" title="已在课表里"><span>{e.kind !== "one" && <Glyph kind={e.kind} />}<time>{clock(e.startsAt)}</time><b>{shortTitle(e.title)}</b></span>{teachersOf(e).length > 0 && <small className="slot-who">{teachersOf(e).map(short).join("、")}</small>}</div>)}{!out && items.filter((x) => dateKey(x.startsAt) === dateKey(d)).map((x) => { const cs = conflicts[x.id] ?? []; const fixed = changedFrom(x, plan.items), no = x.reply && !x.reply.ok && !fixed; return (
            <button key={x.id} data-item={x.id} data-flip={x.id} onPointerDown={(ev) => drag(ev, x)} disabled={locked} aria-current={edit === x.id} className={`slot k-${x.kind}${no ? " no" : ""}${cs.some((c) => c.level === "stop") ? " clash" : ""}`} onClick={() => { if (dragged.current) return; if (edit === x.id) shut(); else show(x.id); }}><span>{x.kind !== "one" && <Glyph kind={x.kind} />}<time>{clock(x.startsAt)}</time><b>{shortTitle(x.title) || "选科目"}</b></span>{x.teachers.length > 0 && <small className="slot-who">{x.teachers.map(short).join("、")}</small>}{no && <em>{x.reply!.note || "想换时间"}</em>}{fixed && <em className="fixed">已改</em>}</button>); })}{!out && plan.items.filter((w0) => dateKey(w0.startsAt) === dateKey(d)).map((w0) => { const is = items.find((x) => x.id === w0.id); return is && dayStart(is.startsAt) !== d && <span key={`was${w0.id}`} className="was">{clock(w0.startsAt)}<MoveRight size={12} />{dayLabel(is.startsAt)}</span>; })}</div>); })}</div>)}
      </div>}</div>
      {daySlotPick && <Pop at={daySlotPick.el} focus side="beside" className="peek wide availability" label="师生共同空档" onClose={() => setDaySlotPick(null)}>
        <header>
          <DatePick label="排课日期" now={now} min={Math.max(from, dayStart(now))} max={to - DAY} value={daySlotPick.day} onChange={(day) => setDaySlotPick({ ...daySlotPick, day })} />
          <div className="grow" />
          <Select className="plain" label="课时长度" value={String(pickLen)} onChange={(v) => setPickLen(Number(v))} options={[...new Set([60, 90, 120, pickLen])].map((m) => ({ id: String(m), label: `${m} 分钟` }))} />
        </header>
        <PeoplePicker multi people={staff} value={pickTeachers} onChange={setPickTeachers} label="对比老师" placeholder="选择老师" />
        <div className="day-avail-list">
          {!live.entries ? live.error ? <Failed text={live.error} retry={live.reload} /> : <Skeleton rows={3} /> : pickTeachers.map((t) => {
            const free = freeStartsOnDay(t, daySlotPick.day), sub = studentTeachers.find((x) => x.teacher === t)?.title || staff.find((p) => p.id === t)?.subjects?.[0] || "一对一";
            const groups = [
              { label: "凌晨", list: free.filter((s) => minuteOfDay(s) < 6 * 60) },
              { label: "上午", list: free.filter((s) => minuteOfDay(s) >= 6 * 60 && minuteOfDay(s) < 12 * 60) },
              { label: "下午", list: free.filter((s) => minuteOfDay(s) >= 12 * 60 && minuteOfDay(s) < 18 * 60) },
              { label: "晚上", list: free.filter((s) => minuteOfDay(s) >= 18 * 60) },
            ].filter((g) => g.list.length > 0);
            return <div key={t} className="da-row">
              <h3>{name(t)} · {sub}</h3>
              {groups.length ? <div className="free-groups">{groups.map((g) => (
                <div key={g.label} className="free-group">
                  <span className="free-period">{g.label}</span>
                  <div className="free-times">{g.list.map((s) => <button key={s} disabled={!!busy} title={`${name(t)} · ${span(s, s + pickLen * MINUTE)}`} onClick={() => quickBook(t, s)}>{clock(s)}</button>)}</div>
                </div>
              ))}</div> : <p className="quiet">这一天没有共同空档</p>}
            </div>;
          })}
        </div>
        <footer><span className="quiet">{short(name(plan.studentId))} · 可排时间</span><div className="grow" /><button className="link" onClick={() => { setDaySlotPick(null); add(daySlotPick.day); }}>手动填写</button></footer>
      </Pop>}
      {hold && <div className={`drag-tip${hold.stop ? " bad" : ""}`} style={{ left: Math.min(hold.x + 16, innerWidth - 300), top: Math.min(hold.y + 18, innerHeight - 90) }}>{hold.at > 0 && <b>{dayLabel(hold.at)} {clock(hold.at)}</b>}{hold.bad && <span>{hold.bad}</span>}</div>}
      {items.filter((x) => x.id === edit).map((x) => { const cs = conflicts[x.id] ?? [], day = dayStart(x.startsAt), a = minuteOfDay(x.startsAt), b = Math.round((x.endsAt - day) / MINUTE), len = x.endsAt - x.startsAt, his = [...new Set(staff.filter((t) => x.teachers.includes(t.id)).flatMap((t) => t.subjects ?? []))];
        const fields = <div className="rows">
          <div className="row"><span className="lb">科目</span><div className="ct"><Combo label="科目" value={x.title} placeholder="选科目或输入" free="加一个新科目" onChange={(title) => patch(x.id, { title, types: title.split(/[、,，]/).map((t) => t.trim()).filter(Boolean) })} groups={[{ name: his.length ? "老师教的" : "", items: his }, { name: his.length ? "其他科目" : "", items: [...new Set([...items.map((i) => i.title).filter(Boolean), ...staff.flatMap((t) => t.subjects ?? [])])] }]} /></div></div>
          <div className="row"><span className="lb">老师</span><div className="ct"><PeoplePicker people={staff} value={x.teachers} onChange={(v) => patch(x.id, { teachers: v })} label="老师" placeholder={RULES[x.kind].teachers === "maybe" ? "可以不填" : "选老师"} /></div></div>
          <div className="row"><span className="lb">时间</span><div className="ct when"><DatePick now={now} value={day} min={from} max={to - DAY} onChange={(d) => patch(x.id, { startsAt: d + a * 60000, endsAt: d + a * 60000 + len })} /><span className="tt"><TimePick label="开始" value={a} onChange={(m) => patch(x.id, { startsAt: day + m * 60000, endsAt: day + m * MINUTE + len })} />–<TimePick label="结束" from={a} value={b} onChange={(m) => { if (m > a) patch(x.id, { endsAt: day + m * 60000 }); }} /></span></div></div>
          <div className="row"><span className="lb">地点</span><div className="ct"><div className="tiles" role="radiogroup" aria-label="地点">{PLACES.map((p) => <button type="button" key={p} role="radio" aria-checked={p === x.place} onClick={() => patch(x.id, { place: p })}>{p}</button>)}</div></div></div>
          {cs.length > 0 && <ul className="why">{cs.map((c, i) => <li key={i}>{conflictText(c, name)}</li>)}</ul>}
          {cs.some((c) => c.level === "stop") && ((free) => free.length > 0 && <div className="row"><span className="lb">当天能排</span><div className="ct chips">{free.map((t) => <button type="button" key={t} onClick={() => patch(x.id, { startsAt: t, endsAt: t + len })}>{clock(t)}</button>)}</div></div>)(freeStarts({ title: x.title, ...itemSlot(x, plan.studentId) }, [...(live.entries ?? []), ...planEntries({ ...plan, items: items.filter((i) => i.id !== x.id) })], now))}</div>;
        const more = spreadPlan(items, plan.items, x), spread = more.length > 0 && <button className="btn sm" onClick={() => { const old = new Map(items.map((i) => [i.id, i])), next = new Map(more.map((i) => [i.id, i])); setItems(items.map((i) => next.get(i.id) ?? i).sort((p, q) => p.startsAt - q.startsAt)); shut(); undoable(`后面 ${more.length} 周也改好了`, (l) => l.map((i) => (next.has(i.id) ? old.get(i.id)! : i))); }}>后面 {more.length} 周也这样改</button>;
        const cut = <button className="btn sm" onClick={() => { setItems(items.filter((i) => i.id !== x.id)); shut(); undoable(`去掉了${dayLabel(x.startsAt)} ${x.title}`, (l) => [...l, x]); }}><Trash2 size={14} />去掉这节</button>;
        return narrow() ? <Sheet key={x.id} title={x.title || "新的一节"} dirty={JSON.stringify(items) !== before.current.seen} onClose={() => { setItems(before.current.base); shut(); }} footer={<>{cut}<div className="grow" />{spread}<button className="btn primary" onClick={shut}>好了</button></>}>{fields}</Sheet>
          : anchor && <Pop key={x.id} at={anchor} side="beside" className="peek wide" label="改这一节" onClose={shut}><header className={`k-${x.kind}`}><i className="tile"><Glyph kind={x.kind} size={17} /></i><div><h2>{x.title || "新的一节"}</h2><p>{dayLabel(x.startsAt)} {WEEKDAYS[weekday(x.startsAt)]} {span(x.startsAt, x.endsAt)}</p></div></header>{fields}<footer>{cut}<div className="grow" />{spread}<button className="btn sm primary" onClick={shut}>好了</button></footer></Pop>; })}
    </div>
  );
}
