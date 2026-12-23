import assert from "node:assert/strict";
import { test } from "node:test";

import { SCHEDULE_FIELDS, aggregateSchedule, cleanStudentName, evaluateTeacher, monthSearchFilter, parseScheduleRow, readScheduleMonth, scheduleUnreadable, splitAmount, summarizeStudents } from "@/domain/income";

// 飞书 v1 records 接口的真实形状：单价是字符串，时长/总价是公式列返回的数字，学生是关联字段
const feishuFields = {
  上课时间: 1790769600000, // 2026-09-30 20:00 +08:00
  老师: ["张劭景"], // 多选（2026-12-12 起）
  学生: [{ record_ids: ["recv1bIzHDqhfp"], table_id: "tblQGkH5DweXpOW8", text: "何小满 Wendy-3777", text_arr: ["何小满 Wendy-3777"], type: "text" }],
  课程单价: "800",
  课程时长: 1,
  课程总价格: 800,
};

test("parseScheduleRow 读飞书真实字段形状", () => {
  assert.deepEqual(parseScheduleRow(feishuFields), {
    teachers: ["张劭景"],
    studentName: "何小满 Wendy",
    students: [{ id: "recv1bIzHDqhfp", label: "何小满 Wendy-3777" }],
    startsAt: 1790769600000,
    unitPrice: 800,
    hours: 1,
    amount: 800,
  });
  assert.equal(parseScheduleRow({ ...feishuFields, 老师: undefined }), null);
  assert.equal(parseScheduleRow({ ...feishuFields, 老师: [] }), null);
  // 旧的单选字符串照样认
  assert.deepEqual(parseScheduleRow({ ...feishuFields, 老师: " 张劭景 " })?.teachers, ["张劭景"]);
  // 已离职老师整行不显示（仓库公开，不写原名）；和在职老师合上的课，在职老师只拿自己那一份
  const departed = Buffer.from("5byg5paH6LGq", "base64").toString();
  assert.equal(parseScheduleRow({ ...feishuFields, 老师: [departed] }), null);
  const shared = aggregateSchedule([parseScheduleRow({ ...feishuFields, 老师: [departed, "张劭景"] })], "2026-09");
  assert.deepEqual(shared.map((r) => [r.teacher, r.lessonFee]), [["张劭景", 400]]);
  // 日历占位（没单价）和时长为负的脏数据都不算课
  assert.equal(parseScheduleRow({ ...feishuFields, 课程单价: undefined, 课程时长: 23.5, 课程总价格: 0 }), null);
  assert.equal(parseScheduleRow({ ...feishuFields, 课程单价: "0", 课程总价格: 0 }), null);
  assert.equal(parseScheduleRow({ ...feishuFields, 课程时长: -143 }), null);
  assert.equal(cleanStudentName("Freddie-0601"), "Freddie");
  assert.equal(cleanStudentName("江小鱼Tara-"), "江小鱼Tara");
});

test("parseScheduleRow 也读「查询记录」接口的形状：公式列 {type,value}、学生只有记录 ID", () => {
  // POST /records/search 实测返回：公式列包一层，关联字段没有显示文本，要用学生表对照名字
  const searchFields = {
    上课时间: 1790769600000,
    老师: ["张劭景"],
    学生: { link_record_ids: ["recv1bIzHDqhfp", "recUnknown"] },
    课程单价: [{ text: "800", type: "text" }],
    课程时长: { type: 2, value: [1] },
    课程总价格: { type: 2, value: [800] },
  };
  const studentNames = new Map([["recv1bIzHDqhfp", "何小满 Wendy-3777"]]);
  // 和 list 接口形状解析出的名字一样；学生表里找不到名字的 ID 也留着（排课黑名单按 ID 对）
  const { students, ...rest } = parseScheduleRow(searchFields, studentNames) ?? {};
  const { students: _listStudents, ...listRest } = parseScheduleRow(feishuFields) ?? {};
  assert.deepEqual(rest, listRest);
  assert.deepEqual(students?.map((s) => s.id), ["recv1bIzHDqhfp", "recUnknown"]);
  assert.equal(parseScheduleRow({ ...searchFields, 学生: {} }, studentNames)?.studentName, "");
});

test("同步的赠课按原单价估值一次，预测金额与排课小时一起更新", () => {
  assert.ok(SCHEDULE_FIELDS.includes("价格优惠"));
  const fields = {
    ...feishuFields, 上课时间: Date.parse("2026-11-07T10:00:00+08:00"), 价格优惠: "赠课-免费",
    课程单价: [{ text: "500" }], 课程时长: { type: 2, value: [2] }, 课程总价格: { type: 2, value: [0] },
  };
  const [month] = aggregateSchedule([parseScheduleRow(fields)], "2026-11");
  assert.deepEqual([month.lessons, month.hours, month.lessonFee, month.unitPriceAuto], [1, 2, 1000, 500]);
  const result = evaluateTeacher({ ...month, settings: { baseSalary: 600, unitPrice: null, extraIncome: null, customRate: null, note: "" }, rates: { min: 0.47, max: 0.62, baseMultiplier: 1 } });
  assert.deepEqual([result.predictedMax, result.marginToAlert, result.hoursToAlert, result.status], [620, 20, 0, "between"]);
  assert.equal(parseScheduleRow({ ...fields, 课程总价格: 1000 })?.amount, 1000);
  assert.equal(parseScheduleRow({ ...fields, 价格优惠: "模拟考试-0%" })?.amount, 0);
  assert.equal(parseScheduleRow({ ...fields, 价格优惠: "试听-80%", 课程总价格: 800 })?.amount, 800);
});

test("赠课缺少有效单价仍计课时，补回单价后才能估值", () => {
  for (const price of [undefined, "0"]) {
    const gift = parseScheduleRow({ ...feishuFields, 价格优惠: "赠课-免费", 课程单价: price, 课程总价格: 0 });
    const [month] = aggregateSchedule([gift], "2026-09");
    assert.deepEqual([month.lessons, month.hours, month.lessonFee], [1, 1, 0]);
  }
});

test("monthSearchFilter 前后各放宽一天，月份边界交给 aggregateSchedule", () => {
  const [after, before] = monthSearchFilter("2026-09").conditions;
  const start = Date.UTC(2026, 8, 1) - 8 * 3600_000;
  const end = Date.UTC(2026, 9, 1) - 8 * 3600_000;
  const day = 24 * 3600_000;
  assert.deepEqual(after, { field_name: "上课时间", operator: "isGreater", value: ["ExactDate", String(start - 2 * day)] });
  assert.deepEqual(before, { field_name: "上课时间", operator: "isLess", value: ["ExactDate", String(end + day)] });
});

test("aggregateSchedule 只算当月、按老师汇总、取消课按总价格折后计入", () => {
  const rows = [
    parseScheduleRow(feishuFields),
    parseScheduleRow({ ...feishuFields, 课程总价格: 480, 课程时长: 2, 临时取消: "6h-30%", 学生: [{ text: "Freddie-0601" }, { text: "Gina-" }] }),
    parseScheduleRow({ ...feishuFields, 上课时间: 1793448000000 }), // 10 月，不算
    parseScheduleRow({ ...feishuFields, 老师: ["汤朔"], 课程单价: "900", 课程总价格: 900 }),
  ];
  const result = aggregateSchedule(rows, "2026-09");
  // 按学员记录 ID 记本月节数（排课黑名单弹层用）；没有 ID 的学生（只有显示文本）不进这张表
  assert.deepEqual(result.find((item) => item.teacher === "张劭景")?.studentLessons, { recv1bIzHDqhfp: { name: "何小满 Wendy", code: "3777", lessons: 1 } });
  assert.deepEqual(
    result
      .map((item) => [item.teacher, item.lessonFee, item.lessons, item.hours, item.students, item.unitPriceAuto])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [
      // 均价 1280 ÷ 3h ≈ 427
      ["张劭景", 1280, 2, 3, ["Freddie", "Gina", "何小满 Wendy"].sort((a, b) => a.localeCompare(b, "zh-CN")), 427],
      ["汤朔", 900, 1, 1, ["何小满 Wendy"], 900],
    ],
  );
  // 9 月 1 日 00:00 上海时间算 9 月，前一毫秒算 8 月
  const boundary = Date.UTC(2026, 8, 1) - 8 * 3600_000;
  assert.equal(aggregateSchedule([{ ...parseScheduleRow(feishuFields)!, startsAt: boundary }], "2026-09").length, 1);
  assert.equal(aggregateSchedule([{ ...parseScheduleRow(feishuFields)!, startsAt: boundary - 1 }], "2026-09").length, 0);
});

test("evaluateTeacher 三种状态与差距、课时数（倍数 1 时预警线就是底薪）", () => {
  const rates = { min: 0.47, max: 0.62, baseMultiplier: 1 };
  const settings = { baseSalary: 20000, unitPrice: null, extraIncome: null, customRate: null, note: "" };
  // 课时费 20000：最高 12400 < 20000 → 预警
  const alert = evaluateTeacher({ lessonFee: 20000, unitPriceAuto: 800, settings, rates });
  assert.equal(alert.status, "alert");
  assert.equal(alert.predictedMin, 9400);
  assert.equal(alert.predictedMax, 12400);
  assert.equal(alert.marginToAlert, -7600);
  assert.equal(alert.marginToTarget, -10600);
  // 7600 ÷ (800 × 0.62) = 15.32 → 向上取到 15.4 小时
  assert.equal(alert.hoursToAlert, 15.4);
  assert.equal(alert.hoursToTarget, 28.2);
  // 课时费 36000：最低 16920 ≤ 20000 ≤ 最高 22320 → 区间内；已过预警线，课时数 0
  const between = evaluateTeacher({ lessonFee: 36000, unitPriceAuto: 800, settings, rates });
  assert.equal(between.status, "between");
  assert.equal(between.hoursToAlert, 0);
  assert.equal(between.marginToAlert, 2320);
  // 课时费 50000：最低 23500 > 20000 → 已达标
  assert.equal(evaluateTeacher({ lessonFee: 50000, unitPriceAuto: 800, settings, rates }).status, "reached");
  // 手填单价优先于课表推断的单价；没底薪时不判断
  assert.equal(evaluateTeacher({ lessonFee: 20000, unitPriceAuto: 800, settings: { ...settings, unitPrice: 1000 }, rates }).unitPrice, 1000);
  assert.equal(evaluateTeacher({ lessonFee: 20000, unitPriceAuto: null, settings: { ...settings, baseSalary: null }, rates }).status, "no-base");
  assert.equal(evaluateTeacher({ lessonFee: 20000, unitPriceAuto: null, settings, rates }).hoursToAlert, null);
});

test("evaluateTeacher 预警线 = 基础薪水 × 1.2，差距和课时都按预警线算", () => {
  const rates = { min: 0.47, max: 0.62, baseMultiplier: 1.2 };
  const settings = { baseSalary: 20000, unitPrice: null, extraIncome: null, customRate: null, note: "" };
  // 课时费 36000：最高 22320，倍数 1 时已越过底薪（区间内）；按 1.2 预警线 24000 还差 1680 → 预警
  const result = evaluateTeacher({ lessonFee: 36000, unitPriceAuto: 800, settings, rates });
  assert.equal(result.alertLine, 24000);
  assert.equal(result.status, "alert");
  assert.equal(result.marginToAlert, -1680);
  assert.equal(result.marginToTarget, -7080);
  // 1680 ÷ (800 × 0.62) = 3.39 → 向上取到 3.4 小时
  assert.equal(result.hoursToAlert, 3.4);
  // 课时费 52000：最低 24440 > 24000 → 已达标
  assert.equal(evaluateTeacher({ lessonFee: 52000, unitPriceAuto: 800, settings, rates }).status, "reached");
  assert.equal(evaluateTeacher({ lessonFee: 52000, unitPriceAuto: 800, settings: { ...settings, baseSalary: null }, rates }).alertLine, null);
});

test("evaluateTeacher 额外收入从预警线里扣掉；自定义系数单独算差值和课时", () => {
  const rates = { min: 0.47, max: 0.62, baseMultiplier: 1 };
  const settings = { baseSalary: 30000, unitPrice: 800, extraIncome: 10000, customRate: 0.55, note: "" };
  // 底薪 30000、额外 10000：课时费 × 系数只要够 20000
  const result = evaluateTeacher({ lessonFee: 40000, unitPriceAuto: null, settings, rates });
  assert.equal(result.alertLine, 20000);
  // 最高 24800 > 20000 > 最低 18800 → 区间内；没有额外收入时最高也不到 30000，是预警
  assert.equal(result.status, "between");
  assert.equal(evaluateTeacher({ lessonFee: 40000, unitPriceAuto: null, settings: { ...settings, extraIncome: null }, rates }).status, "alert");
  // 40000 × 0.55 = 22000 − 20000 = +2000，已越线
  assert.equal(result.predictedCustom, 22000);
  assert.equal(result.marginCustom, 2000);
  assert.equal(result.hoursCustom, 0);
  // 课时费 30000 × 0.55 = 16500，还差 3500 ÷ (800 × 0.55) = 7.95 → 8 小时
  const short = evaluateTeacher({ lessonFee: 30000, unitPriceAuto: null, settings, rates });
  assert.equal(short.marginCustom, -3500);
  assert.equal(short.hoursCustom, 8);
  // 没填自定义系数或没底薪：两列都空
  const blank = evaluateTeacher({ lessonFee: 30000, unitPriceAuto: null, settings: { ...settings, customRate: null }, rates });
  assert.equal(blank.marginCustom, null);
  assert.equal(blank.hoursCustom, null);
  assert.equal(evaluateTeacher({ lessonFee: 30000, unitPriceAuto: null, settings: { ...settings, baseSalary: null }, rates }).marginCustom, null);
});

test("Excel 导出列与页面口径一致，空值留空", async () => {
  const { buildExcelColumns } = await import("@/web/export-excel");
  const columns = buildExcelColumns({ min: 0.47, max: 0.62, baseMultiplier: 1.2 });
  const line = {
    teacher: "汤朔",
    status: "reached" as const,
    lessonFee: 96100,
    lessons: 63,
    hours: 131.5,
    students: ["江小鱼Tara", "许小凯"],
    studentLessons: {},
    unitPriceAuto: 731,
    settings: { baseSalary: 24000, unitPrice: null, extraIncome: null, customRate: 0.55, note: "" },
    excluded: false,
    alertLine: 28800,
    predictedMin: 45167,
    predictedMax: 59582,
    marginToAlert: 35582,
    marginToTarget: 21167,
    unitPrice: 731,
    hoursToAlert: 0,
    hoursToTarget: 0,
    predictedCustom: 52855,
    marginCustom: 24055,
    hoursCustom: 0,
  };
  const headers = columns.map((column) => (column.header as { value: string }).value);
  assert.deepEqual(headers.slice(0, 6), ["老师", "状态", "基础薪水", "额外收入", "预警线 底薪×1.2−额外", "本月课时费"]);
  assert.equal(headers.at(-1), "学生");
  const cells = columns.map((column) => column.cell(line, 0));
  assert.deepEqual(cells[1], { value: "已达标", type: String });
  // 额外收入没填留空
  assert.equal(cells[3], null);
  assert.deepEqual(cells[4], { value: 28800, type: Number, format: "#,##0" });
  assert.deepEqual(cells[5], { value: 96100, type: Number, format: "#,##0" });
  assert.deepEqual(cells[10], { value: 35582, type: Number, format: "+#,##0;-#,##0;0" });
  assert.deepEqual(cells[headers.indexOf("自定义差值")], { value: 24055, type: Number, format: "+#,##0;-#,##0;0" });
  assert.deepEqual(cells.at(-1), { value: "江小鱼Tara、许小凯", type: String });
  // 没底薪的老师基础薪水一格留空，不写 0
  assert.equal(columns[2].cell({ ...line, settings: { ...line.settings, baseSalary: null } }, 0), null);
});

test("list 接口一个关联格子里多个学生、没有 text_arr：每个 ID 都保留，名字从学生表补", () => {
  const row = parseScheduleRow({ ...feishuFields, 学生: [{ record_ids: ["recA", "recB"], text: "甲-1、乙-2" }] }, new Map([["recA", "甲-1"], ["recB", "乙-2"]]));
  assert.deepEqual(row?.students, [{ id: "recA", label: "甲-1" }, { id: "recB", label: "乙-2" }]);
});

test("summarizeStudents：本月学生按 ID 列、只认名字的照列；黑名单学生分有课 / 没课 / 认不出", () => {
  const pairs = [
    { id: "p1", teacher: "林川", studentId: "recA", studentName: "赵可欣 Momo", studentCode: "1032" },
    { id: "p2", teacher: "林川", studentId: "recB", studentName: "钱多多 Rex", studentCode: "1290" },
    { id: "p3", teacher: "周敏", studentId: "recA", studentName: "赵可欣 Momo", studentCode: "1032" },
  ];
  const all = summarizeStudents({ teacher: "林川", students: ["孙一诺", "赵可欣 Momo"], studentLessons: { recA: { name: "赵可欣 Momo", code: "1032", lessons: 2 }, recC: { name: "孙一诺", code: "", lessons: 1 } } }, pairs);
  assert.equal(all.total, 2);
  assert.equal(all.hits, 1);
  assert.deepEqual(all.blocked.map((b) => [b.pair.studentId, b.state, b.lessons]), [["recA", "has", 2], ["recB", "none", 0]]);
  // 有只认得名字的学生（旧数据 / 学生表查不到）时，没对上的黑名单学生不说「本月没课」
  const partial = summarizeStudents({ teacher: "林川", students: ["孙一诺", "Gina"], studentLessons: { recC: { name: "孙一诺", code: "", lessons: 1 } } }, pairs);
  assert.equal(partial.total, 2);
  assert.deepEqual(partial.nameOnly, ["Gina"]);
  assert.deepEqual(partial.blocked.map((b) => b.state), ["unknown", "unknown"]);
  // 这个月还没同步过：不能说「本月没课」；同步过、确实没这位学生：本月没课
  assert.deepEqual(summarizeStudents({ teacher: "林川", students: [], studentLessons: {} }, pairs, false).blocked.map((b) => b.state), ["unknown", "unknown"]);
  assert.deepEqual(summarizeStudents({ teacher: "林川", students: [], studentLessons: {} }, pairs, true).blocked.map((b) => b.state), ["none", "none"]);
});

test("几位老师合上的课：课时费平分（零头给排前面的），课次、小时、学生每人记全", () => {
  assert.deepEqual(splitAmount(1000, 3), [333.34, 333.33, 333.33]);
  assert.deepEqual(splitAmount(1000, 2), [500, 500]);
  assert.deepEqual(splitAmount(0, 2), [0, 0]);
  const row = parseScheduleRow({ ...feishuFields, 老师: ["蒋思芸", "张劭景", "蒋思芸"], 课程单价: "500", 课程时长: 2, 课程总价格: 1000 });
  assert.deepEqual(row?.teachers, ["蒋思芸", "张劭景"]);
  const result = aggregateSchedule([row, parseScheduleRow(feishuFields)], "2026-09");
  const of = (t: string) => result.find((r) => r.teacher === t)!;
  assert.deepEqual([of("蒋思芸").lessonFee, of("蒋思芸").lessons, of("蒋思芸").hours], [500, 1, 2]);
  assert.deepEqual([of("张劭景").lessonFee, of("张劭景").lessons, of("张劭景").hours], [1300, 2, 3]);
  assert.deepEqual(of("蒋思芸").students, ["何小满 Wendy"]);
  assert.equal(of("蒋思芸").unitPriceAuto, 250);
  const three = aggregateSchedule([parseScheduleRow({ ...feishuFields, 老师: ["甲", "乙", "丙"], 课程总价格: 1000 })], "2026-09");
  assert.equal(Math.round(three.reduce((sum, r) => sum + r.lessonFee, 0) * 100), 100000);
});

const evening = {
  课程类型: ["晚托班"], 老师: ["甲", "乙", "甲"],
  上课时间: Date.parse("2026-12-01T17:00:00+08:00"),
  下课时间: Date.parse("2026-12-01T18:00:00+08:00"),
};

test("晚托按实际班次逐人计算，学生名单、单价、总价、公式时长均不改变值班费", () => {
  const rows = [
    parseScheduleRow({ ...evening, 老师: [], 学生: { link_record_ids: ["s1", "s2"] }, 下课时间: evening.上课时间 + 3 * 3600_000 }),
    parseScheduleRow(evening),
    parseScheduleRow({ ...evening, 课程类型: "晚托班", 老师: ["丙"], 上课时间: evening.下课时间, 下课时间: evening.下课时间 + 2 * 3600_000, 课程时长: 9, 课程单价: 1, 课程总价格: 999 }),
    parseScheduleRow({ ...feishuFields, 老师: ["乙"], 上课时间: evening.上课时间 - 3600_000 }),
  ];
  const result = aggregateSchedule(rows, "2026-12");
  assert.deepEqual(Object.fromEntries(result.map((r) => [r.teacher, [r.lessons, r.hours, r.lessonFee, r.unitPriceAuto]])), {
    甲: [1, 1, 800, 800], 乙: [2, 2, 1600, 800], 丙: [1, 2, 1600, 800],
  });
  const forecast = evaluateTeacher({ ...result.find((r) => r.teacher === "甲")!, settings: { baseSalary: 1000, unitPrice: null, extraIncome: null, customRate: 0.6, note: "" }, rates: { min: 0.47, max: 0.62, baseMultiplier: 1.2 } });
  assert.deepEqual([forecast.predictedMin, forecast.predictedMax, forecast.predictedCustom], [376, 496, 480]);
});

test("晚托按上海月份汇总分钟后再舍入，连续值班不算重叠", () => {
  const start = Date.parse("2026-12-01T00:00:00+08:00");
  const rows = [0, 1].map((i) => parseScheduleRow({ ...evening, 上课时间: start + i * 60_000, 下课时间: start + (i + 1) * 60_000 }));
  assert.deepEqual(aggregateSchedule(rows, "2026-11"), []);
  assert.deepEqual(aggregateSchedule(rows, "2026-12").map((r) => r.lessonFee), [26.67, 26.67]);
});

test("晚托按时段交集关联学生，同一师生每天只记一次，临时取消不配对、不计费", () => {
  for (const field of ["课程类型", "授课类型", "下课时间", "临时取消"]) assert.ok(SCHEDULE_FIELDS.includes(field));
  const start = evening.上课时间;
  const h = 3600_000;
  const attendance = { ...evening, 老师: [], 学生: { link_record_ids: ["s1", "s2"] } };
  const rows = [
    evening,
    { ...evening, 老师: ["甲"], 上课时间: start + h, 下课时间: start + 2 * h },
    { ...evening, 老师: ["丙"], 临时取消: "提前取消-0%" },
    { ...attendance, 临时取消: ["0h-70%"], 学生: { link_record_ids: ["cancelled"] } },
    { ...attendance, 上课时间: start + h / 2, 下课时间: start + 1.5 * h },
    { ...attendance, 上课时间: start + h, 下课时间: start + 2 * h, 学生: { link_record_ids: ["s3"] } },
    { ...attendance, 上课时间: start + 24 * h, 下课时间: start + 25 * h, 学生: { link_record_ids: ["s1"] } },
    { ...evening, 老师: ["甲"], 上课时间: start + 24 * h, 下课时间: start + 25 * h },
  ];
  const result = readScheduleMonth(rows.map((fields, i) => ({ record_id: `rec${i}`, fields })), "2026-12",
    new Map([["s1", "林同学-1111"], ["s2", "林同学-2222"], ["s3", "宋同学-3333"]]));
  assert.equal(result.length, 2);
  const first = result.find((r) => r.teacher === "甲")!;
  const second = result.find((r) => r.teacher === "乙")!;
  assert.deepEqual([first.lessonFee, first.hours, first.lessons, second.lessonFee], [2400, 3, 3, 800]);
  assert.deepEqual(first.studentLessons, {
    s1: { name: "林同学", code: "1111", lessons: 2 }, s2: { name: "林同学", code: "2222", lessons: 1 },
    s3: { name: "宋同学", code: "3333", lessons: 1 },
  });
  assert.deepEqual(Object.keys(second.studentLessons), ["s1", "s2"]);
  const summary = summarizeStudents(first, [{ id: "blocked", teacher: "甲", studentId: "s1", studentName: "林同学", studentCode: "1111" }]);
  assert.deepEqual([summary.total, summary.hits, summary.blocked[0].lessons], [3, 1, 2]);
});

test("晚托师生同行按每位老师每天一小时计费，名单合并该老师同日同行的学生", () => {
  const mixed = { ...evening, 下课时间: evening.上课时间 + 3 * 3600_000, 学生: { link_record_ids: ["s1"] } };
  const rows = [
    mixed,
    { ...mixed, 老师: ["甲"], 学生: { link_record_ids: ["s2"] } },
    { ...mixed, 老师: [], 学生: { link_record_ids: ["s3"] } },
    { ...mixed, 学生: { link_record_ids: ["s4"] }, 临时取消: "0h-70%" },
    { ...mixed, 老师: ["乙"], 上课时间: mixed.上课时间 + 86400_000, 下课时间: mixed.下课时间 + 86400_000 },
  ].map((fields) => parseScheduleRow(fields));
  const result = aggregateSchedule(rows, "2026-12");
  const first = result.find((r) => r.teacher === "甲")!;
  const second = result.find((r) => r.teacher === "乙")!;
  assert.deepEqual([first.lessonFee, first.lessons, first.hours, Object.keys(first.studentLessons)], [800, 1, 1, ["s1", "s2"]]);
  assert.deepEqual([second.lessonFee, second.lessons, second.hours, Object.keys(second.studentLessons)], [1600, 2, 2, ["s1"]]);
  assert.equal(second.studentLessons.s1.lessons, 2);
});

test("同日独立值班优先于同行默认时长，已取消的独立行也阻止回退，且不依赖行序", () => {
  const h = 3600_000;
  const mixed = { ...evening, 老师: ["甲", "乙", "丙"], 学生: { link_record_ids: ["s1"] } };
  const rows = [
    mixed,
    { ...mixed, 学生: { link_record_ids: ["s2"] }, 上课时间: evening.上课时间 + 2 * h, 下课时间: evening.下课时间 + 2 * h },
    { ...evening, 老师: ["甲"], 下课时间: evening.上课时间 + 1.5 * h },
    { ...evening, 老师: ["乙"], 临时取消: ["提前取消-0%"] },
  ].map((fields) => parseScheduleRow(fields));
  for (const order of [rows, [...rows].reverse()]) {
    const result = aggregateSchedule(order, "2026-12");
    assert.equal(result.length, 2);
    const first = result.find((r) => r.teacher === "甲")!;
    const third = result.find((r) => r.teacher === "丙")!;
    assert.deepEqual([first.lessonFee, first.hours, Object.keys(first.studentLessons)], [1200, 1.5, ["s1"]]);
    assert.deepEqual([third.lessonFee, third.hours, Object.keys(third.studentLessons).sort()], [800, 1, ["s1", "s2"]]);
  }
});

test("晚托空行、时段和个人重叠校验提示飞书记录", () => {
  for (const patch of [
    { 老师: [] }, { 课程类型: ["数学", "晚托班"] }, { 课程类型: "", 授课类型: "晚托班" },
    { 上课时间: undefined }, { 下课时间: undefined }, { 下课时间: evening.上课时间 }, { 下课时间: evening.下课时间 + 1 },
    { 下课时间: Date.parse("2026-12-02T00:00:00+08:00") },
  ]) assert.throws(() => parseScheduleRow({ ...evening, ...patch }, undefined, "recA"), /recA/);
  const rows = [
    parseScheduleRow(evening, undefined, "recA"),
    parseScheduleRow({ ...evening, 老师: ["乙"], 上课时间: evening.上课时间 + 30 * 60_000 }, undefined, "recB"),
  ];
  assert.throws(() => aggregateSchedule(rows, "2026-12"), /乙.*重叠.*recA.*recB/);
});

test("同步只校验当月晚托，晚托行也不能掩盖普通课的读取失败", () => {
  const invalid = { record_id: "recInvalid", fields: { ...evening, 下课时间: undefined } };
  assert.deepEqual(readScheduleMonth([invalid], "2026-11", new Map()), []);
  assert.throws(() => readScheduleMonth([invalid], "2026-12", new Map()), /recInvalid/);
  const invalidNormal = { record_id: "recNormal", fields: { 上课时间: evening.上课时间, 课程单价: 100 } };
  assert.throws(() => readScheduleMonth([invalidNormal, { record_id: "recEvening", fields: evening }], "2026-12", new Map()), /旧数据没动/);
});

test("同步守卫：有带单价的课却一行没读出来才拦；月初只有上月末的课、或只有会议占位不拦", () => {
  const lesson = { 老师: ["张劭景"], 上课时间: Date.UTC(2026, 10, 30, 2), 课程单价: 500, 课程时长: 2, 课程总价格: 1000 };
  // 字段换了形状：老师读不出来
  const broken = { ...lesson, 老师: [{ unexpected: true }] };
  assert.equal(scheduleUnreadable([broken], [parseScheduleRow(broken)]), true);
  // 同步 12 月：查回来的只有 11-30 的课（前后放宽一天），能解析，只是不在本月
  assert.equal(scheduleUnreadable([lesson], [parseScheduleRow(lesson)]), false);
  assert.equal(aggregateSchedule([parseScheduleRow(lesson)], "2026-12").length, 0);
  // 只有没单价的会议
  const meeting = { 老师: ["张劭景"], 上课时间: lesson.上课时间, 课程时长: 1 };
  assert.equal(scheduleUnreadable([meeting], [parseScheduleRow(meeting)]), false);
  assert.equal(scheduleUnreadable([], []), false);
});
