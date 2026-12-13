import cloudbase from "@cloudbase/js-sdk/app";
// 按需引入：只要登录、云函数、rdb()
import "@cloudbase/js-sdk/auth";
import "@cloudbase/js-sdk/functions";
import "@cloudbase/js-sdk/mysql";

const envId = import.meta.env.VITE_CLOUDBASE_ENV_ID;
if (!envId) throw new Error("缺少 VITE_CLOUDBASE_ENV_ID");

export const app = cloudbase.init({ env: envId, region: import.meta.env.VITE_CLOUDBASE_REGION, timeout: 60_000 });
export const auth = app.auth;

/* eslint-disable @typescript-eslint/no-explicit-any */
// rdb() 是 postgrest-js 的封装；不传 schema 会报 "Invalid schema"。RLS 决定这个会话能看到什么。
export const db: { from: (table: string) => any } = (app as any).rdb({ schema: "public" });

export async function signedInUid(): Promise<string | null> {
  const user = (await auth.getCurrentUser()) as { uid?: string; isAnonymous?: boolean } | null;
  return user && !user.isAnonymous ? user.uid ?? null : null;
}

// ---- 飞书登录：和教务网站共用 feedback-api 的 /auth/feishu/*（apps/course-feedback-tracker/src/server/feishu-login.ts） ----

const LOGIN_URL = (import.meta.env.VITE_FEISHU_LOGIN_URL || "https://app.jsjy.asia/auth").replace(/\/$/, "");

export function startFeishuLogin() {
  const next = window.location.origin + window.location.pathname + window.location.search;
  window.location.assign(`${LOGIN_URL}/feishu/start?next=${encodeURIComponent(next)}`);
}

/** 飞书回跳 #feishu_ticket=…&feishu_bind=…：登录 CloudBase 并绑定白名单。返回错误文案，没有就是 null。 */
export async function completeFeishuLogin(): Promise<string | null> {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const ticket = params.get("feishu_ticket");
  const bindToken = params.get("feishu_bind");
  if (!ticket || !bindToken) return null;
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  try {
    const result = (await auth.signInWithCustomTicket(() => Promise.resolve(ticket))) as { error?: { message?: string } | null };
    if (result?.error) return result.error.message || "飞书登录失败，请重试";
    const bound = await app.callFunction({ name: "feedback-api", data: { action: "bind-feishu", bindToken } });
    const payload = bound.result as { ok?: boolean; error?: string };
    if (payload?.ok) return null;
    await auth.signOut();
    return payload?.error ?? "飞书登录失败，请重试";
  } catch (cause) {
    await auth.signOut().catch(() => undefined);
    return cause instanceof Error ? cause.message : "飞书登录失败，请重试";
  }
}

export async function callApi<T>(data: Record<string, unknown>): Promise<T> {
  const result = await app.callFunction({ name: "planning-api", data });
  const payload = result.result as T & { ok?: boolean; error?: string };
  if (!payload || payload.ok === false) throw new Error(payload?.error ?? "云函数返回失败");
  return payload;
}

// 本地联调用：飞书登录只回跳线上域名，本地用测试账号的 ticket 登录（只在 vite dev 下暴露）
if (import.meta.env.DEV) Object.assign(window, { __tcb: app });
