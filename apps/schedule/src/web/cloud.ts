import cloudbase from "@cloudbase/js-sdk";
import type { Answer } from "./client";

const env = import.meta.env.VITE_CLOUDBASE_ENV_ID as string;
const LOGIN_URL = ((import.meta.env.VITE_FEISHU_LOGIN_URL as string) || "https://app.jsjy.asia/auth").replace(/\/$/, "");
const API = ((import.meta.env.VITE_SCHEDULE_API as string) || "https://app.jsjy.asia/schedule-api").replace(/\/$/, "");

/** 家长没有飞书，所以日常请求都走 HTTP 路由，带自签的登录凭证；飞书只在登录那一下用 */
export async function request(token: string, method: string, path: string, body?: unknown): Promise<Answer> {
  const r = await fetch(API + path, { method: method === "GET" ? "GET" : "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(method === "PUT" ? { "x-method": "PUT" } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  return { status: r.status, body: await r.json() };
}

export async function signIn() {
  location.assign(`${LOGIN_URL}/feishu/start?next=${encodeURIComponent(location.origin + location.pathname)}`);
}
/** 飞书授权回跳：ticket 登录 CloudBase、绑白名单，再换成课表自己的登录凭证 */
export async function finishSignIn(): Promise<string | null> {
  const q = new URLSearchParams(location.hash.slice(1));
  const ticket = q.get("feishu_ticket"), bindToken = q.get("feishu_bind");
  if (!ticket || !bindToken) return null;
  history.replaceState(null, "", location.pathname);
  const app = cloudbase.init({ env, region: import.meta.env.VITE_CLOUDBASE_REGION as string, timeout: 60_000 });
  const auth = app.auth;
  try {
    const r = (await auth.signInWithCustomTicket(() => Promise.resolve(ticket))) as { error?: { message?: string } | null };
    if (r?.error) throw new Error(r.error.message || "飞书登录失败，请重试");
    const call = async (name: string, data: object) => (await app.callFunction({ name, data })).result as { ok?: boolean; error?: string; token?: string };
    const bound = await call("feedback-api", { action: "bind-feishu", bindToken });
    if (!bound?.ok) throw new Error(bound?.error ?? "飞书登录失败，请重试");
    const mine = await call("schedule-api", { action: "login" });
    if (!mine?.token) throw new Error(mine?.error ?? "你的飞书账号还没有开通课表");
    return mine.token;
  } finally { await auth.signOut().catch(() => undefined); }
}
