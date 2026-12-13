import assert from "node:assert/strict";
import { test } from "node:test";

import { main } from "../functions/planning-api";
import { customUserId } from "../../course-feedback-tracker/src/server/feishu-login";

test("超级管理员可从飞书添加未登录的老师，首次登录仍须开通", async (t) => {
  const openId = "ou_1234567890abcdef1234567890abcdef";
  const uid = customUserId(openId);
  const member = { user_id: uid, name: "飞书测试老师", active: true, role: null, is_super: false };
  const profile = { open_id: openId, name: member.name };
  const superAdmin = { user_id: "admin", active: true, role: "admin", is_super: true };
  const planner = { user_id: "planner", active: true, role: "planner", is_super: false };
  const members = new Map<string, typeof superAdmin | typeof member>([["admin", superAdmin], ["planner", planner]]);
  const originalEnv = process.env;
  t.after(() => { process.env = originalEnv; });
  process.env = {
    ...process.env,
    TCB_CONTEXT_KEYS: "TCB_UUID",
    TCB_UUID: planner.user_id,
    CLOUDBASE_ENV_ID: "test",
    CLOUDBASE_API_KEY: "test",
    FEISHU_APP_ID: "test",
    FEISHU_APP_SECRET: "test",
  };

  let feishuCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "open.feishu.cn") {
      feishuCalls++;
      const path = url.pathname;
      if (path.endsWith("/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "test" });
      if (path.endsWith("/departments/0/children")) {
        return Response.json({ code: 0, data: { items: [{ open_department_id: "od_test", name: "规划部" }] } });
      }
      if (path.endsWith("/find_by_department")) {
        const dept = url.searchParams.get("department_id");
        const items = dept === "od_test" || url.searchParams.has("page_token") ? [profile] : [];
        return Response.json({ code: 0, data: { items, has_more: dept === "0" && !url.searchParams.has("page_token"), page_token: "next" } });
      }
      assert.ok(path.endsWith(`/users/${openId}`));
      return Response.json({ code: 0, data: { user: profile } });
    }
    assert.equal(url.hostname, "test.api.tcloudbasegateway.com");
    assert.ok(url.pathname.endsWith("/planning_members"));
    const id = url.searchParams.get("user_id")?.slice(3);
    if (init?.method === "POST") {
      const [row] = JSON.parse(String(init.body));
      if (members.has(row.user_id)) return Response.json([]);
      const saved = { role: null, is_super: false, ...row };
      members.set(saved.user_id, saved);
      return Response.json([saved]);
    }
    const row = members.get(id ?? "");
    if (init?.method === "PATCH") {
      if (!row || row.role || row.is_super || row.active) return Response.json([]);
      Object.assign(row, JSON.parse(String(init.body)));
    }
    return Response.json(row ? [row] : []);
  });

  assert.equal((await main({ action: "feishu-teachers" })).ok, false);
  assert.equal((await main({ action: "add-feishu-teacher", openId })).ok, false);
  assert.equal(feishuCalls, 0);
  process.env.TCB_UUID = superAdmin.user_id;
  assert.deepEqual(await main({ action: "feishu-teachers" }), {
    ok: true, teachers: [{ openId, userId: uid, name: member.name, departments: ["规划部"] }],
  });
  assert.deepEqual(await main({ action: "add-feishu-teacher", openId }), { ok: true, member });
  assert.deepEqual(await main({ action: "add-feishu-teacher", openId }), { ok: true, member });
  process.env.TCB_UUID = uid;
  assert.deepEqual(await main({ action: "join" }), { ok: true, member });
  assert.deepEqual(await main({ action: "sign-download" }), { ok: false, error: "还没开通学业规划" });

  process.env.TCB_UUID = superAdmin.user_id;
  members.set(uid, { ...member, name: "申请时的名字", active: false });
  assert.deepEqual(await main({ action: "add-feishu-teacher", openId }), { ok: true, member });

  const stopped = { ...member, role: "planner", active: false };
  members.set(uid, stopped);
  assert.equal((await main({ action: "add-feishu-teacher", openId })).ok, false);
  assert.deepEqual(members.get(uid), stopped);
});
