import assert from "node:assert/strict";
import { test } from "node:test";

import { dateOf, dueGroups, dueText, guessCat, rel, seasonYear, tplRows, weekLeft } from "../src/lib";

const NOW = "2026-10-29"; // 周四

test("相对日期按本周、下周、更远分档", () => {
  assert.equal(weekLeft(NOW), 3);
  assert.equal(rel("2026-10-27", NOW), "逾期 2 天");
  assert.equal(rel("2026-10-29", NOW), "今天");
  assert.equal(rel("2026-10-30", NOW), "明天");
  assert.equal(rel("2026-11-01", NOW), "周日");
  assert.equal(rel("2026-11-02", NOW), "下周一");
  assert.equal(rel("2026-11-09", NOW), "11月9日");
  assert.equal(rel("2027-01-01", NOW), "2027年1月1日");
});

test("预估日期只写到月", () => {
  assert.equal(dueText("2027-02-28", true, NOW), "约 2027年2月");
  assert.equal(dueText("2026-12-01", true, NOW), "约 12月");
  assert.equal(dueText(null, false, NOW), "");
});

test("待办分组不出现空组，顺序固定", () => {
  const list = [{ due: "2026-10-20" }, { due: null }, { due: "2026-10-31" }, { due: "2026-12-01" }];
  assert.deepEqual(dueGroups(list, NOW).map((g) => [g[0], g[1].length]), [["逾期", 1], ["本周", 1], ["以后", 1], ["没有日期", 1]]);
});

test("模板按申请季倒推，已过的标出来", () => {
  assert.equal(seasonYear("G10", NOW), 2028);
  assert.equal(seasonYear("", NOW), 2026);
  const rows = tplRows("uk", 2027, NOW);
  assert.equal(rows[0].d, "2025-01-15");
  assert.equal(rows[0].past, true);
  assert.equal(rows.at(-1)?.d, "2028-01-29");
  assert.equal(rows.at(-1)?.past, false);
});

test("文件名猜类别", () => {
  assert.equal(guessCat("10 月规划会纪要.docx"), "会议纪要");
  assert.equal(guessCat("雅思成绩单.pdf"), "标化成绩");
  assert.equal(guessCat("IGCSE 成绩单.jpg"), "成绩单");
  assert.equal(guessCat("photo.png"), "其他");
});

test("时间戳按上海时区取日期", () => {
  assert.equal(dateOf("2026-10-29T17:30:00Z"), "2026-10-30");
});
