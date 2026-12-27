import { app, bar, tap } from "../../lib";

const cells = (code: string, on: boolean) => Array.from({ length: 8 }, (_, i) => ({ i, c: code[i] ?? "", on: on && i === Math.min(code.length, 7) }));
Page({
  data: { state: "load", demo: __DEMO__, bar: {}, code: "", cells: cells("", false), typing: false, busy: false, bad: "", still: "", roles: [{ id: "family", t: "我是家长" }, { id: "teacher", t: "我是老师" }, { id: "staff", t: "我是教务" }] },
  onLoad() { this.setData({ bar: bar(), still: app().motion ? "" : "still" }); void this.start(); },
  async start() {
    if (__DEMO__) { this.setData({ state: "bind" }); return; }
    this.setData({ state: "load", bad: "" });
    try { if (await app().enter()) this.go(); else this.setData({ state: "bind", typing: true, cells: cells("", true) }); } catch (e: any) { this.setData({ state: "fail", bad: e.message }); }
  },
  go() { wx.reLaunch({ url: app().me.role === "staff" ? "/pages/staff/index" : "/pages/home/index" }); },
  async as(e: any) { const a = app(); a.demoRole = e.currentTarget.dataset.r; a.cache = {}; a.people = undefined; await a.enter(); this.go(); },
  focus() { this.setData({ typing: true, cells: cells(this.data.code, true) }); },
  blur() { this.setData({ typing: false, cells: cells(this.data.code, false) }); },
  type(e: any) {
    const code = String(e.detail.value).toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8);
    this.setData({ code, bad: "", cells: cells(code, true) });
    if (code.length === 8) void this.enter();
    return code;
  },
  async enter() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try { await app().invite(this.data.code); tap(); this.go(); } catch (e: any) { tap("medium"); this.setData({ bad: e.message, busy: false }); }
  },
});
