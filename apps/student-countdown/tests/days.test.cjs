// 运行：node apps/student-countdown/tests/days.test.cjs
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
// days.js 是给电视用的普通脚本，照浏览器的方式加载
const box = {};
vm.runInNewContext(fs.readFileSync(require.resolve('../web/days.js'), 'utf8'), box);
const { daysLeft, dateLabel, upcoming, bjToday } = box.Days;

const at = (iso) => Date.parse(iso);
// 北京 12-11 00:30 = UTC 12-10 16:30，应算作 12-11
assert.strictEqual(daysLeft('2027-01-08', at('2026-12-10T16:30:00Z')), 28);
// 北京 12-10 23:59 还是 12-10
assert.strictEqual(daysLeft('2027-01-08', at('2026-12-10T15:59:00Z')), 29);
assert.strictEqual(daysLeft('2027-01-08', at('2027-01-07T02:00:00Z')), 1);
assert.strictEqual(daysLeft('2027-01-08', at('2027-01-08T10:00:00Z')), 0);
assert.strictEqual(dateLabel(bjToday(at('2027-01-08T02:00:00Z'))), '1月8日 周五');

const exams = [
  { name: '乙', subject: 'B', date: '2027-01-12', session: '上午' },
  { name: '丙', subject: 'C2', date: '2027-01-13', session: '上午' },
  { name: '甲', subject: 'A', date: '2027-01-11', session: '下午' },
  { name: '丙', subject: 'C', date: '2027-01-11', session: '上午' },
  { name: '丁', subject: 'D', date: '2027-01-09', session: '上午' }
];
const list = upcoming(exams, at('2027-01-10T02:00:00Z'));
// 同一学生连着放，学生按最近一场排；考完的丁不再播
assert.deepStrictEqual(list.map((e) => e.subject), ['C', 'C2', 'A', 'B']);
assert.strictEqual(list[0].when, '1月11日 周一 上午');
assert.strictEqual(upcoming(exams, at('2027-01-14T02:00:00Z')).length, 0);
console.log('days.test.cjs 通过');
