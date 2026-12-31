import assert from "node:assert/strict";
import test from "node:test";
import { assemble } from "../src/domain/feishu";
import type { Row } from "../src/domain/feishu";
import type { Person } from "../src/domain/types";
import { matchesLesson, scheduleRows } from "../src/web/staff/model";
import type { Block } from "../src/web/staff/model";

test("只列有可见日程的师生，手选对比保留没有日程的人", () => {
  const people: Person[] = ["授课", "开会", "空白", "停用"].map((name) => ({ id: name, name, role: "teacher", active: name !== "停用" }));
  const row: Row = { rid: "1", startsAt: 1800000000000, endsAt: 1800003600000, place: "文定", teachers: ["授课"], students: ["s1"], types: ["IG数学"], method: "1v1", price: "800", cancel: "", promo: "", info: "", tz: null, calendar: "" };
  const entries: Block[] = assemble([row, { ...row, rid: "2", teachers: ["开会"], students: [], types: ["例会"], method: "其他会议", price: "" }]).map((e) => ({ ...e, layer: "live" }));
  const all = scheduleRows(entries, people, "teacher", []);
  assert.deepEqual(all.rows.map(([p]) => p.id), ["授课", "开会"]);
  const meetings = entries.filter((e) => e.kind === "team");
  const filtered = scheduleRows(meetings, people, "teacher", []);
  assert.deepEqual(filtered.rows.map(([p]) => p.id), ["开会"]);
  const compared = scheduleRows(meetings, people, "teacher", people.slice(0, 2));
  assert.deepEqual(compared.rows.map(([p, list]) => [p.id, list.length]), [["授课", 0], ["开会", 1]]);
  const students: Person[] = ["s1", "s2"].map((id) => ({ id, name: id, role: "student", active: true }));
  assert.deepEqual(scheduleRows(entries, students, "student", []).rows.map(([p]) => p.id), ["s1"]);
  assert.equal(scheduleRows(entries, students, "student", students).rows.length, 2);
});

test("分日建议只匹配同一对师生、同一完整时段的有效一对一课", () => {
  const [lesson] = assemble([{ rid: "1", startsAt: 1800000000000, endsAt: 1800003600000, place: "文定", teachers: ["甲"], students: ["s1"], types: ["物理"], method: "1v1", price: "", cancel: "", promo: "", info: "", tz: null, calendar: "" }]);
  assert.ok(matchesLesson(lesson, lesson, "甲", "s1"));
  assert.ok(!matchesLesson(lesson, lesson, "乙", "s1"));
  assert.ok(!matchesLesson(lesson, lesson, "甲", "s2"));
  assert.ok(!matchesLesson(lesson, { ...lesson, endsAt: lesson.endsAt + 60000 }, "甲", "s1"));
  assert.ok(!matchesLesson({ ...lesson, kind: "group" }, lesson, "甲", "s1"));
  assert.ok(!matchesLesson({ ...lesson, seats: [{ ...lesson.seats[0], cancel: "提前取消-0%" }] }, lesson, "甲", "s1"));
});
