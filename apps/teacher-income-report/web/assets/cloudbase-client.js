/**
 * CloudBase 前端接入层：
 * - 复用 feedback-api 的飞书登录（/auth/feishu/start + #feishu_ticket & #feishu_bind）
 * - 通过 app.callFunction({ name: "payroll-api" }) 读写数据库、按需签名和导出飞书表格
 * - 通过云函数签名直传/下载 CloudBase Storage（绕开 100KB HTTP 网关限制与云函数出流量）
 */
import cloudbase from "./vendor/cloudbase-sdk.mjs";
import { RUNTIME_CONFIG } from "./runtime-config.js";

let appInstance = null;

export function isLocalHost() {
  if (typeof window === "undefined") return false;
  return ["localhost", "127.0.0.1"].includes(window.location.hostname);
}

export function isLocalOnlyMode() {
  if (typeof window === "undefined") return true;
  const params = new URLSearchParams(window.location.search);
  if (params.get("local") === "1" && isLocalHost()) return true;
  return !RUNTIME_CONFIG?.envId;
}

export function getCloudApp() {
  if (appInstance) return appInstance;
  if (!RUNTIME_CONFIG?.envId) throw new Error("缺少 CloudBase 环境配置 VITE_CLOUDBASE_ENV_ID");
  appInstance = cloudbase.init({
    env: RUNTIME_CONFIG.envId,
    region: RUNTIME_CONFIG.region || "ap-shanghai",
    timeout: 240_000,
  });
  if (isLocalHost()) {
    window.__tcb = appInstance;
  }
  return appInstance;
}

export function startFeishuLogin() {
  const base = String(RUNTIME_CONFIG?.feishuLoginUrl || "https://app.jsjy.asia/auth").replace(/\/$/, "");
  const next = window.location.origin + window.location.pathname + window.location.search;
  window.location.assign(`${base}/feishu/start?next=${encodeURIComponent(next)}`);
}

export async function completeFeishuLogin() {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const ticket = params.get("feishu_ticket");
  const bindToken = params.get("feishu_bind");
  if (!ticket || !bindToken) return null;

  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  const app = getCloudApp();
  const auth = app.auth;
  try {
    const result = await auth.signInWithCustomTicket(() => Promise.resolve(ticket));
    if (result?.error) return result.error.message || "飞书登录失败，请重试";
    const bound = await app.callFunction({ name: "feedback-api", data: { action: "bind-feishu", bindToken } });
    const payload = bound?.result || {};
    if (payload.ok) return null;
    await auth.signOut().catch(() => undefined);
    return payload.error || "飞书绑定失败，请重试";
  } catch (cause) {
    await auth.signOut().catch(() => undefined);
    return cause instanceof Error ? cause.message : "飞书登录失败，请重试";
  }
}

export async function getSignedInUser() {
  const app = getCloudApp();
  const user = await app.auth.getCurrentUser();
  return user && !user.isAnonymous ? user : null;
}

export async function signOutCloud() {
  const app = getCloudApp();
  await app.auth.signOut();
}

export async function callPayrollApi(data) {
  const app = getCloudApp();
  const response = await app.callFunction({ name: "payroll-api", data });
  const payload = response?.result || {};
  if (payload.ok === false) {
    const error = new Error(payload.error || "服务端返回失败");
    error.code = payload.code || "API_ERROR";
    error.payload = payload;
    throw error;
  }
  return payload;
}

export async function signDownloadFromCloud(items) {
  const result = await callPayrollApi({ action: "sign-download", items });
  return result.files || [];
}

export async function uploadCsvToCloud({
  slot,
  scope,
  fileName,
  text,
  rowCount,
  summary,
  allowEmpty = false,
  parsedTeacherScores = undefined,
  expectedVersion = undefined,
}) {
  const signed = await callPayrollApi({ action: "sign-upload", slot, scope });
  const putResp = await fetch(signed.uploadUrl, {
    method: "PUT",
    headers: { "content-type": "text/csv; charset=utf-8" },
    body: new Blob([text], { type: "text/csv; charset=utf-8" }),
  });
  if (!putResp.ok) {
    throw new Error(`上传 CSV 到云存储失败（HTTP ${putResp.status}）`);
  }
  return callPayrollApi({
    action: "commit-file",
    slot,
    scope,
    storagePath: signed.storagePath,
    fileName,
    rowCount,
    summary,
    allowEmpty,
    ...(parsedTeacherScores ? { parsedTeacherScores } : {}),
    ...(expectedVersion != null ? { expectedVersion } : {}),
  });
}

export async function fetchCloudCsvText(downloadUrl) {
  const response = await fetch(downloadUrl, { cache: "no-store" });
  if (!response.ok) {
    const err = new Error(`读取已保存的 CSV 失败（HTTP ${response.status}）`);
    err.status = response.status;
    throw err;
  }
  return response.text();
}
