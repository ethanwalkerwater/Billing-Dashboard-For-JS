import { groupPlan } from "../../../src/domain/agenda";
import { changedFrom, checkPlan, inTable, spreadPlan, stillAsked } from "../../../src/domain/plan";
import type { Conflict } from "../../../src/domain/conflict";
import { conflictText } from "../../../src/domain/staff";
import { DAY, WEEKDAYS, at, clock, dateKey, dayLabel, dayStart, monthKey, monthRange, weekday } from "../../../src/domain/time";
import { PLACES, planLabel, planState, teachersOf } from "../../../src/domain/types";
import type { Entry, Person, Plan, PlanItem } from "../../../src/domain/types";
import { app, bar, call, held, months, people, tap } from "../../lib";

/** 一位学生下个月的草稿：按固定安排分组看，点哪天改哪天 */
Page({
  data: { bar: { safe: 0 }, still: "", name: "", status: "", tone: "", phase: 1, message: "", note: "", groups: [], why: "", stop: false, dirty: false, busy: false, cur: null, range: [], canSend: false, canPublish: false, canDrop: false, canRecall: false, told: "", published: false, sure: false, again: false, places: PLACES },
  async onLoad() {
    const h = app().hand;
    app().hand = null;
    if (!h?.plan) { wx.reLaunch({ url: "/pages/index/index" }); return; }
    this.others = h.others;
    const [from, to] = monthRange(h.plan.month);
    this.setData({ bar: bar(), still: app().motion ? "" : "still", phase: app().me.phase, range: [dateKey(from), dateKey(to - DAY)] });
    this.people = await people();
    this.use(h.plan);
    try { await months<Entry>(from, to, false); this.draw(); } catch (e: any) { this.say(e.message, true); }
  },
  use(p: Plan) { this.plan = p; this.items = p.items; this.setData({ name: this.nameOf(p.studentId), status: planLabel(p), again: p.status === "changes" || planState(p) === "stale", tone: p.status === "changes" || planState(p) === "stale" ? "warn" : ["confirmed", "published"].includes(p.status) ? "blue" : "", message: p.message, note: p.status === "changes" ? "" : p.note, published: p.status === "published", canSend: ["draft", "changes"].includes(p.status), canPublish: p.status !== "draft" && p.status !== "published", sure: p.status === "confirmed", canDrop: ["draft", "sent"].includes(p.status), canRecall: p.status === "sent" && !!p.before, told: p.status === "sent" && p.before ? [p.before.message, ...p.before.items.filter((x) => x.reply && !x.reply.ok).map((x) => `${dayLabel(x.startsAt)}：${x.reply!.note || "想换时间"}`)].filter(Boolean).join("；") : "" }); this.draw(); },
  nameOf(id: string) { return (this.people as Person[]).find((p) => p.id === id)?.name ?? id; },
  say(text: string, bad = false, run?: () => void) { this.selectComponent("#snack").show({ text, bad, ...(run ? { action: "撤回", run } : {}) }); },
  draw() {
    const items = this.items as PlanItem[], saved = this.plan.items as PlanItem[], locked = this.plan.status === "published", name = (id: string) => this.nameOf(id);
    const hits: Map<string, Conflict[]> = locked ? new Map() : checkPlan({ ...this.plan, items }, held<Entry>(), this.others);
    const stops = [...hits.values()].flat().filter((c) => c.level === "stop");
    this.hits = hits;
    const set = inTable(this.plan, held<Entry>().filter((e) => monthKey(e.startsAt) === this.plan.month));
    this.setData({
      already: set.length ? `另有 ${set.length} 节已在课表里` : "", alreadyOn: groupPlan(set.map((e) => ({ ...e, teachers: teachersOf(e) }))).map((g) => `${g.when} ${g.title}`),
      groups: groupPlan(items).map((g) => ({ key: g.key, when: g.when, sub: [g.title, g.teachers.join("、"), g.place].filter(Boolean).join("，"), items: g.items.map((x) => { const stop = (hits.get(x.id) ?? []).some((c) => c.level === "stop"), fixed = changedFrom(x as PlanItem, saved), no = !fixed && x.reply && !x.reply.ok; return { id: x.id, t: dayLabel(x.startsAt), stop, fixed, cls: stop ? "clash" : fixed ? "fixed" : no ? "no" : locked ? "solid" : "" }; }), notes: stillAsked(g.items as PlanItem[], saved).map((x) => `${dayLabel(x.startsAt)}：${x.reply!.note || "想换时间"}`) })),
      stop: stops.length > 0, why: stops[0] ? `${conflictText(stops[0], name)}，改好才能${["confirmed", "sent"].includes(this.plan.status) ? "发布" : "发给家长"}` : "", dirty: JSON.stringify(items) !== JSON.stringify(this.plan.items),
    });
    if (this.data.cur) this.show(this.data.cur.id);
  },
  show(id: string) { const x = (this.items as PlanItem[]).find((i) => i.id === id); this.setData({ cur: x ? { id, more: spreadPlan(this.items, this.plan.items, x).length, title: x.title, teachers: x.teachers.map((t) => this.nameOf(t)).join("、") || "可以不填", place: x.place, placeAt: Math.max(0, (PLACES as readonly string[]).indexOf(x.place)), note: x.reply && !x.reply.ok ? x.reply.note : "", day: dateKey(x.startsAt), dayText: `${dayLabel(x.startsAt)} ${WEEKDAYS[weekday(x.startsAt)]}`, a: clock(x.startsAt), b: clock(x.endsAt), bad: (this.hits.get(id) ?? []).slice(0, 2).map((c: Conflict) => conflictText(c, (y: string) => this.nameOf(y))) } : null }); },
  edit(e: any) { if (this.plan.status === "published") return; tap(); this.show(e.currentTarget.dataset.id); },
  shut() { this.setData({ cur: null }); },
  move(p: (x: PlanItem) => Partial<PlanItem>) { const id = this.data.cur.id; this.items = (this.items as PlanItem[]).map((x) => (x.id === id ? { ...x, ...p(x) } : x)).sort((a, b) => a.startsAt - b.startsAt); this.draw(); },
  date(e: any) { this.move((x: PlanItem) => { const s = at(e.detail.value, clock(x.startsAt)); return { startsAt: s, endsAt: s + x.endsAt - x.startsAt }; }); },
  time(e: any) { const k = e.currentTarget.dataset.k; this.move((x: PlanItem) => { const t = at(dateKey(x.startsAt), e.detail.value); return k === "a" ? { startsAt: t, endsAt: t + x.endsAt - x.startsAt } : t > x.startsAt ? { endsAt: t } : {}; }); },
  teacher() { const x = (this.items as PlanItem[]).find((i) => i.id === this.data.cur.id)!; app().hand = { mode: "many", role: "teacher", value: x.teachers, back: (v: string[]) => { if (v.length) this.move(() => ({ teachers: v })); } }; wx.navigateTo({ url: "/pages/pick/index" }); },
  place(e: any) { this.move(() => ({ place: PLACES[e.detail.value] })); },
  /** 照着这一条安排再加一节：本月同一个星期几里第一个还没排的，都排了就放最后一节的第二天 */
  more(e: any) {
    const g = groupPlan(this.items as PlanItem[]).find((x) => x.key === e.currentTarget.dataset.key)!, base = (this.items as PlanItem[]).find((x) => x.id === g.items[g.items.length - 1].id)!;
    const [from, to] = monthRange(this.plan.month), days = Array.from({ length: Math.round((to - from) / DAY) }, (_, i) => from + i * DAY), used = new Set(g.items.map((x) => dayStart(x.startsAt)));
    const day = days.find((d) => weekday(d) === weekday(base.startsAt) && !used.has(d)) ?? Math.min(dayStart(base.startsAt) + DAY, to - DAY), id = `n${Date.now().toString(36)}`, s = day + base.startsAt - dayStart(base.startsAt);
    tap(); this.items = [...(this.items as PlanItem[]), { ...base, id, startsAt: s, endsAt: s + base.endsAt - base.startsAt, reply: null, entryId: null }].sort((a, b) => a.startsAt - b.startsAt);
    this.draw(); this.show(id);
  },
  /** 同一条安排后面几周照着改 */
  spread() { const x = (this.items as PlanItem[]).find((i) => i.id === this.data.cur.id)!, next = new Map(spreadPlan(this.items, this.plan.items, x).map((i) => [i.id, i])), old = new Map((this.items as PlanItem[]).map((i) => [i.id, i])); tap("medium"); this.items = (this.items as PlanItem[]).map((i) => next.get(i.id) ?? i).sort((a, b) => a.startsAt - b.startsAt); this.setData({ cur: null }); this.draw(); this.say(`后面 ${next.size} 周也改好了`, false, () => { this.items = (this.items as PlanItem[]).map((i) => (next.has(i.id) ? old.get(i.id)! : i)).sort((a, b) => a.startsAt - b.startsAt); this.draw(); }); },
  cut() { const id = this.data.cur.id; this.items = (this.items as PlanItem[]).filter((x) => x.id !== id); this.setData({ cur: null }); this.draw(); },
  note(e: any) { this.setData({ note: e.detail.value }); },
  async act(fn: () => Promise<{ plan?: Plan }>, text: string, away = false) {
    this.setData({ busy: true });
    try { const r = await fn(); tap("medium"); if (away) { app().hand = { done: text, logs: [] }; wx.navigateBack(); } else { this.use(r.plan!); this.say(text); } } catch (e: any) { this.say(e.message, true); }
    this.setData({ busy: false });
  },
  id() { return { id: this.plan.id, rev: this.plan.rev }; },
  save() { void this.act(() => call("PUT", "/plans", { ...this.id(), items: this.items, note: this.data.note }), "已保存"); },
  /** 家长要改的还没动就发，先问一句 */
  trySend() {
    const left = this.plan.status === "changes" ? stillAsked(this.items as PlanItem[], this.plan.items as PlanItem[]).map((x) => dayLabel(x.startsAt)) : [];
    if (left.length) wx.showModal({ title: "家长要改的还没改", content: `${left.join("、")}还是原来的时间，仍然发吗？`, confirmText: "仍然发", cancelText: "接着改", success: (r: any) => { if (r.confirm) this.send(); } }); else this.send();
  },
  recall() { void this.act(() => call("POST", "/plans/recall", this.id()), "已收回，家长看不到这一版了"); },
  /** 改过就先存再发，一步做完，不留「改了没发」 */
  send() { void this.act(async () => { const note = this.data.note; if (this.data.dirty) this.use((await call<{ plan: Plan }>("PUT", "/plans", { ...this.id(), items: this.items, note })).plan); return call("POST", "/plans/send", { ...this.id(), note }); }, `已发给${this.data.name}的家长`, true); },
  publish() { this.ask(this.plan.status === "confirmed" ? "发布到课表？" : "家长还没同意，仍然发布？", `${this.items.length} 节课会写进正式课表`, false); },
  /** 有要留意的（换校区赶、学生标了空出）先说清楚，再问一次 */
  ask(title: string, content: string, allowWarn: boolean) {
    wx.showModal({ title, content, confirmText: "发布", success: (r: any) => { if (r.confirm) void this.go(allowWarn); } });
  },
  async go(allowWarn: boolean) {
    this.setData({ busy: true });
    try { const { logs } = await call<{ logs: string[] }>("POST", "/plans/publish", { ...this.id(), requestId: `pub-${this.plan.id}-${this.plan.rev}`, allowWarn }); tap("medium"); app().hand = { done: `${this.items.length} 节课进了课表`, logs, undo: { plan: this.plan.id } }; wx.navigateBack(); }
    catch (e: any) { if (e.confirm) this.ask("有要留意的，仍然发布？", (e.conflicts as Conflict[]).slice(0, 3).map((c) => conflictText(c, (y: string) => this.nameOf(y))).join("；"), true); else this.say(e.message, true); }
    this.setData({ busy: false });
  },
  drop() { wx.showModal({ title: "删除这份草稿？", content: this.plan.status === "sent" ? "家长已经看到了，删掉后他们那边会消失" : "删了找不回来", confirmText: "删除", confirmColor: "#c2410c", success: (r: any) => { if (r.confirm) void this.act(() => call("POST", "/plans/drop", this.id()), "草稿已删除", true); } }); },
  leave() { if (!this.data.dirty) { wx.navigateBack(); return; } wx.showModal({ title: "改动还没保存", confirmText: "不要了", cancelText: "接着改", success: (r: any) => { if (r.confirm) wx.navigateBack(); } }); },
});
