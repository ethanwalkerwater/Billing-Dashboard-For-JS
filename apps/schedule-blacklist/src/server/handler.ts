/** blacklist-api 的分发和权限：入口文件只负责接线，这里可以直接测。 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { InputError, addPair, handleScheduleChange, loadAll, loadPairs, removePair } from "./service";
import type { Deps, Restore } from "./service";

export class AuthError extends Error {}

export interface AdminRow {
  display_name?: string | null;
  email?: string | null;
  role?: string | null;
}

export interface HandlerDeps {
  /** 当前登录的 CloudBase uid；匿名或没登录返回 undefined */
  currentUid: () => string | undefined;
  /** 查 feedback_admins（active=true）里这个 uid 的一行 */
  findAdmin: (uid: string) => Promise<AdminRow | undefined>;
  internalKey: string | undefined;
  service: () => Deps;
  log: (message: string) => void;
}

export interface BlacklistEvent {
  action?: string;
  key?: string;
  actions?: unknown;
  operatorOpenId?: string;
  eventId?: string;
  teacher?: unknown;
  studentId?: unknown;
  reason?: unknown;
  restoreToken?: unknown;
  id?: unknown;
}

function sameKey(given: unknown, expected: string | undefined): boolean {
  if (!expected || expected.length < 32 || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * 撤销删除用的凭据：删的时候服务端签一份原记录快照（老师、学生和显示名、原因、原添加人、原时间，10 分钟有效），
 * 撤销时原样带回就按快照恢复（老师已从课表选项移除、学员已删的也能恢复）。前端自己填不了别人的名字。
 */
function signRestore(key: string, p: { teacher: string; studentId: string; studentName: string; studentCode: string; reason: string; addedBy: string; addedAt: number | null }, now: number): string {
  const body = { teacher: p.teacher, studentId: p.studentId, studentName: p.studentName, studentCode: p.studentCode, reason: p.reason, addedBy: p.addedBy, addedAt: p.addedAt, exp: now + 10 * 60_000 };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}

export function verifyRestore(key: string | undefined, token: unknown, input: { teacher?: unknown; studentId?: unknown }, now: number): Restore | undefined {
  if (!key || typeof token !== "string" || token.length > 2000) return undefined;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return undefined;
  const expected = createHmac("sha256", key).update(payload).digest("base64url");
  if (expected.length !== sig.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return undefined;
  try {
    const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { teacher: string; studentId: string; studentName: string; studentCode: string; reason: string; addedBy: string; addedAt: number | null; exp: number };
    if (body.exp < now || body.teacher !== input.teacher || body.studentId !== input.studentId || !body.addedAt) return undefined;
    return { reason: body.reason ?? "", addedBy: body.addedBy, addedAt: body.addedAt, studentName: body.studentName ?? "", studentCode: body.studentCode ?? "" };
  } catch {
    return undefined;
  }
}

/** 只放行 role 是 admin / super 的账号；老师账号（teacher）看不到谁不能和谁排。返回显示名，记进「添加人」 */
async function requireAdmin(h: HandlerDeps): Promise<string> {
  const uid = h.currentUid();
  if (!uid) throw new AuthError("LOGIN");
  const row = await h.findAdmin(uid);
  if (!row || (row.role !== "admin" && row.role !== "super")) throw new AuthError("NO_ACCESS");
  return row.display_name?.trim() || row.email?.split("@")[0] || "教务";
}

export function createHandler(h: HandlerDeps) {
  return async function handle(event: BlacklistEvent) {
    try {
      if (event.action === "schedule-change") {
        if (!sameKey(event.key, h.internalKey)) return { ok: false, error: "FORBIDDEN" };
        const result = await handleScheduleChange(h.service(), { actions: event.actions as never, operatorOpenId: event.operatorOpenId, eventId: event.eventId });
        return { ok: result.failed === 0, ...result };
      }
      const me = await requireAdmin(h);
      switch (event.action) {
        case "list":
          return { ok: true, me, ...(await loadAll(h.service())) };
        case "pairs":
          return { ok: true, pairs: await loadPairs(h.service()) };
        case "add": {
          const restore = verifyRestore(h.internalKey, event.restoreToken, event, h.service().now());
          return { ok: true, ...(await addPair(h.service(), event, me, restore)) };
        }
        case "remove": {
          const removed = await removePair(h.service(), event.id);
          const restoreToken = removed && h.internalKey ? signRestore(h.internalKey, removed, h.service().now()) : undefined;
          return { ok: true, restoreToken };
        }
        default:
          return { ok: false, error: `未知操作：${event.action ?? "(空)"}` };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 字段不能叫 code：CloudBase js-sdk 见到返回值里有 code 就当调用失败直接抛错
      if (error instanceof AuthError) return { ok: false, reason: message, error: message === "LOGIN" ? "请先登录" : "只有教务能看排课黑名单" };
      if (error instanceof InputError) return { ok: false, error: message };
      // 内部错误原文只进日志，页面上给一句人话
      h.log(message);
      return { ok: false, error: "服务暂时出错，请稍后再试" };
    }
  };
}
