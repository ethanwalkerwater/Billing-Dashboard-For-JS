/**
 * 搬迁前的证明：同一份飞书课表，一份直接给下游解析，一份先进新课表、再从读接口出来给下游解析，两边逐行比。
 * 用的是 9 个下游现在线上的解析代码，不是另写一份。只打印数量和记录编号，不打印名字和金额。
 *   npx tsx scripts/check-feed.mts <飞书导出的 records.json>
 */
import { readFileSync } from "node:fs";
import { assemble, feedRows, readRow } from "../src/domain/feishu";
import type { FeishuRow, Row } from "../src/domain/feishu";
import { scheduleStats } from "../../teacher-birthday/src/domain/stats";
import { parseLesson as ielts } from "../../ielts-progress/src/domain/progress";
import { parseLesson as blacklist } from "../../schedule-blacklist/src/domain/blacklist";
import { parseLesson as workbench } from "../../classroom-recorder/src/server/workbench";
import { parseScheduleRecord as classroom } from "../../classroom-recorder/src/server/logic";
import { parseScheduleRecord as monthly } from "../../course-feedback-tracker/src/server/feishu/parsers";
import { parseLesson as cancel } from "../../course-feedback-tracker/src/server/cancellation/feishu";
import { parseScheduleRow as income } from "../../teacher-income-alert/src/domain/income";

const file = process.argv[2]; if (!file) throw new Error("请给出飞书导出的 records.json");
const raw = JSON.parse(readFileSync(file, "utf8")) as FeishuRow[], hours = (f: Record<string, unknown>) => (Number(f["下课时间"]) - Number(f["上课时间"])) / 3600e3;
const rows = raw.map(readRow).filter((r): r is Row => r !== null), kept = new Set(rows.map((r) => r.rid)), ours = feedRows(assemble(rows), () => "");
// 导出里没有「课程时长」「老师课程ID」两列公式：时长两边都按起止算，课程ID 两边都去掉；价格两边都没有，不比
const old = raw.filter((r) => kept.has(r.record_id)).map((r) => ({ record_id: r.record_id, fields: { ...r.fields, "课程时长": hours(r.fields) } as Record<string, unknown> })), mine = new Map(ours.map((r) => { const { "老师课程ID": _, ...fields } = r.fields; return [r.record_id, { record_id: r.record_id, fields }]; }));
console.log(`飞书 ${raw.length} 行，能进课表 ${rows.length} 行，读接口给出 ${ours.length} 行；没有起止时间、进不来的 ${raw.length - rows.length} 行`);

const seen = (f: () => unknown) => { try { return JSON.stringify(f()); } catch (e) { return `错误：${(e as Error).message.replace(/rec\w+/g, "")}`; } };
// 雅思正向率走的是飞书另一个接口（records 列表），「学生」形状不同，迁它时要这样转一次
const readers: [string, (r: FeishuRow) => unknown][] = [["雅思正向率", (r) => ielts({ ...r.fields, "学生": [{ record_ids: (r.fields["学生"] as { link_record_ids?: string[] })?.link_record_ids ?? [] }] })], ["排课黑名单", (r) => blacklist(r.record_id, r.fields)], ["菁仕工作台", (r) => workbench(r as never)], ["菁仕课堂", (r) => classroom(r as never)], ["月度反馈", (r) => monthly(r as never)], ["取消课程", (r) => cancel(r as never)], ["薪资预警（不含总价）", (r) => income(r.fields, undefined, r.record_id)]];
let bad = 0;
for (const [label, read] of readers) { const diff = old.filter((r) => seen(() => read(r)) !== seen(() => read(mine.get(r.record_id)!))); const read0 = old.map((r) => seen(() => read(r))), none = read0.filter((x) => x === "null").length, err = read0.filter((x) => x?.startsWith("错误")).length; bad += diff.length; console.log(`${diff.length ? "✗" : "✓"} ${label}：读出 ${read0.length - none - err} 行，略过 ${none}，报错 ${err}；${diff.length} 行不一样${diff.length ? `，例如 ${diff.slice(0, 3).map((r) => r.record_id).join("、")}` : ""}`); }
const teachers = [...new Set(rows.flatMap((r) => r.teachers))], today = Math.max(...rows.map((r) => r.startsAt)), off = teachers.filter((t) => JSON.stringify(scheduleStats(old, t, today)) !== JSON.stringify(scheduleStats([...mine.values()], t, today)));
bad += off.length; console.log(`${off.length ? "✗" : "✓"} 老师生日：${teachers.length} 位老师，${off.length} 位课时不一样`);
process.exitCode = bad ? 1 : 0;
