import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { effectiveStatus, findConflicts, formatLessonTime, isRelevantAction, lessonsFor, parseLesson, parsePair, parseStudentLabel, readTeachers } from "../src/domain/blacklist";
import { ApiError, parseApiResult } from "../src/web/api-result";
import { auditPermissions } from "../src/server/permissions";
import { FeishuClient } from "../src/server/feishu";
import type { Pair } from "../src/domain/blacklist";
import { createHandler, verifyRestore } from "../src/server/handler";
import type { AdminRow } from "../src/server/handler";
import { FeishuApiError } from "../src/server/errors";
import { addPair, alertCard, alertKeys, handleScheduleChange, loadTeachers, resetNotified, loadAll, loadPairs, matchUpcoming, removePair, resetCaches, upcomingLessons } from "../src/server/service";
import type { Config, Deps } from "../src/server/service";

const NOW = Date.UTC(2026, 10, 26, 2, 0); // 2026-11-26 10:00 上海
const HOUR = 3600_000;

const config: Config = {
  scheduleAppToken: "app_sched",
  scheduleTableId: "tbl_sched",
  studentTableId: "tbl_stu",
  blacklistAppToken: "app_black",
  blacklistTableId: "tbl_black",
  alertTableId: "tbl_alert",
  chatId: "oc_group",
  feishuWebOrigin: "https://x.feishu.cn",
  siteUrl: "https://app.jsjy.asia/blacklist/",
  keyFieldIds: { teacher: "fldT", student: "fldS", startsAt: "fldStart" },
};

const pair = (over: Partial<Pair> = {}): Pair => ({ id: "recP1", teacher: "林川", studentId: "recS1", studentName: "赵可欣 Coco", studentCode: "1032", reason: "", addedBy: "陈晓", addedAt: NOW, ...over });

/** 假飞书：按表返回记录，记下发出的卡片和写入 */
function fakeDeps(input: { pairs?: Record<string, unknown>[]; lessons?: Record<string, { fields: Record<string, unknown> }>; students?: Record<string, string>; teachers?: string[]; chatId?: string | null; failSendFor?: string; networkFailFor?: string; forbidden?: string[]; silentlyMissing?: string[]; sendCost?: number; alertOpenIds?: string[]; failAlertUpdate?: boolean; failDeleteOnce?: string; opCost?: number; createCost?: number; failSendCode?: number; renameTeacherTo?: string }) {
  const sent: Array<{ chatId: string; uuid: string; card: Record<string, unknown> }> = [];
  const created: Record<string, unknown>[] = [];
  const alertLog: Array<Record<string, unknown> & { _id: string }> = [];
  const uuidsSeen = new Map<string, number>();
  const bodies = new Map<string, string>();
  let studentReads = 0;
  const createdByToken = new Map<string, unknown>();
  const texts: Array<{ openId: string; text: string }> = [];
  let clock = NOW;
  const clientTokens: Array<string | undefined> = [];
  const deleted: string[] = [];
  const searches: unknown[] = [];
  const lessons = input.lessons ?? {};
  const deps: Deps = {
    config: { ...config, chatId: input.chatId === null ? undefined : (input.chatId ?? config.chatId), alertOpenIds: input.alertOpenIds },
    now: () => clock,
    feishu: {
      listRecords: async ({ tableId }) => {
        if (tableId === "tbl_black") return (input.pairs ?? []).map((fields, i) => ({ record_id: `recP${i + 1}`, fields }));
        if (tableId === "tbl_stu") studentReads++;
        if (tableId === "tbl_stu") return Object.entries(input.students ?? {}).map(([id, label]) => ({ record_id: id, fields: { "学生+联系方式": [{ text: label }] } }));
        return [];
      },
      listFields: async () => [
        { field_id: "fldT", field_name: "老师", type: 4, property: { options: (input.teachers ?? ["林川", "周敏"]).map((name) => ({ name })) } },
        { field_id: "fldS", field_name: "学生", type: 18 },
        { field_id: "fldStart", field_name: "上课时间", type: 5 },
        { field_id: "fldCal", field_name: "日历 ID", type: 1 },
      ],
      batchGetRecords: async ({ recordIds }) => ({
        records: recordIds.filter((id) => lessons[id] && !input.forbidden?.includes(id) && !input.silentlyMissing?.includes(id)).map((id) => ({ record_id: id, fields: lessons[id].fields })),
        forbidden: recordIds.filter((id) => input.forbidden?.includes(id)),
        absent: recordIds.filter((id) => !lessons[id]),
      }),
      searchRecords: async (args) => {
        if (args.tableId === "tbl_alert") {
          clock += input.opCost ?? 0;
          const keys = (args.filter as { conditions: Array<{ value: string[] }> }).conditions.map((c) => c.value[0]);
          return alertLog.filter((r) => keys.includes(r.uuid as string)).map(({ _id, ...fields }) => ({ record_id: _id, fields }));
        }
        searches.push(args.filter);
        return Object.entries(lessons).map(([id, l]) => ({ record_id: id, fields: { ...l.fields, 学生: { link_record_ids: (l.fields["学生"] as Array<{ record_ids: string[] }>)?.flatMap((x) => x.record_ids) ?? [] } } }));
      },
      createRecord: async ({ tableId, fields, clientToken }) => {
        if (tableId === "tbl_alert") {
          clock += input.createCost ?? 0;
          // 和飞书一样（2026-11-27 实测）：同一个 client_token、同样内容第二次返回第一次那条；内容不同报错
          if (clientToken && createdByToken.has(clientToken)) {
            const prev = createdByToken.get(clientToken) as { _id: string; body: string };
            if (prev.body !== JSON.stringify(fields)) throw new FeishuApiError("飞书接口失败：Same API requests are submitted repeatedly.", { code: 1254000 });
            const { _id, ...prevFields } = alertLog.find((r) => r._id === prev._id) as Record<string, unknown> & { _id: string };
            return { record_id: _id, fields: prevFields };
          }
          const _id = `recLog${alertLog.length}`;
          alertLog.push({ ...fields, _id });
          if (clientToken) createdByToken.set(clientToken, { _id, body: JSON.stringify(fields) });
          return { record_id: _id, fields };
        }
        created.push(fields);
        clientTokens.push(clientToken);
        return { record_id: "recNew", fields };
      },
      updateRecord: async ({ recordId, fields }) => {
        clock += input.opCost ?? 0;
        // 只让「改成已发送」这一步失败：模拟卡发出去了但没记上
        if (input.failAlertUpdate && fields["状态"] === "已发送") throw new Error("飞书接口失败：写入失败");
        Object.assign(alertLog.find((r) => r._id === recordId) ?? {}, fields);
      },
      batchCreateRecords: async ({ records, clientToken }) => {
        clock += input.opCost ?? 0;
        // 和飞书一样：同一个 client_token 只建一次，返回第一次的结果
        if (clientToken && createdByToken.has(clientToken)) return createdByToken.get(clientToken) as Array<{ record_id: string; fields: Record<string, unknown> }>;
        const out = records.map((fields) => {
          const _id = `recLog${alertLog.length}`;
          alertLog.push({ ...fields, _id });
          return { record_id: _id, fields };
        });
        if (clientToken) createdByToken.set(clientToken, out);
        return out;
      },
      batchUpdateRecords: async ({ records }) => {
        clock += input.opCost ?? 0;
        // 只让「改成已发送」这一步失败：模拟卡发出去了但没记上
        if (input.failAlertUpdate && records.some((r) => r.fields["状态"] === "已发送")) throw new Error("飞书接口失败：写入失败");
        for (const r of records) Object.assign(alertLog.find((x) => x._id === r.record_id) ?? {}, r.fields);
      },
      deleteRecord: async ({ recordId }) => {
        if (input.failDeleteOnce === recordId) {
          input.failDeleteOnce = undefined;
          throw new Error("飞书接口失败：删除失败");
        }
        deleted.push(recordId);
        const i = (input.pairs ?? []).findIndex((_, j) => `recP${j + 1}` === recordId);
        if (i >= 0) (input.pairs as unknown[])[i] = {};
      },
      sendCard: async (msg) => {
        clock += input.sendCost ?? input.opCost ?? 0;
        if (input.failSendFor && JSON.stringify(msg.card).includes(input.failSendFor)) throw new FeishuApiError("飞书接口失败：Bot is not in the chat", { code: input.failSendCode ?? 230002 });
        if (input.networkFailFor && JSON.stringify(msg.card).includes(input.networkFailFor)) throw new FeishuApiError("无法连接飞书开放平台");
        // 和飞书一样：1 小时内同一个 uuid 只发一条；同一个 uuid 换了内容算用错了（飞书要求同 uuid 同内容）
        const body = JSON.stringify(msg.card);
        if (bodies.has(msg.uuid) && bodies.get(msg.uuid) !== body) throw new Error(`同一个 uuid 带了不同内容：${msg.uuid}`);
        bodies.set(msg.uuid, body);
        if (uuidsSeen.has(msg.uuid) && clock - (uuidsSeen.get(msg.uuid) as number) < HOUR) return;
        uuidsSeen.set(msg.uuid, clock);
        sent.push(msg);
      },
      sendText: async (msg) => {
        texts.push(msg);
      },
    },
  };
  return { deps, sent, texts, studentReads: () => studentReads, created, deleted, searches, alertLog, clientTokens, tick: (ms: number) => (clock += ms) };
}

/** 课表「老师」是多选：线上每行都是字符串数组；传数组就是合课 */
const lessonFields = (teacher: string | string[], students: string[], startsAt: number) => ({ 老师: Array.isArray(teacher) ? teacher : [teacher], 学生: [{ record_ids: students, text: "x" }], 上课时间: startsAt, 下课时间: startsAt + 2 * HOUR, 课程类型: ["雅思口语"], 授课类型: "线上" });
const pairFields = { 老师: "林川", 学生: "赵可欣 Coco-1032", 学生ID: "recS1", 原因: "家长要求换老师", 添加人: "陈晓", 添加时间: NOW };

beforeEach(() => {
  resetCaches();
  resetNotified();
});

describe("解析", () => {
  it("学员信息主列拆出名字和尾号", () => {
    assert.deepEqual(parseStudentLabel("张三 Leo-3777"), { name: "张三 Leo", code: "3777" });
    assert.deepEqual(parseStudentLabel("李四-"), { name: "李四", code: "" });
    assert.deepEqual(parseStudentLabel("王五"), { name: "王五", code: "" });
  });

  it("课表两种关联字段形状都能读出学生 ID", () => {
    assert.deepEqual(parseLesson("rec1", { 学生: [{ record_ids: ["a", "b"] }] }).studentIds, ["a", "b"]);
    assert.deepEqual(parseLesson("rec1", { 学生: { link_record_ids: ["c"] } }).studentIds, ["c"]);
    assert.equal(parseLesson("rec1", { 老师: "林川", 课程类型: ["雅思", "口语"], 授课类型: "线上" }).course, "雅思、口语 · 线上");
  });

  it("课表「老师」多选读成名字数组：合课、单人、空、旧字符串都兼容", () => {
    assert.deepEqual(parseLesson("rec1", { 老师: ["蒋思芸", "张劭景"] }).teachers, ["蒋思芸", "张劭景"]);
    assert.deepEqual(parseLesson("rec1", { 老师: ["林川"] }).teachers, ["林川"]);
    assert.deepEqual(parseLesson("rec1", { 老师: null }).teachers, []);
    assert.deepEqual(parseLesson("rec1", {}).teachers, []);
    assert.deepEqual(parseLesson("rec1", { 老师: " 林川 " }).teachers, ["林川"], "旧的单选字符串");
    assert.deepEqual(readTeachers([" 林川", "", "林川", { text: "周敏" }]), ["林川", "周敏"], "去空、去重、保留顺序");
  });

  it("黑名单记录的文本字段兼容片段数组，时间兼容字符串", () => {
    const p = parsePair("recX", { 老师: [{ text: "林川" }], 学生ID: "recS1", 添加时间: String(NOW) });
    assert.equal(p.teacher, "林川");
    assert.equal(p.addedAt, NOW);
  });

  it("上课时间按上海时区显示", () => {
    assert.equal(formatLessonTime(Date.UTC(2026, 11, 3, 11, 0), Date.UTC(2026, 11, 3, 13, 0)), "12月3日 周四 19:00–21:00");
  });
});

describe("撞黑名单", () => {
  const lesson = (over: Record<string, unknown> = {}) => ({ recordId: "recL", teachers: ["林川"], studentIds: ["recS9", "recS1"], startsAt: NOW + HOUR, endsAt: null, course: "", ...over });

  it("多学生的课逐个查，按学生 ID 匹配（重名不误报）", () => {
    assert.equal(findConflicts(lesson(), [pair()], NOW).length, 1);
    assert.equal(findConflicts(lesson(), [pair({ studentId: "recS2", studentName: "赵可欣 Coco" })], NOW).length, 0);
  });

  it("老师不同、已经开始的课、没有时间的课都不算", () => {
    assert.equal(findConflicts(lesson({ teachers: ["周敏"] }), [pair()], NOW).length, 0);
    assert.equal(findConflicts(lesson({ teachers: [] }), [pair()], NOW).length, 0, "没填老师");
    assert.equal(findConflicts(lesson({ startsAt: NOW - 1 }), [pair()], NOW).length, 0);
    assert.equal(findConflicts(lesson({ startsAt: null }), [pair()], NOW).length, 0);
  });

  it("合课任一位老师和学生在黑名单里就算冲突；两位都撞各算一对", () => {
    assert.deepEqual(findConflicts(lesson({ teachers: ["周敏", "林川"] }), [pair()], NOW).map((p) => p.teacher), ["林川"]);
    const both = [pair(), pair({ id: "recP2", teacher: "周敏", studentId: "recS9" })];
    assert.deepEqual(findConflicts(lesson({ teachers: ["周敏", "林川"] }), both, NOW).map((p) => p.id), ["recP1", "recP2"]);
  });

  it("老师从一位改成两位（多选加人）也会触发检查", () => {
    const watched = new Set(["fldT", "fldS", "fldStart"]);
    assert.equal(isRelevantAction({ record_id: "r", action: "record_edited", before_value: [{ field_id: "fldT", field_value: ["林川"] }], after_value: [{ field_id: "fldT", field_value: ["林川", "周敏"] }] }, watched), true);
  });

  it("只有新增或改了老师 / 学生 / 上课时间才查", () => {
    const watched = new Set(["fldT", "fldS", "fldStart"]);
    assert.equal(isRelevantAction({ record_id: "r", action: "record_added" }, watched), true);
    assert.equal(isRelevantAction({ record_id: "r", action: "record_edited", after_value: [{ field_id: "fldS" }] }, watched), true);
    assert.equal(isRelevantAction({ record_id: "r", action: "record_edited", after_value: [{ field_id: "fldCal" }] }, watched), false);
    assert.equal(isRelevantAction({ record_id: "r", action: "record_deleted" }, watched), false);
    assert.equal(isRelevantAction({ record_id: "r", action: "record_edited" }, watched), true, "没有字段明细时宁可多查");
    assert.equal(isRelevantAction({ action: "record_added" }, watched), false);
  });

  it("两个键：消息 uuid 只看课 + 撞的几对 + 时间；记账键按事件区分", () => {
    const a = alertKeys(lesson(), [pair()], "ev1");
    assert.equal(a.messageUuid, alertKeys(lesson(), [pair()], "ev2").messageUuid);
    assert.notEqual(a.logKey, alertKeys(lesson(), [pair()], "ev2").logKey);
    assert.notEqual(a.messageUuid, alertKeys(lesson({ startsAt: NOW + 2 * HOUR }), [pair()], "ev1").messageUuid);
    assert.equal(alertKeys(lesson(), [pair()]).logKey, a.messageUuid, "没有事件 ID 时记账键退回消息 uuid");
    assert.ok(a.messageUuid.length <= 50 && a.logKey.length <= 50);
  });

  it("卡片：@ 排课人、写出时间和原因、两个按钮落到这节课和这一对", () => {
    const card = alertCard({ lesson: lesson({ studentIds: ["recS1"], endsAt: NOW + 3 * HOUR, course: "雅思口语 · 线上" }), pairs: [pair({ reason: "家长要求" })], config, operatorOpenId: "ou_abc" });
    const text = JSON.stringify(card);
    assert.match(text, /<at id=ou_abc><\/at>/);
    assert.match(text, /11月26日 周四 11:00–13:00/);
    assert.match(text, /家长要求/);
    assert.match(text, /record=recL/);
    assert.match(text, /teacher=%E6%9E%97%E5%B7%9D&student=recS1/);
    assert.match(text, /\*\*林川\*\* 和 \*\*赵可欣 Coco · 1032\*\*/);
    assert.doesNotMatch(JSON.stringify(alertCard({ lesson: lesson(), pairs: [pair()], config, operatorOpenId: "ou_x></at><at id=all" })), /id=all/);
  });

  it("卡片转义：名字或原因里写 <at id=all> 不会 @ 全群，原因走 plain_text", () => {
    const card = alertCard({ lesson: lesson({ studentIds: ["recS1"] }), pairs: [pair({ studentName: "坏<at id=all></at>", reason: "<at id=all></at>" })], config });
    const md = card.elements.filter((e) => (e as { text?: { tag: string } }).text?.tag === "lark_md").map((e) => JSON.stringify(e)).join("");
    assert.doesNotMatch(md, /<at id=all>/);
    assert.ok(card.elements.some((e) => JSON.stringify(e).includes('"plain_text","content":"原因　<at id=all></at>"')));
  });

  it("重名又没尾号的学生写「无尾号」", () => {
    const text = JSON.stringify(alertCard({ lesson: lesson({ studentIds: ["recS1"] }), pairs: [pair({ studentName: "李想", studentCode: "" })], config, duplicateNames: new Set(["李想"]) }));
    assert.match(text, /李想 · 无尾号/);
  });

  it("多学生的课撞了两位：一张卡，写出是哪两位和各自原因，黑名单链接只带老师", () => {
    const text = JSON.stringify(alertCard({ lesson: lesson({ studentIds: ["recS1", "recS2", "recS3"] }), pairs: [pair(), pair({ studentId: "recS2", studentName: "孙一诺", studentCode: "", reason: "家长要求" })], config }));
    assert.match(text, /这节课 3 位学生里，\*\*赵可欣 Coco · 1032\*\*、\*\*孙一诺\*\* 在 \*\*林川\*\* 的黑名单里/);
    assert.match(text, /赵可欣 Coco · 1032：未填\\n孙一诺：家长要求/);
    assert.match(text, /teacher=%E6%9E%97%E5%B7%9D"/);
  });

  it("合课撞了两位老师：一张卡逐位写清哪位老师和哪位学生，原因带上老师，链接不带老师", () => {
    const hits = [pair({ reason: "家长要求" }), pair({ id: "recP2", teacher: "周敏", studentId: "recS2", studentName: "孙一诺", studentCode: "", reason: "风格不合" })];
    const text = JSON.stringify(alertCard({ lesson: lesson({ teachers: ["林川", "周敏"], studentIds: ["recS1", "recS2"] }), pairs: hits, config }));
    assert.match(text, /这节课 2 位老师合上，\*\*林川\*\* 和 \*\*赵可欣 Coco · 1032\*\*；\*\*周敏\*\* 和 \*\*孙一诺\*\* 在排课黑名单里/);
    assert.match(text, /林川 × 赵可欣 Coco · 1032：家长要求\\n周敏 × 孙一诺：风格不合/);
    assert.match(text, /"url":"https:\/\/app\.jsjy\.asia\/blacklist\/"/);
  });

  it("合课只撞了其中一位：照常写这位老师", () => {
    const text = JSON.stringify(alertCard({ lesson: lesson({ teachers: ["周敏", "林川"], studentIds: ["recS1"] }), pairs: [pair()], config }));
    assert.match(text, /\*\*林川\*\* 和 \*\*赵可欣 Coco · 1032\*\* 在排课黑名单里/);
    assert.match(text, /teacher=%E6%9E%97%E5%B7%9D&student=recS1/);
  });
});

describe("课表变更事件", () => {
  it("撞了就往群里发一张卡，无关字段改动不读课表", async () => {
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + HOUR) } } });
    const ignored = await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldCal" }] }] });
    assert.deepEqual(ignored, { checked: 0, alerts: 0, skipped: 0, failed: 0 });
    const result = await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldT" }] }], operatorOpenId: "ou_me" });
    assert.deepEqual(result, { checked: 1, alerts: 1, skipped: 0, failed: 0 });
    assert.equal(sent[0].chatId, "oc_group");
    assert.equal(sent[0].uuid.length, 40);
  });

  it("合课（老师多选两位）：撞了哪位就写哪位，两位都撞也只发一张卡", async () => {
    const pairsData = [pairFields, { ...pairFields, 老师: "周敏", 学生ID: "recS2", 学生: "李想-2041", 原因: "风格不合" }];
    const { deps, sent, alertLog } = fakeDeps({ pairs: pairsData, lessons: { recOne: { fields: lessonFields(["周敏", "林川"], ["recS1"], NOW + HOUR) }, recBoth: { fields: lessonFields(["林川", "周敏"], ["recS1", "recS2"], NOW + 2 * HOUR) }, recNone: { fields: lessonFields(["周敏", "郑一"], ["recS1"], NOW + 3 * HOUR) } } });
    const result = await handleScheduleChange(deps, { actions: ["recOne", "recBoth", "recNone"].map((id) => ({ record_id: id, action: "record_added" })) });
    assert.deepEqual(result, { checked: 3, alerts: 2, skipped: 0, failed: 0 });
    assert.match(JSON.stringify(sent[0].card), /\*\*林川\*\* 和 \*\*赵可欣 Coco · 1032\*\* 在排课黑名单里/);
    assert.match(JSON.stringify(sent[1].card), /2 位老师合上，\*\*林川\*\* 和 \*\*赵可欣 Coco · 1032\*\*；\*\*周敏\*\* 和 \*\*李想 · 2041\*\*/);
    assert.equal(alertLog[1]["撞了谁"], "林川 × 赵可欣 Coco · 1032、周敏 × 李想 · 2041");
  });

  it("飞书隔几小时重推同一事件：「提醒记录」里已发送就不再发；新的改动（新事件）会再提醒", async () => {
    const { deps, sent, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } } });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await handleScheduleChange(deps, event);
    tick(6 * HOUR);
    const again = await handleScheduleChange(deps, event);
    assert.equal(sent.length, 1);
    assert.equal(alertLog[0].uuid, alertKeys(parseLesson("recL1", lessonFields("林川", ["recS1"], NOW + 20 * HOUR)), [], "ev1").logKey);
    assert.equal(alertLog[0]["状态"], "已发送");
    assert.deepEqual(again, { checked: 1, alerts: 0, skipped: 1, failed: 0 });
    // 过了几小时教务又改了这节课（新事件）仍撞：再提醒
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldT" }] }], eventId: "ev2" });
    assert.equal(sent.length, 2);
  });

  it("同一节课连着改两下（两条事件几乎同时到）：群里只出一张卡", async () => {
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } } });
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldStart" }] }], eventId: "ev1" });
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldS" }] }], eventId: "ev2" });
    assert.equal(sent.length, 1);
  });

  it("飞书明确拒发（机器人不在群里）：留「发送中」并私信；几分钟后飞书重推时机器人已拉回来就补发；超过 55 分钟才到的标待核对", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const failing = fakeDeps({ pairs: [pairFields], lessons, failSendFor: "record=recL1", alertOpenIds: ["ou_dev"] });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    assert.equal((await handleScheduleChange(failing.deps, event)).failed, 1);
    assert.equal(failing.alertLog[0]["状态"], "发送中");
    assert.equal(failing.texts.length, 1, "被拒立刻私信");
    failing.tick(5 * 60_000);
    failing.deps.feishu.sendCard = async (msg) => void failing.sent.push(msg); // 机器人拉回群里了
    const r = await handleScheduleChange(failing.deps, event);
    assert.deepEqual([r.alerts, failing.sent.length, failing.alertLog[0]["状态"]], [1, 1, "已发送"]);
    // 一直被拒、超过 55 分钟才重推：待核对，不再发
    const stuck = fakeDeps({ pairs: [pairFields], lessons, failSendFor: "record=recL1", alertOpenIds: ["ou_dev"] });
    await handleScheduleChange(stuck.deps, event);
    stuck.tick(HOUR);
    await handleScheduleChange(stuck.deps, event);
    assert.equal(stuck.alertLog[0]["状态"], "待核对");
  });

  it("并发两路：A 送达但回包丢了，B 随后被拒——账本不会变成能重发的状态，跨小时后群里仍只有一张", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    const deliver = deps.feishu.sendCard;
    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    deps.feishu.sendCard = async (msg) => {
      calls++;
      if (calls === 1) {
        await deliver(msg);
        throw new FeishuApiError("无法连接飞书开放平台");
      }
      await gate;
      throw new FeishuApiError("飞书接口失败：rate limited", { code: 99991400 });
    };
    const a = handleScheduleChange(deps, event);
    const b = handleScheduleChange(deps, event);
    await a;
    release();
    await b;
    assert.equal(alertLog[0]["状态"], "发送中");
    tick(2 * HOUR);
    deps.feishu.sendCard = deliver;
    await handleScheduleChange(deps, event);
    assert.deepEqual([sent.length, alertLog[0]["状态"]], [1, "待核对"]);
  });

  it("同一事件两路并发、读到的课表一前一后：以先建档的那份为准，两路发同一个 uuid、同一份卡，群里一张", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, alertLog } = fakeDeps({ pairs: [pairFields], lessons });
    const original = deps.feishu.batchGetRecords;
    let n = 0;
    deps.feishu.batchGetRecords = async (args) => {
      const r = await original(args);
      // 第二路读到的是改期后的课
      return ++n === 2 ? { ...r, records: [{ record_id: "recL1", fields: lessonFields("林川", ["recS1"], NOW + 22 * HOUR) }] } : r;
    };
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await Promise.all([handleScheduleChange(deps, event), handleScheduleChange(deps, event)]);
    assert.equal(alertLog.length, 1);
    assert.equal(sent.length, 1);
  });

  it("同一事件含两节课、两路并发，第二路读到第 1 节改到了第 2 节之后：每个事件-课程只一行账，每节课一张卡", async () => {
    const pairsData = [pairFields, { ...pairFields, 老师: "周敏", 学生ID: "recS2", 学生: "李想-2041" }];
    const lessons: Record<string, { fields: Record<string, unknown> }> = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) }, recL2: { fields: lessonFields("周敏", ["recS2"], NOW + 21 * HOUR) } };
    const { deps, sent, alertLog } = fakeDeps({ pairs: pairsData, lessons });
    const original = deps.feishu.batchGetRecords;
    let n = 0;
    deps.feishu.batchGetRecords = async (args) => {
      const r = await original(args);
      if (++n !== 2) return r;
      return { ...r, records: r.records.map((rec) => (rec.record_id === "recL1" ? { record_id: "recL1", fields: lessonFields("林川", ["recS1"], NOW + 22 * HOUR) } : rec)) };
    };
    const event = { actions: [{ record_id: "recL1", action: "record_added" }, { record_id: "recL2", action: "record_added" }], eventId: "ev1" };
    await Promise.all([handleScheduleChange(deps, event), handleScheduleChange(deps, event)]);
    assert.equal(alertLog.length, 2);
    assert.equal(sent.length, 2);
    assert.equal(sent.filter((m) => JSON.stringify(m.card).includes("record=recL1")).length, 1);
  });

  it("同一事件含两节课，第二路时其中一节已经不撞了：已撞的那节仍只有一行账", async () => {
    const pairsData = [pairFields, { ...pairFields, 老师: "周敏", 学生ID: "recS2", 学生: "李想-2041" }];
    const lessons: Record<string, { fields: Record<string, unknown> }> = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) }, recL2: { fields: lessonFields("周敏", ["recS2"], NOW + 21 * HOUR) } };
    const { deps, alertLog } = fakeDeps({ pairs: pairsData, lessons });
    const original = deps.feishu.batchGetRecords;
    let n = 0;
    deps.feishu.batchGetRecords = async (args) => {
      const r = await original(args);
      if (++n !== 2) return r;
      return { ...r, records: r.records.map((rec) => (rec.record_id === "recL2" ? { record_id: "recL2", fields: lessonFields("高远", ["recS2"], NOW + 21 * HOUR) } : rec)) };
    };
    const event = { actions: [{ record_id: "recL1", action: "record_added" }, { record_id: "recL2", action: "record_added" }], eventId: "ev1" };
    await Promise.all([handleScheduleChange(deps, event), handleScheduleChange(deps, event)]);
    assert.equal(alertLog.filter((r) => r["课程记录"] === "recL1").length, 1);
  });

  it("升级前的老记录停在「发送中」又没存 uuid：没法用同一个 uuid 安全补发，标待核对、不发", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, alertLog } = fakeDeps({ pairs: [pairFields], lessons });
    const key = alertKeys(parseLesson("recL1", lessonFields("林川", ["recS1"], NOW + 20 * HOUR)), [], "ev1").logKey;
    alertLog.push({ _id: "recOld", uuid: key, 状态: "发送中", 发送时间: NOW });
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" });
    assert.deepEqual([sent.length, alertLog[0]["状态"]], [0, "待核对"]);
  });

  it("网络断在半路（不知道发没发出去）：55 分钟后标「待核对」、私信开发、不再重发", async () => {
    const { deps, sent, texts, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } }, networkFailFor: "record=recL1", alertOpenIds: ["ou_dev"] });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await handleScheduleChange(deps, event);
    assert.equal(alertLog[0]["状态"], "发送中");
    tick(HOUR);
    const r = await handleScheduleChange(deps, event);
    assert.deepEqual([r.skipped, sent.length, alertLog[0]["状态"], texts[0]?.openId], [1, 0, "待核对", "ou_dev"]);
  });

  it("飞书回「消息正在发送中」(230049)：不当拒发，留「发送中」，1 小时后同一事件重推不会再发第二张", async () => {
    const { deps, sent, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } }, failSendFor: "record=recL1", failSendCode: 230049 });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await handleScheduleChange(deps, event);
    assert.equal(alertLog[0]["状态"], "发送中");
    tick(HOUR);
    await handleScheduleChange(deps, event);
    assert.deepEqual([sent.length, alertLog[0]["状态"]], [0, "待核对"]);
  });

  it("第一次已送达但回包丢了，重推时被拒，再过一小时重推：留「发送中」→「待核对」，群里始终一张", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    const deliver = deps.feishu.sendCard;
    deps.feishu.sendCard = async (msg) => {
      await deliver(msg); // 真的发出去了
      throw new FeishuApiError("无法连接飞书开放平台"); // 但回包丢了
    };
    await handleScheduleChange(deps, event);
    tick(15_000);
    deps.feishu.sendCard = async () => {
      throw new FeishuApiError("飞书接口失败：rate limited", { code: 99991400 });
    };
    await handleScheduleChange(deps, event);
    assert.equal(alertLog[0]["状态"], "发送中", "之前结果未知，这次被拒也不能标发送失败");
    tick(HOUR);
    deps.feishu.sendCard = deliver;
    await handleScheduleChange(deps, event);
    assert.deepEqual([sent.length, alertLog[0]["状态"]], [1, "待核对"]);
  });

  it("同一事件并发处理两次（都查完账再建档）：只建一份提醒记录、只发一张", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, alertLog } = fakeDeps({ pairs: [pairFields], lessons });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await Promise.all([handleScheduleChange(deps, event), handleScheduleChange(deps, event)]);
    assert.equal(new Set(alertLog.map((r) => r.uuid)).size, alertLog.length, "同一个记账键只有一行");
    assert.equal(sent.length, 1);
  });

  it("同一事件并发两路：一路送达写了「已发送」和送达时间，另一路随后被拒——查账仍认已发送，跨小时重推不再发", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    const deliver = deps.feishu.sendCard;
    let calls = 0;
    // 第一路发卡成功；第二路在第一路写完「已发送」之后才被拒
    let releaseReject: () => void = () => undefined;
    const rejectGate = new Promise<void>((r) => (releaseReject = r));
    deps.feishu.sendCard = async (msg) => {
      calls++;
      if (calls === 1) return deliver(msg);
      await rejectGate;
      throw new FeishuApiError("飞书接口失败：rate limited", { code: 99991400 });
    };
    const a = handleScheduleChange(deps, event);
    const b = handleScheduleChange(deps, event);
    await a;
    releaseReject();
    await b;
    assert.equal(alertLog.length, 1);
    assert.ok(Number(alertLog[0]["送达时间"]) > 0);
    tick(2 * HOUR);
    deps.feishu.sendCard = deliver;
    const r = await handleScheduleChange(deps, event);
    assert.deepEqual([r.skipped, sent.length], [1, 1]);
  });

  it("旧事件重推时课表已被改了：沿用首次的消息 uuid（飞书去重，不出第二张）；新的改动事件照常提醒", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, tick } = fakeDeps({ pairs: [pairFields], lessons });
    const deliver = deps.feishu.sendCard;
    deps.feishu.sendCard = async (msg) => {
      await deliver(msg);
      throw new FeishuApiError("无法连接飞书开放平台"); // 送达但回包丢了
    };
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" });
    tick(15_000);
    lessons.recL1 = { fields: lessonFields("林川", ["recS1"], NOW + 22 * HOUR) }; // 教务改了上课时间
    deps.feishu.sendCard = deliver;
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" }); // 只重推旧事件
    assert.equal(sent.length, 1, "旧事件不出第二张");
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldStart" }] }], eventId: "ev2" });
    assert.equal(sent.length, 2, "改时间的新事件照常提醒");
  });

  it("两位老师同一时间开课、两次并发回读顺序相反：只建两行提醒记录", async () => {
    const pairsData = [pairFields, { ...pairFields, 老师: "周敏", 学生ID: "recS2", 学生: "李想-2041" }];
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) }, recL2: { fields: lessonFields("周敏", ["recS2"], NOW + 20 * HOUR) } };
    const { deps, alertLog } = fakeDeps({ pairs: pairsData, lessons });
    const original = deps.feishu.batchGetRecords;
    let flip = false;
    deps.feishu.batchGetRecords = async (args) => {
      const r = await original(args);
      flip = !flip;
      return flip ? r : { ...r, records: [...r.records].reverse() };
    };
    const event = { actions: [{ record_id: "recL1", action: "record_added" }, { record_id: "recL2", action: "record_added" }], eventId: "ev1" };
    await Promise.all([handleScheduleChange(deps, event), handleScheduleChange(deps, event)]);
    assert.equal(alertLog.length, 2);
  });

  it("待核对的私信一个人都没收到：算失败；重推时只补私信、不再发群卡，补上后才跳过", async () => {
    const { deps, sent, texts, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } }, networkFailFor: "record=recL1", alertOpenIds: ["ou_dev"] });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await handleScheduleChange(deps, event);
    tick(HOUR);
    const dm = deps.feishu.sendText;
    deps.feishu.sendText = async () => {
      throw new Error("私信失败");
    };
    const first = await handleScheduleChange(deps, event);
    assert.deepEqual([first.failed, alertLog[0]["状态"], alertLog[0]["已通知"]], [1, "待核对", ""]);
    deps.feishu.sendText = dm;
    const second = await handleScheduleChange(deps, event);
    assert.deepEqual([second.skipped, texts.length, alertLog[0]["已通知"], sent.length], [1, 1, "是", 0]);
    const third = await handleScheduleChange(deps, event);
    assert.deepEqual([third.skipped, texts.length], [1, 1], "通知到了就不再私信");
  });

  it("同一节课又加了一位可排的学生（卡上总人数变了）：新卡新 uuid，同一个 uuid 永远同一份内容", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = { recL1: { fields: lessonFields("林川", ["recS1", "recS9"], NOW + 20 * HOUR) } };
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons });
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" });
    lessons.recL1 = { fields: lessonFields("林川", ["recS1", "recS9", "recS8"], NOW + 20 * HOUR) };
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldS" }] }], eventId: "ev2" });
    assert.equal(sent.length, 2, "卡变了（3 位学生里）所以是新的一张");
    assert.notEqual(sent[0].uuid, sent[1].uuid);
  });

  it("升级前的老记录停在「发送中」、有 uuid 没卡片：不拿旧 uuid 发新内容，标待核对", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, alertLog } = fakeDeps({ pairs: [pairFields], lessons, alertOpenIds: ["ou_dev"] });
    const key = alertKeys(parseLesson("recL1", lessonFields("林川", ["recS1"], NOW + 20 * HOUR)), [], "ev1").logKey;
    alertLog.push({ _id: "recOld", uuid: key, 状态: "发送中", 发送时间: NOW, 消息uuid: "old-uuid" });
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" });
    assert.deepEqual([sent.length, alertLog[0]["状态"]], [0, "待核对"]);
  });

  it("有完整快照的重推直接发存下的卡，不读学员表", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, studentReads } = fakeDeps({ pairs: [pairFields], lessons, networkFailFor: "record=recL1" });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await handleScheduleChange(deps, event);
    const before = studentReads();
    await handleScheduleChange(deps, event);
    assert.equal(studentReads(), before);
  });

  it("飞书持续拒发：私信开发，同一个错误码一小时只私信一次", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) }, recL2: { fields: lessonFields("林川", ["recS1"], NOW + 22 * HOUR) } };
    const { deps, texts } = fakeDeps({ pairs: [pairFields], lessons, failSendFor: "record=recL", alertOpenIds: ["ou_dev"] });
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }, { record_id: "recL2", action: "record_added" }], eventId: "ev1" });
    assert.equal(texts.length, 1);
    assert.match(texts[0].text, /230002/);
  });

  it("一批冲突很多：按开课先后一节一节登记并发出，最近的课第一次就发到；预算用完的留给重推，几次内发完、每节一张", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = {};
    const actions = [];
    for (let i = 0; i < 100; i++) {
      // 第 0 节 15 分钟后开课，其余越来越远；records 顺序打乱
      lessons[`recL${i}`] = { fields: lessonFields("林川", ["recS1"], NOW + (i === 0 ? 15 * 60_000 : (20 + i) * HOUR)) };
      actions.push({ record_id: `recL${(i * 37) % 100}`, action: "record_added" });
    }
    // 每次飞书调用（查账、登记、标状态、发卡）都算 300ms：一节约 1.2 秒，一次调用发不完 100 节
    const { deps, sent, alertLog } = fakeDeps({ pairs: [pairFields], lessons, opCost: 300, createCost: 300 });
    const event = { actions, eventId: "ev1" };
    const first = await handleScheduleChange(deps, event);
    assert.ok(first.failed > 0 && first.alerts > 0);
    assert.match(JSON.stringify(sent[0].card), /record=recL0"/, "最近的那节第一张就发");
    for (let round = 0; round < 4 && sent.length < 100; round++) await handleScheduleChange(deps, event);
    assert.equal(sent.length, 100);
    assert.equal(new Set(sent.map((m) => m.uuid)).size, 100);
    assert.equal(alertLog.length, 100, "每节一行账");
    assert.ok(alertLog.every((r) => r["状态"] === "已发送"));
  });

  it("发卡很慢（每张 3 秒）：一次调用在预算内停下，没尝试的保持「待发送」不被当成可能发过，下一次接着发", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = {};
    const actions = [];
    for (let i = 0; i < 20; i++) {
      lessons[`recL${i}`] = { fields: lessonFields("林川", ["recS1"], NOW + (20 + i) * HOUR) };
      actions.push({ record_id: `recL${i}`, action: "record_added" });
    }
    const { deps, sent, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons, opCost: 300, createCost: 300, sendCost: 3000 });
    const started = NOW;
    const event = { actions, eventId: "ev1" };
    await handleScheduleChange(deps, event);
    assert.ok(deps.now() - started < 55_000, `一次调用要在 55 秒内结束，实际 ${(deps.now() - started) / 1000}s`);
    assert.ok(alertLog.every((r) => r["状态"] === "已发送" || r["状态"] === "待发送"), "没有停在「发送中」的");
    tick(5 * 60_000);
    await handleScheduleChange(deps, event);
    assert.equal(sent.length, 20);
  });

  it("「待核对」的旧账在课改妥后也结清成「已过期」，alerts 不再列", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons, networkFailFor: "record=recL1", alertOpenIds: ["ou_dev"] });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await handleScheduleChange(deps, event);
    tick(HOUR);
    deps.feishu.sendText = async () => {
      throw new Error("私信失败");
    };
    await handleScheduleChange(deps, event);
    assert.equal(alertLog[0]["状态"], "待核对");
    lessons.recL1 = { fields: lessonFields("周敏", ["recS1"], NOW + 20 * HOUR) };
    const r = await handleScheduleChange(deps, event);
    assert.deepEqual([r.failed, alertLog[0]["状态"]], [0, "已过期"]);
  });

  it("排队时课已经开始了：不发，账结清", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 1000) } };
    const { deps, sent, alertLog } = fakeDeps({ pairs: [pairFields], lessons, opCost: 1200 }); // 查账就过了开课时间
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" });
    assert.deepEqual([sent.length, alertLog[0]?.["状态"]], [0, "已过期"]);
  });

  it("同一事件重推时有的课已经改妥了：旧的没送达记录结清成「已过期」，不发、不私信、alerts 不列", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } };
    const { deps, sent, texts, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons, networkFailFor: "record=recL1", alertOpenIds: ["ou_dev"] });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    await handleScheduleChange(deps, event);
    lessons.recL1 = { fields: lessonFields("周敏", ["recS1"], NOW + 20 * HOUR) }; // 改成了可排的老师
    tick(HOUR);
    const r = await handleScheduleChange(deps, event);
    assert.deepEqual([r.failed, sent.length, texts.length, alertLog[0]["状态"]], [0, 0, 0, "已过期"]);
  });

  it("发出去了但没记上「已发送」：1 小时内重推用同一个 uuid 再发（飞书去重），超过 55 分钟标「待核对」不再发", async () => {
    const { deps, sent, alertLog, tick } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + 20 * HOUR) } }, failAlertUpdate: true, alertOpenIds: ["ou_dev"] });
    const event = { actions: [{ record_id: "recL1", action: "record_added" }], eventId: "ev1" };
    assert.equal((await handleScheduleChange(deps, event)).failed, 0, "卡已发出，记账失败不算失败");
    tick(10 * 60_000);
    let attempts = 0;
    const send = deps.feishu.sendCard;
    deps.feishu.sendCard = async (msg) => (attempts++, send(msg));
    await handleScheduleChange(deps, event);
    assert.equal(attempts, 1, "重推时用同一个 uuid 又发了一次");
    assert.equal(sent.length, 1, "飞书按 uuid 去重，群里还是一张");
    tick(60 * 60_000);
    // 飞书恢复正常，「待核对」能写进去
    deps.feishu.updateRecord = async ({ recordId, fields }) => void Object.assign(alertLog.find((r) => r._id === recordId) ?? {}, fields);
    const r = await handleScheduleChange(deps, event);
    assert.equal(r.skipped, 1);
    assert.equal(sent.length, 1);
    assert.equal(alertLog[0]["状态"], "待核对");
  });

  it("没权限读的课算失败（让飞书重推），已删掉的课跳过", async () => {
    const { deps } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + HOUR) } }, forbidden: ["recL1"] });
    const r = await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }, { record_id: "recGone", action: "record_added" }] });
    assert.deepEqual(r, { checked: 0, alerts: 0, skipped: 0, failed: 1 });
  });

  it("请求了却既没记录、也没说没权限或已删除（高级权限会这样）：算失败", async () => {
    const { deps } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + HOUR) } }, silentlyMissing: ["recL1"] });
    const r = await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }] });
    assert.equal(r.failed, 1);
  });

  it("一节课发失败不影响别的课，结果标 failed 让 feedback-api 回非 200 重推", async () => {
    const lessons = { recL1: { fields: lessonFields("林川", ["recS1"], NOW + HOUR) }, recL2: { fields: lessonFields("林川", ["recS1"], NOW + 3 * HOUR) } };
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons, failSendFor: "record=recL1" });
    const result = await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }, { record_id: "recL2", action: "record_added" }] });
    assert.deepEqual(result, { checked: 2, alerts: 1, skipped: 0, failed: 1 });
    assert.match(JSON.stringify(sent[0].card), /record=recL2/);
  });

  it("一批几百条变更不截断", async () => {
    const lessons: Record<string, { fields: Record<string, unknown> }> = {};
    const actions = [];
    for (let i = 0; i < 250; i++) {
      lessons[`recL${i}`] = { fields: lessonFields(i === 249 ? "林川" : "周敏", ["recS1"], NOW + HOUR) };
      actions.push({ record_id: `recL${i}`, action: "record_added" });
    }
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons });
    const result = await handleScheduleChange(deps, { actions });
    assert.equal(result.checked, 250);
    assert.equal(sent.length, 1);
  });

  it("不撞、过去的课、没配群都不发", async () => {
    const lessons = { recA: { fields: lessonFields("周敏", ["recS1"], NOW + HOUR) }, recB: { fields: lessonFields("林川", ["recS1"], NOW - HOUR) } };
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons });
    await handleScheduleChange(deps, { actions: [{ record_id: "recA", action: "record_added" }, { record_id: "recB", action: "record_added" }] });
    assert.equal(sent.length, 0);
    const noChat = fakeDeps({ pairs: [pairFields], lessons: { recC: { fields: lessonFields("林川", ["recS1"], NOW + HOUR) } }, chatId: null });
    const r = await handleScheduleChange(noChat.deps, { actions: [{ record_id: "recC", action: "record_added" }] });
    assert.equal(r.alerts, 0);
    assert.equal(noChat.sent.length, 0);
  });

  it("课表「老师」列改名（字段 ID 不变）：按 ID 找到新列名，照样提醒", async () => {
    const { 老师: teacher, ...rest } = lessonFields("林川", ["recS1"], NOW + HOUR);
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: { ...rest, 授课老师: teacher } } } });
    const original = deps.feishu.listFields;
    deps.feishu.listFields = async (args) => (await original(args)).map((f) => (f.field_name === "老师" ? { ...f, field_name: "授课老师" } : f));
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_edited", after_value: [{ field_id: "fldT" }] }] });
    assert.equal(sent.length, 1);
  });

  it("热实例里列刚被改名（缓存里还是旧列名）：按 ID 重新认一次，照样提醒", async () => {
    const { 老师: teacher, ...rest } = lessonFields("林川", ["recS1"], NOW + HOUR);
    const { deps, sent, tick } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: { ...rest, 授课老师: teacher } } } });
    await loadTeachers(deps); // 预热缓存（旧列名「老师」）
    tick(1000); // 预热后 1 秒就改名
    const original = deps.feishu.listFields;
    deps.feishu.listFields = async (args) => (await original(args)).map((f) => (f.field_name === "老师" ? { ...f, field_name: "授课老师" } : f));
    await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }] });
    assert.equal(sent.length, 1);
  });

  it("关键列格子确实是空的（不是改名）：按 ID 复核一次后照常判断，不报错也不提醒", async () => {
    const { 学生: _s, ...noStudent } = lessonFields("林川", ["recS1"], NOW + HOUR);
    const { deps, sent } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: noStudent } } });
    const r = await handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }] });
    assert.deepEqual([r.checked, r.failed, sent.length], [1, 0, 0]);
  });

  it("网页查未来课：热缓存里列名过期（飞书拒绝旧列名）时刷新列名重试一次", async () => {
    const { deps } = fakeDeps({ students: { recS1: "赵可欣 Coco-1032" }, pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + HOUR) } } });
    await loadTeachers(deps); // 预热（旧列名「老师」）
    const originalFields = deps.feishu.listFields;
    deps.feishu.listFields = async (args) => (await originalFields(args)).map((f) => (f.field_name === "老师" ? { ...f, field_name: "授课老师" } : f));
    const originalSearch = deps.feishu.searchRecords;
    deps.feishu.searchRecords = async (args) => {
      if (args.tableId === "tbl_sched" && args.fieldNames.includes("老师")) throw new Error("飞书接口失败：FieldNameNotFound");
      return originalSearch(args);
    };
    const all = await loadAll(deps);
    assert.notEqual(all.upcoming, null);
  });

  it("关键列按 ID 找不到（被删了重建）：整次失败，日志写哪列，让飞书重推", async () => {
    const { deps } = fakeDeps({ pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1"], NOW + HOUR) } } });
    const original = deps.feishu.listFields;
    deps.feishu.listFields = async (args) => (await original(args)).filter((f) => f.field_id !== "fldT");
    await assert.rejects(handleScheduleChange(deps, { actions: [{ record_id: "recL1", action: "record_added" }] }), /找不到：老师/);
  });

  it("坏输入不抛错", async () => {
    const { deps } = fakeDeps({});
    const none = { checked: 0, alerts: 0, skipped: 0, failed: 0 };
    assert.deepEqual(await handleScheduleChange(deps, { actions: "x" as never }), none);
    assert.deepEqual(await handleScheduleChange(deps, { actions: [{ record_id: "../etc", action: "record_added" }] }), none);
  });
});

describe("网站读写", () => {
  const students = { recS1: "赵可欣 Coco-1032", recS2: "李想-2041", recS3: "李想-3310" };

  it("加一对：校验老师和学生、写入飞书、带回已排的课", async () => {
    const { deps, created, searches } = fakeDeps({ students, lessons: { recL1: { fields: lessonFields("林川", ["recS2"], NOW + HOUR) }, recOld: { fields: lessonFields("林川", ["recS2"], NOW - HOUR) } } });
    const result = await addPair(deps, { teacher: " 林川 ", studentId: "recS2", reason: "家长要求" }, "陈晓");
    assert.equal(result.duplicate, false);
    assert.equal(created[0]["学生"], "李想-2041");
    assert.equal(created[0]["学生ID"], "recS2");
    assert.equal(created[0]["添加人"], "陈晓");
    assert.deepEqual(result.upcoming?.map((u) => u.recordId), ["recL1"]);
    // 只查这位老师、昨天以后的课（按天过滤只精确到天，本地再按此刻筛掉 recOld）
    // 多选上 is 是「完全等于」会漏合课，用 contains
    assert.deepEqual(searches.at(-1), { conjunction: "and", conditions: [{ field_name: "老师", operator: "contains", value: ["林川"] }, { field_name: "上课时间", operator: "isGreater", value: ["Yesterday"] }] });
  });

  it("查一对已排的课：合课也算，contains 查回来的别的老师的课本地筛掉", async () => {
    const { deps } = fakeDeps({ lessons: { recJoint: { fields: lessonFields(["周敏", "林川"], ["recS1"], NOW + HOUR) }, recOther: { fields: lessonFields(["周敏"], ["recS1"], NOW + 2 * HOUR) }, recOld: { fields: { ...lessonFields("林川", ["recS1"], NOW + 3 * HOUR), 老师: "林川" } } } });
    assert.deepEqual((await upcomingLessons(deps, "林川", "recS1")).map((u) => u.recordId), ["recJoint", "recOld"]);
  });

  it("加一对：重复的不再写，课表里没有的老师、无效学生、超长原因都拒绝", async () => {
    const { deps, created } = fakeDeps({ students, pairs: [pairFields] });
    assert.equal((await addPair(deps, { teacher: "林川", studentId: "recS1" }, "陈晓")).duplicate, true);
    assert.equal(created.length, 0);
    await assert.rejects(addPair(deps, { teacher: "不存在", studentId: "recS1" }, "x"), /没有叫/);
    await assert.rejects(addPair(deps, { teacher: "林川", studentId: "bad" }, "x"), /请选择学生/);
    await assert.rejects(addPair(deps, { teacher: "林川", studentId: "recS9" }, "x"), /找不到/);
    await assert.rejects(addPair(deps, { teacher: "林川", studentId: "recS1", reason: "长".repeat(201) }, "x"), /200/);
  });

  it("撤销删除：只认服务端签的凭据，带回原来的添加人和时间", async () => {
    const pairsData = [{ ...pairFields, 添加人: "刘佳", 添加时间: NOW - 86400_000 }];
    const { deps, created } = fakeDeps({ students: { ...students, recS1: "赵可欣 Coco-1032" }, pairs: pairsData });
    const handle = createHandler({ currentUid: () => "u1", findAdmin: async () => ({ role: "admin", display_name: "陈晓" }), internalKey: "k".repeat(48), service: () => deps, log: () => undefined });
    const removed = (await handle({ action: "remove", id: "recP1" })) as { restoreToken?: string };
    assert.ok(removed.restoreToken);
    await handle({ action: "add", teacher: "林川", studentId: "recS1", reason: "前端乱填的原因", restoreToken: removed.restoreToken });
    assert.equal(created[0]["添加人"], "刘佳");
    assert.equal(created[0]["原因"], "家长要求换老师", "原因也按凭据恢复");
    assert.equal(created[0]["添加时间"], NOW - 86400_000);
    // 老师已从课表选项移除、学员记录已删：凭据里有快照，照样恢复
    const gone = fakeDeps({ students: {}, teachers: ["周敏"], pairs: [{ ...pairFields, 添加人: "刘佳", 添加时间: NOW - 86400_000 }] });
    const handle2 = createHandler({ currentUid: () => "u1", findAdmin: async () => ({ role: "admin", display_name: "陈晓" }), internalKey: "k".repeat(48), service: () => gone.deps, log: () => undefined });
    const token2 = ((await handle2({ action: "remove", id: "recP1" })) as { restoreToken?: string }).restoreToken;
    const back = (await handle2({ action: "add", teacher: "林川", studentId: "recS1", restoreToken: token2 })) as { ok: boolean };
    assert.equal(back.ok, true);
    assert.deepEqual([gone.created[0]["学生"], gone.created[0]["添加人"]], ["赵可欣 Coco-1032", "刘佳"]);
    // 篡改、换了配对、过期的凭据都不认
    const [payload, sig] = (removed.restoreToken as string).split(".");
    const forged = Buffer.from(JSON.stringify({ teacher: "林川", studentId: "recS1", addedBy: "别人", addedAt: 1, exp: NOW + 1e9 })).toString("base64url");
    assert.equal(verifyRestore("k".repeat(48), `${forged}.${sig}`, { teacher: "林川", studentId: "recS1" }, NOW), undefined);
    assert.equal(verifyRestore("k".repeat(48), `${payload}.${sig}`, { teacher: "林川", studentId: "recS2" }, NOW), undefined);
    assert.equal(verifyRestore("k".repeat(48), `${payload}.${sig}`, { teacher: "林川", studentId: "recS1" }, NOW + 11 * 60_000), undefined);
  });

  it("加一对带 client_token，网络重试不会建出两条", async () => {
    const { deps, clientTokens } = fakeDeps({ students });
    await addPair(deps, { teacher: "林川", studentId: "recS2" }, "陈晓");
    assert.match(clientTokens[0] ?? "", /^[0-9a-f-]{36}$/);
  });

  it("同一对有重复记录（两人同时加）：列表只显示一条，删的时候一起删", async () => {
    const dup = { ...pairFields, 添加时间: NOW + 1000 };
    const other = { ...pairFields, 学生ID: "recS2", 学生: "李想-2041" };
    const { deps, deleted } = fakeDeps({ pairs: [dup, pairFields, other] });
    const pairs = await loadPairs(deps);
    assert.deepEqual(pairs.map((p) => p.id), ["recP2", "recP3"]);
    await removePair(deps, "recP2");
    assert.deepEqual(deleted, ["recP1", "recP2"], "先删副本，最后删页面那条");
    await assert.rejects(removePair(deps, "x/../y"), /无效/);
    assert.equal(await removePair(deps, "recP2"), null, "已经删掉的当删过了");
  });

  it("删到一半失败：页面那条还在，再试一次删干净", async () => {
    const dup = { ...pairFields, 添加时间: NOW + 1000 };
    const { deps, deleted } = fakeDeps({ pairs: [dup, pairFields], failDeleteOnce: "recP2" });
    await assert.rejects(removePair(deps, "recP2"));
    assert.deepEqual(deleted, ["recP1"]);
    await removePair(deps, "recP2");
    assert.deepEqual(deleted, ["recP1", "recP2"]);
  });

  it("已排的课按对归：合课里任一位老师都算", () => {
    const lessons = [parseLesson("recJ", lessonFields(["周敏", "林川"], ["recS1"], NOW + HOUR)), parseLesson("recZ", lessonFields(["周敏"], ["recS1"], NOW + HOUR))];
    const result = matchUpcoming(config, [pair()], lessons);
    assert.deepEqual(result.recP1.map((u) => u.recordId), ["recJ"]);
  });

  it("打开网站一次拿齐，已排的课按对归好", async () => {
    const { deps } = fakeDeps({ students, pairs: [pairFields], lessons: { recL1: { fields: lessonFields("林川", ["recS1", "recS2"], NOW + HOUR) } } });
    const all = await loadAll(deps);
    assert.equal(all.pairs.length, 1);
    assert.deepEqual(all.teachers, ["林川", "周敏"].sort((a, b) => a.localeCompare(b, "zh-CN")));
    assert.equal(all.students.find((s) => s.id === "recS3")?.code, "3310");
    assert.deepEqual(Object.keys(all.upcoming ?? {}), ["recP1"]);
    assert.equal(matchUpcoming(config, [pair({ studentId: "recS3" })], []).recP1, undefined);
  });

  it("课表查不到时名单照样给，已排的课是 null 而不是「没有」", async () => {
    const { deps } = fakeDeps({ students, pairs: [pairFields] });
    deps.feishu.searchRecords = async () => {
      throw new Error("飞书接口失败");
    };
    const all = await loadAll(deps);
    assert.equal(all.pairs.length, 1);
    assert.equal(all.upcoming, null);
  });
});

describe("云函数入口的权限", () => {
  function handlerWith(input: { uid?: string; admin?: AdminRow; key?: string }) {
    const { deps } = fakeDeps({ pairs: [pairFields], students: { recS1: "赵可欣 Coco-1032" } });
    const reads: string[] = [];
    const original = deps.feishu.listRecords;
    deps.feishu.listRecords = async (args) => {
      reads.push(args.tableId);
      return original(args);
    };
    const handle = createHandler({ currentUid: () => input.uid, findAdmin: async () => input.admin, internalKey: input.key ?? "k".repeat(48), service: () => deps, log: () => undefined });
    return { handle, reads };
  }

  it("没登录、老师账号、停用账号都拿不到黑名单，也不读飞书表", async () => {
    for (const [uid, admin, code] of [[undefined, undefined, "LOGIN"], ["u1", { role: "teacher" }, "NO_ACCESS"], ["u2", undefined, "NO_ACCESS"]] as const) {
      const { handle, reads } = handlerWith({ uid, admin });
      for (const action of ["list", "pairs", "add", "remove"]) {
        const result = await handle({ action, teacher: "林川", studentId: "recS1", id: "recP1" });
        assert.equal(result.ok, false);
        assert.equal((result as { reason?: string }).reason, code);
        assert.equal("code" in result, false, "返回值不能带 code，js-sdk 会当调用失败");
      }
      assert.deepEqual(reads, []);
    }
  });

  it("内部错误不把原文回给页面", async () => {
    const { handle } = handlerWith({ uid: "u1", admin: { role: "admin" } });
    const broken = createHandler({ currentUid: () => "u1", findAdmin: async () => ({ role: "admin" }), internalKey: undefined, service: () => { throw new Error("缺少服务端配置 BLACKLIST_APP_TOKEN"); }, log: () => undefined });
    assert.deepEqual(await broken({ action: "list" }), { ok: false, error: "服务暂时出错，请稍后再试" });
    assert.equal((await handle({ action: "add", teacher: "", studentId: "recS1" })).error, "请选择老师");
  });

  it("admin 和 super 能读，返回自己的显示名", async () => {
    for (const role of ["admin", "super"]) {
      const { handle } = handlerWith({ uid: "u1", admin: { role, display_name: "陈晓" } });
      const result = (await handle({ action: "list" })) as { ok: boolean; me?: string; pairs?: unknown[] };
      assert.equal(result.ok, true);
      assert.equal(result.me, "陈晓");
      assert.equal(result.pairs?.length, 1);
    }
  });

  it("课表变更要内部密钥；密钥太短或不对都拒绝", async () => {
    const { handle, reads } = handlerWith({ key: "k".repeat(48) });
    assert.deepEqual(await handle({ action: "schedule-change", key: "wrong", actions: [] }), { ok: false, error: "FORBIDDEN" });
    assert.deepEqual(reads, []);
    const short = handlerWith({ key: "short" });
    assert.deepEqual(await short.handle({ action: "schedule-change", key: "short", actions: [] }), { ok: false, error: "FORBIDDEN" });
    const ok = await handle({ action: "schedule-change", key: "k".repeat(48), actions: [] });
    assert.equal(ok.ok, true);
  });
});

describe("页面状态的小函数", () => {
  it("已排课：单独查的优先；全表查不到时只有单独查过的有结论", () => {
    assert.deepEqual(lessonsFor("a", { a: [1] }, {}), [1]);
    assert.deepEqual(lessonsFor("b", { a: [1] }, {}), []);
    assert.equal(lessonsFor("b", null, {}), null);
    assert.deepEqual(lessonsFor("b", null, { b: [2] }), [2]);
    assert.equal(lessonsFor("a", { a: [1] }, { a: null }), null);
  });

  it("接口返回：reason 映射成无权限 / 没登录，其余是普通失败", () => {
    assert.deepEqual(parseApiResult({ ok: true, pairs: [] }), { ok: true, pairs: [] });
    for (const [payload, reason] of [[{ ok: false, reason: "NO_ACCESS", error: "x" }, "NO_ACCESS"], [{ ok: false, reason: "LOGIN", error: "x" }, "LOGIN"], [{ ok: false, error: "x" }, undefined], [null, undefined]] as const) {
      assert.throws(() => parseApiResult(payload), (e: unknown) => e instanceof ApiError && e.reason === reason);
    }
  });
});

describe("飞书客户端发卡的结果判断", () => {
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  function client(responses: Array<() => Response>) {
    let i = 0;
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("tenant_access_token")) return ok({ code: 0, msg: "ok", tenant_access_token: "t", expire: 7200 });
      return responses[Math.min(i++, responses.length - 1)]();
    }) as unknown as typeof fetch;
    return new FeishuClient({ appId: "a", appSecret: "b", fetchImpl });
  }

  it("先网络中断、重试被拒：报「结果未知」（不带错误码），不会被当拒发重发", async () => {
    const c = client([() => { throw new TypeError("socket hang up"); }, () => ok({ code: 230002, msg: "Bot is not in the chat" }, 400)]);
    await assert.rejects(c.sendCard({ chatId: "oc", card: {}, uuid: "u" }), (e: unknown) => e instanceof FeishuApiError && e.code === undefined);
  });

  it("同表并发写冲突 1254291（随 HTTP 200 返回）：客户端退避后重试", async () => {
    const c = client([() => ok({ code: 1254291, msg: "WriteConflict" }), () => ok({ code: 0, msg: "ok", data: { record: { record_id: "recX", fields: {} } } })]);
    const r = await c.createRecord({ appToken: "a", tableId: "t", fields: {} });
    assert.equal(r.record_id, "recX");
  });

  it("直接被拒：带错误码；5xx 算结果未知", async () => {
    await assert.rejects(client([() => ok({ code: 230002, msg: "x" }, 400)]).sendCard({ chatId: "oc", card: {}, uuid: "u" }), (e: unknown) => e instanceof FeishuApiError && e.code === 230002);
    const five = client([() => ok({ code: 1, msg: "x" }, 502)]);
    await assert.rejects(five.sendCard({ chatId: "oc", card: {}, uuid: "u" }), (e: unknown) => e instanceof FeishuApiError && e.code === undefined);
  });
});

describe("黑名单表的权限核对", () => {
  it("个人协作者自动移掉；群 / 部门协作者和开着的链接分享算问题", () => {
    const r = auditPermissions(
      [
        { member_type: "appid", member_id: "cli_x" },
        { member_type: "openid", member_id: "ou_1" },
        { member_type: "openchat", member_id: "oc_1", perm: "view" },
        { member_type: "appid", member_id: "cli_other", perm: "view" },
      ],
      { link_share_entity: "tenant_readable" },
      "cli_x",
    );
    assert.deepEqual(r.removable.map((m) => m.member_id), ["ou_1"]);
    assert.equal(r.problems.length, 3, "群协作者、别的应用、开着的链接分享");
    assert.deepEqual(auditPermissions([{ member_type: "appid", member_id: "cli_x" }], { link_share_entity: "closed" }, "cli_x").problems, []);
  });

  it("读不到分享设置、或设置里没有 link_share_entity：算权限未核实", () => {
    assert.equal(auditPermissions([{ member_type: "appid", member_id: "cli_x" }], undefined, "cli_x").problems.length, 1);
    assert.equal(auditPermissions([{ member_type: "appid", member_id: "cli_x" }], {}, "cli_x").problems.length, 1);
  });
});

describe("提醒记录的有效状态（服务和 npm run alerts 共用）", () => {
  it("有送达时间就是已发送，不管状态列写了什么", () => {
    assert.equal(effectiveStatus({ 状态: "发送失败", 送达时间: NOW }), "已发送");
    assert.equal(effectiveStatus({ 状态: "发送中" }), "发送中");
  });
});
