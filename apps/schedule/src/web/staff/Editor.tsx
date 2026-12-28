import { Info, Pencil, Trash2, TriangleAlert, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { findConflicts } from "@/domain/conflict";
import type { Conflict } from "@/domain/conflict";
import { itemsOf, planEntries } from "@/domain/plan";
import { MAX_TIMES, datesOf, keptDates, repeatFrom, repeatText, untilLabel } from "@/domain/repeat";
import type { Every, Repeat } from "@/domain/repeat";
import { NAMES, RULES, blankForm, changesOf, classesOf, draftable, followChange, followersOf, formOf, freeStarts, gapFor, isAllDay, meetSlots, missingIn, moveOwn, onDay, priced, sessionOf, switchKind, redoChanges, seriesOf, draftsLike, timeOf, twinsOf, uncovered, unusual } from "@/domain/staff";
import type { EntryForm } from "@/domain/staff";
import { DAY, HOUR, MINUTE, WEEKDAYS, addMonths, clock, dayLabel, dayStart, fromMinutes, minuteOfDay, monthKey, monthRange, span, weekday } from "@/domain/time";
import { CANCEL_TIERS, KINDS, PLACES, TIER_TEXT, familyOf, studentsOf, teachersOf } from "@/domain/types";
import type { Change, Entry, EntryInput, Family, Kind } from "@/domain/types";
import { call, invalidate, requestId, useGet } from "../client";
import type { PlanRow } from "../client";
import { Combo, DatePick, Glyph, MonthCal, PeoplePicker, Segmented, Select, Sheet, Stepper, Switch, TimePick, arrow, useToast } from "../ui";
import { useEntries } from "./Board";
import { Strip } from "./Requests";
import { conflictText, useStaff } from "./model";

type Draft = Partial<EntryInput> & { teachers?: string[]; students?: string[] };
const FIRST: Record<Family, Kind> = { lesson: "one", meeting: "team", block: "block" };
const kindsIn = (f: Family) => (Object.keys(KINDS) as Kind[]).filter((k) => KINDS[k].family === f);
const TIERS = ["", ...CANCEL_TIERS].map((id) => ({ id, label: TIER_TEXT[id] }));
const lengthOf = (m: number) => (m < 60 ? `${m} 分钟` : m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m / 60} 小时`);
const Row = ({ label, children, top }: { label: string; children: ReactNode; top?: boolean }) => <div className={`row${top ? " top" : ""}`}><span className="lb">{label}</span><div className="ct">{children}</div></div>;

/** 新建和修改用同一张表，每一类只出现它用得上的栏。边填边查撞课，撞了就不能保存 */
export function Editor({ entry, seed, like, onClose }: { entry?: Entry; seed?: Draft; like?: Entry; onClose: () => void }) {
  const { people, name, apply, me, now } = useStaff();
  const toast = useToast();
  const start = entry?.startsAt ?? seed?.startsAt ?? now;
  const night = useEntries(start - DAY, start + DAY);
  const [was] = useState(() => (entry ? sessionOf(entry, night.entries ?? []) : []));
  const [first] = useState<EntryForm>(() => {
    if (entry) return formOf(entry, was);
    if (like) { const s = sessionOf(like, night.entries ?? []); return { ...formOf(like, s), startsAt: start, endsAt: start + like.endsAt - like.startsAt, cancels: {} }; }
    return blankForm(seed?.kind ?? "one", start, { teachers: seed?.teachers ?? [], students: seed?.students ?? [], ...(seed?.endsAt ? { endsAt: seed.endsAt } : {}) });
  });
  const [f, setF] = useState(first);
  const set = (p: Partial<EntryForm>) => setF((x) => ({ ...x, ...p }));
  const [rep, setRep] = useState<Repeat>(() => ({ ...repeatFrom(dayStart(start), "week"), every: "none" }));
  // 已有的课改重复：点开才动，不点就只改这一节
  const [redo, setRedo] = useState(false);
  const [draft, setDraft] = useState(true);
  const [follow, setFollow] = useState(false), [both, setBoth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false), [all, setAll] = useState(false);
  const live = useRef(false);

  const rule = RULES[f.kind], family = familyOf(f.kind), day = dayStart(f.startsAt), a = minuteOfDay(f.startsAt), b = Math.round((f.endsAt - day) / MINUTE), whole = isAllDay(f);
  const dates = useMemo(() => (entry && !redo ? [day] : keptDates(rep, day)), [rep, day, entry, redo]);
  const last = dates[dates.length - 1] ?? day;
  const party = family === "meeting" && !whole && f.teachers.length + f.students.length > 1;
  // 从哪天几点找空档：自己改日期时间才跟着变，点空档不变，不然一点就重排
  const [seek, setSeek] = useState(start), hunt = dayStart(seek);
  const near = useEntries((party ? Math.min(day, hunt) : day) - DAY, Math.max(last + 2 * DAY, party ? hunt + 8 * DAY : 0)), past = useEntries(day - 35 * DAY, day), ahead = useEntries(start, start + 90 * DAY);
  // 以后月份还有没发布的草稿：也算有课，不然会排重
  const nextOf = (n: number) => { const m = addMonths(monthKey(now), n); return dates.some((d) => monthKey(d) === m) && (!entry || redo) || (n === 1 && entry && draftable(f.kind)) ? `/plans?month=${m}` : null; };
  const p1 = useGet<{ plans: PlanRow[] }>(nextOf(1)).data, p2 = useGet<{ plans: PlanRow[] }>(nextOf(2)).data, p3 = useGet<{ plans: PlanRow[] }>(nextOf(3)).data;
  const soft0 = useMemo(() => [p1, p2, p3].flatMap((x) => x?.plans ?? []).flatMap(planEntries).map((e) => ({ ...e, title: `${e.title}（草稿）` })), [p1, p2, p3]);
  const staff = useMemo(() => people.filter((p) => p.role === "teacher"), [people]);
  const kids = useMemo(() => people.filter((p) => p.role === "student"), [people]);
  const full = useMemo(() => priced(f, past.entries ?? []), [f, past.entries]);
  const missing = missingIn(f) || (!entry && !dates.length ? "重复里一天都没选" : "");

  const mine = useMemo(() => new Set(was.map((e) => e.id)), [was]);
  const base = useMemo(() => (missing ? [] : changesOf(full, was, people)), [full, was, people, missing]);
  const series = useMemo(() => (entry ? seriesOf(entry, ahead.entries ?? []) : null), [entry, ahead.entries]), inDraft = useMemo(() => (entry ? draftsLike(entry, [p1, p2, p3].flatMap((x) => x?.plans ?? []).flatMap(planEntries)) : ""), [entry, p1, p2, p3]);
  const later = useMemo(() => (entry ? (redo ? series!.list : followersOf(entry, ahead.entries ?? [])) : []), [entry, redo, series, ahead.entries]);
  // 每周二、四一起建的课：改周四时也能把周二的带上。只搬几点、老师这些，不搬到别的星期几
  const twins = useMemo(() => (entry && !redo ? twinsOf(entry, ahead.entries ?? []) : []), [entry, redo, ahead.entries]);
  const along = useMemo(() => [...(follow ? later : []), ...(both ? twins : [])], [follow, both, later, twins]);
  const re = useMemo(() => (entry && redo && !missing ? redoChanges(full, entry, was, later, dates, people) : null), [entry, redo, missing, full, was, later, dates, people]), fresh = re?.add ?? [];
  const changes = useMemo(() => (re ? re.changes : entry ? [...base, ...along.flatMap((x) => { const by = later.includes(x) ? 0 : day - dayStart(entry.startsAt); return followChange({ ...full, startsAt: full.startsAt - by, endsAt: full.endsAt - by }, entry, x, people); })] : dates.flatMap((d) => base.map((c) => onDay(c, d, day)))), [base, dates, day, entry, along, re, full, later, people]); // eslint-disable-line react-hooks/exhaustive-deps
  // 哪几天撞课：重复的预览里标出来，可以只去掉那几天
  const bad = useMemo(() => {
    const all = [...new Map([...(near.entries ?? []), ...(along.length || redo ? ahead.entries ?? [] : [])].map((e) => [e.id, e])).values(), ...soft0], skip = new Set([...mine, ...(redo ? later : along).map((x) => x.id)]), out = new Map<number, Conflict[]>();
    for (const c of changes) if (c.op !== "remove") { const hit = findConflicts({ ...c.entry, id: undefined }, all, skip); if (hit.length) out.set(dayStart(c.entry.startsAt), [...(out.get(dayStart(c.entry.startsAt)) ?? []), ...hit]); }
    return out;
  }, [changes, near.entries, ahead.entries, mine, along, redo, later, soft0]);
  // 提示框会盖住日历下半截：头一次撞课时把撞的那天滚出来
  const firstBad = [...bad].find(([, l]) => l.some((c) => c.level === "stop"))?.[0];
  useEffect(() => { if (firstBad && dates.length > 1) requestAnimationFrame(() => document.querySelector(`.rep .mc [data-d="${firstBad}"]`)?.closest(".mc")?.scrollIntoView({ block: "center", behavior: document.documentElement.dataset.motion === "on" ? "smooth" : "auto" })); }, [firstBad]); // eslint-disable-line react-hooks/exhaustive-deps
  // 打开一节本来就撞着的课：还没改也要先说出来
  const held = useMemo(() => (entry && !base.length && !missing ? was.flatMap((e) => findConflicts({ ...e, id: undefined }, near.entries ?? [], mine)) : []), [entry, base, missing, was, near.entries, mine]);
  const clash = [...bad.values()].flat().concat(held), stop = clash.some((c) => c.level === "stop"), badDays = [...bad].filter(([, l]) => l.some((c) => c.level === "stop")).map(([d]) => d);

  const free = f.kind === "one" || f.kind === "group" ? f.students.filter((s) => !full.prices[s] && !f.cancels[s]) : [];
  const gaps = missing ? [] : uncovered(f);
  // 撞课必须改，其余的看一眼就行，分开说
  const say = (l: Conflict[]) => [...new Set(l.map((c) => conflictText(c, name)))], hard = say(clash.filter((c) => c.level === "stop"));
  const soft = say(clash.filter((c) => c.level !== "stop")).concat(!missing && free.length ? [`${free.map(name).join("、")}没有单价`] : [], !missing && base[0] && base[0].op !== "remove" ? f.teachers.map((t) => unusual((base[0] as { entry: EntryInput }).entry, t, people)).filter(Boolean) : [], !missing && f.kind === "evening" && gaps.length ? [`${gaps.map(([x, y]) => `${fromMinutes(x)}–${fromMinutes(y)}`).join("，")} 没有老师值班`] : []);
  // 只排一次又撞了：当天还有哪几个时间不撞，直接给出来
  const other = useMemo(() => { if (party) return []; const one = changes.length === 1 && changes[0].op !== "remove" ? changes[0].entry : !changes.length && was.length === 1 ? was[0] : null; return stop && dates.length === 1 && one ? freeStarts(one, near.entries ?? [], now, mine) : []; }, [stop, dates.length, changes, near.entries, now, mine, was]);
  // 约会议：大家哪天几点都空；凑不齐就给来的人最多的，说清缺谁
  const plan1 = party && dates.length === 1 && base.length === 1 && base[0].op !== "remove" ? base[0].entry : null;
  const meets = useMemo(() => (plan1 && near.entries ? meetSlots({ ...plan1, startsAt: seek, endsAt: seek + plan1.endsAt - plan1.startsAt }, near.entries.filter((e) => !mine.has(e.id)), now) : []), [plan1, near.entries, now, mine, seek]);
  const away = f.kind === "team" && dates.length === 1 ? [...new Set(clash.filter((c) => c.level === "stop" && c.reason === "teacher").map((c) => c.who))] : [];
  const month = monthKey(now), added = entry ? fresh : dates, toDraft = draft && draftable(f.kind) ? added.filter((d) => monthKey(d) > month) : [], months = [...new Set(added.filter((d) => monthKey(d) > month).map(monthKey))];
  // 新建时只换了类型、什么都没填，关掉不用问
  const dirty = JSON.stringify(f) !== JSON.stringify(entry ? first : switchKind(first, f.kind)) || (entry ? redo && changes.length > 0 : rep.every !== "none");
  const many = all ? 99 : dates.length > 1 ? 1 : 3, tooMany = changes.length > MAX_TIMES;

  const can = !busy && !missing && !stop && !tooMany && !(entry && !dirty && !along.length);
  // 新建：面板停稳后光标就在第一个空格里
  useEffect(() => { if (entry || matchMedia("(max-width: 900px)").matches) return; const t = setTimeout(() => { const x = [...document.querySelectorAll<HTMLInputElement>(".sheet .rows input[role=combobox]")].find((i) => !i.value); if (document.activeElement?.matches(".sheet-in")) { if (x) x.dataset.quiet = "1"; x?.focus({ preventScroll: true }); } }, 0); return () => clearTimeout(t); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    if (!changes.length) { onClose(); return; }
    setBusy(true);
    const drafts = new Set(toDraft), series = dates.length > 1 ? requestId() : null;
    const now = changes.filter((c) => c.op !== "create" || !drafts.has(dayStart(c.entry.startsAt))).map((c): Change => (c.op === "create" && series ? { op: "create", entry: { ...c.entry, seriesId: series } } : c));
    const items = changes.flatMap((c) => (c.op === "create" && drafts.has(dayStart(c.entry.startsAt)) ? itemsOf(c.entry) : []));
    const what = redo ? `重复改好了${[fresh.length && `加了 ${fresh.length} 次`, !!re?.cut && `去掉 ${re.cut} 次`].filter(Boolean).map((t) => `，${t}`).join("")}` : entry ? (along.length ? `这次和后面 ${along.length} 次都改好了` : "已保存") : drafts.size ? `${now.length ? `${dates.length - drafts.size} 节进了课表，` : ""}${drafts.size} 节放进了草稿` : dates.length > 1 ? `已新建 ${dates.length} 次` : "已新建";
    const put: { id: string; rev: number }[] = [], takeOut = async () => { for (const x of put) await call("POST", "/plans/unadd", { id: x.id, rev: x.rev }); invalidate("/plans"); };
    // 先写课表再放草稿；草稿没放成时再点一次，只补草稿
    let ok = live.current || !now.length || (live.current = await apply({ changes: now, done: f.kind === "evening" && !entry && dates.length === 1 ? "晚托班已新建" : what, undo: items.length ? takeOut : undefined }));
    if (ok && items.length) try {
      for (const m of new Set(items.map((x) => monthKey(x.startsAt)))) put.push(...(await call<{ plans: typeof put }>("POST", "/plans/add", { month: m, items: items.filter((x) => monthKey(x.startsAt) === m) })).plans);
      invalidate("/plans"); if (!now.length) toast({ text: what, action: { label: "撤回", run: () => void takeOut().then(() => toast({ text: "已从草稿里拿掉" }), (e: Error) => toast({ text: e.message, bad: true })) } });
    } catch (e) { toast({ text: (e as Error).message, bad: true }); ok = false; }
    setBusy(false);
    if (ok) onClose();
  };
  const remove = async () => { setBusy(true); const list = [...was, ...along]; const ok = await apply({ changes: list.map((e) => ({ op: "remove", id: e.id, rev: e.rev })), done: list.length > 1 ? `已删除 ${list.length} 个` : "已删除" }); setBusy(false); if (ok) onClose(); };
  const shift = (m: number) => { setSeek(day + m * MINUTE); set({ startsAt: day + m * MINUTE, endsAt: day + Math.min(m + b - a, 24 * 60 - 15) * MINUTE }); };
  const move = (d: number) => { setSeek(d + a * MINUTE); set({ startsAt: d + a * MINUTE, endsAt: d + b * MINUTE }); setRep((r) => (r.every === "none" ? r : { ...repeatFrom(d, r.every), gap: r.gap, by: r.by, end: r.end, count: r.count, days: r.days.length > 1 ? r.days : [weekday(d)] })); };
  const own = (id: string, k: 0 | 1, v: number) => { const t = moveOwn(timeOf(f, id), k, v), times = { ...f.times }; if (t[0] === a && t[1] === b) delete times[id]; else times[id] = t; set({ times }); };
  const setTeachers = (teachers: string[]) => { const add = teachers.find((t) => !f.teachers.includes(t)), times = { ...f.times }; if (f.kind === "evening" && add) { const g = gapFor(f); if (g[0] !== a || g[1] !== b) times[add] = g; } set({ teachers, times }); };
  const drop = (id: string) => set({ teachers: f.teachers.filter((x) => x !== id), students: f.students.filter((x) => x !== id) });

  // 科目：先列这位老师教的，再列上过的
  const subjects = useMemo(() => {
    const his = [...new Set(staff.filter((t) => f.teachers.includes(t.id)).flatMap((t) => t.subjects ?? []))], used = new Map<string, number>();
    for (const e of past.entries ?? []) if (draftable(e.kind)) for (const t of new Set(e.seats.flatMap((s) => s.types))) used.set(t, (used.get(t) ?? 0) + 1);
    return [{ name: his.length ? "老师教的" : "", items: his }, { name: his.length ? "其他科目" : "", items: [...new Set([...[...used].sort((x, y) => y[1] - x[1]).map(([t]) => t), ...staff.flatMap((t) => t.subjects ?? [])])] }];
  }, [staff, f.teachers, past.entries]);
  const classes = f.kind === "group" && !entry && !f.students.length ? classesOf(past.entries ?? [], f.teachers, now) : [];
  const person = (id: string, teacher: boolean) => { const [x, y] = timeOf(f, id); return (
    <li key={id} className={f.cancels[id] ? "off" : ""}>{rule.students === "one" && !teacher ? <b className="quiet">单价</b> : <b>{name(id)}</b>}
      {rule.own && <span className="tt"><TimePick label={`${name(id)}${teacher ? "开始" : "到"}`} value={x} onChange={(v) => own(id, 0, v)} />–<TimePick label={`${name(id)}${teacher ? "结束" : "走"}`} from={x} value={y} onChange={(v) => own(id, 1, v)} /></span>}
      {rule.price && !(f.kind === "evening" && !teacher) && <label className="price"><span>¥</span><input inputMode="decimal" aria-label={`${name(id)}单价`} value={full.prices[id] ?? ""} placeholder="单价" onChange={(e) => set({ prices: { ...f.prices, [id]: e.target.value.replace(/[^\d.]/g, "") } })} /></label>}
      <Select className="plain" label={`${name(id)}上不上`} value={f.cancels[id] ?? ""} options={teacher || f.kind === "evening" ? TIERS.filter((t) => !t.id || t.id === "提前取消-0%" || t.id === f.cancels[id]).map((t) => ({ id: t.id, label: t.id ? "不来" : teacher ? "值班" : "会来" })) : TIERS} onChange={(v) => set({ cancels: { ...f.cancels, [id]: v } })} />
      <button type="button" className="icon" aria-label={`去掉${name(id)}`} onClick={() => drop(id)}><X size={14} strokeWidth={2.4} /></button></li>); };

  return (
    <Sheet title={entry ? "修改日程" : "新建日程"} onClose={onClose} dirty={dirty} onSubmit={() => { if (can) void save(); }} footer={<>
      {hard.length > 0 && <div className="clashes stop" role="alert"><TriangleAlert size={15} strokeWidth={2.4} /><div><b>{changes.length ? "撞课，不能保存" : "这节课现在撞着"}</b><ul>{hard.slice(0, many).map((t) => <li key={t}>{t}</li>)}</ul>{!all && hard.length > many && <button type="button" className="link" onClick={() => setAll(true)}>还有 {hard.length - many} 处撞课</button>}
        {other.length > 0 && <div className="chips"><span>当天不撞的时间</span>{other.map((t) => <button type="button" key={t} onClick={() => shift(minuteOfDay(t))}>{clock(t)}</button>)}</div>}{away.length > 0 && f.teachers.length - away.length > 1 && <button type="button" className="btn sm" onClick={() => set({ teachers: f.teachers.filter((t) => !away.includes(t)) })}>不叫{away.length > 2 ? `这 ${away.length} 位` : away.join("、")}</button>}{badDays.length > 0 && dates.length > badDays.length && <button type="button" className="btn sm" onClick={() => setRep({ ...rep, skip: [...rep.skip, ...badDays] })}>去掉撞课的 {badDays.length} 天</button>}</div></div>}
      {soft.length > 0 && <div className="clashes note" role="status"><Info size={15} strokeWidth={2.4} /><div><ul>{soft.slice(0, many).map((t) => <li key={t}>{t}</li>)}</ul>{!all && soft.length > many && <button type="button" className="link" onClick={() => setAll(true)}>还有 {soft.length - many} 条</button>}</div></div>}
      {entry && entry.startsAt > now && (ask ? <><button className="btn danger" disabled={busy} onClick={remove}>{along.length ? `删除这 ${along.length + 1} 次` : f.kind === "evening" && was.length > 1 ? "删除整晚" : "删除"}</button><button className="btn" onClick={() => setAsk(false)}>留着</button></> : <button className="icon" aria-label="删除" onClick={() => setAsk(true)}><Trash2 size={17} /></button>)}
      <div className="grow" />
      {(missing || tooMany) && <span className="quiet">{missing || `一次最多 ${MAX_TIMES} 处，请分两次排`}</span>}
      <button className="btn primary" title="⌘回车" disabled={!can} onClick={save}>{busy ? "正在写入" : !entry && dates.length > 1 ? `新建 ${dates.length} 次` : "保存"}</button></>}>
      <Segmented wide label="大类" value={family} onChange={(x) => setF(switchKind(f, FIRST[x]))} options={[{ id: "lesson", label: "课程" }, { id: "meeting", label: "会议" }, { id: "block", label: "占用" }]} />
      {family !== "block" && <div className="kinds" role="radiogroup" aria-label="类型" onKeyDown={(e) => arrow(e, kindsIn(family), f.kind, (k) => setF(switchKind(f, k)))}>{kindsIn(family).map((k) => <button type="button" key={k} role="radio" aria-checked={k === f.kind} tabIndex={k === f.kind ? 0 : -1} onClick={() => setF(switchKind(f, k))}><Glyph kind={k} size={18} />{KINDS[k].label}</button>)}</div>}

      <div className="rows" key={f.kind}>
        {f.kind !== "evening" && rule.teachers !== "maybe" && <Row label={rule.teacher}><PeoplePicker people={staff} value={f.teachers} onChange={setTeachers} multi={rule.teachers !== "one"} max={f.kind === "duo" ? 2 : undefined} label={rule.teacher} keep={rule.teachers !== "one"} placeholder="选老师" quick={f.kind === "team" ? { label: `全体老师，${staff.filter((t) => t.active).length} 位`, run: () => set({ teachers: staff.filter((t) => t.active).map((t) => t.id) }) } : undefined} /></Row>}
        {rule.picks && <Row label={rule.title!}><Combo label={rule.title!} value={f.title} placeholder={rule.hint} free={rule.picks === "subject" ? "加一个新科目" : "用这个名称"} onChange={(title) => set({ title })} groups={rule.picks === "subject" ? subjects : [{ name: "", items: NAMES[f.kind] ?? [] }]} /></Row>}
        <Row label={f.kind === "evening" || f.kind === "drill" ? "默认时间" : "时间"}><div className="when"><DatePick now={now} value={day} onChange={move} />{!whole && <span className="tt"><TimePick label="开始" value={a} onChange={shift} />–<TimePick label="结束" from={a} value={b} onChange={(m) => set({ endsAt: day + m * MINUTE })} /></span>}{b > a && !whole && !rule.allDay && <span className="quiet len">{lengthOf(b - a)}</span>}{rule.allDay && <label className="whole">整天<Switch label="整天" on={whole} onChange={(v) => set(v ? { startsAt: day, endsAt: day + 23.5 * HOUR } : { startsAt: day + 9 * HOUR, endsAt: day + 11 * HOUR })} /></label>}</div></Row>
        {entry && !redo && f.kind !== "evening" && entry.startsAt > now && <Row label="重复"><button type="button" className="popup" onClick={() => { setRep(series!.rule); setFollow(false); setBoth(false); setRedo(true); }}>{[series?.list.length ? `${repeatText(series.rule, dayStart(entry.startsAt))}，后面还有 ${series.list.length} 次` : inDraft ? "" : "不重复", inDraft].filter(Boolean).join("，")}<Pencil size={13} /></button></Row>}
        {(!entry || redo) && <RepeatRows rep={rep} setRep={setRep} day={day} now={now} bad={bad} />}
        {plan1 && meets.length > 0 && <Row label="空档" top><div className="meets" role="radiogroup" aria-label="大家都空的时间">{meets.map((s) => <button type="button" key={s.startsAt} role="radio" aria-checked={s.startsAt === f.startsAt} onClick={() => set({ startsAt: s.startsAt, endsAt: s.startsAt + f.endsAt - f.startsAt })}><b>{dayStart(s.startsAt) === dayStart(now) ? "今天" : WEEKDAYS[weekday(s.startsAt)]} {clock(s.startsAt)}</b><span>{s.missing.length ? `缺 ${s.missing.length > 2 ? `${s.missing.length} 位` : s.missing.map(name).map((x) => x.split(" ")[0]).join("、")}` : dayLabel(s.startsAt)}</span></button>)}</div>
          <Strip e={{ ...plan1, id: entry?.id ?? "", rev: 0 }} to={null} all={near.entries ?? []} cancel={false} max={5} onPick={(t) => set({ startsAt: t, endsAt: t + f.endsAt - f.startsAt })} />{f.teachers.length > 5 && <p className="quiet more-who">还有 {f.teachers.length - 5} 位没画出来，「都空」已经算上</p>}</Row>}
        {rule.place && <Row label="地点"><div className="tiles" role="radiogroup" aria-label="地点" onKeyDown={(e) => arrow(e, PLACES, f.place, (place) => set({ place }))}>{PLACES.map((p) => <button type="button" key={p} role="radio" aria-checked={p === f.place} tabIndex={p === f.place ? 0 : -1} onClick={() => set({ place: p })}>{p}</button>)}</div></Row>}

        {rule.students !== "none" && <Row label="学生"><PeoplePicker people={kids} picked={rule.students === "one" ? undefined : f.students} value={rule.students === "one" ? f.students : []} onChange={(v) => set({ students: rule.students === "one" ? v : [...new Set([...f.students, ...v])] })} label="学生" keep={rule.students !== "one"} placeholder={f.students.length && rule.students !== "one" ? "再加一位" : "名字或学号尾号"} /></Row>}
        {classes.length > 0 && <Row label="" top><div className="classes">{classes.map((c) => <button type="button" key={c.id} onClick={() => { const g = formOf(c); set({ title: g.title, students: g.students, teachers: g.teachers, prices: g.prices, place: g.place, endsAt: f.startsAt + c.endsAt - c.startsAt }); }}><b>{c.title}</b><span>{teachersOf(c).join("、")}，{studentsOf(c).length} 人</span></button>)}</div></Row>}
        {f.students.length > 0 && (rule.price || rule.students !== "one") && <ul className="ppl">{f.students.map((s) => person(s, false))}</ul>}
        {(f.kind === "evening" || rule.teachers === "maybe") && <Row label={rule.teacher}><PeoplePicker people={staff} picked={f.teachers} value={[]} onChange={(v) => setTeachers([...f.teachers, ...v])} keep label={rule.teacher} placeholder={f.teachers.length ? "再加一位" : f.kind === "evening" ? "可以几个人分段值" : "可以不填"} /></Row>}
        {f.teachers.length > 0 && rule.teachers === "maybe" && (f.kind === "evening" ? <ul className="ppl">{f.teachers.map((t) => person(t, true))}</ul> : <div className="tokens">{f.teachers.map((t) => <span className="token" key={t}>{name(t)}<button type="button" aria-label={`去掉${name(t)}`} onClick={() => drop(t)}><X size={11} strokeWidth={2.6} /></button></span>)}</div>)}
        {f.kind === "evening" && f.students.length > 0 && <Cover f={f} name={name} />}
        {rule.info && <Row label={rule.info.length > 5 ? "内容" : rule.info} top><textarea rows={3} value={f.info} onChange={(e) => set({ info: e.target.value })} aria-label={rule.info} placeholder={rule.info.length > 5 ? rule.info : ""} /></Row>}

        {months.length > 0 && draftable(f.kind) && me.phase < 4 && <label className="opt-row"><div><b>{months.map((m) => Number(m.slice(5))).join("、")} 月的先放草稿</b><span>家长确认后再进课表</span></div><Switch label="以后月份的先放草稿" on={draft} onChange={setDraft} /></label>}
        {entry && !redo && later.length > 0 && <label className="opt-row"><div><b>后面 {later.length} 次也一起改</b><span>{WEEKDAYS[weekday(entry.startsAt)]} {span(entry.startsAt, entry.endsAt)}，到{dayLabel(later[later.length - 1].startsAt)}</span></div><Switch label="后面几次一起改" on={follow} onChange={(v) => setFollow(v)} /></label>}
        {twins.length > 0 && <label className="opt-row"><div><b>{[...new Set(twins.map((x) => weekday(x.startsAt)))].sort().map((d) => WEEKDAYS[d]).join("、")}的 {twins.length} 次也一起改</b><span>还在原来那天，只改几点、老师这些</span></div><Switch label="别的日子也一起改" on={both} onChange={setBoth} /></label>}
      </div>
    </Sheet>
  );
}

/** 重复：先选多久一次，再选周几；下面的日历就是会排上的日子，点一下可以去掉 */
function RepeatRows({ rep, setRep, day, now, bad }: { rep: Repeat; setRep: (r: Repeat) => void; day: number; now: number; bad: Map<number, Conflict[]> }) {
  const all = datesOf(rep, day), kept = new Set(keptDates(rep, day)), off = new Set(rep.skip), [m, setM] = useState(monthKey(day));
  // 换了重复方式，日历回到第一次
  useEffect(() => setM(monthKey(day)), [day, rep.every, rep.by]);
  const ends = [0, 1].map((n) => monthRange(addMonths(monthKey(day), n))[1] - DAY).filter((d) => d !== rep.until && d > day);
  const on = rep.every !== "none", lastMonth = monthKey(all[all.length - 1] ?? day);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (on) box.current?.scrollIntoView({ block: "end", behavior: document.documentElement.dataset.motion === "on" ? "smooth" : "auto" }); }, [on]);
  const toggle = (d: number) => setRep({ ...rep, skip: off.has(d) ? rep.skip.filter((x) => x !== d) : [...rep.skip, d] });
  return <>
    <Row label="重复"><Segmented wide label="重复" value={rep.every} onChange={(every: Every) => setRep(every === "none" ? { ...rep, every } : repeatFrom(day, every))} options={[{ id: "none", label: "不重复" }, { id: "day", label: "每天" }, { id: "week", label: "每周" }, { id: "month", label: "每月" }]} /></Row>
    {on && <div className="rep" ref={box}>
      {rep.every === "week" && <div className="wd" role="group" aria-label="周几">{WEEKDAYS.map((w, i) => <button type="button" key={w} aria-pressed={rep.days.includes(i)} aria-label={w} onClick={() => setRep({ ...rep, skip: [], days: rep.days.includes(i) ? rep.days.filter((x) => x !== i) : [...rep.days, i] })}>{w.slice(1)}</button>)}</div>}
      {rep.every === "month" && <Segmented wide label="每月哪天" value={rep.by} onChange={(by) => setRep({ ...rep, by, skip: [] })} options={[{ id: "date", label: repeatText({ ...rep, by: "date", gap: 1 }, day) }, { id: "nth", label: repeatText({ ...rep, by: "nth", gap: 1 }, day) }]} />}
      <div className="rep-line"><span>每</span><Stepper label="间隔" value={rep.gap} max={12} onChange={(gap) => setRep({ ...rep, gap, skip: [] })} /><span>{rep.every === "day" ? "天" : rep.every === "week" ? "周" : "个月"}</span></div>
      <div className="rep-line"><span>到</span><Segmented label="到什么时候" value={rep.end} onChange={(end) => setRep({ ...rep, end })} options={[{ id: "until", label: "某天" }, { id: "count", label: "几次" }]} />{rep.end === "until" ? <><DatePick label="最后一天" now={now} value={rep.until} min={day} onChange={(until) => setRep({ ...rep, until })} />{ends.map((d) => <button type="button" key={d} className="btn sm" onClick={() => setRep({ ...rep, until: d })}>{Number(monthKey(d).slice(5))} 月底</button>)}</> : <><Stepper label="次数" value={rep.count} max={MAX_TIMES} onChange={(count) => setRep({ ...rep, count })} /><span>次</span></>}</div>
      <MonthCal month={m} setMonth={setM} now={now} onPick={(d) => { if (all.includes(d)) toggle(d); }} minDay={day} marks={(d) => { const hit = bad.get(d)?.some((c) => c.level === "stop"); return kept.has(d) ? { on: true, bad: hit, label: hit ? "撞课，点一下去掉" : "会排上，点一下去掉" } : off.has(d) && all.includes(d) ? { off: true, label: "已去掉，点一下加回来" } : undefined; }} />
      <p className="rep-sum"><b>{repeatText(rep, day)}，{untilLabel(rep)}</b><span>{kept.size} 次{off.size > 0 && all.length > kept.size ? `，去掉了 ${all.length - kept.size} 天` : ""}{lastMonth > m ? <button type="button" onClick={() => setM(lastMonth)}>看最后一次</button> : lastMonth > monthKey(day) && <button type="button" onClick={() => setM(monthKey(day))}>看第一次</button>}</span></p>
    </div>}
  </>;
}

/** 晚托这一晚谁在：上面是学生人数的起伏，下面是老师各自的班，空着的地方就是没人值 */
function Cover({ f, name }: { f: EntryForm; name: (id: string) => string }) {
  const kids = f.students.filter((s) => !f.cancels[s]).map((s) => timeOf(f, s)), all = [...kids, ...f.teachers.map((t) => timeOf(f, t))];
  // 加了一位值班老师就把时间轴带进视野，矮屏也看得见
  const el = useRef<HTMLDivElement>(null), n = useRef(f.teachers.length);
  useEffect(() => { if (f.teachers.length > n.current) el.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); n.current = f.teachers.length; }, [f.teachers.length]);
  if (!kids.length) return null;
  const a = Math.floor(Math.min(...all.map((x) => x[0])) / 60) * 60, b = Math.ceil(Math.max(...all.map((x) => x[1])) / 60) * 60, at = (m: number) => `${((m - a) / (b - a)) * 100}%`;
  const cuts = [...new Set(kids.flat())].sort((x, y) => x - y), max = kids.length;
  return <div className="cover" aria-hidden ref={el}>
    <div className="cover-h">{Array.from({ length: (b - a) / 60 + 1 }, (_, i) => <span key={i} style={{ left: at(a + i * 60) }}>{fromMinutes(a + i * 60)}</span>)}</div>
    <div className="cover-k">{cuts.slice(0, -1).map((x, i) => { const n = kids.filter((k) => k[0] <= x && k[1] > x).length; return n > 0 && <i key={x} style={{ left: at(x), width: `calc(${at(cuts[i + 1])} - ${at(x)} - 2px)`, height: 14 + (n / max) * 14 }}>{n} 人</i>; })}</div>
    {uncovered(f).length > 0 && <div className="cover-t">{uncovered(f).map(([x, y]) => <em key={x} style={{ left: at(x), width: `calc(${at(y)} - ${at(x)} - 2px)` }}>没人值班</em>)}</div>}
    {f.teachers.filter((t) => !f.cancels[t]).map((t) => { const [x, y] = timeOf(f, t); return <div className="cover-t" key={t}><i style={{ left: at(x), width: `calc(${at(y)} - ${at(x)} - 2px)` }}>{name(t)}</i></div>; })}
  </div>;
}
