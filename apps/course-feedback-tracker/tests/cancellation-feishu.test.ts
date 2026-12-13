import assert from "node:assert/strict";
import test from "node:test";

import { createFeishuCancellationAdapters, parseLesson } from "../src/server/cancellation/feishu";
import { FeishuClient } from "../src/server/feishu/client";

const record = {
  record_id: "recLesson",
  fields: {
    学生: ["recStudent"],
    老师: " 黄钢 ",
    "老师-日历": [{ id: "ou_teacher", name: "日历姓名" }],
    上课时间: 1_800_000_000_000,
    下课时间: 1_800_003_600_000,
  },
};

test("cancellation uses the teacher select first, then the calendar person's name", () => {
  assert.deepEqual(parseLesson(record)?.teachers, [{ name: "黄钢", openId: "ou_teacher" }]);
  assert.deepEqual(parseLesson({ ...record, fields: { ...record.fields, 老师: "" } })?.teachers, [{ name: "日历姓名", openId: "ou_teacher" }]);
  assert.deepEqual(parseLesson({ ...record, fields: { ...record.fields, 老师: "", "老师-日历": [] } })?.teachers, []);
});

test("「老师」多选：每位老师配上「老师-日历」里同名的人，配不上的留空", () => {
  const lesson = (fields: Record<string, unknown>) => parseLesson({ ...record, fields: { ...record.fields, ...fields } })?.teachers;
  // 飞书接口对多选一律返回数组
  assert.deepEqual(lesson({ 老师: ["黄钢"] }), [{ name: "黄钢", openId: "ou_teacher" }]);
  assert.deepEqual(
    lesson({ 老师: ["蒋思芸", "张劭景"], "老师-日历": [{ id: "ou_zhang", name: "张劭景" }, { id: "ou_jiang", name: "蒋思芸" }] }),
    [{ name: "蒋思芸", openId: "ou_jiang" }, { name: "张劭景", openId: "ou_zhang" }],
  );
  // 合上的课名字对不上的不猜：日历里剩下的可能是教务，配错了群卡片会写成张劭景「已收到私聊」。剩下的人照样私聊
  const guessed = parseLesson({ ...record, fields: { ...record.fields, 老师: ["蒋思芸", "张劭景"], "老师-日历": [{ id: "ou_jiang", name: "蒋思芸" }, { id: "ou_staff", name: "教务X" }] } });
  assert.deepEqual(guessed?.teachers, [{ name: "蒋思芸", openId: "ou_jiang" }, { name: "张劭景", openId: null }]);
  assert.deepEqual(guessed?.otherCalendarPeople, [{ name: "教务X", openId: "ou_staff" }]);
  // 单老师课照旧：名字对不上、日历里只有一个人，就是这位老师
  assert.deepEqual(lesson({ 老师: ["Alfred"], "老师-日历": [{ id: "ou_alfred", name: "王小明" }] }), [{ name: "Alfred", openId: "ou_alfred" }]);
  assert.deepEqual(lesson({ 老师: ["蒋思芸", "张劭景"], "老师-日历": [] }), [{ name: "蒋思芸", openId: null }, { name: "张劭景", openId: null }]);
  // 两位都填了「老师-日历」但飞书显示名都对不上：名字不乱配，人另外记下来照样私聊
  const unmatched = parseLesson({ ...record, fields: { ...record.fields, 老师: ["蒋思芸", "张劭景"], "老师-日历": [{ id: "ou_x", name: "Cindy" }, { id: "ou_y", name: "Jason" }] } });
  assert.deepEqual(unmatched?.teachers, [{ name: "蒋思芸", openId: null }, { name: "张劭景", openId: null }]);
  assert.deepEqual(unmatched?.otherCalendarPeople, [{ name: "Cindy", openId: "ou_x" }, { name: "Jason", openId: "ou_y" }]);
  assert.deepEqual(lesson({ 老师: null, "老师-日历": null }), []);
});

test("the cancellation adapter links to this lesson in the configured schedule", async () => {
  const client = new FeishuClient({
    appId: "test", appSecret: "test",
    fetchImpl: async (url) => Response.json(String(url).includes("tenant_access_token")
      ? { code: 0, tenant_access_token: "test", expire: 7200 }
      : { code: 0, data: { record } }),
  });
  const adapter = createFeishuCancellationAdapters(client, {
    scheduleAppToken: "baseTest", scheduleTableId: "tblSchedule",
    scheduleBaseUrl: "https://example.feishu.cn/base/baseTest?table=tblSchedule&view=vewTeacher",
    requestAppToken: "baseTest", requestTableId: "tblRequests",
  });
  assert.equal((await adapter.schedule.get("recLesson"))?.scheduleUrl,
    "https://example.feishu.cn/base/baseTest?table=tblSchedule&view=vewTeacher&record=recLesson");
});
