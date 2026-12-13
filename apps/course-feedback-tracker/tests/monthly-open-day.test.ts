import assert from "node:assert/strict";
import { test } from "node:test";

import { STUDENT_IDENTITY } from "../src/domain/monthly-feedback";
import { monthlyLinkToken } from "../src/server/monthly-feedback";
import type { MonthlyTaskRow } from "../src/server/monthly-feedback";

// 单独一个文件：feedback-api 的数据库客户端会记住第一次 import 时的 fetch，和别的 HTTP 测试放一起会串
const secret = "unit-test-secret";
const task: MonthlyTaskRow = {
  task_id: "task-a", course_month: "2026-11", collection_month: "2026-12", student_name: "小禾",
  teacher_canonical_name: "甲老师", course_names: ["英语"], student_response_id: null, parent_response_id: null, closed: false,
};

test("15 号前用本月链接打开上个月名单、过了零点再交，仍按上个月的任务收", async (t) => {
  const settings = {
    PUBLIC_TOKEN_PEPPER: secret, CLOUDBASE_ENV_ID: "test-env", CLOUDBASE_API_KEY: "mock",
    FEISHU_APP_ID: "mock", FEISHU_APP_SECRET: "mock", FEISHU_SCHEDULE_APP_TOKEN: "mock",
    FEISHU_SCHEDULE_TABLE_ID: "mock", FEISHU_STUDENT_TABLE_ID: "mock", FEISHU_FEEDBACK_APP_TOKEN: "mock",
    FEISHU_RESPONSE_TABLE_ID: "mock", FEISHU_FORM_URL: "https://example.com",
  };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const november = { ...task, task_id: "ft_202611_a" };
  const december = { ...task, task_id: "ft_202612_a", course_month: "2026-12", collection_month: "2027-01" };
  const reads: string[] = [];
  const confirmed: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/feedback_monthly_link_tasks")) {
      const month = url.searchParams.get("course_month")!.slice(3);
      reads.push(month);
      return Response.json(month === "2026-11" ? [november] : [december]);
    }
    if (url.pathname.endsWith("/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "mock" });
    if (url.pathname.endsWith("/records/search")) {
      return Response.json({ code: 0, data: { items: [{ record_id: "recNov", created_time: Date.now(),
        fields: { 学生姓名: november.student_name, 老师姓名: november.teacher_canonical_name, 反馈课程月份: "2026-11", 身份: STUDENT_IDENTITY } }] } });
    }
    if (url.pathname.endsWith("/rpc/confirm_monthly_feedback")) {
      confirmed.push(JSON.parse(String(init?.body)).p_task_id);
      return Response.json([{ student_done: true, parent_done: false }]);
    }
    throw new Error("Unexpected network request " + url.pathname);
  });
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-14T15:59:00Z").getTime() }); // 上海 12-14 23:59
  const { main } = await import("../functions/feedback-api/index");
  const token = monthlyLinkToken("2026-12", "recStudent", secret);
  const request = async (payload: object) => {
    const result = await main({ httpMethod: "POST", path: "/auth/monthly-feedback", body: JSON.stringify({ token, ...payload }) });
    assert.ok("statusCode" in result && "body" in result);
    return { status: result.statusCode, body: JSON.parse(result.body) };
  };
  const opened = await request({});
  assert.equal(opened.body.courseMonth, "2026-11");
  t.mock.timers.tick(2 * 60_000); // 过了零点
  const done = await request({ taskId: november.task_id, action: "confirm", studentDone: false, parentDone: false });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(confirmed, [november.task_id]);
  assert.deepEqual(reads, ["2026-11", "2026-12", "2026-11"]);
  assert.equal((await request({})).body.courseMonth, "2026-12"); // 重新打开就是本月
});
