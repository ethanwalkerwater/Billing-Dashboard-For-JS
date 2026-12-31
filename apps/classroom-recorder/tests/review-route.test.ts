import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {main} from '../functions/classroom-api/index';

test('original audio requires the owner, complete manifest and live retention', async t => {
  process.env.CLOUDBASE_ENV_ID = 'offline-fixture';
  process.env.CLOUDBASE_API_KEY = 'offline-fixture';
  Object.assign(process.env, {FEISHU_APP_ID:'a', FEISHU_APP_SECRET:'s', SCHEDULE_APP_TOKEN:'schedule', SCHEDULE_TABLE_ID:'table'});
  const finish = {segments:[{seq:1,sha256:'first'},{seq:2,sha256:'last'}]};
  let row: Record<string,unknown> = {_id:'recA', teacherOpenId:'teacher-A', studentIds:['recStudent'], kind:'lesson', stage:'done', startAt:Date.now(), finish, mergedFileId:'recA/merged.mp3'};
  let teachers: unknown = ['甲'], listed: string[] = [];
  let rows: Record<string,unknown>[] = [row], parts = [{seq:1,fileId:'recA/1',sha256:'first'},{seq:2,fileId:'recA/2',sha256:'last'}];
  let signed: string[] = [];
  let chunkSizes=[100, 300];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const u = new URL(input);
    let data: unknown;
    if (u.pathname.endsWith('classroom_sessions')) data = [{openId:'teacher-A', scheduleName:'甲'}];
    else if (u.pathname.endsWith('classroom_lessons')) {
      assert.equal(u.searchParams.get('_id'),'eq.recA'); data = rows;
    } else if (u.pathname.endsWith('classroom_segments')) data = parts;
    else if (u.pathname.endsWith('tenant_access_token/internal')) data = {code:0, tenant_access_token:'t', expire:7200};
    else if (u.pathname.endsWith('/records/recA')) data = {code:0, data:{record:{record_id:'recA', fields:{老师:teachers,上课时间:Date.now(),学生:[{record_ids:['recStudent'],table_id:'tblStudent',text:'示例学员-0001',text_arr:['示例学员-0001'],type:'text'}]}}}};
    else if (init?.method === 'HEAD') return new Response(null,{headers:{'content-length':'1000'}});
    else if (u.pathname.includes('/object/list/')) {
      const {prefix}=JSON.parse(String(init?.body)); listed.push(prefix);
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
  // 别的老师录的：课表上没有我（单老师、空、旧字符串）就不给；合上的课有我就给同一份，块从录课老师的目录读
  row.teacherOpenId='teacher-B';
  for (const t of [['乙'], null, '乙']) { teachers=t; assert.equal((await route()).statusCode,404); }
  teachers=['乙','甲']; chunkSizes=[100, 300]; listed=[]; row.finish={parts:[{n:0,bytes:100},{n:1,bytes:300}]};
  assert.equal((await route()).statusCode,200);
  assert.ok(listed.every(p => p.startsWith('recA/p-' + createHash('sha256').update('teacher-B|-').digest('hex').slice(0, 16))), '读录课老师的块');
});
