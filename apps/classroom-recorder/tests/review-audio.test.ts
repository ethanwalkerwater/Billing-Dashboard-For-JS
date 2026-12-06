import test from 'node:test';
import assert from 'node:assert/strict';
import {parseStamp, RATE, samples, stamp, suggestions, validCuts, wav, type Track} from '../src/desktop/review-audio';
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
