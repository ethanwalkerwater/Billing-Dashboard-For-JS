import test from 'node:test';
import assert from 'node:assert/strict';
import {main} from '../functions/classroom-api/index';

test('original audio requires the owner, complete manifest and live retention', async t => {
  process.env.CLOUDBASE_ENV_ID = 'offline-fixture';
  process.env.CLOUDBASE_API_KEY = 'offline-fixture';
  const finish = {segments:[{seq:1,sha256:'first'},{seq:2,sha256:'last'}]};
  let row: Record<string,unknown> = {kind:'lesson', stage:'done', startAt:Date.now(), finish, mergedFileId:'recA/merged.mp3'};
  let rows: Record<string,unknown>[] = [row], parts = [{seq:1,fileId:'recA/1',sha256:'first'},{seq:2,fileId:'recA/2',sha256:'last'}];
  let signed: string[] = [];
  let chunkSizes=[100, 300];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const u = new URL(input);
    let data: unknown;
    if (u.pathname.endsWith('classroom_sessions')) data = [{openId:'teacher-A'}];
    else if (u.pathname.endsWith('classroom_lessons')) {
      assert.equal(u.searchParams.get('teacherOpenId'),'eq.teacher-A'); assert.equal(u.searchParams.get('_id'),'eq.recA'); data = rows;
    } else if (u.pathname.endsWith('classroom_segments')) data = parts;
    else if (init?.method === 'HEAD') return new Response(null,{headers:{'content-length':'1000'}});
    else if (u.pathname.includes('/object/list/')) {
      const {prefix}=JSON.parse(String(init?.body));
      data={objects:chunkSizes.map((size,n)=>({name:prefix + String(n).padStart(3,'0')+'.mp3', metadata:{size}}))};
    }
    else if (u.pathname.includes('/object/sign/')) { signed.push(u.pathname); data={fullSignedURL:'https://offline.invalid/'+u.pathname.split('/').at(-1)}; }
    else throw Error('unexpected request');
    return Response.json(data);
  });
  const route = async (headers: Record<string,string> = {authorization:'Bearer fixture'}) => {
    const r = await main({httpMethod:'GET',path:'/lessons/recA/review-audio',headers});
    assert.ok('statusCode' in r); return r;
  };
  assert.equal((await route({})).statusCode,401);
  rows=[]; assert.equal((await route()).statusCode,404);
  rows=[row]; row.audioDeletedAt=Date.now(); assert.equal((await route()).statusCode,410);
  row.audioDeletedAt=null; row.gapMinutes=1; assert.equal((await route()).statusCode,409);
  row.gapMinutes=0; row.finish=null; assert.equal((await route()).statusCode,409);
  assert.deepEqual(signed,[]);
  row.finish=finish; assert.equal((await route()).statusCode,200); assert.equal(signed.length,1);
  signed=[]; row.mergedFileId=null;
  const split=await route(); assert.equal(split.statusCode,200); assert.deepEqual(JSON.parse(split.body!).urls,['https://offline.invalid/1','https://offline.invalid/2']);
  parts=parts.slice(0,1); assert.equal((await route()).statusCode,409);
  row.finish={parts:[{n:1,bytes:300},{n:0,bytes:100}]};
  assert.deepEqual(JSON.parse((await route()).body!).urls,['https://offline.invalid/000.mp3','https://offline.invalid/001.mp3']);
  chunkSizes=[100]; assert.equal((await route()).statusCode,409);
  row.finish={audio:{bytes:1000}}; row.finalUploadAt=Date.now();
  assert.equal((await route()).statusCode,200);
});
