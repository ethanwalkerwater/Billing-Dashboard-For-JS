import assert from "node:assert/strict";
import test from "node:test";

import { lessonReminder } from "../src/lesson-reminder";
import * as L from "../src/server/logic";
import type { LessonDoc } from "../src/server/logic";

// 2026-10-15 13:30 上海 = 05:30 UTC
const START = Date.UTC(2026, 9, 15, 5, 30);
const HOUR_MS = 3_600_000;

const record = (fields: Record<string, unknown>) => ({ record_id: "recA", fields: { 上课时间: START, ...fields } });

test("课表记录 → Lesson：学生取自老师课程ID，下课时间优先，数字可为字符串", () => {
  const parsed = L.parseScheduleRecord(record({
    老师: "王老师",
    课程类型: "IG数学",
    上课地点: "线下 3 号教室",
    下课时间: START + 90 * 60_000,
    课程时长: { type: 2, value: ["1.5"] },
    老师课程ID: { type: 1, value: [{ type: "text", text: "13:30-15:00｜张浩然｜IG数学｜1v1" }] },
    学生: { link_record_ids: ["recStudent"] },
  }))!;
  assert.equal(parsed.student, "张浩然");
  assert.equal(parsed.cancelled, false);
  const lesson = L.toLesson(parsed, undefined, "https://x/report.html");
  assert.deepEqual(
    { date: lesson.date, start: lesson.start, end: lesson.end, title: lesson.title, topic: lesson.topic, status: lesson.status },
    { date: "2026-10-15", start: "13:30", end: "15:00", title: "IG数学 · 张浩然", topic: "线下 3 号教室", status: "upcoming" },
  );

  // 没有下课时间时用 课程时长（字符串）推算；请假前缀不影响学生名；临时取消非空 = cancelled
  const cancelled = L.parseScheduleRecord(record({ 上课时间: String(START), 课程时长: "2", 临时取消: "2h-50%", 老师课程ID: "请假 50%｜13:30-15:30｜小雨｜IG物理｜" }))!;
  assert.equal(cancelled.endAt, START + 2 * L.HOUR);
  assert.equal(cancelled.student, "小雨");
  assert.equal(L.toLesson(cancelled, undefined, "").status, "cancelled");
  // 上课地点是「网课」才录电脑声音；面授、空着的都不录
  assert.equal(lesson.onlineClass, undefined);
  assert.equal(L.toLesson({ ...parsed, location: " 网课 " }, undefined, "").onlineClass, true);
  assert.equal(L.toLesson({ ...parsed, location: "" }, undefined, "").onlineClass, undefined);
  assert.equal(L.studentFromLabel("20:00｜例会｜"), "");
  assert.equal(L.parseScheduleRecord(record({ 上课时间: null })), null);
});

test("数据库文档叠加：recording / processing / done，done 才给总结与报告链接（老师改过的优先）", () => {
  const schedule = L.parseScheduleRecord(record({ 学生: { link_record_ids: ["recStudent"] }, 课程类型: "IG数学", 临时取消: "0h-70%" }))!;
  const doc = (stage: L.Stage, extra: Partial<LessonDoc> = {}) => ({ stage, student: schedule.student, studentIds: schedule.studentIds, copied: false, ...extra }) as LessonDoc;
  assert.equal(L.toLesson(schedule, doc("recording"), "").status, "recording");
  for (const stage of ["queued", "transcribing", "summarizing", "failed"] as const) assert.equal(L.toLesson(schedule, doc(stage), "").status, "processing");
  const done = L.toLesson(schedule, doc("done", { summary: "AI 版", editedSummary: "老师版", reportToken: "tok", copied: true, report: { topic: "二次函数" } as L.ClassReport }), "https://app/report.html");
  assert.deepEqual(
    { status: done.status, summary: done.summary, reportUrl: done.reportUrl, copied: done.copied, topic: done.topic },
    { status: "done", summary: "老师版", reportUrl: "https://app/report.html?t=tok", copied: true, topic: "二次函数" },
  );
  assert.equal(L.toLesson(schedule, doc("queued", { summary: "x" }), "").summary, undefined, "后台让旧课重跑：旧总结不提前给");
  // 0.1.16 总结先于学情：summarizing 里已有总结就先给（老师改过的优先），状态仍是 processing，旧 App 照旧显示整理中
  for (const stage of ["summarizing","failed"] as const) {
    const unchecked = L.toLesson(schedule,doc(stage,{summaryChecked:false,summary:"未验",report:{topic:"未验",draft:true} as L.ClassReport & {draft:true}}),"");
    assert.equal(unchecked.summary,undefined);
    assert.ok(!unchecked.topic.includes("未验"));
  }
  const early = L.toLesson(schedule, doc("summarizing", { summaryChecked: true, summary: "AI 版", editedSummary: "老师版", reportToken: "tok" }), "https://app/report.html");
  assert.deepEqual({ status: early.status, summary: early.summary, phase: early.phase, reportUrl: early.reportUrl, recorded: early.recorded },
    { status: "processing", summary: "老师版", phase: "report", reportUrl: undefined, recorded: true });
  assert.deepEqual(L.toLesson(schedule, doc("failed", { summaryChecked: true, summary: "AI 版", attempts: 3 }), "").phase, "report-failed");
  assert.equal(L.toLesson(schedule, doc("failed", { summaryChecked: true, summary: "AI 版", attempts: 3 }), "").summary, "AI 版");
  assert.equal(L.toLesson(schedule, doc("transcribing"), "").phase, "transcribing");
  assert.equal(L.toLesson(schedule, doc("empty", { audioSec: 300 }), "").phase, "little");
  assert.equal(L.toLesson(schedule, doc("empty", { audioSec: 0 }), "").phase, undefined, "一块都没收到：不说内容少");
  assert.equal(L.toLesson(schedule, undefined, "").recorded, undefined, "只排了课、没有录课记录");
});

test("课表老师多选：读成去空、去重、保序的数组；查课表用 contains", () => {
  assert.deepEqual(L.readTeachers(["李寅鑫"]), ["李寅鑫"]);
  assert.deepEqual(L.readTeachers(["蒋思芸", " 张劭景 ", "蒋思芸", ""]), ["蒋思芸", "张劭景"]);
  assert.deepEqual(L.readTeachers(null), []);
  assert.deepEqual(L.readTeachers(undefined), []);
  assert.deepEqual(L.readTeachers([]), []);
  assert.deepEqual(L.readTeachers("王老师"), ["王老师"], "旧单选 / 测试夹具是字符串");
  assert.deepEqual(L.readTeachers("蒋思芸、张劭景"), ["蒋思芸", "张劭景"]);
  assert.deepEqual(L.readTeachers([{ text: "甲" }, { name: "乙" }]), ["甲", "乙"]);
  assert.deepEqual(L.readTeachers({ type: 4, value: ["甲", "乙"] }), ["甲", "乙"]);
  assert.deepEqual(L.parseScheduleRecord(record({ 老师: ["蒋思芸", "张劭景"] }))!.teachers, ["蒋思芸", "张劭景"]);
  assert.deepEqual(L.parseScheduleRecord(record({}))!.teachers, []);
  assert.deepEqual(L.scheduleFilter("牛", START, START + L.DAY).conditions[0], { field_name: "老师", operator: "contains", value: ["牛"] });
});

test("合上的课共用一个「已复制」：谁复制了，课表上的老师都显示已复制，家长只发一次", () => {
  const schedule = L.parseScheduleRecord(record({ 学生: { link_record_ids: ["recStudent"] }, 课程类型: "IG数学", 老师: ["王", "牛"] }))!;
  const doc = { student: schedule.student, studentIds: schedule.studentIds, stage: "done", summary: "总结", teacherOpenId: "ou_wang", copied: true } as LessonDoc;
  assert.equal(L.toLesson(schedule, doc, "", "ou_wang").copied, true);
  assert.equal(L.toLesson(schedule, doc, "", "ou_niu").copied, true, "另一位老师也看到已复制");
});

test("合上的课：另一位老师先录了，这位老师看到同一份，旧 App 不会再开第二份录音", () => {
  const schedule = L.parseScheduleRecord(record({ 学生: { link_record_ids: ["recStudent"] }, 课程类型: "IG数学", 老师: ["王", "牛"], 上课地点: "滨江" }))!;
  const doc = (stage: L.Stage, extra: Partial<LessonDoc> = {}) => ({ stage, student: schedule.student, studentIds: schedule.studentIds, copied: false, teacherOpenId: "ou_wang", teacherName: "王芳", ...extra }) as LessonDoc;
  const rec = L.toLesson(schedule, doc("recording"), "https://app/report.html", "ou_niu");
  assert.deepEqual({ status: rec.status, topic: rec.topic, recorded: rec.recorded }, { status: "processing", topic: "王芳老师正在录 · 滨江", recorded: undefined },
    "还在录时报整理中：已装的 App 不自动开录、手动开录也被拦");
  const done = L.toLesson(schedule, doc("done", { summary: "总结", reportToken: "tok", report: { topic: "二次函数" } as L.ClassReport }), "https://app/report.html", "ou_niu");
  assert.deepEqual({ status: done.status, summary: done.summary, reportUrl: done.reportUrl, topic: done.topic, recorded: done.recorded },
    { status: "done", summary: "总结", reportUrl: "https://app/report.html?t=tok", topic: "王芳老师已录好 · 二次函数 · 滨江", recorded: undefined });
  assert.equal(L.toLesson(schedule, doc("recording", { teacherName: "王老师" }), "", "ou_niu").topic, "王老师正在录 · 滨江", "名字带「老师」不重复");
  // 自己录的照旧
  const mine =L.toLesson(schedule, doc("recording"), "", "ou_wang");
  assert.deepEqual({ status: mine.status, topic: mine.topic, recorded: mine.recorded }, { status: "recording", topic: "滨江", recorded: true });
  assert.equal(L.toLesson(schedule, undefined, "", "ou_niu").status, "upcoming", "还没人开始：谁先开始谁录");
  // 对方那份按阶段写，不一律「已录好」
  for (const [stage, attempts, text] of [["queued", 0, "整理中"], ["transcribing", 0, "整理中"], ["failed", 1, "整理中"], ["empty", 0, "没录到"], ["failed", 3, "没能生成"]] as const) {
    assert.equal(L.toLesson(schedule, doc(stage, { attempts }), "", "ou_niu").topic, `王芳老师${text} · 滨江`, `${stage} ${attempts}`);
  }
});

test("总结私信：没确认送达的只在第一次发送后 50 分钟内重发，之后转人工；公开报告只有草稿时不给内容", () => {
  const t0 = 1_000_000_000;
  assert.equal(L.noticeAction({}, t0), "send");
  assert.equal(L.noticeAction({ notify: { uuid: "u", text: "t", firstAt: t0 } }, t0 + 49 * 60_000), "send");
  assert.equal(L.noticeAction({ notify: { uuid: "u", text: "t", firstAt: t0 } }, t0 + 2 * 3_600_000), "give-up", "发送成功后被杀、两小时后才恢复");
  assert.equal(L.noticeAction({ notifiedAt: t0 }, t0), "none");
  const report = { topic: "x" } as L.ClassReport;
  assert.equal(L.reportState({ report, stage: "done", attempts: 0 }), "ready");
  assert.equal(L.reportState({ report, stage: "summarizing", attempts: 0 }), "ready", "合并反馈重出期间仍给上一版成品");
  assert.equal(L.reportState({ report: { ...report, draft: true }, stage: "summarizing", attempts: 0 }), "pending");
  assert.equal(L.reportState({ report: { ...report, draft: true }, stage: "failed", attempts: 1 }), "pending", "还会重试");
  assert.equal(L.reportState({ report: { ...report, draft: true }, stage: "failed", attempts: 3 }), "failed");
  const text = L.noticeText({ _id: "recExample", startAt: START, kind: "lesson", course: "IG数学", student: "小宇", summary: "AI 版", editedSummary: "老师版", reportToken: "tok" }, "https://r");
  assert.equal(text, "小宇今天的课堂总结好了\n\n老师版\n\n完整报告：https://r?t=tok");
});

test("转写格式：说话人从 1 开始、分钟不按小时回绕；ResultDetail 缺失时解析文本格式", () => {
  const text = L.formatTranscript([
    { StartMs: 0, EndMs: 14_200, SpeakerId: 0, FinalSentence: "今天讲二次函数。" },
    { StartMs: 3_661_000, EndMs: 3_665_000, SpeakerId: 1, FinalSentence: " " },
    { StartMs: 3_661_000, EndMs: 3_665_000, SpeakerId: 1, FinalSentence: "老师这里怎么配方？" },
  ]);
  assert.equal(text, "[说话人1 00:00-00:14] 今天讲二次函数。\n[说话人2 61:01-61:05] 老师这里怎么配方？");
  assert.equal(L.formatTranscript([], "[0:1.020,0:3.500,1]  好的"), "[说话人2 00:01-00:03] 好的");
  const chunks = L.chunkTranscript(["a".repeat(6), "b".repeat(6), "c".repeat(6)].join("\n"), 13);
  assert.deepEqual(chunks, ["aaaaaa\nbbbbbb", "cccccc"]);
});

const validJson = () => ({
  parentSummary: "【浩然 · IG数学学习反馈】\n\n📅 日期：10月15日\n\n1️⃣ 本节学习内容\n配方法\n\n2️⃣ 课堂表现与掌握情况\n**很好**\n\n3️⃣ 后续建议\n练习\n\n有任何问题欢迎随时联系我～",
  report: {
    topic: "二次函数", lead: "配方熟练", content: ["1. 三种形式", "配方法"],
    mastery: [{ name: "配方法", status: "基本掌握", evidence: "独立完成" }],
    performance: "进步明显", issue: { title: "漏看条件", fix: "圈出条件" }, homework: "作业", review: "复习", next: "二次不等式",
  },
});

test("大模型 JSON：容忍代码块、去掉 markdown 和编号；缺字段或状态越界报错", () => {
  const parsed = L.parseSummary("```json\n" + JSON.stringify(validJson()) + "\n```");
  assert.ok(parsed.parentSummary.includes("很好") && !parsed.parentSummary.includes("**"));
  assert.deepEqual(parsed.report.content, ["三种形式", "配方法"]);
  assert.equal(parsed.report.mastery[0].status, "基本掌握");

  const badStatus = validJson();
  badStatus.report.mastery[0].status = "4/5";
  assert.throws(() => L.parseSummary(JSON.stringify(badStatus)), /status/);
  const noHeading = validJson();
  noHeading.parentSummary = "家长您好";
  assert.throws(() => L.parseSummary(JSON.stringify(noHeading)), /1️⃣ 本节学习内容/);
  const noIssue = validJson() as any;
  delete noIssue.report.issue;
  assert.throws(() => L.parseSummary(JSON.stringify(noIssue)), /issue/);
  assert.throws(() => L.parseSummary("抱歉，我无法完成"), /JSON/);
});

// 一节 2 小时的课：课前 5 分钟、闲聊、课间 20 分钟，时间是录音里的秒
const seg = (start: string, end: string, kind: string, title = kind) => ({ start, end, kind, title, detail: `${title}的说明` });
const archiveJson = () => ({
  segments: [
    seg("00:00", "05:00", "课前"),
    seg("05:00", "20:00", "学习规划", "试卷分析"),
    seg("20:00", "40:00", "讲题", "第 1 题"),
    seg("39:00", "50:00", "课堂交流", "聊游戏"), // 和上一段重叠 1 分钟
    seg("50:30", "60:00", "讲解", "配方法"), // 和上一段空 30 秒
    seg("60:00", "80:00", "课间休息"),
    seg("80:00", "100:00", "练习", "第 2 题"),
    seg("100:00", "125:00", "复习总结", "总结"),
    seg("125:00", "126:00", "课后"),
    seg("130:00", "129:00", "讲题", "坏时间"),
  ],
  moments: [{ time: "21:00", type: "答对", text: "X=3" }, { time: "45:00", type: "提问", text: "你玩什么游戏？" }, { time: "?", type: "答错", text: "" }],
  facts: [
    { time: "59:00", type: "下节课", text: "下半节讲应用题" },
    { time: "110:00", type: "作业", text: "第 3 题再做一遍" },
    { time: "120:00", type: "下节课", text: "下次讲二次不等式" },
  ],
});

test("课堂时间档案：重叠截断、小空当并进前一段、类别不认识算闲聊；空当太多报错重试；统计只算第一句到最后一句", () => {
  const a = L.parseArchive("```json\n" + JSON.stringify(archiveJson()) + "\n```");
  assert.deepEqual(a.segments.map((s) => [s.start / 60, s.end / 60, s.kind]), [
    [0, 5, "课前"], [5, 20, "学习规划"], [20, 40, "讲题"], [40, 50.5, "课堂交流"], [50.5, 60, "讲解"],
    [60, 80, "课间休息"], [80, 100, "练习"], [100, 125, "复习总结"], [125, 126, "课后"],
  ]);
  assert.deepEqual(a.stats, { first: 300, last: 7500, learn: 5370, brk: 1200, chat: 630, share: 5370 / 6000 });
  assert.equal(a.moments.length, 2);
  assert.deepEqual(L.archiveFacts(a), { homework: ["第 3 题再做一遍"], next: ["下次讲二次不等式"] }); // 「下半节」在最后 30 分钟之前，不算

  const gappy = archiveJson();
  gappy.segments.splice(2, 1); // 漏掉 20 分钟
  assert.throws(() => L.parseArchive(JSON.stringify(gappy)), /20 分钟没有归进/);
  // 空当里没人说话（安静做题、课间）不算漏切，并进前一段
  const quiet = L.parseArchive(JSON.stringify(gappy), "[老师 05:00-05:10] 先看试卷\n[学生 50:40-50:45] 配方");
  assert.deepEqual(quiet.segments.slice(1, 3).map((s) => [s.start / 60, s.end / 60]), [[5, 39], [39, 50.5]]);
  assert.throws(() => L.parseArchive(JSON.stringify(gappy), "[老师 25:00-25:10] 第 1 题"), /19 分钟没有归进/);
  const odd = archiveJson();
  odd.segments[1].kind = "开场";
  assert.equal(L.parseArchive(JSON.stringify(odd)).segments[1].kind, "课堂交流");
  // 超长的课分段抽：各段直接拼起来
  const [x, y] = [archiveJson(), archiveJson()];
  x.segments = x.segments.slice(0, 4);
  y.segments = y.segments.slice(4);
  assert.equal(L.parseArchive([JSON.stringify(x), JSON.stringify(y)]).segments.length, 9);
});

test("写报告只拿学习环节：闲聊、课前课后、闲聊里的提问都不交给模型；作业和下节课由程序填", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const [, user] = L.reportMessages({ student: "浩然", course: "IG数学", teacher: "王芳", monthDay: "10月15日" }, a);
  assert.match(user.content, /第 1 题/);
  assert.doesNotMatch(user.content, /聊游戏|你玩什么游戏|课前的说明|课间休息的说明/);
  assert.match(user.content, /作业：第 3 题再做一遍\n下节课：下次讲二次不等式/);
  const parsed = L.parseSummary(JSON.stringify(validJson()));
  const r = L.assembleReport(parsed.report, a, "坏输出");
  assert.equal(r.homework, "第 3 题再做一遍");
  assert.equal(r.next, "下次讲二次不等式");
  const none = L.assembleReport(parsed.report, { ...a, facts: [] }, "");
  assert.deepEqual([none.homework, none.next], ["课上没有明确布置作业", "具体内容待老师安排"]);
});

test("章节：不合格说清原因让模型重试；仍不合格由程序修正（接上编号、跨课间拆开、类别兜底、多于 12 章合并）", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const ch = (chapters: unknown[]) => JSON.stringify({ chapters });
  // 学习环节 0 试卷分析、1 第 1 题、2 配方法 | 课间 | 3 第 2 题、4 总结：共 5 个，章数 5–5
  const good = ch([
    { from: 0, to: 0, cat: "学习规划", title: "试卷分析", point: "随便" },
    { from: 1, to: 1, cat: "错题讲评", title: "第 1 题", point: "配方法" },
    { from: 2, to: 2, cat: "新知讲解", title: "配方法", point: "不在列表" },
    { from: 3, to: 3, cat: "当堂练习", title: "第 2 题", point: "判别式" },
    { from: 4, to: 4, cat: "方法总结", title: "总结", point: "配方法" },
  ]);
  assert.equal(L.chapterProblem(good, a), "");
  assert.match(L.chapterPrompt(a, ["配方法", "判别式"]), /2. 50:30–60:00 讲解｜配方法｜配方法的说明\n—— 课间休息 ——\n3. 80:00/);
  const built = L.buildChapters(good, a, ["配方法", "判别式"]);
  assert.deepEqual(built.map((c) => [c.start / 60, c.end / 60, c.real / 60, c.cat, c.point]), [
    [5, 20, 15, "学习规划", "试卷分析与学习规划"],
    [20, 50.5, 20, "错题讲评", "配方法"], // 闲聊并进前一章
    [50.5, 60, 9.5, "新知讲解", "配方法"], // 知识点不认识，沿用上一章的；课间不单列，停在课间开始
    [80, 100, 20, "当堂练习", "判别式"],
    [100, 125, 25, "方法总结", "配方法"],
  ]);

  // 闲聊多的课：每章就是学习环节的真实起止，不挂闲聊
  const chatty = { ...a, stats: { ...a.stats, share: 0.5 } };
  assert.deepEqual(L.buildChapters(good, chatty, ["配方法"]).slice(0, 2).map((c) => [c.start / 60, c.end / 60]), [[5, 20], [20, 40]]);

  const crossing = ch([{ from: 0, to: 4, cat: "上课", title: "整节课", point: "配方法" }]);
  assert.match(L.chapterProblem(crossing, a), /必须是 5–5 章/);
  const fixed = L.buildChapters(crossing, a, ["配方法"]);
  assert.deepEqual(fixed.map((c) => [c.start / 60, c.end / 60, c.cat]), [[5, 60, "例题精讲"], [80, 125, "例题精讲"]]);
  assert.equal(L.buildChapters("不是 JSON", a, ["配方法"]).length, 2);

  // 40 个学习环节归成 20 章：程序把最短的并进相邻较长的，直到 12 章
  const many = { segments: Array.from({ length: 40 }, (_, i) => seg(`${i * 3}:00`, `${i * 3 + 3}:00`, "讲题", `题${i}`)), moments: [], facts: [] };
  const big = L.parseArchive(JSON.stringify(many));
  const twenty = ch(Array.from({ length: 20 }, (_, i) => ({ from: i * 2, to: i * 2 + 1, cat: "例题精讲", title: `章${i}`, point: "配方法" })));
  assert.match(L.chapterProblem(twenty, big), /20 章，必须是 8–12 章/);
  const merged = L.buildChapters(twenty, big, ["配方法"]);
  assert.equal(merged.length, 12);
  assert.equal(merged.reduce((sum, c) => sum + c.real, 0), 40 * 180);
});

test("家长页时间：学习占比够 70% 按课堂时长摊开、否则只算学习时间（课间照样摊）；比计划多 3 分钟以上才显示；分钟数加起来不差", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const chapters = L.buildChapters(JSON.stringify({ chapters: [
    { from: 0, to: 0, cat: "学习规划", title: "试卷分析", point: "" },
    { from: 1, to: 2, cat: "错题讲评", title: "第 1 题", point: "配方法" },
    { from: 3, to: 4, cat: "当堂练习", title: "第 2 题", point: "判别式" },
  ] }), a, ["配方法", "判别式"]);
  const doc = { archive: a, report: { chapters } as L.ClassReport, startAt: START, endAt: START + 115 * 60_000, finish: { startedAt: new Date(START - 5 * 60_000).toISOString(), endedAt: "", segments: [] } };
  const c = L.lessonClock(doc)!;
  assert.deepEqual([c.full, c.total, c.over], [true, 120, 5]); // 05:00–125:00，比计划 115 分钟多 5
  assert.deepEqual(c.cats, [["错题讲评", 40], ["当堂练习", 60], ["学习规划", 20]]);
  assert.equal(c.points.reduce((sum, [, n]) => sum + n, 0), 120);
  const data = L.reportData({ ...doc, student: "浩然", course: "IG数学", teacherName: "王芳" } as unknown as LessonDoc);
  assert.deepEqual([data.time, data.mins], ["13:30–15:30", 120]);

  const chatty = { ...a, stats: { ...a.stats, share: 0.45 } };
  const low = L.lessonClock({ ...doc, archive: chatty })!;
  assert.deepEqual([low.full, low.total, low.over], [false, Math.round((a.stats.learn + a.stats.brk) / 60), 0]);
  assert.equal(L.lessonClock({ ...doc, endAt: START + 118 * 60_000 })!.over, 0);
  assert.equal(L.lessonClock({ ...doc, archive: null }), undefined);
  assert.deepEqual(L.apportion([["a", 1], ["b", 1], ["c", 1]], 10), [["a", 4], ["b", 3], ["c", 3]]);
});

test("学生提问：只收像问题的（6 字以上、带问号或疑问词）", () => {
  const out = validJson() as any;
  out.report.questions = [{ time: "12:05", text: "为什么要配方？", answer: "顶点式能直接看出顶点" }, { time: "13:00", text: "选 dog" }, { time: "?", text: "这个忘记除 2 了" }];
  assert.deepEqual(L.parseSummary(JSON.stringify(out)).report.questions, [{ time: 725, text: "为什么要配方？", answer: "顶点式能直接看出顶点" }]);
  assert.deepEqual(L.parseSummary(JSON.stringify(validJson())).report.questions, []);
});

test("流水线推进：齐了就合并；缺段或缺结束清单都等待补传；失败最多重试 3 次", () => {
  const seg = (seq: number) => ({ seq, sha256: `h${seq}`, bytes: 100 });
  const stored = { "0": { sha256: "h0", bytes: 100, fileId: "f0" }, "2": { sha256: "h2", bytes: 100, fileId: "f2" } };
  const endedAt = Date.UTC(2026, 9, 15, 7, 0);
  const queued = { stage: "queued" as const, attempts: 0, endAt: endedAt, updatedAt: endedAt, segments: stored, finish: { startedAt: "", endedAt: new Date(endedAt).toISOString(), segments: [seg(0), seg(1), seg(2), seg(3), seg(4)] } };

  assert.deepEqual(L.missingSeqs(queued.finish.segments, stored), [1, 3, 4]);
  assert.deepEqual(L.nextStep(queued, endedAt + L.MISSING_GRACE_MS - 1), { action: "wait" });
  assert.deepEqual(L.nextStep(queued, endedAt + L.MISSING_GRACE_MS), { action: "incomplete" });
  const complete = { ...queued, finish: { ...queued.finish, segments: [seg(2), seg(0)] } };
  assert.deepEqual(L.nextStep(complete, endedAt), { action: "merge", seqs: [0, 2] });
  // 同一序号内容变了也算缺
  assert.deepEqual(L.missingSeqs([{ seq: 0, sha256: "other", bytes: 1 }], stored), [0]);

  assert.deepEqual(L.nextStep({ ...queued, stage: "transcribing" }, 0), { action: "poll" });
  assert.deepEqual(L.nextStep({ ...queued, stage: "summarizing" }, 0), { action: "summarize" });
  assert.deepEqual(L.nextStep({ ...queued, stage: "recording" }, 0), { action: "none" });
  // App 没发 finish（合盖睡着、关机、退出）：课表里的课下课后、分段停传 15 分钟，转为等待补传
  const orphan = { ...queued, stage: "recording" as const, kind: "lesson" as const, finish: undefined, updatedAt: endedAt - 60_000 };
  assert.deepEqual(L.nextStep(orphan, endedAt - 1), { action: "none" }); // 下课前不判断：上课中途断网，App 会补传
  assert.deepEqual(L.nextStep(orphan, orphan.updatedAt + L.ORPHAN_QUIET_MS - 1), { action: "none" });
  assert.deepEqual(L.nextStep(orphan, orphan.updatedAt + L.ORPHAN_QUIET_MS), { action: "incomplete" });
  // 拖堂还在传：最近有分段到达就不抢
  const dragging = { ...orphan, updatedAt: endedAt + 20 * 60_000 };
  assert.deepEqual(L.nextStep(dragging, endedAt + 30 * 60_000), { action: "none" });
  assert.deepEqual(L.nextStep(dragging, dragging.updatedAt + L.ORPHAN_QUIET_MS), { action: "incomplete" });
  // 随时录制没有计划下课时间：30 分钟没分段就算结束（建档时的占位下课时间不管）
  const adhoc = { ...orphan, kind: "adhoc" as const, endAt: endedAt + 3 * L.HOUR };
  assert.deepEqual(L.nextStep(adhoc, adhoc.updatedAt + L.ADHOC_QUIET_MS - 1), { action: "none" });
  assert.deepEqual(L.nextStep(adhoc, adhoc.updatedAt + L.ADHOC_QUIET_MS), { action: "incomplete" });
  assert.deepEqual(L.nextStep({ ...queued, stage: "done" }, 0), { action: "none" });
  assert.deepEqual(L.nextStep({ ...queued, stage: "failed", failedStage: "summarizing", attempts: 2 }, 0), { action: "retry", stage: "summarizing" });
  assert.deepEqual(L.nextStep({ ...queued, stage: "failed", failedStage: "summarizing", attempts: 3 }, 0), { action: "none" });
});

test("上海时区的 7 天窗口与报告数据", () => {
  // 上海 10-15 00:30 = UTC 10-14 16:30，窗口仍以上海 10-15 为今天
  const { from, to } = L.lessonWindow(Date.UTC(2026, 9, 14, 16, 30));
  assert.equal(L.shDate(from), "2026-10-08");
  assert.equal(L.shTime(from), "00:00");
  assert.equal(L.shDate(to), "2026-10-17");
  assert.equal(L.shMonthDay(START), "10月15日");

  const data = L.reportData({
    student: "张浩然", course: "IG数学", teacherName: "王芳", startAt: START, endAt: START + 90 * 60_000, gapMinutes: 3,
    finish: { startedAt: new Date(START - 3 * 60_000).toISOString(), endedAt: new Date(START + 95 * 60_000).toISOString(), segments: [] },
  } as unknown as LessonDoc);
  assert.deepEqual(
    { date: data.date, time: data.time, mins: data.mins, gapMinutes: data.gapMinutes },
    { date: "2026-10-15", time: "13:30–15:00", mins: 98, gapMinutes: 3 },
  );
});

test("提示词：占位符换成本课信息；标题校验跟着家长总结提示词走", () => {
  const meta = { student: "浩然", course: "IG数学", teacher: "徐翰超", monthDay: "10月15日", fullDate: "2026年10月15日", timeRange: "13:30–15:00" };
  const [system, user] = L.reportMessages(meta, L.parseArchive(JSON.stringify(archiveJson())));
  assert.match(system.content, /说话人N/);
  assert.match(user.content, /日期 2026年10月15日；时间 13:30–15:00/);
  assert.match(user.content, /【浩然 · IG数学学习反馈】/);
  assert.match(user.content, /🕐 时间：13:30–15:00/);
  assert.match(user.content, /👨‍🏫 授课老师：徐翰超/);
  assert.deepEqual(L.promptHeadings(L.DEFAULT_PROMPTS), ["1️⃣ 本节学习内容", "2️⃣ 课堂表现与掌握情况", "3️⃣ 后续建议", "4️⃣ 课后任务"]);
  // 默认模板必须带 1️⃣2️⃣3️⃣ 段名，主链路不会静默失去检查
  assert.equal(L.usesEmojiHeadings(L.DEFAULT_PROMPTS), true);
  // A5/S：建议回扣同一卡点；下节课安排不能凑建议条数；家长总结不设字数上下限。
  assert.match(L.DEFAULT_PROMPTS.parent, /每条对应 2️⃣ 里的同一个卡点/);
  assert.match(L.DEFAULT_PROMPTS.parent, /不能引入新问题/);
  assert.match(L.DEFAULT_PROMPTS.parent, /下节课.*不计.*建议/);
  assert.doesNotMatch(L.DEFAULT_PROMPTS.parent, /\d+\s*[–—~-]\s*\d+\s*字|字数|字以内|至少\s*\d+\s*字/);

  // 没有真实起止时间：整行时间删掉，不把 {时间} 留给模型
  const [, noTime] = L.reportMessages({ ...meta, timeRange: undefined }, L.parseArchive(JSON.stringify(archiveJson())));
  assert.doesNotMatch(noTime.content, /🕐 时间/);
  assert.doesNotMatch(noTime.content, /\{时间\}/);

  const custom = { ...L.DEFAULT_PROMPTS, parent: "分两段：【本课收获】【回家练习】" };
  assert.equal(L.usesEmojiHeadings(custom), false);
  const out = validJson();
  out.parentSummary = "家长您好\n\n【本课收获】\n配方\n\n【回家练习】\n练习";
  assert.equal(L.parseSummary(JSON.stringify(out), L.promptHeadings(custom)).parentSummary, out.parentSummary);
  assert.throws(() => L.parseSummary(JSON.stringify(out)), /1️⃣ 本节学习内容/);

  // 老的自定义提示词两种标题都没有：不校验，只 warn（对接人 11-05 拍板）
  assert.deepEqual(L.promptHeadings({ ...L.DEFAULT_PROMPTS, parent: "写得像老师发微信，不要客套" }), []);
});

test("区分老师：只认转写里存在的编号，判成全员老师等于没判断，标签按编号替换", () => {
  const t = "[说话人1 00:00-00:14] 今天讲二次函数。\n[说话人2 00:15-00:20] 好的。\n[说话人3 00:21-00:30] 先看顶点式。";
  assert.deepEqual([...L.speakerStats(t)].map(([id, s]) => [id, s.secs, s.lines]), [[1, 14, 1], [2, 5, 1], [3, 9, 1]]);
  assert.deepEqual(L.parseTeacher('```json\n{"teacher":[1,3,9]}\n```', t), [1, 3]);
  assert.deepEqual(L.parseTeacher('{"teacher":[1,2,3]}', t), []);
  assert.deepEqual(L.parseTeacher("不是 JSON", t), []);
  assert.equal(L.labelSpeakers(t, [1, 3]), "[老师 00:00-00:14] 今天讲二次函数。\n[学生 00:15-00:20] 好的。\n[老师 00:21-00:30] 先看顶点式。");
  assert.equal(L.labelSpeakers(t, []), t);
  assert.match(L.teacherPrompt(t), /说话人1：1 句/);
});

test("随时录制：编号格式、列表里按主题显示、会议纪要必须有三段", () => {
  assert.ok(L.isAdhocId("adhoc-0123456789abcdef"));
  assert.ok(!L.isAdhocId("adhoc-xyz") && !L.isAdhocId("recA"));
  const doc = { _id: "adhoc-0123456789abcdef", course: "教研周会", kind: "meeting", startAt: START, endAt: START + 30 * 60_000, stage: "done", copied: false, summary: "纪要" } as LessonDoc;
  assert.deepEqual(
    (({ title, start, end, status, kind, summary, reportUrl }) => ({ title, start, end, status, kind, summary, reportUrl }))(L.adhocLesson(doc, "https://x/report.html")),
    { title: "教研周会", start: "13:30", end: "14:00", status: "done", kind: "meeting", summary: "纪要", reportUrl: undefined },
  );
  assert.equal(L.adhocLesson({ ...doc, kind: "adhoc", course: "", stage: "queued" }, "").title, "随时录制");
  assert.ok(!L.isAdhocId("adhoc-xyz"));
});

test("会议纪要：议题时间转秒、丢掉坏议题和空板块、缺字段给默认；纯文本由同一份数据拼出", () => {
  const raw = "```json\n" + JSON.stringify({
    title: "教研周会", lead: "定了试讲时间",
    sections: [
      { title: "招聘", items: [{ title: "数学老师", start: "01:00", end: "05:30", conclusion: "下周三试讲" }, { title: "坏时间", start: "9:00", end: "8:00" }] },
      { title: "空板块", items: [] },
    ],
    decisions: [{ text: "下周三试讲", time: "04:10" }, { text: " " }],
    todos: [{ task: "安排教室", owner: "", due: "下周二", time: "x" }],
  }) + "\n```";
  const r = L.parseMeetingReport(raw, L.meetingSpeakers("[说话人1 00:00-00:10] 好\n[说话人2 00:10-00:40] 嗯"));
  assert.deepEqual(r.sections, [{ title: "招聘", items: [{ title: "数学老师", start: 60, end: 330, conclusion: "下周三试讲" }] }]);
  assert.deepEqual([r.decisions, r.todos, r.followups], [[{ text: "下周三试讲", time: 250 }], [{ task: "安排教室", owner: "", due: "下周二", time: null }], []]);
  assert.deepEqual(r.speakers, [["说话人2", 30], ["说话人1", 10]]);
  assert.equal(L.meetingText(r, "10月15日"), "教研周会 · 10月15日 会议纪要\n\n定了试讲时间\n\n【决定】\n1. 下周三试讲\n\n【待办】\n1. 安排教室（下周二）\n\n【待跟进】\n无");
  assert.throws(() => L.parseMeetingReport(JSON.stringify({ title: "a", lead: "b", sections: [] })), /sections/);
});

test("matchTeacher：先认飞书账号，没绑的按唯一姓名认，同名或已绑不认", () => {
  const rows = [
    { name: "郑唯梓", scheduleName: "郑唯梓", openId: "ou_zheng" },
    { name: "包天翊", scheduleName: "包天翊", openId: null },
    { name: "Jack Hou（侯东淳）", scheduleName: "Jack Hou", openId: null },
    { name: "王老师", scheduleName: "王老师", openId: null },
    { name: "王老师", scheduleName: "物理王老师", openId: null },
  ];
  assert.deepEqual(L.matchTeacher(rows, "ou_zheng", "改了名"), { teacher: rows[0], bind: false });
  assert.deepEqual(L.matchTeacher(rows, "ou_bao", " 包天翊 "), { teacher: rows[1], bind: true });
  assert.deepEqual(L.matchTeacher(rows, "ou_hou", "Jack Hou"), { teacher: rows[2], bind: true });
  assert.equal(L.matchTeacher(rows, "ou_x", "王老师"), null);
  assert.equal(L.matchTeacher(rows, "ou_fake", "郑唯梓"), null);
  assert.equal(L.matchTeacher(rows, "ou_x", ""), null);
  assert.equal(L.matchTeacher(rows, "ou_x", "陌生人"), null);
});

test("网页改报告：只改文字；清空必填项保留原文，清空列表项删掉；知识点改名同步到章节", () => {
  const old: L.ClassReport = {
    topic: "二次函数", lead: "能求顶点", content: ["配方法", "判别式"],
    mastery: [{ name: "配方", status: "基本掌握", evidence: "会配" }, { name: "判别式", status: "需要巩固", evidence: "不熟" }],
    performance: "积极", issue: { title: "符号", fix: "多练" }, homework: "作业", review: "复习", next: "下节",
    chapters: [{ start: 0, end: 60, real: 50, cat: "新知讲解", title: "讲配方", point: "配方" }, { start: 60, end: 90, real: 30, cat: "当堂练习", title: "练判别式", point: "判别式" }],
    questions: [{ time: 5, text: "为什么", answer: "因为" }], gapMinutes: 3,
  };
  const out = L.applyReportEdits("lesson", old, {
    topic: "  ", lead: "**能**求顶点", content: ["配方法", ""],
    mastery: [{ name: "completing the square", status: "已掌握", evidence: "" }, { name: "" }],
    chapters: [{ title: "讲 completing the square", start: 99, cat: "学习规划" }], questions: [{ text: "为什么？", answer: "" }],
  }) as L.ClassReport;
  assert.equal(out.topic, "二次函数");
  assert.equal(out.lead, "**能**求顶点");
  assert.deepEqual(out.content, ["配方法"]);
  assert.deepEqual(out.mastery, [{ name: "completing the square", status: "基本掌握", evidence: "会配" }]);
  assert.deepEqual(out.chapters, [
    { start: 0, end: 60, real: 50, cat: "新知讲解", title: "讲 completing the square", point: "completing the square" },
    { start: 60, end: 90, real: 30, cat: "当堂练习", title: "练判别式", point: "判别式" }, // 知识点删了，章节归属不丢时间
  ]);
  assert.deepEqual(out.questions, [{ time: 5, text: "为什么？", answer: "" }]);
  assert.equal(out.gapMinutes, 3);
  assert.equal(out.homework, "作业");
});

test("暂停：暂停的时段从档案里挖出来标成「暂停 N 分钟」，算上课时间不算学习时间；不到 30 秒的不管", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const p = L.applyPauses(a, [[45 * 60, 55 * 60]]);
  assert.deepEqual(p.segments.slice(3, 6).map((s) => [s.start / 60, s.end / 60, s.kind, s.title]), [
    [40, 45, "课堂交流", "聊游戏"], [45, 55, "课堂交流", "暂停 10 分钟"], [55, 60, "讲解", "配方法"],
  ]);
  assert.deepEqual([p.stats.learn, p.stats.chat, p.stats.first, p.stats.last], [5370 - 270, 300 + 600, 300, 7500]);
  assert.equal(L.applyPauses(a, [[100, 120]]), a);
  // 课前等学生、课后和家长单聊时的暂停不撑长课堂时长
  assert.equal(L.applyPauses(a, [[0, 280]]), a);
  assert.equal(L.applyPauses(a, [[125 * 60, 200 * 60]]), a);
  // 暂停到录音结束之后：只挖到最后一个环节为止
  assert.equal(L.applyPauses(a, [[124 * 60, 200 * 60]]).segments.at(-1)!.end, 126 * 60);
});

test("合并反馈：几节的档案接成一条时间线（两节之间 5 分钟），时长按各节相加；跨天时列出日期；提示词分节", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const recA = START - 5 * 60_000; // 第一句 05:00 = 13:30
  const items = (recB: number) => [
    { lessonId: "recA", archive: a, recStart: recA, plan: 115 * 60 },
    { lessonId: "recB", archive: a, recStart: recB, plan: 115 * 60 },
  ];
  const m = L.mergeArchives(items(START + 175 * 60_000)); // 第二节第一句 16:30
  assert.deepEqual(m.parts!.map((p) => [p.lessonId, p.start, p.end]), [["recA", 0, 7200], ["recB", 7500, 14700]]);
  assert.equal(m.segments.length, 7 + 1 + 7); // 去掉课前课后，中间一段「两节之间」
  assert.deepEqual(m.segments[7], { start: 7200, end: 7500, kind: "课间休息", title: "两节之间", detail: "" });
  assert.deepEqual(m.stats, { first: 0, last: 14700, learn: 2 * 5370, brk: 2 * 1200, chat: 2 * 630, share: 5370 / 6000 });
  assert.deepEqual(L.archiveFacts(m).homework, ["第 3 题再做一遍", "第 3 题再做一遍"]);

  const chapters = L.buildChapters("坏输出", m, ["配方法"]);
  assert.equal(chapters.length, 4); // 课间、两节之间都拆开
  const doc = { student: "浩然", course: "IG数学", teacherName: "王芳", kind: "merged", startAt: START, endAt: START, archive: m, report: { chapters } as L.ClassReport } as unknown as LessonDoc;
  const c = L.lessonClock(doc)!;
  assert.deepEqual([c.total, c.over, c.recStart], [240, 10, START]);
  assert.deepEqual(c.parts!.map((p) => (p.recStart + p.start * 1000 - START) / 60_000), [0, 180]);
  const data = L.reportData(doc);
  assert.deepEqual([data.date, data.time, data.mins], ["2026-10-15", "13:30–15:30、16:30–18:30", 240]);

  const [, user] = L.reportMessages({ student: "浩然", course: "IG数学", teacher: "王芳", monthDay: "10月15日", merged: { labels: L.partLabels(m.parts!, true, true), days: ["10月15日"] } }, m);
  assert.match(user.content, /这是 2 节课合并的一份反馈（10月15日 13:30–15:30、10月15日 16:30–18:30）/);
  assert.doesNotMatch(user.content, /这两次课/);
  assert.match(user.content, /—— 第 2 节 ——\n5\. /);
  assert.match(L.chapterPrompt(m, ["配方法"]), /—— 第 1 节 ——\n0\. [\s\S]*—— 课间休息 ——\n3\. [\s\S]*—— 第 2 节 ——\n5\. /);

  const twoDays = L.mergeArchives(items(START + 24 * 3_600_000 - 5 * 60_000));
  assert.equal(L.reportData({ ...doc, archive: twoDays }).time, "10.15 13:30–15:30、10.16 13:30–15:30");
  const [, user2] = L.reportMessages({ student: "浩然", course: "IG数学", teacher: "王芳", monthDay: "10月16日", merged: { labels: L.partLabels(twoDays.parts!, true), days: ["10月15日", "10月16日"] } }, twoDays);
  assert.doesNotMatch(user2.content, /向您汇报一下/); // 抬头由程序生成，旧合并指令已删

  const row = L.mergedLesson({ _id: "merged-0123456789abcdef", student: "浩然", course: "IG数学", startAt: START, endAt: START + HOUR_MS, stage: "done", sources: ["recA", "recB"], summary: "总结", reportToken: "tok" } as unknown as LessonDoc, "https://x/report.html");
  assert.deepEqual([row.title, row.kind, row.sources, row.status, row.reportUrl], ["浩然 · 合并反馈", "merged", ["recA", "recB"], "done", "https://x/report.html?t=tok"]);
  assert.ok(L.isMergedId(row.id) && !L.isAdhocId(row.id));

  // 随时录制没有学生，跟谁都能合；课表课按规范化 studentIds 认同一个学生组（支持改名与重排，拒绝缺 ID 或不同 ID）
  assert.deepEqual(L.mergeStudent([{ student: "浩然", studentIds: ["rec1"] }, { kind: "adhoc", student: "" }]), { student: "浩然", studentIds: ["rec1"] });
  assert.deepEqual(L.mergeStudent([{ student: "浩然旧名", studentIds: ["rec2", "rec1"] }, { student: "浩然新名", studentIds: ["rec1", "rec2"] }]), { student: "浩然新名", studentIds: ["rec1", "rec2"] });
  assert.deepEqual(L.mergeStudent([{ kind: "adhoc" }, { kind: "adhoc" }]), { student: "", studentIds: [] });
  assert.equal(L.mergeStudent([{ student: "浩然", studentIds: ["rec1"] }, { student: "子涵", studentIds: ["rec2"] }, { kind: "adhoc" }]), null);
  assert.equal(L.mergeStudent([{ student: "浩然" }, { student: "浩然", studentIds: ["rec1"] }]), null);
  const adhocOnly = L.mergedLesson({ _id: "merged-0123456789abcdef", student: "", course: "雅思口语", startAt: START, endAt: START + HOUR_MS, stage: "done" } as unknown as LessonDoc, "https://x/report.html");
  assert.equal(adhocOnly.title, "雅思口语 · 合并反馈");
});

test("不算录制：课表课或短录音说话不到 100 字；失败重试用完才显示「没能生成」", () => {
  const tx = (text: string) => `[说话人1 00:01-00:04] ${text}`;
  assert.equal(L.spokenChars(tx("呵呵。")), 2);
  assert.equal(L.isEmptyRecording(272, tx("呵呵")), true);
  assert.equal(L.isEmptyRecording(299, tx("好".repeat(99))), true);
  assert.equal(L.isEmptyRecording(299, tx("好".repeat(100))), false); // 短但真在讲
  assert.equal(L.isEmptyRecording(600, ""), true);
  assert.equal(L.isEmptyRecording(5599, tx("怎么不行？"), "lesson"), true);
  assert.equal(L.isEmptyRecording(5599, tx("好".repeat(100)), "lesson"), false);
  assert.equal(L.isEmptyRecording(5599, tx("怎么不行？"), "meeting"), false);
  assert.equal(L.isEmptyRecording(300, tx("不行。")), true);
  assert.equal(L.isEmptyRecording(300, tx("好".repeat(100))), false);
  const schedule = { id: "rec1", cancelled: false } as L.ScheduleLesson;
  assert.equal(L.lessonStatus(schedule, { stage: "empty", attempts: 0 }), "empty");
  assert.equal(L.lessonStatus(schedule, { stage: "failed", attempts: 2 }), "processing");
  assert.equal(L.lessonStatus(schedule, { stage: "failed", attempts: L.MAX_ATTEMPTS }), "failed");
});

const pmeta = (extra: Record<string, unknown> = {}) => ({ student: "浩然", course: "IG数学", teacher: "王芳", monthDay: "10月15日", ...extra });

test("抬头时间：随时录制、不到 5 分钟、没学生都不写时间行", () => {
  assert.equal(L.timeRangeOf(START, START + 90 * 60_000, "lesson"), "13:30–15:00");
  assert.equal(L.timeRangeOf(START, START + 4 * 60_000, "lesson"), undefined);
  assert.equal(L.timeRangeOf(START, START + 90 * 60_000, "adhoc"), undefined);
});

test("家长总结抬头：标题/日期/时间/老师一律程序写，模型写的丢掉；没时间就不留时间行", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const ctx = L.summaryContext(pmeta({ fullDate: "2026年10月15日", timeRange: "13:30–15:00" }), a);
  assert.equal(ctx.title, "【浩然 · IG数学学习反馈】");
  assert.equal(L.summaryContext(pmeta({ student: "" }), a).title, "【IG数学学习反馈】"); // 缺学生不留多余分隔符
  const wrong = "【别人家孩子数学学习反馈】\n\n📅 日期：2026年1月1日\n🕐 时间：23:00–23:30\n👨‍🏫 授课老师：李老师\n\n1️⃣ 本节学习内容\n配方法\n\n2️⃣ 课堂表现与掌握情况\n在提示下完成\n\n3️⃣ 后续建议\n练习\n\n有任何问题欢迎随时联系我～";
  const s = L.parseSummary(JSON.stringify({ ...validJson(), parentSummary: wrong }), L.promptHeadings(L.DEFAULT_PROMPTS), ctx).parentSummary;
  assert.match(s, /^【浩然 · IG数学学习反馈】\n\n📅 日期：2026年10月15日\n🕐 时间：13:30–15:00\n👨‍🏫 授课老师：王芳老师\n\n1️⃣ 本节学习内容/);
  assert.doesNotMatch(s, /别人家孩子|2026年1月1日|23:00|李老师|有任何问题/);
  const noTime = L.parseSummary(JSON.stringify({ ...validJson(), parentSummary: wrong }), L.promptHeadings(L.DEFAULT_PROMPTS), { ...ctx, timeRange: undefined }).parentSummary;
  assert.doesNotMatch(noTime, /🕐 时间/);
  // 合并反馈：多位老师按出现顺序去重列出；一个都没有就不写老师行
  assert.equal(L.summaryContext(pmeta({ merged: { labels: [], days: [], teachers: ["王芳", "李强", "王芳"] } }), a).teacher, "王芳老师、李强老师");
  assert.equal(L.summaryContext(pmeta({ teacher: "" }), a).teacher, ""); // 没有老师就不写这一行
});

test("4️⃣ 只认档案里的作业：漏写补上，没作业硬写整段删", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const ctx = L.summaryContext(pmeta(), a);
  assert.deepEqual(ctx.homework, ["第 3 题再做一遍"]);
  const body = "1️⃣ 本节学习内容\n配方法\n\n2️⃣ 课堂表现与掌握情况\n在提示下完成\n\n3️⃣ 后续建议\n练习";
  const out = (parentSummary: string) => JSON.stringify({ ...validJson(), parentSummary });
  assert.match(L.parseSummary(out(body), L.promptHeadings(L.DEFAULT_PROMPTS), ctx).parentSummary, /4️⃣ 课后任务\n第 3 题再做一遍$/);
  const noHw = L.summaryContext(pmeta(), { ...a, facts: [] });
  const s2 = L.parseSummary(out(body + "\n\n4️⃣ 课后任务\n刷两套真题"), L.promptHeadings(L.DEFAULT_PROMPTS), noHw).parentSummary;
  assert.doesNotMatch(s2, /4️⃣|刷两套真题/);
});

test("家长总结：清掉 markdown；A7 分数等级抛错重试；分段字数只记日志", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const ctx = L.summaryContext(pmeta(), a);
  const out = (parentSummary: string) => JSON.stringify({ ...validJson(), parentSummary });
  const messy = "1️⃣ 本节学习内容\n# 配方法\n- 三种形式\n\n2️⃣ 课堂表现与掌握情况\n在提示下完成\n\n3️⃣ 后续建议\n练习";
  assert.doesNotMatch(L.parseSummary(out(messy), L.promptHeadings(L.DEFAULT_PROMPTS), ctx).parentSummary, /^#|^- /m);
  assert.throws(() => L.parseSummary(out("1️⃣ 本节学习内容\n正确率 80%\n\n2️⃣ 课堂表现与掌握情况\n在提示下完成\n\n3️⃣ 后续建议\n练习"), L.promptHeadings(L.DEFAULT_PROMPTS), ctx), /分数|百分比|等级/);
  const ok = "1️⃣ 本节学习内容\n做了 2 道真题，1.5 小时\n\n2️⃣ 课堂表现与掌握情况\n在提示下完成\n\n3️⃣ 后续建议\n练习";
  assert.match(L.parseSummary(out(ok), L.promptHeadings(L.DEFAULT_PROMPTS), ctx).parentSummary, /2 道真题/);

  const logs: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try { L.parseSummary(out(ok), L.promptHeadings(L.DEFAULT_PROMPTS), ctx); } finally { console.log = orig; }
  const line = logs.find((l) => l.startsWith("[parentSummary] 字数"))!;
  assert.match(line, /1️⃣=\d+ 2️⃣=\d+ 3️⃣=\d+ 4️⃣=\d+/);
  assert.doesNotMatch(line, /A2/); // 字数只记日志，不是任何标准
});

test("A3：档案里有老师纠正或提示环节，2️⃣ 必须写出提示下做到的部分；没有就不要求", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const withFix: L.Archive = { ...a, moments: [...a.moments, { time: 100, type: "老师纠正", text: "先看方向" }] };
  const ctx = L.summaryContext(pmeta(), withFix);
  assert.equal(ctx.needsHint, true);
  const out = (parentSummary: string) => JSON.stringify({ ...validJson(), parentSummary });
  const independent = out("1️⃣ 本节学习内容\n配方法\n\n2️⃣ 课堂表现与掌握情况\n能够独立配方\n\n3️⃣ 后续建议\n练习");
  assert.throws(() => L.parseSummary(independent, L.promptHeadings(L.DEFAULT_PROMPTS), ctx), /提示|引导|纠正/);
  const clean = L.summaryContext(pmeta(), { ...a, moments: [], segments: a.segments.map((s) => ({ ...s, detail: "" })) });
  assert.equal(clean.needsHint, false);
  assert.match(L.parseSummary(independent, L.promptHeadings(L.DEFAULT_PROMPTS), clean).parentSummary, /能够独立配方/);
  // strict:false 放行 A3，但 A7 剥空正文和缺段名都必须失败。
  assert.match(L.parseSummary(independent, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }).parentSummary, /能够独立配方/);
  const stillBad = out("1️⃣ 本节学习内容\n配方法\n\n2️⃣ 课堂表现与掌握情况\n专注度很高\n\n3️⃣ 后续建议\n练习");
  assert.throws(() => L.parseSummary(stillBad, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }), /2️⃣.*正文.*空/);
  assert.throws(() => L.parseSummary(out("家长您好"), L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }), /1️⃣ 本节学习内容/);
});

test("A7 兜底：strict:false 按句剥掉含分数等级的句子，其余内容和段名保留", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const ctx = L.summaryContext(pmeta(), a);
  const out = (parentSummary: string) => JSON.stringify({ ...validJson(), parentSummary });
  const bad = out("1️⃣ 本节学习内容\n学习了三种形式。正确率 80%。练习了配方法。\n\n2️⃣ 课堂表现与掌握情况\n专注度较高。在提示下完成配方；正确率 80%；其他步骤独立完成。\n\n3️⃣ 后续建议\n整理错题。优秀。");
  const s = L.parseSummary(bad, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }).parentSummary;
  assert.doesNotMatch(s, /正确率|专注度|优秀/);
  assert.match(s, /学习了三种形式。练习了配方法。/);
  assert.match(s, /在提示下完成配方；其他步骤独立完成。/);
  assert.match(s, /3️⃣ 后续建议\n整理错题。/);
  // 剥完各段仍有正常正文时才可生成（缺段名仍然报错，见上一条）
});

test("B1 A7 兜底：得分/满分/7-10 这类分数写法也拦、按分句剥", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const ctx = L.summaryContext(pmeta(), a);
  const out = (parentSummary: string) => JSON.stringify({ ...validJson(), parentSummary });
  const scored = out("1️⃣ 本节学习内容\n练习了配方法。\n\n2️⃣ 课堂表现与掌握情况\n在提示下完成配方，本次测验得分 85 分，满分 100 分。\n\n3️⃣ 后续建议\n练习。");
  assert.throws(() => L.parseSummary(scored, L.promptHeadings(L.DEFAULT_PROMPTS), ctx), /分数|百分比|等级/);
  assert.throws(() => L.parseSummary(scored, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }), /2️⃣.*正文.*空/);

  const ratio = out("1️⃣ 本节学习内容\n练习了配方法。\n\n2️⃣ 课堂表现与掌握情况\n十道题对了七道（7/10），得了 85 分。\n\n3️⃣ 后续建议\n练习。");
  assert.throws(() => L.parseSummary(ratio, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }), /2️⃣.*正文.*空/);
  // 同一句里的「十道题对了八道」也得整句删掉（没依据的数字）
  const eighty = out("1️⃣ 本节学习内容\n练习了配方法。\n\n2️⃣ 课堂表现与掌握情况\n十道题对了八道，正确率八成。\n\n3️⃣ 后续建议\n练习。");
  assert.throws(() => L.parseSummary(eighty, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }), /2️⃣.*正文.*空/);
});

test("B1 A7 兜底：剥空 2️⃣ 时判失败，不补中性句", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const ctx = L.summaryContext(pmeta(), a);
  const out = (parentSummary: string) => JSON.stringify({ ...validJson(), parentSummary });
  const empty2 = out("1️⃣ 本节学习内容\n练习了配方法。\n\n2️⃣ 课堂表现与掌握情况\n专注度较高。\n\n3️⃣ 后续建议\n练习。");
  assert.throws(() => L.parseSummary(empty2, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }), /2️⃣.*正文.*空/);
});

test("B1/S16：评分上下文整句剥除，普通 7/10 和积分教学保留", () => {
  const ctx = L.summaryContext(pmeta(), L.parseArchive(JSON.stringify(archiveJson())));
  const math = "计算 7/10，把积分拆成两部分。";
  const body = (performance: string) => JSON.stringify({ ...validJson(), parentSummary: `1️⃣ 本节学习内容\n${math}\n\n2️⃣ 课堂表现与掌握情况\n${performance}\n\n3️⃣ 后续建议\n先列出配方步骤再核对符号。` });
  for (const score of ["得分 85 分", "满分 100 分", "本次测验为 7/10", "十道题对了七道（7/10）", "考试成绩为 85 分", "答题统计为 7/10", "这次考了 85 分", "考试得分85分"]) {
    for (const separator of ["。", "；", "\n"]) {
      const raw = body(`在提示下完成配方${separator}先核对条件，${score}${separator}其他步骤独立完成。`);
      assert.throws(() => L.parseSummary(raw, undefined, ctx), /分数|百分比|等级/, score);
      const cleaned = L.parseSummary(raw, undefined, ctx, { strict: false }).parentSummary;
      assert.ok(cleaned.includes(math), math);
      assert.ok(cleaned.includes(`在提示下完成配方${separator}`));
      assert.ok(cleaned.includes("其他步骤独立完成。"));
      assert.ok(!cleaned.includes("先核对条件"), score); // 逗号前的同句内容一起剥除。
      assert.ok(!cleaned.includes(score), score);
    }
  }
  for (const strict of [true, false]) {
    const ordinary = "在提示下计算 7/10，并辨认钟面上的 85 分刻度。";
    assert.ok(L.parseSummary(body(ordinary), undefined, ctx, { strict }).parentSummary.includes(ordinary));
  }
});

test("B1/S16：逐个 1️⃣2️⃣3️⃣ 空正文都失败，含 3️⃣ 后有 4️⃣", () => {
  const baseCtx = L.summaryContext(pmeta(), L.parseArchive(JSON.stringify(archiveJson())));
  const headings = ["1️⃣ 本节学习内容", "2️⃣ 课堂表现与掌握情况", "3️⃣ 后续建议"];
  for (const homework of [[], ["把配方步骤写一遍"]]) {
    const ctx = { ...baseCtx, homework };
    for (const emptyAt of [0, 1, 2]) {
      for (const empty of [" \n\t ", "专注度较高。", "本次测验为 7/10。", "成绩为 85 分。"]) {
        const parentSummary = headings.map((heading, i) => `${heading}\n${i === emptyAt ? empty : "在提示下核对配方步骤。"}`).join("\n\n")
          + (homework.length ? `\n\n4️⃣ 课后任务\n${homework[0]}` : "");
        const raw = JSON.stringify({ ...validJson(), parentSummary });
        assert.throws(() => L.parseSummary(raw, undefined, ctx, { strict: false }), new RegExp(`${emptyAt + 1}️⃣.*正文.*空`));
        if (!empty.trim()) assert.throws(() => L.parseSummary(raw, undefined, ctx), /正文.*空/);
      }
    }
  }
});

test("B2/S45：分钟、分步、分布、分式和钟点两种 strict 都保留", () => {
  const ctx = L.summaryContext(pmeta(), L.parseArchive(JSON.stringify(archiveJson())));
  const content = "用 20 分钟分步讲解概率分布。把 1/2 代入公式求值。化成 3/4 再通分。把积分拆成两部分。分数7/10保持不变。";
  const performance = "在提示下完成第 15 题，做了 2 道真题，耗时 1.5 小时。测验前用 15 分钟复习分布。";
  const advice = "先分步核对公式。下节课明天 10 点 30 分开始。下节课也可能 10点30分开始。下节课测验从10点30分开始。考试前用15 分钟分步复习概率分布。";
  const raw = JSON.stringify({ ...validJson(), parentSummary: `1️⃣ 本节学习内容\n${content}\n\n2️⃣ 课堂表现与掌握情况\n${performance}\n\n3️⃣ 后续建议\n${advice}` });
  for (const strict of [true, false]) {
    const summary = L.parseSummary(raw, undefined, ctx, { strict }).parentSummary;
    for (const sentence of [content, performance, advice]) assert.ok(summary.includes(sentence), sentence);
  }
});

test("课后提醒支持明确约定、空报告、旧报告及老师主动清空", () => {
  const archive = L.parseArchive(JSON.stringify(archiveJson()));
  const note = "老师会发本课笔记，可以对照笔记检查梯子题的第一行方程。";
  archive.facts.push({ type: "课后约定", time: archive.stats.last, text: "老师会发本课笔记" });
  const meta = { student: "A", course: "数学", teacher: "B", monthDay: "10月15日" };
  const [, user] = L.reportMessages(meta, archive, { ...L.DEFAULT_PROMPTS, report: "自定义报告" });
  assert.match(user.content, /自定义报告/);
  assert.match(user.content, /课后约定：老师会发本课笔记/);
  assert.match(user.content, /写空字符串/);
  const input = validJson();
  const parse = (reminder: unknown) => L.parseSummary(JSON.stringify({ ...input, report: { ...input.report, reminder } })).report;
  const original = L.assembleReport(parse(note), archive, "");
  assert.equal(lessonReminder(original), note);
  assert.equal(lessonReminder(L.applyReportEdits("lesson", original, { reminder: "" }) as L.ClassReport), "");
  assert.equal(lessonReminder(L.assembleReport(parse(null), archive, "")), "第 3 题再做一遍");
  assert.equal(lessonReminder(L.assembleReport(parse("本课数据不足。"), { ...archive, facts: [] }, "")), "");
  assert.equal(lessonReminder({ homework: "课上没有明确布置作业", next: "下次讲二次不等式" }), "");
  assert.equal(lessonReminder({ homework: "具体检查第三题", next: "下节课带上试卷" }), "具体检查第三题\n下节课带上试卷");
});

// ---------- 老师自己的总结风格 ----------

const letter = (text: string) => JSON.stringify({ ...validJson(), parentSummary: text });

test("总结风格：只换家长总结一段，底线要求接在后面；没有风格原样返回", () => {
  const styled = L.withStyle(L.DEFAULT_PROMPTS, { parent: "  写成一封信，开头「{学生}爸爸妈妈好」  " });
  assert.equal(styled.rules, L.DEFAULT_PROMPTS.rules);
  assert.equal(styled.report, L.DEFAULT_PROMPTS.report);
  assert.ok(styled.parent.startsWith("parentSummary 写作要求（这位老师自己的写法）：\n写成一封信，开头「{学生}爸爸妈妈好」\n\n共同要求："));
  assert.ok(styled.parent.endsWith(L.STYLE_GUARD));
  assert.equal(L.withStyle(L.DEFAULT_PROMPTS, null), L.DEFAULT_PROMPTS);
  assert.equal(L.withStyle(L.DEFAULT_PROMPTS, { parent: " \n " }), L.DEFAULT_PROMPTS);
  // 底线里不能出现 1️⃣ 段名或【】，否则会把老师自己的版式拉回标准版式 / 变成必填标题
  assert.equal(L.usesEmojiHeadings(L.withStyle(L.DEFAULT_PROMPTS, { parent: "写成一封信" })), false);
  assert.deepEqual(L.promptHeadings(L.withStyle(L.DEFAULT_PROMPTS, { parent: "写成一封信" })), []);
});

test("总结风格：老师自己的版式保留称呼和结尾，不套标准抬头；A7 照样拦，重试后按句剥", () => {
  const free = "小宇爸爸妈妈好，和您同步今天的课堂情况~\n\n今天练了复述。\n\n有任何问题您随时发我消息[太阳]";
  assert.equal(L.parseSummary(letter(free), []).parentSummary, free);
  const grade = "小宇爸爸妈妈好~\n\n今天专注度很高。复述练了 5 遍。\n\n有任何问题您随时发我消息";
  assert.throws(() => L.parseSummary(letter(grade), []), /等级或专注度/);
  assert.equal(L.parseSummary(letter(grade), [], undefined, { strict: false }).parentSummary, "小宇爸爸妈妈好~\n\n复述练了 5 遍。\n\n有任何问题您随时发我消息");
  assert.throws(() => L.parseSummary(letter("  "), []), /parentSummary/);
});

test("总结风格：分数、等级在老师自己的版式里也不写；重试后按句剥掉，代码块围栏清掉", () => {
  const score = "完成一套 P1 真题，得分26/40，等级A。";
  assert.throws(() => L.parseSummary(letter(score), []), /分数/);
  const messy = "```\n今天做了一套 P1 真题。得分26/40。\n\n复述练了 5 遍。```";
  assert.equal(L.parseSummary(letter(messy), [], undefined, { strict: false }).parentSummary, "今天做了一套 P1 真题。\n\n复述练了 5 遍。");
  assert.equal(L.parseSummary(letter("把 3/4 化成小数，练了 20 分钟。答案：3/4。"), []).parentSummary, "把 3/4 化成小数，练了 20 分钟。答案：3/4。");
  // 成绩栏、单独的等级、全角百分号也拦
  for (const bad of ["听力：39/40。", "本次测验等级为 A。", "本次测验 85％。"]) assert.throws(() => L.parseSummary(letter(bad), []), /分数/, bad);
});

test("A7：成绩栏的分数写法、「成绩是 B」也拦；「得分点」放行；程序补的作业是老师原话，不剥", () => {
  for (const bad of ["听力：8.0 分，阅读：7.5 分。", "本次测验成绩为 B。", "成绩：B。", "听力：8.0，阅读：7.5。"]) assert.throws(() => L.parseSummary(letter(bad), []), /分数/, bad);
  assert.equal(L.parseSummary(letter("听力：20 分钟。"), []).parentSummary, "听力：20 分钟。");
  assert.equal(L.parseSummary(letter("这道题的得分点是把 3/4 化成小数。"), []).parentSummary, "这道题的得分点是把 3/4 化成小数。");
  assert.throws(() => L.parseSummary(letter("听力：8.0（上次 7.5）。"), []), /分数/);
  assert.throws(() => L.parseSummary(letter("听力：8.0 （上次 7.5）。"), []), /分数/);
  assert.equal(L.parseSummary(letter("先圈出本题的得分点，再写得分要点。"), []).parentSummary, "先圈出本题的得分点，再写得分要点。");
  const archive = L.parseArchive(JSON.stringify({ ...archiveJson(), facts: [{ time: "100:00", type: "作业", text: "订正上次考试得分 85 分的试卷" }] }));
  const meta = { student: "浩然", course: "IG数学", teacher: "王", monthDay: "10月15日", fullDate: "2026年10月15日" };
  const ctx = L.summaryContext(meta, archive);
  const body = letter("1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n在提示下能够配方\n\n3️⃣ 后续建议\n先圈条件");
  assert.match(L.parseSummary(body, L.promptHeadings(L.DEFAULT_PROMPTS), ctx).parentSummary, /4️⃣ 课后任务\n订正上次考试得分 85 分的试卷$/);
  // 模型写了 4️⃣ 和那句作业、两次都被 A7 拦：兜底剥掉后按档案原句补回，不交空标题
  const twice = letter("1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n在提示下能够配方\n\n3️⃣ 后续建议\n先圈条件\n\n4️⃣ 课后任务\n订正上次考试得分 85 分的试卷");
  assert.match(L.parseSummary(twice, L.promptHeadings(L.DEFAULT_PROMPTS), ctx, { strict: false }).parentSummary, /4️⃣ 课后任务\n订正上次考试得分 85 分的试卷$/);
  // 两条作业只剥掉一条：兜底按档案原句、用配置的段名整段重建；模型写的段名（可能带分数、带「- 」）不用
  const two = { ...L.summaryContext(meta, L.parseArchive(JSON.stringify({ ...archiveJson(), facts: [{ time: "100:00", type: "作业", text: "订正上次考试得分 85 分的试卷" }, { time: "100:30", type: "作业", text: "明天带上错题本" }] }))), homeworkHeading: "4️⃣ 本周练习" };
  for (const head of ["4️⃣ 本周练习", "- 4️⃣ 本周练习（本次测验得分 98 分）"]) {
    const both = letter(`1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n在提示下能够配方\n\n3️⃣ 后续建议\n先圈条件\n\n${head}\n订正上次考试得分 85 分的试卷。明天带上错题本。`);
    const fixed = L.parseSummary(both, [], two, { strict: false }).parentSummary;
    assert.match(fixed, /4️⃣ 本周练习\n订正上次考试得分 85 分的试卷；明天带上错题本$/, head);
    assert.doesNotMatch(fixed, /98/);
  }
  // 首次通过的路径：段名前有空格、段名后加了档案里没有的话，都换成配置段名；没作业时整段删
  const noHw = { ...two, homework: [] };
  assert.doesNotMatch(L.parseSummary(letter("1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n在提示下能够配方\n\n3️⃣ 后续建议\n先圈条件\n\n  4️⃣ 本周练习\n明天抄十遍"), [], noHw).parentSummary, /抄十遍/);
  assert.match(L.parseSummary(letter("1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n在提示下能够配方\n\n3️⃣ 后续建议\n先圈条件\n\n4️⃣ 本周练习（周五必须交）\n订正试卷，带上错题本"), [], two).parentSummary, /\n4️⃣ 本周练习\n订正试卷，带上错题本$/);
  // 模型漏写 4️⃣：按配置的段名补
  assert.match(L.parseSummary(letter("1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n在提示下能够配方\n\n3️⃣ 后续建议\n先圈条件"), [], two).parentSummary, /\n4️⃣ 本周练习\n/);
  // 老师自己的版式里末行以 4️⃣ 开头的正常内容不动
  assert.equal(L.parseSummary(letter("今天练了复述。\n\n4️⃣ 回家带上练习本。"), [], undefined, { strict: false }).parentSummary, "今天练了复述。\n\n4️⃣ 回家带上练习本。");
});

test("总结风格：writeSummary 不合格带原因重试一次，标准版式照样规范抬头", async () => {
  const archive = L.parseArchive(JSON.stringify(archiveJson()));
  const meta = { student: "浩然", course: "IG数学", teacher: "王", monthDay: "10月15日", fullDate: "2026年10月15日" };
  const calls: Array<Array<{ role: string; content: string }>> = [];
  const answers = [letter("浩然家长好\n\n今天专注度很高。"), letter("浩然爸爸妈妈好\n\n今天练了配方法。")];
  const chat: L.Chat = async (messages) => { calls.push(messages); return answers[calls.length - 1]; };
  const out = await L.writeSummary(chat, meta, archive, L.withStyle(L.DEFAULT_PROMPTS, { parent: "写成一封信" }));
  assert.equal(out.parentSummary, "浩然爸爸妈妈好\n\n今天练了配方法。");
  assert.equal(calls.length, 2);
  assert.match(calls[1].at(-1)!.content, /专注度/);
  assert.match(calls[0][1].content, /写成一封信\n\n共同要求：/);

  // 自由版式：风格里提到的【】不是必填标题；通用版的分数规则不因档案有成绩而放松
  const noHead = await L.writeSummary(async () => letter("浩然爸爸妈妈好\n\n今天练了配方法。"), meta, archive, L.withStyle(L.DEFAULT_PROMPTS, { parent: "写一封信，不要用【课堂表现】这样的标题" }));
  assert.equal(noHead.parentSummary, "浩然爸爸妈妈好\n\n今天练了配方法。");

  // 风格沿用 1️⃣ 段名：程序照样重写抬头
  const emoji = L.withStyle(L.DEFAULT_PROMPTS, { parent: "1️⃣ 本节学习内容\n2️⃣ 课堂表现与掌握情况\n3️⃣ 后续建议" });
  const std = await L.writeSummary(async () => letter("自己写的标题\n\n1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n能够配方\n\n3️⃣ 后续建议\n先圈条件"), meta, archive, emoji);
  assert.match(std.parentSummary, /^【浩然 · IG数学学习反馈】\n\n📅 日期：2026年10月15日/);

  // 写法范例里有一行以 4️⃣ 开头，不算标准版式：整封信原样交付，不会只剩抬头
  const free4 = L.withStyle(L.DEFAULT_PROMPTS, { parent: "写成一封信。\n范例：\n小宇爸爸妈妈好\n4️⃣ 回家带上练习本。" });
  const letter4 = await L.writeSummary(async () => letter("浩然爸爸妈妈好\n\n今天练了配方法。\n\n4️⃣ 回家带上练习本。"), meta, archive, free4);
  assert.equal(letter4.parentSummary, "浩然爸爸妈妈好\n\n今天练了配方法。\n\n4️⃣ 回家带上练习本。");

  // 通用模板（不是老师风格）仍按老规则：只有 1️⃣ 和 4️⃣ 也算标准版式，没作业时模型硬写的 4️⃣ 照样删
  const legacy = { ...L.DEFAULT_PROMPTS, parent: "1️⃣ 今日重点\n4️⃣ 课后任务" };
  const noHomework = L.parseArchive(JSON.stringify({ ...archiveJson(), facts: [] }));
  const leg = await L.writeSummary(async () => letter("1️⃣ 今日重点\n配方\n\n4️⃣ 课后任务\n抄十遍"), meta, noHomework, legacy);
  assert.doesNotMatch(leg.parentSummary, /抄十遍/);

  // 模板的作业段名带分数：校验和补作业都用去掉括号后的段名，不会因此生成失败，也不带出分数
  const hw = L.parseArchive(JSON.stringify({ ...archiveJson(), facts: [{ time: "100:00", type: "作业", text: "带上错题本" }] }));
  for (const head of ["4️⃣ 本周练习（本次测验得分 98 分）", "4️⃣ 本周练习（98分）"]) {
    const t = L.withStyle(L.DEFAULT_PROMPTS, { parent: `1️⃣ 本节学习内容\n2️⃣ 课堂表现\n${head}` });
    const out = await L.writeSummary(async () => letter("1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现\n在提示下能够配方"), meta, hw, t);
    assert.match(out.parentSummary, /\n4️⃣ 本周练习\n带上错题本$/, head);
  }
  // 全角空格缩进的虚构作业（没作业）也删
  const fw = await L.writeSummary(async () => letter("1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n在提示下能够配方\n\n3️⃣ 后续建议\n先圈条件\n\n\u3000\u30004️⃣ 课后任务\n明天抄十遍"), meta, noHomework, L.DEFAULT_PROMPTS);
  assert.doesNotMatch(fw.parentSummary, /抄十遍/);

  // 段名里的占位符：按替换后的文本校验
  const ph = L.withStyle(L.DEFAULT_PROMPTS, { parent: "1️⃣ {课程}学习内容\n2️⃣ 课堂表现" });
  const phOut = await L.writeSummary(async () => letter("1️⃣ IG数学学习内容\n配方\n\n2️⃣ 课堂表现\n在提示下能够配方"), meta, archive, ph);
  assert.match(phOut.parentSummary, /1️⃣ IG数学学习内容/);
  assert.doesNotMatch(std.parentSummary, /自己写的标题/);
});

test("长课档案不能用最后一句覆盖全课或漏掉首尾，安静做题不误拦", () => {
  const text = Array.from({ length: 85 }, (_, i) => `[老师 ${66+i}:00-${66+i}:30] 题目${i}`).join("\n");
  const chunks = L.splitTranscriptForArchive(text);
  assert.equal(chunks.join("\n"), text);
  assert.equal(chunks.length, 4);
  const raw = JSON.stringify({ segments: [seg("66:00", "151:00", "练习", "打印练习")] });
  assert.throws(() => L.parseArchive(raw, text), /细分/);
  assert.throws(() => L.parseArchive(JSON.stringify({ segments: [seg("90:00", "95:00", "讲题")] }), text), /未归入/);
  assert.doesNotThrow(() => L.parseArchive(raw, "[老师 66:00-66:01] 做题\n[学生 150:00-150:02] 好了"));
});

test("原话按学习环节过滤，合并课移到各节时间线上，课前、课后和私事不串节", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const t = "[学生 01:00-01:05] 私事\n[学生 06:00-06:01] 公式\n[老师 42:00-42:03] 闲聊\n[老师 62:00-62:01] 课间\n[老师 125:20-125:30] 私事";
  const merged = L.mergeArchives(["a","b"].map(lessonId => ({ lessonId, archive: a, recStart: 0, plan: 7200 })));
  assert.equal(L.learningDialogue(merged, [t,t]), "[学生 01:00-01:01] 公式\n[学生 126:00-126:01] 公式");
});

test("教学原话进入两份报告的共同输入，核验知识点时间；宽松重试仍拦截空洞长课", async () => {
  const t = Array.from({ length: 40 }, (_, i) => `[学生 21:${10+i}-21:${11+i}] 配方法回答${i}`).join("\n");
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const p = L.withStyle(L.DEFAULT_PROMPTS, { parent: "给家长写一封信" });
  const data = validJson();
  Object.assign(a.segments[2], { focus: "配方法", line: 1 });
  data.report.content = ["配方法"];
  Object.assign(data.report.mastery[0], { time: "21:10", status: "本课已学习", evidence: "讨论配方法" });
  const out = await L.writeSummary(async messages => {
    assert.match(messages[1].content, /回答0[\s\S]*回答39/);
    return JSON.stringify(data);
  }, pmeta(), a, p, [t]);
  assert.equal(out.report.mastery[0].time, 1270);
  Object.assign(data.report.mastery[0], { time: "98:00" });
  assert.equal((await L.writeSummary(async () => JSON.stringify(data), pmeta(), a, p, [t])).report.mastery[0].time, undefined);
  for (const patch of [{ mastery: [] }, { lead: "数据不足", performance: "数据不足", review: "数据不足" }]) {
    let attempts = 0;
    await assert.rejects(L.writeSummary(async () => {
      attempts++;
      return JSON.stringify({ ...data, report: { ...data.report, ...patch } });
    }, pmeta(), a, p, [t]), /长课缺少/);
    assert.equal(attempts, 2);
  }
});

test("超长教学原话按全课抽样，保留首尾并限制总字符数", () => {
  const a = L.parseArchive(JSON.stringify(archiveJson()));
  const t = Array.from({ length: 600 }, (_, i) => `[学生 21:00-21:01] 第${i}句${"甲".repeat(i % 250)}`).join("\n");
  const text = L.learningDialogue(a, [t]);
  assert.ok(text.length <= 60_000);
  assert.match(text, /第0句[\s\S]*第599句/);
});

test("家长总结认可明确写出老师提示或引导的同义表达", () => {
  const ctx = { ...L.summaryContext(pmeta(), L.parseArchive(JSON.stringify(archiveJson()))), needsHint: true };
  const parse = (hint: string) => L.parseSummary(JSON.stringify({ ...validJson(), parentSummary:
    `1️⃣ 本节学习内容\n配方\n\n2️⃣ 课堂表现与掌握情况\n${hint}写出步骤。\n\n3️⃣ 后续建议\n复习配方` }), L.promptHeadings(L.DEFAULT_PROMPTS), ctx);
  for (const hint of ["在老师提示下", "在老师的引导下", "经老师纠正后"]) parse(hint);
  assert.throws(() => parse("自己"), /提示/);
});
