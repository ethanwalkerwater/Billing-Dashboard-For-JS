import type { Answer } from "../src/web/client";

const KEY = "schedule-token";

/** 登录和请求放在 App 上：每个页面单独打包，只有它是同一份 */
App({
  me: null, at: 0, cache: {}, demoRole: "family",
  /** 编辑页、选人页之间传东西用 */
  hand: null,

  onLaunch() { this.motion = (wx.getStorageSync("schedule-motion") || "on") === "on"; },

  async raw(method: string, path: string, body?: unknown): Promise<Answer> {
    if (__DEMO__) {
      const demo = await (this.demo ??= import("../src/demo/seed").then(async (m) => { const d = m.buildDemo(); await d.ready; return d; }));
      await new Promise((r) => setTimeout(r, path === "/ai" ? 900 : 40));
      return demo.call(this.demoRole, method, path, body && JSON.parse(JSON.stringify(body)));
    }
    const token = wx.getStorageSync(KEY);
    return new Promise((ok, no) => wx.request({
      url: __API__ + path, method: method === "GET" ? "GET" : "POST", data: method === "GET" ? undefined : body ?? {}, timeout: 60000,
      header: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(method === "PUT" ? { "x-method": "PUT" } : {}) },
      success: (r: any) => ok({ status: r.statusCode, body: r.data }), fail: no,
    }));
  },
  async call(method: string, path: string, body?: unknown) {
    let r: Answer;
    try { r = await this.raw(method, path, body); } catch { throw Object.assign(new Error("网络断了，请检查后再试"), { status: 0 }); }
    if (r.status === 401 && this.me) { this.signOut(); }
    if (r.status >= 400) { const { error, ...extra } = (r.body ?? {}) as { error?: string }; throw Object.assign(new Error(error ?? "没有成功，请再试一次"), { status: r.status, ...extra }); }
    return r.body;
  },

  /** 进来先看上次的登录还能不能用，不能就用微信身份换一次；都不行才要邀请码 */
  async enter(): Promise<boolean> {
    if (__DEMO__) { await this.whoami(); return true; }
    if (wx.getStorageSync(KEY)) try { await this.whoami(); return true; } catch (e: any) { if (e.status !== 401) throw e; }
    try { this.keep(await this.call("POST", "/login/wx", { wxCode: await this.code() })); return true; } catch (e: any) { if (e.status === 404 || e.status === 400) return false; throw e; }
  },
  code: () => new Promise<string>((ok, no) => wx.login({ success: (r: any) => ok(r.code), fail: no })),
  async invite(code: string) { this.keep(await this.call("POST", "/login/invite", { code, wxCode: __DEMO__ ? undefined : await this.code() })); },
  keep(r: any) { wx.setStorageSync(KEY, r.token); this.me = r.me; this.at = Date.now(); },
  async whoami() { this.me = await this.call("GET", "/me"); this.at = Date.now(); },
  signOut() { wx.removeStorageSync(KEY); this.me = null; this.cache = {}; wx.reLaunch({ url: "/pages/index/index" }); },
  now(): number { return this.me.now + (Date.now() - this.at); },
});
