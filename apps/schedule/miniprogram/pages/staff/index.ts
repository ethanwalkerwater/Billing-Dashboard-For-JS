import { conflictMap, findConflicts } from "../../../src/domain/conflict";
import { freeTeachers } from "../../../src/domain/solver";
import { conflictText, foldNights, isClass, itemGap, alongWith, leaveWays, moveSlots, sessionOf, slotText, whoLine } from "../../../src/domain/staff";
import { DAY, HOUR, MINUTE, WEEKDAYS, addMonths, clock, dateKey, dayLabel, dayStart, fromMinutes, monthKey, monthRange, parseDate, calendarSpan as span, toMinutes, weekday } from "../../../src/domain/time";
import { itemsOf, patternsOf, skippedText, splitAhead } from "../../../src/domain/plan";
import { CANCEL_TIERS, FAMILIES, TIER_TEXT, byPlan, familyOf, isCancelled, planLabel, planState, studentsOf, teachersOf } from "../../../src/domain/types";
import type { Change, ChangeRequest, Entry, Family, Person, Plan } from "../../../src/domain/types";
import type { Proposal } from "../../../src/server/assistant";
import type { Idea } from "../../../src/server/ideas";
import { cardTime, snapshotFrom, THIS_MONTH, monthIndex, weekIndex, weekSpan, account, app, bar, call, held, monthAt as monthIn, monthStrip, months, now, people, requestId, strip, tap, weekAt } from "../../lib";

type PlanRow = Plan & { conflicts: Record<string, { level: string }[]> };
type Asked = ChangeRequest & { who: string; entry: Entry | null };
const LOOK: Record<ReturnType<typeof planState>, [string, string]> = { stale: ["warn", "i-circle-alert"], draft: ["", "i-circle-dashed"], sent: ["", "i-clock"], changes: ["warn", "i-circle-alert"], confirmed: ["blue", "i-check"], published: ["blue", "i-check"] };
const TRIES = __DEMO__ ? ["给林听澜下个月每周二、四晚上排两小时IG数学", "Emma Zhou 明天请假", "周六下午 3 点到 5 点哪些老师有空", "取消林听澜今天的课", "按最近的规律起草下个月课表"] : ["周六下午 3 点到 5 点哪些老师有空", "按最近的规律起草下个月课表"];
const ago = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.round(ms / MINUTE))} 分钟前` : ms < DAY ? `${Math.round(ms / HOUR)} 小时前` : `${Math.round(ms / DAY)} 天前`);
const MINUTES = Array.from({ length: 56 }, (_, i) => 8 * 60 + i * 15);

Page({
  data: {
    viewer: true, detail: null, bar: {}, tabH: 62, still: "", tab: "board", head: "", phase: 1, blank: "", busy: false, pulling: false, error: "",
    tabs: [{ id: "board", t: "课表", icon: "i-calendar-days" }, { id: "todo", t: "待处理", icon: "i-inbox" }, { id: "plans", t: "下月排课", icon: "i-calendar-plus" }, { id: "ai", t: "AI 排课", icon: "i-sparkles" }], open: 0,
    weeks: [], view: "week", mi: THIS_MONTH, mdays: [], index: 0, sel: 0, isToday: true, who: null, free: null, idle: [], rows: null, listKey: "", layers: (Object.keys(FAMILIES) as Family[]).map((id) => ({ id, t: FAMILIES[id], on: true })),
    todo: null, past: null, me: "", month: 1, monthNames: [], tiers: CANCEL_TIERS.map((t) => TIER_TEXT[t]), when: [], plans: null, rest: 0, ready: 0,
    tries: TRIES, text: "", said: "", talk: [], sendN: 0, thinking: false, aiErr: "", ans: null, kb: 0, aiEnd: "", ideas: null, idea: "", after: "", rest0: null,
  },
  onLoad() {
    if (!app().me) { wx.reLaunch({ url: "/pages/index/index" }); return; }
    const b = bar(), t = now(), days = Array.from({ length: 21 }, (_, i) => dayStart(t) + i * DAY);
    this.days = days;
    this.setData({ index: weekIndex(t), viewer: !!app().me.viewer || __DEMO__, bar: b, tabH: 54 + (b.safe || 8), still: app().motion ? "" : "still", me: app().me.name.slice(0, 1), phase: app().me.phase, monthNames: [0, 1, 2, 3, 4, 5].map((i) => `${Number(this.monthAt(i).slice(5))} 月排课`), sel: dayStart(t), when: [days.map((d) => `${dayLabel(d)} ${WEEKDAYS[weekday(d)]}`), MINUTES.map(fromMinutes)] });
    this.title();
  },
  onShow() {
    if (!app().me) return;
    const a = app();
    if (a.hand?.person !== undefined) { this.setData({ who: a.hand.person }); a.hand = null; }
    if (a.hand?.done) { const { done, logs, undo, put } = a.hand; a.hand = null; if (!logs?.length || this.data.tab !== "board") this.booked = null; this.done(done, logs, undo, put?.length ? async () => { for (const x of put) await call("POST", "/plans/unadd", x); } : undefined); } else this.booked = null;
    void this.load();
  },
  monthAt(i: number) { return addMonths(monthKey(now()), i); },
  pickMonth(e: any) { this.setData({ month: Number(e.detail.value), plans: null }); this.title(); void this.load(); },
  account() { account(this); },
  title() { const { tab, sel } = this.data; this.setData({ isToday: sel === dayStart(now()), head: tab === "board" ? `${dayLabel(sel)} ${WEEKDAYS[weekday(sel)]}` : tab === "todo" ? "待处理" : tab === "plans" ? this.data.monthNames[this.data.month] : "AI 排课" }); },
  tab(e: any) { const tab = e.currentTarget.dataset.id; if (tab === this.data.tab) return; tap(); this.setData({ tab, kb: 0 }); this.title(); void this.load(); },
  say(text: string, bad = false, action?: string, run?: () => void) { this.selectComponent("#snack").show({ text, bad, action, run }); },
  /** 改完给一次反悔的机会，一次改几个就一起撤 */
  done(text: string, ids: string[], more: Record<string, string | string[]> = {}, also?: () => Promise<unknown>) { this.say(text, false, ids?.length || also ? "撤回" : undefined, async () => { try { if (ids?.length) await call("POST", "/undo", { ids, ...more }); await also?.(); this.say(more.plan ? "已撤回，草稿还在" : more.requests?.length ? "已撤回，申请回到待处理" : "已撤回"); } catch (e: any) { this.say(e.message, true); } void this.load(); }); },
  async read() { this.setData({ busy: true }); try { await call("POST", "/sync/pull", { month: monthKey(this.data.sel) }); await this.load(); } catch (e: any) { this.say(e.message, true); } this.setData({ busy: false }); },
  async pull() { this.setData({ pulling: true }); await this.load(); this.setData({ pulling: false }); },

  async load(fresh = true) {
    const t = now(), tab = this.data.tab;
    try {
      const [from, to] = weekSpan(this.data.index, t);
      const loadBoard = tab === "board" ? months<Entry>(snapshotFrom(this.data.view === "month" ? this.data.sel : from, t), this.data.view === "month" ? this.data.sel + DAY : to, fresh) : null;
      [this.people] = await Promise.all([people(), loadBoard]);
      this.names = new Map((this.people as Person[]).map((p) => [p.id, p.name]));
      if (this.data.viewer) { this.setData({ error: "" }); this.draw(); return; }
      const reqs = call<{ requests: Asked[] }>("GET", "/requests").then((r) => { this.asks = r.requests.filter((x) => x.status === "open"); this.closed = r.requests.filter((x) => x.status !== "open"); this.setData({ open: this.asks.length, past: r.requests.filter((x) => x.status !== "open").sort((x, y) => (y.closedAt ?? y.createdAt) - (x.closedAt ?? x.createdAt)).slice(0, 60).map((x) => ({ id: x.id, back: x.status === "rejected" || (this.data.phase >= 3 && !!x.logs?.length), who: x.who, act: this.act(x), slot: x.about || (x.entry ? `${slotText(x.entry)} ${x.entry.title}` : "这节课已经不在课表里"), cur: x.about && x.entry && x.about !== `${slotText(x.entry)} ${x.entry.title}` ? `${slotText(x.entry)} ${x.entry.title}` : "", end: [x.status === "done" ? "已同意" : x.status === "withdrawn" ? "对方撤回了" : "没同意", x.result && (TIER_TEXT[x.result] ?? x.result), x.reply && `回复「${x.reply}」`].filter(Boolean).join("，") })) }); });
      if (tab === "todo") { await Promise.all([reqs, months<Entry>(dayStart(t), dayStart(t) + 37 * DAY)]); this.drawTodo(); }
      else if (tab === "plans") await this.loadPlans();
      else if (!this.data.said) await this.look();
      this.setData({ error: "" });
      this.draw();
      await reqs;
    } catch (e: any) { this.setData({ error: e.message }); this.say(e.message, true); }
  },
  act: (r: Asked) => `${r.role === "teacher" ? "老师" : ""}${r.kind === "move" ? "想换时间" : r.reason === "sick" ? "请病假" : "请假"}`,
  name(id: string) { return this.names?.get(id) ?? id; },

  // ---------- 课表 ----------
  draw() {
    const { sel, who, layers, free, index } = this.data, t = now(), name = (id: string) => this.name(id);
    const [a,b] = this.data.view === "month" ? monthRange(monthKey(sel)) : weekSpan(index, t);
    const all = held<Entry>().filter(e => e.startsAt < b && e.endsAt > a), hide = new Set(layers.filter((l: any) => !l.on).map((l: any) => l.id));
    const mine = all.filter((e) => !hide.has(familyOf(e.kind)) && (!who || (who.role === "teacher" ? teachersOf(e) : studentsOf(e)).includes(who.id)));
    const list = foldNights(mine.filter((e) => e.startsAt < sel + DAY && e.endsAt > sel));
    this.visible = list;
    const clash = conflictMap(all);
    const badDays = new Set(mine.filter(e => clash.has(e.id)).map(e => dayStart(e.startsAt)));
    const classes = foldNights(mine).filter(isClass);
    const at = sel === dayStart(t) ? list.findIndex((e) => e.startsAt > t) : -1;
    const rows = app().cache[monthKey(sel)] ? list.map((e, i) => {
      const off = isCancelled(e), ts = teachersOf(e), whole = e.endsAt - e.startsAt >= 10 * HOUR, bad = clash.has(e.id);
      return { id: e.id, kind: e.kind, title: e.kind === "evening" && !studentsOf(e).length ? "晚托值班" : e.title, ...(whole ? { a: "整天", b: "" } : cardTime(e, sel)), sub: [ts.length > 3 ? `${ts.length} 位老师` : ts.join("、"), studentsOf(e).length ? whoLine(e, name) : "", e.place].filter(Boolean).join("，"),
        cls: `${off ? "off" : ""} ${e.endsAt <= t ? "past" : ""}`, tag: off ? "已取消" : bad ? "撞课" : "", tone: bad && !off ? "act" : "", nowline: i === at && i > 0 ? clock(t) : "" };
    }) : null;
    const month = app().cache[monthKey(sel)];
    const blank = month && !month.syncedAt && app().me.phase < 4 ? `${Number(monthKey(sel).slice(5))} 月的课还没从飞书读进来` : "";
    const freeError = !free ? "" : blank || (free[0] >= free[1] ? "结束时间要晚于开始时间" : "");
    const range = free && month && !freeError && [sel + toMinutes(free[0]) * MINUTE, sel + toMinutes(free[1]) * MINUTE];
    // 刚从这里排上课的老师留在最上面，看得到排到了哪
    const got = range && this.booked && all.find((e) => teachersOf(e).includes(this.booked) && e.startsAt < range[1] && e.endsAt > range[0] && !isCancelled(e));
    this.setData({
      got: got ? { id: got.id, who: this.booked, t: `${clock(got.startsAt)}–${clock(got.endsAt)} ${got.title}` } : null,
      blank, freeError,
      rows, listKey: `${sel}|${who?.id ?? ""}|${free ? 1 : 0}|${rows ? 1 : 0}`, ...(this.data.view === "month" ? { mdays: monthStrip(this.data.mi, t, classes, sel, [], badDays) } : { weeks: strip(index, t, classes, sel, [], badDays) }), index,
      idle: range && this.people && range[1] > range[0] ? freeTeachers(this.people, all, range[0], range[1]).map((x) => ({ id: x.id, sub: x.note || x.subjects.slice(0, 3).join("、") })) : [],
    });
  },
  turn(e: any) { const index = e.detail, t = now(), [a, b] = weekSpan(index, t); this.setData({ index, sel: Math.min(b - DAY, Math.max(a, weekAt(index, t) + weekday(this.data.sel) * DAY)) }); this.title(); this.draw(); void this.load(false); },
  day(e: any) { tap(); this.setData({ sel: e.detail }); this.title(); this.draw(); if (!app().cache[monthKey(e.detail)] || !app().cache[monthKey(snapshotFrom(e.detail, now()))]) void this.load(false); },
  today() { this.setData({ index: weekIndex(now()), mi: THIS_MONTH, sel: dayStart(now()) }); this.title(); this.draw(); void this.load(false); },
  /** 周条和月历来回切，选中的那天不变 */
  spread() {
    tap();
    const { view, sel } = this.data, t = now();
    this.setData(view === "week" ? { view: "month", mi: monthIndex(sel, t) } : { view: "week", index: weekIndex(sel, t) });
    this.draw(); void this.load(false);
  },
  page(e: any) { const mi = e.detail, t = now(), m = monthIn(mi, t); this.setData({ mi, sel: m === monthKey(t) ? dayStart(t) : monthRange(m)[0] }); this.title(); this.draw(); void this.load(false); },
  date(e: any) { const i = monthIndex(e.detail, now()); if (i < 0) return; this.setData({ mi: i }); this.day(e); },
  layer(e: any) { this.setData({ layers: this.data.layers.map((l: any) => (l.id === e.currentTarget.dataset.f ? { ...l, on: !l.on } : l)) }); this.draw(); },
  person() { app().hand = { mode: "one", value: [] }; wx.navigateTo({ url: "/pages/pick/index" }); },
  everyone() { this.setData({ who: null }); this.draw(); },
  freeOn() { tap(); this.setData({ free: this.data.free ? null : ["15:00", "17:00"] }); this.draw(); },
  freeAt(e: any) { const free = [...this.data.free]; free[Number(e.currentTarget.dataset.k)] = e.detail.value; this.setData({ free }); this.draw(); },
  book(e: any) { const { t, from, to } = e.currentTarget.dataset; this.booked = t; const { sel, free } = this.data; this.go({ startsAt: from ? Number(from) : sel + toMinutes(free[0]) * MINUTE, endsAt: to ? Number(to) : sel + toMinutes(free[1]) * MINUTE, teachers: [t] }); },
  create() { const { who, sel } = this.data; this.go({ startsAt: Math.max(sel, dayStart(now())) + 15 * HOUR, teachers: who?.role === "teacher" ? [who.id] : [], students: who?.role === "student" ? [who.id] : [] }); },
  go(seed: unknown) { app().hand = { seed }; wx.navigateTo({ url: "/pages/edit/index" }); },
  closeDetail() { this.setData({ detail: null }); },
  edit(e: any) {
    const id = e.currentTarget.dataset.id;
    const entry = (this.data.viewer ? this.visible as Entry[] : held<Entry>()).find(x => x.id === id);
    if (!entry) return;
    if (this.data.viewer) {
      const teachers = teachersOf(entry).join("、");
      const students = studentsOf(entry).map(id => {
        const cancelled = entry.seats.filter(s => s.students.includes(id)).every(s => !!s.cancel);
        return this.name(id) + (cancelled ? "（已取消）" : "");
      }).join("、");
      const when = `${dayLabel(entry.startsAt)} ${WEEKDAYS[weekday(entry.startsAt)]} ${span(entry.startsAt, entry.endsAt)}`;
      this.setData({ detail: { title: entry.title, when, teachers, students, place: entry.place || "地点待定", off: isCancelled(entry) } });
      return;
    }
    app().hand = { entry, night: sessionOf(entry, held<Entry>()) }; wx.navigateTo({ url: "/pages/edit/index" }); },

  // ---------- 待处理 ----------
  drawTodo() {
    const t = now(), all = held<Entry>(), ways = (this.ways = new Map<string, ReturnType<typeof leaveWays>>()), old = new Map((this.data.todo ?? []).map((x: any) => [x.id, x]));
    this.setData({ todo: (this.asks as Asked[]).slice().sort((a, b) => (a.entry?.startsAt ?? 0) - (b.entry?.startsAt ?? 0)).map((r) => {
      const e = r.entry, was: any = old.get(r.id), tiered = r.kind === "leave" && r.role === "student" && e?.kind !== "evening", tier = was?.tier ?? (r.tier || (tiered ? "提前取消-0%" : ""));
      // 老师来不了：先找人代，再挪时间，最后才是取消
      const cover = this.data.phase >= 3 && r.kind === "leave" && r.role === "teacher" && !!e;
      if (cover) ways.set(r.id, leaveWays(e, r.personId, all, t, dayStart(e.startsAt) + DAY, this.people));
      const also = (this.asks as Asked[]).filter((o) => o.id !== r.id && o.entryId === r.entryId).map((o) => `${o.who.split(" ")[0]}也为这节课提了${o.kind === "move" ? "换时间" : "请假"}`).join("，");
      return { id: r.id, who: r.who, also: [also && `${also}，批一条，另一条一起办结`, e && alongWith(e, r) ? `一起上课的另外 ${alongWith(e, r)} 位也会改时间` : ""].filter(Boolean).join("；"), with: e ? [...studentsOf(e), ...teachersOf(e)].filter((x) => x !== r.personId).map((x) => this.name(x).split(" ")[0]).join("、") : "", cover, cancelAt: (ways.get(r.id) ?? []).findIndex((w) => w.kind === "cancel") + 1, direct: this.data.phase >= 3 && !!e, act: this.act(r), ago: ago(t - r.createdAt), entry: e?.id, kind: e?.kind ?? "one", slot: e ? `${slotText(e)} ${e.title}` : r.about ? `${r.about}，已经不在课表里` : "这节课已经不在课表里", note: r.note,
        move: r.kind === "move" && !!e, slots: r.kind === "move" && e ? moveSlots(e, all, t, r.note, r.want).map((s) => ({ ...s, mine: r.want?.includes(s.startsAt), t: `${WEEKDAYS[weekday(s.startsAt)]} ${clock(s.startsAt)}`, d: `${dayLabel(s.startsAt)}${r.want?.includes(s.startsAt) ? "，对方挑的" : ""}` })) : (ways.get(r.id) ?? []).map((w, i) => ({ startsAt: i + 1, t: w.title, d: w.detail })), pick: was?.pick ?? (r.kind === "move" && r.want?.length && e ? moveSlots(e, all, t, r.note, r.want)[0]?.startsAt : 0), own: was?.own ?? "", at: [0, 28],
        tiered, tier, tierT: TIER_TEXT[tier] ?? "", tierAt: Math.max(0, (CANCEL_TIERS as readonly string[]).indexOf(tier)), reply: was?.reply ?? "", bad: was?.bad ?? "", stop: false, gone: false, warned: false };
    }) });
  },
  patch(id: string, p: Record<string, unknown>) { const i = this.data.todo.findIndex((x: any) => x.id === id); if (i >= 0) this.setData(Object.fromEntries(Object.entries(p).map(([k, v]) => [`todo[${i}].${k}`, v]))); },
  slot(e: any) { tap(); const { r, s } = e.currentTarget.dataset; this.patch(r, { pick: s, own: "", bad: "", stop: false, warned: false }); },
  own(e: any) {
    const id = e.currentTarget.dataset.r, [d, m] = e.detail.value, s = this.days[d] + MINUTES[m] * MINUTE, x = (this.asks as Asked[]).find((r) => r.id === id)!.entry!;
    const bad = s <= now() || s === x.startsAt ? [] : findConflicts({ ...x, startsAt: s, endsAt: s + x.endsAt - x.startsAt }, held<Entry>());
    this.patch(id, { pick: s > now() && s !== x.startsAt ? s : 0, own: `${dayLabel(s)} ${clock(s)}`, at: [d, m], bad: s <= now() ? "这个时间已经过了" : s === x.startsAt ? "和原来的时间一样" : bad[0] ? conflictText(bad[0], (y) => this.name(y)) : "", stop: s <= now() || s === x.startsAt || bad.some((c) => c.level === "stop") });
  },
  tier(e: any) { this.patch(e.currentTarget.dataset.r, { tier: CANCEL_TIERS[e.detail.value], tierT: TIER_TEXT[CANCEL_TIERS[e.detail.value]], tierAt: Number(e.detail.value) }); },
  reply(e: any) { this.patch(e.currentTarget.dataset.r, { reply: e.detail.value }); },
  async resolve(ev: any) {
    const { r: id, s: status } = ev.currentTarget.dataset, x = this.data.todo.find((y: any) => y.id === id), r = (this.asks as Asked[]).find((y) => y.id === id)!, e = r.entry;
    // 刚办完一条，下一条滑上来：连点不能落到它身上
    if (Date.now() - (this.last ?? 0) < 900) return;
    if (status === "rejected" && !x.reply.trim()) { this.patch(id, { bad: "不同意要写一句为什么，对方会看到" }); tap("medium"); return; }
    const way = x.cover ? this.ways.get(id)?.[x.pick - 1] : undefined;
    const next = x.direct && e && status === "done" ? (way ? { ...way.entry, id: e.id } : x.move ? { ...e, startsAt: x.pick, endsAt: x.pick + e.endsAt - e.startsAt } : { ...e, seats: e.seats.map((s) => (r.role === "teacher" || s.students.includes(r.personId) ? { ...s, cancel: x.tier || "提前取消-0%" } : s)) }) : null;
    this.setData({ busy: true });
    try {
      const { logs, closed } = await call<{ logs: string[]; closed?: string[] }>("POST", "/requests/resolve", { id, status, reply: x.reply, requestId: requestId(), allowWarn: x.warned, ...(next ? { changes: [{ op: "update", id: e!.id, rev: e!.rev, entry: next }] } : {}) });
      tap("medium"); this.last = Date.now(); this.patch(id, { gone: true });
      if (status === "rejected") this.say("已回复，课表没动", false, "撤回", () => void this.reopen(id));
      else this.done( !x.direct ? "已告诉对方" : way && way.kind !== "cancel" ? `已改好，${way.title}` : x.move ? `已改到${dayLabel(next!.startsAt)} ${clock(next!.startsAt)}` : "已取消这节课", logs, { requests: closed ?? [id] });
      setTimeout(() => void this.load(), 320);
    } catch (err: any) { if (err.confirm) this.patch(id, { warned: true, bad: err.conflicts?.[0] ? conflictText(err.conflicts[0], (y) => this.name(y)) : err.message }); else this.say(err.message, true); if (err.stale) void this.load(); }
    this.setData({ busy: false });
  },

  /** 「不同意」点错了：课表没动过，把申请放回来 */
  async reopen(id: string) { try { await call("POST", "/requests/reopen", { id }); this.say("已撤回，申请回到待处理"); } catch (x: any) { this.say(x.message, true); } void this.load(); },
  /** 批过的随时能撤回；一起办结的那几条一起回来 */
  undoPast(e: any) {
    const r = (this.closed as Asked[]).find((x) => x.id === e.currentTarget.dataset.id)!;
    if (r.status === "rejected") { void this.reopen(r.id); return; }
    wx.showModal({ title: "撤回这次处理？", content: "课表回到处理之前，申请回到待处理", confirmText: "撤回", success: async (m: any) => { if (!m.confirm) return;
      try { await call("POST", "/undo", { ids: r.logs, requests: (this.closed as Asked[]).filter((x) => x.logs?.join() === r.logs!.join()).map((x) => x.id) }); this.say("已撤回，申请回到待处理"); } catch (x: any) { this.say(x.message, true); }
      void this.load(); } });
  },

  // ---------- 下月排课 ----------
  async loadPlans() {
    const month = this.monthAt(this.data.month);
    const list = (await call<{ plans: PlanRow[] }>("GET", `/plans?month=${month}`)).plans.sort(byPlan);
    const stop = (p: PlanRow) => Object.values(p.conflicts).flat().some((c) => c.level === "stop");
    this.planRows = list;
    // 只起草最近四周有固定规律的，没规律的起草不出来，不拿来凑数
    const edge = Math.min(monthRange(month)[0], dayStart(now()) + 7 * DAY); await months<Entry>(edge - 28 * DAY, edge, false);
    const recent = held<Entry>().filter((e) => e.startsAt >= edge - 28 * DAY && e.startsAt < edge);
    this.without = (this.people as Person[]).filter((p) => p.role === "student" && p.active && !list.some((x) => x.studentId === p.id) && patternsOf(p.id, recent, edge).length).map((p) => p.id);
    this.fresh = list.filter((p) => ["draft", "stale"].includes(planState(p)) && p.items.length && !stop(p) && !p.items.some(itemGap));
    this.okay = list.filter((p) => p.status === "confirmed" && !stop(p));
    this.setData({ plans: list.map((p) => ({ id: p.id, name: this.name(p.studentId), n: p.items.length, status: `${planLabel(p)}${p.cut ? `，少 ${p.cut} 节` : ""}`, tone: LOOK[planState(p)][0], icon: LOOK[planState(p)][1], bad: p.status !== "published" && stop(p) })), stuck: list.filter((p) => p.status === "confirmed" && stop(p)).map((p) => this.name(p.studentId).split(" ")[0]).join("、"), rest: this.without.length, ready: this.okay.length, sendN: this.fresh.length });
  },
  sendAll() {
    const fine = this.fresh as PlanRow[], names = fine.map((p) => this.name(p.studentId).split(" ")[0]), month = this.monthAt(this.data.month), left = (this.planRows as PlanRow[]).filter((p) => ["draft", "stale"].includes(planState(p))).length - fine.length;
    wx.showModal({ title: `发给 ${fine.length} 位家长？`, content: `${names.slice(0, 12).join("、")}${names.length > 12 ? `等 ${names.length} 位` : ""}${left ? `。另外 ${left} 份撞课或没填完，这次不发` : ""}`, confirmText: "发送", success: async (m: any) => { if (!m.confirm) return;
      this.setData({ busy: true });
      try {
        const r = await call<{ sent: { id: string; rev: number }[]; left: number }>("POST", "/plans/send-all", { month, list: fine.map((p) => ({ id: p.id, rev: p.rev })) });
        this.say(`已发给 ${r.sent.length} 位家长${r.left ? `，${r.left} 位没发成，请单独看` : ""}`, !r.sent.length, r.sent.length ? "收回" : undefined, () => void this.run(async () => { const b = await call<{ back: number; left: number }>("POST", "/plans/recall-all", { month, list: r.sent }); return `收回了 ${b.back} 份${b.left ? `，${b.left} 位家长已经回复了` : ""}`; }));
      } catch (e: any) { this.say(e.message, true); }
      this.setData({ busy: false }); await this.load();
    } });
  },
  /** 放假：先看清会拿掉几位学生的几节，再一起拿掉 */
  restOn() { tap(); const [a, b] = monthRange(this.monthAt(this.data.month)); this.setData({ rest0: { a: dateKey(a), b: dateKey(a), min: dateKey(a), max: dateKey(b - DAY) } }); this.drawRest(); void months<Entry>(a, b, false).then(() => this.data.rest0 && this.drawRest(), () => undefined); },
  restOff() { this.setData({ rest0: null }); },
  restAt(e: any) { const r = { ...this.data.rest0, [e.currentTarget.dataset.k]: e.detail.value }; if (r.b < r.a) r.b = r.a; this.setData({ rest0: r }); this.drawRest(); },
  drawRest() {
    const r = this.data.rest0, from = parseDate(r.a), to = parseDate(r.b) + DAY, hit = (this.planRows as PlanRow[]).filter((p) => p.status !== "published").map((p) => ({ p, n: p.items.filter((i) => i.startsAt >= from && i.startsAt < to).length })).filter((x) => x.n);
    this.hit = { from, to, list: hit.map(({ p }) => ({ id: p.id, rev: p.rev })) };
    this.setData({ "rest0.n": hit.reduce((n, x) => n + x.n, 0), "rest0.who": hit.length, "rest0.live": held<Entry>().filter((e) => e.startsAt >= Math.max(from, now()) && e.startsAt < to && familyOf(e.kind) === "lesson" && !isCancelled(e)).length, "rest0.at": dayLabel(from), "rest0.bt": dayLabel(to - DAY) });
  },
  async rest() {
    const { from, to, list } = this.hit, month = this.monthAt(this.data.month); this.setData({ busy: true });
    try {
      const r = await call<{ plans: { items: unknown[] }[]; left: number }>("POST", "/plans/holiday", { month, from, to, list }); this.setData({ rest0: null });
      this.say(`${r.plans.length ? `拿掉了 ${r.plans.reduce((n, p) => n + p.items.length, 0)} 节，${r.plans.length} 位学生` : "记下了，之后起草会避开"}${r.left ? `，${r.left} 份刚被改过，没动` : ""}`, r.left > 0, "撤回", () => void this.run(async () => { const b = await call<{ plans: unknown[] }>("POST", "/plans/holiday", { month, from, to, list: r.plans, clear: true }); return b.plans.length ? `放回了 ${b.plans.length} 份` : "已撤回"; }));
    } catch (e: any) { this.say(e.message, true); }
    this.setData({ busy: false }); await this.load();
  },
  plan(e: any) { app().hand = { plan: (this.planRows as PlanRow[]).find((p) => p.id === e.currentTarget.dataset.id), others: this.planRows }; wx.navigateTo({ url: "/pages/plan/index" }); },
  async run(fn: () => Promise<string>) { this.setData({ busy: true }); try { this.say(await fn()); } catch (e: any) { this.say(e.message, true); } this.setData({ busy: false }); await this.load(); },
  draftAll() { void this.run(async () => { const r = await call<{ made: number; skipped: string[]; settled: string[] }>("POST", "/plans/draft", { month: this.monthAt(this.data.month), students: this.without }), rest = skippedText(r, Number(this.monthAt(this.data.month).slice(5))); return r.made ? [`起草了 ${r.made} 份`, rest].filter(Boolean).join("，") : `没有要起草的：${rest}`; }); },
  publishAll() {
    const okay = this.okay as PlanRow[], names = okay.map((p) => this.name(p.studentId).split(" ")[0]);
    wx.showModal({ title: `发布 ${okay.length} 份，共 ${okay.reduce((n, p) => n + p.items.length, 0)} 节课？`, content: `${names.slice(0, 12).join("、")}${names.length > 12 ? `等 ${names.length} 位` : ""}`, confirmText: "发布", success: async (m: any) => { if (!m.confirm) return;
      const ok: { plan: string; ids: string[] }[] = [], left: string[] = [];
      this.setData({ busy: true });
      for (const p of okay) try { ok.push({ plan: p.id, ids: (await call<{ logs: string[] }>("POST", "/plans/publish", { id: p.id, rev: p.rev, requestId: `pub-${p.id}-${p.rev}` })).logs }); } catch { left.push(this.name(p.studentId)); }
      this.setData({ busy: false });
      if (!ok.length) this.say(`${left.length} 份都没发布，课表没动`, true, "再试一次", () => this.publishAll());
      else this.say(left.length ? `${ok.length} 份进了课表，${left.join("、")}没发布成，请单独看` : `${ok.length} 份进了课表`, left.length > 0, "撤回", () => void this.run(async () => { for (const x of ok.reverse()) await call("POST", "/undo", x); return "已撤回，草稿还在"; }));
      await this.load();
    } });
  },

  // ---------- AI ----------
  /** 打开 AI 时把要处理的事摆出来，算一次，不轮询 */
  async look() { await call<{ ideas: Idea[] }>("GET", "/ai/ideas").then((r) => { this.ideas = r.ideas; this.setData({ ideas: r.ideas.map((x) => ({ key: x.key, text: x.text })) }); }, () => this.setData({ ideas: [] })); },
  async idea(e: any) {
    const x = (this.ideas as Idea[]).find((i) => i.key === e.currentTarget.dataset.k)!; tap();
    if (x.to === "requests") { this.setData({ tab: "todo" }); this.title(); await this.load(); return; }
    if (x.to) { await this.goPlan(x.to.month, x.to.student); return; }
    this.setData({ idea: x.key, said: x.text, talk: [], aiErr: "", after: "" }); this.answer(x.proposal!, false);
  },
  home() { this.setData({ idea: "", said: "", talk: [], ans: null, aiErr: "", after: "" }); void this.look(); },
  answer(p: Proposal, applied: boolean) {
    this.proposal = p; const name = (id: string) => this.name(id);
    const groups = p.groups.map((g, i) => ({ i, title: g.title, pick: g.options.length && !g.hold ? 0 : -1, done: applied, options: g.options.map((o, k) => ({ k, title: o.title, detail: o.detail, warn: o.warnings[0] ? `${conflictText(o.warnings[0], name)}${o.warnings.length > 1 ? `，还有 ${o.warnings.length - 1} 处` : ""}` : "" })) }));
    const rows = p.who ? p.who.list.map((x) => ({ a: x.id, b: x.note || x.subjects.slice(0, 3).join("、"), t: x.id, from: p.who!.from, to: p.who!.to })) : p.free ? p.free.days.map((d) => ({ a: `${dayLabel(d.day)} ${WEEKDAYS[weekday(d.day)]}`, b: d.spans.length ? d.spans.map(([x, y]) => span(x, y)).join("，") : "排满了" })) : [];
    this.setData({ ans: { heard: this.data.idea ? "" : p.heard, ask: p.ask, choices: p.choices ?? [], next: p.next ?? "", inPlan: p.inPlan ? Number(p.inPlan.month.slice(5)) : 0, draft: !!p.draft, into: p.plan ? Number(p.plan.month.slice(5)) : 0, groups, rows, left: applied ? 0 : groups.filter((g) => g.pick >= 0).length } }); this.ahead();
  },
  typing(e: any) { this.setData({ text: e.detail.value }); },
  keyboard(e: any) { this.setData({ kb: e.detail.height }); },
  async ask(e: any) {
    let text = String(e.currentTarget.dataset.t || e.detail?.value || this.data.text).trim();
    if (!text || this.data.thinking) return;
    const old = this.data.ans, before = this.data.idea ? [] : [...this.data.talk.map((x: any) => x.said), this.data.said].filter(Boolean).slice(-4), choices = (this.proposal as Proposal | undefined)?.choices;
    if (choices && /^(是|对|嗯|好|没错)[的啊呀]?[。！]?$/.test(text)) text = choices[0].say;
    // 「就这样排吧」：方案留着，按钮要自己点
    if (old?.left && /^(?:就这样|可以|行|好|好的|确认|没问题|就这么)(?:排|改|办|定)?(?:吧|了|啊)?[。！]?$/.test(text)) { this.setData({ text: "" }); this.say("看好了就点方案下面的按钮", true); return; }
    if (this.data.said && !this.data.idea) this.setData({ talk: [...this.data.talk, { said: this.data.said, got: old ? (old.groups.some((g: any) => g.done) ? "已改好" : String(old.heard || old.ask || "").split("\n")[0]) : "" }] });
    this.setData({ said: text, text: "", thinking: true, aiErr: "", ans: null, aiEnd: "", idea: "", after: "" });
    this.setData({ aiEnd: "now" });
    try {
      const r = await call<{ proposal: Proposal; applied: boolean; logs?: string[]; closed?: string[] }>("POST", "/ai", { text, before, done: !!old?.groups.some((g: any) => g.done) });
      this.answer(r.proposal, r.applied);
      if (r.applied) this.done("已直接改好", r.logs ?? [], { requests: r.closed ?? [] });
    } catch (err: any) { this.setData({ aiErr: err.message, text }); }
    this.setData({ thinking: false });
  },
  choose(e: any) { tap(); const { g, k } = e.currentTarget.dataset; this.setData({ [`ans.groups[${g}].pick`]: k }); this.setData({ "ans.left": this.data.ans.groups.filter((x: any) => !x.done && x.pick >= 0).length }); this.ahead(); },
  /** 说的课还在草稿里：直接打开那位学生的草稿 */
  async toDraft() { const { month, student } = this.proposal.inPlan; await this.goPlan(month, student); },
  async goPlan(month: string, student?: string) { this.setData({ tab: "plans", plans: null, month: Math.max(0, [0, 1, 2, 3, 4, 5].findIndex((i) => this.monthAt(i) === month)) }); this.title(); await this.load(); const plan = student && (this.planRows as PlanRow[]).find((p) => p.studentId === student); if (plan) { app().hand = { plan, others: this.planRows }; wx.navigateTo({ url: "/pages/plan/index" }); } },
  /** 选中的方案里有几节会进以后月份的草稿 */
  ahead() { const p = this.proposal as Proposal, g = this.data.ans.groups; this.setData({ "ans.ahead": p.plan ? 0 : splitAhead(g.flatMap((x: any) => (x.pick >= 0 ? p.groups[x.i].options[x.pick].changes : [])), now()).later }); },
  async doit() {
    const picks = this.data.ans.groups.filter((g: any) => !g.done && g.pick >= 0), p = this.proposal as Proposal, added: { id: string; rev: number }[] = [];
    const takeOut = async () => { for (const x of added) await call("POST", "/plans/unadd", { id: x.id, rev: x.rev }); };
    this.setData({ busy: true });
    try {
      const changes = picks.flatMap((g: any) => p.groups[g.i].options[g.pick].changes);
      // 以后月份的课先进草稿，家长确认了才进课表；写课表没成功就把草稿也退掉，不留一半
      const { soon, months: ahead, later } = p.plan ? { soon: [], months: [{ month: p.plan.month, items: changes.flatMap((c: Change) => (c.op === "create" ? itemsOf(c.entry) : [])) }], later: changes.length } : splitAhead(changes, now());
      for (const x of ahead) added.push(...(await call<{ plans: typeof added }>("POST", "/plans/add", x)).plans);
      if (!soon.length) {
        tap("medium"); this.setData({ "ans.left": 0, busy: false, month: Math.max(1, [0, 1, 2, 3, 4, 5].findIndex((i) => this.monthAt(i) === ahead[0].month)), tab: "plans", plans: null });
        this.title(); this.say(`${later} 节放进了${ahead.length > 1 ? "" : ` ${Number(ahead[0].month.slice(5))} 月`}草稿`, false, "撤回", () => void this.run(async () => { await takeOut(); return "已从草稿里拿掉"; })); await this.load(); return;
      }
      const r = await call<{ logs: string[]; closed?: string[] }>("POST", "/changes", { changes: soon, via: "ai", requestId: requestId(), allowWarn: true });
      tap("medium"); this.setData({ "ans.left": 0, "ans.groups": this.data.ans.groups.map((g: any) => (g.pick >= 0 ? { ...g, done: true } : g)) });
      if (this.data.idea && !this.data.ans.groups.some((g: any) => !g.done && g.options.length)) this.setData({ after: this.data.ideas[this.data.ideas.findIndex((x: any) => x.key === this.data.idea) + 1] ?? "" });
      this.done(later ? `${soon.length} 节进了课表，${later} 节放进草稿` : `已改 ${changes.length} 个日程${r.closed?.length ? "，对应的申请也办结了" : ""}`, r.logs, { requests: r.closed ?? [] }, takeOut); void this.load();
    } catch (e: any) { this.say(e.message, true); await takeOut().catch(() => undefined); }
    this.setData({ busy: false });
  },
  async draftAi() { await this.run(async () => { const r = await call<{ made: number }>("POST", "/plans/draft", this.proposal.draft); return r.made ? `起草了 ${r.made} 份` : "没有可以起草的，可能都有草稿了"; }); this.setData({ tab: "plans", plans: null, month: Math.max(0, [0, 1, 2, 3, 4, 5].findIndex((i) => this.monthAt(i) === this.proposal.draft.month)) }); this.title(); void this.load(); },
  onShareAppMessage() { return { title: "菁仕课表", path: "/pages/index/index" }; },
});
