import { groupPlan } from "../../../src/domain/agenda";
import type { PlanGroup } from "../../../src/domain/agenda";
import { WEEKDAYS, clock, dayLabel, weekday } from "../../../src/domain/time";
import { app, bar, call, tap } from "../../lib";

Page({
  data: { bar: {}, still: "", steps: [], i: 0, g: null, asking: false, dir: "", out: "", count: 0, message: "", note: "", err: "", busy: false, changes: [], done: false, doneText: "", doneSub: "" },
  onLoad(q: any) {
    const plan = app().hand;
    if (!plan) { wx.reLaunch({ url: "/pages/index/index" }); return; }
    this.plan = plan; this.child = decodeURIComponent(q.child ?? "");
    this.groups = groupPlan(plan.items);
    this.key = `review-${plan.id}-${plan.rev}`;
    // 点到一半退出去接电话，回来接着点
    const saved = wx.getStorageSync(this.key) || null;
    this.no = saved?.no ?? Object.fromEntries(plan.items.filter((x: any) => x.reply && !x.reply.ok).map((x: any) => [x.id, x.reply.note]));
    this.setData({ bar: bar(), still: app().motion ? "" : "still", steps: [...this.groups, 0].map((_, k) => k), note: plan.note, message: saved?.message ?? plan.message });
    this.show(Math.min(saved?.i ?? 0, this.groups.length), "");
  },
  show(i: number, dir: string, asking?: boolean) {
    const g = this.groups[i] as PlanGroup | undefined;
    const picked = g?.items.filter((x) => x.id in this.no) ?? [];
    this.setData({
      i, dir, asking: asking ?? picked.length > 0, count: Object.keys(this.no).length,
      g: g ? { day: g.items.length > 1 ? g.when.split(" ")[0].replace("周", "每周") : dayLabel(g.items[0].startsAt), time: g.when.split(" ")[1], title: g.title, teachers: g.teachers.join("、"), place: g.place === "网课" ? "线上" : `${g.place}校区`, items: g.items.map((x) => ({ id: x.id, t: dayLabel(x.startsAt), no: x.id in this.no })), picked: picked.length, why: picked[0] ? this.no[picked[0].id] : "" } : null,
    });
    // 最后一页把要改的都列出来，点一条回去改
    if (!g) this.setData({ changes: (this.groups as PlanGroup[]).flatMap((x, at) => x.items.filter((y) => y.id in this.no).map((y) => ({ id: y.id, at, t: `${dayLabel(y.startsAt)} ${WEEKDAYS[weekday(y.startsAt)]} ${clock(y.startsAt)}`, sub: [y.title, this.no[y.id]].filter(Boolean).join("，") }))) });
    this.keep();
  },
  goto(e: any) { tap(); this.step(e.currentTarget.dataset.i, "prev"); },
  /** 旧的一题先退场，再换下一题 */
  step(i: number, dir: string) { if (this.data.out) return; if (this.data.still) { this.show(i, dir); return; } this.setData({ out: dir === "prev" ? "out-down" : "out-up" }); setTimeout(() => { this.setData({ out: "" }); this.show(i, dir); }, 130); },
  keep() { wx.setStorageSync(this.key, { i: this.data.i, no: this.no, message: this.data.message }); },
  back() { if (this.data.done || !this.data.i) { this.leave(); return; } this.step(this.data.i - 1, "prev"); },
  next() { tap(); this.step(this.data.i + 1, ""); },
  fine() { for (const x of this.groups[this.data.i].items) delete this.no[x.id]; this.next(); },
  some() { const g = this.groups[this.data.i]; if (g.items.length === 1) this.no[g.items[0].id] = ""; this.show(this.data.i, this.data.dir, true); },
  toggle(e: any) {
    if (!this.data.asking) return;
    tap();
    const id = e.currentTarget.dataset.id, why = this.data.g.why;
    if (id in this.no) delete this.no[id]; else this.no[id] = why;
    this.show(this.data.i, this.data.dir, true);
  },
  why(e: any) { for (const x of this.groups[this.data.i].items) if (x.id in this.no) this.no[x.id] = e.detail.value; this.setData({ "g.why": e.detail.value }); this.keep(); },
  message(e: any) { this.setData({ message: e.detail.value }); this.keep(); },
  async send() {
    this.setData({ busy: true, err: "" });
    try {
      await call("POST", "/plans/reply", { id: this.plan.id, rev: this.plan.rev, notes: this.no, message: this.data.message });
      wx.removeStorageSync(this.key); tap("medium");
      const n = Object.keys(this.no).length, m = Number(this.plan.month.slice(5)), asked = n > 0 || !!this.data.message.trim();
      this.setData({ done: true, doneText: asked ? "已经告诉教务" : `${m} 月的课确认好了`, doneSub: n ? `想改的 ${n} 节，教务调好后会再请你看` : asked ? "看过会回复你" : `${this.child}的课，教务放进课表后就能看到` });
    } catch (e: any) { this.setData({ err: e.message }); }
    this.setData({ busy: false });
  },
  leave() { wx.navigateBack({ fail: () => wx.reLaunch({ url: "/pages/index/index" }) }); },
});
