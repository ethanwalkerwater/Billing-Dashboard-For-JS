import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { feishuSignature, forwardToBlacklist, forwardToSchedule, scheduleActionsToForward, verifyFeishuEvent } from "../functions/feedback-api/feishu-event";

const opts = { scheduleTableId: "tblSched", watchedFieldIds: ["fldT", "fldS", "fldStart"] };
const payload = (table_id: string, action_list: unknown[]) => ({ event: { table_id, action_list } }) as never;

test("课表以外的表不转（交给答卷逻辑）", () => {
  assert.equal(scheduleActionsToForward(payload("tblAnswers", [{ record_id: "rec1", action: "record_added" }]), opts), null);
  assert.equal(scheduleActionsToForward(undefined, opts), null);
  assert.equal(scheduleActionsToForward(payload("tblSched", []), { ...opts, scheduleTableId: undefined }), null);
});

test("课表：只转新增和改了老师 / 学生 / 上课时间的；只改日历字段、删记录的不叫醒 blacklist-api", () => {
  const actions = [
    { record_id: "recA", action: "record_added" },
    { record_id: "recB", action: "record_edited", after_value: [{ field_id: "fldCal" }] },
    { record_id: "recC", action: "record_edited", after_value: [{ field_id: "fldS" }] },
    { record_id: "recD", action: "record_deleted" },
  ];
  assert.deepEqual(scheduleActionsToForward(payload("tblSched", actions), opts)?.map((a) => a.record_id), ["recA", "recC"]);
  assert.deepEqual(scheduleActionsToForward(payload("tblSched", [actions[1]]), opts), []);
});

test("默认用排课黑名单的 KEY_FIELD_IDS（和 blacklist-api 同一份）", () => {
  const actions = [{ record_id: "recA", action: "record_edited", after_value: [{ field_id: "fldhDm6wYP" }] }, { record_id: "recB", action: "record_edited", after_value: [{ field_id: "fldCal" }] }];
  assert.deepEqual(scheduleActionsToForward(payload("tblSched", actions), { scheduleTableId: "tblSched" })?.map((a) => a.record_id), ["recA"]);
});

const ev = { header: { event_id: "ev1" }, event: { table_id: "tblSched", operator_id: { open_id: "ou_me" } } } as never;
const one = [{ record_id: "recA", action: "record_added" }];

test("转发：成功 200；业务失败 500；调用异常 500（飞书会重推）", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const ok = await forwardToBlacklist({ payload: ev, actions: one, key: "k", signed: true, call: async (d) => (calls.push(d), { ok: true, alerts: 1 }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls[0], { action: "schedule-change", key: "k", actions: one, operatorOpenId: "ou_me", eventId: "ev1" });
  assert.equal((await forwardToBlacklist({ payload: ev, actions: one, key: "k", signed: true, call: async () => ({ ok: false, failed: 1 }) })).status, 500);
  assert.equal((await forwardToBlacklist({ payload: ev, actions: one, key: "k", signed: true, call: async () => { throw new Error("timeout"); } })).status, 500);
});

test("转发：没有要查的改动、没配内部密钥、没配验签，都不调用 blacklist-api", async () => {
  let called = 0;
  const call = async () => (called++, { ok: true });
  for (const args of [{ actions: [], key: "k", signed: true }, { actions: one, key: undefined, signed: true }, { actions: one, key: "k", signed: false }]) {
    const r = await forwardToBlacklist({ payload: ev, call, ...args });
    assert.equal(r.status, 200);
  }
  assert.equal(called, 0);
});

test("验签和转发接起来：带签名头且验过才转；只有加密报文没签名头的课表事件不调用 blacklist-api", async () => {
  const encryptKey = "ek";
  const body = JSON.stringify({ header: { event_id: "ev1", token: "vt" }, event: { table_id: "tblSched", action_list: [{ record_id: "recA", action: "record_added" }] } });
  const headers = { "x-lark-request-timestamp": "1", "x-lark-request-nonce": "n", "x-lark-signature": feishuSignature({ timestamp: "1", nonce: "n", encryptKey, body }) };
  let called = 0;
  const run = async (h: Record<string, string>) => {
    const verified = verifyFeishuEvent({ body, headers: h, encryptKey, verificationToken: "vt" });
    if (!verified.ok || !verified.payload) return verified.ok ? "challenge" : verified.reason;
    const actions = scheduleActionsToForward(verified.payload, { scheduleTableId: "tblSched", watchedFieldIds: ["fldT"] }) ?? [];
    return (await forwardToBlacklist({ payload: verified.payload, actions, key: "k", signed: verified.signed, call: async () => (called++, { ok: true }) })).status;
  };
  assert.equal(await run(headers), 200);
  assert.equal(called, 1);
  assert.equal(await run({}), "MISSING_SIGNATURE"); // 没签名头又不是加密报文：直接 401
  assert.equal(called, 1);
  // 加密报文、token 对得上、但没有签名头：验证放行（url_verification 兼容），课表事件不转
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(encryptKey).digest(), iv);
  const encrypted = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(body), cipher.final()]).toString("base64") });
  const verified = verifyFeishuEvent({ body: encrypted, headers: {}, encryptKey, verificationToken: "vt" });
  assert.ok(verified.ok && verified.payload && verified.signed === false);
  if (verified.ok && verified.payload) {
    const actions = scheduleActionsToForward(verified.payload, { scheduleTableId: "tblSched", watchedFieldIds: ["fldT"] }) ?? [];
    assert.equal((await forwardToBlacklist({ payload: verified.payload, actions, key: "k", signed: verified.signed, call: async () => (called++, { ok: true }) })).status, 200);
  }
  assert.equal(called, 1, "没签名头的课表事件不调用 blacklist-api");
});

test("转给菁仕课表：不按字段筛，只带 record_id；没配密钥或没验签不转；失败要让飞书重推", async () => {
  const payload = { event: { table_id: "tblS", action_list: [{ action: "record_edited", record_id: "recA" }, { action: "record_deleted", record_id: "recB" }, { action: "record_edited", record_id: "recA" }] } } as never;
  const calls: Record<string, unknown>[] = [];
  const base = { payload, scheduleTableId: "tblS", key: "k", signed: true, call: async (d: Record<string, unknown>) => (calls.push(d), { ok: true }) };
  assert.equal(await forwardToSchedule(base), true);
  assert.deepEqual(calls, [{ action: "feishu-change", key: "k", rids: ["recA", "recB"] }]);
  for (const skip of [{ key: undefined }, { signed: false }, { scheduleTableId: "tblOther" }]) assert.equal(await forwardToSchedule({ ...base, ...skip }), true);
  assert.equal(calls.length, 1);
  assert.equal(await forwardToSchedule({ ...base, call: async () => ({ ok: false }) }), false);
  assert.equal(await forwardToSchedule({ ...base, call: async () => { throw new Error("超时"); } }), false);
});
