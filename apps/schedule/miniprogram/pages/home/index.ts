import { dayWord, feeHint, localTime, untilText } from "../../../src/domain/agenda";
import type { Lesson, PlanLesson } from "../../../src/domain/agenda";
import { DAY, MINUTE, WEEKDAYS, addMonths, clock, dayLabel, dayStart, monthKey, monthRange, calendarSpan as span, weekday } from "../../../src/domain/time";
import { KINDS, familyOf } from "../../../src/domain/types";
import type { ChangeRequest, Kind } from "../../../src/domain/types";
import { visibleDays, cardTime, snapshotFrom, THIS_MONTH, monthIndex, weekIndex, weekSpan, account, app, bar, call, monthAt, monthStrip, months, now, strip, tap, weekAt, zh } from "../../lib";

interface FamilyPlan { /** 确认后因放假少了几节 */ cut?: number; id: string; studentId: string; month: string; status: string; message: string; note: string; rev: number; items: PlanLesson[] }
const where = (l: Lesson) => (l.place === "网课" ? "线上" : l.place ? `${l.place}校区` : "待定");

Page({
  data: { gone: 0, view: "week", mi: THIS_MONTH, mdays: [], day: 0, head: "", now: true, bar: {}, weeks: [], index: 0, days: null, kids: [], kidIndex: 0, child: "", curKid: "", title: "", into: "", motion: true, still: "", listKey: "0", pulling: false, error: "", cur: null, kind: "", reason: "personal", note: "", fee: "", busy: false, plan: null, planMonth: 0, sel: 0, slots: [], want: 0 },
  lessons: [] as Lesson[], requests: [] as ChangeRequest[],

  onLoad() {
    const a = app();
    if (!a.me) { wx.reLaunch({ url: "/pages/index/index" }); return; }
    const kids = a.me.role === "family" ? a.me.people.map((p: any) => ({ id: p.id, name: zh(p.name) })) : [];
    this.setData({ view: wx.getStorageSync("schedule-view") === "month" ? "month" : "week", day: dayStart(now()), bar: bar(), kids, child: kids[0]?.id ?? "", curKid: kids[0]?.name ?? "", title: kids[0]?.name ?? zh(a.me.name), motion: a.motion, still: a.motion ? "" : "still", planMonth: Number(addMonths(monthKey(now()), 1).slice(5)), index: weekIndex(now()), weeks: strip(weekIndex(now()), now(), [], null) });
  },
  onShow() { if (app().me) { void this.load(); clearInterval(this.t); this.t = setInterval(() => this.draw(), MINUTE); } },
  onHide() { clearInterval(this.t); },
  onUnload() { clearInterval(this.t); },

  async load(related = true) {
    const { view, day, index } = this.data, [from, to] = view === "month" ? [day, day + DAY] : weekSpan(index, now());
    try {
      const [, requests, plans] = await Promise.all([
        months<Lesson>(snapshotFrom(from, now()), to, related), !related ? { requests: this.requests } : call<{ requests: ChangeRequest[] }>("GET", "/requests"),
        !related ? { plans: this.plans ?? [] } : app().me.role === "family" ? call<{ plans: FamilyPlan[] }>("GET", `/plans?month=${addMonths(monthKey(now()), 1)}`) : { plans: [] },
      ]);
      if (related) { this.requests = requests.requests; this.plans = plans.plans; }
      this.setData({ error: "" });
      this.draw();
    } catch (e: any) { this.setData({ error: e.message }); if (this.data.days) this.say(e.message, true); }
  },
  /** 手上有的先画出来，换周、换孩子不用等网络 */
  draw() {
    const { child, index, view, mi, day } = this.data, t = now(), whole = view === "month", month = monthAt(mi, t);
    const mine = this.lessons = Object.values(app().cache as Record<string, { entries: Lesson[] }>).flatMap((x) => x.entries).filter((l) => !child || l.child === child);
    const [start, end] = weekSpan(index, t), current = weekIndex(t);
    const cut = !whole && index === current && !this.past, from = whole ? day : cut ? dayStart(t) : start, to = whole ? day + DAY : end;
    const next = mine.filter((l) => !l.cancelled && l.endsAt > t).sort((a, b) => a.startsAt - b.startsAt)[0];
    const visible = [...new Set([monthKey(from), monthKey(to - 1)])];
    const ready = visible.every((m) => app().cache[m]);
    const missing = visible.filter((m) => app().cache[m] && !app().cache[m].syncedAt && app().me.phase < 4);
    // 还没确认的下月排课也摆出来，不说成「没有课」
    const plan = this.plans?.find((p: FamilyPlan) => p.studentId === child) ?? null, wait: PlanLesson[] = plan && ["sent", "confirmed", "changes"].includes(plan.status) && (whole ? plan.month === month : [monthKey(from), monthKey(to - 1)].includes(plan.month)) ? plan.items : [];
    const stateOf = (x: PlanLesson) => (plan?.status === "sent" ? "等你确认" : x.reply && !x.reply.ok ? "等教务改" : "已确认");
    const days = ready ? visibleDays<Lesson & { ask?: string }>([...mine, ...wait.map((x) => ({ ...x, kind: "one", cancelled: false, ask: stateOf(x) }))], from, to).map(({ day, list }) => ({
      day, isToday: day === dayStart(t), count: list.filter((x) => !x.cancelled && x.startsAt >= day).length,
      word: dayWord(day, t) || WEEKDAYS[weekday(day)], date: `${dayLabel(day)}${dayWord(day, t) ? ` ${WEEKDAYS[weekday(day)]}` : ""}`,
      list: list.map((l) => {
        if (l.ask) return { id: l.id, kind: "one", showGlyph: false, title: l.title, ...cardTime(l, day), who: l.teachers.join("、"), place: "", online: l.place === "网课", cls: "ask-card", tag: l.ask, tagCls: "ask", ask: true };
        const asked = this.asked(l), until = l === next ? untilText(l, t) : "";
        const tag = l.cancelled ? "已取消" : asked ? (asked.kind === "move" ? "在商量换时间" : "请假处理中") : until;
        const tagCls = l.cancelled ? "off" : asked ? "wait" : until ? "soon" : "";
        return { id: l.id, title: l.title, ...cardTime(l, day), kind: l.kind, showGlyph: l.kind !== "one", who: child ? l.teachers.join("、") || KINDS[l.kind as Kind].label : l.students?.length ? l.students.map((s) => zh(s.name)).join("、") : l.info, place: where(l), online: l.place === "网课", local: localTime(l),
          cls: `${l.cancelled ? "off" : ""} ${l.endsAt <= t ? "over" : ""} ${l === next ? "first" : ""}`, on: l === next && l.startsAt <= t ? Math.round(((t - l.startsAt) / (l.endsAt - l.startsAt)) * 100) : 0, tag, tagCls };
      }),
    })) : null;
    // 这天没课：直接说下一节是什么时候，不留半屏空白
    const after = whole && days && !days.length ? mine.filter((l) => !l.cancelled && l.startsAt >= Math.max(day, t)).sort((a, b) => a.startsAt - b.startsAt)[0] : undefined;
    const first = whole ? month : monthKey(start), unset = first > monthKey(t) && !wait.length && !mine.some((l) => !l.cancelled && monthKey(l.startsAt) === first);
    this.setData({ missing: missing.length ? missing.map(m => Number(m.slice(5)) + " 月").join("、") + "课表尚未同步" : "", days, ...(whole ? { mdays: monthStrip(mi, t, mine, day, wait) } : { weeks: strip(index, t, mine, this.data.sel || null, this.wait = wait) }), now: whole ? mi === THIS_MONTH && day === dayStart(t) : index === current, thisWeek: current, then: after ? { d: dayStart(after.startsAt), t: `下一节：${dayLabel(after.startsAt)} ${WEEKDAYS[weekday(after.startsAt)]} ${clock(after.startsAt)}` } : null, gone: cut ? mine.filter((l) => !l.cancelled && l.startsAt >= weekAt(index, t) && l.startsAt < dayStart(t)).length : 0, none: unset ? `${Number(first.slice(5))} 月还没排课` : whole ? `${dayLabel(day)}没有课` : index === current ? "这周剩下的几天没有课" : "这一周没有课",
      head: whole ? `${month.slice(0, 4) === monthKey(t).slice(0, 4) || Math.abs(mi - THIS_MONTH) < 2 ? "" : `${month.slice(0, 4)} 年 `}${Number(month.slice(5))} 月` : ((a, b) => `${a}–${a.split("月")[0] === b.split("月")[0] ? b.split("月")[1] : b}`)(dayLabel(start), dayLabel(end - DAY)), plan, listKey: `${whole ? day : index}${this.past ? "p" : ""}|${child}|${days ? 1 : 0}` });
  },
  asked(l: Lesson): ChangeRequest | undefined { return (this.requests as ChangeRequest[]).find((r) => r.entryId === l.id && r.status === "open" && (!l.child || r.personId === l.child)); },

  turn(e: any) { this.setData({ index: e.detail, sel: 0, into: "" }); this.draw(); void this.load(false); },
  nextWeek() { this.setData({ index: this.data.index + 1, into: "" }); this.draw(); void this.load(false); },
  today() { tap(); this.setData({ index: weekIndex(now()), mi: THIS_MONTH, day: dayStart(now()), sel: 0, into: "" }); this.draw(); void this.load(false); },
  /** 切换时停在原来看的那几天 */
  see(e: any) {
    const view = e.currentTarget.dataset.v, t = now(); if (view === this.data.view) return;
    tap(); wx.setStorageSync("schedule-view", view);
    if (view === "month") {
      const [a,b] = weekSpan(this.data.index, t), was = this.data.sel || this.data.day;
      const d = was >= a && was < b ? was : this.data.index === weekIndex(t) ? dayStart(t) : a;
      this.setData({ view, day: d, mi: monthIndex(d, t) });
    } else {
      if (this.data.day < dayStart(t)) this.past = true;
      this.setData({ view, into: "", sel: this.data.day, index: weekIndex(this.data.day, t) });
    }
    this.draw(); void this.load(false);
  },
  page(e: any) { const mi = e.detail, t = now(), m = monthAt(mi, t); this.setData({ mi, day: m === monthKey(t) ? dayStart(t) : monthRange(m)[0] }); this.draw(); void this.load(false); },
  date(e: any) { const d = e.detail, t = now(), i = monthIndex(d, t); if (i < 0) return; tap(); this.setData({ day: d, mi: i }); this.draw(); if (!app().cache[monthKey(d)] || !app().cache[monthKey(snapshotFrom(d, t))]) void this.load(false); },
  flip(e: any) { const n = Number(e.currentTarget.dataset.n), whole = this.data.view === "month", at = (whole ? this.data.mi : this.data.index) + n; if (at < 0 || at > (whole ? 6 : this.data.weeks.length - 1)) return; tap(); if (whole) this.page({ detail: at }); else this.turn({ detail: at }); },
  goNext() { this.date({ detail: this.data.then.d }); },
  more() { tap(); this.past = true; this.draw(); },
  jump(e: any) { tap(); if (this.data.index === weekIndex(now()) && e.detail < dayStart(now()) && !this.past) { this.past = true; this.draw(); } this.setData({ into: "", sel: e.detail, weeks: strip(this.data.index, now(), this.lessons, e.detail, this.wait) }); this.setData({ into: `d${e.detail}` }); },
  pickKid(e: any) {
    const kids = this.data.kids as { id: string; name: string }[];
    if (kids.length < 2) return;
    const kidIndex = Number(e.detail.value), k = kids[kidIndex];
    if (!k || k.id === this.data.child) return;
    tap(); this.lesson = null; this.past = false;
    this.setData({ kidIndex, child: k.id, curKid: k.name, into: "", sel: 0, cur: null, note: "", slots: [] }); this.draw();
  },
  async pull() { this.setData({ pulling: true }); await this.load(); this.setData({ pulling: false }); },
  say(text: string, bad = false) { this.selectComponent("#snack").show({ text, bad }); },

  open(e: any) {
    if (e.currentTarget.dataset.ask) { this.review(); return; }
    const l = (this.lessons as Lesson[]).find((x) => x.id === e.currentTarget.dataset.id);
    if (!l) return;
    const t = now(), last = (this.requests as ChangeRequest[]).find((r) => r.entryId === l.id && r.status !== "withdrawn" && (!l.child || r.personId === l.child)), open = last?.status === "open";
    this.lesson = l; this.request = last;
    this.setData({
      kind: "", reason: "personal", note: "", busy: false, slots: [], want: 0, fee: this.data.child ? feeHint(l, t, "personal") : "", noFee: !!this.data.child && /不收/.test(feeHint(l, t, "personal")),
      cur: { title: l.title, kind: l.kind, label: KINDS[l.kind as Kind].label, when: `${dayLabel(l.startsAt)} ${WEEKDAYS[weekday(l.startsAt)]} ${span(l.startsAt, l.endsAt)}`, local: localTime(l), teachers: l.teachers.join("、"), students: l.students?.map((s) => `${s.name}${s.cancelled ? "（取消）" : ""}`).join("、"), place: where(l), info: l.info,
        fixed: !!this.data.child && ["group", "evening"].includes(l.kind),
        meeting: familyOf(l.kind as Kind) === "meeting", future: !l.cancelled && l.startsAt > t, can: !l.cancelled && l.endsAt > t && !open && !["team", "duo"].includes(l.kind),
        canBack: open, asked: !last ? "" : open ? (last.kind === "move" ? "换时间的申请，教务正在看" : "请假申请，教务正在处理") : `${last.status === "done" ? "教务已处理" : last.kind === "move" ? "没能改" : "请假没同意"}${last.reply ? `：${last.reply}` : ""}` },
    });
  },
  shut() { this.setData({ cur: null, kind: "" }); },
  kind(e: any) { tap(); this.setData({ kind: e.currentTarget.dataset.k }); if (e.currentTarget.dataset.k === "move" && !this.data.slots.length) void this.find(); },
  /** 师生都空的几个时间，点几个都行，省得来回问 */
  async find() {
    const l = this.lesson as Lesson;
    try { const { slots } = await call<{ slots: number[] }>("GET", `/slots?entryId=${l.id}&month=${monthKey(l.startsAt)}`); if (this.lesson === l) this.setData({ slots: slots.map((s) => ({ s, t: `${WEEKDAYS[weekday(s)]} ${clock(s)}`, d: dayLabel(s), on: false })) }); } catch { /* 查不到就照旧自己写 */ }
  },
  want(e: any) { tap(); const slots = this.data.slots.map((x: any) => (x.s === e.currentTarget.dataset.s ? { ...x, on: !x.on } : x)); this.setData({ slots, want: slots.filter((x: any) => x.on).length }); },
  reason(e: any) { const reason = e.currentTarget.dataset.r; const fee = this.data.child ? feeHint(this.lesson, now(), reason) : ""; this.setData({ reason, fee, noFee: /不收/.test(fee) }); },
  note(e: any) { this.setData({ note: e.detail.value }); },
  async send() {
    const l = this.lesson as Lesson, { kind, reason, note } = this.data;
    this.setData({ busy: true });
    try { await call("POST", "/requests", { entryId: l.id, child: l.child, kind, reason, note, ...(kind === "move" ? { want: this.data.slots.filter((x: any) => x.on).map((x: any) => x.s) } : {}) }); tap("medium"); this.shut(); this.say("已告诉教务，处理好会显示在这里"); await this.load(); } catch (e: any) { this.say(e.message, true); }
    this.setData({ busy: false });
  },
  async withdraw() { try { await call("POST", "/requests/withdraw", { id: this.request.id }); this.shut(); this.say("已撤回"); } catch (e: any) { this.say(e.message, true); } await this.load(); },
  calendar() {
    const l = this.lesson as Lesson;
    if (!wx.addPhoneCalendar) return this.say("当前微信版本不支持添加日历", true);
    wx.addPhoneCalendar({
      title: l.title, startTime: l.startsAt / 1000, endTime: String(l.endsAt / 1000), location: where(l), alarm: true, alarmOffset: 3600,
      success: () => { this.shut(); this.say("已加到手机日历，提前一小时提醒"); },
      fail: (e: any) => { if (!/cancel/i.test(e.errMsg)) this.say("未添加到日历，可继续查看课表", true); },
    });
  },
  review() { app().hand = this.data.plan; wx.navigateTo({ url: `/pages/review/index?child=${encodeURIComponent(this.data.kids.find((k: any) => k.id === this.data.child)?.name ?? "")}` }); },
  out() { account(this); },
});
