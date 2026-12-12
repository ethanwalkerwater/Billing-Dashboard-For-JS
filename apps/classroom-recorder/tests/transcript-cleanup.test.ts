import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLines, collapseRepeats, segmentZh, turns, units, type Word } from "../src/server/transcript-cleanup";

const W = (spec: [string, number, number][]): Word[] => spec.map(([text, start, end]) => ({ text, start, end }));
const T = (start: number, end: number, role: string) => ({ start, end, role });

test("删口水词、学生单字应答删掉后老师前后两句合成一段、「金额」不误删", () => {
  const seg = [T(0, 3, "老师"), T(3, 3.6, "学生"), T(3.6, 8, "老师")];
  const words = W([["嗯，", 0, 0.2], ["那", 0.3, 0.4], ["我", 0.4, 0.5], ["们", 0.5, 0.6], ["看", 0.6, 0.8], ["一", 0.8, 0.9], ["下。", 0.9, 1.2],
    ["对", 3.1, 3.3], ["啊。", 3.3, 3.5], ["金", 4, 4.1], ["额", 4.1, 4.2], ["是", 4.2, 4.3], ["多", 4.3, 4.4], ["少？", 4.4, 4.6]]);
  const lines = buildLines(words, seg);
  assert.deepEqual(lines.map((l) => l.t), ["那我们看一下。金额是多少？"]);
  assert.ok(lines.every((l) => units(l.t) >= 2));
});

test("「哈哈」删、「哈佛」「哈欠」保留", () => {
  assert.deepEqual(buildLines(W([["打", 0, 0.1], ["哈", 0.1, 0.2], ["欠。", 0.2, 0.3]]), [T(0, 1, "老师")]).map((l) => l.t), ["打哈欠。"]);
  const lines = buildLines(W([["哈", 0, 0.1], ["哈，", 0.1, 0.2], ["去", 0.3, 0.4], ["哈", 0.4, 0.5], ["佛", 0.5, 0.6], ["吧。", 0.6, 0.7]]), [T(0, 1, "老师")]);
  assert.deepEqual(lines.map((l) => l.t), ["去哈佛吧。"]);
});

test("口吃重复收掉，正常叠词不动", () => {
  assert.equal(collapseRepeats("我我我觉得那个那个，看看谢谢"), "我觉得那个，看看谢谢");
  assert.equal(collapseRepeats("一一一零零零"), "一一一零零零");
});

test("夹在老师中间的学生附和删掉，老师前后接成一段；真实提问保留", () => {
  const out = turns([{ a: 0, b: 5, r: "老师", t: "我们看这题，" }, { a: 5.2, b: 5.5, r: "学生", t: "对。" }, { a: 5.6, b: 9, r: "老师", t: "先算面积。" }, { a: 9.5, b: 10, r: "学生", t: "多少？" }]);
  assert.deepEqual(out.map((x) => x.t), ["我们看这题，先算面积。", "多少？"]);
});

test("分词：数字整体不拆、人名不被切开", () => {
  assert.deepEqual(segmentZh(["百分之八十五你看"]), [[6, 1, 1]]);
  const [lens] = segmentZh(["你看像程咬金"]);
  assert.ok(lens.includes(3), `程咬金应是一个词：${lens}`);
});

test("跨角色边界不在词中间切：程咬金整体归一个人", () => {
  // 「程咬」落在老师段，「金」落在学生段：按词定人，整词归投票多的一方
  const seg = [T(0, 1.25, "老师"), T(1.25, 3, "学生")];
  const lines = buildLines(W([["你", 0, 0.2], ["看", 0.2, 0.4], ["像", 0.4, 0.6], ["程", 0.8, 1.0], ["咬", 1.0, 1.2], ["金。", 1.3, 1.4], ["好", 2, 2.2], ["玩", 2.2, 2.4], ["的。", 2.4, 2.6]]), seg);
  assert.ok(lines.some((l) => l.t.includes("程咬金")), JSON.stringify(lines));
});

test("空时间线报错，由调用方转腾讯兜底", () => {
  assert.throws(() => buildLines(W([["你", 0, 1]]), []), /时间线为空/);
});

test("英文整块识别跨两人：少数方说了 ≥ 10 秒且占 ≥ 20% → 记作没判断出的说话人，不归给多数方；少数方很少照常归", () => {
  const block = W([["We read the passage and then you tell me what it means in your own words okay.", 0, 120]]);
  assert.deepEqual(buildLines(block, [T(0, 60, "老师"), T(60, 120, "学生")]).map((l) => l.r), ["说话人1"]);
  assert.deepEqual(buildLines(block, [T(0, 112, "老师"), T(112, 120, "学生")]).map((l) => l.r), ["老师"]);
  // 占比按双方实际说话算（不按块长）：75 / 25 分不开、85 / 15 归多数方；150 秒块里老师 21 秒、学生 20 秒，其余静音
  assert.deepEqual(buildLines(block, [T(0, 75, "老师"), T(75, 100, "学生")]).map((l) => l.r), ["说话人1"]);
  assert.deepEqual(buildLines(block, [T(0, 85, "老师"), T(85, 100, "学生")]).map((l) => l.r), ["老师"]);
  assert.deepEqual(buildLines(W([["We read the passage and then you tell me what it means.", 0, 150]]), [T(10, 31, "老师"), T(100, 120, "学生")]).map((l) => l.r), ["说话人1"]);
  // 块外的说话不算进来：块 10–110 秒，老师 0–90、学生 90–110 → 块内 80 / 20（旧写法两端扩宽，块外 0.04 秒算给老师就过不了 20%）
  assert.deepEqual(buildLines(W([["We read the passage and then you tell me what it means.", 10, 110]]), [T(0, 90, "老师"), T(90, 110, "学生")]).map((l) => l.r), ["说话人1"]);
});
