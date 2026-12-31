import type { Answer } from "../src/web/client";

const KEY = "schedule-token";

/** 登录和请求放在 App 上：每个页面单独打包，只有它是同一份 */
App({
  me: null, at: 0, cache: {}, demoRole: "family",
  /** 编辑页、选人页之间传东西用 */
  hand: null,

  onLaunch() {
    this.signedOut = !wx.getStorageSync(KEY);
    this.motion = (wx.getStorageSync("schedule-motion") || "on") === "on";
  },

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
    const session = this.cache;
    let r: Answer;
    try { r = await this.raw(method, path, body); } catch (e: any) {
      const message = e?.errMsg?.includes("url not in domain list") ? "微信尚未允许连接课表服务，请联系教务配置服务器域名" : "网络断了，请检查后再试";
      throw Object.assign(new Error(message), { status: 0 });
    }
    // 退出或切换身份后，丢弃上一个账号仍在途的响应。
    if (session !== this.cache) throw new Error("登录状态已变化");
    if ((r.status === 401 || r.status === 403) && this.me) { this.signOut(); }
    if (r.status >= 400) { const { error, ...extra } = (r.body ?? {}) as { error?: string }; throw Object.assign(new Error(error ?? "没有成功，请再试一次"), { status: r.status, ...extra }); }
    return r.body;
  },

  /** 进来先看上次的登录还能不能用，不能就用微信身份换一次；未关联的微信再申请 */
  async enter(): Promise<boolean> {
    if (__DEMO__) { await this.whoami(); return true; }
    if (wx.getStorageSync(KEY)) try { await this.whoami(); return true; } catch (e: any) { if (e.status !== 401) throw e; }
    try { this.keep(await this.call("POST", "/login/wx", { wxCode: await this.code() })); return true; } catch (e: any) { if (e.status === 404) return false; throw e; }
  },
  code: () => new Promise<string>((ok, no) => wx.login({ success: (r: any) => ok(r.code), fail: no })),
  keep(r: any) { this.signedOut = false; wx.setStorageSync(KEY, r.token); this.me = r.me; this.at = Date.now(); },
  async whoami() { this.me = await this.call("GET", "/me"); this.at = Date.now(); },
  signOut() { wx.removeStorageSync(KEY); this.signedOut = true; this.me = null; this.cache = {}; this.people = undefined; this.hand = null; wx.reLaunch({ url: "/pages/index/index" }); },
  now(): number { return this.me.now + (Date.now() - this.at); },
});
