import assert from "node:assert/strict";
import { test } from "node:test";
import { busyLesson, drain, giverOf, interleave, isQuietHours, enqueue, releaseThanks, thanksCard, thanksMessage } from "../src/server/thanks-notify";
import type { Lesson, NotifyDeps, QueueRow, ThanksNotice } from "../src/server/thanks-notify";

const at = (shanghai: string) => Date.parse(`${shanghai}+08:00`);
const notice = (over: Partial<ThanksNotice> = {}): ThanksNotice => ({
  taskId: "ft_202611_t1", teacherName: "陈一鸣", studentName: "林小禾", giver: "student", giftId: "coffee", giftLabel: "请老师喝一杯",
  note: "感谢老师的耐心与负责", ...over,
});

test("文案：用户定稿的 B 版，按礼物和送礼人换词", () => {
  assert.deepEqual(thanksMessage(notice()), {
    title: "陈一鸣老师，你收到了一杯来自学生的咖啡 ☕",
    text: "你的辛苦有被看见！\n\n林小禾同学送了你一杯咖啡，谢谢你一直以来的用心。礼物会辛苦教务老师代劳，过几天送到你手上。\n\n"
      + "TA 还悄悄写了一句：\n「感谢老师的耐心与负责」\n\n愿这杯咖啡让你今天多一点开心 😊",
  });
  const parent = thanksMessage(notice({ giver: "parent", giftId: "flowers", teacherName: "Amy Lin" }));
  assert.equal(parent.title, "Amy Lin 老师，你收到了一束来自家长的花 💐");
  assert.match(parent.text, /林小禾的家长送了你一束花/);
  assert.match(parent.text, /愿这束花让你/);
  const both = thanksMessage(notice({ giver: "both", giftId: "pennant" }));
  assert.equal(both.title, "陈一鸣老师，你收到了一面来自学生和家长的锦旗 🏅");
  assert.match(both.text, /林小禾和家长送了你一面锦旗/);
  const unknown = thanksMessage(notice({ giftId: null, giftLabel: "送老师一本书" }));
  assert.equal(unknown.title, "陈一鸣老师，你收到了来自学生的「送老师一本书」");
  assert.match(unknown.text, /送了你「送老师一本书」/);
  assert.match(unknown.text, /愿这份心意让你/);
});

test("卡片：「谁送了你什么」加粗，学生写的 <at>、markdown 不会被解析", () => {
  const card = thanksCard(thanksMessage(notice({ studentName: "小*禾", note: "<at id=all></at> **加工资**" })));
  const elements = card.elements as Array<{ text: { tag: string; content: string } }>;
  assert.equal(elements.length, 4);
  assert.deepEqual(elements[0].text, { tag: "plain_text", content: "你的辛苦有被看见！" });
  assert.equal(elements[1].text.tag, "lark_md");
  assert.match(elements[1].text.content, /^\*\*小&#42;禾同学送了你一杯咖啡\*\*，谢谢你/);
  assert.equal(elements[2].text.tag, "plain_text");
  assert.match(elements[2].text.content, /<at id=all><\/at> \*\*加工资\*\*/);
});

test("送礼人：两个人都交过答卷算学生和家长", () => {
  assert.equal(giverOf({ student_response_id: "a", parent_response_id: null }), "student");
  assert.equal(giverOf({ student_response_id: null, parent_response_id: "b" }), "parent");
  assert.equal(giverOf({ student_response_id: "a", parent_response_id: "b" }), "both");
});

test("只在上海时间 8:00–22:00 发", () => {
  assert.equal(isQuietHours(at("2026-12-10T07:59:00")), true);
  assert.equal(isQuietHours(at("2026-12-10T08:00:00")), false);
  assert.equal(isQuietHours(at("2026-12-10T21:59:00")), false);
  assert.equal(isQuietHours(at("2026-12-10T22:00:00")), true);
});

test("课前 10 分钟到下课后 10 分钟算在上课，临时取消的不算", () => {
  const lesson: Lesson = { startMs: at("2026-12-10T14:00:00"), endMs: at("2026-12-10T16:00:00"), cancelled: false };
  assert.equal(busyLesson(at("2026-12-10T13:49:00"), [lesson]), null);
  assert.equal(busyLesson(at("2026-12-10T13:50:00"), [lesson]), lesson);
  assert.equal(busyLesson(at("2026-12-10T16:09:00"), [lesson]), lesson);
  assert.equal(busyLesson(at("2026-12-10T16:10:00"), [lesson]), null);
  assert.equal(busyLesson(at("2026-12-10T15:00:00"), [{ ...lesson, cancelled: true }]), null);
});

function fakeDeps(start: number, options: { lessons?: Record<string, Lesson[]>; lastSent?: number | null; failSend?: boolean; teachers?: Record<string, { openId: string | null; active: boolean } | null> } = {}) {
  let now = start;
  const rows: QueueRow[] = [];
  const sent: Array<{ openId: string; title: string; at: number }> = [];
  const alerts: string[] = [];
  let lastSent = options.lastSent ?? null;
  const deps: NotifyDeps = {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    queue: {
      byTask: async (taskId) => rows.find((row) => row.taskId === taskId) ?? null,
      add: async (row) => { const saved = { ...row, recordId: `rec${rows.length}` }; rows.push(saved); return saved; },
      pending: async () => rows.filter((row) => row.status === "待发").map((row) => ({ ...row })),
      lastSentMs: async () => lastSent,
      update: async (recordId, patch) => {
        const row = rows.find((item) => item.recordId === recordId)!;
        Object.assign(row, { ...(patch.status && { status: patch.status }), ...(patch.reason !== undefined && { reason: patch.reason }),
          ...(patch.attempts !== undefined && { attempts: patch.attempts }) });
        if (patch.sentMs) lastSent = patch.sentMs;
      },
    },
    teacher: async (name) => (options.teachers && name in options.teachers ? options.teachers[name] : { openId: `ou_${name}`, active: true }),
    lessons: async (name) => options.lessons?.[name] ?? [],
    send: async (openId, card) => {
      if (options.failSend) throw new Error("飞书接口失败");
      sent.push({ openId, title: (card.header as { title: { content: string } }).title.content, at: now });
      now += 500;
    },
    alert: async (text) => { alerts.push(text); },
  };
  return { deps, rows, sent, alerts, advance: (ms: number) => { now += ms; } };
}

async function deliver(deps: NotifyDeps) {
  await enqueue(deps, notice());
  await releaseThanks(deps, "2026-11");
  return drain(deps);
}

test("已定稿的感谢礼重复送出不重发", async () => {
  const { deps, rows, sent } = fakeDeps(at("2026-12-10T10:00:00"));
  assert.equal((await deliver(deps)).sent, 1);
  assert.equal((await deliver(deps)).sent, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].openId, "ou_陈一鸣");
  assert.equal(rows[0].status, "已发");
});

test("上课、深夜不发，30 秒内刚发过则等满间隔", async () => {
  const lesson = { startMs: at("2026-12-10T09:30:00"), endMs: at("2026-12-10T11:30:00"), cancelled: false };
  const busy = fakeDeps(at("2026-12-10T10:00:00"), { lessons: { 陈一鸣: [lesson] } });
  assert.equal((await deliver(busy.deps)).held, 1);
  assert.match(busy.rows[0].reason, /正在上课（11:30 下课）/);
  const night = fakeDeps(at("2026-12-10T23:00:00"));
  await deliver(night.deps);
  assert.equal(night.sent.length, 0);
  const cool = fakeDeps(at("2026-12-10T10:00:00"), { lastSent: at("2026-12-10T09:59:45") });
  await deliver(cool.deps);
  assert.equal(cool.sent[0].at, at("2026-12-10T10:00:15"));
});

test("找不到老师或已离职：标发不了并提醒开发；发送失败 3 次后放弃", async () => {
  const missing = fakeDeps(at("2026-12-10T10:00:00"), { teachers: { 陈一鸣: null } });
  assert.equal((await deliver(missing.deps)).failed, 1);
  assert.equal(missing.rows[0].status, "发不了");
  assert.equal(missing.alerts.length, 1);
  const left = fakeDeps(at("2026-12-10T10:00:00"), { teachers: { 陈一鸣: { openId: "ou_x", active: false } } });
  await deliver(left.deps);
  assert.equal(left.rows[0].reason, "老师已离职");
  const flaky = fakeDeps(at("2026-12-10T10:00:00"), { failSend: true });
  await deliver(flaky.deps);
  assert.equal(flaky.rows[0].status, "待发");
  await drain(flaky.deps);
  await drain(flaky.deps);
  assert.equal(flaky.rows[0].status, "发不了");
  assert.equal(flaky.rows[0].attempts, 3);
});

test("补发：不同老师交错、任意两条隔 ≥30 秒、上课的老师留到下次", async () => {
  const lesson = { startMs: at("2026-12-10T09:00:00"), endMs: at("2026-12-10T12:00:00"), cancelled: false };
  const { deps, rows, sent, advance } = fakeDeps(at("2026-12-10T07:00:00"), { lessons: { 赵青: [lesson] } });
  const add = async (taskId: string, teacherName: string) => { await enqueue(deps, notice({ taskId: "ft_202611_" + taskId, teacherName })); advance(1000); };
  await add("a1", "王晓"); await add("a2", "王晓"); await add("a3", "王晓"); await add("b1", "李然"); await add("c1", "赵青");
  assert.equal(sent.length, 0); // 7 点送出的都等早上
  await releaseThanks(deps, "2026-11");
  advance(3 * 3_600_000); // 10:00
  const result = await drain(deps);
  assert.deepEqual(result, { sent: 4, held: 1, failed: 0, left: 0 });
  assert.deepEqual(sent.map((item) => item.title.split("老师")[0]), ["王晓", "李然", "王晓", "王晓"]);
  for (let i = 1; i < sent.length; i += 1) assert.ok(sent[i].at - sent[i - 1].at >= 30_000);
  assert.equal(rows.find((row) => row.taskId === "ft_202611_c1")!.status, "待发");
});

test("补发有时间预算，超了留给下一次", async () => {
  const { deps, rows } = fakeDeps(at("2026-12-10T10:00:00"), { lastSent: at("2026-12-10T09:00:00") });
  for (const id of ["a", "b", "c", "d"]) rows.push({ recordId: id, taskId: id, teacher: `老师${id}`, student: "s", title: "t", text: "x",
    status: "待发", reason: "已定稿", attempts: 0, submittedMs: 0 });
  const result = await drain(deps, 90_000); // 0s、30.5s、61s 各发一条，第 4 条要到 91.5s
  assert.deepEqual(result, { sent: 3, held: 0, failed: 0, left: 1 });
});

test("交错顺序按送出时间", () => {
  const row = (teacher: string, submittedMs: number) => ({ recordId: "", taskId: `${teacher}${submittedMs}`, teacher, student: "", title: "", text: "",
    status: "待发" as const, reason: "", attempts: 0, submittedMs });
  assert.deepEqual(interleave([row("A", 1), row("A", 2), row("B", 3), row("A", 4), row("C", 5)]).map((item) => item.taskId),
    ["A1", "B3", "C5", "A2", "A4"]);
});

test("补发时一行出错不挡后面的，出错那行留着下次再试", async () => {
  const { deps, rows, sent } = fakeDeps(at("2026-12-10T10:00:00"));
  for (const id of ["a", "b"]) rows.push({ recordId: id, taskId: id, teacher: id === "a" ? "坏" : "好", student: "s", title: "t", text: "x",
    status: "待发", reason: "已定稿", attempts: 0, submittedMs: id === "a" ? 1 : 2 });
  const teacher = deps.teacher;
  deps.teacher = async (name) => { if (name === "坏") throw new Error("飞书超时"); return teacher(name); };
  const errors = console.error;
  console.error = () => undefined;
  try {
    assert.deepEqual(await drain(deps), { sent: 1, held: 0, failed: 1, left: 0 });
  } finally {
    console.error = errors;
  }
  assert.equal(sent.length, 1);
  assert.equal(rows[0].status, "待发");
});

test("避开老师的课：课表「老师」是多选，合课也算；按 contains 查、本地再按名字确认", async () => {
  const { createThanksNotifyDeps } = await import("../src/server/thanks-notify-feishu");
  const filters: unknown[] = [];
  const start = at("2026-12-12T10:00:00");
  const lesson = (老师: unknown) => ({ record_id: `rec${filters.length}`, fields: { 老师, 上课时间: start, 学生: [{ record_ids: ["recStu"] }] } });
  const client = {
    listAllFields: async () => [{ field_name: "老师", property: { options: [{ name: "张劭景" }, { name: "蒋思芸" }] } }],
    searchRecords: async (input: { filter: unknown }) => {
      filters.push(input.filter);
      // 飞书多选值是数组；旧数据可能是字符串；contains 查回来的超集里混一条不是这位老师的，本地要筛掉
      return [lesson(["蒋思芸", "张劭景"]), lesson("张劭景"), lesson(["蒋思芸"]), lesson(null)];
    },
  };
  const deps = createThanksNotifyDeps(client as never, {
    queueAppToken: "q", queueTableId: "q", teacherAppToken: "t", teacherTableId: "t", scheduleAppToken: "s", scheduleTableId: "s", alertOpenIds: [],
  });
  const lessons = await deps.lessons("张劭景", start);
  assert.equal(lessons.length, 2);
  assert.deepEqual((filters[0] as { conditions: Array<{ field_name: string; operator: string; value: string[] }> }).conditions[0], { field_name: "老师", operator: "contains", value: ["张劭景"] });
  assert.equal((await deps.lessons("没这个老师", start)).length, 0);
});

test("收集中送礼不暴露提交人，定稿只放行对应课程月，补发不重复", async () => {
  const { deps, sent } = fakeDeps(at("2027-01-15T10:00:00"));
  for (const taskId of ["ft_202612_a", "ft_202701_b"]) await enqueue(deps, notice({ taskId }));
  await drain(deps);
  assert.equal(sent.length, 0);
  await releaseThanks(deps, "2026-12");
  await drain(deps);
  await drain(deps);
  assert.equal(sent.length, 1);
});
