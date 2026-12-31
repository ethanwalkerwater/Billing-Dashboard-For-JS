import { ArrowLeftRight, CalendarX2, Check, CircleAlert, MoveRight, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { cancellationTier } from "../../../../course-feedback-tracker/src/cancellation/rules";
import { findConflicts } from "@/domain/conflict";
import { DAY, HOUR, MINUTE, WEEKDAYS, clock, dayLabel, dayStart, minuteOfDay, weekday } from "@/domain/time";
import { alongWith, leaveWays, moveSlots, shortTitle } from "@/domain/staff";
import { CANCEL_TIERS, TIER_TEXT, isCancelled, studentsOf, teachersOf } from "@/domain/types";
import type { ChangeRequest, Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import { DatePick, Failed, Segmented, Select, Skeleton, SureButton, TimePick, useToast } from "../ui";
import { Bar } from "./Bar";
import { useEntries } from "./Board";
import { conflictText, short, slotText, useStaff } from "./model";

export interface RequestRow extends ChangeRequest { who: string; entry: Entry | null }
export const useRequests = () => useGet<{ requests: RequestRow[] }>("/requests");

const ago = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.round(ms / 60000))} 分钟前` : ms < DAY ? `${Math.round(ms / HOUR)} 小时前` : `${Math.round(ms / DAY)} 天前`);
const actOf = (r: RequestRow) => (r.kind === "move" ? "想换时间" : r.reason === "sick" ? "请病假" : "请假");
/** 英文名后面空一格 */
const tail = (r: RequestRow) => `${/\w$/.test(short(r.who)) ? " " : ""}${r.role === "teacher" ? "老师" : ""}${actOf(r)}`;
const at = (t: number) => `${dayLabel(t)} ${WEEKDAYS[weekday(t)]} ${clock(t)}`;

/** 左边一列谁在等，右边一次只办一条；办完原地说结果，再换下一条 */
export function Requests() {
  const { data, error, reload } = useRequests();
  const [tab, setTab] = useState<"open" | "past">("open");
  const [sel, setSel] = useState("");
  const [done, setDone] = useState<{ id: string; text: string; h: number } | null>(null), main = useRef<HTMLDivElement>(null);
  // 卡片只会变高不会变矮：换到下一条时，下面「刚处理过」不跟着跳
  const [tall, setTall] = useState(420);
  const [small] = useState(() => matchMedia("(max-width: 900px)").matches);
  const all = data?.requests ?? [], count = all.filter((r) => r.status === "open").length;
  const list = all.filter((r) => (r.status === "open") === (tab === "open")).sort((a, b) => (tab === "open" ? (a.entry?.startsAt ?? 0) - (b.entry?.startsAt ?? 0) : b.createdAt - a.createdAt));
  const cur = list.find((r) => r.id === sel) ?? (small && !sel ? undefined : list[0]);
  const timer = useRef(0);
  const move = (id: string) => { clearTimeout(timer.current); setDone(null); setSel(id); invalidate("/requests"); };
  const finished = (r: RequestRow, text: string, closed: string[]) => {
    const rest = list.filter((x) => x.id !== r.id && !closed.includes(x.id)), i = list.indexOf(r);
    const h = main.current?.querySelector<HTMLElement>(".req-card")?.offsetHeight ?? 260;
    setTall((t) => Math.max(t, h)); setDone({ id: r.id, text, h });
    timer.current = window.setTimeout(() => move((rest.find((x) => list.indexOf(x) > i) ?? rest[0])?.id ?? ""), 620);
  };
  useEffect(() => () => { clearTimeout(timer.current); invalidate("/requests"); }, []);
  const past = all.filter((r) => r.status !== "open").sort((a, b) => (b.closedAt ?? b.createdAt) - (a.closedAt ?? a.createdAt));
  const card = cur && (done?.id === cur.id ? <div className="req-card finished" role="status" style={{ minHeight: done.h }}><i><Check size={26} strokeWidth={2.4} /></i><b>{done.text}</b></div> : <Card key={cur.id} r={cur} others={list.filter((o) => o.id !== cur.id && o.entryId === cur.entryId)} onDone={finished} onBack={(id) => { clearTimeout(timer.current); setDone(null); setTab("open"); setSel(id); }} />);
  // 上下键换一条
  const step = useRef((_: number) => {});
  step.current = (n) => { const i = list.findIndex((r) => r.id === cur?.id), to = list[i + n]; if (tab !== "open" || small || done || !to) return; move(to.id); requestAnimationFrame(() => document.querySelector<HTMLElement>(".req-nav [aria-current=true]")?.focus({ preventScroll: false })); };
  useEffect(() => { const f = (e: KeyboardEvent) => { const n = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0; if (!n || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest("input, textarea, [role=radiogroup], [role=combobox], [role=radio], dialog, .pop, .side")) return; e.preventDefault(); step.current(n); }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  return (
    <section className="requests">
      <Bar title="待处理"><Segmented label="状态" value={tab} onChange={setTab} options={[{ id: "open", label: `没处理${count ? ` ${count}` : ""}` }, { id: "past", label: "处理过" }]} /></Bar>
      {!data ? error ? <Failed text={error} retry={reload} /> : <Skeleton /> : !list.length ? <div className="empty"><p>{tab === "open" ? "都处理完了" : "还没有处理过的申请"}</p></div>
        : tab === "past" ? <ul className="req-past">{past.map((r) => <Past key={r.id} r={r} all={all} onBack={(id) => { setTab("open"); setSel(id); }} />)}</ul>
          : <div className="req-split"><ul className="req-nav">{list.map((r) => <li key={r.id}><button className={`k-${r.entry?.kind ?? "block"}${done?.id === r.id ? " done" : ""}`} aria-current={r.id === cur?.id} onClick={() => (small && r.id === cur?.id ? move("-") : move(r.id))}><i className="tile">{done?.id === r.id ? <Check size={16} /> : r.kind === "move" ? <ArrowLeftRight size={16} /> : <CalendarX2 size={16} />}</i><span><b>{short(r.who)}</b>{tail(r)}<small>{r.entry ? `${at(r.entry.startsAt)} ${r.entry.title}` : r.about ?? "已经不在课表里"}</small></span></button>{small && r.id === cur?.id && card}</li>)}</ul>{!small && <div className="req-main" ref={main} style={{ "--tall": `${tall}px` } as CSSProperties}>{card}{past.length > 0 && <><h3>刚处理过</h3><ul className="req-past">{past.slice(0, 3).map((r) => <Past key={r.id} r={r} all={all} onBack={(id) => { setTab("open"); setSel(id); }} />)}</ul></>}</div>}</div>}
    </section>
  );
}

/** 批的时候改了课表的，这里随时能撤回；一起办结的那几条一起回来 */
function useTakeBack(then?: (id: string) => void) {
  const toast = useToast();
  return (ids: string[], requests: string[]) => void call("POST", "/undo", { ids, requests }).then(() => { if (requests[0]) then?.(requests[0]); invalidate("/requests"); invalidate("/entries"); toast({ text: "已撤回，申请回到待处理" }); }, (x: Error) => toast({ text: x.message, bad: true }));
}

/** 「不同意」点错了：课表没动过，把申请放回待处理就行 */
function useReopen(then?: (id: string) => void) {
  const toast = useToast();
  return (id: string) => void call("POST", "/requests/reopen", { id }).then(() => { then?.(id); invalidate("/requests"); toast({ text: "已撤回，申请回到待处理" }); }, (x: Error) => toast({ text: x.message, bad: true }));
}

function Past({ r, all, onBack }: { onBack: (id: string) => void; r: RequestRow; all: RequestRow[] }) {
  const takeBack = useTakeBack(onBack), reopen = useReopen(onBack), { me } = useStaff();
  const { open } = useStaff(), e = r.entry, where = e ? `${slotText(e)} ${e.title}` : "";
  return (
    <li>
      <p><b>{short(r.who)}</b>{tail(r)}<span className="quiet">{r.about || where}</span></p>
      <p className="quiet">{[r.status === "done" ? "已同意" : r.status === "withdrawn" ? "对方撤回了" : "没同意", r.result && (TIER_TEXT[r.result] ?? r.result), r.reply && `回复「${r.reply}」`].filter(Boolean).join("，")}</p>
      {e && r.about && r.about !== where && <button className="req-entry" onClick={(ev) => open(e, ev.currentTarget)}>现在是 {where}</button>}
      {r.status === "rejected" && <SureButton className="btn sm ghost undo" sure="确定撤回" onSure={() => reopen(r.id)}><RotateCcw size={14} />撤回</SureButton>}
      {!!r.logs?.length && me.phase >= 3 && <SureButton className="btn sm ghost undo" sure="确定撤回" onSure={() => takeBack(r.logs!, [r.id, ...all.filter((x) => x.id !== r.id && x.logs?.join() === r.logs!.join()).map((x) => x.id)])}><RotateCcw size={14} />撤回</SureButton>}
    </li>);
}

function Card({ r, others, onDone, onBack }: { onBack: (id: string) => void; r: RequestRow; others: RequestRow[]; onDone: (r: RequestRow, text: string, closed: string[]) => void }) {
  const { now, me, open, name, people } = useStaff();
  const toast = useToast();
  const e = r.entry;
  // 收费按提申请的那一刻算，和对方看到的一样
  const fit = r.tier || (e ? cancellationTier({ startMs: e.startsAt }, r.createdAt, r.reason).tier : "提前取消-0%");
  const [tier, setTier] = useState(r.role === "student" && e?.kind !== "evening" ? fit : "");
  const [pick, setPick] = useState(r.want?.length ? 0 : -1);
  const [more, setMore] = useState(false);
  const [own, setOwn] = useState<{ day: number; min: number } | null>(null);
  const back = useRef<HTMLInputElement>(null), box = useRef<HTMLElement>(null), last = useRef(Date.now()), takeBack = useTakeBack(onBack), reopen = useReopen(onBack);
  // 刚换到这一条：按钮先灰一下，上一条的连点不会落到这里
  const [cold, setCold] = useState(true);
  useEffect(() => { const t = setTimeout(() => setCold(false), 280); return () => clearTimeout(t); }, []);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState(false);
  const [why, setWhy] = useState("");
  // 上一条办完换过来的：焦点跟到新的一条，键盘能接着办
  useEffect(() => { if (document.activeElement === document.body) box.current?.focus({ preventScroll: true }); }, []);
  const cover = r.kind === "leave" && r.role === "teacher" && !!e;
  const near = useEntries(dayStart(now), Math.max(dayStart(now) + 22 * DAY, cover ? e.startsAt + 16 * DAY : 0));
  const slots = useMemo(() => (r.kind === "move" && e && near.entries ? moveSlots(e, near.entries, now, r.note, r.want) : []), [r, e, near.entries, now]);
  // 老师来不了：先找人代，再挪时间，最后才是取消
  const ways = useMemo(() => (cover && near.entries ? leaveWays(e, r.personId, near.entries, now, dayStart(e.startsAt) + DAY, people) : []), [cover, near.entries, people]); // eslint-disable-line react-hooks/exhaustive-deps
  const way = ways[pick];
  const chosen = own ? (() => { const s = own.day + own.min * MINUTE; return e && s > now && s !== e.startsAt ? { startsAt: s, endsAt: s + e.endsAt - e.startsAt } : null; })() : r.kind === "move" ? slots[pick] ?? null : null;
  // 第 3 步之前课表在飞书里改，这里只把申请关掉；课已经被删的也一样
  const direct = me.phase >= 3 && !!e;
  const bad = own && chosen && e ? findConflicts({ ...e, ...chosen }, near.entries ?? []) : [];

  const finish = async (status: "done" | "rejected") => {
    // 一直在连点的，停下来再算
    const gap = Date.now() - last.current; last.current = Date.now();
    if (cold || gap < 280) return;
    if (status === "rejected" && !reply.trim()) { setWhy("不同意要写一句为什么，对方会看到"); back.current?.focus(); return; }
    const next = direct && status === "done" ? (way ? { ...way.entry, id: e.id } : r.kind === "move" ? { ...e, ...chosen! } : { ...e, seats: e.seats.map((s) => (r.role === "teacher" || s.students.includes(r.personId) ? { ...s, cancel: tier || "提前取消-0%" } : s)) }) : null;
    setBusy(true);
    try {
      const { logs, closed } = await call<{ logs?: string[]; closed?: string[] }>("POST", "/requests/resolve", { id: r.id, status, reply, requestId: requestId(), allowWarn: warn, ...(next ? { changes: [{ op: "update", id: e!.id, rev: e!.rev, entry: next }] } : {}) });
      const text = status === "rejected" ? "已回复，课表没动" : !direct ? "已告诉对方" : way && way.kind !== "cancel" ? `已改好，${way.title}` : r.kind === "move" ? `已改到 ${at(next!.startsAt)}` : "已取消这节课";
      invalidate("/entries");
      toast({ text: `${short(r.who)}：${text}`, action: logs?.length ? { label: "撤回", run: () => takeBack(logs, [r.id, ...(closed ?? []).filter((x) => x !== r.id)]) } : status === "rejected" ? { label: "撤回", run: () => reopen(r.id) } : undefined });
      onDone(r, text, closed ?? []);
    } catch (x) { if (x instanceof ApiError && x.extra.confirm) setWarn(true); if (x instanceof ApiError && x.extra.stale) invalidate("/"); toast({ text: (x as Error).message, bad: true }); setBusy(false); }
  };

  const mates = e ? [...studentsOf(e), ...teachersOf(e)].filter((x) => x !== r.personId).map((x) => short(name(x))).join("、") : "";
  const shown = more ? slots : slots.slice(0, 3);
  const option = (on: boolean, run: () => void, key: string, title: ReactNode, sub?: ReactNode) => <button key={key} role="radio" aria-checked={on} onClick={run}><b>{title}</b>{sub && <span>{sub}</span>}</button>;
  return (
    <article className="req-card" ref={box} tabIndex={-1} aria-label={`${short(r.who)}${actOf(r)}`}>
      <header><h2>{short(r.who)}{tail(r)}</h2><span className="quiet">{ago(now - r.createdAt)}</span></header>
      {e ? <p className="shift"><button className="req-entry" onClick={(ev) => open(e, ev.currentTarget)}><span className={chosen ? "gone" : ""}>{at(e.startsAt)}</span></button>{chosen && <><MoveRight size={18} /><b key={chosen.startsAt}>{at(chosen.startsAt)}</b></>}<span className="quiet">{e.title}{mates && `，${mates}`}</span></p>
        : <p className="quiet">{r.about ? `${r.about}，已经不在课表里` : "这节课已经不在课表里"}</p>}
      {r.note && <blockquote>{r.note}</blockquote>}
      {others.length > 0 && <p className="req-also"><CircleAlert size={14} />{others.map((o) => `${short(o.who)}也为这节课提了${o.kind === "move" ? "换时间" : "请假"}`).join("，")}，批一条，另一条一起办结</p>}
      {e && alongWith(e, r) > 0 && <p className="req-also"><CircleAlert size={14} />一起上课的另外 {alongWith(e, r)} 位也会改时间</p>}
      {r.kind === "move" ? near.entries && e && <div className="options" role="radiogroup" aria-label="改到">
        {!slots.length && <p className="quiet">三周内没有师生都空的时间，可以自选</p>}
        {shown.map((s, i) => option(!own && i === pick, () => { setOwn(null); setPick(i); }, String(s.startsAt), `${WEEKDAYS[weekday(s.startsAt)]} ${clock(s.startsAt)}`, `${dayLabel(s.startsAt)}${r.want?.includes(s.startsAt) ? "，对方挑的" : ""}`))}
        {more || slots.length <= 3 ? option(!!own, () => setOwn({ day: dayStart(Math.max(e.startsAt, now)), min: minuteOfDay(e.startsAt) }), "own", "自选时间") : <button className="rest" onClick={() => setMore(true)}><b>更多时间</b></button>}
        {own && <span className="own"><DatePick now={now} min={dayStart(now)} value={own.day} onChange={(day) => setOwn({ ...own, day })} /><TimePick label="开始" value={own.min} onChange={(min) => setOwn({ ...own, min })} />{!chosen ? <span className="quiet">选一个以后的、和原来不同的时间</span> : bad[0] && <span className="why">{conflictText(bad[0], name)}</span>}</span>}</div>
        : cover && direct ? <div className="options" role="radiogroup" aria-label="怎么安排">{ways.map((w, i) => option(i === pick, () => { setPick(i); setWarn(false); }, w.title, w.title, w.detail))}</div>
          : r.role === "student" && e && e.kind !== "evening" && <div className="req-field"><span>收费</span><Select className="btn sm" label="收费" value={tier} onChange={setTier} options={[fit, ...CANCEL_TIERS.filter((t) => t !== fit)].map((t) => ({ id: t as string, label: `${TIER_TEXT[t]}${t === fit ? "（按提申请时算）" : ""}` }))} /></div>}
      {e && near.entries && <Strip e={e} to={chosen} all={near.entries} cancel={r.kind === "leave" && (!cover || way?.kind === "cancel")} onPick={r.kind === "move" ? (t) => { setMore(true); setOwn({ day: dayStart(t), min: minuteOfDay(t) }); } : undefined} />}
      <footer>
        <input ref={back} value={reply} aria-invalid={!!why} onChange={(x) => { setReply(x.target.value); setWhy(""); }} placeholder="给对方回一句" aria-label="回复" />
        <button className="btn" disabled={busy} aria-disabled={cold} onClick={() => finish("rejected")}>不同意</button>
        <button className="btn primary" aria-disabled={cold} disabled={busy || (direct && cover && !way) || (direct && r.kind === "move" && (!chosen || bad.some((c) => c.level === "stop")))} onClick={() => finish("done")}>{!direct ? (e ? "已在飞书改好" : "知道了") : warn ? "仍然改" : r.kind === "move" ? "改时间" : cover && way?.kind !== "cancel" ? "就这样改" : "取消这节课"}</button>
        {why ? <span className="why">{why}</span> : direct && r.kind === "move" && !chosen && <span className="quiet req-hint">请先在上方选一个新时间，或点「不同意」</span>}
      </footer>
    </article>
  );
}

const OPEN = 8 * HOUR, LONG = 14 * HOUR;
/** 那天师生各有什么：旧的画虚线，要改去的画实心，一眼看出挤不挤 */
export function Strip({ e, to, all, cancel, onPick, max = 2 }: { /** 老师、学生各最多画几行；没画出来的人照样算进「都空」 */ max?: number; /** 点「都空」的地方就改到那里 */ onPick?: (t: number) => void; e: Entry; to: { startsAt: number; endsAt: number } | null; all: Entry[]; cancel: boolean }) {
  const { name } = useStaff();
  const day = dayStart(to?.startsAt ?? e.startsAt), who = [...teachersOf(e), ...studentsOf(e)], taken = (id: string) => all.some((x) => x.id !== e.id && x.startsAt < day + DAY && x.endsAt > day && !isCancelled(x) && (teachersOf(x).includes(id) || studentsOf(x).includes(id))), rows = [...[...teachersOf(e)].sort((x, y) => (teachersOf(e).length > max ? Number(taken(y)) - Number(taken(x)) : 0)).slice(0, max), ...studentsOf(e).slice(0, max)];
  const pos = (s: number, x: number) => { const l = Math.max(0, (s - day - OPEN) / LONG), r = Math.min(1, (x - day - OPEN) / LONG); return { left: `${l * 100}%`, width: `${Math.max(0, r - l) * 100}%` }; };
  const same = dayStart(e.startsAt) === day;
  // 这几个人都空着的时段铺一层浅蓝
  const busy = all.filter((x) => x.id !== e.id && x.startsAt < day + DAY && x.endsAt > day && !isCancelled(x) && [...teachersOf(x), ...studentsOf(x)].some((id) => who.includes(id))).sort((a, b) => a.startsAt - b.startsAt), open: [number, number][] = [];
  let t = day + OPEN;
  for (const x of busy) { if (x.startsAt > t) open.push([t, x.startsAt]); t = Math.max(t, x.endsAt); }
  if (t < day + OPEN + LONG) open.push([t, day + OPEN + LONG]);
  // 「都空」写在最宽、又没被这节课压住的那段
  const bare = open.filter((x) => ![e, ...(to ? [to] : [])].some((y) => y.startsAt < x[1] && y.endsAt > x[0]) && x[1] - x[0] >= 1.5 * HOUR), wide = bare.sort((a, b) => b[1] - b[0] - (a[1] - a[0]))[0];
  return (
    <div className="strip" aria-label={`${dayLabel(day)}的安排`}>
      <b>{dayLabel(day)}</b><div className="hours" aria-hidden>{[8, 12, 16, 20].map((h) => <span key={h} style={{ left: `${((h - 8) / 14) * 100}%` }}>{h}:00</span>)}</div>
      {rows.map((id, i) => <div className="strip-row" key={id}><span title={name(id)}>{short(name(id))}</span><div>
        {open.map((x) => <u key={x[0]} className={onPick && x[1] - x[0] >= e.endsAt - e.startsAt ? "can" : undefined} style={pos(x[0], x[1])} onClick={(ev) => { const len = e.endsAt - e.startsAt; if (!onPick || x[1] - x[0] < len) return; const b = ev.currentTarget.parentElement!.getBoundingClientRect(), at = day + OPEN + Math.floor(((ev.clientX - b.left) / b.width) * LONG / (HOUR / 2)) * (HOUR / 2); onPick(Math.min(Math.max(at, x[0]), x[1] - len)); }}>{i === 0 && x === wide && who.length > 1 && "都空"}</u>)}
        {all.filter((x) => x.id !== e.id && x.startsAt < day + DAY && x.endsAt > day && !isCancelled(x) && (teachersOf(x).includes(id) || studentsOf(x).includes(id))).map((x) => <i key={x.id} style={pos(x.startsAt, x.endsAt)} title={`${clock(x.startsAt)}–${clock(x.endsAt)} ${x.title}`}>{x.endsAt - x.startsAt >= 1.5 * HOUR && shortTitle(x.title)}</i>)}
        {same && <i className={to || cancel ? "was" : "to"} style={pos(e.startsAt, e.endsAt)}>{to || cancel || e.endsAt - e.startsAt < 1.5 * HOUR ? "" : clock(e.startsAt)}</i>}
        {to && <i className="to" key={to.startsAt} style={pos(to.startsAt, to.endsAt)}>{to.endsAt - to.startsAt < 1.5 * HOUR ? "" : clock(to.startsAt)}</i>}</div></div>)}
    </div>
  );
}
