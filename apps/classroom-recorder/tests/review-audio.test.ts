import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatDuration,
  insertCut,
  lessonRanges,
  maxCutSecond,
  parseStamp,
  RATE,
  samples,
  stamp,
  suggestions,
  updateCut,
  validCuts,
  wav,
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
