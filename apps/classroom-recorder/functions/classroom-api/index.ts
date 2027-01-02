/**
 * classroom-api —— 菁仕课堂云端（HTTP 访问服务路径 /classroom-api，转写完成靠腾讯云回调推进，每日定时触发兜底）。
 * 接口与数据结构见 docs/design.md；纯逻辑在 src/server/logic.ts。
 *
 *   定时触发（北京时间 03:00 和 22:45，兜底：失败重试、回调丢失、App 没回来的课、清理过期录音） runPipeline
 *   tcb fn invoke {"action":"tick"}                 手动推进一次
 *   tcb fn invoke {"action":"tick","lessonId":"rec…"} 只推进某节课
 *   {"action":"rebuild","lessonId":"rec…"}            按现在的流程重出报告，只返回不写库（scripts/rebuild-archive.ts 逐节调用）
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { MissingContent } from "../../src/server/report-evidence";
import { ReportRun, NeedMoreTime, ReviewRequired, type RunState } from "./report-run";
export { NeedMoreTime, ReviewRequired } from "./report-run";
import { uploadStep } from "./step-upload";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import { FeishuClient } from "../../../course-feedback-tracker/src/server/feishu/client";
import { parseTeacher, TEACHER_FIELDS } from "../../../teacher-birthday/src/domain/records";
import * as L from "../../src/server/logic";
import * as D from "../../src/server/local-diar";
import * as R from "../../src/server/risks";
import type { LessonDoc, Stage } from "../../src/server/logic";
import * as manual from "./manual-upload";
import { formRoute, workbenchRoute } from "./workbench";
import { issueSession, readSession, SESSION_RENEW_MS, type Session } from "./session";

import { issueReviewSession, readReviewSession } from "./review/access";
import { workflow } from "./review/workflow";
import { catalog } from "./review/catalog";
import { processReview, VERSION as REVIEW_VERSION } from "./review/jobs.cjs";

export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

const AUTH = "classroom_auth";
const SESSIONS = "classroom_sessions";
const LESSONS = "classroom_lessons";
const SEGMENTS = "classroom_segments";
const PROMPTS = "classroom_prompts";
export const ADMIN_SESSIONS = "classroom_admin_sessions";
const ADMINS = "classroom_admins";
const STYLES = "classroom_teacher_styles";

/**
 * CloudBase PostgreSQL（PostgREST）。环境没开文档型数据库；表结构见 migrations/。
 * 用环境 API Key（service_role）直连，同 course-feedback-tracker/functions/feedback-api/service-db.ts 的做法；
 * 这里需要 lt / 条件更新 / 条件删除，直接拼查询串比扩那个只支持 eq/in 的客户端省事。
 */
export async function pg<T = any>(method: string, table: string, query = "", body?: unknown, prefer = "return=representation", signal?: AbortSignal): Promise<T[]> {
  const response = await fetch(`https://${requireEnv("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1/rdb/rest/${table}${query ? `?${query}` : ""}`, {
    method, signal,
    headers: {
      authorization: `Bearer ${requireEnv("CLOUDBASE_API_KEY")}`, "content-type": "application/json", accept: "application/json",
      "accept-profile": "public", "content-profile": "public", prefer,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`数据库 ${method} ${table} 失败：${response.status} ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as T[]) : [];
}
export async function pgRpc<T = any>(fn: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`https://${requireEnv("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1/rdb/rest/rpc/${fn}`, {
    method: "POST", signal,
    headers: {
      authorization: `Bearer ${requireEnv("CLOUDBASE_API_KEY")}`, "content-type": "application/json", accept: "application/json",
      "accept-profile": "public", "content-profile": "public",
    },
    body: JSON.stringify(params),
  });
  const text = await response.text();
  if (!response.ok) {
    let detail;
    try { detail = JSON.parse(text); } catch { /* 网关也可能返回纯文本 */ }
    throw Object.assign(new Error(`数据库 RPC ${fn} 失败：${response.status} ${text.slice(0, 300)}`), {
      code: detail?.code, reason: String(detail?.message ?? (detail ? "" : text)).slice(0, 300), status: response.status,
    });
  }
  return (text ? JSON.parse(text) : null) as T;
}
/**
 * 录音存 PostgreSQL 环境的 Storage 桶 `classroom`（node-sdk 的 uploadFile 在 PG 环境报 STORAGE_NOT_SUPPORTED），
 * 接口同 tcb CLI 的 `storage objects`：/v1/storages/object/…，同样用 API Key 鉴权。对象名 = `{lessonId}/{文件}`。
 */
export const STORAGE = () => `https://${requireEnv("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1/storages`;
export const BUCKET = "classroom";
export const storageAuth = () => ({ authorization: `Bearer ${requireEnv("CLOUDBASE_API_KEY")}` });
export async function putObject(name: string, bytes: Buffer, contentType = "audio/mpeg", signal?: AbortSignal): Promise<string> {
  const response = await fetch(`${STORAGE()}/object/${BUCKET}/${name}`, { method: "PUT", headers: { ...storageAuth(), "content-type": contentType }, body: new Uint8Array(bytes), signal });
  if (!response.ok) throw new Error(`存储录音失败：${response.status} ${(await response.text()).slice(0, 200)}`);
  return name;
}
async function readObject(name: string, signal?: AbortSignal) {
  const response = await fetch(`${STORAGE()}/object/authenticated/${BUCKET}/${name}`, { headers: storageAuth(), signal });
  if (!response.ok) throw Object.assign(new Error(`下载分段失败：${name} ${response.status}`), { status: response.status });
  return response;
}
export async function getObject(name: string): Promise<Buffer> {
  return Buffer.from(await (await readObject(name)).arrayBuffer());
}

async function* downloadParts(parts: string[], signal?: AbortSignal) {
  for (let i = 0; i < parts.length; i += 10) {
    const controller = new AbortController();
    try {
      const cancel = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const batch = await Promise.all(parts.slice(i, i + 10).map((name) => readObject(name, cancel)));
      for (const part of batch) {
        if (part.body) yield* Readable.fromWeb(part.body as NodeReadableStream);
      }
    } finally {
      controller.abort(); // 下载或写盘失败时关闭该批剩下的连接
    }
  }
}

/** 按顺序流式写到临时文件，再按已知长度上传；下载和上传都保持背压。 */
export async function concatObjects(name: string, parts: string[], contentType = "audio/mpeg", expectSha256?: string, signal?: AbortSignal): Promise<number> {
  const directory = await mkdtemp(join(tmpdir(), "classroom-audio-"));
  const file = join(directory, "audio");
  try {
    await pipeline(downloadParts(parts, signal), createWriteStream(file), { signal });
    const { size } = await stat(file);
    // 分块拼出来的必须和老师电脑上的整节一模一样，否则不交给转写
    if (expectSha256) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file, { signal })) hash.update(chunk as Buffer);
      if (hash.digest("hex") !== expectSha256) throw new Error("拼好的录音和老师电脑上的校验值不一致");
    }
    // Node 20 fetch 在大文件流式 PUT 时仍会积累大量外部内存。
    const request = https.request(`${STORAGE()}/object/${BUCKET}/${name}`, {
      method: "PUT", signal, headers: { ...storageAuth(), "content-type": contentType, "content-length": String(size) },
    });
    const reply = once(request, "response");
    const [, [incoming]] = await Promise.all([pipeline(createReadStream(file), request, { signal }), reply]);
    const response = incoming as IncomingMessage;
    const status = response.statusCode ?? 0;
    let message = "";
    for await (const chunk of response.setEncoding("utf8")) {
      if (message.length < 200) message += chunk.slice(0, 200 - message.length);
    }
    if (status < 200 || status >= 300) throw new Error(`存储录音失败：${status} ${message}`);
    return size;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
/** 批量删除对象（接口每次最多 20 个），失败时由后续清理再试。 */
export async function removeObjects(names: string[], signal?: AbortSignal): Promise<boolean> {
  const batches = Array.from({ length: Math.ceil(names.length / 20) }, (_, i) => names.slice(i * 20, i * 20 + 20));
  const results = await Promise.allSettled(batches.map(async (prefixes) => {
    const response = await fetch(`${STORAGE()}/object/${BUCKET}`, { method: "DELETE", signal, headers: { ...storageAuth(), "content-type": "application/json" }, body: JSON.stringify({ prefixes }) });
    if (!response.ok) throw new Error(`删除录音失败：${response.status} ${(await response.text()).slice(0, 200)}`);
  }));
  for (const result of results) if (result.status === "rejected") console.error(result.reason);
  return results.every((result) => result.status === "fulfilled");
}
/** 对象大小（字节），不存在返回 null；HEAD 不下载内容 */
export async function objectSize(name: string, signal?: AbortSignal): Promise<number | null> {
  const response = await fetch(`${STORAGE()}/object/authenticated/${BUCKET}/${name}`, { method: "HEAD", headers: storageAuth(), signal });
  if (response.status === 404 || response.status === 416) return null;
  if (!response.ok) throw new Error(`查询录音失败：${name} ${response.status}`);
  return Number(response.headers.get("content-length")) || null;
}
/** 上传签名的有效期由 Storage 决定。App 保留默认 60 秒和覆盖重传。 */
export async function uploadSignature(name: string, upsert: boolean) {
  const response = await fetch(`${STORAGE()}/object/upload/sign/${BUCKET}/${name}`, { method: "POST", headers: { ...storageAuth(), "content-type": "application/json", "x-upsert": String(upsert) }, body: "{}" });
  const body = (await response.json().catch(() => ({}))) as { fullUrl?: string; fullURL?: string; token?: string; code?: string; error?: string };
  if (!response.ok) throw Object.assign(new Error(`获取上传地址失败：${response.status}`), { status: response.status, code: body.code ?? body.error });
  return { url: body.fullUrl || body.fullURL, token: body.token };
}
async function uploadUrl(name: string): Promise<string> {
  const { url } = await uploadSignature(name, true);
  if (!url) throw new Error("存储未返回上传地址");
  return url;
}
/**
 * 分块上传（0.1.14 起）：每位老师每台电脑一个目录 `{id}/p-{key}/`。签名不查库，所以按目录隔开：
 * 别人签不到你的目录，云端拼的时候只读这节课主人那台电脑的目录。
 */
const partDir = (id: string, openId: string, device = "") => `${id}/p-${sha256(`${openId}|${device || "-"}`).slice(0, 16)}`;
const partName = (dir: string, n: number) => `${dir}/${String(n).padStart(3, "0")}.mp3`;
/** 这节课云端所有的块（转写入库后删掉；网好时 App 另外整段直传过，块也一样删） */
async function partFiles(doc: Pick<LessonDoc, "_id" | "teacherOpenId" | "device" | "partsAt">): Promise<string[]> {
  if (!doc.partsAt) return [];
  const dir = partDir(doc._id, doc.teacherOpenId, doc.device ?? "");
  // 列不出来就先不删（清理失败不能把出报告搞失败），30 天过期清理时再列一次
  return [...(await listParts(dir).catch(() => new Map())).keys()].map((n) => partName(dir, n));
}
/** 云端已有的块：序号 → { 大小, 上传时间 } */
async function listParts(dir: string): Promise<Map<number, { size: number; at: number }>> {
  const response = await fetch(`${STORAGE()}/object/list/${BUCKET}`, {
    method: "POST", headers: { ...storageAuth(), "content-type": "application/json" }, body: JSON.stringify({ prefix: `${dir}/`, limit: 1000 }),
  });
  if (!response.ok) throw new Error(`列出录音块失败：${response.status}`);
  const body = (await response.json()) as { objects?: Array<{ name: string; updated_at?: string; metadata?: { size?: number } }> };
  const parts = new Map<number, { size: number; at: number }>();
  for (const o of body.objects ?? []) {
    const m = o.name.match(/\/(\d{3,})\.mp3$/);
    if (m && o.name.startsWith(`${dir}/`)) parts.set(Number(m[1]), { size: Number(o.metadata?.size) || 0, at: Date.parse(o.updated_at ?? "") || 0 });
  }
  return parts;
}
export async function signedUrl(name: string, expiresIn: number): Promise<string> {
  const response = await fetch(`${STORAGE()}/object/sign/${BUCKET}/${name}`, { method: "POST", headers: { ...storageAuth(), "content-type": "application/json" }, body: JSON.stringify({ expiresIn }) });
  const body = (await response.json().catch(() => ({}))) as { fullSignedURL?: string }; // signedURL 是带 /v1/storages 的相对路径
  if (!response.ok || !body.fullSignedURL) throw new Error(`获取合并录音临时链接失败：${response.status}`);
  return body.fullSignedURL;
}

export const eq = (value: string | number) => `eq.${encodeURIComponent(String(value))}`;
export const inList = (values: string[]) => `in.(${values.map((v) => encodeURIComponent(`"${v}"`)).join(",")})`;

let feishuClient: FeishuClient | undefined;
export const feishu = () => (feishuClient ??= new FeishuClient({ appId: requireEnv("FEISHU_APP_ID"), appSecret: requireEnv("FEISHU_APP_SECRET") }));
export const schedule = () => ({ appToken: requireEnv("SCHEDULE_APP_TOKEN"), tableId: requireEnv("SCHEDULE_TABLE_ID") });

type AsrClient = InstanceType<(typeof import("tencentcloud-sdk-nodejs-asr"))["asr"]["v20190614"]["Client"]>;
let asrClient: AsrClient | undefined;
/** 延迟加载腾讯云 SDK：普通读接口冷启动时不加载 600+ KB 的依赖 */
export const asrApi = async (): Promise<AsrClient> => {
  if (asrClient) return asrClient;
  const { asr } = await import("tencentcloud-sdk-nodejs-asr");
  return (asrClient = new asr.v20190614.Client({
    credential: { secretId: requireEnv("TENCENT_SECRET_ID"), secretKey: requireEnv("TENCENT_SECRET_KEY") },
    region: "ap-shanghai",
    profile: { httpProfile: { endpoint: "asr.tencentcloudapi.com" } },
  }));
};
const loadCommonClient = async () => (await import("tencentcloud-sdk-nodejs-common/tencentcloud/common")).CommonClient;

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const RECORDING_ID = /^(rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16})$/;
export const LEASE_MS = 6 * 60_000; // > 函数超时 300 s，进程被杀后 6 分钟自动释放

// ---------- HTTP helpers ----------

export interface HttpEvent {
  httpMethod?: string; path?: string; headers?: Record<string, string>; queryStringParameters?: Record<string, string>;
  body?: string; isBase64Encoded?: boolean; Type?: string; TriggerName?: string; action?: string; signature?: string; issuedAt?: number; run?: string; delay?: number; lessonId?: string; lessonIds?: unknown; manualUploadIds?: unknown; receipt?: { uploadId: string; nonce: string; taskId: number }; notices?: boolean; reviews?: boolean; prompts?: L.Prompts;
}


export const json = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" },
  body: JSON.stringify(body),
  isBase64Encoded: false,
});
/** 带内容摘要的 JSON 响应：客户端带 x-etag 且未变化时只回几十字节，省去重复下载和解析 */
export function jsonEtag(event: HttpEvent, body: unknown, opts?: { key?: unknown; extra?: Record<string, unknown> }) {
  const bodyStr = opts?.key !== undefined ? undefined : JSON.stringify(body);
  const etag = sha256(opts?.key !== undefined ? JSON.stringify(opts.key) : bodyStr!).slice(0, 24);
  const baseHeaders = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-expose-headers": "etag, x-unchanged", etag };
  if (header(event, "x-etag") === etag) {
    return { statusCode: 200, headers: { ...baseHeaders, "x-unchanged": "1" }, body: JSON.stringify({ unchanged: true, ...opts?.extra }), isBase64Encoded: false };
  }
  return { statusCode: 200, headers: baseHeaders, body: bodyStr ?? JSON.stringify(body), isBase64Encoded: false };
}
export const fail = (statusCode: number, error: string, message: string) => json(statusCode, { error, message });
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const page = (statusCode: number, title: string, message: string) => ({
  statusCode,
  headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  isBase64Encoded: false,
  body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)} · 菁仕课堂</title><style>
:root{--bg:#f6f7f9;--paper:#fff;--text:#16181d;--muted:#5d6573;--line:#e3e6eb}@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--paper:#171a20;--text:#eceef2;--muted:#a3aab6;--line:#2a2f38}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:15px/1.8 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
main{width:min(420px,calc(100% - 32px));padding:36px 32px;background:var(--paper);border:1px solid var(--line);border-radius:16px}.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:14px}.mark{display:grid;place-items:center;width:30px;height:30px;background:#2f6bff;color:#fff;border-radius:8px}h1{font-size:24px;margin:28px 0 8px}p{margin:0;color:var(--muted)}
</style></head><body><main><div class="brand"><span class="mark">菁</span>菁仕课堂</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body></html>`,
});

export function header(event: HttpEvent, name: string): string {
  for (const [key, value] of Object.entries(event.headers ?? {})) if (key.toLowerCase() === name) return String(value);
  return "";
}
export function jsonBody(event: HttpEvent): Record<string, any> {
  if (!event.body) return {};
  try {
    return JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body);
  } catch {
    return {};
  }
}

export const getRow = async <T>(table: string, id: string): Promise<T | undefined> => (await pg<T>("GET", table, `_id=${eq(id)}&limit=1`))[0];
/** 课程行 + 分段表拼成 LessonDoc */
async function getLesson(id: string, withSegments = true): Promise<LessonDoc | undefined> {
  const row = await getRow<Omit<LessonDoc, "segments">>(LESSONS, id);
  if (!row) return undefined;
  if (!withSegments || row.earlyAt || row.finalUploadAt || row.partsAt) return { ...row, segments: {} };
  const segments = await pg<{ seq: number; sha256: string; bytes: number; fileId: string }>("GET", SEGMENTS, `lessonId=${eq(id)}&select=seq,sha256,bytes,fileId`);
  return { ...row, segments: Object.fromEntries(segments.map(({ seq, ...rest }) => [String(seq), rest])) };
}
const updateLesson = (id: string, patch: Record<string, unknown>) => pg("PATCH", LESSONS, `_id=${eq(id)}`, { ...patch, updatedAt: Date.now() }, "return=minimal");

const signedSessionKey = () => requireEnv("CLOUDBASE_API_KEY");
const wantsSignedSession = (event: HttpEvent) => header(event, "x-classroom-signed-session") === "1";
const revokedTeacher = (openId: string) =>
  (process.env.CLASSROOM_REVOKED_OPEN_IDS ?? "").split(",").some((id) => id.trim() === openId);

async function authenticate(event: HttpEvent, scheduleOnly: boolean): Promise<{ session: Session; renewal?: string } | undefined> {
  const token = header(event, "authorization").replace(/^Bearer\s+/i, "").trim();
  if (token.startsWith("s1.")) {
    const claims = readSession(token, signedSessionKey());
    if (!claims || revokedTeacher(claims.openId)) return;
    // 已经访问数据库的操作仍允许通过删除会话行立即吊销。
    const session = scheduleOnly ? claims : await getRow<Session>(SESSIONS, claims._id);
    if (!session || session.openId !== claims.openId) return;
    return { session, renewal: claims.exp - Date.now() <= SESSION_RENEW_MS ? issueSession(session, signedSessionKey()) : undefined };
  }
  const session = token ? await getRow<Session>(SESSIONS, sha256(token)) : undefined;
  if (!session || revokedTeacher(session.openId)) return;
  return { session, renewal: wantsSignedSession(event) ? issueSession(session, signedSessionKey()) : undefined };
}

// ---------- 飞书登录 ----------

const redirectUri = () => `${requireEnv("API_BASE_URL").replace(/\/$/, "")}/auth/callback`;

/** 老师 App（kind 为空）和后台网页（kind = admin）共用同一个飞书回调地址，靠 state 行区分 */
async function authorizeUrl(kind?: "admin" | "workbench" | "fupan", nonce?: string, next?: string) {
  const state = randomBytes(16).toString("base64url") + (nonce ? "." + sha256(nonce) : "");
  const safeNext = kind === "admin" ? R.sanitizeRiskNext(next) : null;
  await pg("POST", AUTH, "", [{
    _id: state, status: "pending", expiresAt: Date.now() + 10 * 60_000,
    ...(kind ? { kind } : {}),
    ...(safeNext ? { next: safeNext } : {}),
  }], "return=minimal");
  const url = new URL("https://accounts.feishu.cn/open-apis/authen/v1/authorize");
  url.searchParams.set("client_id", requireEnv("FEISHU_APP_ID"));
  url.searchParams.set("redirect_uri", redirectUri());
  url.searchParams.set("state", state);
  return { state, url: url.href };
}

const authStart = async () => json(200, await authorizeUrl());

async function feishuUser(code: string): Promise<{ openId: string; name: string }> {
  const tokenResponse = await fetch("https://open.feishu.cn/open-apis/authen/v2/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ grant_type: "authorization_code", client_id: requireEnv("FEISHU_APP_ID"), client_secret: requireEnv("FEISHU_APP_SECRET"), code, redirect_uri: redirectUri() }),
  });
  const token = (await tokenResponse.json()) as { code?: number; access_token?: string; error_description?: string; msg?: string };
  if (token.code !== 0 || !token.access_token) throw new Error(`飞书换取用户凭证失败：${token.error_description ?? token.msg ?? token.code}`);
  const infoResponse = await fetch("https://open.feishu.cn/open-apis/authen/v1/user_info", { headers: { authorization: `Bearer ${token.access_token}` } });
  const info = (await infoResponse.json()) as { code?: number; msg?: string; data?: { open_id?: string; name?: string } };
  if (info.code !== 0 || !info.data?.open_id) throw new Error(`飞书用户信息获取失败：${info.msg ?? info.code}`);
  return { openId: info.data.open_id, name: info.data.name ?? "" };
}

export const teacherTableOf = () => ({ appToken: requireEnv("TEACHER_APP_TOKEN"), tableId: requireEnv("TEACHER_TABLE_ID") });
/** 「老师信息」表里认人；第一次登录、档案还没选飞书账号：按姓名认上后写回，以后都按飞书账号认 */
async function findTeacher(openId: string, name: string) {
  const teacherTable = teacherTableOf();
  const match = L.matchTeacher((await feishu().listAllRecords(teacherTable)).map(parseTeacher), openId, name);
  if (match?.bind) await feishu().updateRecord({ ...teacherTable, recordId: match.teacher.recordId, fields: { [TEACHER_FIELDS.feishu]: [{ id: openId }] } });
  return match;
}

async function authCallback(query: Record<string, string>, event: HttpEvent) {
  const state = query.state ?? "";
  const auth = state ? await getRow<{ status: string; expiresAt: number; kind?: string }>(AUTH, state) : undefined;
  if (!auth || auth.expiresAt < Date.now() || auth.status !== "pending") return page(400, "登录链接已过期", "请回到菁仕课堂，重新点「飞书登录」。");
  if (!query.code) return page(400, "没有完成授权", "请回到菁仕课堂，重新点「飞书登录」并同意授权。");
  try {
    if (auth.kind === "fupan") return await reviewCallback(state, query.code, event);
    if (auth.kind === "admin" || auth.kind === "workbench") return await adminCallback(state, query.code, auth.kind);
    const { openId, name } = await feishuUser(query.code);
    const match = await findTeacher(openId, name);
    if (!match) {
      await pg("PATCH", AUTH, `_id=${eq(state)}`, { status: "not_teacher" }, "return=minimal");
      await notifyAdmins(`${name || "有人"} 想登录菁仕课堂，但「老师信息」表里没有对得上的档案。请在老师信息表新增一行（姓名和飞书里一致），并选上他的「飞书账号」。`);
      return page(403, "老师档案里还没有你", `${name || "你"}，「老师信息」表里没有找到你的姓名，已通知教务添加。添加好后回到菁仕课堂再点一次「飞书登录」。`);
    }
    const { teacher } = match;
    await pg("PATCH", AUTH, `_id=${eq(state)}`, { status: "done", openId, name: teacher.name, scheduleName: teacher.scheduleName }, "return=minimal");
    return page(200, "登录成功", `${match.bind ? `${teacher.name}，已自动关联你在「老师信息」里的档案。` : ""}可以回到菁仕课堂了，这个页面可以关闭。`);
  } catch (error) {
    console.error(error);
    return page(500, "登录失败", "飞书暂时没有响应，请回到菁仕课堂重试。");
  }
}

async function authPoll(state: string, signed: boolean) {
  const auth = state ? await getRow<{ status: string; expiresAt: number; openId: string; name: string; scheduleName: string }>(AUTH, state) : undefined;
  if (!auth || auth.expiresAt < Date.now()) return fail(410, "EXPIRED", "登录已过期，请重新登录");
  if (auth.status === "pending") return json(202, { pending: true });
  if (auth.status === "not_teacher" || (auth.openId && revokedTeacher(auth.openId))) return fail(403, "NOT_A_TEACHER", "「老师信息」表里还没有你，已通知教务添加，添加好后再登录");
  // 原子领取：同一个 state 只发一次 token；数据库只存 token 的 sha256
  const claimed = await pg("DELETE", AUTH, `_id=${eq(state)}&status=eq.done`);
  if (!claimed.length) return fail(410, "EXPIRED", "登录已过期，请重新登录");
  const token = randomBytes(32).toString("base64url");
  const session = { _id: sha256(token), openId: auth.openId, name: auth.name, scheduleName: auth.scheduleName };
  await pg("POST", SESSIONS, "", [{ ...session, createdAt: Date.now() }], "return=minimal");
  return json(200, { token: signed ? issueSession(session, signedSessionKey()) : token, teacher: { name: auth.name, id: teacherIdOf(auth.openId) } });
}

// ---------- 课程 ----------

/** App 用来分辨本机录音是谁录的（0.1.16 起）：openId 的散列，同名老师也分得开，不暴露原 openId */
const teacherIdOf = (openId: string) => createHash("sha256").update(`classroom-teacher/${openId}`).digest("hex").slice(0, 16);

async function listLessons(session: Session, scheduleOnly: boolean) {
  const { from, to } = L.lessonWindow(Date.now());
  const records = await feishu().searchRecords({ ...schedule(), fieldNames: L.SCHEDULE_FIELDS, filter: L.scheduleFilter(session.scheduleName, from, to) });
  const lessons = records
    .map(L.parseScheduleRecord)
    // 没有学生的是会议 / 例会 / 「空出」占位，不当课录（「空出」常是 00:00–23:00，否则会整天自动录）
    // contains 只是包含这个名字：本地再确认这位老师确实在课上
    .filter((lesson): lesson is L.ScheduleLesson => lesson !== null && lesson.teachers.includes(session.scheduleName) && Boolean(lesson.student) && lesson.startAt >= from && lesson.startAt < to)
    .sort((a, b) => a.startAt - b.startAt);
  const base = requireEnv("REPORT_BASE_URL");
  if (scheduleOnly) return json(200, { lessons: lessons.map((lesson) => L.toLesson(lesson, undefined, base)) });
  const ids = lessons.map((lesson) => lesson.id);
  const riskSince = Math.max(from - L.DAY, Date.now() - L.AUDIO_KEEP_MS);
  // 这些课课表上都有这位老师：合上的课另一位老师先录了，也给他看同一份（见 L.toLesson）；四路查询并行，风险读取设短超时失败静默降级
  const [docs, adhoc, merged, riskRows] = await Promise.all([
    ids.length
      ? pg<LessonDoc>("GET", LESSONS, `_id=${inList(ids)}&select=_id,teacherOpenId,teacherName,student,studentIds,stage,attempts,copied,summaryChecked,summary,editedSummary,reportToken,report,audioSec`)
      : Promise.resolve([] as LessonDoc[]),
    pg<LessonDoc>("GET", LESSONS,
      `teacherOpenId=${eq(session.openId)}&kind=in.(adhoc,meeting)&startAt=gte.${from}&startAt=lt.${to}&select=_id,course,kind,startAt,endAt,stage,attempts,copied,summaryChecked,summary,editedSummary,reportToken,audioSec`),
    pg<LessonDoc>("GET", LESSONS,
      `teacherOpenId=${eq(session.openId)}&kind=eq.merged&startAt=gte.${from}&startAt=lt.${to}&select=_id,student,studentIds,course,kind,startAt,endAt,stage,attempts,copied,summaryChecked,summary,editedSummary,reportToken,sources`),
    pgRpc<Array<{ lesson_id: string; risk_count: number }>>(
      "teacher_risk_counts",
      { p_teacher: session.openId, p_since: riskSince },
      AbortSignal.timeout(3000),
    ).catch((error) => {
      console.warn("读取课堂回看计数失败，已降级跳过", error instanceof Error ? error.message : String(error));
      return [] as Array<{ lesson_id: string; risk_count: number }>;
    }),
  ]);
  const byId = new Map(docs.filter(d => d.stage !== "removed").map((doc) => [doc._id, doc]));
  const scheduled = new Map(lessons.map(l => [l.id, l]));
  const riskById = new Map((Array.isArray(riskRows) ? riskRows : []).map((r) => [r.lesson_id, Number(r.risk_count) || 0]));
  return json(200, { lessons: [
    ...lessons.map((lesson) => L.toLesson(lesson, byId.get(lesson.id), base, session.openId, riskById.get(lesson.id) ?? 0)),
    ...adhoc.map((doc) => L.adhocLesson(doc, base, doc.kind === "adhoc" ? (riskById.get(doc._id) ?? 0) : 0)),
    ...merged.map((doc) => L.mergedLesson({ ...doc, sources: doc.sources?.filter(id => {
      const current = scheduled.get(id), source = byId.get(id);
      return !current || (source && L.sameStudent(source, current.studentIds) && L.sameStudent(doc, current.studentIds));
    }) }, base)),
  ] });
}

/**
 * 第一次碰到某节课时回查课表，确认是这位老师的课再建档；之后只比对 teacherOpenId。
 * 合上的课谁先开始谁录：别的老师已经建档、课表上也有你 = SHARED，你这份录音云端不要（见 ownFail）；
 * takeover = 这次请求是要传录音（块、整段、旧版分段）：对方那份一点录音都没有时可以接管（见 takeOver）
 */
async function ownLesson(id: string, session: Session, device = "", withSegments = true, diarHint = "", takeover = false): Promise<LessonDoc | string> {
  const existing = await getLesson(id, withSegments);
  const removed = existing?.stage === "removed";
  const now = Date.now();
  const adhoc = L.isAdhocId(id);
  const lesson = existing && !removed ? null : adhoc
    ? { student: "", course: "随时录制", location: "", startAt: now, endAt: now + L.ADHOC_MAX_MS, kind: "adhoc" as const }
    : await scheduledLesson(id, session);
  if (typeof lesson === "string") return lesson;
  if (existing && !removed && existing.teacherOpenId !== session.openId && !(await listedOn(existing, session.scheduleName))) return "NOT_YOUR_LESSON";
  if (existing?.activeManualUploadId) return "UPLOAD_BUSY";
  if (existing?.audioSource === "manual" && existing.stage === "done") return "MANUAL_DONE";
  if (!adhoc && (!existing || existing.audioVersion !== undefined)) {
    const blocked = await pgRpc<string | null>("manual_desktop_guard", { p_lesson_id: id }).catch(error => {
      if (existing) throw error;
      return null; // 新建时 INSERT 触发器仍会检查
    });
    if (blocked) return blocked === "SHARED" ? "MANUAL_DONE" : blocked;
  }
  if (existing && !removed) {
    if (existing.teacherOpenId === session.openId) return await claimDevice(existing, device);
    return takeover ? await takeOver(existing, session, device, diarHint) : "SHARED";
  }
  if (!lesson) return "LESSON_NOT_FOUND";
  if (removed && !takeover) return "REMOVED";
  if (removed && (existing.teacherOpenId !== session.openId || !("studentIds" in lesson) ||
      !L.sameStudent(existing, lesson.studentIds))) return "NOT_YOUR_LESSON";
  const { segments, ...row }: LessonDoc = {
    _id: id, teacherOpenId: session.openId, teacherName: session.name, kind: "lesson", ...lesson,
    stage: "recording", attempts: 0, lockedUntil: 0, segments: {}, copied: false, createdAt: now, updatedAt: now,
    diar: diarOf(session, diarHint, lesson.location),
  };
  if (removed) {
    // 仅首块、整段或旧版分段可重建。条件更新的触发器持有课程锁，迟到的 finish 不会复活旧任务。
    const [reset] = await pg<LessonDoc>("PATCH", LESSONS, versionGuard(existing!) + "&stage=eq.removed&activeManualUploadId=is.null",
      { ...row, generation: (existing.generation ?? 1) + 1, removedAt: null, device: device || null, partsAt: null, finalUploadAt: null, earlyAt: null, lastPublishIsReplace: null });
    return reset ? { ...reset, segments: {} } : "UPLOAD_BUSY";
  }
  // 并发上传同时建档：冲突时忽略，以已建好的那行为准
  await pg("POST", LESSONS, "on_conflict=_id", [row], "resolution=ignore-duplicates,return=minimal");
  const created = await getLesson(id, withSegments);
  if (!created) return "LESSON_NOT_FOUND";
  if (created.activeManualUploadId) return "UPLOAD_BUSY";
  if (created.audioSource === "manual" && created.stage === "done") return "MANUAL_DONE";
  if (created.teacherOpenId === session.openId) return await claimDevice(created, device);
  return L.isAdhocId(id) ? "NOT_YOUR_LESSON" : "SHARED"; // 课表课：scheduledLesson 刚确认过课上有你，同时开录输给了另一位老师
}

/** 本机分人：App 在请求头 x-diar 报「1 = 模型包就绪 / 0 = 支持但没就绪」，老客户端不带；建课（或接管）时按服务端开关和面授地点定下本节模式 */
const diarOf = (session: Session, diarHint: string, location: string) => diarHint === "1" || diarHint === "0"
  ? { mode: D.diarModeFor(localDiarOn(session.openId), true, location), modelReady: diarHint === "1" } : null;

/** 对方建档或签第一块后这么久还一块都没有（App 一块最多传 5 分钟），算他没在传了 */
const TAKEOVER_IDLE_MS = 10 * 60_000;

/**
 * 合上的课另一位老师先建了档：他那份确实收到过录音（有块、整段直传、旧版分段、有时长）才算他在录 = SHARED，你这份云端不要。
 * 一点录音都没有、而且已经没在传了（云端判了没录到，或建档 / 签第一块已过 10 分钟）才接管给你，免得整节课没有录音。
 * 刚建档、刚签第一块的算他正在传、不抢：两台 App 同时自动开录时，先到那台的第一块还在路上。
 * 接管是条件写入（录课老师还是他、partsAt 还是刚才看到的、还没收到录音、没在处理），两位老师同时来只有一人写成；
 * 输的直接回 SHARED、不再重读重试，免得三位老师互相抢
 */
async function takeOver(doc: LessonDoc, session: Session, device: string, diarHint: string): Promise<LessonDoc | string> {
  const now = Date.now();
  if (!L.acceptsAudio(doc) || doc.finalUploadAt || doc.earlyAt || (doc.audioSec ?? 0) > 0) return "SHARED";
  if (doc.stage !== "empty" && !(now - (doc.partsAt ?? doc.createdAt) >= TAKEOVER_IDLE_MS)) return "SHARED"; // 时间不明也当他在传
  // 旧版 App 逐段上传：段在分段表里（signPart 调 ownLesson 时不读分段，这里单独查）
  if ((await pg("GET", SEGMENTS, `lessonId=${eq(doc._id)}&select=seq&limit=1`)).length) return "SHARED";
  if (doc.partsAt && (await listParts(partDir(doc._id, doc.teacherOpenId, doc.device ?? ""))).size) return "SHARED";
  const patch = {
    teacherOpenId: session.openId, teacherName: session.name, device: device || null, diar: diarOf(session, diarHint, doc.location),
    stage: "recording" as const, partsAt: null, finish: null, audioSec: null, attempts: 0, error: "", updatedAt: now,
  };
  const [won] = await pg<LessonDoc>("PATCH", LESSONS,
    `_id=${eq(doc._id)}&teacherOpenId=${eq(doc.teacherOpenId)}&partsAt=${doc.partsAt ? eq(doc.partsAt) : "is.null"}` +
      `&stage=in.(recording,empty)&transcript=is.null&finalUploadAt=is.null&earlyAt=is.null&lockedUntil=lt.${now}`, patch);
  return won ? { ...won, segments: {} } : "SHARED";
}

/** 课表上这节课的老师里有没有这个人（合上的课）；只在不是录课老师本人时才回查课表 */
async function listedOn(doc: Pick<LessonDoc, "_id" | "kind" | "student" | "studentIds">, scheduleName: string | null | undefined) {
  if ((doc.kind ?? "lesson") !== "lesson" || !scheduleName) return false;
  const record = await feishu().getRecord({ ...schedule(), recordId: doc._id });
  const current = record && L.parseScheduleRecord(record);
  return !!current && !current.cancelled && current.teachers.includes(scheduleName) && L.sameStudent(doc, current.studentIds);
}

async function scheduledLesson(id: string, session: Session) {
  const record = await feishu().getRecord({ ...schedule(), recordId: id });
  const lesson = record ? L.parseScheduleRecord(record) : null;
  if (!lesson || lesson.cancelled) return "LESSON_NOT_FOUND";
  if (!lesson.teachers.includes(session.scheduleName)) return "NOT_YOUR_LESSON";
  if (L.isUnparsedLinkField(record?.fields?.["学生"], lesson.studentIds ?? [])) {
    console.error("飞书课表「学生」关联字段未解析出 record_id", { lessonId: id, source: "scheduledLesson", shape: L.linkFieldShape(record?.fields?.["学生"]) });
  }
  return { student: lesson.student, studentIds: lesson.studentIds, course: lesson.course, location: lesson.location, startAt: lesson.startAt, endAt: lesson.endAt };
}

/** 同一节课只收第一台上传的电脑：老师两台电脑都开着时，两边都会自动录，分段序号相同会互相覆盖 */
async function claimDevice(lesson: LessonDoc, device: string): Promise<LessonDoc | string> {
  // 兜底还在识别时，签名和收尾都要稍后重试，避免原设备把补传记成成功。
  if (!lesson.finish && lesson.partsAt && lesson.stage === "transcribing") return "UPLOAD_BUSY";
  if (!device || lesson.device === device) return lesson;
  if (lesson.device) return "OTHER_DEVICE";
  const claimed = await pg("PATCH", LESSONS, `_id=${eq(lesson._id)}&device=is.null`, { device });
  return claimed.length ? { ...lesson, device } : claimDevice((await getLesson(lesson._id))!, device);
}

/**
 * SHARED 回已装 App 都认的「云端不要这份录音了」（done / 空 missing）：App 记成已完成、不再上传，也不报错；
 * 403 会每小时重试、409 会显示「上传未完成，请联系教务」
 */
const ownFail = (code: string) =>
  code === "UPLOAD_BUSY" ? fail(503, code, "这节课正在从网页上传录音，稍后再传")
  : code === "REMOVED" ? fail(409, code, "录音已移除，请从第一块重新上传")
  : code === "MANUAL_DONE" ? json(200, { done: true, missing: [] })
  : code === "SHARED" ? json(200, { done: true, missing: [], ok: true })
  : code === "OTHER_DEVICE" ? fail(409, code, "这节课已经在另一台电脑上录制") : fail(code === "NOT_YOUR_LESSON" ? 403 : 404, code, "这节课不在你的课表里");

async function uploadSegment(event: HttpEvent, session: Session, id: string, seq: number) {
  const bytes = Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "latin1");
  if (!bytes.length || bytes.length > 2_000_000) return fail(400, "BAD_BODY", "分段为空或超过 2 MB");
  const hash = sha256(bytes);
  if (hash !== header(event, "x-sha256").toLowerCase()) return fail(400, "BAD_SHA256", "分段校验失败，请重传");
  const lesson = await ownLesson(id, session, header(event, "x-device"), true, "", true);
  if (typeof lesson === "string") return ownFail(lesson);
  const fileID = await putObject(`${id}/${String(seq).padStart(5, "0")}.mp3`, bytes);
  await pg("POST", SEGMENTS, "on_conflict=lessonId,seq", [{ lessonId: id, seq, sha256: hash, bytes: bytes.length, fileId: fileID }], "resolution=merge-duplicates,return=minimal");
  await updateLesson(id, {}); // 记下最近一次收到分段的时间，没发 finish 的课据此判断 App 是否还在补传
  return json(200, { ok: true });
}

async function signUpload(event: HttpEvent, session: Session, id: string, kind: string) {
  if (kind !== "final" && (kind !== "early" || L.isAdhocId(id))) return fail(400, "BAD_KIND", "kind 只能是 final，课表课另有 early");
  const lesson = await ownLesson(id, session, header(event, "x-device"), false, header(event, "x-diar"), true);
  if (typeof lesson === "string") return ownFail(lesson);
  // 云端已经开始出报告时，晚到的完整录音沿用旧版的补传规则。
  if (!L.acceptsAudio(lesson) || lesson.finish || (kind === "early" && lesson.finalUploadAt)) return json(200, { done: true });
  const now = Date.now();
  const updated = await pg("PATCH", LESSONS,
    `_id=${eq(id)}&stage=in.(recording,empty)&transcript=is.null&finish=is.null&lockedUntil=lt.${now}&updatedAt=${eq(lesson.updatedAt)}&select=_id`,
    { [kind === "early" ? "earlyAt" : "finalUploadAt"]: now, updatedAt: now });
  if (!updated.length) return fail(503, "UPLOAD_BUSY", "正在确认录音，请稍后重试");
  return json(200, { url: await uploadUrl(`${id}/${kind === "final" ? L.AUDIO_FILE : L.EARLY_FILE}`) });
}

/** 本机分人时间线的上传地址：按录音版本（整段 sha256）放在这节课目录里，finish 时只交它的 sha256 和字节数 */
async function signDiarUpload(event: HttpEvent, session: Session, id: string, sha: string) {
  if (!/^[0-9a-f]{64}$/.test(sha)) return fail(400, "BAD_SHA", "需要录音的 sha256");
  const lesson = await ownLesson(id, session, header(event, "x-device"), false, header(event, "x-diar"));
  if (typeof lesson === "string") return ownFail(lesson);
  if (lesson.diar?.mode !== "local" || lesson.transcript) return json(200, { done: true });
  return json(200, { url: await uploadUrl(diarObject(id, sha)) });
}

/**
 * 分块上传地址（0.1.14 起，上课时每 5 分钟一块）。第一块（first=1）查库：认课、认电脑、记 partsAt，App 没回来时云端靠它收尾；
 * 之后的块只验签名令牌、不碰数据库（数据库按「有访问的 5 分钟」计费，每块都查会让它整节课都在计费）。
 * 上一次没传上的原因放在查询参数里（fails、last），访问日志里能查到。
 */
async function signPart(event: HttpEvent, session: Session, id: string, n: number, first: boolean) {
  if (!Number.isInteger(n) || n < 0 || n > 999) return fail(400, "BAD_PART", "块序号无效");
  const device = header(event, "x-device");
  if (first) {
    const lesson = await ownLesson(id, session, device, false, header(event, "x-diar"), true);
    if (typeof lesson === "string") return ownFail(lesson);
    if (!L.acceptsAudio(lesson) || lesson.finish) return json(200, { done: true });
    if (!lesson.partsAt) await pg("PATCH", LESSONS, `_id=${eq(id)}&partsAt=is.null`, { partsAt: Date.now() }, "return=minimal");
  }
  return json(200, { url: await uploadUrl(partName(partDir(id, session.openId, device), n)) });
}

/** 分块课的 finish：核对云端每一块的大小，缺的让 App 补传；齐了马上拼起来转写，缺块超时后暂存，等 App 补齐 */
async function finishParts(id: string, lesson: LessonDoc, finish: NonNullable<LessonDoc["finish"]>, adhoc: Record<string, unknown>, diarPatch: Record<string, unknown> = {}) {
  if (!L.acceptsAudio(lesson) && lesson.stage !== "queued") return json(200, { missing: [] });
  const stored = await listParts(partDir(id, lesson.teacherOpenId, lesson.device ?? ""));
  const missing = L.planParts(finish.parts, new Map([...stored].map(([n, p]) => [n, p.size]))).missing;
  const updated = await pg("PATCH", LESSONS, `_id=${eq(id)}&stage=in.(recording,queued,empty)&transcript=is.null&lockedUntil=lt.${Date.now()}&select=_id`,
    { finish, stage: "queued", error: "", partsAt: lesson.partsAt ?? Date.now(), ...adhoc, ...diarPatch, updatedAt: Date.now() });
  if (!updated.length) return fail(503, "UPLOAD_BUSY", "正在确认录音，请稍后重试");
  if (!missing.length) await processLesson(id, Date.now() + 40_000);
  return json(200, { missing });
}

async function finishLesson(event: HttpEvent, session: Session, id: string) {
  const body = jsonBody(event);
  const audio = body.audio;
  const validAudio = audio && /^[0-9a-f]{64}$/.test(String(audio.sha256)) && Number.isSafeInteger(audio.bytes) && audio.bytes > 0;
  const segments = validAudio && body.segments === undefined ? [] : audio === undefined && Array.isArray(body.segments) ? body.segments : null;
  // 分块清单（0.1.14 起）：audio 这时是整节的校验值
  const parts = body.parts === undefined ? undefined
    : Array.isArray(body.parts) && body.parts.length > 0 && body.parts.length <= 1000 && validAudio &&
      body.parts.every((p: any) => Number.isInteger(p?.n) && p.n >= 0 && p.n <= 999 && Number.isSafeInteger(p?.bytes) && p.bytes > 0) &&
      body.parts.reduce((bytes: number, p: L.FinishPart) => bytes + p.bytes, 0) === audio.bytes &&
      new Set(body.parts.map((p: any) => p.n)).size === body.parts.length
      ? (body.parts as L.FinishPart[]).map((p) => ({ n: p.n, bytes: p.bytes })).sort((a, b) => a.n - b.n) : null;
  const valid =
    segments?.every((s: any) => Number.isInteger(s?.seq) && s.seq >= 0 && /^[0-9a-f]{64}$/.test(String(s.sha256))) &&
    new Set(segments.map((s: any) => s.seq)).size === segments.length &&
    Number.isFinite(Date.parse(body.startedAt)) && Number.isFinite(Date.parse(body.endedAt));
  if (!segments || !valid || parts === null) return fail(400, "BAD_BODY", "需要 startedAt、endedAt 和 segments[{seq, sha256, bytes}] 或 audio{sha256, bytes}（分块时另带 parts[{n, bytes}]）");
  const lesson = await ownLesson(id, session, header(event, "x-device"), !audio, header(event, "x-diar"));
  if (typeof lesson === "string") return ownFail(lesson);
  // 老师点暂停的时段（0.1.9 起的 App 才有），出档案时标成「暂停」
  const pauses = (Array.isArray(body.pauses) ? body.pauses : [])
    .filter((p: any) => Number.isFinite(Date.parse(p?.start)) && Date.parse(p?.end) > Date.parse(p?.start))
    .slice(0, 200)
    .map((p: any) => ({ start: String(p.start), end: String(p.end) }));
  // 麦克风各声道原始音量（0.1.15 起），排查 Windows 阵列麦空声道/反相用
  const m = body.mic && typeof body.mic === "object" ? body.mic : null;
  const mic = m && {
    name: String(m.name ?? "").slice(0, 80), os: String(m.os ?? "").slice(0, 16), rate: Number(m.rate) || 0,
    chDb: (Array.isArray(m.chDb) ? m.chDb : []).slice(0, 16).map(Number).filter(Number.isFinite),
    ...(Number.isFinite(m.corr) ? { corr: m.corr } : {}),
    // 网课（0.1.18 起）：电脑声音平均音量，-120 = 一直没声音（没授权 / 会议不在这台电脑上）；打不开的原因
    ...(Number.isFinite(m.sysDb) ? { sysDb: m.sysDb } : {}),
    ...(m.sysErr ? { sysErr: String(m.sysErr).slice(0, 80) } : {}),
  };
  // 本机分人的收尾结果（与录音一起交）：成功带时间线对象的 sha256 和字节数（对象先经 diar-url 传好），失败带原因
  const d = body.diar && typeof body.diar === "object" ? body.diar : null;
  const diarFinish = lesson.diar?.mode === "local" && audio ? {
    ...lesson.diar, audioSha256: String(audio.sha256),
    timeline: d && /^[0-9a-f]{64}$/.test(String(d.sha256)) && Number.isSafeInteger(d.bytes) && d.bytes > 0 && d.bytes <= 2_000_000
      ? { object: diarObject(id, String(audio.sha256)), sha256: String(d.sha256), bytes: d.bytes } : null,
    appFailed: d?.failed ? (D.APP_FAILURES.includes(String(d.failed)) ? String(d.failed) : "分人程序崩溃或超时") : null,
  } : undefined;
  const diarPatch = diarFinish ? { diar: diarFinish } : {};
  const finish = {
    startedAt: String(body.startedAt), endedAt: String(body.endedAt),
    segments: segments.map((s: any) => ({ seq: s.seq, sha256: String(s.sha256), bytes: Number(s.bytes) || 0 })),
    ...(pauses.length ? { pauses } : {}),
    ...(audio ? { audio: { sha256: String(audio.sha256), bytes: audio.bytes } } : {}),
    ...(parts ? { parts } : {}),
    ...(mic ? { mic } : {}),
  };
  // 随时录制：老师结束时填的主题和类型，起止时间以 App 实际录制为准
  const adhoc = L.isAdhocId(id)
    ? { course: String(body.topic ?? "").trim().slice(0, 30) || "随时录制", kind: body.kind === "meeting" ? "meeting" : "adhoc", startAt: Date.parse(finish.startedAt), endAt: Date.parse(finish.endedAt) }
    : {};
  if (parts) return await finishParts(id, lesson, finish, adhoc, diarPatch);
  if (audio) {
    if (!L.acceptsAudio(lesson) || lesson.finish) return json(200, { missing: [] });
    if (!lesson.finalUploadAt || (await objectSize(`${id}/${L.AUDIO_FILE}`)) !== audio.bytes) {
      return json(200, { missing: [], reupload: true });
    }
    const now = Date.now();
    const updated = await pg("PATCH", LESSONS,
      `_id=${eq(id)}&stage=in.(recording,empty)&transcript=is.null&finish=is.null&lockedUntil=lt.${now}&updatedAt=${eq(lesson.updatedAt)}&select=_id`,
      { finish, stage: "queued", error: "", ...adhoc, ...diarPatch, updatedAt: now });
    if (!updated.length) return fail(503, "UPLOAD_BUSY", "正在确认录音，请稍后重试");
    await processLesson(id, now + 20_000);
    return json(200, { missing: [] });
  }
  const missing = L.missingSeqs(finish.segments, lesson.segments);
  if (L.acceptsAudio(lesson) || lesson.stage === "queued") {
    const now = Date.now();
    const updated = await pg("PATCH", LESSONS, `_id=${eq(id)}&stage=in.(recording,queued,empty)&transcript=is.null&lockedUntil=lt.${now}&select=_id`,
      { finish, stage: "queued", error: "", ...adhoc, updatedAt: now });
    if (!updated.length) return fail(503, "UPLOAD_BUSY", "正在确认录音，请稍后重试");
    if (!missing.length) await processLesson(id, Date.now() + 20_000); // 齐了立刻合并提交转写，失败交给定时器重试
  }
  return json(200, { missing });
}

/**
 * 老师在 App 里删了这节课：还没出报告的不再处理。标成失败且次数用满，定时器不会再捡起来，后台能看到原因。
 * ponytail: 删除恰好撞上正在跑的处理时，那一轮写回的阶段会盖掉这里；极少见，后台看到再手动处理
 */
async function discardLesson(session: Session, id: string) {
  // 合并反馈没有录音，删掉就是整行删掉；单节课不受影响
  if (L.isMergedId(id)) {
    await pg("DELETE", LESSONS, `_id=${eq(id)}&teacherOpenId=${eq(session.openId)}&kind=eq.merged`, undefined, "return=minimal");
    return json(200, { ok: true });
  }
  if (!L.isAdhocId(id)) {
    const guard = await pgRpc("manual_desktop_guard", { p_lesson_id: id, p_discard_owner: session.openId });
    return guard ? fail(409, "UPLOAD_BUSY", "这节课有网页上传的录音，不能在电脑上删除") : json(200, { ok: true });
  }
  await pg("PATCH", LESSONS, `_id=${eq(id)}&teacherOpenId=${eq(session.openId)}&stage=neq.done`,
    { stage: "failed", attempts: L.MAX_ATTEMPTS, error: "老师在 App 里删除了这节课", updatedAt: Date.now() }, "return=minimal");
  return json(200, { ok: true });
}

// 与 manual_guard_merge 同步。已复制和通知时间不影响模型输入。
const mergeInput = (r: LessonDoc) => [r.audioVersion ?? 0, r.teacherOpenId, r.student, r.studentIds ?? null,
  sha256(r.editedSummary ?? r.summary ?? ""), sha256(r.transcript ?? ""), r.kind];

/**
 * 老师选几节课合并一份反馈：最近 7 天、已出报告的课表课和随时录制（课程）；课表课只能是同一个学生，随时录制不限。编号由 App 生成；同一个编号再提交 = 「重新选课程」，覆盖重出。
 * 生成约 15 秒，在这次请求里直接做完；失败的交给定时器重试。单节课的行一个字都不改。
 */
async function saveMerge(event: HttpEvent, session: Session, id: string) {
  const raw = jsonBody(event).lessonIds;
  const ids = [...new Set(Array.isArray(raw) ? raw.map(String) : [])];
  if (ids.length < 2 || ids.length > L.MERGE_MAX || !ids.every((x) => /^rec[A-Za-z0-9]+$/.test(x) || L.isAdhocId(x))) return fail(400, "BAD_BODY", `请选 2–${L.MERGE_MAX} 节课`);
  const rows = await pg<LessonDoc>("GET", LESSONS, `_id=${inList(ids)}&select=_id,teacherOpenId,student,studentIds,course,kind,stage,startAt,endAt,audioVersion,transcript,summary,editedSummary`);
  const { from } = L.lessonWindow(Date.now());
  // 合上的课另一位老师录的也能合（课表上有你）；随时录制只能是自己的
  const mine = await Promise.all(rows.map((r) => r.teacherOpenId === session.openId || listedOn(r, session.scheduleName)));
  if (rows.length !== ids.length || mine.includes(false) || rows.some((r) => r.stage !== "done" || !["lesson", "adhoc"].includes(r.kind ?? "lesson") || r.startAt < from)) {
    return fail(400, "NOT_MERGEABLE", "只能合并最近 7 天已出报告的课，请刷新后重选");
  }
  rows.sort((a, b) => a.startAt - b.startAt);
  // 以规范化后的学生关联 ID 为唯一身份判据：同一学生改名或多人组展示顺序变化时仍可合并；缺 ID 或不同 ID 一律拒绝
  const mergedWho = L.mergeStudent(rows);
  if (!mergedWho) return fail(400, "NOT_MERGEABLE", "课表里的课只能合并同一个学生的（随时录制的不限）");
  const { student, studentIds: mergedStudentIds } = mergedWho;
  // App 等 150 秒：本请求里每次调大模型都在开始后 130 秒内结束，回包赶在 App 超时之前
  const started = Date.now();
  hardStop = Math.min(hardStop, started + 130_000);
  // 原编号只能「同一组课重出」：换课、加课、减课一律新建，家长手里的旧链接不会变成另一组课（另一个学生）的报告
  const conflict = (row: LessonDoc) =>
    row.teacherOpenId !== session.openId || row.kind !== "merged" ? fail(409, "CONFLICT", "编号冲突，请再试一次")
      : !L.sameSources(row.sources ?? [], ids) ? fail(409, "SOURCES_CHANGED", "换了课程，请从要合并的课程点「合并反馈」新建")
        : row.lockedUntil > Date.now() ? fail(409, "BUSY", "这份合并反馈正在生成，请稍等") : null;
  const existing = await getRow<LessonDoc>(LESSONS, id);
  const refused = existing && conflict(existing);
  if (refused) return refused;
  if (existing?.rawReport != null) return fail(409, "CONFLICT", "老师已修改学情报告，保留原稿");
  const last = rows.at(-1)!;
  const now = Date.now();
  // 日期、时间跟最后一节：App 列表里排在它后面，最后一节还在「最近 7 天」里它就一直在
  const row = {
    _id: id, teacherOpenId: session.openId, teacherName: session.name, student, course: last.course, location: "", kind: "merged",
    studentIds: mergedStudentIds.length ? mergedStudentIds : null,
    sourceVersions: Object.fromEntries(rows.map(r => [r._id, mergeInput(r)])),
    sources: rows.map((r) => r._id), startAt: last.startAt, endAt: last.endAt,
    stage: "summarizing", attempts: 0, lockedUntil: 0, error: "", reportRun: null,
  };
  if (existing) {
    // 同一组课重出：旧报告（report）留着，新报告完整写好前家长打开的仍是上一版
    if (!(await pg("PATCH", LESSONS, `_id=${eq(id)}&lockedUntil=lt.${now}&rawReport=is.null&contentRevision=eq.${existing.contentRevision ?? 0}&select=_id`, { ...row, updatedAt: now })).length)
      return fail(409, "BUSY", "这份合并反馈正在生成，请稍等");
  } else {
    try {
      await pg("POST", LESSONS, "", [{ ...row, reportToken: null, createdAt: now, updatedAt: now }], "return=minimal");
    } catch (error) {
      if (!/失败：409 /.test((error as Error).message)) throw error;
      // 同一编号并发新建：先到的那组算数，这一组和它不同就拒绝
      const winner = await getRow<LessonDoc>(LESSONS, id);
      const lost = winner ? conflict(winner) : fail(409, "CONFLICT", "编号冲突，请再试一次");
      if (lost) return lost;
    }
  }
  await processLesson(id, started + 100_000);
  const [done] = await pg<{ stage: Stage; error: string }>("GET", LESSONS, `_id=${eq(id)}&select=stage,error`);
  if (done?.error === "SOURCES_CHANGED") return fail(409, "SOURCES_CHANGED", "源课已变化，请刷新后重新选择");
  if (done?.stage === "failed") return fail(502, "GENERATE_FAILED", "合并反馈生成失败，请稍后查看或重新选择课程");
  return json(200, { ok: true });
}

/** 老师主动打开课后复核才读取。私有源音频签名只发给当前课程的老师。 */
async function reviewAudio(session: Session, id: string) {
  const [doc] = await pg<LessonDoc>("GET", LESSONS, `_id=${eq(id)}&select=_id,teacherOpenId,student,studentIds,kind,stage,finish,startAt,mergedFileId,audioDeletedAt,gapMinutes,device,finalUploadAt,audioSource,audioVersion,audioExpiring`);
  if (!doc || doc.stage === "removed" || doc.kind === "meeting" || (doc.teacherOpenId !== session.openId && !(await listedOn(doc, session.scheduleName)))) return fail(404, "NOT_FOUND", "找不到可复核的课程");
  if (doc.stage === "recording") return fail(409, "RECORDING", "请在结束录制后打开");
  const ttl = () => Math.min(1800, Math.floor((doc.startAt + L.AUDIO_KEEP_MS - Date.now()) / 1000));
  if (doc.audioDeletedAt || doc.audioExpiring || ttl() <= 0) return fail(410, "EXPIRED", "云端原录音已过保留期");
  const sign = async (file: string) => {
    const seconds = ttl();
    if (seconds <= 0) throw new Error("AUDIO_EXPIRED");
    return signedUrl(file, seconds);
  };
  const result = (urls: string[]) => json(200, { urls, audioVersion: doc.audioVersion ?? 0, audioSource: doc.audioSource ?? "app" });
  if (doc.audioSource === "manual" && L.isValidLessonAudioKey(id, doc.mergedFileId))
    return result([await sign(doc.mergedFileId)]);
  if (doc.gapMinutes || !doc.finish) return fail(409, "MISSING", "云端录音有缺段，请核对本机原文件");
  if (L.isValidLessonAudioKey(id, doc.mergedFileId)) return result([await sign(doc.mergedFileId)]);
  if (doc.finish.audio && doc.finalUploadAt && await objectSize(`${id}/${L.AUDIO_FILE}`) === doc.finish.audio.bytes) {
    return result([await sign(`${id}/${L.AUDIO_FILE}`)]);
  }
  if (doc.finish.parts?.length) {
    const dir = partDir(id, doc.teacherOpenId, doc.device ?? ""); // 块在录课老师的目录里（合上的课可能是另一位老师录的）
    const stored = await listParts(dir);
    const plan = L.planParts(doc.finish.parts, new Map([...stored].map(([n, p]) => [n, p.size])));
    if (plan.missing.length) return fail(409, "MISSING", "云端录音有缺块，可改用本机原录音");
    const ordered = plan.use.map(n => partName(dir, n));
    return result(await reviewUrls(ordered, sign));
  }
  const parts = await pg<{ seq: number; fileId: string; sha256: string }>("GET", SEGMENTS, `lessonId=${eq(id)}&select=seq,fileId,sha256&order=seq.asc`);
  const expected = doc.finish?.segments;
  if (!expected?.length || expected.length !== parts.length || parts.some((part, i) => part.seq !== i + 1)
      || [...expected].sort((a, b) => a.seq - b.seq).some((seg, i) => seg.seq !== i + 1 || parts[i].sha256 !== seg.sha256)) {
    return fail(409, "MISSING", "原片段不齐，无法还原整段录音，可改用本机文件");
  }
  return result(await reviewUrls(parts.map(p => p.fileId), sign));
}

async function reviewUrls(files: string[], sign: (file: string) => Promise<string>) {
  const urls: string[] = [];
  for (let i = 0; i < files.length; i += 8) urls.push(...await Promise.all(files.slice(i, i + 8).map(sign)));
  return urls;
}

async function writeSummary(doc: LessonDoc, text: string, base: unknown, requireBase: boolean) {
  if (requireBase && typeof base !== "string") return fail(409, "STALE", "请刷新总结后再改");
  const saved = await pgRpc<boolean>("save_lesson_summary_guarded", {
    p_lesson_id: doc._id, p_text: text, p_expected_audio_version: doc.audioVersion ?? 0,
    p_expected_base: base ?? null, p_require_base: requireBase,
  });
  return saved ? json(200, { ok: true }) : fail(409, "STALE", "总结或录音刚被改过，请刷新后再改");
}

async function ownedPatch(id: string, session: Session, patch: Record<string, unknown>, summaryBase?: unknown, version?: unknown) {
  const lesson = await getRow<LessonDoc>(LESSONS, id);
  // 合上的课：课表上的老师改的、复制的都是同一份总结
  if (!lesson || lesson.stage === "removed" || (lesson.teacherOpenId !== session.openId && !(await listedOn(lesson, session.scheduleName)))) return fail(404, "LESSON_NOT_FOUND", "没有找到这节课的录音");
  // 合上的课两个人可能同时改：App 带了 base 就和后台 saveSummary 一样核对；已装的 App 不带，照旧覆盖
  if (version !== undefined && version !== (lesson.audioVersion ?? 0)) return staleAudio();
  if (typeof patch.editedSummary === "string") return writeSummary(lesson, patch.editedSummary, summaryBase, summaryBase !== undefined);
  const saved = await pg("PATCH", LESSONS, versionGuard(lesson) + "&select=_id", { ...patch, updatedAt: Date.now() });
  if (lesson.audioVersion !== undefined && !saved.length) return staleAudio();
  return json(200, { ok: true });
}

/** reportData 只需要 archive.stats 和 archive.parts，不拉整份几万字的课堂档案 */
type ClockArchiveRow = LessonDoc & { archiveStats?: NonNullable<LessonDoc["archive"]>["stats"] | null; archiveParts?: NonNullable<LessonDoc["archive"]>["parts"] | null };
const withClockArchive = (doc: ClockArchiveRow): LessonDoc =>
  doc.archive !== undefined ? doc : { ...doc, archive: doc.archiveStats || doc.archiveParts ? ({ stats: doc.archiveStats, parts: doc.archiveParts } as LessonDoc["archive"]) : null };

async function getReport(token: string, event: HttpEvent) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return fail(404, "NOT_FOUND", "未找到这份课堂报告");
  // 有报告就给：合并反馈「重新选课程」重出期间（或重出失败），家长手里的链接仍是上一版
  const [raw] = await pg<ClockArchiveRow>("GET", LESSONS, `reportToken=${eq(token)}&report=not.is.null&limit=1&select=student,course,kind,teacherName,startAt,endAt,finish,report,archiveStats:archive->stats,archiveParts:archive->parts,gapMinutes,audioSec,stage,attempts`);
  if (!raw) return fail(404, "NOT_FOUND", "未找到这份课堂报告");
  const doc = withClockArchive(raw);
  // 总结先出（0.1.16）：私信里的链接可能比报告早十几秒，只有草稿时告诉页面「生成中」或「没能生成」，草稿本身不出去
  const state = L.reportState(doc);
  return state === "ready" ? jsonEtag(event, L.reportData(doc)) : json(200, { [state]: true }); // reportData 只带出算好的数字，档案本身（含闲聊）不出后台
}

// ---------- 处理流水线 ----------


export async function chat(messages: Array<{ role: string; content: string }>, jsonMode = false, maxTokens = 4000): Promise<string> {
  const response = await fetch(`${requireEnv("AI_BASE_URL").replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${requireEnv("AI_API_KEY")}`, "content-type": "application/json" },
    body: JSON.stringify({ model: requireEnv("AI_MODEL"), messages, temperature: 0.3, max_tokens: maxTokens, ...(jsonMode ? { response_format: { type: "json_object" } } : {}) }),
    // 分段摘要 + 总结 + 纠错重试加起来可能超过函数的 300 s 硬上限：被硬杀不会记失败次数、会反复付费重跑，所以按剩余时间截止
    signal: AbortSignal.timeout(Math.max(1_000, Math.min(150_000, hardStop - Date.now()))),
  });
  const body = (await response.json().catch(error => {
    if (error instanceof SyntaxError && !response.ok) throw new Error("大模型调用失败：" + response.status);
    throw error;
  })) as { usage?: { completion_tokens_details?: { safety_tokens?: number } }; choices?: Array<{ message?: { content?: string }; finish_reason?: string }>; error?: { message?: string } };
  const content = body.choices?.[0]?.message?.content?.trim();
  if (body.choices?.[0]?.finish_reason === "length") throw new Error("模型输出被截断");
  if (response.ok && !content && (body.usage?.completion_tokens_details?.safety_tokens ?? 0) > 0)
    throw new Error("模型未返回正文（含安全计数）");
  if (!response.ok || !content) throw new Error(`大模型调用失败：${response.status} ${body.error?.message ?? ""}`);
  return content;
}

type Chat = typeof chat;
const STEP_CHAT = "https://api.stepfun.com/step_plan/v1/chat/completions";
/** 剩余时间不够 DeepSeek 跑一步：已完成的进度都已写库，放锁后投一次 tick 交下一次调用续跑，不算失败 */


/** Step Plan 的 step-5（订阅额度）：单次 ≤ 90 s 且离本次调用结束至少留 20 s；非 200、空、被截断（length）都抛错，交回退闸改 DeepSeek */
async function stepChat(messages: Array<{ role: string; content: string }>, jsonMode = false): Promise<string> {
  const response = await fetch(STEP_CHAT, {
    method: "POST",
    headers: { authorization: `Bearer ${requireEnv("STEPFUN_API_KEY")}`, "content-type": "application/json" },
    // max_tokens 含思考；32000 是盲评时的成功配置
    body: JSON.stringify({ model: "step-5", messages, temperature: 0.3, max_tokens: 32000, reasoning_effort: "low", ...(jsonMode ? { response_format: { type: "json_object" } } : {}) }),
    signal: AbortSignal.timeout(Math.max(1_000, Math.min(90_000, hardStop - 20_000 - Date.now()))),
  });
  // 读正文超时要原样抛出（回退闸据此判断是不是本次时间不够），只有正文不是 JSON 才当空
  const body = (await response.json().catch((error) => { if (error?.name === "TimeoutError" || error?.name === "AbortError") throw error; return {}; })) as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }>; error?: { message?: string } };
  const choice = body.choices?.[0], content = choice?.message?.content?.trim();
  if (!response.ok || !content || choice?.finish_reason === "length") throw new Error(`step-5 调用失败：${response.status} ${choice?.finish_reason ?? ""} ${body.error?.message ?? ""}`);
  return content;
}

/**
 * 总结的回退闸：SUMMARY_MODEL=step-5 才试 step-5（没设就和原来一样只用 DeepSeek，不写库）。
 * 这节课没回退过、本次还剩 ≥ 130 s，这一步用 step-5；失败（出错、截断，或输出两次没过校验）→ 当次改 DeepSeek 重做，
 * 并把闸写进课记录（deepseek / mixed），这节课后面几步都直接用 DeepSeek。只是本次时间不够的那一步临时用 DeepSeek，不关闸。
 * 剩余 < 40 s（DeepSeek 也不够）→ NeedMoreTime。
 */
export async function withSummaryModel<T>(doc: Pick<LessonDoc, "_id" | "summaryModel">, run: (c: Chat) => Promise<T>, isolated = false): Promise<T> {
  // 闸只是记录：写库失败只记日志，不能让已成功的 step-5 结果被当成失败再花一次 DeepSeek
  const mark = async (model: NonNullable<LessonDoc["summaryModel"]>) => {
    if (doc.summaryModel === model) return;
    doc.summaryModel = model;
    if (!isolated) await updateLesson(doc._id, { summaryModel: model }).catch((error) => console.error("记总结模型失败", doc._id, error));
  };
  const current = doc.summaryModel;
  if (process.env.SUMMARY_MODEL === "step-5" && current !== "deepseek" && current !== "mixed" && hardStop - Date.now() >= 130_000) {
    let out: T, ok = false;
    try {
      out = await run(stepChat);
      ok = true;
    } catch (error) {
      // 本次剩余时间把 step-5 的超时截短了（截到 hardStop − 20 s）：是时间不够，不是 step-5 不行，不关闸
      const name = (error as Error).name;
      const outOfTime = (name === "TimeoutError" || name === "AbortError") && hardStop - Date.now() < 25_000;
      console.warn(outOfTime ? "step-5 本次时间不够" : "step-5 失败，这节课后面改用 DeepSeek", doc._id, (error as Error).message);
      if (!outOfTime) await mark(current === "step-5" ? "mixed" : "deepseek");
    }
    if (ok) {
      await mark("step-5");
      return out!;
    }
  }
  if (hardStop - Date.now() < 40_000) throw new NeedMoreTime("剩余时间不够，交下一次调用续跑");
  return run(chat);
}

/** 让大模型判断哪个「说话人N」是老师，改成「老师 / 学生」；判断失败就保持原样，不影响出总结 */
export async function withRoles(transcript: string): Promise<string> {
  if (L.speakerStats(transcript).size < 2) return transcript;
  try {
    return L.labelSpeakers(transcript, L.parseTeacher(await chat([{ role: "user", content: L.teacherPrompt(transcript) }], true), transcript));
  } catch (error) {
    console.error("判断老师失败", error);
    return transcript;
  }
}

/**
 * 转写 → 课堂时间档案 → 家长总结 + 学情报告；流水线、后台预览、重建旧报告共用。
 * 长课分段抽档案，校验后结合学习环节原话：A 写总结和报告，B 用 A 的知识点名归章节。
 */
async function generate(meta: L.PromptMeta, transcript: string, prompts: L.Prompts, pauses: Array<[number, number]> = [], c: Chat = chat) {
  const run = new ReportRun();
  const archive = L.applyPauses(await run.extract(transcript, prompts, c), pauses);
  return { archive, ...(await writeReport(meta, archive, prompts, c, [transcript], run)) };
}

export function extractArchive(transcript: string, prompts: L.Prompts, c: Chat = chat, audioSec = 0) {
  return new ReportRun().extract(transcript, prompts, c, audioSec);
}

// 模型失败由具体单元决定是否补发，不能让整批回退。仅会议纪要仍使用 withSummaryModel。
export function reportModel(doc: Pick<LessonDoc, "_id" | "summaryModel">, isolated = false, state: Pick<RunState, "fallback"> = {}): Chat {
  let persisted = Promise.resolve();
  const record = async (provider: "step-5" | "deepseek") => {
    const model = doc.summaryModel && doc.summaryModel !== provider ? "mixed" : provider;
    if (doc.summaryModel === model) return;
    doc.summaryModel = model;
    if (isolated) return;
    // 并发块可能逆序完成，保证最终写入的 mixed 不被较早的单模型记录覆盖。
    persisted = persisted.then(async () => {
      await updateLesson(doc._id, { summaryModel: model });
    }).catch(() => console.warn("记录模型失败"));
    await persisted;
  };
  return async (messages, json, tokens) => {
    if (process.env.SUMMARY_MODEL !== "step-5") return chat(messages, json, tokens);
    if (state.fallback || doc.summaryModel === "deepseek" || doc.summaryModel === "mixed" || remaining() < 130_000) {
      const raw = await chat(messages, json, tokens);
      await record("deepseek");
      return raw;
    }
    try {
      const raw = await stepChat(messages, json);
      await record("step-5");
      return raw;
    } catch (error) {
      if (["TimeoutError","AbortError"].includes((error as Error).name) && remaining() < 25_000) throw new NeedMoreTime();
      state.fallback = true;
      throw error;
    }
  };
}
export const remaining = () => hardStop - Date.now();

export async function writeReport(meta: L.PromptMeta, archive: L.Archive, prompts: L.Prompts, c: Chat, sources: string[], run = new ReportRun()) {
  const out = run.state.draft ??= await run.write(meta, archive, prompts, c, sources);
  return { parentSummary: out.parentSummary, report: await finishReport(out.report, archive, run, c) };
}

/** 第三步：用报告草稿的知识点把学习环节归成章节，拼成完整报告。总结先出时（正式流水线）这一步在总结写库之后单独做 */
async function finishReport(draft: Parameters<typeof L.assembleReport>[0], archive: L.Archive, run: ReportRun, model: Chat) {
  const points = draft.mastery.map((m) => m.name);
  const c = run.model("chapters", model);
  const ask = (retry = "") => c([{ role: "user", content: L.chapterPrompt(archive, points, retry) }], true);
  let raw: string | L.Chapter[];
  try {
    if (!run.state.chapterRepair) {
      const first = await ask();
      const problem = L.chapterProblem(first, archive);
      if (!problem) return L.assembleReport(draft, archive, first);
      run.state.chapterRepair = { problem, chapters: L.buildChapters(first, archive, points) };
    }
    raw = await ask(run.state.chapterRepair.problem + "请重新归组。");
  } catch (error) {
    if (!(error instanceof ReviewRequired)) throw error;
    console.warn("归章请求额度耗尽，由程序修正章节");
    raw = run.state.chapterRepair?.chapters ?? "{}";
  }
  return L.assembleReport(draft, archive, raw);
}

/** 录音开始的时刻：App 上报的 startedAt，没有就用课表时间 */
const recStartOf = (doc: Pick<LessonDoc, "finish" | "startAt">) => Date.parse(doc.finish?.startedAt ?? "") || doc.startAt;
/**
 * finish 里的暂停时段 → 录音里的秒（按「真实时刻 − 开录时刻」换算）。
 * 录音中间断过（崩溃续录、合盖睡眠）时真实时间和录音时间对不上，换算出来会落在讲课上，宁可不标暂停
 */
function pausesOf(doc: Pick<LessonDoc, "finish" | "startAt" | "audioSec">): Array<[number, number]> {
  const pauses = doc.finish?.pauses ?? [];
  const wall = (Date.parse(doc.finish?.endedAt ?? "") - recStartOf(doc)) / 1000;
  if (!pauses.length || doc.audioSec == null || !(Math.abs(wall - doc.audioSec) <= 60)) return [];
  return pauses.map((p) => [(Date.parse(p.start) - recStartOf(doc)) / 1000, (Date.parse(p.end) - recStartOf(doc)) / 1000]);
}
export const metaOf = (doc: Pick<LessonDoc, "student" | "course" | "teacherName" | "startAt" | "endAt" | "kind">): L.PromptMeta => ({
  student: doc.student, course: doc.course, teacher: doc.teacherName, monthDay: L.shMonthDay(doc.startAt),
  fullDate: L.shFullDate(doc.startAt),
  // 抬头的时间行只写真实上课时间：随时录制的是录音时间、没选学生的课不写，都交给 timeRangeOf 判
  timeRange: doc.student ? L.timeRangeOf(doc.startAt, doc.endAt, doc.kind) : undefined,
});

/**
 * 合并反馈：不重新转写、不重抽档案，把各节的档案接起来，只重写总结和报告（约 15 秒）。
 * 档案上线前的旧课没有档案，补抽一次存回那节课（不改它自己的总结和报告）。
 */
async function mergedReport(doc: LessonDoc, prompts: L.Prompts, run: ReportRun) {
  const ids = doc.sources ?? [];
  const rows = ids.length
    // 不按老师筛：saveMerge 已确认每节都是合并老师自己录的或课表上有他（合上的课）
    ? await pg<LessonDoc>("GET", LESSONS, `_id=${inList(ids)}&select=_id,student,studentIds,teacherOpenId,kind,audioVersion,summary,editedSummary,course,teacherName,startAt,endAt,stage,finish,transcript,archive,gapMinutes,audioSec,updatedAt`)
    : [];
  if (rows.length < 2 || rows.length !== ids.length || rows.some((r) => r.stage !== "done" ||
      doc.sourceVersions && JSON.stringify(doc.sourceVersions[r._id]) !== JSON.stringify(mergeInput(r)))) throw new Error("SOURCES_CHANGED");
  rows.sort((a, b) => a.startAt - b.startAt);
  // 档案不能直接用就按源课补抽，源课内部最多同时四块：没有档案、按旧规则抽的（可能把请学生帮忙、报酬记成作业，作业原文会填进家长看的报告），
  // 或出总结后老师改过转写（档案还是按旧转写抽的，删掉的误识别作业还在里面）。
  // 只有原来没档案的写回源课；其余只在本次合并里用，不动已发出的那节课报告（时长、学习占比按它的档案算）
  for (const row of rows.filter(r => !L.archiveUsable(r.archive, r.transcript, prompts.rules))) {
    const had = !!row.archive;
    row.archive = L.applyPauses(await run.extract(row.transcript ?? "", prompts, chat, row.audioSec ?? 0, row._id), pausesOf(row));
    // 写回仅作缓存。源课转写若变动，本次合并作废，等待重新选择。
    if (had) continue;
    const wrote = (await pg("PATCH", LESSONS, `_id=${eq(row._id)}&archive=is.null&updatedAt=eq.${row.updatedAt}&select=_id`, { archive: row.archive })).length > 0;
    if (wrote) continue;
    const [fresh] = await pg<LessonDoc>("GET", LESSONS, `_id=${eq(row._id)}&select=transcript,archive`);
    if (!fresh || fresh.transcript !== row.transcript) throw new Error("SOURCES_CHANGED");
    if (L.archiveUsable(fresh.archive, fresh.transcript, prompts.rules)) row.archive = fresh.archive;
  }
  const archive = L.mergeArchives(rows.map((r) => ({ lessonId: r._id, archive: r.archive!, recStart: recStartOf(r), plan: (r.endAt - r.startAt) / 1000 })));
  const last = rows.at(-1)!;
  const parts = archive.parts!;
  const labels = L.partLabels(parts, true, true);
  const days = [...new Set(parts.map((p) => L.shMonthDay(p.clock0 + p.start * 1000)))];
  const meta: L.PromptMeta = {
    ...metaOf(last),
    student: doc.student, // 最后一节可能是随时录制（没有学生名），用合并时定下的学生
    monthDay: L.shMonthDay(parts.at(-1)!.clock0 + parts.at(-1)!.start * 1000),
    fullDate: days.length > 1 ? days.join("、") : L.shFullDate(parts[0].clock0 + parts[0].start * 1000),
    // 同一天列出各节时段；跨天只写日期，不写时间行
    timeRange: doc.student && days.length === 1 ? labels.map((l) => l.split(" ").at(-1)!).join("、") : undefined,
    merged: {
      labels, days,
      teachers: [...new Set(rows.map((r) => r.teacherName).filter(Boolean))],
    },
  };
  const gapMinutes = rows.reduce((sum, r) => sum + (r.gapMinutes ?? 0), 0);
  const { parentSummary, report } = await writeReport(meta, archive, prompts, chat, rows.map(r => r.transcript ?? ""), run);
  return { parentSummary, archive, report: { ...report, gapMinutes }, gapMinutes };
}

/** 转写 → 结构化会议纪要 + 纯文本；分段规则同 generate */
async function meetingMinutes(meta: { topic: string; monthDay: string }, transcript: string, prompt: string, c: Chat = chat) {
  if (!transcript.trim()) throw new Error("转写为空：录音里没有识别到有效语音");
  const chunks = L.chunkTranscript(transcript);
  const material = chunks.length === 1
    ? transcript
    : (await Promise.all(chunks.map((chunk, index) => c([{ role: "user", content: L.meetingChunkPrompt(chunk, index, chunks.length) }]))))
        .map((notes, index) => `【第 ${index + 1} 段】\n${notes}`)
        .join("\n\n");
  const messages = L.meetingMessages(meta, material, chunks.length > 1, prompt);
  const speakers = L.meetingSpeakers(transcript);
  const raw = await c(messages, true, 8000); // 长会的议题多，4000 token 会把 JSON 截断
  let report: L.MeetingReport;
  try {
    report = L.parseMeetingReport(raw, speakers);
  } catch (error) {
    report = L.parseMeetingReport(await c([...messages, { role: "assistant", content: raw }, { role: "user", content: `上面的输出不符合要求：${(error as Error).message}。请重新只输出符合结构的 JSON。` }], true, 8000), speakers);
  }
  return { report, text: L.meetingText(report, meta.monthDay) };
}

type PromptRow = L.Prompts & { version: number; createdAt: number; createdBy: string };
/** 线上提示词 = 版本号最大的一行；还没在后台保存过时用代码里的默认（版本 0） */
async function livePrompts(): Promise<PromptRow> {
  const [row] = await pg<PromptRow>("GET", PROMPTS, "order=version.desc&limit=1");
  return row ? withMeeting(row) : { ...L.DEFAULT_PROMPTS, version: 0, createdAt: 0, createdBy: "默认" };
}

type StyleRow = { teacherOpenId: string; teacherName: string; parent: string; updatedAt: number; updatedBy: string };
const styleOf = async (openId: string) => (await pg<StyleRow>("GET", STYLES, `teacherOpenId=${eq(openId)}&limit=1`))[0] ?? null;

/** 一节课实际用的提示词 = 线上版本 + 这位老师的总结风格（有的话） */
export async function lessonPrompts(openId: string) {
  const [live, style] = await Promise.all([livePrompts(), styleOf(openId)]);
  return { prompts: L.withStyle(live, style), version: live.version, styleAt: style?.updatedAt ?? null };
}

/** 加「会议纪要」之前保存的版本没有 meeting，用默认补上 */
function withMeeting(row: PromptRow): PromptRow {
  return { ...row, meeting: row.meeting || L.DEFAULT_PROMPTS.meeting };
}

/**
 * 腾讯云的回调把整份转写放在请求体里（一节课 1～4 MB 的表单），CloudBase HTTP 访问服务只收 100 KB 以内的文本请求体，
 * 直接回调 /asr/callback 会被网关拒掉（EXCEED_MAX_PAYLOAD_SIZE）。所以回调先到官网（菁仕官网仓库 src/app/api/asr-callback），
 * 那边丢掉请求体、只把课程编号转到 /asr/callback。官网不通时由录课请求顺带推进和每日定时兜底。
 */
const ASR_CALLBACK_URL = "https://jsjy.asia/api/asr-callback";

/** Storage 里的整段录音 → 腾讯云录音识别（6 小时签名链接），转完经官网中转回调 /asr/callback 接着出总结 */
export async function submitAsr(doc: Pick<LessonDoc, "_id">, fileID: string, uploadId?: string, nonce?: string) {
  // 签名链接拿不到时腾讯还没收到请求：带错误码抛出，兜底路径按「明确拒单」可自动重提，不进人工核对
  const url = await signedUrl(fileID, 6 * 3600).catch((error) => { throw Object.assign(new Error(`录音签名链接失败：${(error as Error).message}`), { code: "SignedUrlFailed" }); });
  const task = await (await asrApi()).CreateRecTask({
    EngineModelType: uploadId ? "16k_zh_en_2.0" : process.env.ASR_ENGINE?.trim() || "16k_zh_en_2.0", ChannelNum: 1, SourceType: 0, Url: url,
    SpeakerDiarization: 1, SpeakerNumber: 0, ResTextFormat: 2, ConvertNumMode: 1,
    CallbackUrl: `${ASR_CALLBACK_URL}?lesson=${encodeURIComponent(doc._id)}` + (uploadId ? `&upload=${uploadId}&nonce=${nonce}` : ""),
  });
  if (!task.Data?.TaskId) throw new Error("腾讯云录音识别任务提交失败");
  return { stage: "transcribing" as const, mergedFileId: fileID, asrTaskId: task.Data.TaskId };
}

// ---------- 本机分人 + 阶跃 Step Plan 转写（服务端开关 LOCAL_DIAR=1；方案见 data/local/step-plan/design.md §3–§4） ----------

/**
 * 本机分人开着：服务端总开关 LOCAL_DIAR=1；LOCAL_DIAR_TEACHERS（飞书 open_id，逗号分隔）有值时只对这几位老师开（发版后先小范围实测）；
 * 且阶跃的调用方式配齐了（没配 = 当作关，走腾讯）
 */
const localDiarOn = (openId: string) => process.env.LOCAL_DIAR === "1" &&
  (process.env.STEP_DIRECT === "1" ? !!process.env.STEPFUN_API_KEY : !!(process.env.STEP_RELAY_URL && process.env.STEP_RELAY_SECRET)) &&
  (!process.env.LOCAL_DIAR_TEACHERS?.trim() || process.env.LOCAL_DIAR_TEACHERS.split(",").map((x) => x.trim()).includes(openId));
const STEP_SSE = "https://api.stepfun.com/step_plan/v1/audio/asr/sse";
const STEP_INPUT = { transcription: { language: "auto", model: "stepaudio-2.5-asr", enable_itn: true, enable_timestamp: true }, format: { type: "mp3" } };
/** 时间线对象：放在这节课的目录里，跟录音一起过期清理；按录音版本区分 */
const diarObject = (id: string, sha: string) => `${id}/diar-${sha.slice(0, 16)}.bin`;

async function getObjectBytes(name: string, maxBytes: number): Promise<Buffer | null> {
  const response = await fetch(`${STORAGE()}/object/authenticated/${BUCKET}/${name}`, { headers: storageAuth() });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`读取时间线失败：${response.status}`);
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  return bytes.length > maxBytes ? null : bytes;
}

/** 读出并核对本节时间线，对到实际拼成的 MP3 上；对不上返回兜底原因 */
async function loadTimeline(doc: LessonDoc): Promise<D.Timeline | D.FallbackReason> {
  const diar = doc.diar!;
  if (!diar.timeline) return diar.appFailed ? (diar.appFailed as D.FallbackReason) : "时间线没传上";
  const bytes = await getObjectBytes(diar.timeline.object, D.TIMELINE_MAX_BYTES);
  if (!bytes || bytes.length !== diar.timeline.bytes || sha256(bytes) !== diar.timeline.sha256) return "时间线没传上";
  let t: D.Timeline;
  try { t = D.parseTimeline(bytes); } catch { return "时间线与录音对不上"; }
  // 分块课逐块核对：时间线里每块的段字节之和 = App 报的块大小（等长的错时间线也拦得住）
  if (doc.finish?.parts && !D.partsMatch(t, doc.finish.parts)) return "时间线与录音对不上";
  const aligned = D.alignTimeline(t, diar.audioBytes ?? 0, diar.usedParts ?? null);
  if (!aligned) return "时间线与录音对不上";
  return aligned.turns.length ? aligned : "时间线为空";
}

/** 兜底课删句用的静音：时间线核对通过时用八轨全静音区间，否则用能可靠换算的暂停（墙钟换成录音秒） */
async function fallbackSilences(doc: LessonDoc): Promise<{ start: number; end: number }[]> {
  if (doc.diar?.timeline && doc.diar.audioBytes) {
    const t = await loadTimeline(doc).catch(() => null);
    if (t && typeof t !== "string") return t.silences;
  }
  return pausesOf(doc).map(([start, end]) => ({ start, end }));
}

/** 本周（北京时间周一起）兜底节数和本机成功节数，发兜底私信时现查一次 */
async function weekCounts(now: number) {
  const rows = await pg<Pick<LessonDoc, "stage" | "diar">>("GET", LESSONS, `createdAt=gte.${D.weekStartShanghai(now)}&diar->>mode=eq.local&select=stage,diar&limit=2000`);
  return {
    fallback: rows.filter((r) => r.diar?.fallback).length,
    local: rows.filter((r) => !r.diar?.fallback && (r.stage === "summarizing" || r.stage === "done")).length,
  };
}

/**
 * 发一次兜底私信，只发给创建者本人（ADMIN_OPEN_IDS 第一个）。收件人在登记时就定死（dm.to），同一 uuid 重发飞书只出一条；50 分钟内没确认送达转「待核对」；
 * 写回时重新读库、只改 dm，不用旧的整份 diar 覆盖别的字段。返回写库后的 diar。
 */
async function sendFallbackDm(id: string): Promise<D.DiarState | null> {
  const read = async () => (await pg<Pick<LessonDoc, "diar">>("GET", LESSONS, `_id=${eq(id)}&select=diar`))[0]?.diar ?? null;
  const diar = await read();
  const dm = diar?.dm;
  if (!diar || !dm || dm.status !== "pending") return diar;
  const mark = async (status: "sent" | "review") => {
    const latest = (await read()) ?? diar;
    const next = { ...latest, dm: { ...latest.dm!, status } };
    await pg("PATCH", LESSONS, `_id=${eq(id)}&diar->dm->>uuid=eq.${encodeURIComponent(dm.uuid)}&diar->dm->>status=eq.pending`, { diar: next }, "return=minimal");
    return next;
  };
  if (!dm.to) return mark("review"); // 没配管理员：不会有人收，直接转待核对，不让它一直挂在待发里
  if (Date.now() - dm.firstAt > 50 * 60_000) {
    // 50 分钟内没确认送达：同一 uuid 再发会变成第二条，转管理员核对（只此一次）
    await notifyAdmins(`兜底私信没能确认送达，请到后台核对。课程编号 ${id}\n${dm.text}`);
    return mark("review");
  }
  try {
    await feishu().sendMessage({ receiveIdType: "open_id", receiveId: dm.to, msgType: "text", content: { text: dm.text }, uuid: dm.uuid });
    return await mark("sent");
  } catch (error) {
    console.error("兜底私信没能确认送达", id, error instanceof Error ? error.message : error);
    return diar;
  }
}

const pendingFallbackDms = (now: number) =>
  pg<{ _id: string }>("GET", LESSONS, `diar->dm->>status=eq.pending&lockedUntil=lt.${now}&select=_id&limit=10`);
async function sendPendingFallbackDms() {
  for (const { _id } of await pendingFallbackDms(Date.now())) await sendFallbackDm(_id);
}

/**
 * 转腾讯兜底：先把原因、待发私信、「腾讯提交中」和录音对象写库，再提交腾讯（可能已收单却没拿到任务号时不自动重提，见 D.stepAction）。
 * 阶段保持 transcribing：不回 queued、不重拼、不重发缺块提醒、不计重试次数。
 */
async function fallbackToTencent(doc: LessonDoc, fileID: string, reason: D.FallbackReason, extra: Partial<LessonDoc> = {}): Promise<Partial<LessonDoc> | null> {
  const now = Date.now();
  let diar: D.DiarState = { ...(doc.diar ?? { mode: "local" }) };
  const first = !diar.fallback;
  if (first) {
    diar = { ...diar, fallback: { reason, at: now } };
    // 服务端开关关掉后转的课是有意为之，不发私信
    if (reason !== "服务端已关") {
      const week = await weekCounts(now).catch(() => ({ fallback: 0, local: 0 }));
      const text = D.fallbackText({ teacher: doc.teacherName, course: doc.course, student: doc.student, monthDay: L.shMonthDay(doc.startAt), reason, weekFallback: week.fallback + 1, weekLocal: week.local, id: doc._id });
      diar.dm = { uuid: `cls-fb-${doc._id}-${randomBytes(4).toString("hex")}`, text, to: adminOpenIds()[0] ?? "", status: "pending", firstAt: now };
    }
  }
  diar = { ...diar, tencentSubmit: "started" };
  // 条件写，写不到 = 别处已兜底 / 已重提 / 阶跃已出结果，本次不提交腾讯。
  // 首次：阶段和本次读到的一致、还没兜底；从阶跃路径来时还要 run 一致。已兜底后重提：只认明确拒单（failed）、还没有任务号的
  const run = doc.diar?.step?.run;
  const cond = first ? `stage=${eq(doc.stage)}&diar->>fallback=is.null${run ? `&diar->step->>run=${eq(run)}` : ""}` : "asrTaskId=is.null&diar->>tencentSubmit=eq.failed";
  const base = { stage: "transcribing" as const, mergedFileId: fileID, asrTaskId: null, ...extra };
  if (!(await pg("PATCH", LESSONS, `_id=${eq(doc._id)}&${cond}`, { ...base, diar, updatedAt: now })).length) return null;
  // processLesson 失败时按 doc.stage 记 failedStage：同步成 transcribing，重试直接重提腾讯，不回 queued 重拼
  Object.assign(doc, base, { diar });
  // 先提交腾讯、写下结果，再发私信：飞书慢不会让函数在提交中途被硬杀（私信已登记，没发成的由 sendPendingFallbackDms 补发）
  let asrTaskId = 0, failure: unknown = null, rejected = false;
  try {
    ({ asrTaskId } = await submitAsr(doc, fileID));
    diar = { ...diar, tencentSubmit: "ok" };
  } catch (error) {
    // 腾讯明确拒单（带错误码）才自动重提；连接断开、超时可能已收单，留「started」交管理员核对，不重复付费
    rejected = typeof (error as { code?: unknown })?.code === "string";
    diar = { ...diar, tencentSubmit: rejected ? "failed" : "started" };
    failure = error;
  }
  const done = failure ? { diar } : { asrTaskId, diar };
  await updateLesson(doc._id, done);
  Object.assign(doc, done);
  diar = (await sendFallbackDm(doc._id)) ?? diar; // 只改 dm 字段，返回库里最新的 diar
  Object.assign(doc, { diar });
  if (failure) {
    if (!rejected) await notifyAdmins(`${doc.teacherName} 的课转腾讯兜底时提交结果不明（可能已收单），请到腾讯云录音识别控制台核对，再到后台这节课页面选「没收单，重新提交」或填原任务号。课程编号 ${doc._id}`);
    throw failure;
  }
  return { ...base, asrTaskId, diar };
}

/**
 * 录音就绪后的转写提交：本机分人课新建一次阶跃识别尝试（run），放锁后投递 stepAsr 事件去识别；其余照旧腾讯。
 * 投递在 processLesson 放锁之后做（stepQueue），这里只写库。
 */
async function submitAudio(doc: LessonDoc, fileID: string, bytes: number, extra: { audioSec: number; gapMinutes: number }, usedParts: number[] | null): Promise<Partial<LessonDoc> | null> {
  const diar = doc.diar;
  if (diar?.mode !== "local") return { ...(await submitAsr(doc, fileID)), ...extra };
  if (!doc.finish) return fallbackToTencent(doc, fileID, "未收到录音收尾信息", extra);
  if (diar.modelReady === false) return fallbackToTencent(doc, fileID, "模型包没下好", extra);
  if (extra.audioSec > D.STEP_MAX_SEC) return fallbackToTencent(doc, fileID, "录音超过 4 小时", extra);
  // 直接改 doc（processLesson 持有同一个对象）：失败时按 doc.stage 记 failedStage
  const withAudio = Object.assign(doc, { diar: { ...diar, audioBytes: bytes, usedParts } });
  const timeline = await loadTimeline(withAudio).catch((error) => { console.error("读取时间线失败", doc._id, error); return "时间线没传上" as const; });
  if (typeof timeline === "string") return fallbackToTencent(withAudio, fileID, timeline, extra);
  if (!D.stepPieces(timeline, bytes)) return fallbackToTencent(withAudio, fileID, "录音切段失败", extra);
  const step: D.StepRun = { run: randomBytes(8).toString("hex"), attempt: 1, startedAt: Date.now() };
  const patch = { stage: "transcribing" as const, mergedFileId: fileID, asrTaskId: null, ...extra, diar: { ...withAudio.diar!, step } };
  await updateLesson(doc._id, patch);
  // 之后任何一步抛错，processLesson 都按 transcribing 记 failedStage：重试走看门狗，不回 queued 重拼
  Object.assign(doc, patch);
  stepQueue.set(doc._id, { run: step.run, delay: 0 });
  return patch;
}

// ---------- 阶跃识别：投递、认领、识别、写结果（三处条件写见 design §4） ----------

/** 本次调用里新建或重投的识别尝试：持租约时记下，放锁后由 flushStepQueue 投递（delay = 事件里先睡几秒） */
const stepQueue = new Map<string, { run: string; delay: number }>();
/** 这次尝试还有效：阶段仍是转写中、没兜底、run 没换 */
const stepCond = (id: string, run: string) => `_id=${eq(id)}&stage=eq.transcribing&diar->>fallback=is.null&diar->step->>run=${eq(run)}`;
const invokeCreds = () => !!(process.env.TENCENTCLOUD_SECRETID && process.env.TENCENTCLOUD_SECRETKEY && process.env.TENCENTCLOUD_SESSIONTOKEN);

/** 异步调用本函数一次。ok = 已投出；failed = 明确没投出（没运行角色凭据、接口返回错误码）；unknown = 超时等，事件可能已投出 */
export async function invokeSelf(context: Record<string, unknown>): Promise<"ok" | "failed" | "unknown"> {
  if (!invokeCreds()) return "failed";
  try {
    const CommonClient = await loadCommonClient();
    const client = new CommonClient("scf.tencentcloudapi.com", "2018-04-16", { region: "ap-shanghai",
      credential: { secretId: process.env.TENCENTCLOUD_SECRETID!, secretKey: process.env.TENCENTCLOUD_SECRETKEY!, token: process.env.TENCENTCLOUD_SESSIONTOKEN! }, profile: { httpProfile: { reqTimeout: 2 } } });
    await client.request("Invoke", { FunctionName: "classroom-api", Namespace: requireEnv("CLOUDBASE_ENV_ID"), InvocationType: "Event", ClientContext: JSON.stringify(context) });
    return "ok";
  } catch (error) {
    console.error("投递失败", context.action, context.lessonId, error instanceof Error ? error.message : error);
    return typeof (error as { code?: unknown })?.code === "string" ? "failed" : "unknown";
  }
}

/** 投一次 tick 给这节课（另起一次完整的函数调用）；投不出去返回 false */
async function dispatchTick(id: string): Promise<boolean> {
  return (await invokeSelf({ action: "tick", lessonId: id })) === "ok";
}

const stepSignature = (id: string, run: string, delay: number, issuedAt: number) =>
  createHmac("sha256", requireEnv("CLOUDBASE_API_KEY")).update(`classroom-step/3/${issuedAt}/${id}/${run}/${delay}`).digest("hex");

/**
 * 放锁后投递本次记下的识别事件。结果未知（超时）不写任何东西，交看门狗（5 分钟未认领重投一次、10 分钟兜底）；
 * 明确失败 → 重新取租约，在这次尝试上记 dispatchFailed，再推进一次：看门狗见到它立刻转腾讯（走 processLesson 的错误处理）。
 */
async function flushStepQueue(id: string) {
  const job = stepQueue.get(id);
  if (!job) return;
  stepQueue.delete(id);
  const issuedAt = Date.now();
  if ((await invokeSelf({ action: "stepAsr", lessonId: id, run: job.run, delay: job.delay, issuedAt, signature: stepSignature(id, job.run, job.delay, issuedAt) })) !== "failed") return;
  if (!(await pg("PATCH", LESSONS, `_id=${eq(id)}&lockedUntil=lt.${Date.now()}`, { lockedUntil: Date.now() + LEASE_MS })).length) return; // 别的实例在处理：交看门狗
  try {
    const doc = await getLesson(id, false);
    const step = doc?.diar?.step;
    if (step?.run === job.run && !step.claimedAt)
      await pg("PATCH", LESSONS, `${stepCond(id, job.run)}&diar->step->>claimedAt=is.null`, { diar: { ...doc!.diar, step: { ...step, dispatchFailed: true } }, updatedAt: Date.now() }, "return=minimal");
  } finally {
    await pg("PATCH", LESSONS, `_id=${eq(id)}`, { lockedUntil: 0 }, "return=minimal");
  }
  await processLesson(id, Date.now() + 40_000);
}

type PieceResult = { words: D.Word[]; out: number; ms: number };

/** 识别一段：默认经官网转发（签名请求，转发读存储的字节范围再传阶跃）；STEP_DIRECT=1 时本函数自己读字节直传阶跃。回包流式喂 sseCollector */
async function stepPiece(url: string, p: D.Piece, signal: AbortSignal): Promise<PieceResult | { error: D.StepError }> {
  const t0 = Date.now();
  try {
    let res: Response;
    if (process.env.STEP_DIRECT === "1") {
      res = await uploadStep(url, p, signal, STEP_SSE, requireEnv("STEPFUN_API_KEY"), STEP_INPUT);
    } else {
      const body = JSON.stringify({ url, start: p.start, end: p.end, ts: Date.now() });
      res = await fetch(requireEnv("STEP_RELAY_URL"), { method: "POST", signal, body,
        headers: { "content-type": "application/json", "accept-encoding": "identity", "x-relay-sig": createHmac("sha256", requireEnv("STEP_RELAY_SECRET")).update(body).digest("hex") } });
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      let type = "upstream";
      try { type = String(JSON.parse(text)?.error?.type ?? type); } catch { /* 不是 JSON 就用默认类型 */ }
      return { error: { status: res.status, type } };
    }
    const collect = D.sseCollector(p.offset, p.sec), decoder = new TextDecoder(), reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      collect.push(decoder.decode(value, { stream: true }));
    }
    collect.push(decoder.decode());
    const r = collect.end();
    return "error" in r ? r : { ...r, ms: Date.now() - t0 };
  } catch (error) {
    return { error: { status: 0, type: signal.aborted ? "超时或已取消" : `网络：${(error as Error).message}`.slice(0, 120) } };
  }
}

type PartialRun = (PieceResult | null)[];
const resumeObject = (id: string) => `${id}/step-resume.gz`;
const resumeLimit = 16 * 1024 * 1024;
const transportError = (e: D.StepError) => e.status >= 500 || e.status === 429 || e.status === 408 ||
  /^(网络：|超时或已取消|storage_)/.test(e.type);

// 校验值同时绑定重试任务、录音、分人时间线、模型与每个字节区间，旧录音的暂存结果不能混用。
function resumeSha(doc: LessonDoc, run: string, pieces: D.Piece[], bytes: Buffer) {
  const d = doc.diar!;
  return createHash("sha256").update(JSON.stringify([doc._id, run, doc.mergedFileId, d.audioSha256, d.timeline?.sha256,
    d.usedParts, STEP_INPUT, pieces.map(p => [p.start, p.end])])).update(bytes).digest("hex");
}

async function resumePieces(doc: LessonDoc, pieces: D.Piece[]): Promise<PartialRun | undefined> {
  const step = doc.diar!.step!;
  if (!step.resumeSha) return;
  const bytes = await getObjectBytes(resumeObject(doc._id), resumeLimit);
  if (!bytes || resumeSha(doc, step.run, pieces, bytes) !== step.resumeSha) return;
  return JSON.parse(gunzipSync(bytes, { maxOutputLength: resumeLimit }).toString()) as PartialRun;
}

/** 临时故障时停止派新段，等在途请求完成。永久错误优先并取消其余请求。 */
async function stepRun(url: string, pieces: D.Piece[], deadline: number, out: PartialRun = Array(pieces.length).fill(null)):
  Promise<PieceResult[] | { error: D.StepError; completed: PartialRun }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(0, deadline - Date.now()));
  let first: D.StepError | null = null;
  const width = process.env.STEP_DIRECT === "1" ? 2 : pieces.length;
  let next = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(width, pieces.length) }, async () => {
      while (next < pieces.length && !first) {
        const i = next++;
        if (out[i]) continue;
        const r = await stepPiece(url, pieces[i], abort.signal);
        if ("error" in r) {
          if (D.stepErrorPermanent(r.error)) { first = r.error; abort.abort(); }
          else first ??= r.error;
        } else out[i] = r;
      }
    }));
    return first ? { error: first, completed: out } : out as PieceResult[];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * stepAsr 事件：认领这次尝试（条件写 claimedAt），识别、验收、接缝换切点，条件写结果。
 * 事件可能重复、晚到（看门狗重投、R2 已建、已兜底）：认领写不到就退出。认领后被硬杀 → 看门狗 6 分钟后兜底。
 */
async function stepAsr(id: string, run: string, delay: number) {
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay * 1000));
  const current = (d?: LessonDoc) => !!d && d.stage === "transcribing" && !d.diar?.fallback && d.diar?.step?.run === run && !d.diar.step.claimedAt;
  let doc = await getLesson(id, false);
  for (let i = 0; i < 12 && current(doc) && doc!.lockedUntil >= Date.now(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    doc = await getLesson(id, false);
  }
  if (!current(doc)) return { ok: true, skipped: true };
  if (!(await pg("PATCH", LESSONS, `_id=${eq(id)}&lockedUntil=lt.${Date.now()}`, { lockedUntil: Date.now() + LEASE_MS })).length) return { ok: true, skipped: true };
  let next: Partial<LessonDoc> | null = null, mine = "";
  try {
    doc = (await getLesson(id))!;
    if (!current(doc)) return { ok: true, skipped: true };
    const claimedAt = Date.now();
    const step = { ...doc.diar!.step!, claimedAt };
    if (!(await pg("PATCH", LESSONS, `${stepCond(id, run)}&diar->step->>claimedAt=is.null`, { diar: { ...doc.diar, step }, updatedAt: claimedAt })).length) return { ok: true, skipped: true };
    doc.diar = { ...doc.diar!, step };
    mine = `${stepCond(id, run)}&diar->step->>claimedAt=eq.${claimedAt}`;
    next = await stepRecognize(doc, mine);
  } catch (error) {
    // 认领后抛错（签名链接、读时间线、写库瞬断）：按临时错误处理（第 1 次 → 建第 2 次；第 2 次 → 转腾讯）；
    // 结果已写库后才抛的，mine 条件（阶段仍是转写中）写不到，不会误建。这里再失败就交看门狗（6 分钟后转腾讯）
    console.error("阶跃识别出错", id, error);
    if (mine && doc) await stepFailed(doc, mine, { status: 0, type: `内部：${(error as Error).message}`.slice(0, 120) }).catch((e) => console.error("阶跃出错后处理失败，交看门狗", id, e));
  } finally {
    await pg("PATCH", LESSONS, `_id=${eq(id)}`, { lockedUntil: 0 }, "return=minimal");
  }
  if (next?.stage === "summarizing") await dispatchTick(id);
  if (doc?.diar?.step?.resumeSha && next) await removeObjects([resumeObject(id)]);
  await flushStepQueue(id); // 临时错误新建的第 2 次尝试
  return { ok: true };
}

/** 认领后的识别。mine = 只认本次认领者的条件；返回写入的字段，null = 已建第 2 次尝试或写不到（别处已处理） */
async function stepRecognize(doc: LessonDoc, mine: string): Promise<Partial<LessonDoc> | null> {
  const fileID = doc.mergedFileId!, step = doc.diar!.step!;
  if (!localDiarOn(doc.teacherOpenId)) return fallbackToTencent(doc, fileID, "服务端已关");
  const timeline = await loadTimeline(doc);
  if (typeof timeline === "string") return fallbackToTencent(doc, fileID, timeline);
  const audioSec = doc.audioSec ?? 0, target = step.target ?? D.PIECE_TARGET;
  const pieces = D.stepPieces(timeline, doc.diar!.audioBytes ?? 0, target);
  if (!pieces) return fallbackToTencent(doc, fileID, "录音切段失败");
  const deadline = hardStop - 15_000, url = await signedUrl(fileID, 3600);
  const saved = await resumePieces(doc, pieces);
  const first = await stepRun(url, pieces, deadline, saved);
  if ("error" in first) return stepFailed(doc, mine, first.error, { pieces, completed: first.completed });
  let transcript = D.stepTranscript(timeline, audioSec, pieces, first);
  if (transcript === null) return stepFailed(doc, mine, { status: 0, type: "验收不过" }); // "" = 验收过了、确实没人说话（下面按空录音处理）
  let used = { pieces, results: first, rerun: new Set<number>() };
  // 接缝切在说话上：时间够就按第一遍逐字的空档换切点、只重跑一侧；重跑出错或两道验收不过都用第一遍（已通过验收）
  const seams = D.seamsInSpeech(pieces, first);
  const re = seams.length && deadline - Date.now() >= Math.max(...first.map((r) => r.ms)) * 1.5 + 30_000 ? D.reseam(pieces, first, seams, target) : null;
  if (re) {
    const todo = re.results.flatMap((r, i) => (r ? [] : [i]));
    const again = await stepRun(url, todo.map((i) => re.pieces[i]), deadline);
    const results = "error" in again ? null : re.results.map((r, i) => (r ? { ...first[i], words: r.words } : again[todo.indexOf(i)]));
    const better = results && D.stepTranscript(timeline, audioSec, re.pieces, results);
    if (better) { transcript = better; used = { pieces: re.pieces, results: results!, rerun: new Set(todo) }; }
    else console.warn("换切点重跑没用上，用第一遍", doc._id, "error" in again ? again.error : "验收不过");
  }
  const still = new Set(D.seamsInSpeech(used.pieces, used.results));
  const r1 = (x: number) => Math.round(x * 10) / 10, r2 = (x: number) => Math.round(x * 100) / 100;
  const record: D.StepRun = {
    ...step, resumeSha: undefined,
    pieces: used.pieces.map((p, i) => ({ bytes: [p.start, p.end], cut: p.cut, quiet: r1(p.quiet), speech: r1(D.speechIn(timeline, p.offset, p.offset + p.sec)), out: used.results[i].out, ms: used.results[i].ms, rerun: used.rerun.has(i) })),
    // 没有短字的一侧是 Infinity，存成 null
    seams: D.seamGaps(used.pieces, used.results).map((g, k) => ({ head: r2(g.head), tail: r2(g.tail), still: still.has(k + 1) })),
  };
  const patch: Partial<LessonDoc> = {
    // ""：验收过了但整理后没有一个字（时间线说话不到 10 秒，否则验收不过）——不管录音多长都按没录到，不进注定失败的总结
    stage: L.isEmptyRecording(audioSec, transcript, doc.kind) ? "empty" : "summarizing", transcript,
    diar: { ...doc.diar!, step: record, naming: String(timeline.header.naming ?? "") || null },
  };
  try {
    if (!(await pg("PATCH", LESSONS, mine, { ...patch, updatedAt: Date.now() })).length) return null;
  } catch {
    return stepFailed(doc, mine, { status: 0, type: "网络：写入转写失败" }, { pieces, completed: first });
  }
  // 复盘投递、删分块是附带的：出错只记日志，不能让已写库的课拿不到 tick
  await afterTranscript(doc, patch).catch((error) => console.error("转写入库后的收尾失败", doc._id, error));
  return patch;
}

/**
 * 识别失败：不会自己好的错误转腾讯；临时错误第 1 次 → 条件写第 2 次尝试，放锁后投；第 2 次 → 转腾讯。
 * 网络故障沿用原分段和已完成结果，识别质量问题仍按原策略切短。
 */
async function stepFailed(doc: LessonDoc, mine: string, error: D.StepError, partial?: { pieces: D.Piece[]; completed: PartialRun }): Promise<Partial<LessonDoc> | null> {
  console.warn("阶跃识别失败", doc._id, error);
  const step = doc.diar!.step!;
  if (D.stepErrorPermanent(error)) return fallbackToTencent(doc, doc.mergedFileId!, /risk/i.test(error.type) ? "阶跃内容拦截" : "阶跃额度或鉴权");
  if (step.attempt === 2) return fallbackToTencent(doc, doc.mergedFileId!, "阶跃识别失败");
  // 整段替换：不带第 1 次的 claimedAt / nudgedAt，否则第 2 次的认领条件对不上
  const keepRanges = transportError(error);
  const r2: D.StepRun = { run: randomBytes(8).toString("hex"), attempt: 2, startedAt: Date.now(), target: keepRanges ? step.target ?? D.PIECE_TARGET : D.RETRY_TARGET };
  if (keepRanges && partial?.completed.some(Boolean)) {
    // 只在需要跨调用重试时写一次。存储故障时仍能按原策略重试，不丢课。
    try {
      const raw = Buffer.from(JSON.stringify(partial.completed));
      if (raw.length <= resumeLimit) {
        const bytes = gzipSync(raw, { level: 1 });
        await putObject(resumeObject(doc._id), bytes, "application/octet-stream", AbortSignal.timeout(5000));
        r2.resumeSha = resumeSha(doc, r2.run, partial.pieces, bytes);
      }
    } catch (e) { console.warn("暂存阶跃分段失败", doc._id, e); }
  }
  if ((await pg("PATCH", LESSONS, mine, { diar: { ...doc.diar, step: r2 }, updatedAt: Date.now() })).length) stepQueue.set(doc._id, { run: r2.run, delay: 10 + randomBytes(1)[0] % 21 });
  return null;
}

/** 转写入库后：投递复盘；分段和计划下课时传的 early.mp3、分块只在重新合并时有用，删掉，云端只留转写用的那份（失败重试从 summarizing 起步） */
async function afterTranscript(doc: LessonDoc, patch: Partial<LessonDoc>) {
  if (doc.kind !== "meeting" && doc.kind !== "merged" && patch.stage !== "empty") await sendReview(doc._id);
  const early = `${doc._id}/${L.EARLY_FILE}`;
  const unusedEarly = doc.earlyAt && (patch.mergedFileId ?? doc.mergedFileId) !== early ? [early] : [];
  // 缺清单或缺块时，晚到的块可能没进 merged.mp3，留到录音过期。
  const parts = doc.finish && !doc.gapMinutes ? await partFiles(doc) : [];
  await removeObjects([...Object.values(doc.segments ?? {}).map((s) => s.fileId), ...unusedEarly, ...parts]);
}

/** 执行一步，返回要写回的字段；null = 外部还没好（转写进行中），本轮结束 */
class GenerationConflict extends Error {}

async function saveGeneration(doc: LessonDoc, patch: Partial<LessonDoc>) {
  const guard = versionGuard(doc) + "&lockedUntil=eq." + doc.lockedUntil + "&activeManualUploadId=is.null" +
    "&contentRevision=eq." + (doc.contentRevision ?? 0) + "&rawReport=is.null&select=contentRevision";
  const [saved] = await pg("PATCH", LESSONS, guard, { ...patch, updatedAt: Date.now() });
  if (!saved) throw new GenerationConflict();
  Object.assign(doc, patch, { contentRevision: saved.contentRevision });
}

function generationRun(doc: LessonDoc, prompts: L.Prompts) {
  const key = L.archiveSrc(JSON.stringify([L.ARCHIVE_RULES, doc.audioVersion, doc.sourceVersions,
    doc.transcript, doc.finish?.pauses, prompts.rules, doc.kind === "merged" ? prompts : undefined]));
  return new ReportRun(key, doc.reportRun, reportRun => saveGeneration(doc, { reportRun }), remaining);
}

async function runStep(doc: LessonDoc, step: L.Step): Promise<Partial<LessonDoc> | null> {
  if (step.action === "retry") {
    // 只有管理员重试会将失败次数归零。领取租约后刷新额度，清理旧报错，保留同版已验收的块和草稿。
    if (doc.attempts === 0 && doc.reportRun) {
      const { issues: _issues, writingRetry: _retry, ...rest } = doc.reportRun;
      return { stage: step.stage, reportRun: { ...rest, tries: {} } };
    }
    return { stage: step.stage };
  }
  if (step.action === "incomplete") return { stage: "empty", error: doc.finish ? "录音分段未传齐" : "未收到录音结束清单" };
  if (step.action === "direct") {
    const name = `${doc._id}/${L.AUDIO_FILE}`;
    const bytes = await objectSize(name);
    if (!bytes || bytes !== step.bytes) throw new Error("未找到与结束清单大小一致的录音");
    return submitAudio(doc, name, bytes, { gapMinutes: 0, audioSec: Math.round(bytes / L.AUDIO_BYTES_PER_SEC) }, null);
  }
  if (step.action === "parts") {
    const stored = await listParts(partDir(doc._id, doc.teacherOpenId, doc.device ?? ""));
    const now = Date.now();
    if (!doc.finish) {
      // App 没回来：最后一块传上来还不到 2 小时的（随时录制可能还在录、还在补传），接着等
      const newest = Math.max(0, ...[...stored.values()].map((p) => p.at));
      if (now < newest + L.PARTS_GRACE_MS) return null;
    }
    const sizes = new Map([...stored].map(([n, p]) => [n, p.size]));
    const plan = L.planParts(doc.finish?.parts, sizes);
    if (!doc.finish?.audio || !plan.use.length) {
      if (doc.finish && now < Date.parse(doc.finish.endedAt) + L.PARTS_GRACE_MS) return null;
      const reason = plan.missing.length ? `有 ${plan.missing.length} 块录音未传齐` : "未收到录音结束清单";
      const name = [doc.course, doc.student].filter(Boolean).join(" · ");
      await notifyAdmins(`${doc.teacherName} 的 ${name}（${L.shMonthDay(doc.startAt)}）${reason}，暂不生成总结。请让老师在原电脑联网打开菁仕课堂，补齐后自动处理。课程编号 ${doc._id}`);
      // empty 且无转写：停止定时重试，原设备仍可补传，不占用转写任务。
      return { stage: "empty", error: reason };
    }
    const fileID = `${doc._id}/${L.AUDIO_FILE}`;
    const dir = partDir(doc._id, doc.teacherOpenId, doc.device ?? "");
    const bytes = await concatObjects(fileID, plan.use.map(n => partName(dir, n)), "audio/mpeg", doc.finish.audio.sha256);
    return submitAudio(doc, fileID, bytes, { gapMinutes: 0, audioSec: Math.round(bytes / L.AUDIO_BYTES_PER_SEC) }, plan.use);
  }
  if (step.action === "merge") {
    if (!step.seqs.length) return { stage: "empty", audioSec: 0 }; // 一段都没收到：不算录制
    // MP3 帧可直接按字节拼接，不需要 ffmpeg
    const fileID = `${doc._id}/${L.AUDIO_FILE}`;
    const bytes = await concatObjects(fileID, step.seqs.map((seq) => doc.segments[String(seq)].fileId));
    const audioSec = Math.round(bytes / L.AUDIO_BYTES_PER_SEC);
    // 旧逐段上传只有旧客户端会走：一律腾讯（不算兜底、不发私信）
    return { ...(await submitAsr(doc, fileID)), gapMinutes: 0, audioSec, ...(doc.diar?.mode === "local" ? { diar: { ...doc.diar, mode: "tencent" as const } } : {}) };
  }
  if (step.action === "poll") {
    const act = D.stepAction(doc.diar, Date.now(), !!doc.asrTaskId, invokeCreds());
    // review：腾讯可能已收单却没拿到任务号，不自动重复付费提交，管理页「腾讯提交待核对」；wait：阶跃识别还在投递或进行中
    if (act.do === "review" || act.do === "wait") return null;
    if (act.do === "fallback") return await fallbackToTencent(doc, doc.mergedFileId!, act.reason);
    if (act.do === "nudge") {
      // 5 分钟没人认领：条件写 nudgedAt 抢到才重投同一个 run（放锁后投），抢不到就是别处已重投或已认领
      const step = doc.diar!.step!;
      const nudged = await pg("PATCH", LESSONS, `${stepCond(doc._id, step.run)}&diar->step->>claimedAt=is.null&diar->step->>nudgedAt=is.null`, { diar: { ...doc.diar, step: { ...step, nudgedAt: Date.now() } }, updatedAt: Date.now() });
      if (nudged.length) stepQueue.set(doc._id, { run: step.run, delay: 0 });
      return null;
    }
    if (doc.diar?.fallback && !doc.asrTaskId) return await fallbackToTencent(doc, doc.mergedFileId!, doc.diar.fallback.reason); // 上次腾讯提交抛错：重提，不回 queued
    if (!doc.asrTaskId) return { stage: "queued" };
    const status = await (await asrApi()).DescribeTaskStatus({ TaskId: doc.asrTaskId });
    const data = status.Data;
    if (data?.Status === 3) {
      if (doc.diar?.fallback) {
        // 兜底课：清掉腾讯任务号、保持 transcribing，重试时直接重提腾讯，不回 queued 重拼
        await updateLesson(doc._id, { asrTaskId: null, diar: { ...doc.diar, tencentSubmit: "failed" } });
        throw new Error(`腾讯云录音识别失败：${data.ErrorMsg ?? ""}`);
      }
      doc.stage = doc.finish ? "queued" : "recording"; // 没有 finish 的课也要重新提交已有的录音
      throw new Error(`腾讯云录音识别失败：${data.ErrorMsg ?? ""}`);
    }
    if (data?.Status !== 2) return null;
    // 本机分人失败转腾讯的课：截整秒前按句整理（口水词、单字应答、同人合段），删落在长静音里的整句；其余课不动
    const detail = doc.diar?.fallback && data.ResultDetail?.length ? D.cleanTencent(data.ResultDetail, await fallbackSilences(doc)) : data.ResultDetail;
    const transcript = L.formatTranscript(detail, detail === data.ResultDetail ? data.Result ?? "" : "");
    // 无清单时的零星语句不落库，保留原设备补传资格，避免沿用这次兜底的任务。
    if (doc.partsAt && !doc.finish && L.spokenChars(transcript) < L.EMPTY_MAX_CHARS) {
      const diar = doc.diar && { mode: doc.diar.mode, modelReady: doc.diar.modelReady };
      return { stage: "empty", asrTaskId: null, diar };
    }
    if (L.isEmptyRecording(doc.audioSec ?? 0, transcript, doc.kind)) return { stage: "empty", transcript };
    return { stage: "summarizing", transcript: doc.kind === "meeting" ? transcript : await withRoles(transcript) };
  }
  if (step.action === "summarize" && doc.kind === "meeting") {
    const prompts = await livePrompts();
    const { report, text } = await withSummaryModel(doc, (c) => meetingMinutes({ topic: doc.course, monthDay: L.shMonthDay(doc.startAt) }, doc.transcript ?? "", prompts.meeting, c));
    return { stage: "done", summary: text, report, reportToken: randomBytes(24).toString("base64url"), promptVersion: prompts.version, error: "" };
  }
  if (step.action === "summarize" && doc.kind === "merged") {
    const { prompts, version, styleAt } = await lessonPrompts(doc.teacherOpenId);
    const { parentSummary, report, archive, gapMinutes } = await mergedReport(doc, prompts, generationRun(doc, prompts));
    return { stage: "done", summary: parentSummary, report, archive, gapMinutes, reportRun: null, summaryChecked: true,
      ...(!doc.editedSummary && doc.summary !== parentSummary ? { copied: false } : {}),
      reportToken: doc.reportToken || randomBytes(24).toString("base64url"), promptVersion: version, styleAt, error: "" };
  }
  if (step.action === "summarize") {
    if (doc.rawReport != null) throw new GenerationConflict();
    const source = doc.transcript ?? "";
    let model: Chat;
    let { archive, report } = doc;
    let run: ReportRun;
    // 已对老师开放的正文是发布边界。旧版草稿只补章节，禁止因提取规则升级而重写。
    if (report?.draft && archive && doc.summary && doc.summaryChecked) {
      run = new ReportRun(doc.reportRun?.key ?? L.archiveSrc(source), doc.reportRun,
        reportRun => saveGeneration(doc, { reportRun }), remaining);
      model = reportModel(doc, false, run.state);
    } else {
      const { prompts, version, styleAt } = await lessonPrompts(doc.teacherOpenId);
      run = generationRun(doc, prompts);
      model = reportModel(doc, false, run.state);
      if (!archive || !L.archiveUsable(archive, source, prompts.rules)) {
        archive = L.applyPauses(await run.extract(source, prompts, model, doc.audioSec ?? 0), pausesOf(doc));
        run.state.blocks = {};
        await saveGeneration(doc, { archive, reportRun: run.state });
      }
      if (!L.learnSegments(archive).length) return { stage: "empty", reportRun: null, error: "没有可用于生成课堂总结的学习环节" };
      const out = await run.write(metaOf(doc), archive, prompts, model, [source]);
      report = { ...out.report, draft: true, homework: "", next: "" };
      await saveGeneration(doc, {
        summary: out.parentSummary, archive, report, summaryChecked: true, reportRun: run.state,
        reportToken: doc.reportToken || randomBytes(24).toString("base64url"), promptVersion: version, styleAt, error: "",
      });
    }
    await sendNotice(doc);
    const { draft: _draft, ...draft } = report as L.ClassReport & { draft?: true };
    return { stage: "done", reportRun: null, report: { ...(await finishReport(draft, archive, run, model)), gapMinutes: doc.gapMinutes ?? 0 }, error: "" };
  }
  return null;
}

async function notifyTeacher(doc: LessonDoc, text: string) {
  for (const receiveId of [doc.teacherOpenId, ...((await coTeacherIds(doc))?.ids ?? [])]) {
    try {
      await feishu().sendMessage({ receiveIdType: "open_id", receiveId, msgType: "text", content: { text } });
    } catch (error) {
      console.error("飞书通知失败", doc._id, error);
    }
  }
}

/**
 * 合上的课：课上列出的其他老师的飞书账号（课表名 → 「老师信息」，对不上再按姓名 / 课表名唯一认，口径同登录）。只有一位老师时不读老师表。
 * missing = 老师信息里没有飞书账号的；null = 课表或老师表没读到（≠ 只有一位老师），调用方别把它当成定好的名单
 */
async function coTeacherIds(doc: Pick<LessonDoc, "_id" | "kind" | "teacherOpenId" | "student" | "studentIds">): Promise<{ ids: string[]; missing: string[] } | null> {
  if ((doc.kind ?? "lesson") !== "lesson") return { ids: [], missing: [] };
  try {
    const record = await feishu().getRecord({ ...schedule(), recordId: doc._id });
    const current = record && L.parseScheduleRecord(record);
    if (!current || current.cancelled || !L.sameStudent(doc, current.studentIds)) return { ids: [], missing: [] };
    const names = current.teachers;
    if (names.length < 2) return { ids: [], missing: [] };
    const teachers = (await feishu().listAllRecords(teacherTableOf())).map(parseTeacher);
    const ids = names.map((name) => (teachers.find((t) => t.scheduleName === name) ?? L.teacherByName(teachers, name))?.openId ?? null);
    return {
      ids: [...new Set(ids.filter((id): id is string => Boolean(id) && id !== doc.teacherOpenId))],
      missing: names.filter((_, i) => !ids[i]),
    };
  } catch (error) {
    console.error("读合上的课的老师失败", doc._id, error instanceof Error ? error.message : error);
    return null;
  }
}

/** 没有飞书账号的老师告诉管理员：只在定下收件名单的那一次（条件写入赢了）发，兜底重发、失败通知都不再发 */
const tellMissingAccounts = (doc: Pick<LessonDoc, "_id" | "course" | "student" | "startAt">, missing: string[]) => missing.length
  ? notifyAdmins(`${missing.join("、")} 在「老师信息」里没有飞书账号，「${[doc.course, doc.student].filter(Boolean).join(" · ")}」（${L.shMonthDay(doc.startAt)}）的课堂通知没能发给他们。课程编号 ${doc._id}`)
  : undefined;

/**
 * 总结私信（每节一条）：第一次发送前把正文和 uuid 写库，之后的重发都用这一份（飞书同 uuid 1 小时内只出一条）。
 * 没确认送达的只在第一次发送后 50 分钟内重发，之后转管理员核对（见 L.noticeAction）。发不出去不影响出报告；没送达的由兜底（pendingNotices）补。
 */
export async function sendNotice(doc: LessonDoc) {
  const version = doc.audioVersion ?? 0;
  const guard = `_id=${eq(doc._id)}&audioVersion=eq.${version}` + (doc.stage === "done" ? "&stage=eq.done" : "&summaryChecked=eq.true") +
    (doc.contentRevision == null ? "" : "&contentRevision=eq." + doc.contentRevision);
  const fresh = async () => {
    if (doc.audioVersion === undefined) return true;
    const [current] = await pg("GET", LESSONS, guard + "&select=audioVersion,notifiedAt");
    return current?.audioVersion === version && !current.notifiedAt;
  };
  if (doc.stage !== "done" && !doc.summaryChecked) return;
  const action = L.noticeAction(doc, Date.now());
  if (action === "none" || !(doc.editedSummary || doc.summary)) return;
  if (action === "give-up") {
    // 转人工：管理员这条确认发出去了才算结束；没发出去留空，下一次兜底接着发（管理员可能收到两次，不会漏）
    if (!await fresh()) return;
    const told = await notifyAdmins(`${doc.teacherName} 的「${[doc.course, doc.student].filter(Boolean).join(" · ")}」（${L.shMonthDay(doc.startAt)}）总结私信发了没能确认送达，请确认${doc.notify?.to === null || doc.notify?.to?.length ? "课上各位老师" : "老师"}是否收到。课程编号 ${doc._id}`);
    if (told) {
      doc.notifiedAt = Date.now();
      await pg("PATCH", LESSONS, guard + "&select=_id", { updatedAt: Date.now(), notifiedAt: doc.notifiedAt, notify: { ...doc.notify!, review: doc.notifiedAt } });
    }
    return;
  }
  if (!doc.notify) {
    // 条件写入：两个兜底同时首发时只有一个写成，另一个读出已落库的那份，两边同一个 uuid 和正文；合上的课其他老师（to）也在这时定下。
    // 课表没读到：录课老师照常发，名单记成待定（to: null），下一轮兜底再补
    const co = doc.audioSource === "manual" ? { ids: [], missing: [] } : await coTeacherIds(doc);
    const mine = { uuid: `cls-${doc._id}-${randomBytes(4).toString("hex")}`, text: L.noticeText(doc, doc.audioSource === "manual" ? adminUrl() : requireEnv("REPORT_BASE_URL")), firstAt: Date.now(), ...(!co ? { to: null } : co.ids.length ? { to: co.ids } : {}) };
    const won = await pg("PATCH", LESSONS, `${guard}&notify=is.null`, { notify: mine, updatedAt: Date.now() });
    if (!won.length && doc.audioVersion !== undefined) return;
    if (won.length && co) await tellMissingAccounts(doc, co.missing);
    const row = won.length ? undefined : (await pg<LessonDoc>("GET", LESSONS, `_id=${eq(doc._id)}&select=notify,notifiedAt,audioVersion`))[0];
    if (!won.length && (!row?.notify || row.notifiedAt || (row.audioVersion ?? 0) !== version)) return;
    doc.notify = won.length ? mine : row!.notify!;
  } else if (doc.notify.to === null) {
    // 上一轮名单没读到：补上。同 uuid 条件写入，两个兜底同时补只有一个写成（也只有它提醒管理员），另一个读已落库的名单
    const co = doc.audioSource === "manual" ? { ids: [], missing: [] } : await coTeacherIds(doc);
    if (co) {
      const mine = { ...doc.notify, to: co.ids };
      const won = await pg("PATCH", LESSONS, `${guard}&notify->>uuid=eq.${encodeURIComponent(doc.notify.uuid)}&notify->>to=is.null`, { notify: mine, updatedAt: Date.now() });
      if (!won.length && doc.audioVersion !== undefined) return;
      if (won.length) await tellMissingAccounts(doc, co.missing);
      const row = won.length ? undefined : (await pg<LessonDoc>("GET", LESSONS, `_id=${eq(doc._id)}&select=notify,notifiedAt,audioVersion`))[0];
      if (!won.length && (!row?.notify || row.notifiedAt || (row.audioVersion ?? 0) !== version)) return;
      doc.notify = won.length ? mine : row!.notify!;
    }
  }
  // 每人一个 uuid（同 uuid 只出一条）：重发时已送达的人不会收到第二条；全部送达才算发完
  const { uuid, text } = doc.notify, to = doc.notify.to ?? [];
  try {
    if (!await fresh()) return;
    const sent = await Promise.allSettled([doc.teacherOpenId, ...to].map((receiveId, i) =>
      feishu().sendMessage({ receiveIdType: "open_id", receiveId, msgType: "text", content: { text }, uuid: i ? `${uuid}-${i}` : uuid })));
    const failed = sent.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
    if (doc.notify.to === null) return; // 名单还没补上：不算送达，下一轮兜底接着补
    doc.notifiedAt = Date.now();
    await pg("PATCH", LESSONS, guard + "&select=_id", { updatedAt: Date.now(), notifiedAt: doc.notifiedAt });
  } catch (error) {
    console.error("总结私信没能确认送达", doc._id, error instanceof Error ? error.message : error);
  }
}

/** 有总结、私信还没送达的课（done 和学情终局失败）：兜底补发，只看 24 小时内的，一次最多 5 节 */
function pendingNotices(now: number) {
  const terminal = `and(stage.eq.failed,summaryChecked.eq.true,attempts.gte.${L.MAX_ATTEMPTS})`;
  return pg<LessonDoc>("GET", LESSONS,
    `notifiedAt=is.null&summary=not.is.null&kind=in.(lesson,adhoc,meeting)&or=(stage.eq.done,${terminal})&updatedAt=gte.${now - L.DAY}&lockedUntil=lt.${now}` +
      `&select=_id,teacherOpenId,teacherName,student,course,kind,startAt,stage,attempts,contentRevision,summaryChecked,summary,editedSummary,reportToken,notify,notifiedAt,audioVersion,audioSource,reusedReportToken,studentIds&order=updatedAt.asc&limit=5`);
}

async function sendPendingNotices() {
  for (const doc of await pendingNotices(Date.now())) await sendNotice(doc);
}

async function processLesson(id: string, deadline: number) {
  const owner = Date.now() + LEASE_MS;
  const leased = await pg("PATCH", LESSONS, `_id=${eq(id)}&activeManualUploadId=is.null&lockedUntil=lt.${Date.now()}&select=_id`, { lockedUntil: owner });
  if (!leased.length) return; // 另一个实例正在处理
  let doc = (await getLesson(id))!;
  if (!doc || doc.lockedUntil !== owner) return;
  let later = false;
  const save = (patch: Partial<LessonDoc>) => (doc.stage === "summarizing" || patch.stage === "summarizing" || doc.failedStage === "summarizing")
    ? saveGeneration(doc, patch) : updateLesson(id, patch);
  try {
    while (Date.now() < deadline) {
      const step = L.nextStep(doc, Date.now());
      if (step.action === "none" || step.action === "wait") break;
      const patch = await runStep(doc, step);
      if (!patch) break;
      await save(patch);
      // 复盘投递、删分块是附带的：出错只记日志，不能把已写好转写的课打成失败
      if (patch.transcript !== undefined) await afterTranscript(doc, patch).catch((error) => console.error("转写入库后的收尾失败", id, error));
      doc = { ...doc, ...patch };
      if ((step.action === "direct" || step.action === "parts") && doc.stage === "transcribing") break; // 回调到达时再查转写结果
      if (doc.stage === "done") {
        // 老师自己在 App 里点的合并，App 里直接看到，不再私信；课和随时录制的总结私信在出总结时已发，这里只补没送达的（会议在这里发）
        if (doc.kind !== "merged") await sendNotice(doc);
        break;
      }
    }
  } catch (error) {
    if (error instanceof GenerationConflict) return;
    if (error instanceof NeedMoreTime) {
      later = true; // 不算失败：进度已写库，放锁后投 tick 续跑（在 finally 里，return 跳不过）
      return;
    }
    if (doc.kind === "merged" && (error as Error).message.includes("SOURCES_CHANGED")) {
      await save({ stage: "failed", failedStage: "summarizing", attempts: L.MAX_ATTEMPTS, error: "SOURCES_CHANGED" });
      return;
    }
    const reason = error instanceof MissingContent
      ? "正文缺少教学依据，请核对" + ({ parentSummary: "家长总结", report: "学情报告", both: "家长总结和学情报告" })[error.field]
      : doc.stage === "summarizing" && !(error instanceof ReviewRequired)
        ? "报告生成未通过，检查提取、正文或章节"
        : (error as Error).message?.slice(0, 500) ?? String(error);
    console.error("处理失败", id, reason);
    const attempts = error instanceof ReviewRequired ? L.MAX_ATTEMPTS : (doc.attempts ?? 0) + 1;
    await save({ stage: "failed", failedStage: doc.stage as Stage, attempts, error: reason });
    if (attempts >= L.MAX_ATTEMPTS) {
      const name = `${[doc.course, doc.student].filter(Boolean).join(" · ")}（${L.shMonthDay(doc.startAt)}）`;
      // 老师只需要知道结果；技术原因发给管理员，在后台重试
      // 总结已经出了（学情报告没成）：老师只收那一条总结私信，没送达的由 sendNotice 补；链接页会写「没能生成」
      if (doc.summaryChecked && doc.summary && doc.kind !== "merged" && doc.kind !== "meeting") await sendNotice({ ...doc, stage: "failed", attempts });
      else await notifyTeacher(doc, doc.kind === "merged"
        ? `${doc.student}的合并反馈没能生成，可以在菁仕课堂里点「重新选课程」再试。`
        : `${name}没能生成总结，录音还在，已经通知管理员处理。`);
      if (doc.kind !== "merged") await notifyAdmins(`${doc.teacherName} 的 ${name}处理未完成：${reason}\n课程编号 ${id}，可在后台重试。`);
    }
  } finally {
    await pg("PATCH", LESSONS, `_id=${eq(id)}&lockedUntil=eq.${owner}`, { lockedUntil: 0 }, "return=minimal");
    if (later) await dispatchTick(id);
    await flushStepQueue(id); // 本次新建或重投的阶跃识别：放锁之后才投（也在 finally 里：catch 里的 return 跳不过）
  }

}

/**
 * 腾讯云录音识别转完的回调（经官网中转，请求体已丢掉，见 ASR_CALLBACK_URL）。不信回调里的内容，只按 URL 里的课程编号接着处理：processLesson 会自己调
 * DescribeTaskStatus 确认真的转完了，伪造的请求最多让我们多查一次。必须回 code 0，否则腾讯云会重试；
 * 出总结要一两分钟，腾讯云等不及重试时，这节课已经不在 transcribing，直接回成功。
 * 回调丢失时由后续录课请求或每日定时任务补查。
 */
async function asrCallback(query: Record<string, string>) {
  const id = query.lesson ?? "";
  if (!RECORDING_ID.test(id)) return json(200, { code: 0, message: "成功" });
  if (id.startsWith("rec") && await manual.callback(id, query.upload, Number(query.taskId ?? query.task_id), query.nonce).catch(error => {
    if (query.upload) throw error;
    console.warn("手动上传回调查询失败，仍检查桌面任务");
    return false;
  })) {
    await piggyback(id);
    return json(200, { code: 0, message: "成功" });
  }
  for (let i = 0; i < 12; i++) {
    const doc = await getRow<LessonDoc>(LESSONS, id);
    if (!doc) break;
    if (doc.stage === "transcribing" && doc.lockedUntil < Date.now()) {
      await Promise.all([processLesson(id, Date.now() + 170_000), piggyback(id)]);
      break;
    }
    if (doc.stage !== "transcribing" && !((doc.stage === "recording" || doc.stage === "queued") && doc.lockedUntil > Date.now())) break;
    // 很短的录音会比 finish 那次请求先转完，它还拿着锁：等它放手再接着做，免得要等定时器
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  return json(200, { code: 0, message: "成功" });
}

/** 阶段 0 不依赖课程。阶段 1 登记引用并禁止撤回重绑。阶段 2 只核销成功删除的那批。 */
export async function expireAudio() {
  const now = Date.now();
  await pgRpc("manual_expire_uploads", { p_now: now });
  const rows = await pg<LessonDoc>("GET", LESSONS,
    `audioDeletedAt=is.null&audioExpiring=eq.false&activeManualUploadId=is.null&startAt=lt.${now - L.AUDIO_KEEP_MS}` +
    "&stage=not.in.(recording,queued,transcribing,removed)&select=_id,audioVersion,earlyAt,finalUploadAt,partsAt,teacherOpenId,device,diar&order=startAt.asc&limit=20");
  for (const row of rows) {
    const files: string[] = [];
    if (row.partsAt) {
      const dir = partDir(row._id, row.teacherOpenId, row.device ?? "");
      try {
        for (const n of (await listParts(dir)).keys()) files.push(partName(dir, n));
      } catch { continue; }
    }
    if (row.earlyAt) files.push(`${row._id}/${L.EARLY_FILE}`);
    if (row.finalUploadAt) files.push(`${row._id}/${L.AUDIO_FILE}`);
    if (row.diar?.mode === "local") files.push(resumeObject(row._id));
    await pgRpc("manual_mark_audio", { p_lesson_id: row._id, p_version: row.audioVersion, p_now: now, p_files: files });
  }
  const batch = await pgRpc<{ lessonId: string; audioVersion: number | null; files: string[] }[]>("manual_garbage_batch", {});
  for (const { lessonId, audioVersion, files } of batch) {
    if (files.some(f => !f.startsWith(lessonId + "/") || !/^[\w./-]+$/.test(f) || f.includes(".."))) continue;
    const objects: string[] = [];
    try {
      for (const key of files) {
        if (/\/p-[0-9a-f]{16}\/$/.test(key)) {
          const dir = key.slice(0, -1);
          for (const n of (await listParts(dir)).keys()) objects.push(partName(dir, n));
        } else objects.push(key);
      }
    } catch { continue; }
    const batchArgs = { p_lesson_id: lessonId, p_version: audioVersion, p_files: files };
    // 手动上传用唯一任务号，只有桌面路径会跨代复用。领取和删除共用的时限短于数据库排他期。
    const deadline = AbortSignal.timeout(60_000);
    if (files.some(key => !key.startsWith(lessonId + "/manual-") && !key.startsWith(lessonId + "/tmp-")) &&
        !(await pgRpc<boolean>("manual_claim_audio", batchArgs, deadline))) continue;
    if (await removeObjects([...new Set(objects)], deadline)) await pgRpc("manual_finish_audio", { ...batchArgs, p_now: now });
  }
}

/**
 * 按现在的流程给一节已出报告的课重新生成学情报告和课堂时间档案，只返回、不写库：
 * scripts/rebuild-archive.ts 先试跑出预览给人看，确认后把同一份结果写库。prompts 不传就用线上版本。
 */
async function rebuild(lessonId: string, override?: L.Prompts) {
  const doc = await getLesson(lessonId);
  if (!doc || doc.stage !== "done" || doc.kind === "meeting" || !doc.transcript?.trim()) return { ok: false, error: "不是有转写的已完成课程" };
  // 试跑新提示词（override）也叠上这位老师的风格，和真正下课出报告一致
  const prompts = L.withStyle(override ?? (await livePrompts()), await styleOf(doc.teacherOpenId));
  const out = await generate(metaOf(doc), doc.transcript, prompts, pausesOf(doc));
  const report = { ...out.report, gapMinutes: doc.gapMinutes ?? 0 };
  return { ok: true, contentRevision: doc.contentRevision, audioVersion: doc.audioVersion, parentSummary: out.parentSummary, archive: out.archive, reportData: L.reportData({ ...doc, report, archive: out.archive }) };
}

const PIGGYBACK_INTERVAL_MS = 10 * 60_000;
const CALLBACK_GRACE_MS = 15 * 60_000;
const PIGGYBACK_BATCH = 5;
let nextPiggybackAt = 0;

function pendingLessons(now: number, limit: number, exclude?: string) {
  const quiet = now - L.DIRECT_QUIET_MS;
  const direct = `and(stage.eq.recording,partsAt.is.null,or(earlyAt.not.is.null,finalUploadAt.not.is.null),or(earlyAt.is.null,earlyAt.lte.${quiet}),or(finalUploadAt.is.null,finalUploadAt.lte.${quiet}))`;
  const legacy = `and(stage.eq.recording,earlyAt.is.null,finalUploadAt.is.null,partsAt.is.null,or(and(kind.eq.lesson,endAt.lte.${now},updatedAt.lte.${now - L.ORPHAN_QUIET_MS}),and(kind.in.(adhoc,meeting),updatedAt.lte.${now - L.ADHOC_QUIET_MS})))`;
  // 与 L.partsOrphanAt 一致，未到期的课不占兜底批次。
  const grace = now - L.PARTS_GRACE_MS;
  const parts = `and(stage.eq.recording,partsAt.not.is.null,or(and(kind.eq.lesson,endAt.lte.${now - L.SCHEDULED_UPLOAD_GRACE_MS}),and(kind.in.(adhoc,meeting),partsAt.lte.${grace})))`;
  const queued = exclude
    ? `and(stage.eq.queued,or(finalUploadAt.not.is.null,updatedAt.lte.${now - L.MISSING_GRACE_MS}))`
    : "stage.eq.queued";
  return pg<{ _id: string }>("GET", LESSONS,
    `activeManualUploadId=is.null&attempts=lt.${L.MAX_ATTEMPTS}&lockedUntil=lt.${now}&or=(${direct},${legacy},${parts},${queued},stage.in.(summarizing,failed),and(stage.eq.transcribing,updatedAt.lte.${now - CALLBACK_GRACE_MS},or(asrTaskId.not.is.null,diar->>tencentSubmit.is.null,diar->>tencentSubmit.neq.started)),and(stage.eq.transcribing,diar->step->>run.not.is.null,diar->>fallback.is.null))` +
      `&select=_id&order=updatedAt.asc&limit=${limit}${exclude ? `&_id=not.${eq(exclude)}` : ""}`,
    undefined, "return=representation", exclude ? AbortSignal.timeout(1200) : undefined);
}

function reviewSignature(id: string, issuedAt: number) {
  return createHmac("sha256", requireEnv("CLOUDBASE_API_KEY")).update(`classroom-review/1/${issuedAt}/${id}`).digest("hex");
}

export async function sendReview(id: string) {
  try {
    const issuedAt = Date.now();
    const CommonClient = await loadCommonClient();
    const client = new CommonClient("scf.tencentcloudapi.com", "2018-04-16", {
      region: "ap-shanghai", credential: { secretId: requireEnv("TENCENTCLOUD_SECRETID"), secretKey: requireEnv("TENCENTCLOUD_SECRETKEY"), token: requireEnv("TENCENTCLOUD_SESSIONTOKEN") }, profile: { httpProfile: { reqTimeout: 2 } },
    });
    await client.request("Invoke", { FunctionName: "classroom-api", Namespace: requireEnv("CLOUDBASE_ENV_ID"), InvocationType: "Event",
      ClientContext: JSON.stringify({ action: "classroomReview", lessonId: id, issuedAt, signature: reviewSignature(id, issuedAt) }) });
  } catch {
    console.warn("复盘未投递，已保留待处理任务", id);
  }
}

/** pending 任务保留 2 分钟宽限期，避免与 afterTranscript 刚投递的异步事件双投 */
const REVIEW_PENDING_GRACE_MS = 2 * 60_000;

function dueReviewFilter(now: number, exclude?: string) {
  const nowIso = encodeURIComponent(new Date(now).toISOString());
  const pendingIso = encodeURIComponent(new Date(now - REVIEW_PENDING_GRACE_MS).toISOString());
  // 顶层显式带 status=in.(pending,running,failed)&available_at=lte.，精准命中部分索引 classroom_content_reviews_due
  return `status=in.(pending,running,failed)&available_at=lte.${nowIso}&version=eq.${REVIEW_VERSION}&attempts=lt.4&or=(status.neq.pending,available_at.lte.${pendingIso})${exclude ? `&lesson_id=not.${eq(exclude)}` : ""}`;
}

async function hasDueReviews(now: number, exclude?: string) {
  return pg<{ lesson_id: string }>(
    "GET",
    "classroom_content_reviews",
    `${dueReviewFilter(now, exclude)}&select=lesson_id&order=available_at.asc&limit=1`,
    undefined,
    "return=representation",
    AbortSignal.timeout(1200),
  ).catch(() => [] as Array<{ lesson_id: string }>);
}

async function retryReviews(limit = 8) {
  const due = await pg<{ lesson_id: string }>(
    "GET",
    "classroom_content_reviews",
    `${dueReviewFilter(Date.now())}&select=lesson_id&order=available_at.asc&limit=${limit}`,
  );
  await Promise.all(due.map((r) => sendReview(r.lesson_id)));
}

/** 只在正在访问数据库的请求中检查；SCF 接受事件后即可返回，后续处理由另一实例执行。 */
async function piggyback(exclude: string) {
  const now = Date.now();
  const { TENCENTCLOUD_SECRETID: secretId, TENCENTCLOUD_SECRETKEY: secretKey, TENCENTCLOUD_SESSIONTOKEN: token } = process.env;
  if (now < nextPiggybackAt) return;
  nextPiggybackAt = now + PIGGYBACK_INTERVAL_MS;
  if (!secretId || !secretKey || !token) {
    console.warn("课堂兜底未获运行角色凭据");
    return;
  }
  try {
    const [rows, notices, dms, dueReviews, manualUploadIds] = await Promise.all([
      pendingLessons(now, PIGGYBACK_BATCH, exclude),
      pendingNotices(now),
      pendingFallbackDms(now),
      hasDueReviews(now, exclude),
      manual.pendingIds(now, PIGGYBACK_BATCH).catch(() => []),
    ]);
    if (!rows.length && !notices.length && !dms.length && !dueReviews.length && !manualUploadIds.length) return;
    const CommonClient = await loadCommonClient();
    const client = new CommonClient("scf.tencentcloudapi.com", "2018-04-16", {
      region: "ap-shanghai", credential: { secretId, secretKey, token }, profile: { httpProfile: { reqTimeout: 2 } },
    });
    const result = await client.request("Invoke", {
      FunctionName: "classroom-api", Namespace: requireEnv("CLOUDBASE_ENV_ID"), InvocationType: "Event",
      ClientContext: JSON.stringify({
        action: "ride",
        ...(manualUploadIds.length ? { manualUploadIds } : {}),
        lessonIds: rows.map(({ _id }) => _id),
        notices: notices.length > 0 || dms.length > 0,
        reviews: dueReviews.length > 0,
      }),
    });
    console.info("课堂兜底已投递", result.RequestId, rows.length, dueReviews.length ? "+reviews" : "");
  } catch (error) {
    console.error("课堂兜底投递失败", error instanceof Error ? error.message : String(error));
  }
}

async function processPending(ids: string[]) {
  const deadline = Math.min(hardStop, Date.now() + 170_000);
  for (const id of ids) {
    if (Date.now() >= deadline) break;
    await processLesson(id, deadline);
  }
}

async function runPipeline(lessonId?: string) {
  if (lessonId) return processPending([lessonId]);
  await expireAudio().catch((error) => console.error("清理过期录音失败", error));
  try {
    await manual.processIds(await manual.pendingIds(Date.now(), 5), hardStop - 100_000);
  } catch { console.warn("手动任务待下次兜底"); }
  const rows = await pendingLessons(Date.now(), 50);
  await processPending(rows.map(({ _id }) => _id));
  await sendPendingNotices().catch((error) => console.error("补发总结私信失败", error));
  await sendPendingFallbackDms().catch((error) => console.error("补发兜底私信失败", error));
}

// ---------- 后台（/classroom/admin/）----------
// 两种人：老师（「老师信息」表里有的）只看、只改自己的课和会议；超级管理员看全部、管提示词和管理员名单。
// 超级管理员 = 环境变量 ADMIN_OPEN_IDS（创建者，后台里移不掉）+ classroom_admins 表（后台里增删）。角色每次请求现查，撤销立即生效。

export type AdminSession = { _id: string; openId: string; name: string; expiresAt: number; role: "admin" | "teacher"; scheduleName?: string | null;
  /** 登录的本人；切到老师视角时上面几项是那位老师的 */
  self: { name: string; role: "admin" | "teacher"; openId: string; expiresAt: number } };
const ADMIN_TTL_MS = 30 * L.DAY;
const adminUrl = () => requireEnv("REPORT_BASE_URL").replace(/report\.html$/, "admin/");
const adminOpenIds = () => (process.env.ADMIN_OPEN_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
export const isAdmin = async (openId: string) =>
  adminOpenIds().includes(openId) || (await pg("GET", ADMINS, `openId=${eq(openId)}&select=openId`)).length > 0;
const canSee = (admin: AdminSession, doc: { teacherOpenId: string }) => admin.role === "admin" || doc.teacherOpenId === admin.openId;
/** 看、改某一节：再加上合上的课课表上有这位老师（别的老师录的那一份） */
export const canOpen = async (admin: AdminSession, doc: Pick<LessonDoc, "_id" | "kind" | "teacherOpenId" | "student" | "studentIds">) =>
  canSee(admin, doc) || (await listedOn(doc, admin.scheduleName));

/** 私信后台管理员；发不出去只记日志，不影响主流程。返回有没有至少一位管理员收到 */
async function notifyAdmins(text: string) {
  let told = false;
  for (const receiveId of adminOpenIds()) {
    await feishu()
      .sendMessage({ receiveIdType: "open_id", receiveId, msgType: "text", content: { text } })
      .then(() => (told = true))
      .catch((error: unknown) => console.error("[classroom-api] 通知管理员失败", error instanceof Error ? error.message : error));
  }
  return told;
}
const redirect = (location: string) => ({ statusCode: 302, headers: { location, "cache-control": "no-store" }, body: "", isBase64Encoded: false });

type ReviewGrant = { open_id: string; name: string; grant_id: string };
const reviewGrant = async (openId: string) =>
  (await pg<ReviewGrant>("GET", "fupan_supervisors", `open_id=${eq(openId)}&select=open_id,name,grant_id&limit=1`))[0];

const reviewSessionCookie = "__Secure-fupan_session";
const reviewLoginCookie = "__Secure-fupan_login";
function readCookie(event: HttpEvent, name: string) {
  const prefix = name + "=";
  return header(event, "cookie").split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length) ?? "";
}
function cookieRedirect(location: string, cookie: string) {
  const response = redirect(location);
  return { ...response, headers: { ...response.headers, "set-cookie": cookie, "referrer-policy": "no-referrer" } };
}
const sessionCookie = (value: string, age: number) =>
  `${reviewSessionCookie}=${value}; Max-Age=${age}; Path=/classroom-api/fupan; HttpOnly; Secure; SameSite=Strict`;

async function reviewCallback(state: string, code: string, event: HttpEvent) {
  const nonce = readCookie(event, reviewLoginCookie);
  if (!/^[\w-]{43}$/.test(nonce) || state.split(".")[1] !== sha256(nonce))
    return page(403, "请在原浏览器完成登录", "回到课堂复盘，再点一次「用飞书登录」。");
  const claimed = await pg("DELETE", AUTH, `_id=${eq(state)}&status=eq.pending&kind=eq.fupan&expiresAt=gt.${Date.now()}`);
  if (!claimed.length) return page(400, "登录链接已过期", "请回到课堂复盘重新登录。");
  const user = await feishuUser(code);
  const grant = await reviewGrant(user.openId);
  const target = new URL("/fupan/", requireEnv("REPORT_BASE_URL")).href;
  if (!grant) return cookieRedirect(target + "#denied", sessionCookie("", 0));
  const token = issueReviewSession(user.openId, grant.grant_id, signedSessionKey());
  return cookieRedirect(target, sessionCookie(token, 8 * 3600));
}

async function reviewRoute(method: string, path: string, event: HttpEvent, query: Record<string, string>) {
  try {
    if (method === "GET" && path === "/login") {
      const nonce = randomBytes(32).toString("base64url");
      const {url} = await authorizeUrl("fupan", nonce);
      return cookieRedirect(url, `${reviewLoginCookie}=${nonce}; Max-Age=600; Path=/classroom-api/auth/callback; HttpOnly; Secure; SameSite=Lax`);
    }
    const cookie = readCookie(event, reviewSessionCookie);
    if (!cookie) return fail(401, "UNAUTHORIZED", "请使用飞书登录课堂复盘");
    const origin = header(event, "origin");
    if (header(event, "x-fupan-request") !== "1" ||
        ((origin || method === "POST") && origin !== new URL(requireEnv("REPORT_BASE_URL")).origin))
      return fail(403, "FORBIDDEN", "请从课堂复盘页面操作");
    if (method === "POST" && path === "/logout") {
      const response = json(200, {ok:true});
      return {...response, headers:{...response.headers, "set-cookie":sessionCookie("",0)}};
    }
    const identity = readReviewSession("Bearer " + cookie, signedSessionKey());
    if (!identity) return fail(401, "UNAUTHORIZED", "登录已失效，请重新登录");
    const grant = await reviewGrant(identity.openId);
    if (!grant || grant.grant_id !== identity.grant) return fail(403, "FORBIDDEN", "此账号没有课堂复盘权限");
    const actor = { openId: grant.open_id, name: grant.name };
    if (method === "GET" && path === "/me") return json(200, {name: actor.name});
    const body = jsonBody(event);
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "INVALID_BODY", "请求格式不正确");
    const data = ["/inbox", "/issues", "/decision"].includes(path)
      ? await workflow(method, path, query, body, actor)
      : await catalog(method, path, query, body, actor, {signedUrl});
    // 网关日志不含登录人；审计只留主体与课程的不可逆索引，不记录请求正文或播放地址。
    console.info("[fupan-access]", method, path, sha256(actor.openId), sha256(String(query.id || query.lessonId || body.lessonId || "")));
    return json(200, data);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500 && error instanceof Error)
      return fail(status, "REVIEW_REQUEST", error.message);
    // PostgREST 错误可能含片段和笔记，运行日志只记录路由与技术状态。
    console.error("[fupan] request failed", method, path.slice(0, 60).replace(/[^a-z/-]/g, ""));
    return fail(500, "INTERNAL", "课堂复盘暂时不可用，请稍后重试");
  }
}

/** 后台和工作台：管理员、教务（wb_roles）不一定是老师；其他人要在老师档案里对得上。对上了记下课表名，工作台按它筛课表 */
async function adminCallback(state: string, code: string, kind: string) {
  const claimed = await pg<{ next?: string | null }>("DELETE", AUTH, `_id=${eq(state)}&status=eq.pending`);
  if (!claimed.length) return page(400, "登录链接已过期", "请回到后台重新登录。");
  const user = await feishuUser(code);
  const [admin, staff] = await Promise.all([isAdmin(user.openId), pg("GET", "wb_roles", `openId=${eq(user.openId)}&select=openId`)]);
  const privileged = admin || staff.length > 0;
  const match = await findTeacher(user.openId, user.name).catch((error) => {
    if (!privileged) throw error;
    console.error("[classroom-api] 管理员登录时查老师档案失败", error);
    return null;
  });
  if (!match && !privileged) {
    // 教务多半不在老师档案里：记下来并通知管理员，管理员在工作台「录课管理 → 教务」里选上就能进
    await pg("POST", "wb_people", "on_conflict=openId", [{ openId: user.openId, name: user.name || "未命名", triedAt: Date.now() }], "resolution=merge-duplicates,return=minimal");
    await notifyAdmins(`${user.name || "有人"} 想登录菁仕工作台，但不在老师档案里。如果是教务，请在工作台「录课管理 → 教务」里把他设为教务。`);
    return page(403, "还没有开通", `${user.name || "你"}，「老师信息」表里没有找到你，已通知管理员。开通后再点一次「用飞书登录」。`);
  }
  const token = randomBytes(32).toString("base64url");
  await pg("POST", ADMIN_SESSIONS, "", [{
    _id: sha256(token), openId: user.openId, name: match?.teacher.name || user.name || "老师", scheduleName: match?.teacher.scheduleName ?? null, expiresAt: Date.now() + ADMIN_TTL_MS,
  }], "return=minimal");
  const target = kind === "workbench" ? new URL("/work/", requireEnv("REPORT_BASE_URL")).href : adminUrl(); // 工作台短地址 /work/，旧地址 /classroom/workbench/ 也还能打开
  const safeNext = kind === "admin" ? R.sanitizeRiskNext(claimed[0]?.next) : null;
  return redirect(`${target}#token=${token}${safeNext ? `&next=${encodeURIComponent(safeNext)}` : ""}`); // 放在 # 后面，不进服务器日志；网页读出后立刻从地址栏清掉
}

async function authenticateAdmin(event: HttpEvent): Promise<AdminSession | undefined> {
  const token = header(event, "authorization").replace(/^Bearer\s+/i, "").trim();
  const session = token ? await getRow<AdminSession>(ADMIN_SESSIONS, sha256(token)) : undefined;
  if (!session || session.expiresAt <= Date.now()) return undefined;
  const role = (await isAdmin(session.openId)) ? "admin" : "teacher";
  // 超级管理员「切换到某位老师的视角」：之后的请求完全按这位老师的权限走
  const viewAs = header(event, "x-view-as");
  // 课表名是管理员自己的，不带到别人的视角里
  const self = { name: session.name, role, openId: session.openId, expiresAt: session.expiresAt } as const;
  if (role === "admin" && /^ou_[A-Za-z0-9_-]{8,64}$/.test(viewAs)) return { ...session, openId: viewAs, role: "teacher", scheduleName: await manual.scheduleName(viewAs).catch(() => null), self };
  return { ...session, role, self };
}

const STAGE_FILTER: Record<string, string> = { done: "eq.done", recording: "eq.recording", failed: "eq.failed", empty: "eq.empty", processing: "in.(queued,transcribing,summarizing)" };

/**
 * 打开后台一次拿齐：登录的人（切视角时仍是本人）、老师 × 学生名单、课程列表第一页（或课堂回看首屏数据）。
 * 名单按本人权限给：超级管理员切视角后，网页自己筛出那位老师的。
 * 带 risks=1 时合并返回课堂回看列表与目标详情（直达或宽屏首节），把 3 次串行请求合并为 1 次，省 2/3 调用点与延迟。
 */
async function adminBoot(query: Record<string, string>, admin: AdminSession, event: HttpEvent) {
  const wantRisks = query.risks === "1";
  const wantRiskId = typeof query.risk === "string" && R.RISK_LESSON_ID_RE.test(query.risk) ? query.risk : null;
  const [people, lessons, risks, directDetail] = await Promise.all([
    // 名单只有切视角（管理员）和列表页要用。取不到也能看课，网页上提示重新加载
    admin.self.role === "admin" || query.lessons === "1" ? lessonPeople(admin.self.role === "admin" ? admin.self : admin).catch((error) => { console.error("老师和学生名单没取到", error); return null; }) : null,
    query.lessons === "1" ? lessonRows(query, admin) : null,
    wantRisks ? fetchRiskLessons(admin) : null,
    wantRisks && wantRiskId ? fetchRiskDetail(wantRiskId, admin) : null,
  ]);
  if (wantRisks) {
    let riskDetail: { id: string; status: number; data?: unknown } | null = directDetail
      ? { id: wantRiskId!, ...directDetail }
      : null;
    if (!riskDetail && query.first === "1" && risks && risks.length > 0) {
      const firstId = risks[0].lessonId;
      riskDetail = { id: firstId, ...(await fetchRiskDetail(firstId, admin)) };
    }
    return json(200, { me: admin.self, people, lessons: null, risks, riskDetail });
  }
  return jsonEtag(event, { me: admin.self, people, lessons: lessons?.lessons ?? null, page: lessons?.page ?? null });
}

const adminLessons = async (query: Record<string, string>, admin: AdminSession, event: HttpEvent) => jsonEtag(event, await lessonRows(query, admin));
async function lessonRows(query: Record<string, string>, admin: AdminSession) {
  try {
    return await manual.page(admin, query);
  } catch (e) {
    // 迁移切换期间，旧列表只能按原权限显示已录课程。
    const { code, reason, status } = e as { code?: string; reason?: string; status?: number };
    const missing = code === "PGRST202"
      || (code === "42883" && (!reason || /function (?:public\.)?admin_lessons_page\b/i.test(reason)))
      || (!code && /^Could not find the function(?: (?:public\.)?admin_lessons_page\b|$)/i.test(reason ?? ""));
    if (!missing || query.cursor || (query.stage && !STAGE_FILTER[query.stage])) throw e;
    console.warn("[classroom-api] admin_lessons_page unavailable, fallback", { code, status });
  }
  const filters = ["stage=neq.removed", "select=_id,student,course,kind,teacherName,startAt,endAt,audioSec,audioDeletedAt,stage,attempts,promptVersion,stats:archive->stats", "order=startAt.desc", "limit=50"];
  if (admin.role !== "admin") filters.push(`teacherOpenId=${eq(admin.openId)}`);
  if (STAGE_FILTER[query.stage]) filters.push(`stage=${STAGE_FILTER[query.stage]}`);
  if (query.kind === "meeting") filters.push("kind=eq.meeting");
  if (query.kind === "lesson") filters.push("kind=in.(lesson,adhoc)");
  if (query.kind === "merged") filters.push("kind=eq.merged");
  if (query.teacher) filters.push(`teacherName=${eq(query.teacher.slice(0, 40))}`);
  if (admin.role === "admin" && /^ou_[A-Za-z0-9_-]{8,64}$/.test(query.teacherOpenId ?? "")) filters.push(`teacherOpenId=${eq(query.teacherOpenId)}`);
  if (query.tryable) filters.push("kind=in.(lesson,adhoc)", "archive=not.is.null"); // 总结风格试写：有课堂档案的课
  if (query.student) filters.push(`student=${eq(query.student.slice(0, 40))}`);
  if (/^\d+$/.test(query.before ?? "")) filters.push(`startAt=lt.${query.before}`);
  // 只留文字和数字：PostgREST 的 or=(…) 里逗号、括号、星号都有含义
  const q = (query.q ?? "").replace(/[^\p{L}\p{N}-]/gu, "").slice(0, 20);
  if (q) filters.push(`or=(${["student", "course", "teacherName"].map((column) => `${column}.ilike.*${encodeURIComponent(q)}*`).join(",")})`);
  return { lessons: await pg("GET", LESSONS, filters.join("&")), page: null };
}

/** 表头筛选的候选：上过课的「老师 × 学生」去重（视图 classroom_lesson_people） */
async function lessonPeople(admin: Pick<AdminSession, "role" | "openId" | "scheduleName">) {
  const mine = admin.role === "admin" ? "" : `&teacherOpenId=${eq(admin.openId)}`;
  const [people, extra] = await Promise.all([
    pg("GET", "classroom_lesson_people", `select=teacherName,student,teacherOpenId${mine}&limit=5000`),
    manual.page(admin, {}, undefined, true).catch(() => []),
  ]);
  const byName = new Map(people.map(p => [p.teacherName, p.teacherOpenId]));
  const seen = new Set(people.map(p => JSON.stringify([p.teacherName,p.student])));
  for (const p of extra) if (!seen.has(JSON.stringify([p.teacherName,p.student]))) {
    people.push({ ...p, teacherOpenId: admin.role === "teacher" ? admin.openId : p.teacherOpenId || byName.get(p.teacherName) || "" });
  }
  return people;
}

async function adminLesson(id: string, admin: AdminSession, event: HttpEvent) {
  const [row] = await pg<LessonDoc>("GET", LESSONS,
    `_id=${eq(id)}&select=_id,teacherOpenId,student,studentIds,generation,course,kind,teacherName,startAt,endAt,updatedAt,stage,attempts,error,finish,diar,asrTaskId,mergedFileId,audioDeletedAt,transcript,summary,editedSummary,reportToken,promptVersion,styleAt,gapMinutes,audioSec,rawTranscript,archive,sources,report,audioSource,audioVersion,audioFileName,uploadedByOpenId,uploadedByName,activeManualUploadId,audioExpiring,sourceChangedAt,removedAt`);
  const missing = () => fail(404, "LESSON_NOT_FOUND", "没有找到这节课（可能已取消或改期）");
  const unrecorded = !row || row.stage === "removed";
  let doc = row;
  if (unrecorded) {
    const single = await manual.unrecordedLesson(id, admin);
    if (!single) return missing();
    doc = { ...single, generation: row?.generation ?? 1, updatedAt: row?.updatedAt ?? 0, removedAt: row?.removedAt ?? null, error: "", transcript: "",
      summary: "", editedSummary: "", archive: null, diar: null, asrTaskId: null, reportToken: null, styleAt: null, gapMinutes: null, sources: null } as unknown as LessonDoc;
  }
  const allowed = unrecorded || await canOpen(admin, doc);
  if (!allowed) return missing();
  // 合并反馈：列出由哪几节合并，后台点过去看单节
  const [sourceLessons, audioUrl, extra] = await Promise.all([
    doc.sources?.length
      ? pg<{ _id: string; startAt: number; endAt: number }>("GET", LESSONS, `_id=${inList(doc.sources)}&select=_id,startAt,endAt`).then((rows) => rows.sort((a, b) => a.startAt - b.startAt))
      : undefined,
    manual.playback(id, doc.startAt, doc),
    manual.detail(admin, doc, unrecorded, allowed),
  ]);
  const { finish, mergedFileId, rawTranscript, teacherOpenId, uploadedByOpenId, report, activeManualUploadId, audioExpiring, studentIds, generation, ...rest } = doc;
  const planMins = Math.round((doc.endAt - doc.startAt) / 60000);
  const out = {
    ...rest,
    ...extra, hasRow: !!row, removedAt: row?.removedAt ?? null, planMins,
    missingFinish: !unrecorded && doc.audioSource !== "manual" && doc.kind === "lesson" && !finish,
    transcriptEdited: rawTranscript != null,
    sourceLessons,
    mins: unrecorded ? planMins : L.reportData(doc).mins,
    // 课堂时间档案页按真实时钟画：录音开始时刻 = App 上报的 startedAt
    recStart: Date.parse(finish?.startedAt ?? "") || doc.startAt,
    fileName: [doc.student, doc.course, L.shDate(doc.startAt)].filter(Boolean).join("_").replace(/[\\/:*?"<>|\s]/g, ""),
    audioUrl,
    reportUrl: doc.reportToken ? `${requireEnv("REPORT_BASE_URL")}?t=${doc.reportToken}` : null,
  };
  return jsonEtag(event, out, { key: { ...out, audioUrl: audioUrl ? "" : audioUrl }, extra: { audioUrl } });
}

/**
 * 后台改转写（错字、说话人改名）：整段覆盖。第一次改时把机器原文存进 rawTranscript，改坏了还能找回。
 * base = 打开编辑时那份转写的 sha256，别人先存过就拒绝，不悄悄覆盖。会议的发言占比按新名字重算。
 */
const staleAudio = () => fail(409, "STALE", "录音刚被替换或撤回，你改的是旧版本，存不上");
const versionGuard = (doc: LessonDoc) => `_id=${eq(doc._id)}` + (doc.audioVersion === undefined ? "" : `&audioVersion=eq.${doc.audioVersion}`);
async function saveTranscript(event: HttpEvent, id: string, admin: AdminSession) {
  const body = jsonBody(event);
  const transcript = typeof body.transcript === "string" ? body.transcript.replace(/\r/g, "").trim() : "";
  if (!transcript || transcript.length > 300_000) return fail(400, "BAD_BODY", "转写不能为空，且不超过 30 万字");
  const doc = await getRow<LessonDoc>(LESSONS, id);
  if (doc && body.audioVersion !== undefined && body.audioVersion !== (doc.audioVersion ?? 0) && await canOpen(admin,doc)) return staleAudio();
  if (!doc?.transcript || !(await canOpen(admin, doc))) return fail(404, "LESSON_NOT_FOUND", "这节课还没有转写");
  if (body.base !== sha256(doc.transcript)) return fail(409, "STALE", "转写刚被别人改过，请刷新后再改");
  // 和出总结互斥：取课程租约，取不到就是正在生成（否则旧转写抽出的档案、总结会在改完之后写回）
  if (!(await pg("PATCH", LESSONS, `${versionGuard(doc)}&lockedUntil=lt.${Date.now()}`, { lockedUntil: Date.now() + LEASE_MS })).length) return fail(409, "BUSY", "这节课正在生成总结，请过一两分钟再改");
  try {
    const [cur] = await pg<LessonDoc>("GET", LESSONS, `_id=${eq(id)}`);
    if (!cur?.transcript || body.base !== sha256(cur.transcript)) return fail(409, "STALE", "转写刚被别人改过，请刷新后再改");
    const patch: Partial<LessonDoc> = { transcript };
    if (cur.rawTranscript == null) patch.rawTranscript = cur.transcript;
    if (cur.archive && !cur.summary) patch.archive = null; // 写总结前失败的课：档案按旧转写抽的，重试时要重抽
    if (cur.kind === "meeting" && cur.report && "speakers" in cur.report) patch.report = { ...cur.report, speakers: L.meetingSpeakers(transcript) };
    const saved = await pg("PATCH", LESSONS, versionGuard(doc) + "&select=_id", { ...patch, updatedAt: Date.now() });
    if (doc.audioVersion !== undefined && !saved.length) return staleAudio();
  } finally {
    await pg("PATCH", LESSONS, versionGuard(doc), { lockedUntil: 0 }, "return=minimal");
  }
  return json(200, { ok: true });
}

/** 老师端「课堂回看」列表查询：严格只看 admin.openId 本人录制的最近 30 天未删音课程（忽略 admin.role，绝不复用 canSee/canOpen） */
async function fetchRiskLessons(admin: AdminSession) {
  const since = Date.now() - L.AUDIO_KEEP_MS;
  const raw = await pgRpc<Array<{
    lessonId: string; student: string; course: string; kind: "lesson" | "adhoc";
    startAt: number; endAt: number; audioSec?: number | null;
    items: Array<{ id: string; type: R.TeacherRiskType }>;
  }>>("teacher_risk_lessons", { p_teacher: admin.openId, p_since: since });
  return (Array.isArray(raw) ? raw : []).map((row) => ({
    lessonId: String(row.lessonId),
    student: String(row.student ?? ""),
    course: String(row.course ?? ""),
    kind: (row.kind === "adhoc" ? "adhoc" : "lesson") as "lesson" | "adhoc",
    startAt: Number(row.startAt),
    endAt: Number(row.endAt),
    audioSec: row.audioSec == null ? null : Number(row.audioSec),
    items: (Array.isArray(row.items) ? row.items : [])
      .filter((it) => it && (it.type === "A" || it.type === "B" || it.type === "C") && typeof it.id === "string")
      .map((it) => ({ id: it.id, type: it.type })),
  }));
}

async function adminRisks(admin: AdminSession, event: HttpEvent) {
  return jsonEtag(event, { lessons: await fetchRiskLessons(admin) });
}

/**
 * 老师端「课堂回看」单节详情查询：
 * 1. 先严格按 teacherOpenId === admin.openId 鉴权（不符统一 404，绝不调 canSee/canOpen/listedOn，防跨老师越权与枚举）
 * 2. 再判 30 天/删音过期（410 EXPIRED，不返回条目和 audioUrl）
 * 3. 30 天内返回白名单提醒卡片（可能为空数组，如主管已排除）+ 按剩余保留期截断的音频签名（无合法音频返回 null）
 */
async function fetchRiskDetail(id: string, admin: AdminSession): Promise<{ status: 200; data: Record<string, unknown> } | { status: 404 } | { status: 410 }> {
  if (!R.RISK_LESSON_ID_RE.test(id)) return { status: 404 };
  const [doc] = await pg<LessonDoc>(
    "GET",
    LESSONS,
    `_id=${eq(id)}&select=_id,teacherOpenId,student,course,kind,startAt,endAt,audioSec,mergedFileId,audioDeletedAt,transcript,rawTranscript`,
  );
  if (!doc || doc.teacherOpenId !== admin.openId || (doc.kind !== "lesson" && doc.kind !== "adhoc")) {
    return { status: 404 };
  }
  const now = Date.now();
  if (R.isRiskLessonExpired(doc, now)) {
    return { status: 410 };
  }
  const since = now - L.AUDIO_KEEP_MS;
  const playable = R.isPlayableAudioFile(doc._id, doc.mergedFileId);
  const [reviewData, audioUrl] = await Promise.all([
    pgRpc<{ sourceHash: string | null; version: number | null; items: R.RawTeacherRiskItem[] }>(
      "teacher_risk_lesson_items",
      { p_teacher: admin.openId, p_lesson: doc._id, p_since: since },
    ),
    playable ? signedUrl(doc.mergedFileId!, R.riskAudioTtlSec(doc.startAt, now)) : Promise.resolve(null),
  ]);
  const { parsed, differsFromEdited } = R.resolveRiskTranscript(doc, reviewData?.sourceHash);
  const rawItems = Array.isArray(reviewData?.items) ? reviewData.items : [];
  const items = rawItems
    .map((it) => R.buildTeacherRiskCard(it, parsed))
    .filter((card): card is R.TeacherRiskCard => card !== null)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return {
    status: 200,
    data: {
      lessonId: doc._id,
      student: doc.student ?? "",
      course: doc.course ?? "",
      kind: doc.kind === "adhoc" ? "adhoc" : "lesson",
      startAt: doc.startAt,
      endAt: doc.endAt,
      audioSec: doc.audioSec ?? null,
      audioUrl,
      differsFromEdited: items.length > 0 && differsFromEdited,
      items,
    },
  };
}

async function adminRiskLesson(id: string, admin: AdminSession) {
  const res = await fetchRiskDetail(id, admin);
  if (res.status === 404) return fail(404, "LESSON_NOT_FOUND", "没有找到这节课");
  if (res.status === 410) return fail(410, "EXPIRED", "这节课的录音和提醒已过期");
  return json(200, res.data);
}

/** 后台改家长总结 / 会议纪要文字：和老师在 App 里改的是同一份（editedSummary）；base 对不上说明 App 或别人刚改过 */
async function saveSummary(event: HttpEvent, id: string, admin: AdminSession) {
  const body = jsonBody(event);
  const text = typeof body.text === "string" ? body.text.replace(/\r/g, "").trim() : "";
  if (!text || text.length > 5000) return fail(400, "BAD_BODY", "总结不能为空，且不超过 5000 字");
  const [doc] = await pg<LessonDoc>("GET", LESSONS, `_id=${eq(id)}&select=_id,kind,teacherOpenId,student,studentIds,summary,editedSummary,audioVersion,stage`);
  if (!doc || !(await canOpen(admin, doc))) return fail(404, "LESSON_NOT_FOUND", "没有找到这节课");
  if (doc.stage === "removed" || body.audioVersion !== undefined && body.audioVersion !== (doc.audioVersion ?? 0)) return staleAudio();
  return writeSummary(doc, text, body.base, true);
}

/** 网页上改报告：先取可编辑的原始数据和版本号（rev = 报告 JSON 的 sha256），保存时版本对不上就拒绝 */
async function reportForEdit(token: string, admin: AdminSession) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return undefined;
  const [doc] = await pg<LessonDoc>("GET", LESSONS, `reportToken=${eq(token)}&stage=eq.done&limit=1&select=_id,teacherOpenId,student,studentIds,kind,startAt,report,rawReport,editedSummary,audioVersion`);
  return doc?.report && (await canOpen(admin, doc)) ? doc : undefined;
}
const reportRev = (report: unknown) => sha256(JSON.stringify(report));

async function getReportForEdit(token: string, admin: AdminSession) {
  const doc = await reportForEdit(token, admin);
  if (!doc) return fail(404, "NOT_FOUND", "没有找到这份报告，或这不是你的课");
  return json(200, { rev: reportRev(doc.report), report: doc.report, edited: doc.rawReport != null });
}

async function saveReport(event: HttpEvent, token: string, admin: AdminSession) {
  const body = jsonBody(event);
  const doc = await reportForEdit(token, admin);
  if (!doc) return fail(404, "NOT_FOUND", "没有找到这份报告，或这不是你的课");
  if (body.rev !== reportRev(doc.report)) return fail(409, "STALE", "报告刚被别人改过，请刷新后再改");
  const report = L.applyReportEdits(doc.kind, doc.report!, body.report);
  const patch: Partial<LessonDoc> = { report };
  if (doc.rawReport == null) patch.rawReport = doc.report; // 第一次改时留一份 AI 原稿
  // 会议纪要的文字版（App 里复制、飞书私信）由报告生成，跟着更新；老师在 App 里手改过的不动
  if (doc.kind === "meeting" && !doc.editedSummary) patch.summary = L.meetingText(report as L.MeetingReport, L.shMonthDay(doc.startAt));
  if (!(await pg("PATCH", LESSONS, versionGuard(doc) + "&select=_id", { ...patch, updatedAt: Date.now() })).length) return staleAudio();
  const [raw] = await pg<ClockArchiveRow>("GET", LESSONS, `_id=${eq(doc._id)}&select=student,course,kind,teacherName,startAt,endAt,finish,report,archiveStats:archive->stats,archiveParts:archive->parts,gapMinutes,audioSec`);
  const fresh = withClockArchive(raw);
  return json(200, { ...L.reportData(fresh), rev: reportRev(fresh.report) });
}

/** 超级管理员名单：创建者（环境变量）+ 后台加的；候选 = 登录过 App 或后台的老师 */
async function adminList() {
  const [admins, app, web] = await Promise.all([
    pg<{ openId: string; name: string; addedBy: string; addedAt: number }>("GET", ADMINS, "select=*&order=addedAt.asc"),
    pg<{ openId: string; name: string }>("GET", SESSIONS, "select=openId,name&limit=5000"),
    pg<{ openId: string; name: string }>("GET", ADMIN_SESSIONS, "select=openId,name&limit=5000"),
  ]);
  const names = new Map([...web, ...app].map((p) => [p.openId, p.name]));
  return json(200, {
    owners: adminOpenIds().map((openId) => ({ openId, name: names.get(openId) ?? "" })),
    admins,
    people: [...names].map(([openId, name]) => ({ openId, name })).sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
  });
}

async function setAdmin(method: string, openId: string, event: HttpEvent, admin: AdminSession) {
  if (adminOpenIds().includes(openId)) return fail(400, "OWNER", "创建者一直是超级管理员，不能在这里改");
  if (method === "DELETE") {
    await pg("DELETE", ADMINS, `openId=${eq(openId)}`);
    return json(200, { ok: true });
  }
  const name = String(jsonBody(event).name ?? "").trim().slice(0, 40);
  if (!name) return fail(400, "BAD_BODY", "缺少名字");
  await pg("POST", ADMINS, "on_conflict=openId", [{ openId, name, addedBy: admin.name, addedAt: Date.now() }], "resolution=merge-duplicates,return=minimal");
  return json(200, { ok: true });
}

function readPrompts(value: any): L.Prompts | null {
  const keys = ["rules", "parent", "report", "meeting"] as const;
  if (!value || keys.some((key) => typeof value[key] !== "string" || !value[key].trim() || value[key].length > 20_000)) return null;
  return { rules: value.rules.trim(), parent: value.parent.trim(), report: value.report.trim(), meeting: value.meeting.trim() };
}

async function savePrompts(event: HttpEvent, admin: AdminSession) {
  const body = jsonBody(event);
  const prompts = readPrompts(body.prompts);
  if (!prompts) return fail(400, "BAD_BODY", "四段提示词都不能为空，且每段不超过 20000 字");
  const live = await livePrompts();
  if (Number(body.base) !== live.version) return fail(409, "STALE", "提示词刚被别人更新过，请刷新后再改");
  const version = live.version + 1;
  try {
    await pg("POST", PROMPTS, "", [{ version, ...prompts, createdAt: Date.now(), createdBy: admin.name }], "return=minimal");
  } catch {
    return fail(409, "STALE", "提示词刚被别人更新过，请刷新后再改"); // 两人同时保存：主键冲突
  }
  return json(200, { version });
}

/** 用给定提示词试生成，不写库；素材 = 已有课程的转写，或直接给的转写文本 */
async function previewPrompts(event: HttpEvent, admin: AdminSession) {
  const body = jsonBody(event);
  const prompts = readPrompts(body.prompts);
  if (!prompts) return fail(400, "BAD_BODY", "四段提示词都不能为空，且每段不超过 20000 字");
  // 已有课程用它自己的信息；粘贴 / 上传的转写拼一节假课，课表时间 = 转写长度
  let doc: LessonDoc;
  if (typeof body.lessonId === "string") {
    const row = await getRow<LessonDoc>(LESSONS, body.lessonId);
    if (!row) return fail(404, "LESSON_NOT_FOUND", "没有找到这节课");
    doc = row;
  } else {
    const transcript = String(body.transcript ?? "");
    const last = [...transcript.matchAll(/-(\d+):(\d{2})\]/g)].at(-1);
    const secs = last ? Number(last[1]) * 60 + Number(last[2]) : 0;
    doc = { student: "", course: "", teacherName: admin.name, kind: "lesson", startAt: Date.now(), endAt: Date.now() + secs * 1000, audioSec: secs, gapMinutes: 0, transcript } as LessonDoc;
  }
  const transcript = doc.transcript ?? "";
  if (!transcript.trim()) return fail(400, "NO_TRANSCRIPT", "这节课还没有转写内容");
  if (transcript.length > 200_000) return fail(400, "TOO_LONG", "转写超过 20 万字");
  const monthDay = L.shMonthDay(doc.startAt);
  try {
    if (body.kind === "meeting") {
      const out = await meetingMinutes({ topic: doc.course || "会议", monthDay }, transcript, prompts.meeting);
      return json(200, { parentSummary: out.text, reportData: L.reportData({ ...doc, kind: "meeting", report: out.report, archive: null }) });
    }
    // 后台预览在一次 HTTP 请求里跑完三步，固定 DeepSeek（step-5 三步约 2 分钟，会撞网关超时）
    const out = await generate({ student: doc.student, course: doc.course, teacher: doc.teacherName, monthDay }, transcript, prompts, pausesOf(doc));
    return json(200, { parentSummary: out.parentSummary, reportData: L.reportData({ ...doc, kind: doc.kind === "meeting" ? "lesson" : doc.kind, report: out.report, archive: out.archive }) });
  } catch (error) {
    return fail(422, "GENERATE_FAILED", `生成失败：${(error as Error).message}`);
  }
}

// ---------- 老师的总结风格：老师改自己的，超级管理员改任何人的 ----------

/** 超级管理员拿全部老师的风格；老师只拿自己的。base / baseVersion = 线上通用版的家长总结和版本号，「从通用版开始改」用 */
async function listStyles(admin: AdminSession) {
  const mine = admin.role === "admin" ? "" : `&teacherOpenId=${eq(admin.openId)}`;
  const [styles, live] = await Promise.all([pg<StyleRow>("GET", STYLES, `select=*&order=teacherName.asc${mine}`), livePrompts()]);
  return json(200, { styles, base: live.parent, baseVersion: live.version });
}

/** 风格正文：只收字符串，统一换行、去首尾空白；空的或超长返回 null */
const styleText = (v: unknown) => {
  const t = typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim() : "";
  return t && t.length <= L.STYLE_MAX ? t : null;
};
const STALE_STYLE = () => fail(409, "STALE", "这份风格刚被别人改过（你的草稿会保留）");

/**
 * 保存 / 恢复通用版。base = 打开时看到的风格版本（updatedAt，没有风格是 0），写库时带条件，
 * 两个人同时改不会互相覆盖：新建靠主键冲突，更新和删除要求 updatedAt 仍是 base。
 * 从通用版起草的（base = 0）还要带 baseVersion：起草后通用版改过，先让人看过新版再存。
 */
async function setStyle(method: string, openId: string, event: HttpEvent, query: Record<string, string>, admin: AdminSession) {
  if (admin.role !== "admin" && openId !== admin.openId) return fail(403, "FORBIDDEN", "只能改自己的总结风格");
  const body = method === "PUT" ? jsonBody(event) : {};
  const base = Number(method === "PUT" ? body.base : query.base);
  if (!Number.isSafeInteger(base) || base < 0) return fail(400, "BAD_BODY", "缺少 base");
  const where = `teacherOpenId=${eq(openId)}&updatedAt=eq.${base}`;
  if (method === "DELETE") {
    if (!base) return json(200, { ok: true }); // 本来就是通用版
    const gone = await pg("DELETE", STYLES, where);
    return gone.length ? json(200, { ok: true }) : STALE_STYLE();
  }
  const parent = styleText(body.parent);
  if (!parent) return fail(400, "BAD_BODY", `总结风格不能为空，且不超过 ${L.STYLE_MAX} 字`);
  const teacherName = (typeof body.teacherName === "string" ? body.teacherName.trim().slice(0, 40) : "") || (openId === admin.openId ? admin.name : "");
  const row: StyleRow = { teacherOpenId: openId, teacherName, parent, updatedAt: Math.max(Date.now(), base + 1), updatedBy: admin.name };
  if (!base) {
    if (Number(body.baseVersion) !== (await livePrompts()).version) return fail(409, "STALE_BASE", "通用版刚更新过（你的草稿会保留）");
    try {
      await pg("POST", STYLES, "", [row], "return=minimal");
    } catch (error) {
      if (/失败：409 .*"code"\s*:\s*"23505"/.test((error as Error).message)) return STALE_STYLE(); // 主键冲突（PostgREST 原文里的 code 23505）：别人先建了
      throw error;
    }
    return json(200, { style: row });
  }
  const [saved] = await pg<StyleRow>("PATCH", STYLES, where, { parent, updatedAt: row.updatedAt, updatedBy: row.updatedBy, ...(teacherName ? { teacherName } : {}) });
  return saved ? json(200, { style: saved }) : STALE_STYLE();
}

/**
 * 试写：用这节课存好的课堂档案，按草稿只重写家长总结（第二步 A，约 10–15 秒），不写库。
 * 课必须是目标老师自己的课。按「存下去以后真正会怎么跑」试：这位老师还没有风格、草稿又和线上通用版一字不差 = 通用版（不套底线），
 * 否则 = 个人风格（套底线），和 lessonPrompts 一致。
 */
async function previewStyle(event: HttpEvent, admin: AdminSession) {
  const body = jsonBody(event);
  const parent = styleText(body.parent);
  if (!parent) return fail(400, "BAD_BODY", `总结风格不能为空，且不超过 ${L.STYLE_MAX} 字`);
  const doc = typeof body.lessonId === "string" ? await getRow<LessonDoc>(LESSONS, body.lessonId) : undefined;
  if (!doc || !canSee(admin, doc) || doc.teacherOpenId !== body.openId) return fail(404, "LESSON_NOT_FOUND", "没有找到这位老师的这节课");
  if (doc.stage !== "done" || !doc.archive || doc.kind === "meeting" || doc.kind === "merged") return fail(400, "NO_ARCHIVE", "这节课没有课堂档案，换一节试试");
  const [live, style] = await Promise.all([livePrompts(), styleOf(doc.teacherOpenId)]);
  if (!L.archiveUsable(doc.archive, doc.transcript, live.rules))
    return fail(400, "NO_ARCHIVE", "这节课的档案缺少当前转写的教学依据，请选择已核验的课程");
  try {
    const out = await L.writeSummary(chat, metaOf(doc), doc.archive, !style && parent === live.parent.trim() ? live : L.withStyle(live, { parent }), [doc.transcript ?? ""]);
    return json(200, { parentSummary: out.parentSummary, sent: doc.editedSummary || doc.summary || "" });
  } catch (error) {
    return fail(422, "GENERATE_FAILED", `生成失败：${(error as Error).message}`);
  }
}

/** 测试音频分块上传（每块 ≤ 2 MB，HTTP 访问层 body 有大小限制），finish 时按序拼回原文件再提交腾讯云识别 */
async function uploadPart(event: HttpEvent, uid: string, n: number) {
  const bytes = Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "latin1");
  if (!bytes.length || bytes.length > 2_000_000) return fail(400, "BAD_BODY", "分块为空或超过 2 MB");
  await putObject(`preview/${uid}/${n}`, bytes, "application/octet-stream");
  return json(200, { ok: true });
}

async function finishUpload(event: HttpEvent, uid: string) {
  const parts = Number(jsonBody(event).parts);
  if (!Number.isInteger(parts) || parts < 1 || parts > 100) return fail(400, "BAD_BODY", "parts 应为 1–100");
  const keys = Array.from({ length: parts }, (_, i) => `preview/${uid}/${i}`);
  const name = `preview/${uid}/audio`;
  await concatObjects(name, keys, "application/octet-stream");
  await removeObjects(keys);
  const task = await (await asrApi()).CreateRecTask({
    EngineModelType: process.env.ASR_ENGINE?.trim() || "16k_zh_en_2.0", ChannelNum: 1, SourceType: 0, Url: await signedUrl(name, 6 * 3600),
    SpeakerDiarization: 1, SpeakerNumber: 0, ResTextFormat: 2, ConvertNumMode: 1,
  });
  if (!task.Data?.TaskId) return fail(502, "ASR_FAILED", "腾讯云录音识别任务提交失败");
  return json(200, { taskId: task.Data.TaskId });
}

async function asrStatus(taskId: number) {
  const data = (await (await asrApi()).DescribeTaskStatus({ TaskId: taskId })).Data;
  if (data?.Status === 3) return json(200, { status: "failed", message: `识别失败：${data.ErrorMsg ?? ""}` });
  if (data?.Status !== 2) return json(200, { status: "pending" });
  return json(200, { status: "done", transcript: await withRoles(L.formatTranscript(data.ResultDetail, data.Result ?? "")) });
}

async function adminRoute(method: string, path: string, event: HttpEvent, query: Record<string, string>, admin: AdminSession) {
  if (method === "POST" && path === "/admin/schedule-sync") return manual.sync(event);
  const audio = path.match(/^\/admin\/lessons\/(rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16}|merged-[0-9a-f]{16})\/(version-preview|audio-(?:sign|part-sign|commit|cancel|check|rollback|remove))$/);
  if (audio && method === (audio[2] === "version-preview" ? "GET" : "POST"))
    return manual.route(audio[2].replace(/^audio-/, ""), audio[1], event, admin);
  if (method === "GET" && path === "/admin/me") return json(200, { name: admin.name, role: admin.role, openId: admin.openId });
  if (method === "GET" && path === "/admin/boot") return adminBoot(query, admin, event);
  if (method === "GET" && path === "/admin/lessons") return adminLessons(query, admin, event);
  if (method === "GET" && path === "/admin/risks") return adminRisks(admin, event);
  let rm = path.match(/^\/admin\/risks\/(rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16})$/);
  if (rm && method === "GET") return adminRiskLesson(rm[1], admin);
  if (method === "GET" && path === "/admin/people") return json(200, { people: await lessonPeople(admin) });
  if (method === "GET" && path === "/admin/report") return getReportForEdit(query.t ?? "", admin);
  if (method === "PUT" && path === "/admin/report") return saveReport(event, query.t ?? "", admin);
  let m = path.match(/^\/admin\/lessons\/(rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16}|merged-[0-9a-f]{16})(\/retry|\/transcript|\/summary)?$/);
  if (m && method === "GET" && !m[2]) return adminLesson(m[1], admin, event);
  if (m && method === "PUT" && m[2] === "/transcript") return saveTranscript(event, m[1], admin);
  if (m && method === "PUT" && m[2] === "/summary") return saveSummary(event, m[1], admin);
  if (m && method === "POST" && m[2] === "/retry") {
    const [doc] = await pg<LessonDoc>("GET", LESSONS, `_id=${eq(m[1])}&stage=neq.removed&select=_id,kind,teacherOpenId,student,studentIds,activeManualUploadId,audioVersion`);
    if (!doc && m[1].startsWith("rec")) {
      const single = (await manual.page(admin, {}, m[1])).lessons[0];
      if (single?.activeManualUpload && single.activeManualUpload.status !== "failed") return fail(409, "UPLOAD_BUSY", "这节课正在处理新录音");
    }
    if (!doc || !(await canOpen(admin, doc))) return fail(404, "LESSON_NOT_FOUND", "没有找到这节课");
    if (doc.activeManualUploadId) return fail(409, "UPLOAD_BUSY", "这节课正在处理新录音");
    // 腾讯兜底提交结果不明（started、没有任务号）：普通重试不动它（可能已收单，再提交会重复扣费），只有超级管理员到腾讯云核对后明确选一种：
    // resubmit = 确认没收单，下一步重提；数字 = 已收单，接回原任务号查结果。条件写入，重复点只生效一次
    if (doc.audioVersion !== undefined && m[1].startsWith("rec") && await pgRpc("manual_busy", { p_lesson_id: m[1] }))
      return fail(409, "UPLOAD_BUSY", "这节课正在处理新录音");
    const tencent = jsonBody(event).tencent;
    if (tencent !== undefined) {
      if (admin.role !== "admin") return fail(403, "FORBIDDEN", "只有超级管理员可以核对腾讯提交");
      const taskId = Number(tencent);
      if (tencent !== "resubmit" && !(Number.isSafeInteger(taskId) && taskId > 0)) return fail(400, "BAD_BODY", "请填腾讯云录音识别的任务号（数字）");
      const unsure = `${versionGuard(doc)}&activeManualUploadId=is.null&stage=in.(transcribing,failed)&asrTaskId=is.null&diar->>tencentSubmit=eq.started`;
      const [row] = await pg<Pick<LessonDoc, "diar" | "audioSec">>("GET", LESSONS, `${unsure}&select=diar,audioSec`);
      if (!row?.diar) return fail(409, "NOT_UNSURE", "这节课已经不在待核对状态，请刷新");
      if (tencent !== "resubmit") {
        // 接回前先向腾讯核对：查不到、已失败、或音频时长和这节课对不上（高峰时同时有几节课，按时间挑容易挑错行）→ 不写，课仍待核对
        const task = await (await asrApi()).DescribeTaskStatus({ TaskId: taskId }).then((r) => r.Data, () => null);
        if (!task || task.Status === 3) return fail(400, "BAD_TASK", "腾讯云查不到这个任务，或任务已失败，请核对任务号");
        if (task.AudioDuration != null && Math.abs(task.AudioDuration - (row.audioSec ?? 0)) > 5) return fail(400, "BAD_TASK", `这个任务的录音时长（${Math.round(task.AudioDuration)} 秒）和这节课（${row.audioSec ?? 0} 秒）对不上，请核对任务号`);
      }
      const patch = tencent === "resubmit"
        ? { diar: { ...row.diar, tencentSubmit: "failed" as const } }
        : { diar: { ...row.diar, tencentSubmit: "ok" as const }, asrTaskId: taskId, stage: "transcribing" as const, attempts: 0 };
      if (!(await pg("PATCH", LESSONS, `${unsure}&select=_id`, { ...patch, updatedAt: Date.now() })).length) return fail(409, "NOT_UNSURE", "这节课已经不在待核对状态，请刷新");
    }
    await pg("PATCH", LESSONS, `_id=${eq(m[1])}&stage=eq.failed&activeManualUploadId=is.null&lockedUntil=lt.${Date.now()}`, { attempts: 0 }, "return=minimal");
    // 从失败的那一步重跑：投给另一次调用（step-5 写总结约 50 s，会撞后台页面的超时）；投不出去才在本次请求里跑 40 秒，没跑完的交给回调 / 定时器
    if (!(await dispatchTick(m[1]))) await processLesson(m[1], Date.now() + 40_000);
    return json(200, { ok: true });
  }
  if (path === "/admin/styles" && method === "GET") return listStyles(admin);
  if (path === "/admin/styles/preview" && method === "POST") return previewStyle(event, admin);
  m = path.match(/^\/admin\/styles\/(ou_[A-Za-z0-9_-]{8,64})$/);
  if (m && (method === "PUT" || method === "DELETE")) return setStyle(method, m[1], event, query, admin);
  // 以下只给超级管理员：提示词、试生成、管理员名单
  if (admin.role !== "admin") return fail(403, "FORBIDDEN", "只有超级管理员可以操作");
  if (method === "GET" && path === "/admin/admins") return adminList();
  m = path.match(/^\/admin\/admins\/(ou_[A-Za-z0-9_-]{8,64})$/);
  if (m && (method === "PUT" || method === "DELETE")) return setAdmin(method, m[1], event, admin);
  if (method === "GET" && path === "/admin/prompts") {
    const rows = await pg<PromptRow>("GET", PROMPTS, "order=version.desc&limit=30");
    return json(200, { versions: rows.length ? rows.map(withMeeting) : [await livePrompts()] });
  }
  if (method === "POST" && path === "/admin/prompts") return savePrompts(event, admin);
  if (method === "POST" && path === "/admin/preview") return previewPrompts(event, admin);
  m = path.match(/^\/admin\/uploads\/([A-Za-z0-9_-]{8,40})\/(\d{1,2}|finish)$/);
  if (m && method === "POST") return m[2] === "finish" ? finishUpload(event, m[1]) : uploadPart(event, m[1], Number(m[2]));
  m = path.match(/^\/admin\/asr\/(\d{1,20})$/);
  if (m && method === "GET") return asrStatus(Number(m[1]));
  return fail(404, "NOT_FOUND", "接口不存在");
}

// ---------- 入口 ----------

/** 本次调用必须结束的时间（函数超时 300 s，留 20 s 写失败状态） */
let hardStop = Date.now() + 280_000;

export async function main(event: HttpEvent) {
  hardStop = Date.now() + 280_000;
  if (typeof event.httpMethod !== "string") {
    if (event.action === "manualReceipt" && event.receipt) {
      const { uploadId, nonce, taskId } = event.receipt;
      await manual.saveReceipt(uploadId, nonce, taskId);
      return { ok: true };
    }
    if (event.action === "classroomReview") {
      const { lessonId, issuedAt, signature } = event;
      if (!lessonId || !RECORDING_ID.test(lessonId) || typeof issuedAt !== "number" || Math.abs(Date.now() - issuedAt) > 600_000 ||
          typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature) ||
          !timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(reviewSignature(lessonId, issuedAt), "hex"))) return { ok: false, error: "UNAUTHORIZED" };
      const result = await processReview(lessonId, hardStop - 20_000);
      return { ok: true, status: result.status };
    }
    if (event.action === "stepAsr") {
      const { lessonId, run, issuedAt, signature } = event;
      const delay = Number(event.delay);
      if (!lessonId || !RECORDING_ID.test(lessonId) || typeof run !== "string" || !/^[0-9a-f]{16}$/.test(run) || typeof issuedAt !== "number" || Math.abs(Date.now() - issuedAt) > 600_000 ||
          !Number.isInteger(delay) || delay < 0 || delay > 30 || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature) ||
          !timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(stepSignature(lessonId, run, delay, issuedAt), "hex"))) return { ok: false, error: "UNAUTHORIZED" };
      return await stepAsr(lessonId, run, delay);
    }
    if (event.action === "rebuild" && event.lessonId) {
      const prompts = readPrompts(event.prompts);
      if (event.prompts != null && !prompts) return { ok: false, error: "重建提示词无效，请检查试跑版本" };
      return await rebuild(event.lessonId, prompts ?? undefined);
    }
    if (event.action === "ride" && (Array.isArray(event.lessonIds) || Array.isArray(event.manualUploadIds))) {
      const ids = (Array.isArray(event.lessonIds) ? event.lessonIds : []).filter((id): id is string =>
        typeof id === "string" && (RECORDING_ID.test(id) || L.isMergedId(id)));
      await manual.processIds(event.manualUploadIds, hardStop - 40_000).catch(() => console.warn("手动任务待下次兜底"));
      await processPending([...new Set(ids)].slice(0, PIGGYBACK_BATCH));
      if (event.notices) {
        await sendPendingNotices().catch((error) => console.error("补发总结私信失败", error));
        await sendPendingFallbackDms().catch((error) => console.error("补发兜底私信失败", error));
      }
      if (event.reviews) {
        await retryReviews(4).catch(() => console.warn("复盘随行补投稍后重试"));
      }
      return { ok: true };
    }
    if (event.Type === "Timer" || event.TriggerName || event.action === "tick") {
      if (!event.lessonId && (event.Type === "Timer" || event.TriggerName)) {
        await retryReviews().catch(() => console.warn("复盘补投递稍后重试"));
      }
      await runPipeline(event.lessonId);
      return { ok: true };
    }
    return { ok: false, error: "UNKNOWN_ACTION" };
  }
  try {
    const method = event.httpMethod.toUpperCase();
    const path = (event.path ?? "").replace(/^\/classroom-api(?=\/|$)/, "").replace(/\/$/, "") || "/";
    const query = event.queryStringParameters ?? {};
    if (method === "GET" && path === "/auth/start") return await authStart();
    if (method === "GET" && path === "/auth/callback") return await authCallback(query, event);
    if (method === "GET" && path === "/auth/poll") return await authPoll(query.state ?? "", wantsSignedSession(event));
    if (method === "GET" && path === "/report") return await getReport(query.t ?? "", event);
    if (method === "POST" && path === "/asr/callback") return await asrCallback(query);
    if (method === "GET" && path === "/admin/login") {
      const targetKind = query.to === "workbench" ? "workbench" : "admin";
      return redirect((await authorizeUrl(targetKind, undefined, targetKind === "admin" ? query.next : undefined)).url);
    }
    if (path.startsWith("/fupan/")) return await reviewRoute(method, path.slice("/fupan".length), event, query);
    if (path === "/wb-form") return await formRoute(method, event, query);
    if (path.startsWith("/wb/")) return await workbenchRoute(method, path, event, query);
    if (path.startsWith("/admin/")) {
      const admin = await authenticateAdmin(event);
      if (!admin) return fail(401, "UNAUTHORIZED", "登录已失效，请重新用飞书登录");
      return await adminRoute(method, path, event, query, admin);
    }

    // 课表和分块上传地址（第一块除外）只验签名令牌、不查库
    const stateless = (method === "GET" && path === "/schedule") || (method === "POST" && /^\/lessons\/[^/]+\/part-url$/.test(path) && query.first !== "1");
    const auth = await authenticate(event, stateless);
    if (!auth) return fail(401, "UNAUTHORIZED", "登录已失效，请重新使用飞书登录");
    const response = await desktopRoute(method, path, event, query, auth.session);
    if (response.statusCode < 400 && auth.renewal) {
      return { ...response, headers: { ...response.headers, "x-classroom-session": auth.renewal } };
    }
    return response;
  } catch (error) {
    if ((error as Error).message === "AUDIO_EXPIRED") return fail(410, "EXPIRED", "云端原录音已过保留期");
    if ((error as Error).message?.includes("SOURCES_CHANGED")) return fail(409, "SOURCES_CHANGED", "源课已变化，请刷新后重新选择");
    if ((error as Error).message?.includes("UPLOAD_BUSY")) return ownFail("UPLOAD_BUSY");
    console.error(error);
    return fail(500, "INTERNAL", "服务暂时不可用，请稍后重试");
  }
}

async function desktopRoute(method: string, path: string, event: HttpEvent, query: Record<string, string>, session: Session) {
  if (method === "GET" && path === "/me") return json(200, { teacher: { name: session.name, id: teacherIdOf(session.openId) } });
  if (method === "GET" && (path === "/lessons" || path === "/schedule")) return await listLessons(session, path === "/schedule");

  const review = path.match(/^\/lessons\/(rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16})\/review-audio$/);
  if (review && method === "GET") return await reviewAudio(session, review[1]);

  const merge = path.match(/^\/merges\/(merged-[0-9a-f]{16})$/);
  if (merge && method === "POST") return await saveMerge(event, session, merge[1]);

  const match = path.match(/^\/lessons\/(rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16}|merged-[0-9a-f]{16})\/(segments\/(\d{1,5})|finish|upload-url|part-url|diar-url|summary|copied|discard)$/);
  if (match) {
    const [, id, action, seq] = match;
    if (L.isMergedId(id) && (seq !== undefined || action === "finish" || action === "upload-url" || action === "part-url")) return fail(404, "NOT_FOUND", "接口不存在"); // 合并反馈没有录音
    if (method === "POST" && seq !== undefined) return await uploadSegment(event, session, id, Number(seq));
    if (method === "POST" && action === "part-url") {
      const first = query.first === "1";
      const response = await signPart(event, session, id, Number(query.n), first);
      if (first && response.statusCode === 200) await piggyback(id); // 只在本来就查了库的第一块顺带推进待办
      return response;
    }
    if (method === "POST" && action === "diar-url") return await signDiarUpload(event, session, id, query.sha ?? "");
    if (method === "POST" && (action === "upload-url" || action === "finish")) {
      const response = action === "upload-url" ? await signUpload(event, session, id, query.kind ?? "") : await finishLesson(event, session, id);
      if (response.statusCode === 200) await piggyback(id);
      return response;
    }
    if (method === "PUT" && action === "summary") {
      const { text, base, audioVersion } = jsonBody(event);
      if (typeof text !== "string" || !text.trim() || text.length > 5000) return fail(400, "BAD_BODY", "总结不能为空，且不超过 5000 字");
      return await ownedPatch(id, session, { editedSummary: text }, base, audioVersion);
    }
    // 合上的课共用一个「已复制」：一位老师复制了，其他老师也看到已复制，家长只发一次（12-12 用户定）
    if (method === "POST" && action === "copied") return await ownedPatch(id, session, { copied: true });
    if (method === "POST" && action === "discard") return await discardLesson(session, id);
  }
  return fail(404, "NOT_FOUND", "接口不存在");
}
