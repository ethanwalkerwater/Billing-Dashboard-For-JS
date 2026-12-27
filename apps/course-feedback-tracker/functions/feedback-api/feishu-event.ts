import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

import { KEY_FIELD_IDS, isRelevantAction } from "../../../schedule-blacklist/src/domain/blacklist";
import type { RecordAction } from "../../../schedule-blacklist/src/domain/blacklist";

export interface FeishuEventEnvelope {
  type?: string;
  challenge?: string;
  token?: string;
  header?: { token?: string; event_type?: string; event_id?: string };
  event?: {
    /** drive.file.bitable_record_changed_v1：变更发生在哪张表 */
    table_id?: string;
    action_list?: RecordAction[];
    [key: string]: unknown;
  };
}

export type VerifyResult =
  | { ok: true; challenge: string; payload?: undefined; signed?: undefined }
  /** signed：这次回调带了签名头并且验过了（只有它能证明报文来自飞书，排课黑名单转发只认它） */
  | { ok: true; challenge?: undefined; payload: FeishuEventEnvelope; signed: boolean }
  | { ok: false; reason: string };

export function headerValue(headers: Record<string, string>, name: string): string {
  const match = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return match?.[1] ?? "";
}

/** 飞书事件加密：AES-256-CBC，key = sha256(encryptKey)，前 16 字节是 IV。 */
export function decryptFeishuPayload(encrypted: string, encryptKey: string): string {
  const buffer = Buffer.from(encrypted, "base64");
  const key = createHash("sha256").update(encryptKey).digest();
  const decipher = createDecipheriv("aes-256-cbc", key, buffer.subarray(0, 16));
  return Buffer.concat([decipher.update(buffer.subarray(16)), decipher.final()]).toString("utf8");
}

/** 签名：sha256(timestamp + nonce + encryptKey + body)，十六进制。 */
export function feishuSignature(input: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  body: string;
}): string {
  return createHash("sha256")
    .update(input.timestamp + input.nonce + input.encryptKey + input.body)
    .digest("hex");
}

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyFeishuEvent(input: {
  body: string;
  headers: Record<string, string>;
  encryptKey?: string;
  verificationToken?: string;
}): VerifyResult {
  if (!input.body) return { ok: false, reason: "EMPTY_BODY" };

  let parsed: FeishuEventEnvelope & { encrypt?: string };
  try {
    parsed = JSON.parse(input.body);
  } catch {
    return { ok: false, reason: "BAD_JSON" };
  }

  // 配了 Encrypt Key 就必须能证明是飞书发的，否则任何人都能伪造答卷事件：
  // 带了签名头就验签；飞书保存请求地址时的 url_verification 不一定带签名头，这时要求报文是加密的——
  // 用 Encrypt Key 解得开、里面的 Verification Token 又对得上，只有飞书做得到。
  let signed = false;
  if (input.encryptKey) {
    const timestamp = headerValue(input.headers, "x-lark-request-timestamp");
    const nonce = headerValue(input.headers, "x-lark-request-nonce");
    const signature = headerValue(input.headers, "x-lark-signature");
    if (timestamp && nonce && signature) {
      const expected = feishuSignature({ timestamp, nonce, encryptKey: input.encryptKey, body: input.body });
      if (!safeEqual(expected, signature)) return { ok: false, reason: "BAD_SIGNATURE" };
      signed = true;
    } else if (!parsed.encrypt || !input.verificationToken) {
      return { ok: false, reason: "MISSING_SIGNATURE" };
    }
  }

  if (parsed.encrypt) {
    if (!input.encryptKey) return { ok: false, reason: "ENCRYPTED_WITHOUT_KEY" };
    try {
      parsed = JSON.parse(decryptFeishuPayload(parsed.encrypt, input.encryptKey));
    } catch {
      return { ok: false, reason: "BAD_ENCRYPTION" };
    }
  }

  const token = parsed.token ?? parsed.header?.token ?? "";
  if (input.verificationToken && !safeEqual(input.verificationToken, token)) {
    return { ok: false, reason: "BAD_TOKEN" };
  }

  if (parsed.type === "url_verification" && parsed.challenge) {
    return { ok: true, challenge: parsed.challenge };
  }
  return { ok: true, payload: parsed, signed };
}

/**
 * 课表的记录变更要不要转给排课黑名单（apps/schedule-blacklist）。不是课表的表返回 null，交给原来的答卷逻辑；
 * 是课表但没有要查的改动（只改了日历 ID、删记录…）返回空数组，不用叫醒 blacklist-api。
 * 老师 / 学生 / 上课时间的字段 ID 和 blacklist-api 用同一份（KEY_FIELD_IDS）；改了那个文件要连 feedback-api 一起部署。
 */
export function scheduleActionsToForward(payload: FeishuEventEnvelope | undefined, input: { scheduleTableId?: string; watchedFieldIds?: string[] }): RecordAction[] | null {
  const event = payload?.event;
  if (!event?.table_id || !input.scheduleTableId || event.table_id !== input.scheduleTableId) return null;
  const watched = new Set(input.watchedFieldIds ?? Object.values(KEY_FIELD_IDS));
  return (event.action_list ?? []).filter((action) => isRelevantAction(action, watched));
}

/**
 * 转给 blacklist-api，决定回飞书什么状态码。本次回调没验过签名头（signed=false）或没配内部密钥就不转：
 * 否则谁都能伪造事件让它去读课表。下游失败回 500 让飞书重推（15 秒到 6 小时内重试几次），
 * 发过的卡 blacklist-api 靠「提醒记录」跳过，不会重复。
 */
export async function forwardToBlacklist(input: {
  payload: FeishuEventEnvelope;
  actions: RecordAction[];
  key?: string;
  signed: boolean;
  call: (data: Record<string, unknown>) => Promise<unknown>;
  log?: (message: string) => void;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!input.key || !input.signed || input.actions.length === 0) return { status: 200, body: { ok: true, ignored: true } };
  const operator = input.payload.event?.operator_id as { open_id?: string } | undefined;
  const eventId = input.payload.header?.event_id;
  try {
    const result = (await input.call({ action: "schedule-change", key: input.key, actions: input.actions, operatorOpenId: operator?.open_id, eventId })) as { ok?: boolean } | undefined;
    if (result?.ok) return { status: 200, body: { ok: true, blacklist: result } };
    input.log?.(`排课黑名单处理失败 ${eventId ?? "-"} ${JSON.stringify(result)}`);
    return { status: 500, body: { ok: false, blacklist: result ?? null } };
  } catch (error) {
    input.log?.(`转发课表变更失败 ${eventId ?? "-"} ${error instanceof Error ? error.message : error}`);
    return { status: 500, body: { ok: false } };
  }
}

/**
 * 同一批变更也转给菁仕课表（apps/schedule）：它要跟着改任何一个字段，所以不按字段筛，只带 record_id，内容由它回读飞书。
 * 没配 SCHEDULE_INTERNAL_KEY 就不转。失败回 500 让飞书重推；重推时两边都不会重复处理。
 */
export async function forwardToSchedule(input: {
  payload: FeishuEventEnvelope;
  scheduleTableId?: string;
  key?: string;
  signed: boolean;
  call: (data: Record<string, unknown>) => Promise<unknown>;
  log?: (message: string) => void;
}): Promise<boolean> {
  const event = input.payload.event;
  if (!input.key || !input.signed || !input.scheduleTableId || event?.table_id !== input.scheduleTableId) return true;
  const rids = [...new Set((event.action_list ?? []).map((action) => action.record_id).filter(Boolean))];
  if (!rids.length) return true;
  try {
    const result = (await input.call({ action: "feishu-change", key: input.key, rids })) as { ok?: boolean } | undefined;
    if (result?.ok) return true;
    input.log?.(`菁仕课表没有跟上这次变更 ${JSON.stringify(result)}`);
  } catch (error) {
    input.log?.(`转发给菁仕课表失败 ${error instanceof Error ? error.message : error}`);
  }
  return false;
}
