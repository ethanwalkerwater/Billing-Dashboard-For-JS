import { byDay, dayWord, feeHint, localTime, untilText } from "../../../src/domain/agenda";
import type { Lesson, PlanLesson } from "../../../src/domain/agenda";
import { DAY, MINUTE, WEEKDAYS, addMonths, clock, dayLabel, dayStart, monthKey, span, weekday } from "../../../src/domain/time";
import { KINDS, familyOf } from "../../../src/domain/types";
import type { ChangeRequest, Kind } from "../../../src/domain/types";
import { THIS_WEEK, account, app, bar, call, months, now, strip, tap, weekAt, zh } from "../../lib";

interface FamilyPlan { id: string; studentId: string; month: string; status: string; message: string; note: string; rev: number; items: PlanLesson[] }
const where = (l: Lesson) => (l.place === "网课" ? "线上" : l.place ? `${l.place}校区` : "待定");

Page({
  data: { bar: {}, weeks: [], index: THIS_WEEK, days: null, kids: [], child: "", title: "", into: "", motion: true, still: "", listKey: "0", pulling: false, error: "", cur: null, kind: "", reason: "personal", note: "", fee: "", busy: false, plan: null, planMonth: 0, sel: 0 },
  lessons: [] as Lesson[], requests: [] as ChangeRequest[],

  onLoad() {
    const a = app();
    if (!a.me) { wx.reLaunch({ url: "/pages/index/index" }); return; }
    const kids = a.me.role === "family" ? a.me.people.map((p: any) => ({ id: p.id, name: zh(p.name) })) : [];
    this.setData({ bar: bar(), kids, child: kids[0]?.id ?? "", title: kids[0]?.name ?? zh(a.me.name), motion: a.motion, still: a.motion ? "" : "still", planMonth: Number(addMonths(monthKey(now()), 1).slice(5)), weeks: strip(now(), [], null) });
  },
  onShow() { if (app().me) { void this.load(); clearInterval(this.t); this.t = setInterval(() => this.draw(), MINUTE); } },
  onHide() { clearInterval(this.t); },
  onUnload() { clearInterval(this.t); },

  async load() {
    const from = weekAt(this.data.index, now());
    try {
      const [lessons, requests, plans] = await Promise.all([
        months<Lesson>(from, from + 14 * DAY), call<{ requests: ChangeRequest[] }>("GET", "/requests"),
        app().me.role === "family" ? call<{ plans: FamilyPlan[] }>("GET", `/plans?month=${addMonths(monthKey(now()), 1)}`) : { plans: [] },
      ]);
      void lessons;
      this.requests = requests.requests; this.plans = plans.plans;
      this.setData({ error: "" });
      this.draw();
    } catch (e: any) { this.setData({ error: e.message }); if (this.data.days) this.say(e.message, true); }
  },
  /** 手上有的先画出来，换周、换孩子不用等网络 */
  draw() {
    const { child, index } = this.data, t = now();
    const mine = this.lessons = Object.values(app().cache as Record<string, { entries: Lesson[] }>).flatMap((x) => x.entries).filter((l) => !child || l.child === child);
    const from = index === THIS_WEEK ? dayStart(t) : weekAt(index, t), to = weekAt(index, t) + 7 * DAY;
    const next = mine.filter((l) => !l.cancelled && l.endsAt > t).sort((a, b) => a.startsAt - b.startsAt)[0];
    const ready = [monthKey(from), monthKey(to - 1)].every((m) => app().cache[m]);
    const days = ready ? byDay(mine.filter((l) => l.startsAt >= from && l.startsAt < to)).map(({ day, list }) => ({
      day, word: dayWord(day, t) || WEEKDAYS[weekday(day)], date: `${dayLabel(day)}${dayWord(day, t) ? ` ${WEEKDAYS[weekday(day)]}` : ""}`,
      list: list.map((l) => {
        const asked = this.asked(l), until = l === next ? untilText(l, t) : "";
        return { id: l.id, title: l.title, a: clock(l.startsAt), b: clock(l.endsAt), who: child ? l.teachers.join("、") : l.students?.length ? l.students.map((s) => zh(s.name)).join("、") : l.info, place: where(l), online: l.place === "网课", local: localTime(l),
          cls: `${l.cancelled ? "off" : ""} ${l.endsAt <= t ? "over" : ""}`, soon: !l.cancelled && !asked && !!until, tag: l.cancelled ? "已取消" : asked ? (asked.kind === "move" ? "在商量换时间" : "请假处理中") : until };
      }),
    })) : null;
    this.setData({ days, weeks: strip(t, mine, this.data.sel || null), plan: this.plans?.find((p: FamilyPlan) => p.studentId === child) ?? null, listKey: `${index}|${child}|${days ? 1 : 0}` });
  },
  asked(l: Lesson): ChangeRequest | undefined { return (this.requests as ChangeRequest[]).find((r) => r.entryId === l.id && r.status === "open" && (!l.child || r.personId === l.child)); },

  turn(e: any) { this.setData({ index: e.detail, into: "" }); this.draw(); void this.load(); },
  nextWeek() { this.setData({ index: this.data.index + 1, into: "" }); this.draw(); void this.load(); },
  today() { this.setData({ index: THIS_WEEK, into: "" }); this.draw(); },
  jump(e: any) { tap(); this.setData({ into: "", sel: e.detail, weeks: strip(now(), this.lessons, e.detail) }); this.setData({ into: `d${e.detail}` }); },
  kid(e: any) { tap(); this.setData({ child: e.currentTarget.dataset.id, into: "" }); this.draw(); },
  async pull() { this.setData({ pulling: true }); await this.load(); this.setData({ pulling: false }); },
  say(text: string, bad = false) { this.selectComponent("#snack").show({ text, bad }); },

  open(e: any) {
    const l = (this.lessons as Lesson[]).find((x) => x.id === e.currentTarget.dataset.id);
    if (!l) return;
    const t = now(), last = (this.requests as ChangeRequest[]).find((r) => r.entryId === l.id && r.status !== "withdrawn" && (!l.child || r.personId === l.child)), open = last?.status === "open";
    this.lesson = l; this.request = last;
    this.setData({
      kind: "", reason: "personal", note: "", busy: false, fee: this.data.child ? feeHint(l, t, "personal") : "",
      cur: { title: l.title, kind: l.kind, label: KINDS[l.kind as Kind].label, when: `${dayLabel(l.startsAt)} ${WEEKDAYS[weekday(l.startsAt)]} ${span(l.startsAt, l.endsAt)}`, local: localTime(l), teachers: l.teachers.join("、"), students: l.students?.map((s) => `${s.name}${s.cancelled ? "（取消）" : ""}`).join("、"), place: where(l), info: l.info,
        meeting: familyOf(l.kind as Kind) === "meeting", future: !l.cancelled && l.startsAt > t, can: !l.cancelled && l.endsAt > t && !open && !["team", "duo"].includes(l.kind),
        canBack: open, asked: !last ? "" : open ? (last.kind === "move" ? "换时间的申请教务正在看" : "请假教务正在处理") : `${last.status === "done" ? "教务已处理" : last.kind === "move" ? "没能改" : "请假没同意"}${last.reply ? `：${last.reply}` : ""}` },
    });
  },
  shut() { this.setData({ cur: null, kind: "" }); },
  kind(e: any) { tap(); this.setData({ kind: e.currentTarget.dataset.k }); },
  reason(e: any) { const reason = e.currentTarget.dataset.r; this.setData({ reason, fee: this.data.child ? feeHint(this.lesson, now(), reason) : "" }); },
  note(e: any) { this.setData({ note: e.detail.value }); },
  async send() {
    const l = this.lesson as Lesson, { kind, reason, note } = this.data;
    this.setData({ busy: true });
    try { await call("POST", "/requests", { entryId: l.id, child: l.child, kind, reason, note }); tap("medium"); this.shut(); this.say("已告诉教务，处理好会显示在这里"); await this.load(); } catch (e: any) { this.say(e.message, true); }
    this.setData({ busy: false });
  },
  async withdraw() { try { await call("POST", "/requests/withdraw", { id: this.request.id }); this.shut(); this.say("已撤回"); } catch (e: any) { this.say(e.message, true); } await this.load(); },
  calendar() {
    const l = this.lesson as Lesson;
    wx.addPhoneCalendar({ title: l.title, startTime: l.startsAt / 1000, endTime: String(l.endsAt / 1000), location: where(l), alarm: true, alarmOffset: 3600, success: () => { this.shut(); this.say("已加到手机日历，提前一小时提醒"); }, fail: (e: any) => { if (!/cancel/.test(e.errMsg)) this.say("没加成，请在手机设置里允许微信使用日历", true); } });
  },
  review() { app().hand = this.data.plan; wx.navigateTo({ url: `/pages/review/index?child=${encodeURIComponent(this.data.kids.find((k: any) => k.id === this.data.child)?.name ?? "")}` }); },
  out() { account(this); },
});
