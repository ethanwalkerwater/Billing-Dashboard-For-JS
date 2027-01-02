import assert from "node:assert/strict";
import test from "node:test";

import { ADMIN_ACTIONS, allowedPages, canViewDetail, isFeedbackTimer } from "../src/shared/roles";

test("teacher 能看老师评分但看不到评分明细；只有 super 有管理员设置", () => {
  assert.ok(allowedPages("teacher").includes("scores") && !allowedPages("teacher").includes("admin"));
  assert.equal(canViewDetail("teacher"), false);
  assert.equal(canViewDetail(undefined), false);
  assert.ok(canViewDetail("admin") && !allowedPages("admin").includes("admin"));
  assert.ok(allowedPages("super").includes("admin"));
  assert.ok(ADMIN_ACTIONS.has("export-feedback-csv"));
});

test("普通老师默认看定稿评分，旧跟踪链接不能进入，教务仍能跟踪", () => {
  assert.deepEqual(allowedPages("teacher"), ["scores", "course-types"]);
  for (const role of ["admin", "super"] as const) assert.equal(allowedPages(role)[0], "tracking");
  for (const action of ["monthly-feedback-links", "sync-tasks", "sync-responses", "recompute-scores", "publish-scores"]) {
    assert.ok(ADMIN_ACTIONS.has(action), action);
  }
});

test("反馈定时任务只接受平台触发，浏览器不能在请求里自称定时器", () => {
  assert.equal(isFeedbackTimer("Timer", undefined), false);
  assert.equal(isFeedbackTimer("Timer", "client"), false);
  assert.equal(isFeedbackTimer("Timer", "timer"), true);
});
