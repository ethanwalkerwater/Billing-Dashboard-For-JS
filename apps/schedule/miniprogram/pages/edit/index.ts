import { findConflicts } from "../../../src/domain/conflict";
import type { Conflict } from "../../../src/domain/conflict";
import { itemsOf, planEntries } from "../../../src/domain/plan";
import { MAX_TIMES, datesOf, keptDates, repeatFrom, repeatText, untilLabel, untilOf } from "../../../src/domain/repeat";
import type { Every, Repeat } from "../../../src/domain/repeat";
import { NAMES, RULES, blankForm, changesOf, classesOf, conflictText, draftable, followChange, followersOf, formOf, freeStarts, gapFor, isAllDay, meetSlots, missingIn, moveOwn, onDay, priced, switchKind, timeOf, redoChanges, seriesOf, draftsLike, twinsOf, uncovered } from "../../../src/domain/staff";
import type { EntryForm } from "../../../src/domain/staff";
import { DAY, HOUR, MINUTE, WEEKDAYS, addMonths, clock, dateKey, dayLabel, dayStart, fromMinutes, minuteOfDay, monthKey, monthRange, parseDate, span, toMinutes, weekday } from "../../../src/domain/time";
import { CANCEL_TIERS, FAMILIES, KINDS, PLACES, TIER_TEXT, familyOf, studentsOf, teachersOf } from "../../../src/domain/types";
import type { Change, Entry, Family, Kind, Person, Plan } from "../../../src/domain/types";
import { app, bar, call, held, monthDays, months, now, people, requestId, tap } from "../../lib";

const FAMS = Object.keys(FAMILIES) as Family[];
const FIRST: Record<Family, Kind> = { lesson: "one", meeting: "team", block: "block" };
const TIERS = ["", ...CANCEL_TIERS] as string[], COMES = ["", "提前取消-0%"];
const EVERY: { id: Every; t: string }[] = [{ id: "none", t: "不重复" }, { id: "day", t: "每天" }, { id: "week", t: "每周" }, { id: "month", t: "每月" }];
const lengthOf = (m: number) => (m < 60 ? `${m} 分钟` : m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m / 60} 小时`);

/** 新建和修改共用；每一类出现哪些栏，规则和网页同一份（domain/staff 的 RULES） */
Page({
  data: { into: "", noDuty: false, allNotes: false, soft: [], moreBad: 0, other: [], ends: [], bar: { safe: 0 }, still: "", isNew: true, locked: false, past: false, busy: false, sure: false, f: {}, rule: {}, fam: "lesson", famAt: 0, families: FAMS.map((id) => ({ id, t: FAMILIES[id] })), kinds: [], teachers: "", students: "", kids: [], staff: [], classes: [], gaps: "", day: "", dayText: "", a: "", b: "", len: "", whole: false, places: PLACES, tiers: TIERS.map((t) => TIER_TEXT[t]), comes: ["会来", "不来"], duty: ["值班", "不来"], bad: [], stop: false, clear: 0, missing: "", save: "保存",
    naming: false, q: "", names: [], fresh: "", repeating: false, every: EVERY, rep: {}, repText: "不重复", repSum: "", days: WEEKDAYS.map((w, i) => ({ i, t: w.slice(1) })), byText: [], calHead: "", jumpTo: "", cal: [], calMonth: "", untilText: "", unit: "周", times: 1, draft: true, draftText: "", later: 0, laterText: "", follow: false, twins: 0, twinText: "", both: false, canRedo: false, redo: false },
  async onLoad() {
    const { entry, night, like, seed = {} } = app().hand ?? {}, t = now();
    app().hand = null;
    this.was = (night ?? (entry ? [entry] : [])) as Entry[]; this.entry = entry as Entry | undefined;
    const start = entry?.startsAt ?? seed.startsAt ?? t;
    this.f = entry ? formOf(entry, this.was) : like ? { ...formOf(like), startsAt: start, endsAt: start + like.endsAt - like.startsAt, cancels: {} } : blankForm("one", start, { teachers: seed.teachers ?? [], students: seed.students ?? [], ...(seed.endsAt ? { endsAt: seed.endsAt } : {}) });
    this.rep = { ...repeatFrom(dayStart(start), "week"), every: "none" } as Repeat;
    this.first = JSON.stringify(this.f);
    this.setData({ bar: bar(), still: app().motion ? "" : "still", isNew: !entry, locked: app().me.phase < 3, past: !!entry && entry.startsAt < t, calMonth: monthKey(start) });
    this.people = await people();
    this.draw();
    await this.near();
  },
  dates(): number[] { const day = dayStart(this.f.startsAt); return this.entry && !this.data.redo ? [day] : keptDates(this.rep, day); },
  /** 查撞课要用前后的课：改了日期、加了重复就补读那几个月 */
  async near() { const f = this.f as EntryForm, d = this.dates(); try { await Promise.all([months<Entry>(f.startsAt - 35 * DAY, Math.max(f.endsAt, d[d.length - 1] ?? 0) + (this.entry ? 62 : 1) * DAY, false), this.softs(d)]); this.draw(); } catch (e: any) { this.say(e.message, true); } },
  /** 以后月份没发布的草稿也算有课，不然会排重 */
  async softs(dates: number[]) {
    this.soft ??= {};
    const month = monthKey(now()), need = this.entry && !this.data.redo ? (draftable(this.entry.kind) ? [addMonths(month, 1)] : []) : [...new Set(dates.map(monthKey))].filter((m) => m > month && !this.soft[m]).slice(0, 4);
    await Promise.all(need.map(async (m) => { this.soft[m] = (await call<{ plans: Plan[] }>("GET", `/plans?month=${m}`)).plans.flatMap(planEntries).map((e) => ({ ...e, title: `${e.title}（草稿）` })); }));
  },
  say(text: string, bad = false) { this.selectComponent("#snack").show({ text, bad }); },
  set(p: Partial<EntryForm>, keep = false) { this.f = { ...this.f, ...p }; if (!keep) this.seek = this.f.startsAt; this.setData({ sure: false }); this.draw(); },
  /** 约会议：点一个大家都空的时间；这排时间不跟着重排 */
  meet(e: any) { const s = e.currentTarget.dataset.s, f = this.f as EntryForm; tap(); this.set({ startsAt: s, endsAt: s + f.endsAt - f.startsAt }, true); void this.near(); },

  draw() {
    const f = this.f as EntryForm, all = this.people as Person[], pool = [...held<Entry>(), ...(Object.values(this.soft ?? {}).flat() as Entry[])], name = (id: string) => all.find((p) => p.id === id)?.name ?? id, rule = RULES[f.kind], fam = familyOf(f.kind), t = now();
    const full: EntryForm = priced(f, pool), day = dayStart(f.startsAt), a = minuteOfDay(f.startsAt), b = Math.round((f.endsAt - day) / MINUTE), whole = isAllDay(f), dates = this.dates() as number[], rep = this.rep as Repeat;
    const missing = missingIn(f) || (!dates.length ? "重复里一天都没选" : ""), base = missing ? [] : changesOf(full, this.was, all), redo = this.data.redo as boolean, live = held<Entry>(), series = this.entry ? seriesOf(this.entry, live) : null, later = !this.entry ? [] : redo ? series!.list : followersOf(this.entry, live);
    this.series = series;
    const twins = this.entry && !redo ? twinsOf(this.entry, live) : [], along = (this.along = redo ? later : [...(this.data.follow ? later : []), ...(this.data.both ? twins : [])]) as Entry[];
    const re = redo && !missing ? redoChanges(full, this.entry, this.was, later, dates, all) : null, fresh = re?.add ?? [], cut = re?.cut ?? 0, away = this.entry ? day - dayStart(this.entry.startsAt) : 0;
    this.later = later; this.added = fresh.length; this.cutN = cut;
    const carry = (x: Entry) => { const by = later.includes(x) ? 0 : away; return followChange({ ...full, startsAt: full.startsAt - by, endsAt: full.endsAt - by }, this.entry, x, all); };
    this.changes = re ? re.changes : this.entry ? [...base, ...along.flatMap(carry)] : dates.flatMap((d) => base.map((c) => onDay(c, d, day)));
    const skip = new Set([...this.was.map((e: Entry) => e.id), ...along.map((x) => x.id)]), hits = new Map<number, Conflict[]>();
    for (const c of this.changes as Change[]) if (c.op !== "remove") { const h = findConflicts({ ...c.entry, id: undefined }, pool, skip); if (h.length) hits.set(dayStart(c.entry.startsAt), [...(hits.get(dayStart(c.entry.startsAt)) ?? []), ...h]); }
    this.badDays = [...hits].filter(([, l]) => l.some((c) => c.level === "stop")).map(([d]) => d);
    const free = fam === "lesson" && ["one", "group"].includes(f.kind) ? f.students.filter((s) => !full.prices[s] && !f.cancels[s]) : [], gaps = missing ? [] : uncovered(f);
    // 撞课必须改，其余的看一眼就行，分开说
    const say = (stop: boolean) => [...new Set([...hits.values()].flat().filter((c) => (c.level === "stop") === stop).map((c) => conflictText(c, name)))], hard = say(true), soft = say(false).concat(!missing && free.length ? [`${free.map(name).join("、")}没有单价`] : [], gaps.length ? [`${gaps.map(([x, y]) => `${fromMinutes(x)}–${fromMinutes(y)}`).join("，")} 没有老师值班`] : []);
    const notes = (this.notes = [...hard, ...soft]);
    const one = this.changes.length === 1 && this.changes[0].op !== "remove" ? this.changes[0].entry : null, other = hard.length && dates.length === 1 && one ? freeStarts(one, pool, t, skip) : [];
    const seek = this.seek ?? f.startsAt, all2 = fam === "meeting" && !whole && one && f.teachers.length + f.students.length > 1 ? meetSlots({ ...one, startsAt: seek, endsAt: seek + one.endsAt - one.startsAt }, pool.filter((e) => !skip.has(e.id)), t) : [];
    const month = monthKey(t), ahead = (this.entry ? fresh : dates).filter((d) => monthKey(d) > month);
    this.drafts = this.data.draft && draftable(f.kind) ? ahead : [];
    const tooMany = this.changes.length > MAX_TIMES, many = this.data.allNotes ? 99 : dates.length > 1 ? 1 : 2, shown = hard.length ? hard.slice(0, many) : soft.slice(0, many), softShown = hard.length && this.data.allNotes ? soft : [];
    const row = (id: string, teacher: boolean) => { const [x, y] = timeOf(f, id), short = teacher || f.kind === "evening"; return { id, name: name(id), a: fromMinutes(x), b: fromMinutes(y), price: full.prices[id] ?? "", hasPrice: rule.price && !(f.kind === "evening" && !teacher), off: !!f.cancels[id], at: short ? (f.cancels[id] ? 1 : 0) : Math.max(0, TIERS.indexOf(f.cancels[id] ?? "")), tag: short ? (f.cancels[id] ? "不来" : teacher ? "值班" : "会来") : TIER_TEXT[f.cancels[id] ?? ""] ?? f.cancels[id] }; };
    this.setData({
      f, fam, famAt: FAMS.indexOf(fam), kinds: (Object.keys(KINDS) as Kind[]).filter((k) => KINDS[k].family === fam).map((id) => ({ id, t: KINDS[id].label })),
      rule: { title: rule.title, hint: rule.hint, teacher: rule.teacher, teachers: rule.teachers, students: rule.students, own: rule.own, price: rule.price, allDay: rule.allDay, place: rule.place, info: rule.info },
      teachers: f.teachers.length > 4 ? `${f.teachers.slice(0, 3).map(name).join("、")}等 ${f.teachers.length} 位` : f.teachers.map(name).join("、"), students: rule.students === "one" ? f.students.map(name).join("、") : f.students.length ? `${f.students.length} 位` : "",
      kids: (rule.price || rule.students !== "one") ? f.students.map((s) => row(s, false)) : [], staff: f.kind === "evening" ? f.teachers.map((x) => row(x, true)) : [], gaps: gaps.map(([x, y]) => `${fromMinutes(x)}–${fromMinutes(y)}`).join("，"),
      classes: f.kind === "group" && !this.entry && !f.students.length ? classesOf(pool, f.teachers, t).slice(0, 4).map((c) => ({ id: c.id, t: c.title, s: `${teachersOf(c).join("、")}，${studentsOf(c).length} 人` })) : [],
      day: dateKey(day), dayText: `${dayLabel(day)} ${WEEKDAYS[weekday(day)]}`, a: fromMinutes(a), b: fromMinutes(b), len: b > a && !whole ? lengthOf(b - a) : "", whole,
      badHead: !hard.length ? "请留意" : this.badDays.length && dates.length > 1 ? `${this.badDays.slice(0, 3).map(dayLabel).join("、")}${this.badDays.length > 3 ? `等 ${this.badDays.length} 天` : ""}撞课` : "撞课，不能保存", bad: hard.length && dates.length > 1 && !this.data.allNotes ? [] : shown, notes: notes.length, soft: softShown, moreBad: notes.length - shown.length - softShown.length, other: other.map((x) => ({ m: minuteOfDay(x), t: clock(x) })), noDuty: f.kind === "evening" && !hard.length && notes.some((x: string) => x.includes("没有老师值班")), stop: this.badDays.length > 0, meets: all2.map((s) => ({ s: s.startsAt, on: s.startsAt === f.startsAt, t: `${dayStart(s.startsAt) === dayStart(t) ? "今天" : WEEKDAYS[weekday(s.startsAt)]} ${clock(s.startsAt)}`, d: s.missing.length ? `缺 ${s.missing.length > 1 ? `${s.missing.length} 位` : name(s.missing[0]).split(" ")[0]}` : dayLabel(s.startsAt) })), clear: this.badDays.length && this.badDays.length < dates.length ? this.badDays.length : 0,
      missing: missing || (tooMany ? `一次最多 ${MAX_TIMES} 处，请分两次排` : ""), save: !this.entry && dates.length > 1 ? `新建 ${dates.length} 次` : "保存", times: dates.length,
      draftText: ahead.length && draftable(f.kind) && app().me.phase < 4 ? `${[...new Set(ahead.map((d) => Number(monthKey(d).slice(5))))].join("、")} 月的先放草稿` : "",
      canRedo: !!this.entry && f.kind !== "evening" && this.entry.startsAt > t && !this.data.locked, twins: twins.length, twinText: `${[...new Set(twins.map((x) => weekday(x.startsAt)))].sort().map((d) => WEEKDAYS[d]).join("、")}的 ${twins.length} 次也一起改`, delText: f.kind === "evening" ? "删除整晚" : !redo && along.length ? `删除这 ${along.length + 1} 次` : "删除这个日程",
      later: redo ? 0 : later.length, laterText: later.length ? `${WEEKDAYS[weekday(this.entry.startsAt)]} ${span(this.entry.startsAt, this.entry.endsAt)}，到${dayLabel(later[later.length - 1].startsAt)}` : "",
    });
    this.drawRepeat(rep, day, hits);
    if (this.entry) this.setData(redo ? { repSum: [fresh.length && `加 ${fresh.length} 次`, cut && `去掉 ${cut} 次`].filter(Boolean).join("，") || this.data.repSum } : { repText: ((soft) => [series!.list.length ? `${repeatText(series!.rule, dayStart(this.entry.startsAt))}，后面还有 ${series!.list.length} 次` : soft ? "" : "不重复", soft].filter(Boolean).join("，"))(draftsLike(this.entry, Object.values(this.soft ?? {}).flat().map((x: any) => ({ ...x, title: x.title.replace("（草稿）", "") })))) , repSum: "" });
    if (this.data.naming) this.drawNames();
  },
  drawRepeat(rep: Repeat, day: number, hits: Map<number, Conflict[]>) {
    const all = new Set(datesOf(rep, day)), kept = new Set(keptDates(rep, day)), m = this.data.calMonth as string, on = rep.every !== "none";
    this.setData({
      rep, repText: on ? repeatText(rep, day) : "不重复", repSum: on ? `${untilLabel(rep)}，${kept.size} 次` : "", unit: rep.every === "day" ? "天" : rep.every === "month" ? "个月" : "周",
      days: WEEKDAYS.map((w, i) => ({ i, t: w.slice(1), on: rep.days.includes(i) })), byText: [repeatText({ ...rep, every: "month", by: "date", gap: 1 }, day), repeatText({ ...rep, every: "month", by: "nth", gap: 1 }, day)],
      untilText: `${dayLabel(rep.until)} ${WEEKDAYS[weekday(rep.until)]}`, untilKey: dateKey(rep.until), ends: [0, 1].map((n) => monthRange(addMonths(monthKey(day), n))[1] - DAY).filter((d) => d !== rep.until && d > day).slice(-1).map((d) => ({ d, t: `${Number(monthKey(d).slice(5))} 月底` })), calHead: `${m.slice(0, 4)} 年 ${Number(m.slice(5))} 月`,
      jumpTo: ((last, first) => (!on || last === first ? "" : last > m ? last : first))(monthKey(Math.max(day, ...all)), monthKey(day)),
      cal: on ? monthDays(m).map((x) => ({ d: x.d, n: x.n, cls: `${x.out ? "out" : ""} ${kept.has(x.d) ? (hits.get(x.d)?.some((c) => c.level === "stop") ? "on bad" : "on") : all.has(x.d) ? "cut" : ""}` })) : [],
    });
  },

  // ---------- 填表 ----------
  family(e: any) { tap(); this.f = switchKind(this.f, FIRST[e.currentTarget.dataset.f as Family]); this.set({}); },
  kind(e: any) { tap(); this.f = switchKind(this.f, e.currentTarget.dataset.k); this.set({}); },
  place(e: any) { tap(); this.set({ place: e.currentTarget.dataset.p }); },
  info(e: any) { this.f = { ...this.f, info: e.detail.value }; },
  pick(e: any) {
    if (this.data.locked) return;
    const role = e.currentTarget.dataset.r, key = role === "teacher" ? "teachers" : "students", how = RULES[(this.f as EntryForm).kind][key];
    app().hand = { mode: how === "one" ? "single" : "many", role, value: this.f[key], back: (v: string[]) => {
      const f = this.f as EntryForm, times = { ...f.times };
      // 晚托新加的值班老师，先补上还没人看的那段
      if (key === "teachers" && f.kind === "evening") { let g = { ...f, teachers: f.teachers.filter((x) => v.includes(x)) }; for (const id of v.filter((x) => !f.teachers.includes(x))) { const gap = gapFor(g); if (gap[0] !== timeOf(f, "")[0] || gap[1] !== timeOf(f, "")[1]) times[id] = gap; g = { ...g, teachers: [...g.teachers, id], times }; } }
      this.set({ [key]: v, times });
    } };
    wx.navigateTo({ url: "/pages/pick/index" });
  },
  drop(e: any) { const id = e.currentTarget.dataset.id, f = this.f as EntryForm; tap(); this.set({ teachers: f.teachers.filter((x) => x !== id), students: f.students.filter((x) => x !== id) }); },
  like(e: any) { const c = held<Entry>().find((x) => x.id === e.currentTarget.dataset.id); if (!c) return; const g = formOf(c); tap(); this.set({ title: g.title, students: g.students, teachers: g.teachers, prices: g.prices, place: g.place, endsAt: this.f.startsAt + c.endsAt - c.startsAt }); },
  date(e: any) {
    const f = this.f as EntryForm, d = parseDate(e.detail.value), by = d - dayStart(f.startsAt), r = this.rep as Repeat;
    if (r.every !== "none") this.rep = { ...repeatFrom(d, r.every), gap: r.gap, by: r.by, end: r.end, count: r.count, days: r.days.length > 1 ? r.days : [weekday(d)] };
    this.setData({ calMonth: monthKey(d) }); this.set({ startsAt: f.startsAt + by, endsAt: f.endsAt + by }); void this.near();
  },
  time(e: any) {
    const f = this.f as EntryForm, day = dayStart(f.startsAt), m = Math.round(toMinutes(e.detail.value) / 5) * 5, id = e.currentTarget.dataset.id, start = e.currentTarget.dataset.k === "a";
    if (id) { const t = moveOwn(timeOf(f, id), start ? 0 : 1, m), times = { ...f.times }, [x, y] = timeOf(f, ""); if (t[0] === x && t[1] === y) delete times[id]; else times[id] = t; this.set({ times }); return; }
    const s = day + m * MINUTE;
    if (start) this.set({ startsAt: s, endsAt: Math.min(s + f.endsAt - f.startsAt, day + 1425 * MINUTE) }); else this.set({ endsAt: s });
  },
  free(e: any) { const f = this.f as EntryForm, s = dayStart(f.startsAt) + e.currentTarget.dataset.m * MINUTE; tap(); this.set({ startsAt: s, endsAt: s + f.endsAt - f.startsAt }); },
  goDuty() { this.setData({ into: "" }); this.setData({ into: "duty" }); },
  allNotes() { this.setData({ allNotes: true }); this.draw(); },
  monthEnd(e: any) { tap(); this.turn({ until: e.currentTarget.dataset.d }); },
  allDay() { tap(); const day = dayStart(this.f.startsAt); this.set(this.data.whole ? { startsAt: day + 9 * HOUR, endsAt: day + 11 * HOUR } : { startsAt: day, endsAt: day + 23.5 * HOUR }); },
  price(e: any) { this.f = { ...this.f, prices: { ...this.f.prices, [e.currentTarget.dataset.id]: String(e.detail.value).replace(/[^\d.]/g, "") } }; this.draw(); },
  cancel(e: any) { const { id, s } = e.currentTarget.dataset; this.set({ cancels: { ...this.f.cancels, [id]: (s ? COMES : TIERS)[Number(e.detail.value)] } }); },

  // ---------- 科目、名称 ----------
  name() { if (this.data.locked) return; tap(); this.setData({ naming: true, q: "" }); this.drawNames(); },
  nameOff() { this.setData({ naming: false }); },
  find(e: any) { this.setData({ q: e.detail.value }); this.drawNames(); },
  drawNames() {
    const f = this.f as EntryForm, q = this.data.q.trim().toLowerCase(), staff = (this.people as Person[]).filter((p) => p.role === "teacher"), his = [...new Set(staff.filter((p) => f.teachers.includes(p.id)).flatMap((p) => p.subjects ?? []))];
    const groups = RULES[f.kind].picks === "subject" ? [{ t: his.length ? "老师教的" : "", l: his }, { t: his.length ? "其他科目" : "", l: [...new Set([...held<Entry>().filter((e) => draftable(e.kind)).flatMap((e) => e.seats.flatMap((s) => s.types)), ...staff.flatMap((p) => p.subjects ?? [])])].filter((x) => !his.includes(x)) }] : [{ t: "", l: NAMES[f.kind] ?? [] }];
    const names = groups.map((g) => ({ t: g.t, l: g.l.filter((x) => !q || x.toLowerCase().includes(q)).slice(0, 40) })).filter((g) => g.l.length);
    this.setData({ names, fresh: q && !names.some((g) => g.l.some((x) => x.toLowerCase() === q)) ? this.data.q.trim() : "" });
  },
  named(e: any) { tap(); this.setData({ naming: false }); this.set({ title: e.currentTarget.dataset.t }); },

  // ---------- 重复 ----------
  repeatOn() {
    tap();
    if (this.entry && !this.data.redo) {
      const day = dayStart(this.f.startsAt); this.rep = this.series.rule;
      this.rep0 = JSON.stringify(this.rep); this.setData({ redo: true, follow: false, both: false, sure: false, calMonth: monthKey(day) }); this.draw();
    }
    this.setData({ repeating: true });
  },
  // 只是打开看看、什么都没改：不算改重复
  repeatOff() { if (this.data.redo && JSON.stringify(this.rep) === this.rep0) this.setData({ redo: false }); this.setData({ repeating: false }); void this.near(); },
  turn(p: Partial<Repeat>) { this.rep = { ...this.rep, ...p }; this.set({}); void this.near(); },
  every(e: any) { tap(); const v = e.currentTarget.dataset.v as Every, day = dayStart(this.f.startsAt); this.setData({ calMonth: monthKey(day) }); this.turn(v === "none" ? { every: v } : repeatFrom(day, v)); },
  wd(e: any) { tap(); const i = Number(e.currentTarget.dataset.i), days = this.rep.days as number[]; this.turn({ skip: [], days: days.includes(i) ? days.filter((x) => x !== i) : [...days, i] }); },
  by(e: any) { tap(); this.turn({ by: e.currentTarget.dataset.v, skip: [] }); },
  gap(e: any) { const gap = this.rep.gap + Number(e.currentTarget.dataset.n); if (gap < 1 || gap > 12) return; tap(); this.turn({ gap, skip: [] }); },
  end(e: any) { tap(); this.turn({ end: e.currentTarget.dataset.v }); },
  count(e: any) { const count = this.rep.count + Number(e.currentTarget.dataset.n); if (count < 1 || count > MAX_TIMES) return; tap(); this.turn({ count }); },
  until(e: any) { this.turn({ until: untilOf(e.detail.value) }); },
  calGo(e: any) { tap(); this.setData({ calMonth: e.currentTarget.dataset.m }); this.draw(); },
  calTurn(e: any) { tap(); this.setData({ calMonth: addMonths(this.data.calMonth, Number(e.currentTarget.dataset.n)) }); this.draw(); },
  cut(e: any) { const d = e.currentTarget.dataset.d, r = this.rep as Repeat; if (!datesOf(r, dayStart(this.f.startsAt)).includes(d)) return; tap(); this.turn({ skip: r.skip.includes(d) ? r.skip.filter((x) => x !== d) : [...r.skip, d] }); },
  cutBad() { tap(); this.turn({ skip: [...this.rep.skip, ...this.badDays] }); },
  drafting() { tap(); this.setData({ draft: !this.data.draft }); this.draw(); },
  bothing() { tap(); this.setData({ both: !this.data.both, sure: false }); this.draw(); },
  following() { tap(); this.setData({ follow: !this.data.follow, sure: false }); this.draw(); },

  // ---------- 保存 ----------
  async write(changes: Change[], done: string, items: ReturnType<typeof itemsOf> = []) {
    const put: { id: string; rev: number }[] = [];
    this.setData({ busy: true });
    try {
      // 先写课表再放草稿；草稿没放成时再点一次，只补草稿
      const r = this.wrote ?? (changes.length ? await call<{ logs: string[]; closed?: string[] }>("POST", "/changes", { changes, via: "manual", requestId: requestId(), allowWarn: true }) : { logs: [] });
      this.wrote = r;
      for (const m of new Set(items.map((x) => monthKey(x.startsAt)))) put.push(...(await call<{ plans: typeof put }>("POST", "/plans/add", { month: m, items: items.filter((x) => monthKey(x.startsAt) === m) })).plans.map((x) => ({ id: x.id, rev: x.rev })));
      tap("medium"); app().hand = { done: r.closed?.length ? `${done}，对应的申请也办结了` : done, logs: r.logs, undo: { requests: r.closed ?? [] }, put }; wx.navigateBack();
    } catch (e: any) { this.say(e.message, true); if (e.stale) { await months<Entry>(this.f.startsAt - DAY, this.f.endsAt + DAY); this.draw(); } }
    this.setData({ busy: false });
  },
  save() {
    if (this.notes.length && !this.data.sure) { this.setData({ sure: true }); return; }
    const drafts = new Set<number>(this.drafts), n = this.data.times, add = this.added, cut = this.cutN, all = this.changes as Change[], series = n > 1 ? requestId() : null;
    if (!all.length) { wx.navigateBack(); return; }
    const list = all.filter((c) => c.op !== "create" || !drafts.has(dayStart(c.entry.startsAt))).map((c): Change => (c.op === "create" && series ? { op: "create", entry: { ...c.entry, seriesId: series } } : c));
    const items = all.flatMap((c) => (c.op === "create" && drafts.has(dayStart(c.entry.startsAt)) ? itemsOf(c.entry) : []));
    void this.write(list, this.data.redo ? `重复改好了${add ? `，加了 ${add} 次` : ""}${cut ? `，去掉 ${cut} 次` : ""}` : this.entry ? (this.along.length ? `这次和后面 ${this.along.length} 次都改好了` : "已保存") : drafts.size ? `${list.length ? `${n - drafts.size} 节进了课表，` : ""}${drafts.size} 节放进了草稿` : n > 1 ? `已新建 ${n} 次` : "已新建", items);
  },
  remove() { const list = [...this.was, ...(this.data.redo ? [] : this.along)] as Entry[]; wx.showModal({ title: list.length > 1 ? (this.f.kind === "evening" ? "删除整晚的晚托？" : `删除这 ${list.length} 次？`) : "删除这个日程？", content: "删掉的可以马上撤回，关掉提示后要到网页「飞书同步」里找", confirmText: "删除", confirmColor: "#bf3f08", success: (r: any) => { if (r.confirm) void this.write(list.map((e) => ({ op: "remove", id: e.id, rev: e.rev })), list.length > 1 ? `已删除 ${list.length} 个` : "已删除"); } }); },
  again() { app().hand = { like: this.entry, seed: { startsAt: this.entry.startsAt } }; wx.redirectTo({ url: "/pages/edit/index" }); },
  leave() {
    if ((JSON.stringify(this.f) === this.first && (this.entry ? !this.data.redo : this.rep.every === "none")) || this.data.locked) { wx.navigateBack(); return; }
    wx.showModal({ title: "改动还没保存", confirmText: "不要了", cancelText: "接着改", success: (r: any) => { if (r.confirm) wx.navigateBack(); } });
  },
});
