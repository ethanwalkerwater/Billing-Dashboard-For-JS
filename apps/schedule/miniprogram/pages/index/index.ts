import { app, bar, privacy, tap } from "../../lib";

Page({
  privacy,
  data: { state: "load", demo: __DEMO__, bar: {}, key: "", name: "", role: "family", busy: false, bad: "", still: "",
    roles: [{ id: "family", t: "学生 / 家长" }, { id: "teacher", t: "老师" }, { id: "staff", t: "教务" }] },
  onLoad() {
    this.setData({ bar: bar(), still: app().motion ? "" : "still" });
    if (__DEMO__) this.setData({ state: "bind" });
    else if (app().signedOut) this.setData({ state: "out" });
    else void this.start();
  },
  async start() {
    if (this.data.busy) return;
    this.setData({ busy: true, bad: "" });
    try {
      if (await app().enter()) this.go();
      else if (this.data.key) this.setData({ bad: "尚未关联，请等教务核对后再试" });
      else this.setData({ state: "bind" });
    } catch (e: any) { this.setData({ state: this.data.key ? "waiting" : "fail", bad: e.message }); }
    finally { this.setData({ busy: false }); }
  },
  go() { wx.reLaunch({ url: app().me.role === "staff" ? "/pages/staff/index" : "/pages/home/index" }); },
  async as(e: any) {
    const role = e.currentTarget.dataset.r;
    this.setData({ role, bad: "" });
    if (__DEMO__) {
      const a = app(); a.demoRole = role; a.cache = {}; a.people = undefined;
      await a.enter(); this.go();
    }
  },
  type(e: any) { this.setData({ name: e.detail.value }); },
  reset() { this.setData({ state: "bind", key: "", bad: "" }); },
  async apply() {
    const { role, name, busy } = this.data;
    if (busy || !name.trim()) return;
    this.setData({ busy: true, bad: "" });
    try {
      const a = app();
      const r = await a.call("POST", "/login/wx-apply", { wxCode: await a.code(), role, name: name.trim() });
      if (r.token) { a.keep(r); this.go(); return; }
      tap(); this.setData({ state: "waiting", key: r.key });
    } catch (e: any) { this.setData({ bad: e.message }); }
    finally { this.setData({ busy: false }); }
  },
});
