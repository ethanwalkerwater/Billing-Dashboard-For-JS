import { Ban, Check, ChevronDown, ChevronLeft, ChevronRight, ListFilter, Plus, Search, SlidersHorizontal, Star, TriangleAlert } from "lucide-react";
import { createPortal } from "react-dom";
import { matches } from "@/domain/pinyin";
import { Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as RPointer, ReactNode } from "react";
import { clashSpots, conflictMap, findConflicts } from "@/domain/conflict";
import type { Conflict } from "@/domain/conflict";
import { planEntries } from "@/domain/plan";
import { DAY, HOUR, MINUTE, WEEKDAYS, addMonths, clock, dateKey, dayLabel, dayStart, fromMinutes, minuteOfDay, monthKey, monthRange, calendarSpan as span, weekStart, weekday } from "@/domain/time";
import { FAMILIES, KINDS, familyOf, isCancelled, studentsOf, teachersOf } from "@/domain/types";
import type { Entry, EntryInput, Family, Person } from "@/domain/types";
import { useGet } from "../client";
import type { PlanRow } from "../client";
import { useFlip } from "../motion";
import { ConflictMark, Failed, Glyph, MonthCal, Pop, Segmented, Skeleton, justShut, useToast } from "../ui";
import { Bar } from "./Bar";
import { QuickSync, pullSchedule } from "./Sync";
import { PersonBar } from "./Person";
import { foldNights, isClass, nightOf, shortTitle, unusual } from "@/domain/staff";
import { conflictText, scheduleRows, short, useStaff, whoLine } from "./model";
import type { Block } from "./model";

export type View = "day" | "week" | "month";
export type Mode = "teacher" | "student";
export interface BoardState { view: View; mode: Mode; day: number; who: string[]; hide: Family[]; drafts: boolean; /** 周视图收成时间条，全部老师放进一屏 */ dense?: boolean }
const CLOSE = DAY / MINUTE;
const HOUR_HEIGHT = 48;
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const during = (e: Entry, d: number) => e.startsAt < d + DAY && e.endsAt > d;
const allDay = (e: Entry) => e.endsAt - e.startsAt >= 10 * HOUR;

const span2 = (e: Entry) => (allDay(e) ? "整天" : span(e.startsAt, e.endsAt));
/** 草稿按学生存，同一节班课会有几份：课表上合成一条 */
function together(all: Block[], e: Block): Block[] {
  const i = e.kind === "one" ? -1 : all.findIndex((x) => x.kind === e.kind && x.startsAt === e.startsAt && x.endsAt === e.endsAt && x.title === e.title && x.place === e.place && teachersOf(x).join() === teachersOf(e).join());
  if (i < 0) all.push(e); else all[i] = { ...all[i], seats: [...all[i].seats, ...e.seats] };
  return all;
}
/** 天视图里老师名字下面那行：现在空到几点、上到几点 */
function gapText(list: Block[], day: number, now: number): string {
  const live = list.filter((e) => e.layer !== "ghost" && !isCancelled(e)).sort((a, b) => a.startsAt - b.startsAt);
  if (!live.length) return "";
  // 整天占着的直接说是什么事，不说「忙到 23:30」
  const whole = live.find(allDay);
  if (whole) return `整天${shortTitle(whole.title)}`;
  if (dayStart(now) !== day) return `${live.length} 个`;
  let end = 0;
  for (const e of live) if (e.startsAt <= Math.max(now, end) && e.endsAt > now) end = Math.max(end, e.endsAt);
  if (end) return `忙到 ${clock(end)}`;
  const next = live.find((e) => e.startsAt > now);
  return next ? `空到 ${clock(next.startsAt)}` : "今天没有了";
}

/** 课表跨月时按月读再合起来。每月重复最多往后看半年 */
const SPAN = [0, 1, 2, 3, 4, 5, 6];
export function useEntries(from: number, to: number) {
  const a = monthKey(from), b = monthKey(to - 1);
  const got = SPAN.map((n) => { const m = addMonths(a, n); return useGet<{ entries: Entry[]; syncedAt: number | null }>(m <= b ? `/entries?month=${m}` : null); }); // eslint-disable-line react-hooks/rules-of-hooks
  const data = got.map((x) => x.data);
  const entries = useMemo(() => (data[0] ? data.flatMap((d) => d?.entries ?? []) : undefined), data); // eslint-disable-line react-hooks/exhaustive-deps
  // 没从飞书读过的月份：空着不等于没课
  const unread = data.slice(0, 2).flatMap((d, i) => (d && !d.syncedAt ? [addMonths(a, i)] : []));
  return { entries, unread, error: got.map((x) => x.error).find(Boolean) ?? "", reload: got[0].reload };
}
export function Layers({ state, set }: { state: Pick<BoardState, "hide" | "drafts">; set: (p: Partial<BoardState>) => void }) {
  const { hide, drafts } = state;
  return <div className="layers" role="group" aria-label="显示哪些">
    {(Object.keys(FAMILIES) as Family[]).map((f) => <button key={f} className={`layer ${f}`} role="checkbox" aria-checked={!hide.includes(f)} onClick={() => set({ hide: hide.includes(f) ? hide.filter((x) => x !== f) : [...hide, f] })}><i><Check size={11} strokeWidth={3.4} /></i>{FAMILIES[f]}</button>)}
    <button className="layer draft" role="checkbox" aria-checked={drafts} onClick={() => set({ drafts: !drafts })}><i><Check size={11} strokeWidth={3.4} /></i>下月草稿</button>
  </div>;
}

export function Board({ side, state, set, ghosts, moving, fresh, ai, pins, pin, goPlans }: { side: HTMLElement | null; pins: string[]; pin: (ids: string[]) => void; goPlans: (month: string, who: string) => void; ai: ReactNode; moving: ReadonlySet<string>; state: BoardState; set: (p: Partial<BoardState>) => void; ghosts: Entry[]; fresh: ReadonlySet<string> }) {
  const { me, people, now, create, edit, name } = useStaff();
  const toast = useToast();
  const { view, mode, day, who, hide, drafts } = state;
  const [from, to] = view === "day" ? [day, day + DAY] : view === "week" ? [weekStart(day), weekStart(day) + 7 * DAY] : [weekStart(monthRange(monthKey(day))[0]), weekStart(monthRange(monthKey(day))[1] - 1) + 7 * DAY];
  const { entries: current, unread, error, reload } = useEntries(from, to);
  // 快照按开课月份存储。只在可见范围从月初开始时补读，避免影响编辑器等其他 useEntries 调用。
  const startsMonth = monthKey(from - 1) !== monthKey(from);
  const { data: previous, error: previousError, reload: retryPrevious } = useGet<{ entries: Entry[] }>(
    startsMonth ? "/entries?month=" + monthKey(from - 1) : null
  );
  const entries = useMemo(() => {
    if (!current || (startsMonth && !previous && !previousError)) return undefined;
    return previous ? [...previous.entries.filter(e => e.endsAt > from), ...current] : current;
  }, [current, startsMonth, previous, previousError, from]);
  const blank = me.phase === 4 ? undefined : unread.find((m) => view !== "month" || m === monthKey(day));
  const [reading, setReading] = useState(false);
  const read = async () => {
    if (!blank) return;
    setReading(true);
    try { await pullSchedule(blank); } catch (e) { toast({ text: (e as Error).message, bad: true }); }
    setReading(false);
  };
  const planMonth = monthKey(view === "month" ? day : to - 1);
  const plans = useGet<{ plans: PlanRow[] }>(drafts ? `/plans?month=${planMonth}` : null);
  const selectedPeople = useMemo(() => who.map((id) => people.find((p) => p.id === id)).filter((p): p is Person => !!p), [who, people]);
  const person = selectedPeople.length === 1 ? selectedPeople[0] : undefined;
  const [byLoad, setByLoad] = useState(false);
  const [calMonth, setCalMonth] = useState(monthKey(day));
  useEffect(() => setCalMonth(monthKey(day)), [day]);

  const { blocks, clashes } = useMemo(() => {
    const inside = (e: Entry) => e.startsAt < to && e.endsAt > from && (!selectedPeople.length || selectedPeople.some((p) => (p.role === "teacher" ? teachersOf(e) : studentsOf(e)).includes(p.id)));
    const live = (entries ?? []).filter(inside);
    const draft = (plans.data?.plans ?? []).flatMap((p) => planEntries(p).map((e): Block => ({ ...e, layer: "draft", planId: p.id }))).filter(inside).reduce<Block[]>(together, []);
    const all: Block[] = [...live.map((e): Block => ({ ...e, layer: "live" })), ...draft, ...ghosts.filter(inside).map((e): Block => ({ ...e, layer: "ghost" }))];
    return { blocks: all.filter((e) => e.layer === "ghost" || !hide.includes(familyOf(e.kind))).sort((a, b) => a.startsAt - b.startsAt || a.id.localeCompare(b.id)), clashes: conflictMap(live) };
  }, [entries, plans.data, ghosts, selectedPeople, from, to, hide]);

  // AI 给出方案时跳到方案所在的那一周
  const target = ghosts[0]?.startsAt;
  useEffect(() => { if (target !== undefined && (target < from || target >= to)) set({ day: dayStart(target) }); }, [target]); // eslint-disable-line react-hooks/exhaustive-deps

  // 方案落在屏幕外、或者压在 AI 面板下面：把第一处滚出来
  useEffect(() => { if (target === undefined) return; const t = setTimeout(() => root.current?.querySelector(".chip.ghost")?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: document.documentElement.dataset.motion === "on" ? "smooth" : "auto" }), 60); return () => clearTimeout(t); }, [ghosts, entries]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = (n: number) => set({ day: view === "month" ? monthRange(addMonths(monthKey(day), n))[0] : day + n * (view === "week" ? 7 : 1) * DAY });
  const title = view === "month" ? `${dateKey(day).slice(0, 4)}年${Number(dateKey(day).slice(5, 7))}月` : view === "day" ? `${dayLabel(day)} ${WEEKDAYS[weekday(day)]}` : `${dayLabel(from).slice(0, -1)}–${monthKey(from) === monthKey(to - DAY) ? dayLabel(to - DAY).split("月")[1] : dayLabel(to - DAY)}`;
  const root = useRef<HTMLDivElement>(null);
  const revealDay = (d: number) => {
    const canvas = root.current;
    if (!canvas || canvas.scrollWidth <= canvas.clientWidth) return;
    const column = canvas.querySelector<HTMLElement>(".m-head button, .g-head > div");
    if (column) canvas.scrollLeft = weekday(d) * column.offsetWidth;
  };
  const today = () => { set({ day: dayStart(now) }); if (view === "week") revealDay(now); };
  const drag = useDrag(entries ?? []);

  const clashBtn = useRef<HTMLButtonElement>(null), [listing, setListing] = useState(false);
  const spots = useMemo(() => clashSpots(clashes).filter((s) => s.some((id) => blocks.some((e) => e.id === id))), [clashes, blocks]);
  const find = (id: string) => {
    const el = root.current?.querySelector<HTMLElement>(`[data-flip="${id}"], [data-flip^="${id}@"]`);
    if (!el) { const e = blocks.find((x) => x.id === id); if (e) set({ view: "day", day: dayStart(e.startsAt) }); return; }
    el.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" }); el.focus({ preventScroll: true });
    el.classList.remove("look"); void el.offsetWidth; el.classList.add("look");
  };

  // 打开草稿就跳到下个月，关掉回到原来那一周
  const before = useRef<number | null>(null), shown = useRef(drafts);
  useEffect(() => {
    if (shown.current === drafts) return;
    shown.current = drafts;
    if (ghosts.length) { before.current = null; return; }
    if (!drafts) { if (before.current !== null) set({ day: before.current }); before.current = null; return; }
    const first = monthRange(addMonths(monthKey(now), 1))[0];
    if (to > first) return;
    before.current = day;
    set({ day: view === "month" ? first : first + ((7 - weekday(first)) % 7) * DAY });
  }, [drafts]); // eslint-disable-line react-hooks/exhaustive-deps

  const dayList = view === "day" && matchMedia("(max-width: 900px)").matches;
  const grouped = useMemo(() => {
    if (person || view === "month" || dayList) return null;
    const list = view === "week" ? foldNights(blocks) : blocks;
    return scheduleRows(list, people, mode, selectedPeople);
  }, [person, view, dayList, blocks, people, mode, selectedPeople]);

  // 新的一页还在路上时先留着旧的，不闪一下空白
  const kept = useRef<{ body: ReactNode; key: string } | null>(null), pageKey = `${view}|${mode}|${from}|${who.join(",")}`;
  const body = !entries ? (error ? <Failed text={error} retry={reload} /> : kept.current?.body ?? <Skeleton rows={9} />)
    : view === "month" ? <MonthGrid {...{ blocks, clashes, spots, from, to, month: monthKey(day), person: selectedPeople.length > 0, student: person?.role === "student" ? person.id : undefined, pickDay: (d) => set({ view: "day", day: d }) }} />
      : person ? <PersonGrid {...{ blocks, clashes, from, to, drag, person: person.id }} />
          : !grouped ? <DayList day={day} blocks={blocks} clashes={clashes} />
          : view === "day" ? <DayLine {...{ grouped, clashes, day, drag, mode, selected: selectedPeople }} />
            : <WeekMatrix {...{ grouped, clashes, from, drag, mode, selected: selectedPeople, dense: !!state.dense, busy: byLoad, pickDay: (d) => set({ view: "day", day: d }), pickPerson: (id) => set({ who: [id] }) }} />;

  const shownKey = entries || error ? pageKey : kept.current?.key ?? pageKey;
  // 新的一页真正摆上来那一刻才算换页：旧页不重播，新页按方向进来，日程也不从旧页的位置飞过来
  const page = useRef({ key: "", view, from, dir: "" });
  if (page.current.key !== shownKey) { const was = page.current; page.current = { key: shownKey, view, from, dir: !was.key ? "" : was.view !== view ? "fade" : from > was.from ? "next" : from < was.from ? "prev" : "" }; }
  const dir = page.current.dir;
  const weekReady = view === "week" && !!entries;
  useLayoutEffect(() => { if (weekReady) revealDay(day); }, [weekReady, shownKey, day]);
  // 只在换页时定位。课表刷新、打开编辑器或筛选图层时保留手动滚动位置。
  useLayoutEffect(() => {
    const canvas = root.current;
    if (!canvas || shownKey !== pageKey || !entries) return;
    const line = canvas.querySelector<HTMLElement>(".line");
    const grid = canvas.querySelector(".g-body");
    const first = Math.min(...blocks.filter(e => !allDay(e) && !isCancelled(e))
      .map(e => e.startsAt < from ? 0 : minuteOfDay(e.startsAt)));
    const hour = first >= 22 * 60 && isFinite(first) ? 19 : Math.min(8, Math.max(0, Math.floor(first / 60) - 1));
    if (line) line.scrollLeft = hour * (line.querySelector(".line-head div")?.clientWidth ?? 0) / 24;
    const y = grid ? Math.max(0, hour * HOUR_HEIGHT - 10) : 0;
    if (getComputedStyle(canvas).overflowY === "auto") canvas.scrollTop = y;
    else window.scrollTo(0, y);
  }, [shownKey, !!entries, !!person]);
  useFlip(root, `${shownKey}|${hide.join()}|${drafts}`, fresh);
  useEffect(() => { if (entries) kept.current = { body, key: pageKey }; });
  const showBtn = useRef<HTMLButtonElement>(null), [layers, setLayers] = useState(false);
  const filterBtn = useRef<HTMLButtonElement>(null), [filterOpen, setFilterOpen] = useState(false);
  const seedAt = { startsAt: Math.max(day, dayStart(now)) + 15 * HOUR };
  const fresh1 = () => create({ ...seedAt, teachers: selectedPeople.filter((p) => p.role === "teacher").map((p) => p.id), students: selectedPeople.filter((p) => p.role === "student").map((p) => p.id) });
  // 键盘：N 新建，T 回今天，左右翻页，1/2/3 换天周月
  const keys = useRef<Record<string, () => void>>({});
  keys.current = { n: fresh1, "/": () => { if (!side) setFilterOpen(true); requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".roster input")?.focus()); }, t: today, ArrowLeft: () => go(-1), ArrowRight: () => go(1), "1": () => set({ view: "day" }), "2": () => set({ view: "week" }), "3": () => set({ view: "month" }), d: () => set({ view: "day" }), w: () => set({ view: "week" }), m: () => set({ view: "month" }) };
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest("input, textarea, [role=radiogroup], [role=combobox], .mc, dialog, .pop, .ai")) return; const run = keys.current[e.key]; if (run) { e.preventDefault(); run(); } }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);

  const filters = <>
    {side && <MonthCal month={calMonth} setMonth={setCalMonth} now={now} value={day}
      marks={(d) => view === "week" && d >= from && d < to ? { label: "这一周" } : undefined} onPick={(day) => set({ day })} />}
    <Roster {...{ mode, who, pins, set }} />
  </>;
  const activeFilters = hide.length + (drafts ? 1 : 0) + (view === "week" && !person ? (byLoad ? 1 : 0) + (state.dense ? 1 : 0) : 0);
  const options = <>
      <button ref={showBtn} className="btn sm ghost view-settings" data-active={activeFilters > 0 || undefined} aria-label="图层与视图" title="图层与视图" aria-expanded={layers} onClick={() => setLayers(!layers)}>
        <SlidersHorizontal size={15} /><span>图层与视图</span>{activeFilters > 0 && <em className="fbadge">{activeFilters}</em>}
      </button>
      {layers && <Pop at={showBtn} focus onClose={() => setLayers(false)} label="图层与视图" className="display-settings">
        <div className="ds-sec">显示图层</div>
        <Layers state={state} set={set} />
        {view === "week" && !person && <>
          <hr />
          <div className="ds-sec">周视图选项</div>
          <label><input type="checkbox" checked={byLoad} onChange={() => setByLoad(!byLoad)} />按课时从多到少</label>
          <label><input type="checkbox" checked={!!state.dense} onChange={() => {
            try { localStorage.setItem("week-dense", state.dense ? "" : "1"); } catch { /* 只保留本次 */ }
            set({ dense: !state.dense });
          }} />紧凑周视图</label>
        </>}
      </Pop>}
  </>;
  return (
    <section className="board">
      {side && createPortal(filters, side)}
      <Bar title={title}>
        <div className="step"><button className="icon" aria-label="往前" onClick={() => go(-1)}><ChevronLeft size={17} /></button><button className="icon" aria-label="往后" onClick={() => go(1)}><ChevronRight size={17} /></button><button className="btn sm" title="T" onClick={today}>今天</button></div>
        <div className="board-filters">
          {options}
          {spots.length > 0 && <button ref={clashBtn} className="clash-count" aria-label={`${spots.length} 处撞课`} aria-expanded={listing} onClick={() => setListing(!listing)}><span className="mark stop"><TriangleAlert size={14} strokeWidth={2.3} />{spots.length}<span>处撞课</span></span></button>}
          {listing && spots.length > 0 && <Pop at={clashBtn} onClose={() => setListing(false)} label="撞课" className="clash-list"><ul>{spots.map((s) => { const es = s.flatMap((id) => blocks.filter((e) => e.id === id)).sort((a, b) => a.startsAt - b.startsAt); return <li key={s[0]}><h3>{dayLabel(es[0].startsAt)} {WEEKDAYS[weekday(es[0].startsAt)]}</h3>{es.map((e) => <div key={e.id} className={`k-${e.kind}`}><i className="tile"><Glyph kind={e.kind} size={14} /></i><button className="it" onClick={() => { setListing(false); find(e.id); }}><b>{span2(e)}</b><span>{[...new Set([shortTitle(e.title), teachersOf(e).map(short).join("、"), whoLine(e, name)])].filter(Boolean).join("，")}</span></button><button className="btn sm" onClick={() => { setListing(false); edit(e); }}>改时间</button></div>)}<p className="why">{[...new Set((clashes.get(s[0]) ?? []).map((c) => name(c.who)))].map(short).join("、")}同时有两处</p></li>; })}</ul></Pop>}
        </div>
        <div className="grow" />
        <div className="board-options">
          {person && <PersonBar key={person.id} withDrafts={() => set({ drafts: true })} {...{ drafts, person, day, from, to, pins, pin, goPlans }} />}
          <QuickSync />
          {!side && <button ref={filterBtn} className="btn sm ghost filter-trigger" aria-label="筛选人员" data-active={!!who.length || undefined} aria-expanded={filterOpen} onClick={() => setFilterOpen(!filterOpen)}><ListFilter size={16} /><span className="filter-label">人员</span>{who.length > 1 && <span>{who.length}</span>}</button>}
          {!side && filterOpen && <Pop at={filterBtn} focus label="筛选人员" className="filter-panel" onClose={() => setFilterOpen(false)}>{filters}</Pop>}
          <Segmented label="课表视图" value={view} onChange={(v) => set({ view: v })} options={[{ id: "day", label: "日" }, { id: "week", label: "周" }, { id: "month", label: "月" }]} />
          {ai}
          <button className="btn primary new" aria-label="新建" title="N" onClick={fresh1}><Plus size={16} strokeWidth={2.4} /><span>新建</span></button>
        </div>
      </Bar>
      {blank && <div className="unread" role="status"><b>{Number(blank.slice(5))} 月的课还没从飞书读进来</b><button className="btn sm" disabled={reading} onClick={() => void read()}>{reading ? "正在读飞书" : "读进来"}</button></div>}
      {startsMonth && previousError && <div className="unread" role="status"><b>上月课表读取失败，月初续课可能不完整</b><button className="btn sm" onClick={() => void retryPrevious()}>重试</button></div>}
      <MovingCtx.Provider value={moving}><div className={`canvas ${dir}`} key={shownKey} ref={root}>{body}</div></MovingCtx.Provider>
      {drag.tip}
    </section>
  );
}

/** AI 方案里要被挪走的，先淡下去 */
const MovingCtx = createContext<ReadonlySet<string>>(new Set());
type Clashes = Map<string, Conflict[]>;
type Drag = ReturnType<typeof useDrag>;

function Chip({ e, clashes, drag, flip, style, className = "", person, row, continuation }: { continuation?: boolean; row?: string; e: Block; clashes: Clashes; drag?: Drag; flip: string; style?: CSSProperties; className?: string; person?: string }) {
  const { open, edit, name, create } = useStaff();
  const off = isCancelled(e), leaving = useContext(MovingCtx).has(e.id);
  const clash = e.layer === "live" ? clashes.get(e.id) : undefined;
  const label = `${continuation ? "前一天续课，" : ""}${e.layer === "ghost" ? "建议，" : ""}${KINDS[e.kind].label}，${e.title}，${span(e.startsAt, e.endsAt)}，${whoLine(e, name)}${off ? "，已取消" : ""}${clash ? "，撞课" : ""}${e.layer === "draft" ? "，草稿" : ""}`;
  const line = /one-line|bit/.test(className), isBit = /\bbit\b/.test(className), solo = !person && ["one", "drill", "exam"].includes(e.kind) && studentsOf(e).length > 0;
  const studentOut = e.kind === "block" && line && allDay(e) && studentsOf(e).length > 0;
  const sub = person && teachersOf(e)[0] !== person ? [teachersOf(e).join("、"), e.place].filter(Boolean).join(" · ") : e.kind === "evening" ? (studentsOf(e).length > 1 ? `${studentsOf(e).length} 人` : studentsOf(e).length ? whoLine(e, name) : `到${clock(e.endsAt)}`) : whoLine(e, name, row);
  const live = e.layer === "live";
  const suggested = e.layer === "ghost" && !line;
  const action = e.layer === "ghost" && e.suggestion;
  const inspect = (target: HTMLButtonElement) => {
    if (drag?.moved()) return;
    if (!action) return open(e, target);
    create({
      kind: "one", startsAt: e.startsAt, endsAt: e.endsAt, teachers: teachersOf(e), students: studentsOf(e),
      title: e.title === "一对一" ? "" : e.title, place: e.place,
    });
  };
  return (
    <button className={`chip k-${e.kind} ${e.layer}${off ? " off" : ""}${leaving ? " moving" : ""}${clash ? " clash" : ""} ${className}`} style={style} data-advice={action || undefined} data-flip={flip} data-rev={e.rev} data-drag={drag?.id === e.id || undefined} aria-label={action ? action + "，" + label : label}
      title={action ? (action === "确认改期" ? "与学生确认改期后，点击填写新建日程" : "点击填写新建日程") : clash ? clash.map((c) => conflictText(c, name)).join("\n") : `${span(e.startsAt, e.endsAt)} ${[e.title, whoLine(e, name)].filter(Boolean).join("，")}`}
      onPointerDown={live && drag && !off ? (ev) => drag.start(ev, e) : undefined} onClick={(ev) => inspect(ev.currentTarget)} onDoubleClick={(ev) => { ev.stopPropagation(); if (live) edit(e); }}>
      <span className="chip-t">{suggested && <small>{action === "确认改期" ? "待确认" : "建议"}</small>}{e.kind !== "one" && <Glyph kind={e.kind} />}{!studentOut && <time>{continuation ? "续至 " + clock(e.endsAt) : suggested ? span2(e) : allDay(e) ? "整天" : clock(e.startsAt)}</time>}<b>{suggested ? "" : studentOut ? `${shortTitle(e.title)} · ${whoLine(e, name)}` : line && solo ? whoLine(e, name) : e.kind === "evening" && !studentsOf(e).length ? "值班" : shortTitle(e.title)}</b>{clash && !isBit && <em className="clash-tag" aria-hidden>撞</em>}</span>
      {!studentOut && (line ? <span className="chip-s">{solo ? shortTitle(e.title) : sub}</span> : sub && <span className="chip-s">{sub}</span>)}
    </button>
  );
}

/** 空白处指着几点（按半小时）；指到哪就在哪画一个淡淡的框，点一下就在那里新建 */
function aimed(ev: { clientX: number; clientY: number; currentTarget: HTMLElement }, axis: "x" | "y") {
  const r = ev.currentTarget.getBoundingClientRect(), k = axis === "x" ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
  return Math.max(0, Math.min(CLOSE - 30, Math.floor((k * CLOSE) / 30) * 30));
}
function aim(ev: RPointer<HTMLElement>, axis: "x" | "y") {
  const c = ev.currentTarget;
  if (ev.target !== c || ev.pointerType === "touch" || ev.buttons) { delete c.dataset.t; return; }
  const m = aimed(ev, axis);
  c.dataset.t = fromMinutes(m); c.style.setProperty("--at", `${(m / CLOSE) * 100}%`);
}

let pulledAt = 0;
/** 在空白处按住拖：从按下的地方画到松手的地方，15 分钟一格 */
function pull(ev: RPointer<HTMLElement>, axis: "x" | "y", done: (from: number, to: number) => void) {
  const c = ev.currentTarget;
  if (ev.target !== c || ev.button || ev.pointerType === "touch") return;
  const r = c.getBoundingClientRect(), x0 = ev.clientX, y0 = ev.clientY, pct = (m: number) => `${(m / CLOSE) * 100}%`;
  const at = (m: { clientX: number; clientY: number }, to = Math.round) => Math.max(0, Math.min(CLOSE, to(((axis === "x" ? (m.clientX - r.left) / r.width : (m.clientY - r.top) / r.height) * CLOSE) / 15) * 15));
  const first = Math.min(CLOSE - 15, at(ev, Math.floor));
  let box: HTMLElement | null = null, a = first, b = first;
  const move = (m: PointerEvent) => {
    if (!box && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
    if (!box) { box = document.createElement("i"); box.className = `pulling ${axis}`; delete c.dataset.t; c.append(box); }
    const n = at(m); a = Math.min(first, n); b = Math.max(first + 15, n);
    box.style.setProperty("--a", pct(a)); box.style.setProperty("--b", `calc(${pct(b)} - ${pct(a)})`); box.textContent = `${fromMinutes(a)}–${fromMinutes(b)}`;
  };
  const end = (keep: boolean) => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", off); removeEventListener("keydown", key, true); if (!box) return; box.remove(); pulledAt = Date.now(); if (keep) done(a, b); };
  const up = () => end(true), off = () => end(false), key = (k: KeyboardEvent) => { if (k.key === "Escape") { k.stopPropagation(); end(false); } };
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", off); addEventListener("keydown", key, true);
}
const justPulled = () => Date.now() - pulledAt < 120;

/** 切换名单保留勾选，方便师生交叉比较；清空后按当前身份看全表。 */
function Roster({ mode, who, pins, set }: { mode: Mode; who: string[]; pins: string[]; set: (p: Partial<BoardState>) => void }) {
  const { people } = useStaff();
  const [q, setQ] = useState("");
  const list = useMemo(() => people.filter((p) => p.active && p.role === mode &&
    matches(`${p.name}${p.code ?? ""}${p.subjects?.join("") ?? ""}`, q.trim().toLowerCase()))
    .sort((a, b) => Number(pins.includes(b.id)) - Number(pins.includes(a.id))), [people, mode, q, pins]);
  const toggle = (id: string) => set({ who: who.includes(id) ? who.filter((v) => v !== id) : [...who, id] });
  return <div className="roster">
    <Segmented wide label="课表视角" value={mode} onChange={(mode) => { setQ(""); set({ mode }); }} options={[{ id: "teacher", label: "老师" }, { id: "student", label: "学生" }]} />
    <label className="search"><Search size={15} /><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={mode === "teacher" ? "搜索老师或科目" : "搜索学生或学号"} aria-label="搜索人员" /></label>
    {who.length > 0 && <div className="roster-count">已选 {who.length} 人<button onClick={() => { setQ(""); set({ who: [] }); }}>清空</button></div>}
    <ul className="vf-list" key={mode + q}>
      {list.map((p) => {
        const on = who.includes(p.id);
        return <li key={p.id}><button role="checkbox" aria-checked={on} className={on ? "on" : ""} onClick={() => toggle(p.id)}>
          <i className="chk">{on && <Check size={12} strokeWidth={3} />}</i>
          <b>{p.name}</b>{pins.includes(p.id) && <Star size={12} fill="currentColor" />}
          <span className="meta">{mode === "teacher" ? p.subjects?.slice(0, 2).join("、") : p.code}</span>
        </button></li>;
      })}
      {!list.length && <li className="quiet">没有匹配的人员</li>}
    </ul>
  </div>;
}

/** 一天：横轴是时间，一位老师或学生一行 */
function DayLine({ grouped, clashes, day, drag, mode, selected }: { mode: Mode; selected: Person[]; grouped: ReturnType<typeof scheduleRows>; clashes: Clashes; day: number; drag: Drag }) {
  const { people, now, create } = useStaff();
  const { blocks, rows: all, every, loose } = grouped;
  const rows = [...all.filter(([, l]) => l.length), ...all.filter(([, l]) => !l.length)];
  const hours = [...HOURS, 24].map(h => h * 60);
  const pos = (e: Entry): CSSProperties => {
    const a = Math.max(0, (e.startsAt - day) / MINUTE), b = Math.min(CLOSE, (e.endsAt - day) / MINUTE);
    return { left: `${(a / CLOSE) * 100}%`, width: `calc(${((b - a) / CLOSE) * 100}% - 3px)` };
  };
  const nowAt = now >= day && now < day + DAY ? (now - day) / DAY : null;
  const seedFor = (p: Person) => (p.role === "teacher" ? { teachers: [p.id] } : { students: [p.id] });
  return (
    <div className="line">
      <div className="line-head"><span /><div>{nowAt !== null && <time className="now-t" style={{ left: `${nowAt * 100}%` }}>{clock(now)}</time>}{hours.map((h, i) => <span key={h} hidden={nowAt !== null && Math.abs(nowAt - i / (hours.length - 1)) < .035} style={{ left: `${(i / (hours.length - 1)) * 100}%` }}>{fromMinutes(h)}</span>)}</div></div>
      <div className="line-all">{nowAt !== null && <i className="gone-by" style={{ width: `calc((100% - var(--who)) * ${nowAt})` }} />}{nowAt !== null && <i className="now-x" style={{ left: `calc(var(--who) + (100% - var(--who)) * ${nowAt})` }} />}
      {!selected.length && mode === "teacher" && loose.map(([label, list]) => { const day1 = list.filter((e) => !allDay(e)), whole = list.filter(allDay), lanes = laneOf(day1); return <Fragment key={label}>
        {whole.length > 0 && <div className="line-off"><span className="who soft">{label}</span><div>{whole.map((e) => <Chip key={e.id} e={e} clashes={clashes} flip={e.id} className="flat" />)}</div></div>}
        {label === KINDS.evening.label && day1.length > 1 ? [...new Set(day1.map((e) => e.place))].map((place) => <NightRow key={place} list={day1.filter((e) => e.place === place)} duty={blocks.filter((e) => e.kind === "evening" && e.place === place && teachersOf(e).length > 0 && !isCancelled(e))} {...{ place, clashes, pos, day }} />)
          : day1.length > 0 && <div className="line-row"><span className="who soft">{label}</span><div className="track" style={{ height: 8 + lanes.count * 44 }}>{day1.map((e) => <Chip key={e.id} e={e} clashes={clashes} flip={e.id} style={{ ...pos(e), top: 4 + lanes.at.get(e.id)! * 44 }} />)}</div></div>}</Fragment>; })}
      {!selected.length && mode === "teacher" && every.length > 0 && <div className="line-row"><span className="who soft">全体老师</span><div className="track" style={{ height: 52 }}>{every.map((e) => <Chip key={e.id} e={e} clashes={clashes} flip={e.id} style={pos(e)} />)}</div></div>}
      <div className="line-body">
        {rows.map(([p, list]) => {
          const lanes = laneOf(list);
          return (
            <div className={`line-row${list.length ? "" : " idle"}`} key={p.id}>
              <span className="who"><b>{selected.length > 1 && <em className={`rtag ${p.role}`}>{p.role === "teacher" ? "师" : "生"}</em>}{short(p.name)}</b><small>{gapText(list, day, now)}</small></span>
              <div className="track" style={{ height: 8 + lanes.count * 44 }} data-cell data-teacher={p.role === "teacher" ? p.id : undefined} data-day={day} data-axis="x"
                onPointerMove={(ev) => aim(ev, "x")} onPointerLeave={(ev) => { delete ev.currentTarget.dataset.t; }}
                onPointerDown={(ev) => { if (!justShut()) pull(ev, "x", (a, b) => create({ startsAt: day + a * MINUTE, endsAt: day + b * MINUTE, ...seedFor(p) })); }}
                onClick={(ev) => { if (ev.target !== ev.currentTarget || drag.moved() || justShut() || justPulled()) return; create({ startsAt: day + aimed(ev, "x") * MINUTE, ...seedFor(p) }); }}>
                {list.map((e) => <Chip key={e.id} e={e} clashes={clashes} drag={p.role === "teacher" && e.startsAt >= day ? drag : undefined} continuation={e.startsAt < day} row={p.id} person={p.role === "student" ? p.id : undefined} flip={`${e.id}@${p.id}`} style={{ ...pos(e), top: 4 + lanes.at.get(e.id)! * 44 }} />)}
              </div>
            </div>
          );
        })}
        {!rows.length && <p className="none">{people.length ? "这一天没有安排" : "还没有名单"}</p>}
      </div></div>
    </div>
  );
}

/** 晚托合成一行：上面几点有几个学生，下面谁在值班、哪段没人值；点开再看每一位 */
function NightRow({ list, duty, place, clashes, pos, day }: { list: Block[]; duty: Block[]; place: string; clashes: Clashes; pos: (e: Entry) => CSSProperties; day: number }) {
  const bad = list.some((e) => clashes.has(e.id)), [open, setOpen] = useState(bad), lanes = laneOf(list), shifts = laneOf(duty), rows = Math.max(1, shifts.count), { counts, gaps, total } = nightOf(list, duty);
  const seg = (a: number, b: number) => pos({ startsAt: a, endsAt: b } as Entry), top = Math.max(1, ...counts.map((c) => c.n));
  return <div className="line-row night"><button className="who soft" aria-expanded={open} onClick={() => setOpen(!open)}><b>晚托班</b><small>{place} {total} 人<ChevronRight size={13} strokeWidth={2.4} /></small></button>
    {open ? <div className="track" style={{ height: 8 + lanes.count * 44 }}>{list.map((e) => <Chip key={e.id} e={e} clashes={clashes} flip={e.id} style={{ ...pos(e), top: 4 + lanes.at.get(e.id)! * 44 }} />)}</div>
      : <div className="track" style={{ height: 36 + rows * 24 }} onClick={() => setOpen(true)}>{counts.map((c) => <i key={c.from} className="nk" style={{ ...seg(c.from, c.to), bottom: "auto", top: 5 + 24 - (14 + (c.n / top) * 10), height: 14 + (c.n / top) * 10 }}>{c.n} 人</i>)}
        {duty.map((e) => <i key={e.id} className="nt" style={{ ...pos(e), top: 32 + shifts.at.get(e.id)! * 24 }}>{teachersOf(e).map(short).join("、")}</i>)}{gaps.map(([a, b]) => <i key={a} className="ng" style={seg(a, b)} title={`${clock(a)}–${clock(b)} 没有老师值班`}><TriangleAlert size={11} strokeWidth={2.4} />没人值班</i>)}</div>}</div>;
}

/** 手机上看一天：按时间往下排 */
function DayList({ day, blocks, clashes }: { day: number; blocks: Block[]; clashes: Clashes }) {
  const { now, open, name } = useStaff();
  if (!blocks.length) return <div className="empty"><p>这一天没有安排</p></div>;
  const at = blocks.findIndex((e) => e.startsAt > now), today = blocks.some((e) => dayStart(e.startsAt) === dayStart(now));
  return <div className="dl">{blocks.map((e, i) => <Fragment key={e.id}>{today && i === at && <div className="nowline">{clock(now)}</div>}
    <button className={`${isCancelled(e) ? "off" : ""}${e.endsAt <= now ? " past" : ""}`} onClick={(ev) => open(e, ev.currentTarget)}><time>{allDay(e) ? "整天" : <>{e.startsAt < day ? "续至" : clock(e.startsAt)}<span>{e.endsAt >= day + DAY && "次日 "}{clock(e.endsAt)}</span></>}</time><span className="g"><Glyph kind={e.kind} size={15} /></span><span><b>{e.title}</b><p>{[teachersOf(e).length > 3 ? `${teachersOf(e).length} 位老师` : teachersOf(e).join("、"), studentsOf(e).length > 0 && whoLine(e, name)].filter(Boolean).join("，")}</p></span>{clashes.has(e.id) ? <ConflictMark /> : e.layer === "draft" ? <span className="mark">草稿</span> : isCancelled(e) ? <span className="mark">已取消</span> : null}</button></Fragment>)}</div>;
}

/** 周视图同日多位学生「空出」折叠为一行，点击展开名单 */
function OutGroup({ day, list }: { day: number; list: Block[] }) {
  const { name, open } = useStaff();
  const ref = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState(false);
  return <>
    <button ref={ref} type="button" className="chip k-block one-line out-group" aria-expanded={shown} onClick={() => setShown(!shown)} title={list.map((e) => whoLine(e, name)).filter(Boolean).join("、")}>
      <span className="chip-t"><Ban size={12} strokeWidth={2.2} /><b>{list.length} 人空出</b></span>
      <ChevronDown size={12} strokeWidth={2.4} className="out-chev" />
    </button>
    {shown && <Pop at={ref} focus label={`${dayLabel(day)} 学生空出`} className="out-pop" onClose={() => setShown(false)}>
      <header><b>{dayLabel(day)} {WEEKDAYS[weekday(day)]} · 学生空出</b><span>{list.length} 人</span></header>
      <ul>{list.map((e) => <li key={e.id}><button type="button" onClick={(ev) => { setShown(false); open(e, ref.current ?? ev.currentTarget); }}><b>{whoLine(e, name) || shortTitle(e.title)}</b><span>{shortTitle(e.title)}</span></button></li>)}</ul>
    </Pop>}
  </>;
}

/** 一周：按老师、按学生，或按所选多位人员并排对比 */
function WeekMatrix({ grouped, clashes, from, drag, mode, selected, dense, busy, pickDay, pickPerson }: { mode: Mode; selected: Person[]; grouped: ReturnType<typeof scheduleRows>; dense: boolean; busy: boolean; clashes: Clashes; from: number; drag: Drag; pickDay: (d: number) => void; pickPerson: (id: string) => void }) {
  const { now, create } = useStaff();
  const { blocks: folded, rows: all, every, loose } = grouped;
  // 晚托、自习、考试、学生请假各有图形和名字，一周里合成一行，把高度留给老师
  const others = !selected.length && mode === "teacher" ? loose.flatMap(([, l]) => l) : [], MAX = dense ? 1 : 4;
  const days = Array.from({ length: 7 }, (_, i) => from + i * DAY);
  const on = (list: Block[], d: number) => list.filter((e) => allDay(e) ? dayStart(e.startsAt) === d : during(e, d));
  const today = dayStart(now);
  // 这周上几个小时：课、会、值班都算，占用和取消的不算
  const hours = new Map(all.map(([p, l]) => [p.id, l.reduce((n, e) => n + (e.layer === "live" && !isCancelled(e) && familyOf(e.kind) !== "block" ? (e.endsAt - e.startsAt) / HOUR : 0), 0)])), most = Math.max(1, ...hours.values());
  const rows = busy ? [...all].sort((x, y) => hours.get(y[0].id)! - hours.get(x[0].id)!) : all;
  const bit = (e: Entry, d: number): CSSProperties => { const a = Math.max(0, (e.startsAt - d) / MINUTE), b = Math.min(CLOSE, (e.endsAt - d) / MINUTE), k = 100 / CLOSE; return { left: `${a * k}%`, width: `calc(${(b - a) * k}% - 1px)` }; };
  const seedFor = (p: Person) => (p.role === "teacher" ? { teachers: [p.id] } : { students: [p.id] });
  return (
    <div className={`matrix${dense ? " dense" : ""}`}>
      <div className="m-head"><span className="axis-label">{selected.length ? "对比" : mode === "teacher" ? "老师" : "学生"}</span>{days.map((d, i) => { const n = folded.filter((e) => dayStart(e.startsAt) === d && e.layer === "live" && isClass(e)).length; return <button key={d} className={d === today ? "today" : ""} onClick={() => pickDay(d)}><span>{WEEKDAYS[i]}</span><b>{Number(dateKey(d).slice(8))}</b><small>{n ? `${n} 节` : ""}</small></button>; })}</div>
      {[...(!selected.length && mode === "teacher" && every.length ? [["全体老师", every] as const] : []), ...(others.length ? [["不分老师", others] as const] : [])].map(([label, list]) => <div className="m-row whole" key={label}><span className="who soft">{label}</span>{days.map((d) => {
        const l = on(list, d);
        const foldOuts = !dense && label === "不分老师" ? l.filter((e) => e.kind === "block" && allDay(e) && studentsOf(e).length > 0 && !clashes.has(e.id)) : [];
        const rest = foldOuts.length >= 2 ? l.filter((e) => !foldOuts.includes(e)) : l;
        const cap = foldOuts.length >= 2 ? MAX - 1 : MAX;
        return <div key={d} className={`cell${d === today ? " today" : ""}`}>
          {rest.slice(0, rest.length > cap && !dense ? cap - 1 : cap).map((e) => <Chip key={e.id} e={e} clashes={clashes} className="one-line" flip={e.id + "@" + d} continuation={e.startsAt < d} />)}
          {foldOuts.length >= 2 && <OutGroup day={d} list={foldOuts} />}
          {rest.length > cap && <button className="more" onClick={() => pickDay(d)}>{dense ? `+${rest.length - 1}` : `还有 ${rest.length - cap + 1} 个`}</button>}
        </div>;
      })}</div>)}
      {rows.map(([p, list]) => (
        <div className="m-row" key={p.id}>
          <button className="who" onClick={() => pickPerson(p.id)} title={`${p.name}，这周 ${Math.round(hours.get(p.id)! * 10) / 10} 小时`}>{selected.length > 1 && <em className={`rtag ${p.role}`}>{p.role === "teacher" ? "师" : "生"}</em>}<b>{short(p.name)}</b>{hours.get(p.id)! > 0 && <small>{Math.round(hours.get(p.id)!)}h</small>}<i style={{ width: `${(hours.get(p.id)! / most) * 100}%` }} /></button>
          {days.map((d) => dense ? (
            <div key={d} className={`cell slim${d === today ? " today" : ""}`} data-cell data-teacher={p.role === "teacher" ? p.id : undefined} data-day={d} data-axis="x" onPointerMove={(ev) => aim(ev, "x")} onPointerLeave={(ev) => { delete ev.currentTarget.dataset.t; }} onClick={(ev) => { if (ev.target !== ev.currentTarget || drag.moved() || justShut()) return; create({ startsAt: d + aimed(ev, "x") * MINUTE, ...seedFor(p) }); }}>
              {on(list, d).map((e) => <Chip key={e.id} e={e} clashes={clashes} drag={p.role === "teacher" && e.startsAt >= d ? drag : undefined} continuation={e.startsAt < d} row={p.id} person={p.role === "student" ? p.id : undefined} className="bit" style={bit(e, d)} flip={`${e.id}@${p.id}@${d}`} />)}
            </div>
          ) : (
            <div key={d} className={`cell${d === today ? " today" : ""}`} data-cell data-teacher={p.role === "teacher" ? p.id : undefined} data-day={d}>
              {on(list, d).map((e) => <Chip key={e.id} e={e} clashes={clashes} drag={p.role === "teacher" && e.startsAt >= d ? drag : undefined} continuation={e.startsAt < d} row={p.id} person={p.role === "student" ? p.id : undefined} className="one-line" flip={`${e.id}@${p.id}@${d}`} />)}
              <button className="add" aria-label={`${p.name} ${dayLabel(d)} 新建`} onClick={() => create({ startsAt: d + 15 * HOUR, ...seedFor(p) })}><Plus size={14} /></button>
            </div>
          ))}
        </div>
      ))}
      {!rows.length && <p className="none">这一周没有匹配的安排</p>}
    </div>
  );
}

/** 一个人的一周：竖轴是时间 */
function PersonGrid({ blocks, clashes, from, to, drag, person }: { blocks: Block[]; clashes: Clashes; from: number; to: number; drag: Drag; person: string }) {
  const { now, create, people } = useStaff();
  const days = Array.from({ length: (to - from) / DAY }, (_, i) => from + i * DAY);
  const H = HOUR_HEIGHT, today = dayStart(now), role = people.find((p) => p.id === person)?.role;
  return (
    <div className="grid" style={{ "--days": days.length, "--h": `${H}px` } as CSSProperties}>
      <div className="g-head"><span />{days.map((d) => <div key={d} className={d === today ? "today" : ""}><span>{WEEKDAYS[weekday(d)]}</span><b>{Number(dateKey(d).slice(8))}</b>{blocks.filter((e) => allDay(e) && e.startsAt < d + DAY && e.endsAt > d).map((e) => <Chip key={e.id} e={e} clashes={clashes} flip={e.id} className="flat" />)}</div>)}</div>
      <div className="g-body">
        <div className="g-hours">{HOURS.map((h) => <span key={h}>{fromMinutes(h * 60)}</span>)}</div>
        {days.map((d) => {
          const list = blocks.filter((e) => during(e, d) && !allDay(e));
          const lanes = laneOf(list);
          return (
            <div key={d} className={`g-day${d === today ? " today" : ""}`} data-cell data-day={d} data-axis="y" style={{ height: HOURS.length * H }}
              onPointerMove={(ev) => aim(ev, "y")} onPointerLeave={(ev) => { delete ev.currentTarget.dataset.t; }}
              onPointerDown={(ev) => { if (!justShut()) pull(ev, "y", (a, b) => create({ startsAt: d + a * MINUTE, endsAt: d + b * MINUTE, ...(role === "teacher" ? { teachers: [person] } : { students: [person] }) })); }}
              onClick={(ev) => { if (ev.target !== ev.currentTarget || drag.moved() || justShut() || justPulled()) return; create({ startsAt: d + aimed(ev, "y") * MINUTE, ...(role === "teacher" ? { teachers: [person] } : { students: [person] }) }); }}>
              {d === today && now > d && <i className="now-y" style={{ top: ((now - d) / MINUTE) * (H / 60) }} />}
              {list.map((e) => {
                const start = Math.max(e.startsAt, d), end = Math.min(e.endsAt, d + DAY);
                const g = lanes.group.get(e.id)!, w = 100 / g, tall = end - start >= HOUR;
                return <Chip key={e.id} e={e} clashes={clashes} drag={e.startsAt < d ? undefined : drag} flip={e.id + "@" + d} person={person} continuation={e.startsAt < d} className={tall ? "tall" : ""} style={{ top: (start - d) / HOUR * H + 1, height: Math.max(1, (end - start) / HOUR * H - 3), left: `${lanes.at.get(e.id)! * w}%`, width: `calc(${w}% - 4px)` }} />;
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 全校一天几十节，列哪三条都是随机的：画出几点忙，只点名撞课和全体会。选了某个人才逐条列 */
function MonthGrid({ blocks, clashes, spots, from, to, month, person, student, pickDay }: { student?: string; blocks: Block[]; clashes: Clashes; spots: string[][]; from: number; to: number; month: string; person: boolean; pickDay: (d: number) => void }) {
  const { now, people } = useStaff();
  const [tip, setTip] = useState<{ d: number; left: number; right: number; top: number } | null>(null), wait = useRef(0);
  useEffect(() => () => clearTimeout(wait.current), []);
  const days = useMemo(() => {
    const shown = person ? blocks : foldNights(blocks), staff = people.filter((p) => p.role === "teacher" && p.active).length;
    return Array.from({ length: Math.round((to - from) / DAY) }, (_, i) => from + i * DAY).map((d) => {
      const list = shown.filter((e) => allDay(e) ? dayStart(e.startsAt) === d : during(e, d)).sort((a, b) => a.startsAt - b.startsAt), live = list.filter((e) => e.startsAt >= d && e.layer === "live" && !isCancelled(e));
      const at = (h: number, of: (e: Block) => boolean) => list.filter((e) => !allDay(e) && !isCancelled(e) && of(e) && e.startsAt < d + (h + 1) * HOUR && e.endsAt > d + h * HOUR).length;
      const night = (e: Block) => e.kind === "evening" || e.kind === "drill", isLive = (e: Block) => e.layer === "live";
      // 只有一处撞课就把撞的两节都列出来
      const near = spots.map((s) => list.filter((e) => s.includes(e.id))).filter((l) => l.length), hit = near.length === 1 ? near[0].slice(0, 2) : near.map((l) => l[0]), every = live.filter((e) => teachersOf(e).length >= Math.max(5, staff * 0.6));
      return { d, list, bars: person ? [] : HOURS.map((h) => ({ h, l: at(h, (e) => isLive(e) && isClass(e) && !night(e)), n: at(h, (e) => isLive(e) && isClass(e) && night(e)), m: at(h, (e) => isLive(e) && familyOf(e.kind) === "meeting"), f: at(h, (e) => e.layer !== "live") })), lessons: live.filter(isClass).length, meets: live.filter((e) => familyOf(e.kind) === "meeting").length, draft: list.filter((e) => e.startsAt >= d && e.layer === "draft").length, hit, every };
    });
  }, [blocks, spots, from, to, person, people]);
  const top = Math.max(1, ...days.flatMap((x) => x.bars.map(tall)));
  return (
    <div className="month">
      {!person && <div className="mo-key" aria-hidden><span>时段密度 00:00</span><i /><span>24:00</span><span className="k l">课程</span><span className="k n">晚托、刷题</span><span className="k m">会议</span>{days.some((x) => x.draft) && <span className="k f">草稿</span>}</div>}
      <div className="mo-head">{WEEKDAYS.map((w) => <span key={w}>{w}</span>)}</div>
      <div className="mo-body">{days.map(({ d, list, bars, lessons, meets, draft, hit, every }) => {
        const max = 4, cap = list.length > max ? max - 1 : max, peak = bars.reduce((a, b) => (tall(b) > tall(a) ? b : a), bars[0]);
        const clashSpotsCount = spots.filter((s) => list.some((e) => s.includes(e.id))).length;
        const names = person ? list.slice(0, cap) : hit.length ? hit.slice(0, 1) : every.slice(0, 1);
        return (
          <div key={d} className={`mo-day${person ? "" : " whole"}${monthKey(d) !== month ? " out" : ""}${dayStart(now) === d ? " today" : ""}`} onPointerEnter={(ev) => { if (person || ev.pointerType === "touch") return; const r = ev.currentTarget.getBoundingClientRect(); clearTimeout(wait.current); wait.current = window.setTimeout(() => !document.querySelector(".pop:not(.toasts), dialog[open]") && setTip({ d, left: r.left, right: r.right, top: r.top }), 180); }} onPointerDown={() => { clearTimeout(wait.current); setTip(null); }} onPointerLeave={() => { clearTimeout(wait.current); setTip(null); }}>
            <button className="mo-num" onClick={() => pickDay(d)} aria-label={`看${dayLabel(d)}，${lessons} 节课，${meets} 个会${hit.length ? "，有撞课" : ""}`}>
              <span className="mo-summary">
                {lessons > 0 && <span>{lessons}节</span>}
                {meets > 0 && <span>{meets}场会</span>}
                {draft > 0 && <span>{draft}草稿</span>}
                {list.length > 0 && !lessons && !meets && !draft && <span>{list.length}项</span>}
                {hit.length > 0 && <strong>撞课</strong>}
              </span>
              <span className="mo-top"><b>{Number(dateKey(d).slice(8))}</b>{!person && lessons > 0 && <span><em>{lessons}</em> 节</span>}{!person && meets > 0 && <span><em>{meets}</em> 会</span>}{!person && draft > 0 && <span className="d"><em>{draft}</em> 草稿</span>}{!person && clashSpotsCount > 0 && <span className="mo-hit"><TriangleAlert size={11} strokeWidth={2.4} />{clashSpotsCount}撞</span>}</span>
            </button>
            {names.map((e) => <Chip key={e.id} e={e} clashes={clashes} flip={e.id + "@" + d} continuation={e.startsAt < d} person={student} className="one-line" />)}
            {person && list.length > cap && <button className="more" onClick={() => pickDay(d)}>还有 {list.length - cap} 个</button>}
            {!person && <div className="load" aria-hidden onClick={() => pickDay(d)}>{bars.map((b) => <i key={b.h} data-peak={b === peak && tall(b) > 0 || undefined}>{([["l", b.l], ["n", b.n], ["m", b.m], ["f", b.f]] as const).map(([k, v]) => v > 0 && <u key={k} className={k} style={{ height: `${(v / top) * 100}%` }} />)}</i>)}</div>}
          </div>
        );
      })}</div>
      {tip && <DayTip {...tip} list={days.find((x) => x.d === tip.d)?.list ?? []} />}
    </div>
  );
}

const tall = (b: { l: number; n: number; m: number; f: number }) => b.l + b.n + b.m + b.f;
/** 月视图里指着一天：旁边浮出这天前几件事 */
function DayTip({ d, left, right, top, list }: { d: number; left: number; right: number; top: number; list: Block[] }) {
  const { name } = useStaff();
  const show = list.filter((e) => !isCancelled(e)).slice(0, 7), more = list.filter((e) => !isCancelled(e)).length - show.length;
  if (!show.length) return null;
  return <div className="mo-tip" aria-hidden style={{ left: right + 292 > innerWidth ? left - 288 : right + 8, top: Math.max(10, Math.min(top, innerHeight - 90 - show.length * 26)) }}><b>{dayLabel(d)}</b><ul>{show.map((e) => <li key={e.id} className={`k-${e.kind}`}><Glyph kind={e.kind} size={13} /><time>{allDay(e) ? "整天" : clock(e.startsAt)}</time><span>{[shortTitle(e.title), teachersOf(e).length > 2 ? `${teachersOf(e).length} 位老师` : teachersOf(e).join("、"), studentsOf(e).length > 0 && whoLine(e, name)].filter(Boolean).join("，")}</span></li>)}</ul>{more > 0 && <p>还有 {more} 个，点日期看全天</p>}</div>;
}

/** 时间重叠的排成并列几道 */
function laneOf(list: Entry[]) {
  const at = new Map<string, number>(), group = new Map<string, number>();
  let ends: number[] = [], cluster: string[] = [], until = -Infinity, count = 1;
  const flush = () => { for (const id of cluster) group.set(id, ends.length); count = Math.max(count, ends.length); };
  for (const e of [...list].sort((a, b) => a.startsAt - b.startsAt || b.endsAt - a.endsAt)) {
    if (e.startsAt >= until) { flush(); ends = []; cluster = []; }
    let k = ends.findIndex((x) => x <= e.startsAt);
    if (k < 0) k = ends.length;
    ends[k] = e.endsAt; at.set(e.id, k); cluster.push(e.id); until = Math.max(until, e.endsAt);
  }
  flush();
  return { at, group, count };
}

/** 拖着改时间和老师：边拖边查撞课，撞上了放不下 */
function useDrag(all: Entry[]) {
  const { apply, edit, name, people, me, now } = useStaff();
  const toast = useToast();
  const [hold, setHold] = useState<{ e: Entry; next: EntryInput; past: boolean; bad: Conflict[]; x: number; y: number } | null>(null);
  const [ask, setAsk] = useState<{ text: string; go: () => void; no: () => void; x: number; y: number } | null>(null);
  const [, redraw] = useState(0);
  const moved = useRef(false);
  const latest = useRef(hold);
  latest.current = hold;
  const start = useCallback((ev: RPointer<HTMLElement>, e: Entry) => {
    if (ev.button !== 0 || ev.detail > 1 || me.phase < 3 || ev.pointerType === "touch") return;
    const el = ev.currentTarget, box = el.getBoundingClientRect(), x0 = ev.clientX, y0 = ev.clientY;
    const grab = { x: x0 - box.left, y: y0 - box.top };
    const home = el.closest<HTMLElement>("[data-cell]")?.dataset.teacher;
    moved.current = false;
    let over: HTMLElement | null = null, last: PointerEvent | null = null, timer = 0;
    const sy = scrollY;
    // 抓的是末尾那条边：只改结束时间
    const track = el.closest<HTMLElement>("[data-axis]"), axis = track?.dataset.axis, side = axis === "x" ? "width" : "height", old = el.style[side];
    const stretch = !!axis && !allDay(e) && e.endsAt <= dayStart(e.startsAt) + CLOSE * MINUTE && (axis === "x" ? box.right - x0 : box.bottom - y0) < 9;
    // 拖到上下边缘时课表自己滚
    const glide = () => { timer = 0; if (!last) return; const y = last.clientY, v = y > innerHeight - 56 ? (y - innerHeight + 56) / 4 : y < 120 ? (y - 120) / 6 : 0; if (!v) return; scrollBy(0, v); move(last); };
    const move = (m: PointerEvent) => {
      last = m;
      if (!moved.current && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
      moved.current = true;
      if (stretch) {
        const r = track!.getBoundingClientRect(), k = axis === "x" ? (m.clientX - r.left) / r.width : (m.clientY - r.top) / r.height, d = dayStart(e.startsAt);
        const end = Math.max(minuteOfDay(e.startsAt) + 15, Math.min(CLOSE, Math.round((k * CLOSE) / 15) * 15)), next = { ...e, endsAt: d + end * MINUTE };
        el.style[side] = `${Math.max(14, axis === "x" ? m.clientX - box.left : m.clientY - box.top)}px`;
        setHold({ e, next, past: next.endsAt < now, bad: findConflicts(next, all), x: m.clientX, y: m.clientY });
        return;
      }
      el.style.transform = `translate(${m.clientX - x0}px,${m.clientY - y0 + scrollY - sy}px)`;
      if (!timer) timer = requestAnimationFrame(glide);
      el.style.pointerEvents = "none";
      el.classList.add("held");
      const cell = document.elementFromPoint(m.clientX, m.clientY)?.closest<HTMLElement>("[data-cell]") ?? null;
      if (cell !== over) { over?.classList.remove("over"); cell?.classList.add("over"); over = cell; }
      if (!cell) { setHold(null); return; }
      const r = cell.getBoundingClientRect(), len = e.endsAt - e.startsAt, day = Number(cell.dataset.day);
      const raw = cell.dataset.axis === "x" ? ((m.clientX - grab.x - r.left) / r.width) * CLOSE : cell.dataset.axis === "y" ? ((m.clientY - grab.y - r.top) / r.height) * CLOSE : minuteOfDay(e.startsAt);
      const minute = cell.dataset.axis ? Math.min(Math.max(Math.round(raw / 15) * 15, 0), CLOSE - 15) : raw;
      const teacher = cell.dataset.teacher;
      const seats = teacher && home && teacher !== home ? e.seats.map((s) => ({ ...s, teachers: s.teachers.map((t) => (t === home ? teacher : t)), calendar: people.find((p) => p.id === teacher)?.openId ?? "" })) : e.seats;
      const next = { ...e, seats, startsAt: day + minute * MINUTE, endsAt: day + minute * MINUTE + len };
      setHold({ e, next, past: next.startsAt < now, bad: findConflicts(next, all), x: m.clientX, y: m.clientY });
    };
    const finish = (commit: boolean) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("keydown", key); cancelAnimationFrame(timer); last = null;
      over?.classList.remove("over");
      const h = latest.current;
      setHold(null);
      const put = commit && h && !h.past && !h.bad.some((c) => c.level === "stop") && (h.next.startsAt !== e.startsAt || h.next.endsAt !== e.endsAt || h.next.seats !== e.seats);
      // 没放成就回原位：先松开再重画，useFlip 从手上的位置滑回去
      const back = () => { delete el.dataset.drop; el.classList.remove("held"); el.style.transform = ""; el.style.pointerEvents = ""; if (stretch) el.style[side] = old; redraw((n) => n + 1); };
      // 换了人要说出来；这位老师平时不教这一科，先问一句
      const to = h ? teachersOf(h.next).find((t) => !teachersOf(e).includes(t)) : undefined, odd = h && to && unusual(h.next, to, people);
      const when = h ? (stretch ? `${dayLabel(h.next.startsAt)} ${span(h.next.startsAt, h.next.endsAt)}` : `${dayLabel(h.next.startsAt)} ${clock(h.next.startsAt)}`) : "";
      // 放成了先停在手上的位置，等新课表回来，useFlip 从这里滑进新格子
      const save = async () => { el.dataset.drop = String(e.rev); if (!(await apply({ changes: [{ op: "update" as const, id: e.id, rev: e.rev, entry: h!.next }], done: to ? `已换成 ${to}，${when}` : `已改到${when}` }))) back(); else setTimeout(() => { if (el.isConnected && el.dataset.drop) back(); }, 4000); };
      // 只是提醒的也先问一句，松手就存容易没看见
      if (put && (h.bad.length || odd)) setAsk({ text: h.bad.length ? conflictText(h.bad[0], name) : odd!, go: () => void save(), no: back, x: h.x, y: h.y });
      else if (put) void save();
      else {
        back();
        const hit = h?.bad.find((c) => c.level === "stop");
        if (commit && h && (h.past || hit)) toast({ text: h.past ? "没挪：那个时间已经过了" : `没挪：${conflictText(hit!, name)}`, bad: true, action: { label: "改个时间", run: () => edit(e) } });
      }
      setTimeout(() => { moved.current = false; }, 0);
    };
    const up = () => void finish(true);
    const key = (k: KeyboardEvent) => { if (k.key === "Escape") void finish(false); };
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("keydown", key);
  }, [all, apply, edit, toast, people, me.phase, now, name]);
  const stop = hold?.bad.find((c) => c.level === "stop"), warn = hold?.bad[0];
  useEffect(() => { if (!ask) return; const off = (e: KeyboardEvent) => { if (e.key === "Escape") { ask.no(); setAsk(null); } }; addEventListener("keydown", off); return () => removeEventListener("keydown", off); }, [ask]);
  const near = (p: { x: number; y: number }) => ({ left: Math.min(p.x + 16, innerWidth - 300), top: Math.min(p.y + 18, innerHeight - 130) });
  const tip = ask ? <div className="drag-ask" role="alertdialog" aria-label="请留意" style={near(ask)}><p>{ask.text}</p><button className="btn sm" onClick={() => { ask.no(); setAsk(null); }}>算了</button><button className="btn sm primary" autoFocus onClick={() => { setAsk(null); ask.go(); }}>仍然挪过去</button></div> : hold && <div className={`drag-tip${stop || hold.past ? " bad" : ""}`} style={near(hold)}>
    <b>{dayLabel(hold.next.startsAt)} {span(hold.next.startsAt, hold.next.endsAt)}</b>
    {hold.past ? <span>这个时间已经过了</span> : stop ? <span>放不下：{conflictText(stop, name)}</span> : warn ? <span>{conflictText(warn, name)}</span> : teachersOf(hold.next).join() !== teachersOf(hold.e).join() ? <span>换成 {teachersOf(hold.next).map(short).join("、")}</span> : null}
  </div>;
  return { start, id: hold?.e.id, tip, moved: () => moved.current };
}
