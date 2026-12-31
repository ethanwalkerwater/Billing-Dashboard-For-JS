/**
 * schedule-api —— 菁仕课表唯一的后端。逻辑都在 src/server/api.ts，这里只接线。
 *
 * HTTP（app.jsjy.asia/schedule-api，带自签登录凭证）：教务、老师、家长网页和小程序的全部请求。
 * callFunction：
 *   { action: "login" }                     飞书登录后换登录凭证（教务沿用反馈工作台管理员，其他人在「老师信息」里且在职才能进）
 *   { action: "feishu-change", key, rids }  feedback-api 验过签名后转来的课表变更，只带 record_id，内容回读飞书
 *   { action: "feed", key, from, to }      还在读飞书的下游改从这里读，返回和飞书查询接口一样的行；单独一把只读的钥匙
 * 没有定时器。
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import cloudbase from "@cloudbase/node-sdk";
import { createApi } from "../../src/server/api";
import { fail, Fail } from "../../src/server/ports";
import type { Deps, Phase } from "../../src/server/ports";
import { syncPeople } from "../../src/server/write";
import { hash, sign, verify } from "../../src/server/token";
import { createFeishu } from "./feishu";
import { createRest, createSnap, createStore } from "./pg";

const env = (name: string): string => { const v = process.env[name]?.trim(); if (!v) throw new Error(`缺少服务端配置 ${name}`); return v; };
const app = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV });
const gateway = () => `https://${env("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1`;

let ready: { deps: Deps; api: ReturnType<typeof createApi>; rest: ReturnType<typeof createRest> } | undefined;
function wire() {
  if (ready) return ready;
  const secret = env("SCHEDULE_TOKEN_SECRET");
  if (secret.length < 32) throw new Error("SCHEDULE_TOKEN_SECRET 要 32 位以上");
  const rest = createRest(`${gateway()}/rdb/rest`, env("CLOUDBASE_API_KEY"));
  const table = (id: string, base = "FEISHU_SCHEDULE_APP_TOKEN") => ({ appToken: env(base), tableId: env(id) });
  const deps: Deps = {
    store: createStore(rest), snap: createSnap(`${gateway()}/storages`, env("CLOUDBASE_API_KEY"), "schedule"),
    feishu: createFeishu({ appId: env("FEISHU_APP_ID"), appSecret: env("FEISHU_APP_SECRET"), schedule: table("FEISHU_SCHEDULE_TABLE_ID"), teachers: table("TEACHER_TABLE_ID", "TEACHER_APP_TOKEN"), students: table("FEISHU_STUDENT_TABLE_ID") }),
    // 不填就是最保守的：只有教务能进，停在第 1 步、不写飞书
    staffOnly: process.env.SCHEDULE_OPEN !== "1", maxPhase: Math.min(4, Math.max(1, Math.trunc(Number(process.env.SCHEDULE_MAX_PHASE)) || 1)) as Phase,
    now: Date.now, newId: () => randomUUID(),
    token: { sign: (s) => sign(s, secret), verify: (t) => verify(t, secret, Date.now()), hash },
    ...(process.env.AI_API_KEY ? { llm: chat } : {}), ...(process.env.WX_APP_ID ? { wx: openidOf } : {}),
  };
  return (ready = { deps, rest, api: createApi(deps) });
}

/** 只在手动提问后解析脱敏需求或比较候选时段 */
async function chat(prompt: string, task?: "week"): Promise<string> {
  const model = process.env.AI_MODEL || "deepseek-flash";
  const deepseek = model.startsWith("deepseek-");
  const high = deepseek && task === "week";
  const r = await fetch(`${process.env.AI_BASE_URL || "https://api.deepseek.com"}/chat/completions`, {
    method: "POST", signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${env("AI_API_KEY")}`, "content-type": "application/json" },
    body: JSON.stringify({
      model, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }],
      ...(high
        ? { thinking: { type: "enabled" }, reasoning_effort: "high", max_tokens: 2048 }
        : { ...(deepseek ? { thinking: { type: "disabled" } } : {}), temperature: 0, max_tokens: 400 }),
    }),
  });
  if (!r.ok) fail(502, "AI 现在没有回应，请稍后再试或手动排");
  const [choice] = ((await r.json()) as { choices: { finish_reason?: string; message?: { content?: string } }[] }).choices;
  if (choice?.finish_reason && choice.finish_reason !== "stop") return "";
  return choice?.message?.content ?? "";
}
async function openidOf(code: string): Promise<string> {
  const q = new URLSearchParams({ appid: env("WX_APP_ID"), secret: env("WX_APP_SECRET"), js_code: code, grant_type: "authorization_code" });
  const r = (await (await fetch(`https://api.weixin.qq.com/sns/jscode2session?${q}`)).json()) as { openid?: string; errcode?: number };
  if (!r.openid) console.error("[schedule] 微信登录失败", r.errcode);
  return r.openid ?? fail(400, "微信登录没成功，请重新打开小程序");
}

async function login() {
  const user = app.auth().getUserInfo() as { uid?: string; isAnonymous?: boolean } | undefined;
  if (!user?.uid || user.isAnonymous) return { ok: false, error: "请用飞书登录" };
  const { rest, api, deps } = wire();
  const [who] = await rest<{ feishu_open_id: string | null; display_name: string | null; active: boolean; role: string }>(`feedback_admins?select=feishu_open_id,display_name,active,role&user_id=eq.${encodeURIComponent(user.uid)}`);
  if (!who?.feishu_open_id || !who.active) return { ok: false, error: "你的飞书账号还没有开通，请联系管理员" };
  const staff = who.role === "admin" || who.role === "super";
  if (staff && (user.uid.startsWith("pe_") || (await rest(`planner_eval_admins?select=user_id&feedback_access=eq.false&user_id=eq.${encodeURIComponent(user.uid)}`)).length)) return { ok: false, error: "请使用反馈工作台管理员账号" };
  let people = await deps.store.people();
  if (!people.length) { await syncPeople(deps); people = await deps.store.people(); }
  const teacher = people.find((p) => p.role === "teacher" && p.active && p.openId === who.feishu_open_id);
  if (!staff && !teacher) return { ok: false, error: "「老师信息」表里没有找到你，请联系教务添加" };
  const r = await api.feishuLogin(user.uid, who.display_name || teacher?.name || "未命名", staff ? "staff" : "teacher", staff ? [] : [teacher!.id]);
  return r.status === 200 ? { ok: true, ...(r.body as object) } : { ok: false, ...(r.body as object) };
}

interface HttpEvent { path?: string; httpMethod?: string; headers?: Record<string, string>; queryStringParameters?: Record<string, string>; body?: string; isBase64Encoded?: boolean }
interface CallEvent { action?: string; key?: string; rids?: unknown; from?: unknown; to?: unknown }
const same = (a: string, b: string) => { const x = Buffer.from(hash(a)), y = Buffer.from(hash(b)); return x.length === y.length && timingSafeEqual(x, y); };

export async function main(event: HttpEvent & CallEvent) {
  if (typeof event.httpMethod === "string") {
    const json = (statusCode: number, body: unknown) => ({ statusCode, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body: JSON.stringify(body), isBase64Encoded: false });
    try {
      const h = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body;
      let body: unknown = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { error: "请求格式不对" }); }
      const path = `/${(event.path ?? "").replace(/^\/?(schedule-api\/?)?/, "").replace(/\/$/, "")}`;
      const r = await wire().api.handle({ method: h["x-method"] === "PUT" ? "PUT" : event.httpMethod, path, query: event.queryStringParameters ?? {}, body, token: (h.authorization ?? "").replace(/^Bearer /i, "") });
      return json(r.status, r.body);
    } catch (e) { console.error("[schedule]", e); return json(500, { error: "服务暂时不可用，请稍后再试" }); }
  }
  try {
    if (event.action === "login") return await login();
    if (event.action === "feishu-change") {
      if (!event.key || !same(event.key, env("SCHEDULE_INTERNAL_KEY"))) return { ok: false, error: "FORBIDDEN" };
      const rids = (Array.isArray(event.rids) ? event.rids : []).filter((x): x is string => typeof x === "string" && /^rec\w+$/.test(x));
      return { ok: true, changed: await wire().api.onFeishuChange(rids) };
    }
    if (event.action === "feed") {
      if (!event.key || !same(event.key, env("SCHEDULE_FEED_KEY"))) return { ok: false, error: "FORBIDDEN" };
      return { ok: true, records: await wire().api.feed(Number(event.from), Number(event.to)) };
    }
    return { ok: false, error: "UNKNOWN_ACTION" };
  } catch (e) {
    if (e instanceof Fail) return { ok: false, error: e.message };
    console.error("[schedule]", e);
    return { ok: false, error: "服务暂时不可用，请稍后再试" };
  }
}
