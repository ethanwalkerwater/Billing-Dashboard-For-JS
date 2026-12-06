import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildExportFileName,
  buildTimeTicks,
  concatPeaks,
  detectQuietBreak,
  formatDuration,
  insertCut,
  lessonRanges,
  maxCutSecond,
  migrateCutsBySource,
  parseStamp,
  RATE,
  resolveSegmentIdentities,
  samples,
  shortStamp,
  stamp,
  suggestions,
  trackSeams,
  updateCut,
  validCuts,
  wav,
  wavFromTracks,
  type Track,
} from '../src/desktop/review-audio';
function track(n: number, value: number, peaks: number[]): Track {
  return {name:'lesson',hash:'test',pcm:new Int16Array(n*RATE).fill(value),peaks};
}
test('a cut can exclude a break, but cannot overlap, erase a class, or exceed the source', () => {
  for (const [end,start,ok] of [[5,5,true],[5,8,true],[8,5,false],[0,8,false],[5,10,false]] as const)
    assert.equal(validCuts([{end,start}],10),ok);
  assert.equal(validCuts([{end:1,start:3},{end:2,start:4}],10),false);
  assert.equal(stamp(parseStamp('01:02:03')),'01:02:03');
  assert.ok(isNaN(parseStamp('00:61:00')));
});
test('insertCut, updateCut, lessonRanges, and formatDuration enforce clean split state', () => {
  assert.equal(maxCutSecond(22), 21);
  assert.equal(maxCutSecond(22.6), 22);
  assert.equal(formatDuration(9), '9 秒');
  assert.equal(formatDuration(120), '2 分钟');
  assert.equal(formatDuration(192), '3 分 12 秒');
  assert.equal(formatDuration(3900), '1 小时 05 分');

  const first = insertCut([], 11, 22);
  assert.ok('cuts' in first);
  assert.deepEqual(first.cuts, [{ end: 11, start: 11 }]);

  // 不能重复切在已有分界或起止点
  assert.ok('error' in insertCut(first.cuts, 11, 22));
  assert.ok('error' in insertCut(first.cuts, 0, 22));
  assert.ok('error' in insertCut(first.cuts, 22, 22));

  // 微调为带课间，且禁止倒挂
  const withBreak = updateCut(first.cuts, 0, { end: 9, start: 12 }, 22);
  assert.ok('cuts' in withBreak);
  assert.ok('error' in updateCut(first.cuts, 0, { end: 12, start: 9 }, 22));
  // 不能在课间内部新增分界
  assert.ok('error' in insertCut(withBreak.cuts, 10, 22));

  // 多处分界保持排序与重叠拦截
  const second = insertCut(withBreak.cuts, 18, 22);
  assert.ok('cuts' in second);
  assert.equal(second.cuts.length, 2);
  assert.ok('error' in updateCut(second.cuts, 1, { end: 11, start: 18 }, 22));

  const ranges = lessonRanges(withBreak.cuts, 22);
  assert.deepEqual(ranges, [
    { index: 0, from: 0, to: 9, breakAfter: { from: 9, to: 12 } },
    { index: 1, from: 12, to: 22, breakAfter: undefined },
  ]);
});
test('v3 helpers: flexible timestamps, seams, quiet break detection, ticks, and filenames', () => {
  assert.equal(parseStamp('45:00'), 2700);
  assert.equal(parseStamp('1:02:03'), 3723);
  assert.ok(isNaN(parseStamp('45:60')));
  assert.equal(shortStamp(11, 22), '00:11');
  assert.equal(shortStamp(3605, 7200), '01:00:05');

  const t1 = track(11, 0, [...Array(36).fill(0.1), ...Array(8).fill(0)]);
  const t2 = track(11, 0, [...Array(4).fill(0), ...Array(40).fill(0.1)]);
  assert.deepEqual(trackSeams([t1, t2]), [11]);
  const peaks = concatPeaks([t1, t2]);
  assert.equal(peaks.length, 88);
  assert.deepEqual(detectQuietBreak(peaks, 11, 1, 21), { end: 9, start: 12 });
  assert.equal(detectQuietBreak(new Float32Array(40).fill(0.2), 5, 1, 9), null);

  assert.deepEqual(buildTimeTicks(7200), [0, 1800, 3600, 5400, 7200]);
  assert.equal(buildExportFileName('2026-12-06', 0, '阅读精讲', '14:00'), '2026-12-06_第1节_14-00_阅读精讲.wav');
  assert.equal(buildExportFileName('2026-12-06', 1, '阅读精讲', '14:00'), '2026-12-06_第2节_14-00_阅读精讲.wav');
  assert.equal(buildExportFileName('2026-12-06', 0, '第 1 节'), '2026-12-06_第1节.wav');

  // 零中间拷贝 wavFromTracks 与 wav(samples(...)) 逐字节一致
  const audio = [track(2, 100, []), track(2, -200, [])];
  assert.deepEqual(wavFromTracks(audio, 1.5, 3.25), wav(samples(audio, 1.5, 3.25)));

  // 1) 补读排在前面的 A（11 秒）后，自动补齐 A/B 接头 11，且原 B/C 分界平移为 00:20–00:23
  const prepended = migrateCutsBySource(
    [{ end: 9, start: 12 }],
    [{ id: 'B', start: 0, end: 11 }, { id: 'C', start: 11, end: 22 }],
    [{ id: 'A', start: 0, end: 11 }, { id: 'B', start: 11, end: 22 }, { id: 'C', start: 22, end: 33 }],
    33,
  );
  assert.deepEqual(prepended, [{ end: 11, start: 11 }, { end: 20, start: 23 }]);

  // 2) 先有 A、C（课间 00:09–00:12），补读中间的 B 后，绝不把整节 B（11–22）吞进课间，且三节样本首尾归属精确！
  const insertedMiddle = migrateCutsBySource(
    [{ end: 9, start: 12 }],
    [{ id: 'A', start: 0, end: 11 }, { id: 'C', start: 11, end: 22 }],
    [{ id: 'A', start: 0, end: 11 }, { id: 'B', start: 11, end: 22 }, { id: 'C', start: 22, end: 33 }],
    33,
  );
  assert.deepEqual(insertedMiddle, [{ end: 9, start: 11 }, { end: 22, start: 23 }]);
  const abcTracks = [track(11, 100, []), track(11, 200, []), track(11, 300, [])];
  const abcRanges = lessonRanges(insertedMiddle, 33);
  const segA = samples(abcTracks, abcRanges[0].from, abcRanges[0].to);
  const segB = samples(abcTracks, abcRanges[1].from, abcRanges[1].to);
  const segC = samples(abcTracks, abcRanges[2].from, abcRanges[2].to);
  assert.equal(segA[0], 100); assert.equal(segA[segA.length - 1], 100);
  assert.equal(segB[0], 200); assert.equal(segB[segB.length - 1], 200);
  assert.equal(segC[0], 300); assert.equal(segC[segC.length - 1], 300);

  // 3) 旧切点在 00:10、新 A/B 接缝在 00:11 时，接缝 00:11 绝不被 ±1s 吞掉，B 首尾样本全为 B！
  const nearSeam = migrateCutsBySource(
    [{ end: 10, start: 10 }],
    [{ id: 'A', start: 0, end: 11 }, { id: 'C', start: 11, end: 22 }],
    [{ id: 'A', start: 0, end: 11 }, { id: 'B', start: 11, end: 22 }, { id: 'C', start: 22, end: 33 }],
    33,
  );
  assert.deepEqual(nearSeam, [{ end: 10, start: 10 }, { end: 11, start: 11 }, { end: 22, start: 22 }]);
  const nearRanges = lessonRanges(nearSeam, 33);
  const bOnly = samples(abcTracks, nearRanges[2].from, nearRanges[2].to);
  assert.equal(bOnly[0], 200);
  assert.equal(bOnly[bOnly.length - 1], 200);
});
test('resolveSegmentIdentities: sub-segment disambiguation and strict half-open schedule matching', () => {
  const t14 = Date.parse('2026-12-06T14:00:00Z');
  const t15 = Date.parse('2026-12-06T15:00:00Z');
  const t1510 = Date.parse('2026-12-06T15:10:00Z');
  const t1610 = Date.parse('2026-12-06T16:10:00Z');
  const t16 = Date.parse('2026-12-06T16:00:00Z');

  // 1) 同课再切分：同一条音轨切成两段，标题自动编号并按分钟偏移开课时刻
  const multi = resolveSegmentIdentities(
    [{ from: 0, to: 1800 }, { from: 1800, to: 3600 }, { from: 3600, to: 7200 }],
    {
      trackMetas: [
        { lessonId: 'c1', title: '阅读精讲', startClock: '14:00', date: '2026-12-06', durationSec: 3600 },
        { lessonId: 'c2', title: '写作讲评', startClock: '15:10', date: '2026-12-06', durationSec: 3600 },
      ],
      isLocal: false,
      total: 7200,
      fallbackDate: '2026-12-06',
      allLessons: [],
      dayCourses: [],
    },
  );
  assert.equal(multi[0].label, '14:00 · 阅读精讲（1）');
  assert.equal(multi[1].label, '14:30 · 阅读精讲（2）');
  assert.equal(multi[2].label, '15:10 · 写作讲评');

  // 2) 只读到后一节（正常时长）：直接采用该来源课程 ID，绝不套用前一节
  const onlySecond = resolveSegmentIdentities(
    [{ from: 0, to: 1800 }],
    {
      trackMetas: [{ lessonId: 'c2', title: '写作讲评', startClock: '15:10', date: '2026-12-06', durationSec: 1800 }],
      isLocal: false,
      total: 1800,
      fallbackDate: '2026-12-06',
      allLessons: [
        { id: 'c1', title: '阅读精讲', start: '14:00', date: '2026-12-06', startAt: t14, endAt: t15 },
        { id: 'c2', title: '写作讲评', start: '15:10', date: '2026-12-06', startAt: t1510, endAt: t1610 },
      ],
      dayCourses: [
        { id: 'c1', title: '阅读精讲', start: '14:00', date: '2026-12-06', startAt: t14, endAt: t15 },
        { id: 'c2', title: '写作讲评', start: '15:10', date: '2026-12-06', startAt: t1510, endAt: t1610 },
      ],
    },
  );
  assert.equal(onlySecond[0].label, '15:10 · 写作讲评');

  // 3) 长单源跨连堂：落在 15:00-15:10 课间时不外扩 ±10 分钟，退回通用节号；相邻 15:00 交接点用半开区间命中后一节
  const longWithBreak = resolveSegmentIdentities(
    [{ from: 0, to: 3500 }, { from: 3600, to: 4200 }, { from: 4300, to: 7200 }],
    {
      trackMetas: [{ lessonId: 'c1', title: '阅读精讲', startClock: '14:00', date: '2026-12-06', durationSec: 7800 }],
      isLocal: false,
      total: 7800,
      fallbackDate: '2026-12-06',
      allLessons: [
        { id: 'c1', title: '阅读精讲', start: '14:00', date: '2026-12-06', startAt: t14, endAt: t15 },
        { id: 'c2', title: '写作讲评', start: '15:10', date: '2026-12-06', startAt: t1510, endAt: t1610 },
      ],
      dayCourses: [
        { id: 'c1', title: '阅读精讲', start: '14:00', date: '2026-12-06', startAt: t14, endAt: t15 },
        { id: 'c2', title: '写作讲评', start: '15:10', date: '2026-12-06', startAt: t1510, endAt: t1610 },
      ],
    },
  );
  assert.equal(longWithBreak[0].label, '14:00 · 阅读精讲');
  assert.equal(longWithBreak[1].label, '第 2 节'); // 15:05 落在课间，不误标为阅读或写作
  assert.equal(longWithBreak[2].label, '15:10 · 写作讲评');

  const adjacentBoundary = resolveSegmentIdentities(
    [{ from: 3590, to: 3610 }], // 中点正好在 3600s = 15:00:00
    {
      trackMetas: [{ lessonId: 'c1', title: '阅读精讲', startClock: '14:00', date: '2026-12-06', durationSec: 7200 }],
      isLocal: false,
      total: 7200,
      fallbackDate: '2026-12-06',
      allLessons: [
        { id: 'c1', title: '阅读精讲', start: '14:00', date: '2026-12-06', startAt: t14, endAt: t15 },
        { id: 'c2', title: '写作讲评', start: '15:00', date: '2026-12-06', startAt: t15, endAt: t16 },
      ],
      dayCourses: [
        { id: 'c1', title: '阅读精讲', start: '14:00', date: '2026-12-06', startAt: t14, endAt: t15 },
        { id: 'c2', title: '写作讲评', start: '15:00', date: '2026-12-06', startAt: t15, endAt: t16 },
      ],
    },
  );
  assert.equal(adjacentBoundary[0].label, '15:00 · 写作讲评');
});
test('candidates use measured quiet between audible regions plus the source boundary', () => {
  assert.deepEqual(suggestions([track(5,0,[.1,...Array(12).fill(0),.2]),track(3,100,[])]).map(s=>s.at),[3,5]);
  assert.deepEqual(suggestions([track(5,0,Array(20).fill(0))]),[]);
});
test('WAV export preserves exact PCM across source joins and excludes the break', () => {
  const audio = [track(2,100,[]),track(2,-200,[])];
  const join=samples(audio,1.5,2.25);
  assert.equal(join.length,RATE*.75); assert.equal(join[RATE*.5-1],100); assert.equal(join[RATE*.5],-200);
  const output=wav(samples(audio,2.5,4)), view=new DataView(output.buffer);
  assert.equal(view.getUint32(24,true),RATE); assert.equal(view.getUint32(40,true),RATE*1.5*2);
  assert.equal(view.getInt16(44,true),-200);
});

test('fractional seams preserve every sample across suggestions, recovery and WAV export', () => {
  const lengths = [183217, 163013, 176007];
  const tracks = lengths.map((n, i) => ({ ...track(0, 0, []), pcm: new Int16Array(n).fill(i + 1) }));
  const [a, b, c] = lengths;
  const total = (a + b + c) / RATE;
  const seams = trackSeams(tracks);
  assert.deepEqual(suggestions(tracks).map(h => h.at), seams);
  assert.deepEqual(insertCut([], seams[0], total), { cuts: [{ end: a / RATE, start: a / RATE }], index: 0 });
  const recovered = migrateCutsBySource([{ end: a / RATE, start: a / RATE }],
    [{id:'A', start:0, end:a/RATE}, {id:'C', start:a/RATE, end:(a+c)/RATE}],
    [{id:'A', start:0, end:a/RATE}, {id:'B', start:a/RATE, end:(a+b)/RATE}, {id:'C', start:(a+b)/RATE, end:total}], total);
  assert.deepEqual(recovered, seams.map(at => ({end:at, start:at})));
  for (const {index, from, to} of lessonRanges(recovered, total)) {
    assert.deepEqual(wavFromTracks(tracks, from, to), wav(tracks[index].pcm));
  }
});
