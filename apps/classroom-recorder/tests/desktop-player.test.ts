/** 录音条第二行：此刻老师最需要知道的一件事（优先级：本机不完整 → 声音很小 → 云端进度；总结出来后不再说进度） */
import assert from "node:assert/strict";
import test from "node:test";

import type { Lesson } from "../src/desktop/bridge";
import { clock, mergeProgressHtml, summaryFailureNote, playerNote, quietSpans, type LocalInfo } from "../src/desktop/player-note";

const lesson = (p: Partial<Lesson> = {}) => ({ id: "recA", status: "processing", localSec: 3130, ...p }) as Lesson;
const info = (p: Partial<LocalInfo> = {}): LocalInfo => ({ sec: 3130, levels: Array(3130).fill(60), bad: [], note: "", pauses: [], ...p });

test("时间写法：不到一小时 m:ss，超过 h:mm:ss", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(724), "12:04");
  assert.equal(clock(3725), "1:02:05");
});

test("声音很小：连续 3 分钟以上才算，暂停的时段不算", () => {
  const levels = Array(1000).fill(60);
  levels.fill(5, 100, 279); // 179 秒：不够
  levels.fill(5, 400, 600); // 200 秒
  assert.deepEqual(quietSpans(levels), [[400, 600]]);
  assert.deepEqual(quietSpans(levels, [[390, 610]]), [], "老师点了暂停的那段本来就是静音");
  assert.deepEqual(quietSpans(Array(200).fill(0)), [[0, 200]], "一直到结尾都很小也要报");
});

test("第二行的优先级", () => {
  assert.match(playerNote(lesson({ localNote: "tail" }), null, true)!.text, /最后约 30 秒可能没录上/, "快照里就知道不完整，不等读完");
  assert.match(playerNote(lesson(), info({ note: "bad", bad: [3, 9], sec: 2760 }), true)!.text, /本机可回听 46 分钟（有 2 段读不出来）/);
  const levels = Array(3130).fill(60).fill(3, 1082, 1540);
  const quiet = playerNote(lesson(), info({ levels }), true)!;
  assert.deepEqual([quiet.text, quiet.seek], ["▲ 18:02–25:40 声音很小，点这里听一下", 1082]);
  assert.equal(playerNote(lesson({ localNote: "gap" }), info({ levels }), true)!.text, "▲ 本机已保存 52 分钟，中间有中断", "不完整比声音小更要紧");
});

test("云端进度：上传中 / 离线 / 整理中；总结出来后不再说；上传失败、内容太少照实说", () => {
  assert.equal(playerNote(lesson({ pendingUpload: true, audioSec: 3130, cloudSec: 2950 }), info(), true)!.text, "正在上传最后 3 分钟，先别合盖");
  assert.equal(playerNote(lesson({ pendingUpload: true, audioSec: 3130, cloudSec: 2280 }), info(), false)!.text, "云端已收到 38/53 分钟，请联网补传，先别合盖");
  assert.equal(playerNote(lesson(), info(), true)!.text, "正在整理课堂内容，总结好了会出现在上面");
  assert.equal(playerNote(lesson({ phase: "report", summary: "总结" }), info(), true), null, "总结已出：正常就不说话");
  assert.equal(playerNote(lesson({ status: "done", summary: "总结" }), info(), true), null);
  assert.equal(playerNote(lesson({ uploadFailed: true }), info(), true)!.text, "录音上传未完成，请联系教务");
  assert.equal(playerNote(lesson({ status: "empty", phase: "little" }), info(), true)!.text, "识别到的课堂内容较少，没有生成总结");
  assert.equal(playerNote(lesson({ status: "empty" }), info(), true)!.text, "云端还没收到，联网后自动补传");
});

test("合上的课另一位老师在录：不说「正在上传」，录音先留在本机", () => {
  const waiting = lesson({ pendingUpload: true, sharedWait: true, audioSec: 3130, cloudSec: 0 });
  assert.equal(playerNote(waiting, info(), true)!.text, "另一位老师在录，录音先留在本机");
  assert.equal(playerNote(waiting, info(), false)!.text, "另一位老师在录，录音先留在本机", "离线也不说「联网后自动补传」");
});

test("单课上传出错时，课表在线也显示补传进度", () => {
  const l = lesson({ pendingUpload: true, uploadIssue: "录音上传超时", cloudSec: 300, audioSec: 3600 });
  assert.match(playerNote(l, null, true)!.text, /5\/60 分钟，正在自动补传/);
  assert.match(playerNote({ ...l, cloudSec: 3600 }, null, false)!.text, /等待云端确认/);
});

test("待核对和耗尽重试都显示处理方式，不猜测重试次数", () => {
  for (const local of [true, false]) {
    const note = summaryFailureNote(local);
    assert.doesNotMatch(note, /重试|\d+ 次/);
    assert.match(note, /已通知管理员.*飞书/);
    assert.equal(note.includes("可以先听"), local);
  }
});
test("合并任务重开后仍在处理，终局失败才提示重新选择", () => {
  for (const html of [mergeProgressHtml("processing", false), mergeProgressHtml("failed", true)]) {
    assert.match(html, /正在合并/);
    assert.doesNotMatch(html, /失败|没成功|merge-again/);
  }
  assert.match(mergeProgressHtml("failed", false, "学生<不同>"), /学生&#60;不同&#62;.*merge-again/);
  assert.match(mergeProgressHtml("failed", false), /合并反馈未完成.*merge-again/);
});
