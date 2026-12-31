import test, { type TestContext } from "node:test";
import { processReview } from "../functions/classroom-api/review/jobs.cjs";
import { issueSession } from "../functions/classroom-api/session";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CommonClient } from "tencentcloud-sdk-nodejs-common/tencentcloud/common";
import { createServer, request, type RequestOptions } from "node:http";
import https from "node:https";
import { once } from "node:events";
import { asr } from "tencentcloud-sdk-nodejs-asr";
import * as L from "../src/server/logic";
import { main, sha256, expireAudio, sendNotice, feishu } from "../functions/classroom-api/index";
import * as manual from "../functions/classroom-api/manual-upload";

const id = "recExample",
  uid = "mu_" + "a".repeat(22);
const key = id + "/manual-" + uid + ".mp3";
const now = Date.now(),
  start = now - 3600000;
const me = "ou_example01",
  other = "ou_example02";
const row = [id, start, now, ["recStudent"], "示例学生", "英语", "示例老师", "", "", "", "0", ["示例老师", "合课老师"]];
const lesson = {
  teacherName: "示例老师",
  student: "示例学生",
  course: "英语",
  startAt: start,
  endAt: now,
  location: "",
  owner: "示例老师",
  teachers: ["示例老师"],
};
const bytes = Buffer.from([0xff, 0xfb, 0x90, 0]);
const input = {
  expectedStudentIds: ["recStudent"],
  expectedStudent: lesson.student,
  expectedGeneration: 1,
  fileName: "sample.mp3",
  sizeBytes: bytes.length,
  mimeType: "",
  clientDurationSec: null,
  baseVersion: 0,
  head64Hash: sha256(bytes),
  isReplace: false,
  takeoverApp: false,
};
const upload = {
  generation: 1,
  ...input,
  studentIds: ["recStudent"],
  lesson,
  uploadId: uid,
  lessonId: id,
  actorOpenId: me,
  teacherOpenId: me,
  actorName: "示例老师",
  objectKey: key,
  createdAt: now,
  updatedAt: now,
  expiresAt: now + 1800000,
  attempts: 0,
  lockedUntil: 0,
  status: "signing",
  uploadMode: "put",
  ext: "mp3",
};

test("白名单只允许同课原音，指纹使用实际编辑内容，超过 3 小时按 4 万字切", () => {
  assert.ok(L.isValidLessonAudioKey(id, key));
  for (const k of [key + ".exe", key.replace(id, "recOther"), id + "/../merged.mp3", id + "/manual-bad.mp3"])
    assert.ok(!L.isValidLessonAudioKey(id, k));
  assert.equal(L.computeEditHash({ transcript: "文", editedSummary: "改", report: { x: 2 } }), sha256('文|改|{"x":2}'));
  const text = "字".repeat(40_001);
  assert.equal(L.splitTranscriptForArchive(text, 10800).length, 1);
  assert.deepEqual(
    L.splitTranscriptForArchive(text, 10801).map((c) => c.length),
    [20001, 20000]
  );
});

test("本地 PostgreSQL 全迁移、并发互斥、分页计数、发布、撤回、软移除、过期、权限及逆迁移", async (t) => {
  if (process.getuid?.() === 0 || !/\b(1[6-9]|2\d)\./.test(spawnSync("initdb", ["--version"], { encoding: "utf8" }).stdout ?? "")) {
    t.skip("本机无可用的 PostgreSQL 16+ 非 root 实例工具");
    return;
  }
  const dir = mkdtempSync("/tmp/lesson-pg-"),
    db = dir + "/db";
  const env = { PATH: process.env.PATH, LC_ALL: "C", PGCLIENTENCODING: "UTF8" };
  const run = (cmd: string, args: string[], sql?: string) =>
    execFileSync(cmd, args, { env, input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const sql = (s: string) => run("psql", ["-XAtq", "-v", "ON_ERROR_STOP=1", "-h", dir, "-d", "postgres"], "set client_min_messages=warning; " + s);
  const json = (q: string) => JSON.parse(sql("select " + q));
  try {
    run("initdb", ["-D", db, "-A", "trust", "-E", "UTF8", "--locale=C"]);
    run("pg_ctl", ["-D", db, "-o", "-c listen_addresses='' -k " + dir, "-l", dir + "/log", "start"]);
    const path = fileURLToPath(new URL("../migrations/", import.meta.url));
    const files = readdirSync(path)
      .filter((f) => f.endsWith(".sql") && f <= "202612290001_classroom_manual_upload.sql")
      .sort()
      .map((f) => readFileSync(path + f, "utf8"));
    const migration = files.at(-1)!;
    sql(
      "create role anon; create role authenticated; create role service_role bypassrls; create schema storage; create table storage.buckets(id text primary key,name text,public boolean);\n" +
        files.join("\n")
    );
    sql(migration);
    const reportMigration = readFileSync(path + "202612300001_classroom_report_run.sql", "utf8");
    const oldDraft = (key:string,stage:string) => `insert into classroom_lessons
      ("_id","teacherOpenId","teacherName","startAt","endAt",stage,"createdAt","updatedAt",kind,summary,report)
      values ('${key}','x','t',0,1,'${stage}',0,0,'lesson','已发布总结','{"draft":true}')`;
    sql(oldDraft("recEarly","summarizing"));
    sql(oldDraft("recFailed","failed"));
    sql(oldDraft("recOnlyText","failed"));
    sql(oldDraft("recNotice","failed"));
    sql("update classroom_lessons set report=null where \"_id\" in ('recOnlyText','recNotice')");
    sql("update classroom_lessons set notify='{}' where \"_id\"='recNotice'");
    sql(reportMigration);
    sql(oldDraft("recUnchecked","summarizing"));
    sql(reportMigration);
    assert.equal(sql(`select string_agg("_id",',' order by "_id") from classroom_lessons where "summaryChecked"`),"recEarly,recFailed,recNotice");
    sql("delete from classroom_lessons where \"_id\" in ('recEarly','recFailed','recUnchecked','recOnlyText','recNotice')");

    sql(`insert into classroom_lessons ("_id","teacherOpenId","teacherName","startAt","endAt",stage,"createdAt","updatedAt")
      values ('recGuard','x','t',0,1,'done',0,0);
      update classroom_lessons set "editedSummary"='手改稿',"summaryChecked"=true,"reportRun"='{}' where "_id"='recGuard';
      update classroom_lessons set "updatedAt"=2 where "_id"='recGuard';`);
    assert.equal(sql(`update classroom_lessons set report='{}' where "_id"='recGuard' and "contentRevision"=0 returning 1`), "");
    assert.equal(sql(`select "contentRevision","editedSummary" from classroom_lessons where "_id"='recGuard'`), "1|手改稿");
    sql(`update classroom_lessons set transcript='新转写' where "_id"='recGuard'`);
    assert.equal(sql(`select "contentRevision","reportRun" is null,"summaryChecked" from classroom_lessons where "_id"='recGuard'`), "2|t|f");
    sql(`delete from classroom_lessons where "_id"='recGuard'`);
    assert.equal(
      sql(
        "select has_table_privilege('anon','classroom_manual_uploads','select'),has_function_privilege('authenticated','public.manual_busy(text)','execute'),has_function_privilege('service_role','public.manual_busy(text)','execute')"
      ),
      "f|f|t"
    );
    const rows = [
      row,
      ["recFuture", now + 1, ...row.slice(2)],
      ["recOld", now - 31 * L.DAY, ...row.slice(2)],
      ["recCancel", ...row.slice(1, 9), "取消", 0],
      ["recMeeting", ...row.slice(1, 5), "会议", ...row.slice(6)],
    ];
    sql(
      "insert into wb_cache values('m:'||to_char(to_timestamp(" +
        start +
        "/1000) at time zone 'Asia/Shanghai','YYYY-MM'),'" +
        JSON.stringify({ rows }) +
        "'," +
        now +
        ")"
    );
    const page = (query = {}, owner = "'" + me + "'", name = "合课老师") =>
      json("admin_lessons_page(" + now + "," + owner + ",'" + name + "','" + JSON.stringify(query) + "')");
    assert.equal(page().lessons.length, 1);
    assert.equal(json("admin_lessons_page(" + now + ",'" + me + "','合课老师','{}',null,true)")[0].teacherOpenId, me);
    assert.equal(json("admin_lessons_page(" + now + ",null,null,'{}','" + id + "')").lessons[0]._id, id);
    assert.deepEqual(page().page.counts, { needsUpload: 1, unrecorded: 1 });
    assert.equal(page({}, "null").lessons.length, 0);
    const monthOf = (time: number) => new Date(time + 8 * 3600000).toISOString().slice(0, 7);
    const cacheMonth = monthOf(start);
    const otherMonth = monthOf(now + 32 * L.DAY);
    for (const latest of [[...row.slice(0, 9), "取消"], [id, now + 32 * L.DAY, ...row.slice(2)]]) {
      sql(`insert into wb_cache values('m:${otherMonth}','${JSON.stringify({ rows: [latest] })}',${now + 1})`);
      assert.equal(page().lessons.length, 0);
      sql(`delete from wb_cache where key='m:${otherMonth}'`);
    }
    assert.equal(page({ stage: "needs-upload" }, "null").lessons.length, 1);
    assert.equal(page({}, "'" + other + "'", "其他老师").lessons.length, 0);
    for (const q of [{ tryable: true }, { stage: "done" }, { kind: "meeting" }]) assert.equal(page(q).lessons.length, 0);
    const race = await Promise.all(
      ["x", "y"].map(async (c) => {
        const uploadId = "mu_" + c.repeat(22);
        const u = { ...upload, lessonId: "recRace", uploadId, objectKey: "recRace/manual-" + uploadId + ".mp3" };
        const stmt = "select create_manual_upload('recRace','" + JSON.stringify(u) + "')";
        const result = await promisify(execFile)("psql", ["-XAtq", "-h", dir, "-d", "postgres", "-c", stmt], { env });
        return JSON.parse(result.stdout);
      })
    );
    assert.equal(race.filter((r) => r.ok).length, 1);
    assert.equal(race.filter((r) => r.error === "UPLOAD_BUSY").length, 1);
    assert.equal(sql("select count(*) from classroom_manual_uploads where \"lessonId\"='recRace'"), "1");
    assert.throws(
      () =>
        sql(
          'insert into classroom_lessons ("_id","teacherOpenId","teacherName","startAt","endAt",stage,"createdAt","updatedAt") values (\'recRace\',\'x\',\'t\',0,1,\'recording\',0,1)'
        ),
      /UPLOAD_BUSY/
    );
    const create = (u: typeof upload) => json("create_manual_upload('" + id + "','" + JSON.stringify(u) + "')");
    const publish = (letter: string, base: number, replace: boolean) => {
      const uploadId = "mu_" + letter.repeat(22);
      const u = { ...upload, generation: Number(sql('select generation from classroom_lessons') || 1), uploadId, objectKey: id + "/manual-" + uploadId + ".mp3", baseVersion: base, isReplace: replace };
      assert.ok(create(u).ok);
      assert.equal(create(u).error, "UPLOAD_BUSY");
      assert.equal(sql("select manual_desktop_guard('" + id + "')"), "UPLOAD_BUSY");
      assert.equal(page().lessons[0].activeManualUpload.uploadId, uploadId);
      if (!replace) {
        sql(`update wb_cache set data=jsonb_set(data,'{rows,0,3}','["recAnother"]')`);
        const conflict = page().lessons[0];
        assert.deepEqual([conflict.studentIds, conflict.activeManualUpload, conflict.uploadConflict], [["recAnother"], null, true]);
        assert.doesNotMatch(JSON.stringify(conflict), /mu_|sample.mp3/);
        sql(`update wb_cache set data=jsonb_set(data,'{rows,0,3}','["recStudent"]')`);
      }
      if (!base) {
        for (const [status, stage] of [["transcribing", "processing"], ["summarizing", "processing"], ["failed", "failed"]]) {
          sql(`update classroom_manual_uploads set status='${status}' where "uploadId"='${uploadId}'`);
          assert.equal(page({ stage }).lessons[0]._id, id);
          assert.equal(page({ stage, teacherOpenId: me, scheduleName: "示例老师" }, "null").lessons[0]._id, id);
        }
        sql(`update classroom_manual_uploads set status='signing' where "uploadId"='${uploadId}'`);
      }
      assert.ok(json("manual_transition('" + id + "','" + uploadId + "',null,'uploaded','" + JSON.stringify({ lesson, studentIds: u.studentIds }) + "')").ok);
      if (!base) {
        sql(`update classroom_manual_uploads set "expiresAt"=1 where "uploadId"='${uploadId}'; select manual_expire_uploads(${now})`);
        assert.equal(sql(`select status from classroom_manual_uploads where "uploadId"='${uploadId}'`), "uploaded");
      }
      sql(
        "update classroom_manual_uploads set status='summarizing', \"leaseOwner\"='lease',transcript='" +
          letter +
          "',summary='ok',report='{}',archive='{}',\"audioSec\"=3600 where status='uploaded'"
      );
      if (letter === "c") {
        for (const ids of ["null", "'[]'", "'[\"recOther\"]'"]) {
          sql(`update classroom_lessons set "studentIds"=${ids}`);
          assert.equal(json(`publish_manual_upload('${id}','${uploadId}','lease','bad',1,null,null)`).error, "STUDENT_CHANGED");
          assert.equal(sql('select transcript,"reportToken" from classroom_lessons'), "b|" + "b".repeat(32));
          assert.equal(sql("select count(*) from classroom_lesson_versions"), "0");
        }
        sql(`update classroom_lessons set "studentIds"='["recStudent"]'`);
      }
      sql(`update classroom_manual_uploads set "asrTaskId"=${base + 100} where "uploadId"='${uploadId}'`);
      const r = json("publish_manual_upload('" + id + "','" + uploadId + "','lease','" + letter.repeat(32) + "',1,null,null)");
      assert.equal(r.audioVersion, base + 1);
      assert.equal(sql(`select "lastPublishIsReplace" from classroom_lessons where "_id"='${id}'`), replace ? "t" : "f");
      assert.throws(() => sql(`update classroom_manual_uploads set "asrTaskId"=${base + 100} where "lessonId"='recRace'`), /BAD_TASK/);
      assert.equal(sql("select count(*) from classroom_manual_uploads where status='published' and transcript is not null"), "0");
    };
    const hash = (text: string) => sha256(text + "||{}");
    const rollback = (letter: string, version: number, target: number, slot = "original") =>
      json(`rollback_lesson_version('${id}','${slot}','${hash(letter)}','{}',${version},${target})`);
    const remove = (letter: string, version: number) => json(`remove_manual_upload('${id}','${hash(letter)}','{}',${version})`);
    const reverse = migration.split("/*\n").at(-1)!.split("*/")[0];
    const concurrentSql = (stmt: string) => promisify(execFile)("psql",
      ["-XAtq", "-v", "ON_ERROR_STOP=1", "-h", dir, "-d", "postgres", "-c", stmt], { env });
    // 真实 worker 领取后切版，迟到的作废请求必须只匹配旧任务和旧租约。
    const interleave = async (change: () => void, current: string, running = false) => {
      const generation = sql('select generation from classroom_lessons');
      const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        const { pathname, searchParams: q } = new URL(url);
        const body = JSON.parse(String(init.body));
        if (pathname.endsWith("/rpc/claim_classroom_review")) {
          assert.equal(body.p_id, id);
          const doc = json(`claim_classroom_review('${id}',${body.p_version},'${body.p_lease}')`);
          assert.ok(doc.source_hash);
          change();
          if (running) assert.ok(json(`claim_classroom_review('${id}',2,gen_random_uuid())`));
          return Response.json({ ...doc, transcript: "指纹失配" });
        }
        assert.equal(init.method, "PATCH");
        assert.equal(body.status, "superseded");
        const value = (field: string) => {
          assert.match(q.get(field) ?? "", /^eq\./);
          return q.get(field)!.slice(3);
        };
        assert.equal(value("lesson_id"), id);
        assert.equal(value("status"), "running");
        assert.equal(value("lesson_generation"), generation);
        const touched = sql(`update classroom_content_reviews set status='superseded',lease=null
          where lesson_id='${id}' and version=${value("version")} and source_hash='${value("source_hash")}'
          and status='running' and lease='${value("lease")}' returning lesson_id`);
        assert.equal(touched, "");
        return Response.json([]);
      });
      try {
        assert.equal((await processReview(id)).status, "superseded");
        assert.equal(fetch.mock.callCount(), 2);
        assert.equal(sql(`select status from classroom_content_reviews where source_hash='${sha256("2:" + current)}'`), running ? "running" : "pending");
      } finally { fetch.mock.restore(); }
    };
    // 同一笔上传分别接管旧录制、替换有音频但没有链接的 empty 课。只在事务内模拟旧对象。
    for (const stored of ["null", "'[]'"]) {
      for (const current of [[], ["recA"], ["recA", "recB"]])
        assert.equal(sql(`select manual_identity_matches(${stored},'示例学生','${JSON.stringify(current)}','示例学生')`), "f");
    }
    const appRow = `insert into classroom_lessons ("_id","teacherOpenId","teacherName",student,"studentIds","startAt","endAt","createdAt","updatedAt",stage)
      values('${id}','${me}','示例老师','示例学生','["recStudent"]',${start},${now - 2000000},1,1,'recording')`;
    for (const mismatch of [`"studentIds"='["recB"]'`, `"teacherOpenId"='${other}'`, "generation=2"]) {
      const result = sql(`begin;
        select create_manual_upload('${id}','${JSON.stringify(upload)}');
        select manual_transition('${id}','${uid}',null,'failed');
        ${appRow};
        update classroom_manual_uploads set ${mismatch} where "uploadId"='${uid}';
        select admin_lessons_page(${now},'${me}','示例老师');
        select admin_lessons_page(${now},'${me}','示例老师','{"stage":"failed"}');
        update classroom_manual_uploads set status='signing' where "uploadId"='${uid}';
        select admin_lessons_page(${now},'${me}','示例老师');
        rollback`).split("\n").map(line => JSON.parse(line));
      const [, , failed, filtered, busy] = result;
      assert.deepEqual([failed.lessons[0].activeManualUpload, failed.lessons[0].uploadConflict, failed.page.counts.needsUpload], [null, false, 1]);
      assert.deepEqual(filtered.lessons, []);
      assert.deepEqual([busy.lessons[0].activeManualUpload, busy.lessons[0].uploadConflict, busy.page.counts.needsUpload], [null, true, 0]);
      assert.doesNotMatch(JSON.stringify(result), /mu_|sample.mp3/);
    }
    const appObjects = `"partsAt"=1,device='dev1',"finalUploadAt"=1,"earlyAt"=1,
      diar='{"mode":"local","timeline":{"object":"${id}/diar-0123456789abcdef.bin"}}'`;
    const segment = `insert into classroom_segments values('${id}',1,'hash',4,'${id}/00001.mp3')`;
    const dirKey = id + "/p-" + sha256(me + "|dev1").slice(0, 16) + "/";
    const oldKeys = [dirKey, id + "/diar-0123456789abcdef.bin", id + "/step-resume.gz", id + "/merged.mp3", id + "/early.mp3", id + "/00001.mp3"];
    for (const replace of [false, true]) {
      const u = { ...upload, isReplace: replace, takeoverApp: true };
      const result = sql(`begin;
        ${appRow};
        update classroom_lessons set ${appObjects},stage='${replace ? "empty" : "recording"}',"mergedFileId"='${id}/merged.mp3';
        ${segment};
        select create_manual_upload('${id}','${JSON.stringify(u)}');
        update classroom_manual_uploads set status='summarizing',"leaseOwner"='one',transcript='t',summary='s',archive='{}',report='{}',"audioSec"=500
          where "uploadId"='${uid}';
        select publish_manual_upload('${id}','${uid}','one','token',1,null,null);
        select json_build_object('reusedReportToken',"reusedReportToken",'reportToken',"reportToken",'audioSource',"audioSource",
          'keys',(select json_agg("objectKey") from classroom_audio_garbage where "eligibleAt">=${now}+22500000)) from classroom_lessons;
        update classroom_audio_garbage set "eligibleAt"=0;
        select coalesce(json_agg(files),'[]') from manual_garbage_batch() where "lessonId"='${id}';
        rollback;`).split("\n").map(line => JSON.parse(line));
      assert.ok(result[0].ok && result[1].ok);
      assert.equal(result[2].reusedReportToken, false);
      assert.equal(result[2].reportToken, "token");
      assert.doesNotMatch(L.noticeText({ ...lesson, _id: id, ...result[2] }, "https://offline.invalid/"), /链接不变/);
      assert.deepEqual(result[2].keys.sort(), [...oldKeys].sort());
      assert.deepEqual(result[3].flat().sort(), replace ? [] : [...oldKeys].sort());
    }
    publish("a", 0, false);
    assert.throws(() => sql(reverse), /MANUAL_AUDIO_RESTORE_REQUIRED/);
    assert.equal(sql('select "mergedFileId" from classroom_lessons'), key);
    assert.equal(json(`remove_manual_upload('${id}','${hash("a")}','{}')`).error, "BAD_BODY");
    const results = await Promise.all(["网页", "桌面"].map(text => concurrentSql(
      `select save_lesson_summary_guarded('${id}','${text}',1,'${sha256("ok")}',true)`)));
    assert.deepEqual(results.map(r => r.stdout.trim()).sort(), ["f", "t"]);
    assert.equal(sql(`select save_lesson_summary_guarded('${id}','旧请求',0,null,false)`), "f");
    sql('update classroom_lessons set "editedSummary"=null');
    assert.equal(json(`remove_manual_upload('${id}','${hash("a")}','{}',0)`).error, "EDIT_CONFLICT");
    assert.equal(create({ ...upload, baseVersion: 1, isReplace: true, studentIds: ["recOther"] }).error, "STUDENT_CHANGED");
    for (const ids of ["null", "'[]'"]) {
      const result = sql(`begin; update classroom_lessons set "studentIds"=${ids};
        select create_manual_upload('${id}','${JSON.stringify({ ...upload, baseVersion: 1, isReplace: true })}'); rollback`);
      assert.equal(JSON.parse(result).error, "STUDENT_CHANGED");
    }
    const decision = (title: string) => `insert into fupan_decisions(lesson_id,source_hash,version,finding_id,state,result,owner,note,history,snapshot)
      select lesson_id,source_hash,version,'example','closed','dismiss','','${title}','[]','{"title":"${title}"}' from fupan_current_reviews`;
    sql(decision("旧处置"));
    assert.equal(sql("select title from fupan_previous_issues"), "旧处置");
    sql("insert into fupan_notes values('" + id + "','x',gen_random_uuid(),'示例主管','{}','note',false)");
    const merge = `insert into classroom_lessons ("_id",kind,"teacherOpenId","teacherName","startAt","endAt","createdAt","updatedAt",stage,sources,"sourceVersions")
      select 'merged-0123456789abcdef','merged','${me}','示例老师',1,2,1,2,'summarizing','["${id}"]',
        jsonb_build_object("_id",jsonb_build_array("audioVersion","teacherOpenId",student,"studentIds",
          encode(sha256(convert_to(coalesce("editedSummary",summary,''),'UTF8')),'hex'),
          encode(sha256(convert_to(coalesce(transcript,''),'UTF8')),'hex'),kind))
      from classroom_lessons where "_id"='${id}'`;
    await interleave(() => {
      sql(`update classroom_lessons set ${appObjects}; ${segment}`);
      assert.equal(remove("a", 1).stage, "unrecorded");
      const retired = json(`json_agg("objectKey") from classroom_audio_garbage where "lessonId"='${id}' and "eligibleAt">=${now}+22500000`);
      assert.deepEqual(retired.sort(), [...oldKeys, key].sort());
      assert.equal(sql('select count(*) from classroom_segments'), "0");
      assert.throws(() => sql(`update classroom_lessons set stage='recording',"teacherOpenId"='${other}'`), /STUDENT_CHANGED/);
      assert.throws(() => sql(`update classroom_lessons set stage='recording',"studentIds"='["recOther"]'`), /STUDENT_CHANGED/);
      assert.equal(sql("begin; update classroom_lessons set stage='recording' returning generation; rollback"), "2");
      const claim = `select manual_claim_audio('${id}',2,array['${dirKey}','${id}/merged.mp3'])`;
      const ready = `update classroom_audio_garbage set "eligibleAt"=0;
        select count(*) from manual_garbage_batch() where files @> array['${dirKey}','${id}/merged.mp3']`;
      const rebuild = `update classroom_lessons set stage='recording',"mergedFileId"='${id}/merged.mp3',device='dev1',"partsAt"=2`;
      assert.equal(sql(`begin; ${ready}; ${rebuild}; ${claim}; rollback`), "1\nf");
      assert.equal(sql(`begin; ${ready}; ${claim}; ${claim}; rollback`), "1\nt\nf");
      assert.throws(() => sql(`begin; ${ready}; ${claim}; ${rebuild}; rollback`), /UPLOAD_BUSY/);
      assert.equal(sql("select count(*) from fupan_previous_issues"), "0");
      assert.throws(() => sql(merge), /SOURCES_CHANGED/);
      assert.equal(
        sql(
          'select stage,"reportToken" is null,(select count(*) from fupan_notes),(select count(*) from classroom_content_reviews) from classroom_lessons'
        ),
        "removed|t|1|1"
      );
      assert.equal(page().lessons[0].stage, "unrecorded");
      const changed = [id, now - 5 * 3600000, now - 3 * 3600000, ["recNew"], "新学生", "数学", "新老师", "", "", "", 0];
      sql(`update wb_cache set data='${JSON.stringify({ h: "test", rows: [changed, ["recBad", "invalid", "?"], ["recBroken", now, "invalid"]] })}'`);
      const current = page({ stage: "unrecorded" }, "null").lessons[0];
      assert.deepEqual([current.student, current.teacherName, current.course], ["新学生", "新老师", "数学"]);
      const nextId = "mu_" + "k".repeat(22);
      const next = { ...upload, baseVersion: 2, uploadId: nextId, objectKey: id + "/manual-" + nextId + ".mp3",
        teacherOpenId: other, studentIds: ["recNew"], lesson: { ...lesson, teacherName: "新老师", owner: "新老师", student: "新学生" } };
      const reborn = sql(`begin;
        select create_manual_upload('${id}','${JSON.stringify(next)}');
        update classroom_manual_uploads set status='summarizing',"leaseOwner"='lease',transcript='a',summary='s',archive='{}',report='{}',"audioSec"=500
          where "uploadId"='${nextId}';
        select publish_manual_upload('${id}','${nextId}','lease','new-token',1,null,null);
        select generation,"teacherOpenId",student,"reportToken",(select count(*) from fupan_notes),
          (select count(*) from fupan_catalog_notes),(select count(*) from classroom_content_reviews),
          (select lesson_generation from fupan_current_reviews) from classroom_lessons;
        rollback;`);
      assert.equal(reborn.split("\n").at(-1), `2|${other}|新学生|new-token|1|0|2|2`);
      assert.equal(page().lessons.length, 0);
      assert.equal(sql("select count(*) from fupan_catalog_lessons"), "0");
      assert.equal(sql("select count(*) from fupan_missing_days"), "1");
      for (const month of new Set([now, now - 6 * 3600000].map(monthOf))) {
        sql(`insert into wb_cache values('m:${month}','{"h":"test","rows":[]}',${now}) on conflict do nothing`);
      }
      assert.equal(sql(`select * from fupan_teacher_coverage('${other}',array['新老师'],${now - 6 * 3600000},${now})`), "0|1");
      sql(`delete from wb_cache where key<>'m:${cacheMonth}'`);
      sql(`update wb_cache set data='{"rows":{}}'`);
      assert.equal(page().lessons.length, 0);
      sql(`update wb_cache set data='${JSON.stringify({ rows })}'`);
      publish("b", 2, false);
      assert.equal(sql('select generation from classroom_lessons'), "2");
      assert.equal(sql("select count(*) from fupan_catalog_notes"), "0");
      assert.equal(sql("select count(*) from fupan_notes where lesson_generation=1"), "1");
      assert.equal(sql("select lesson_generation from fupan_current_reviews"), "2");
      sql(decision("新处置"));
      assert.equal(sql("select title from fupan_previous_issues"), "新处置");
      assert.equal(sql("select string_agg(note,',' order by lesson_generation) from fupan_decisions"), "旧处置,新处置");
      sql("insert into fupan_supervisors(open_id,name) values('x','示例主管')");
      assert.ok(json(`fupan_add_note('${id}','x','示例主管',gen_random_uuid(),'{}','new',false)`).ok);
      assert.equal(sql("select text from fupan_catalog_notes"), "new");
    }, "b");
    await interleave(() => publish("c", 3, true), "c", true);
    publish("d", 4, true);
    assert.equal(remove("d", 5).error, "NOT_REMOVABLE");
    assert.equal(rollback("x", 5, 3).error, "EDIT_CONFLICT");
    publish("e", 5, true);
    assert.ok(page().lessons[0].replaced);
    const undo = (expected: number, target: number) => json(`rollback_lesson_version('${id}','original','${hash("e")}','{}',${expected},${target})`);
    assert.equal(json(`rollback_lesson_version('${id}','original','${hash("e")}','{}')`).error, "BAD_BODY");
    assert.equal(json(`rollback_lesson_version('${id}','original','${hash("e")}','{}',6,null)`).error, "BAD_BODY");
    assert.throws(() => sql(reverse), /MANUAL_AUDIO_RESTORE_REQUIRED/);
    assert.equal(sql('select "reusedReportToken" from classroom_lessons'), "t");
    assert.equal(undo(5, 3).error, "EDIT_CONFLICT");
    assert.equal(undo(6, 2).error, "EDIT_CONFLICT");
    await interleave(() => assert.equal(undo(6, 3).audioVersion, 7), "b");
    assert.equal(page().lessons[0].replaced, false);
    assert.equal(rollback("b", 7, 3).error, "ALREADY_ORIGINAL");
    assert.equal(sql('select transcript,"reportToken" from classroom_lessons'), "b|" + "b".repeat(32));
    assert.equal(sql("select status,attempts,lease is null from classroom_content_reviews where source_hash='" + sha256("2:b") + "'"), "pending|0|t");
    assert.equal(rollback("b", 7, 6, "previous").audioVersion, 8);
    assert.equal(undo(6, 3).error, "EDIT_CONFLICT"); // 当前回到 e，内容指纹相同，版本已变。
    assert.equal(json(`rollback_lesson_version('${id}','previous','${hash("e")}','{}',8,5)`).error, "EDIT_CONFLICT");
    assert.equal(sql("select transcript from classroom_lesson_versions where slot='original'"), "b");
    sql("select manual_mark_audio('" + id + "',8," + (now + 31 * L.DAY) + ",'{}')");
    assert.equal(rollback("e", 8, 3).audioVersion, 9);
    assert.equal(sql('select "mergedFileId" is null,"audioExpiring" from classroom_lessons'), "t|t");
    sql('update classroom_audio_garbage set "eligibleAt"=0 where "lessonId"=\'recExample\'');
    sql('select manual_finish_audio("lessonId","audioVersion",' + now + ",files) from manual_garbage_batch()");
    assert.equal(sql('select "audioDeletedAt" is not null,"audioExpiring" from classroom_lessons'), "t|f");
    const pending = {
      ...upload,
      lessonId: "recPending",
      uploadId: "mu_" + "z".repeat(22),
      objectKey: "recPending/manual-mu_" + "z".repeat(22) + ".mp3",
    };
    sql("select create_manual_upload('recPending','" + JSON.stringify(pending) + "'); select manual_expire_uploads(" + (now + L.DAY) + ")");
    assert.equal(sql("select status from classroom_manual_uploads where \"lessonId\"='recPending'"), "cancelled");
    sql(
      'insert into classroom_lessons ("_id","teacherOpenId","teacherName","startAt","endAt",stage,"createdAt","updatedAt") select \'recN\'||n,\'' +
        me +
        "','示例老师',1,2,'done',1,2 from generate_series(1,51) n"
    );
    const first = page(),
      [before, last] = Buffer.from(first.page.nextCursor, "base64url").toString().split(":");
    const second = page({ before, last });
    assert.equal(new Set([...first.lessons, ...second.lessons].map((r) => r._id)).size, 52);
    assert.equal(sql(`select count(*) from manual_garbage_batch() where "lessonId"='recPending'`), "0");
    sql(`update classroom_audio_garbage set "eligibleAt"=0 where "lessonId"='recPending'`);
    assert.equal(sql(`select count(*) from manual_garbage_batch() where "lessonId"='recPending'`), "1");
    const finalize = "update classroom_lessons set stage='done' where kind='merged'";
    sql(`begin; ${merge}; update classroom_lessons set copied=true, "notifiedAt"=1,"updatedAt"="updatedAt"+1 where "_id"='${id}'; ${finalize}; rollback`);
    for (const change of [`"editedSummary"='改稿'`, "transcript='改转写'", '"audioVersion"="audioVersion"+1', "stage='removed'"]) {
      assert.throws(() => sql(`begin; ${merge}; update classroom_lessons set ${change} where "_id"='${id}'; ${finalize}; rollback`), /SOURCES_CHANGED/);
    }
    // 同时提交合并与移除。两种排序都必须只成功一个。
    sql(`delete from classroom_lesson_versions where "lessonId"='${id}'`);
    const [insert, deleted] = await Promise.allSettled([concurrentSql(merge), concurrentSql(`select remove_manual_upload('${id}','${hash("b")}','{}',9)`)]);
    assert.equal(deleted.status, "fulfilled");
    const removed = JSON.parse(deleted.value.stdout);
    if (insert.status === "fulfilled") {
      assert.equal(removed.error, "NOT_REMOVABLE");
      sql(`update classroom_lessons set "updatedAt"="updatedAt"+1 where "_id"='${id}'`);
      sql(finalize);
    } else {
      assert.match(String(insert.reason), /SOURCES_CHANGED/);
      assert.equal(removed.stage, "unrecorded");
    }
    assert.equal(sql(`select count(*) from classroom_lessons l join classroom_lessons m on m.sources ? l."_id" where l.stage='removed'`), "0");
    sql(`update classroom_lessons set "audioSource"='app' where "audioSource"='manual';
         update classroom_manual_uploads set status='cancelled' where status<>'published';
         update classroom_audio_garbage set "deletedAt"=${now}`);
    sql(reportMigration.split("/*")[1].split("*/")[0]);
    sql(reverse);
    assert.equal(sql(`update classroom_lessons set stage='empty' where "_id"='recN1' returning stage`), "empty");
    assert.equal(sql("select count(*) from classroom_lessons where stage='removed'"), "0");
    assert.equal(sql("select count(*) from fupan_catalog_notes where text='note'"), "0");
  } finally {
    if (spawnSync("pg_ctl", ["-D", db, "status"], { env }).status === 0) run("pg_ctl", ["-D", db, "-m", "immediate", "stop"]);
    rmSync(dir, { recursive: true, force: true });
  }
});

Object.assign(process.env, {
  CLOUDBASE_ENV_ID: "offline",
  CLOUDBASE_API_KEY: "local-only",
  SCHEDULE_APP_TOKEN: "offline",
  SCHEDULE_TABLE_ID: "offline",
  TEACHER_APP_TOKEN: "offline",
  TEACHER_TABLE_ID: "offline",
  REPORT_BASE_URL: "https://offline.invalid/classroom/report.html",
  FEISHU_APP_ID: "offline",
  FEISHU_APP_SECRET: "offline",
  TENCENT_SECRET_ID: "offline",
  TENCENT_SECRET_KEY: "offline",
  ADMIN_OPEN_IDS: other,
});
delete process.env.TENCENTCLOUD_SESSIONTOKEN;
const session = { _id: sha256("test"), openId: me, name: "示例老师", scheduleName: "示例老师", expiresAt: now + L.DAY };
const api = async (path: string, body?: unknown, query: Record<string, string> = {}, headers: Record<string, string> = {}, method = "POST") => {
  const r = await main({
    httpMethod: method,
    path,
    headers: { authorization: "Bearer test", ...headers },
    queryStringParameters: query,
    body: JSON.stringify(body),
  });
  assert.ok("statusCode" in r);
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const audio = (action: string, body: unknown, headers = {}) => api("/admin/lessons/" + id + "/audio-" + action, body, {}, headers);
function mockCloud(t: TestContext) {
  const state = {
    who: me,
    names: ["示例老师"],
    ids: ["recStudent"],
    student: "示例学生",
    signConflict: false,
    receiptFailures: 0,
    occupied: "",
    ttl: 0,
    pageQuery: {} as Record<string, string>,
    doc: null as Record<string, unknown> | null,
    merged: [] as Record<string, unknown>[],
    task: { ...upload } as Record<string, any>,
    busy: false,
    bytes,
    objectSize: 0,
    headStatus: 200,
    storage: null as Map<string, Buffer> | null,
    range: null as null | ((request: string) => Response),
    signature: { fullUrl: "https://offline.invalid/upload?token=restricted" } as { fullUrl?: string; token?: string },
    pageError: null as null | { code?: string; message?: string },
    cancelled: false,
    scheduleDown: false,
    original: null as Record<string, any> | null,
    calls: [] as string[],
    saved: null as any,
    deleteOk: true,
    canDelete: true,
    garbage: [key],
    deleted: [] as string[],
    aiFails: false,
    writingFails: false,
    chapterFails: false,
    chapterCalls: 0,
    loseOnPublish: false,
  };
  t.mock.method(feishu(), "getRecord", async () => {
    if (state.scheduleDown) throw new Error("飞书 502");
    return {
      record_id: id,
      fields: {
        老师: state.names,
        课程类型: ["英语"],
        上课时间: start,
        下课时间: now,
        临时取消: state.cancelled ? "取消" : null,
        学生: state.ids.length ? [{ record_ids: state.ids, table_id: "tblStudent", text: state.student + "-0001", text_arr: [state.student + "-0001"], type: "text" }] : [],
        老师课程ID: [{ text: "10:00-11:00｜" + state.student + "｜英语", type: "text" }],
      },
    };
  });
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit = {}) => {
    const url = new URL(input),
      table = url.pathname.split("/").at(-1),
      method = init.method,
      q = url.searchParams;
    const b = init.body ? JSON.parse(String(init.body)) : {};
    state.calls.push(method + " " + table + url.search);
    if (table === "classroom_admin_sessions") return Response.json([{ ...session, openId: q.has("openId") ? me : state.who }]);
    if (["wb_roles", "wb_monthly", "wb_milestones"].includes(table!)) return Response.json([]);
    if (table === "teacher_risk_counts") return Response.json([]);
    if (table === "save_lesson_summary_guarded") {
      const doc = state.doc!;
      const match = b.p_expected_audio_version === doc.audioVersion && (!b.p_require_base ||
        b.p_expected_base === sha256(String(doc.editedSummary ?? doc.summary ?? "")));
      if (match) doc.editedSummary = b.p_text;
      return Response.json(match);
    }
    if (table === "classroom_admins" || table === "classroom_segments") return Response.json([]);
    if (q.has("asrTaskId") && method === "GET") return Response.json(state.occupied === table ? [{ asrTaskId: 42 }] : []);
    if (table === "classroom_lesson_versions")
      return Response.json(state.original ? [{ ...state.original, slot: "original", version: state.original.audioVersion, savedAt: now }] : []);
    if (table === "classroom_lesson_people" || (table === "admin_lessons_page" && b.p_people)) return Response.json([]);
    if (table === "admin_lessons_page") state.pageQuery = b.p_query;
    if (table === "admin_lessons_page" && state.pageError) return Response.json(state.pageError, { status: 404 });
    if (table === "admin_lessons_page")
      return Response.json({
        lessons: [{ _id: id, ...lesson, kind: "lesson", stage: "unrecorded", audioVersion: 0 }],
        page: { counts: { unrecorded: 1, needsUpload: 1 } },
      });
    if (table === "wb_cache")
      return Response.json(
        q
          .get("key")!
          .slice(4, -1)
          .split(",")
          .map(key => key.replaceAll('"', ""))
          .map((key) => ({ key, syncedAt: now, data: { rows: key === "m:" + L.shDate(start).slice(0, 7)
            ? [[id, start, now, state.ids, state.student, "英语", state.names[0], "", "", "", 0, state.names]] : [] } }))
      );
    if (table === "classroom_sessions") return Response.json([session]);
    if (table === "classroom_lessons" && q.has("kind")) return Response.json(q.get("kind") === "eq.merged" ? state.merged : []);
    if (table === "classroom_lessons" && method === "PATCH" && q.get("stage") === "eq.removed")
      Object.assign(state.doc!, b);
    if (table === "classroom_lessons") return Response.json(state.doc && !q.has("sources") ? [state.doc] : []);
    if (table === "classroom_prompts") return Response.json([]);
    if (table === "classroom_teacher_styles") return Response.json([{ teacherOpenId: me, parent: "用老师口吻", updatedAt: 100 }]);
    if (table === "chat" || table === "completions") {
      if (state.aiFails) return Response.json({}, { status: 503 });
      const message = b.messages.map((m: { content: string }) => m.content).join("");
      if (message.includes("切成环节")) {
        const archive = { segments: [{ start: "00:00", end: "10:00", kind: "讲解", title: "复述", detail: "练习复述" }], facts: [], moments: [] };
        return Response.json({ choices: [{ message: { content: JSON.stringify(archive) } }] });
      }
      if (message.includes("归成")) {
        state.chapterCalls++;
        if (state.chapterFails) return Response.json({}, { status: 503 });
      }
      if (state.writingFails && !message.includes("归成")) return Response.json({}, { status: 503 });
      const out = message.includes("归成")
        ? { chapters: [{ from: 0, to: 0, cat: "新知讲解", title: "练习", point: "复述" }] }
        : {
            parentSummary: "今天练习复述。",
            report: {
              topic: "复述",
              lead: "能够复述",
              content: ["复述"],
              mastery: [{ name: "复述", status: "本课已学习", evidence: "老师讲解复述" }],
              performance: "好",
              issue: { title: "表达", fix: "列提纲" },
              review: "复习",
              questions: [],
            },
          };
      return Response.json({ choices: [{ message: { content: JSON.stringify(out) } }] });
    }
    if (table === "publish_manual_upload") {
      assert.equal(b.p_owner, state.task.leaseOwner);
      if (state.loseOnPublish) {
        Object.assign(state.task, { status: "cancelled", leaseOwner: null, lockedUntil: 0 });
        return Response.json({ error: "STALE" });
      }
      assert.equal(b.p_style, 100);
      assert.ok(state.task.summary && state.task.report && !state.task.report.draft);
      Object.assign(state.task, { status: "published", leaseOwner: null });
      const audioVersion = state.task.baseVersion + 1;
      if (state.task.isReplace) state.original = state.doc;
      state.doc = { ...lesson, _id: id, kind: "lesson", audioVersion, audioSource: "manual", summary: state.task.summary,
        lastPublishIsReplace: state.task.isReplace, reusedReportToken: !!state.doc?.reportToken, studentIds: state.task.studentIds,
        report: state.task.report, transcript: state.task.transcript, mergedFileId: state.task.objectKey,
        reportToken: state.doc?.reportToken ?? b.p_token, teacherOpenId: me, stage: "done" };
      return Response.json({ ok: true, stage: "done", audioVersion });
    }
    if (table === "rollback_lesson_version" || table === "remove_manual_upload") {
      assert.equal(b.p_lesson_id, id);
      assert.equal(b.p_expected_edit_hash, L.computeEditHash(state.doc!));
      assert.equal(b.p_report, JSON.stringify(state.doc!.report));
      const audioVersion = Number(state.doc!.audioVersion) + 1;
      assert.equal(b.p_expected_audio_version, state.doc!.audioVersion);
      if (table === "rollback_lesson_version") {
        assert.equal(b.p_expected_target_version, state.original!.audioVersion);
        assert.equal(b.p_slot, "original");
        assert.ok(state.original);
        state.doc = { ...state.original, audioVersion };
        return Response.json({ ok: true, stage: "done", audioVersion });
      }
      if (state.original) return Response.json({ error: "NOT_REMOVABLE", message: "这节课保留了原版录音，请用「撤回」" });
      state.doc = { ...lesson, _id: id, kind: "lesson", teacherOpenId: me, stage: "removed", audioVersion, removedAt: now };
      return Response.json({ ok: true, stage: "unrecorded", audioVersion });
    }
    if (table === "manual_desktop_guard") return Response.json(state.doc?.activeManualUploadId ? "UPLOAD_BUSY" : state.doc?.stage === "removed" ? null : "SHARED");
    if (table === "create_manual_upload") {
      state.saved = b.p_upload;
      if (!state.busy) state.task = b.p_upload;
      return Response.json(state.busy ? { error: "UPLOAD_BUSY", upload: state.task } : { ok: true });
    }
    if (table === "classroom_manual_uploads") {
      const u = state.task;
      if (q.has("uploadId") && q.get("uploadId") !== "eq." + u.uploadId) return Response.json([]);
      if (q.get("status")?.startsWith("not.in") && ["published", "cancelled"].includes(u.status)) return Response.json([]);
      if (method === "PATCH") {
        if (q.has("submitNonce")) {
          if (state.receiptFailures > 0) {
            state.receiptFailures--;
            u.leaseOwner = "changed";
            u.lockedUntil = 0;
            return Response.json({}, { status: 502 });
          }
          if (q.get("submitNonce") !== "eq." + u.submitNonce || u.status !== "submitting" || u.asrTaskId) return Response.json([]);
        }
        if (q.has("leaseOwner") && q.get("leaseOwner") !== "eq." + u.leaseOwner) return Response.json([]);
        if (q.has("lockedUntil") && !b.asrTaskId && (u.lockedUntil > Date.now() || (u.tencentSubmit === "started" && !u.asrTaskId))) return Response.json([]);
        Object.assign(u, b);
      }
      return Response.json([u]);
    }
    if (table === "manual_transition") {
      Object.assign(state.task, b.p_patch, { status: b.p_action, lockedUntil: 0, leaseOwner: null });
      return Response.json({ ok: true });
    }
    if (url.pathname.includes("/object/upload/sign/")) {
      if (url.pathname.includes("manual-")) assert.equal(new Headers(init.headers).get("x-upsert"), "false");
      else assert.deepEqual(b, {});
      if (state.signConflict) return Response.json({ code: "STORAGE_KEY_ALREADY_EXISTS" }, { status: 409 });
      return Response.json(state.signature);
    }
    if (url.pathname.includes("/object/sign/")) {
      state.ttl = b.expiresIn;
      return Response.json({ fullSignedURL: "https://offline.invalid/read" });
    }
    if (state.storage) {
      const object = url.pathname.split("/classroom/")[1];
      if (method === "DELETE") {
        for (const k of b.prefixes) state.storage.delete(k);
        return Response.json({});
      }
      const file = state.storage.get(object);
      if (!file) return new Response(null, { status: 404 });
      if (method === "HEAD") return new Response(null, { headers: { "content-length": String(file.length) } });
      assert.ok(init.signal);
      if (!new Headers(init.headers).has("range")) return new Response(new Uint8Array(file));
      return rangeResponse("bytes 0-65535/" + file.length, file.subarray(0, 65536));
    }
    if (method === "HEAD") return new Response(null, { status: state.headStatus, headers: { "content-length": String(state.objectSize || state.bytes.length) } });
    if (url.pathname.includes("/object/authenticated/")) {
      const requested = new Headers(init.headers).get("range")!;
      if (state.range) return state.range(requested);
      assert.equal(requested, "bytes=0-3");
      return new Response(new Uint8Array(state.bytes), { status: 206, headers: { "content-length": "4", "content-range": "bytes 0-3/4" } });
    }
    if (table === "manual_claim_audio") return Response.json(state.canDelete);
    if (table === "manual_garbage_batch") return Response.json([{ lessonId: id, audioVersion: 2, files: state.garbage }]);
    if (url.pathname.includes("/object/list/")) return Response.json({ objects: [
      { name: b.prefix + "000.mp3" }, { name: b.prefix + "001.mp3" }, { name: b.prefix + "tmp" }, { name: "recOther/000.mp3" },
    ] });
    if (method === "DELETE") state.deleted.push(...b.prefixes);
    if (table?.startsWith("manual_")) return Response.json(null);
    if (method === "DELETE") return Response.json({}, { status: state.deleteOk ? 200 : 503 });
    throw Error("未预期的请求 " + method + " " + table);
  });
  return state;
}
test("签名按权限、代看归属与上传大小选模，降级需双开关，冲突只回摘要", async (t) => {
  const state = mockCloud(t);
  delete process.env.MANUAL_UPLOAD_TUS;
  delete process.env.MANUAL_UPLOAD_PARTS;
  state.names = ["其他老师"];
  assert.equal((await audio("sign", input)).status, 403);
  state.names = ["示例老师"];
  state.who = other;
  const proxy = { "x-view-as": me };
  assert.equal((await audio("sign", { ...input, sizeBytes: L.MANUAL_PUT_BYTES }, proxy)).body.uploadMode, "put");
  assert.deepEqual([state.saved.teacherOpenId, state.saved.actorOpenId], [me, other]);
  const large = { ...input, sizeBytes: L.MANUAL_MAX_BYTES };
  const tus = (await audio("sign", large, proxy)).body;
  assert.equal(tus.tus.chunkSize, 6291456);
  assert.equal(tus.tus.metadata.objectName, tus.objectKey);
  assert.deepEqual(tus.tus.headers, { "x-signature": "restricted" });
  assert.ok(!JSON.stringify(tus).includes("local-only"));
  process.env.MANUAL_UPLOAD_TUS = "0";
  assert.equal((await audio("sign", large, proxy)).status, 409);
  process.env.MANUAL_UPLOAD_PARTS = "1";
  assert.equal((await audio("sign", large, proxy)).body.partCount, 23);
  delete process.env.MANUAL_UPLOAD_TUS;
  delete process.env.MANUAL_UPLOAD_PARTS;
  state.task = { ...upload };
  state.busy = true;
  const conflict = await audio("sign", input, proxy);
  assert.equal(conflict.body.error, "UPLOAD_BUSY");
  assert.equal(conflict.body.mine, false);
  assert.ok(!("objectKey" in conflict.body.upload));
  assert.match((await audio("sign", { ...input, fileName: "a.mov" })).body.message, /^暂不支持 \.mov 文件。请选 M4A/);
  assert.match((await audio("sign", { ...input, sizeBytes: 236 * 1024 ** 2 })).body.message, /文件 236 MB.*语音备忘录.*音频质量 改成「压缩」/);
  for (const [patch, status] of [
    [{ fileName: "a.mov" }, 415],
    [{ sizeBytes: 0 }, 400],
    [{ sizeBytes: L.MANUAL_MAX_BYTES + 1 }, 413],
    [{ clientDurationSec: 18001 }, 422],
  ] as const)
    assert.equal((await audio("sign", { ...input, ...patch }, proxy)).status, status);
});
test("签名必须同时确认学生 ID、姓名和代次，缺项或类型错误不建单", async t => {
  const state = mockCloud(t);
  for (const field of ["expectedStudentIds", "expectedStudent", "expectedGeneration"]) {
    for (const value of [undefined, null, false]) {
      const r = await audio("sign", { ...input, [field]: value });
      assert.deepEqual([r.status, r.body.error], [400, "BAD_BODY"]);
    }
  }
  assert.equal(state.saved, null);
});

test("commit 校验 Range 容器，转写只交一次，重复确认幂等，取消后回调静默", async (t) => {
  const state = mockCloud(t);
  const submit = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  const body = { uploadId: uid, sizeBytes: 4 };
  assert.equal((await audio("commit", body)).body.upload.status, "transcribing");
  assert.equal((await audio("commit", body)).status, 200);
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(state.calls.filter((c) => c.startsWith("HEAD")).length, 2);
  const params = submit.mock.calls[0].arguments[0]!;
  assert.deepEqual([params.ChannelNum, params.EngineModelType, params.SpeakerDiarization], [1, "16k_zh_en_2.0", 1]);
  assert.match(state.task.submitNonce, /^[a-f0-9]{32}$/);
  assert.ok(params.CallbackUrl!.endsWith(`lesson=${id}&upload=${uid}&nonce=${state.task.submitNonce}`));
  assert.equal((await audio("cancel", body)).body.upload.status, "cancelled");
  assert.equal((await api("/asr/callback", undefined, { lesson: id, upload: uid })).body.code, 0);
  assert.ok(!state.calls.some((c) => c.includes("classroom_lessons")));
  state.bytes = Buffer.alloc(4);
  state.task = { ...upload, head64Hash: sha256(state.bytes) };
  assert.equal((await audio("commit", body)).body.error, "INVALID_CONTAINER");
  assert.equal(state.task.status, "failed");
});
test("腾讯超时留 started，进度限频，代看不能重提，转写缺时长不猜", async (t) => {
  const state = mockCloud(t);
  state.task.status = "uploaded";
  const submit = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => {
    throw Object.assign(Error("timeout"), { code: "TIMEOUT" });
  });
  await manual.processManualUpload(uid);
  assert.equal(state.task.tencentSubmit, "started");
  state.task.updatedAt = Date.now() - 121000;
  const checked = await audio("check", { uploadId: uid });
  assert.ok(checked.body.upload.unsure);
  assert.equal((await audio("check", { uploadId: uid })).status, 429);
  state.who = other;
  assert.equal((await audio("check", { uploadId: uid, action: "resubmit" }, { "x-view-as": me })).status, 403);
  assert.equal(submit.mock.callCount(), 1);
  Object.assign(state.task, { status: "transcribing", asrTaskId: 2, tencentSubmit: "ok" });
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { Status: 2, Result: "短" } }));
  await manual.processManualUpload(uid);
  assert.equal(state.task.audioSec, undefined);
  assert.equal(state.task.attempts, 1);
});
test("短录音回调等 submitting 放锁，按腾讯时长取整后识别空录音，不读课程主表", async (t) => {
  const state = mockCloud(t);
  Object.assign(state.task, { status: "submitting", lockedUntil: Date.now() + 30000, tencentSubmit: "started" });
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { Status: 2, AudioDuration: 42.6, Result: "短" } }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = manual.callback(id);
  await new Promise((resolve) => setImmediate(resolve));
  Object.assign(state.task, { status: "transcribing", lockedUntil: 0, asrTaskId: 42, tencentSubmit: "ok" });
  t.mock.timers.tick(5000);
  assert.equal(await result, true);
  assert.equal(state.task.audioSec, 43);
  assert.equal(state.task.errorCode, "EMPTY_RECORDING");
  assert.ok(!state.calls.some((c) => c.includes("classroom_lessons")));
});
test("桌面首块、整段、收尾与 discard 互斥，非首块不查库，已发布无需 finish 可复核", async (t) => {
  const state = mockCloud(t);
  state.doc = { _id: id, kind: "lesson", ...lesson, teacherOpenId: me, stage: "recording", activeManualUploadId: uid };
  const root = "/lessons/" + id;
  for (const [action, q] of [
    ["part-url", { first: "1", n: "0" }],
    ["upload-url", { kind: "final" }],
    ["finish", {}],
  ] as const) {
    const r = await api(root + "/" + action, { startedAt: new Date(start), endedAt: new Date(now), segments: [] }, q);
    assert.deepEqual([r.status, r.body.error], [503, "UPLOAD_BUSY"]);
  }
  assert.equal((await api(root + "/discard")).status, 409);
  state.calls = [];
  await api(root + "/part-url", {}, { n: "1" }, { authorization: "Bearer " + issueSession(session, "local-only") });
  assert.equal(state.calls.length, 1);
  Object.assign(state.doc, { stage: "done", activeManualUploadId: null, audioSource: "manual", audioVersion: 1, mergedFileId: key });
  assert.deepEqual((await api(root + "/upload-url", {}, { kind: "final" })).body, { done: true, missing: [] });
  const r = await api(root + "/review-audio", undefined, {}, {}, "GET");
  assert.equal(r.body.audioVersion, 1);
  assert.equal(r.body.urls.length, 1);
  assert.equal((await api("/admin" + root + "/summary", { text: "改", audioVersion: 0 }, {}, {}, "PUT")).body.error, "STALE");
});
test("通知抢锁失败且版本已切换时不再发私信", async (t) => {
  const state = mockCloud(t);
  const dm = t.mock.method(feishu(), "sendMessage", async () => ({}));
  await sendNotice({
    ...lesson,
    _id: id,
    stage: "done",
    teacherOpenId: me,
    summary: "旧",
    audioSource: "manual",
    audioVersion: 2,
    attempts: 0,
    lockedUntil: 0,
    segments: {},
    createdAt: now,
    updatedAt: now,
  });
  assert.ok(state.calls.some((c) => c.includes("audioVersion=eq.2")));
  assert.equal(dm.mock.callCount(), 0);
});
test("过期回收顺序为悬挂、标记、删除、核销，Storage 失败不核销", async (t) => {
  const state = mockCloud(t);
  state.doc = { _id: id, audioVersion: 2 };
  for (const success of [false, true]) {
    state.calls = [];
    state.deleteOk = success;
    await expireAudio();
    assert.equal(state.calls[0], "POST manual_expire_uploads");
    assert.equal(state.calls[2], "POST manual_mark_audio");
    assert.equal(state.calls[4], "DELETE classroom");
    assert.equal(state.calls.includes("POST manual_finish_audio"), success);
  }
  const prefix = id + "/p-1234567890abcdef/";
  state.garbage = [prefix, id + "/merged.mp3"];
  state.canDelete = false;
  state.deleted = [];
  state.calls = [];
  await expireAudio();
  assert.deepEqual(state.deleted, []);
  assert.equal(state.calls.at(-1), "POST manual_claim_audio");
  state.canDelete = true;
  state.garbage = [prefix, prefix + "001.mp3"];
  state.deleted = [];
  await expireAudio();
  assert.deepEqual(state.deleted, [prefix + "000.mp3", prefix + "001.mp3"]);
});

test("总结失败从已存档案续跑，完整发布后才发给归属老师，ride 独立处理手动任务", async (t) => {
  const state = mockCloud(t);
  Object.assign(process.env, { AI_API_KEY: "offline", AI_MODEL: "offline", AI_BASE_URL: "https://offline.invalid" });
  const dm = t.mock.method(feishu(), "sendMessage", async () => ({}));
  const submit = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => {
    throw Error("不得重复提交");
  });
  const describe = t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => {
    throw Error("不得再次转写");
  });
  Object.assign(state.task, {
    status: "summarizing",
    isReplace: true,
    actorOpenId: other,
    asrTaskId: 2,
    transcript: "[老师 00:00-10:00] 练习复述",
    audioSec: 600,
    archive: {
      rules: L.ARCHIVE_RULES, src: L.archiveSrc("[老师 00:00-10:00] 练习复述"), promptSrc: L.archiveSrc(L.DEFAULT_PROMPTS.rules),
      segments: [{ start: 0, end: 600, kind: "讲解", focus: "复述", line: 1, title: "复述", detail: "练习复述" }],
      moments: [],
      facts: [],
      stats: { first: 0, last: 600, learn: 600, brk: 0, chat: 0, share: 1 },
    },
  });
  state.aiFails = true;
  await manual.processManualUpload(uid);
  assert.equal(state.task.attempts, 1);
  assert.equal(dm.mock.callCount(), 0);
  assert.ok(!state.calls.some((c) => c.includes("classroom_lessons")));
  state.aiFails = false;
  await main({ action: "ride", manualUploadIds: [uid] });
  assert.equal(submit.mock.callCount() + describe.mock.callCount(), 0);
  assert.equal(state.task.status, "published");
  assert.equal(dm.mock.callCount(), 1);
  assert.equal(dm.mock.calls[0].arguments[0]!.receiveId, me);
});

test("未录音详情合成、软移除重传、独立版本预览与强刷限频", async (t) => {
  const state = mockCloud(t);
  const path = "/admin/lessons/" + id;
  const get = async () => (await api(path, undefined, {}, {}, "GET")).body;
  const first = await get();
  assert.equal(first.hasRow, false);
  assert.equal(first.activeManualUpload.uploadId, uid);
  assert.equal(first.capabilities.canUpload, false);
  assert.equal(first.editHash, null);
  state.doc = { ...lesson, _id: id, kind: "lesson", teacherOpenId: me, stage: "removed", audioVersion: 2, removedAt: now };
  state.task.status = "failed";
  state.ids = ["recNew"];
  state.student = "新学生";
  const removed = await get();
  assert.equal(removed.student, "新学生");
  assert.equal(removed.activeManualUpload, null);
  assert.deepEqual(removed.studentIds, ["recNew"]);
  assert.equal(removed.lessonGeneration, 1);
  state.ids = ["recStudent"];
  state.student = lesson.student;
  assert.deepEqual(
    [removed.stage, removed.hasRow, removed.removedAt, removed.audioVersion, removed.capabilities.canUpload],
    ["unrecorded", true, now, 0, true]
  );
  assert.equal((await audio("sign", input)).status, 200);
  assert.equal(state.saved.baseVersion, 2);
  Object.assign(state.doc, { stage: "done", audioSource: "manual", mergedFileId: key });
  state.original = { ...lesson, audioVersion: 0, stage: "done", audioSource: "app", mergedFileId: id + "/merged.mp3", transcript: "旧转写" };
  const preview = await api(path + "/version-preview", undefined, { slot: "original" }, {}, "GET");
  assert.equal(preview.body.transcript, "旧转写");
  assert.equal(preview.body.audioUrl, "https://offline.invalid/read");
  const limited = await api("/admin/schedule-sync", { force: true });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.syncedAt, now);
});
test("分片签名限本人、序号与签名阶段，TUS 续签返回受限头", async (t) => {
  const state = mockCloud(t);
  Object.assign(state.task, { uploadMode: "parts", sizeBytes: 20 * 1024 ** 2 + 1 });
  const b = { uploadId: uid, kind: "part", part: 3 };
  assert.equal((await audio("part-sign", b)).body.partKey, id + "/tmp-" + uid + "/003");
  assert.equal((await audio("part-sign", { ...b, part: 4 })).status, 400);
  state.who = other;
  assert.equal((await audio("part-sign", b)).status, 403);
  state.who = me;
  state.task.uploadMode = "tus";
  assert.deepEqual((await audio("part-sign", { uploadId: uid, kind: "tus-renew" })).body.tus.headers, { "x-signature": "restricted" });
  state.task.status = "published";
  assert.equal((await audio("part-sign", b)).status, 409);
});

const largeHead = Buffer.alloc(65536);
bytes.copy(largeHead);
const largeInput = { ...input, sizeBytes: 59_000_000, head64Hash: sha256(largeHead) };
const rangeResponse = (range: string, data: Buffer = largeHead) =>
  new Response(new Uint8Array(data), { status: 206, headers: { "content-range": range } });

test("Range 临时异常返回可重试 503，释放租约并保留原任务供再次确认", async t => {
  const state = mockCloud(t);
  t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  const commit = () => audio("commit", { uploadId: uid, sizeBytes: bytes.length });
  for (const status of [404, 416, 503]) {
    state.headStatus = status;
    const r = await commit();
    assert.deepEqual([r.status, r.body.error], status === 503 ? [503, "STORAGE_UNAVAILABLE"] : [409, "UPLOAD_INCOMPLETE"]);
  }
  state.headStatus = 200;
  for (const failure of [
    () => new Response(null, { status: 503 }),
    () => { throw new TypeError("fetch failed"); },
    () => { throw new DOMException("timeout", "TimeoutError"); },
  ]) {
    state.range = failure;
    const r = await commit();
    assert.deepEqual([r.status, r.body.error, state.task.status, state.task.leaseOwner], [503, "STORAGE_UNAVAILABLE", "signing", null]);
  }
  state.range = null;
  assert.equal((await commit()).body.upload.status, "transcribing");
});

test("commit 接受总长星号、大小写、扩大区间与整文件 200，拒收缺段、404 和大小冲突", async (t) => {
  const state = mockCloud(t);
  const submit = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  const commit = async (response: Response, file = largeInput) => {
    state.task = { ...upload, ...file };
    state.objectSize = file.sizeBytes;
    state.range = () => response;
    return audio("commit", { uploadId: uid, sizeBytes: file.sizeBytes });
  };
  for (const response of [
    rangeResponse("bytes 0-65535/*"),
    rangeResponse("BYTES 0-65535/59000000"),
    rangeResponse("bytes   0-65536/*", Buffer.concat([largeHead, bytes.subarray(0, 1)])),
  ]) assert.equal((await commit(response)).body.upload.status, "transcribing");
  assert.equal((await commit(new Response(new Uint8Array(bytes)), input)).status, 200);
  for (const response of [
    rangeResponse("bytes 0-65535/*", largeHead.subarray(0, -1)),
    rangeResponse("bytes 0-65534/*"),
    rangeResponse("bytes 0-65535/58999999"),
    new Response(null, { status: 404 }),
    new Response(null, { status: 416 }),
    new Response(new Uint8Array(largeHead)),
  ]) {
    assert.equal((await commit(response)).body.error, "UPLOAD_INCOMPLETE");
    assert.equal(state.task.status, "signing");
    assert.equal(state.task.leaseOwner, null);
  }
  state.objectSize--;
  assert.equal((await audio("commit", { uploadId: uid, sizeBytes: largeInput.sizeBytes })).body.error, "UPLOAD_INCOMPLETE");
  assert.equal(submit.mock.callCount(), 4);

  const tagged = Buffer.alloc(65536);
  tagged.write("ID3");
  tagged[7] = 4; // ID3 正文占 65536 字节，首帧在 65546。
  const tail = Buffer.alloc(32);
  bytes.copy(tail, 10);
  state.objectSize = 65550;
  state.task = { ...upload, sizeBytes: state.objectSize, head64Hash: sha256(tagged) };
  state.range = request => {
    if (request === "bytes=0-65535") return rangeResponse("bytes 0-65535/*", tagged);
    assert.equal(request, "bytes=65546-65549");
    return rangeResponse("bytes 65536-65549/*", tail.subarray(0, 14));
  };
  assert.equal((await audio("commit", { uploadId: uid, sizeBytes: state.objectSize })).body.upload.status, "transcribing");
});

test("签名按实际期限与配置取较早值，支持响应体 token，缺失时取消新任务并返回 503", async (t) => {
  const state = mockCloud(t);
  const token = (exp: number) => "test." + Buffer.from(JSON.stringify({ exp })).toString("base64url") + ".offline";
  const expiry = Math.floor(Date.now() / 1000) + 1200;
  state.signature.token = token(expiry);
  const before = Date.now();
  const signed = (await audio("sign", largeInput)).body;
  assert.equal(signed.tus.headers["x-signature"], token(expiry));
  assert.ok(signed.tus.tokenExpiresAt >= before + 600000 && signed.tus.tokenExpiresAt <= Date.now() + 600000);
  process.env.MANUAL_UPLOAD_SIGN_TTL_SEC = "180";
  t.after(() => { delete process.env.MANUAL_UPLOAD_SIGN_TTL_SEC; });
  const put = (await audio("sign", input)).body;
  assert.ok(put.putExpiresAt >= before + 180000 && put.putExpiresAt <= Date.now() + 180000);
  const short = Math.floor(Date.now() / 1000) + 60;
  state.signature = { fullUrl: "https://offline.invalid/upload?token=" + token(short) };
  Object.assign(state.task, { uploadMode: "parts", sizeBytes: largeInput.sizeBytes });
  const part = await audio("part-sign", { uploadId: put.uploadId, kind: "part", part: 1 });
  assert.equal(part.body.partExpiresAt, short * 1000);
  state.signature = { token: "body-only" };
  const tus = (await audio("sign", largeInput)).body;
  assert.equal(tus.tus.headers["x-signature"], "body-only");
  state.signature = { fullUrl: "https://offline.invalid/upload" };
  const renew = await audio("part-sign", { uploadId: tus.uploadId, kind: "tus-renew" });
  assert.equal(renew.status, 503);
  assert.equal(state.task.status, "signing");
  assert.deepEqual(await audio("sign", largeInput), {
    status: 503, body: { error: "STORAGE_SIGN_FAILED", message: "存储签名暂时不可用，请稍后重试" },
  });
  assert.equal(state.task.status, "cancelled");
});

test("已授权详情遇飞书 502 可替换，明确取消或改派才禁用", async (t) => {
  const state = mockCloud(t);
  state.doc = { ...lesson, _id: id, teacherOpenId: me, kind: "lesson", stage: "done", audioVersion: 0, studentIds: state.ids };
  state.task.status = "cancelled";
  const caps = async () => (await api("/admin/lessons/" + id, undefined, {}, {}, "GET")).body.capabilities;
  state.scheduleDown = true;
  assert.equal((await caps()).canReplace, true);
  state.scheduleDown = false;
  state.cancelled = true;
  assert.equal((await caps()).canReplace, false);
  state.cancelled = false;
  state.names = ["其他老师"];
  assert.equal((await caps()).canReplace, false);
});

test("列表仅缺少 admin_lessons_page 时告警并降级，权限、超时、内部 SQL 错误返回 500", async (t) => {
  const state = mockCloud(t);
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const list = () => api("/admin/lessons", undefined, {}, {}, "GET");
  for (const error of [{ code: "PGRST202" }, { code: "42883" }, { message: "Could not find the function public.admin_lessons_page" }]) {
    state.pageError = error;
    const r = await list();
    assert.equal(r.status, 200);
    assert.equal(r.body.page, null);
  }
  assert.equal(warn.mock.callCount(), 3);
  assert.equal(warn.mock.calls[0].arguments[0], "[classroom-api] admin_lessons_page unavailable, fallback");
  state.calls = [];
  for (const error of [{ code: "42501" }, { code: "57014" }, { code: "42601" },
    { code: "42883", message: "operator does not exist" }, { code: "42883", message: "function broken() does not exist" }]) {
    state.pageError = error;
    assert.equal((await list()).status, 500);
  }
  assert.equal(warn.mock.callCount(), 3);
  assert.ok(!state.calls.some(c => c.startsWith("GET classroom_lessons")));
});

test("真实 main 入口：首屏、详情、TUS 续签、确认、回调发布、旧版编辑冲突、撤回和移除", async (t) => {
  const state = mockCloud(t);
  Object.assign(process.env, { AI_API_KEY: "offline", AI_MODEL: "offline", AI_BASE_URL: "https://offline.invalid" });
  const dm = t.mock.method(feishu(), "sendMessage", async () => ({}));
  const submit = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({
    Data: { Status: 2, AudioDuration: 600, Result: "[0:0,10:0,0] " + "练习复述".repeat(40) },
  }));
  state.task.status = "cancelled";
  state.objectSize = largeInput.sizeBytes;
  state.range = (request) => {
    assert.equal(request, "bytes=0-65535");
    return rangeResponse("bytes 0-65535/*");
  };
  const get = async (path: string, query = {}) => {
    const r = await api(path, undefined, query, {}, "GET");
    assert.equal(r.status, 200);
    return r.body;
  };
  const root = "/admin/lessons";
  const boot = await get("/admin/boot", { lessons: "1" });
  const list = await get(root);
  assert.deepEqual(boot.lessons, list.lessons);
  assert.equal(boot.page.counts.unrecorded, 1);
  const path = root + "/" + list.lessons[0]._id;
  const first = await get(path);
  assert.equal(first.capabilities.canUpload, true);
  const publish = async (baseVersion: number) => {
    const signed = await audio("sign", { ...largeInput, baseVersion, isReplace: baseVersion > 0 });
    assert.equal(signed.status, 200);
    const { uploadId, tus, objectKey } = signed.body;
    const renewed = await audio("part-sign", { uploadId, kind: "tus-renew" });
    assert.equal(renewed.status, 200);
    assert.equal(renewed.body.tus.endpoint, "https://offline.api.tcloudbasegateway.com/v1/storages/upload/resumable/sign");
    assert.deepEqual(renewed.body.tus.metadata, { bucketName: "classroom", objectName: objectKey, contentType: "audio/mpeg" });
    assert.equal(renewed.body.tus.chunkSize, L.MANUAL_TUS_CHUNK);
    assert.deepEqual(renewed.body.tus.headers, tus.headers);
    assert.ok(renewed.body.tus.tokenExpiresAt >= tus.tokenExpiresAt);
    const committed = await audio("commit", { uploadId, sizeBytes: largeInput.sizeBytes });
    assert.equal(committed.body.upload.status, "transcribing");
    const callback = await api("/asr/callback", undefined, { lesson: id, upload: uploadId });
    assert.equal(callback.body.code, 0);
    assert.equal(state.task.status, "published");
    assert.ok(state.calls.includes("POST publish_manual_upload"));
    const detail = await get(path);
    assert.equal(detail.audioSource, "manual");
    assert.equal(detail.audioVersion, baseVersion + 1);
    assert.equal(detail.activeManualUpload, null);
    return detail;
  };
  const original = await publish(first.audioVersion);
  assert.equal(original.capabilities.canRemove, true);
  const replaced = await publish(original.audioVersion);
  assert.equal(replaced.reportUrl, original.reportUrl);
  assert.equal(replaced.capabilities.canRollback, true);
  assert.equal(submit.mock.callCount(), 2);
  const title = "示例学生 · 英语 " + L.shDate(start).slice(5);
  const link = "https://offline.invalid/classroom/admin/#/lessons/" + id;
  assert.deepEqual(dm.mock.calls.map(c => c.arguments[0]!.content), [
    { text: title + " 的录音已处理好，家长总结和学情报告已生成：" + link },
    { text: title + " 的新录音已替换完成，家长链接不变：" + link },
  ]);
  const stale = await api(path + "/summary", { text: "旧版本编辑", base: sha256(replaced.summary), audioVersion: original.audioVersion }, {}, {}, "PUT");
  assert.deepEqual([stale.status, stale.body.error], [409, "STALE"]);
  const rollback = await audio("rollback", { slot: "original", expectedEditHash: replaced.editHash, expectedAudioVersion: 2, expectedTargetVersion: 1 });
  assert.deepEqual(rollback.body, { ok: true, stage: "done", audioVersion: 3 });
  const restored = await get(path);
  assert.equal(restored.versions.currentIsOriginal, true);
  for (const [action, payload] of [["remove", {}], ["rollback", { slot: "original" }],
      ["rollback", { slot: "original", expectedAudioVersion: 3 }], ["rollback", { slot: "original", expectedTargetVersion: 1 }]] as const) {
    const r = await audio(action, { expectedEditHash: restored.editHash, ...payload });
    assert.deepEqual([r.status, r.body.error], [400, "BAD_BODY"]);
  }
  const blocked = await audio("remove", { expectedEditHash: restored.editHash, expectedAudioVersion: 3 });
  assert.deepEqual([blocked.status, blocked.body.error], [409, "NOT_REMOVABLE"]);

  // 仅首次上传、没有原版槽的课可移除。
  state.original = null;
  state.doc = null;
  const removable = await publish(0);
  const removed = await audio("remove", { expectedEditHash: removable.editHash, expectedAudioVersion: removable.audioVersion });
  assert.deepEqual(removed.body, { ok: true, stage: "unrecorded", audioVersion: 2 });
  assert.equal((await get(path)).capabilities.canUpload, true);
});

test("同一课表记录换学生、同名异 ID 和无名旧课均不能沿用家长链接", async t => {
  const state = mockCloud(t);
  const original = { ...lesson, _id: id, kind: "lesson", stage: "done", teacherOpenId: me, reportToken: "original", audioVersion: 0 };
  state.doc = { ...original, studentIds: ["recOld"] };
  const replace = { ...input, isReplace: true };
  assert.equal((await audio("sign", replace)).body.error, "STUDENT_CHANGED");
  state.doc = { ...original, student: "" };
  assert.equal((await audio("sign", replace)).body.error, "STUDENT_CHANGED");
  state.doc = original;
  state.student = "另一位学生";
  assert.equal((await audio("sign", replace)).body.error, "STUDENT_CHANGED");
  state.student = lesson.student;
  state.ids = ["recB", "recA", "recB"];
  assert.equal((await audio("sign", replace)).body.error, "STUDENT_CHANGED");
  state.doc = { ...original, studentIds: ["recB", "recA"] };
  const signed = await audio("sign", { ...replace, expectedStudentIds: state.ids });
  assert.deepEqual(state.saved.studentIds, ["recA", "recB"]);
  state.ids = ["recC"];
  const result = await audio("commit", { uploadId: signed.body.uploadId, sizeBytes: 4 });
  assert.deepEqual([result.status, result.body.error, state.task.status], [409, "STUDENT_CHANGED", "cancelled"]);
  assert.equal(state.doc.reportToken, "original");
  assert.ok(!state.calls.includes("POST publish_manual_upload"));
});

test("代理上传沿用发起视角，PUT 续签识别已存在对象，保留扩展名、24h 期限与超管筛选", async t => {
  const state = mockCloud(t);
  state.who = other;
  const proxy = { "x-view-as": me };
  const signed = await audio("sign", { ...input, fileName: "a".repeat(121) + ".m4a" }, proxy);
  assert.equal(state.saved.fileName, "a".repeat(116) + ".m4a");
  assert.equal(state.saved.expiresAt - state.saved.createdAt, L.DAY);
  const renew = { uploadId: signed.body.uploadId, kind: "put-renew" };
  assert.equal((await audio("part-sign", renew, proxy)).body.alreadyUploaded, true);
  state.signConflict = true;
  state.objectSize = 3;
  assert.equal((await audio("part-sign", renew, proxy)).body.alreadyUploaded, true);
  assert.equal((await audio("cancel", renew, proxy)).status, 200);
  state.signConflict = false;
  state.objectSize = 4;
  const { uploadId } = (await audio("sign", input, proxy)).body;
  t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  assert.equal((await audio("commit", { uploadId, sizeBytes: 4 }, proxy)).body.upload.status, "transcribing");
  assert.equal((await audio("cancel", { uploadId }, proxy)).status, 200);
  await api("/admin/lessons", undefined, { teacherOpenId: me }, {}, "GET");
  assert.equal(state.pageQuery.scheduleName, lesson.owner);
});

test("parts 末片短传、缺片、整文件 SHA-256、真实流式拼接与已拼合重试清理", async t => {
  const state = mockCloud(t);
  const files = state.storage = new Map<string, Buffer>();
  const data = Buffer.alloc(21 * 1024 * 1024 + 7);
  bytes.copy(data);
  process.env.MANUAL_UPLOAD_TUS = "0";
  process.env.MANUAL_UPLOAD_PARTS = "1";
  t.after(() => { delete process.env.MANUAL_UPLOAD_TUS; delete process.env.MANUAL_UPLOAD_PARTS; });
  const signed = await audio("sign", { ...largeInput, sizeBytes: data.length });
  const { uploadId, objectKey, partSize, partCount } = signed.body;
  const commit = { uploadId, sizeBytes: data.length, parts: partCount, sha256: sha256(data) };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    files.set(objectKey, Buffer.concat(chunks));
    res.writeHead(200).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.mock.method(https, "request", (_: string, options: RequestOptions) => request("http://127.0.0.1:" + addr.port, options));
  const submit = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  assert.equal(partCount, 3);
  for (let part = 1; part <= partCount; part++) {
    const sign = { uploadId, kind: "part", part };
    const { partKey, partUrl } = (await audio("part-sign", sign)).body;
    assert.ok(partUrl);
    if (part === partCount) {
      assert.equal((await audio("commit", commit)).body.error, "UPLOAD_INCOMPLETE");
      files.set(partKey, bytes);
      assert.equal((await audio("commit", commit)).body.error, "UPLOAD_INCOMPLETE");
    }
    files.set(partKey, data.subarray((part - 1) * partSize, part * partSize));
    assert.equal((await audio("part-sign", sign)).body.alreadyUploaded, true);
  }
  assert.equal((await audio("commit", { ...commit, sha256: "0".repeat(64) })).body.error, "UPLOAD_INCOMPLETE");
  assert.equal(state.task.status, "signing");
  assert.ok(!files.has(objectKey));
  assert.equal((await audio("commit", commit)).body.upload.status, "transcribing");
  assert.deepEqual([...files.keys()], [objectKey]);
  assert.equal(sha256(files.get(objectKey)!), commit.sha256);
  Object.assign(state.task, { status: "signing", asrTaskId: null, tencentSubmit: null });
  files.set(id + "/tmp-" + uploadId + "/001", bytes);
  assert.equal((await audio("commit", commit)).status, 200);
  assert.deepEqual([...files.keys()], [objectKey]);
  assert.equal(submit.mock.callCount(), 2);
});

test("扩大的 Range 读够即取消，头部摘要冲突可重新上传", async t => {
  const state = mockCloud(t);
  state.task = { ...upload, ...largeInput, head64Hash: "0".repeat(64) };
  state.objectSize = largeInput.sizeBytes;
  let cancelled = false;
  state.range = () => new Response(new ReadableStream({
    start(c) { c.enqueue(largeHead); },
    cancel() { cancelled = true; },
  }), { status: 206, headers: { "content-range": "bytes 0-58999999/*" } });
  const r = await audio("commit", { uploadId: uid, sizeBytes: largeInput.sizeBytes });
  assert.deepEqual([r.status, r.body.error, r.body.message, cancelled], [409, "UPLOAD_INCOMPLETE", "文件与所选不一致，请重新上传", true]);
  assert.equal(state.task.status, "signing");
});

function invokeMock(t: TestContext, unknown = false) {
  Object.assign(process.env, { TENCENTCLOUD_SECRETID: "id", TENCENTCLOUD_SECRETKEY: "k", TENCENTCLOUD_SESSIONTOKEN: "tok" });
  t.after(() => { for (const k of ["TENCENTCLOUD_SECRETID", "TENCENTCLOUD_SECRETKEY", "TENCENTCLOUD_SESSIONTOKEN"]) delete process.env[k]; });
  return t.mock.method(CommonClient.prototype, "request", async () => {
    if (unknown) throw Error("timeout");
    return {};
  });
}

test("Invoke unknown 本地推进，收单写失败且租约已换仍落盘，超过旧 TTL 仍可兜底", async t => {
  const state = mockCloud(t);
  const invoked = invokeMock(t, true);
  t.mock.method(console, "error", () => {});
  state.receiptFailures = 1;
  const submit = t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  assert.equal((await audio("commit", { uploadId: uid, sizeBytes: 4 })).status, 200);
  assert.equal(invoked.mock.callCount(), 1);
  assert.deepEqual([state.task.status, state.task.asrTaskId, state.task.tencentSubmit], ["transcribing", 42, "ok"]);
  const nonce = new URL(submit.mock.calls[0].arguments[0]!.CallbackUrl!).searchParams.get("nonce")!;
  Object.assign(state.task, { status: "submitting", asrTaskId: null, tencentSubmit: "started" });
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { Status: 1 } }));
  await manual.callback(id, uid, 43, "f".repeat(32));
  assert.equal(state.task.asrTaskId, null);
  await manual.callback(id, uid, 42, nonce);
  assert.equal(state.task.asrTaskId, 42);
  state.task = { ...upload, status: "uploaded" };
  t.mock.method(Date, "now", () => now + 31 * 60000);
  const ids = await manual.pendingIds(Date.now(), 5);
  assert.deepEqual(ids, [uid]);
  await manual.processIds(ids, Date.now() + 10000);
  assert.equal(state.task.status, "transcribing");
});

test("接回任务拒绝跨课占用、未知时长和与课长或文件大小矛盾的结果", async t => {
  const state = mockCloud(t);
  state.who = other;
  let seconds: number | undefined;
  t.mock.method(asr.v20190614.Client.prototype, "DescribeTaskStatus", async () => ({ Data: { TaskId: 42, Status: 2, AudioDuration: seconds } }));
  const attach = async (duration?: number, sizeBytes = 10_000_000, occupied = "") => {
    seconds = duration;
    state.occupied = occupied;
    state.task = { ...upload, sizeBytes, status: "submitting", tencentSubmit: "started", updatedAt: now - 130000 };
    return audio("check", { uploadId: uid, action: "attachTask", taskId: 42 });
  };
  for (const table of ["classroom_lessons", "classroom_manual_uploads", "classroom_lesson_versions"])
    assert.equal((await attach(3600, undefined, table)).body.error, "BAD_TASK");
  for (const result of [await attach(), await attach(3), await attach(3600, 4)])
    assert.deepEqual([result.status, result.body.error], [400, "BAD_TASK"]);
  const unverified = await attach(3600);
  assert.deepEqual([unverified.status, unverified.body.error], [409, "UNVERIFIED_TASK"]);
  assert.equal(state.task.asrTaskId, undefined);
  assert.equal(state.task.status, "submitting");
  assert.ok(!state.calls.some(c => c.includes("publish_manual_upload")));
});

test("NeedMoreTime 释放租约再投递，不消耗失败次数", async t => {
  const state = mockCloud(t);
  const invoke = invokeMock(t);
  Object.assign(state.task, { status: "summarizing", transcript: "[老师 00:00-01:00] 等待总结", attempts: 2 });
  t.mock.method(Date, "now", () => now + 270000);
  await manual.processManualUpload(uid);
  assert.equal(state.task.attempts, 2);
  assert.equal(state.task.leaseOwner, null);
  assert.equal(invoke.mock.callCount(), 1);
});

test("已存报告跳过模型，飞书短暂失败保留进度，明确取消、改派或换学生则终止发布", async t => {
  const state = mockCloud(t);
  const old = { reportToken: "原链接", transcript: "旧转写" };
  state.doc = { ...old };
  t.mock.method(asr.v20190614.Client.prototype, "CreateRecTask", async () => ({ Data: { TaskId: 42 } }));
  assert.equal((await audio("commit", { uploadId: uid, sizeBytes: 4 })).status, 200);
  const pending = { ...state.task, status: "summarizing", transcript: "已转写", summary: "完成", report: {}, archive: {rules:L.ARCHIVE_RULES,src:L.archiveSrc("已转写"),segments:[]}, styleAt: 100 };
  state.task = { ...pending };
  state.scheduleDown = true;
  await manual.processManualUpload(uid);
  assert.deepEqual([state.task.status, state.task.attempts], ["summarizing", 0]);
  state.scheduleDown = false;
  for (const change of [{ cancelled: true }, { cancelled: false, names: ["换老师"] }, { names: ["示例老师"], ids: ["recNew"] }]) {
    state.task = { ...pending };
    Object.assign(state, change);
    await manual.processManualUpload(uid);
    assert.equal(state.task.status, "cancelled");
    assert.deepEqual(state.doc, old);
  }
  assert.ok(!state.calls.some(c => /publish_manual_upload|completions|classroom_prompts/.test(c)));
  state.ids = ["recStudent"];
  state.task = { ...pending };
  state.loseOnPublish = true;
  await manual.processManualUpload(uid);
  assert.equal(state.task.status, "cancelled");
  assert.deepEqual(state.doc, old);
  state.loseOnPublish = false;
  state.task = { ...pending };
  t.mock.method(feishu(), "sendMessage", async () => ({}));
  await manual.processManualUpload(uid);
  assert.equal(state.task.status, "published");
  assert.ok(!state.calls.some(c => /completions|classroom_prompts/.test(c)));
});

test("无关桌面老师看不到忙碌或已发布状态，移除后只允许课表本人首块重建，回听签名按剩余期限截断", async t => {
  const state = mockCloud(t);
  const root = "/lessons/" + id;
  const first = () => api(root + "/part-url", {}, { n: "0", first: "1" });
  state.doc = { ...lesson, _id: id, teacherOpenId: other, kind: "lesson", stage: "done", audioSource: "manual", activeManualUploadId: uid };
  state.names = ["无关老师"];
  assert.equal((await first()).status, 403);
  state.doc.activeManualUploadId = null;
  assert.equal((await first()).status, 403);
  Object.assign(state.doc, { stage: "removed", audioVersion: 2, audioSource: "app", studentIds: state.ids });
  assert.equal((await first()).status, 403);
  state.names = [lesson.owner];
  state.ids = ["recOther"];
  assert.equal((await api(root + "/review-audio", undefined, {}, {}, "GET")).status, 404);
  assert.equal((await first()).status, 403);
  state.doc.teacherOpenId = me;
  assert.equal((await first()).status, 403);
  state.ids = ["recStudent"];
  assert.ok((await first()).body.url);
  assert.deepEqual([state.doc.stage, state.doc.teacherOpenId, state.doc.student, state.doc.generation], ["recording", me, lesson.student, 2]);
  Object.assign(state.doc, { audioSource: "manual", stage: "done", mergedFileId: key, startAt: Date.now() - L.AUDIO_KEEP_MS + 71000 });
  assert.equal((await api(root + "/review-audio", undefined, {}, {}, "GET")).status, 200);
  assert.ok(state.ttl > 0 && state.ttl <= 71);
});

test("同名换学生并改派后拒绝新老师，原老师保留历史权限，合课只共享同一学生", async t => {
  const state = mockCloud(t);
  const old = "ou_oldteacher";
  state.task.status = "published";
  state.doc = { ...lesson, _id: id, teacherOpenId: old, teacherName: "原老师", studentIds: ["recOriginal"],
    kind: "lesson", stage: "done", audioSource: "manual", audioVersion: 1, mergedFileId: key,
    reportToken: "privateToken", transcript: "旧转写", summary: "旧总结", report: { mastery: [], topic: "旧内容" } };
  state.merged = [{ ...state.doc, _id: "merged-0123456789abcdef", kind: "merged", sources: [id], summary: "旧合并" }];
  const get = (path: string, q = {}) => api(path, undefined, q, {}, "GET");
  const detail = "/admin/lessons/" + id;
  const review = "/lessons/" + id + "/review-audio";
  assert.equal((await get(review)).status, 404);
  assert.equal((await get(detail)).status, 404);
  assert.equal((await get(detail + "/version-preview", { slot: "original" })).status, 403);
  assert.equal((await api(detail + "/summary", { text: "改", base: sha256("旧总结") }, {}, {}, "PUT")).status, 404);
  assert.equal((await api(detail + "/transcript", { transcript: "改", base: sha256("旧转写") }, {}, {}, "PUT")).status, 404);
  for (const action of ["rollback", "remove"]) assert.equal((await audio(action, {})).status, 403);
  assert.equal(state.ttl, 0);
  const profile = await get("/wb/students/recStudent");
  assert.equal(profile.status, 200);
  assert.deepEqual(profile.body.reps, {});
  assert.doesNotMatch(JSON.stringify(profile.body), /privateToken|旧总结|旧合并/);
  t.mock.method(feishu(), "searchRecords", async () => [{ record_id: id, fields: {
    老师: state.names, 上课时间: start, 课程类型: "英语", 学生: { link_record_ids: state.ids }, 老师课程ID: "10:00-11:00｜示例学生｜英语",
  } }]);
  const list = (await get("/lessons")).body.lessons;
  assert.equal(list[0].id, id);
  assert.doesNotMatch(JSON.stringify(list[0]), /privateToken|旧总结|旧内容/);
  assert.deepEqual(list[1].sources, []);
  state.doc.teacherOpenId = me;
  state.names = ["改派老师"];
  assert.equal((await get(review)).status, 200);
  assert.equal((await get(detail)).body.transcript, "旧转写");
  state.doc.teacherOpenId = old;
  state.names = ["原老师", lesson.owner];
  state.ids = ["recOriginal"];
  assert.equal((await get(review)).status, 200);
  assert.equal((await get(detail)).body.transcript, "旧转写");
  assert.equal((await get("/wb/students/recOriginal")).body.reps[id].sum, "旧总结");
  for (const stored of [null, []]) {
    state.doc.studentIds = stored;
    for (const ids of [[], ["recStudent"], ["recStudent", "recExtra"]]) {
      state.ids = ids;
      assert.equal((await get(review)).status, 404);
      assert.equal((await get(detail)).status, 404);
      assert.doesNotMatch(JSON.stringify((await get("/lessons")).body), /旧总结|旧内容/);
      if (ids.length) assert.deepEqual((await get("/wb/students/recStudent")).body.reps, {});
    }
    state.ids = ["recStudent"];
    state.who = other;
    assert.deepEqual((await get(detail)).body.studentIds, []);
    state.who = me;
    state.doc.teacherOpenId = me;
    const own = (await get(detail)).body;
    assert.deepEqual([own.transcript, own.studentIds, own.capabilities.canReplace], ["旧转写", [], false]);
    assert.equal((await get(review)).status, 200);
    const signed = await audio("sign", { ...input, baseVersion: 1, isReplace: true });
    assert.deepEqual([signed.status, signed.body.error], [409, "STUDENT_CHANGED"]);
    state.doc.teacherOpenId = old;
  }
  assert.equal(state.saved, null);
});

test("已有主行按学生、老师和代次隔离旧任务，活跃冲突只展示占用", async t => {
  const state = mockCloud(t);
  const get = async () => (await api("/admin/lessons/" + id, undefined, {}, {}, "GET")).body;
  state.doc = { ...lesson, _id: id, kind: "lesson", teacherOpenId: me, studentIds: state.ids, stage: "done", generation: 2, audioVersion: 1 };
  for (const mismatch of [{ studentIds: ["recOld"] }, { teacherOpenId: other }, { generation: 1 }]) {
    state.task = { ...upload, generation: 2, fileName: "旧学生隐私.mp3", ...mismatch };
    for (const status of ["failed", "signing"]) {
      state.task.status = status;
      const detail = await get();
      assert.deepEqual([detail.activeManualUpload, detail.uploadConflict, detail.capabilities.canReplace], [null, status === "signing", status === "failed"]);
      assert.doesNotMatch(JSON.stringify(detail), /旧学生隐私|mu_aaaa/);
    }
  }
  state.task = { ...upload, generation: 2, status: "failed" };
  assert.equal((await get()).activeManualUpload.fileName, upload.fileName);
});

test("无主行与移除课的确认身份漂移均拒签，旧任务只保留无文件名的占用提示", async t => {
  const state = mockCloud(t);
  const get = async () => (await api("/admin/lessons/" + id, undefined, {}, {}, "GET")).body;
  state.task.fileName = "旧学生隐私.mp3";
  for (const generation of [1, 3]) {
    state.doc = generation === 1 ? null : { _id: id, kind: "lesson", stage: "removed", generation, audioVersion: 4 };
    state.ids = ["recStudent"];
    const before = await get();
    assert.deepEqual(before.studentIds, state.ids);
    assert.equal(before.lessonGeneration, generation);
    state.ids = ["recAnother"];
    const result = await audio("sign", { ...input, expectedStudentIds: before.studentIds,
      expectedStudent: before.student, expectedGeneration: generation });
    assert.deepEqual([result.status, result.body.error], [409, "STUDENT_CHANGED"]);
    assert.equal(state.saved, null);
    const after = await get();
    assert.equal(after.activeManualUpload, null);
    assert.equal(after.uploadConflict, true);
    assert.equal(after.capabilities.canUpload, false);
    assert.doesNotMatch(JSON.stringify(after), /旧学生隐私|mu_aaaa/);
    assert.equal((await audio("sign", { ...input, expectedStudentIds: state.ids, expectedGeneration: generation + 1 })).body.error, "STALE");
  }
  state.doc = { ...lesson, kind: "lesson", stage: "done", studentIds: state.ids, teacherOpenId: me, audioVersion: 1 };
  for (const expected of [{ expectedStudentIds: ["recWrong"] }, { expectedStudent: "其他学生" }])
    assert.equal((await audio("sign", { ...input, isReplace: true, baseVersion: 1, expectedStudentIds: state.ids, ...expected })).body.error, "STUDENT_CHANGED");
});

test("网页和桌面并发保存相同总结基线时只有一次成功，旧桌面无基线仍可保存", async t => {
  const state = mockCloud(t);
  state.doc = { ...lesson, _id: id, teacherOpenId: me, kind: "lesson", stage: "done", audioVersion: 4, summary: "原总结" };
  const save = (prefix: string, text: string, base?: string) =>
    api(prefix + "/lessons/" + id + "/summary", { text, base, audioVersion: 4 }, {}, {}, "PUT");
  const responses = await Promise.all([save("/admin", "网页", sha256("原总结")), save("", "桌面", sha256("原总结"))]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal(responses.find(r => r.status === 409)!.body.error, "STALE");
  assert.equal(state.doc.editedSummary, responses[0].status === 200 ? "网页" : "桌面");
  assert.equal((await save("", "旧桌面")).status, 200);
  assert.equal(state.doc.editedSummary, "旧桌面");
});
test("手动替换重抽旧档案，写作 503 后不得以旧候选发布", async t => {
  const state = mockCloud(t);
  Object.assign(process.env, { AI_API_KEY: "offline", AI_MODEL: "offline", AI_BASE_URL: "https://offline.invalid" });
  const dm = t.mock.method(feishu(), "sendMessage", async () => ({}));
  const original = { reportToken: "原链接", editedSummary: "教师手改稿" };
  state.doc = { ...original };
  Object.assign(state.task, {
    status: "summarizing", isReplace: true, asrTaskId: 2, audioSec: 600, styleAt: 100,
    transcript: "[老师 00:00-10:00] 练习复述", archive: { rules: 2 },
    summary: "旧稿只打印", report: { topic: "打印" },
  });
  const publishes = () => state.calls.filter(c => c.includes("publish_manual_upload")).length;
  state.writingFails = true;
  await manual.processManualUpload(uid);
  assert.equal(state.task.archive.rules, L.ARCHIVE_RULES);
  assert.equal(state.task.attempts, 1);
  assert.deepEqual([state.task.summary, state.task.report], [null, null]);
  assert.deepEqual(state.doc, original);
  assert.deepEqual([publishes(), dm.mock.callCount()], [0, 0]);
  state.writingFails = false;
  await manual.processManualUpload(uid);
  await manual.processManualUpload(uid);
  assert.equal(state.task.status, "published");
  assert.deepEqual([publishes(), dm.mock.callCount()], [1, 1]);
  assert.equal(state.task.summary, "今天练习复述。");
  assert.equal(state.task.report.topic, "复述");
});

test("手动上传归章跨轮次连续两次 503，保留草稿并由程序归章，只发布一次", async t => {
  const state = mockCloud(t);
  Object.assign(process.env, { AI_API_KEY: "offline", AI_MODEL: "offline", AI_BASE_URL: "https://offline.invalid" });
  const dm = t.mock.method(feishu(), "sendMessage", async () => ({}));
  Object.assign(state.task, {
    status: "summarizing", asrTaskId: 2, audioSec: 600, styleAt: 100,
    transcript: "[老师 00:00-10:00] 练习复述",
  });
  state.chapterFails = true;
  await manual.processManualUpload(uid);
  assert.equal(state.task.reportRun.draft.parentSummary, "今天练习复述。");
  assert.deepEqual([state.chapterCalls, state.task.attempts, dm.mock.callCount()], [1, 1, 0]);
  state.writingFails = true;
  await manual.processManualUpload(uid);
  assert.equal(state.task.status, "published");
  assert.equal(state.task.report.chapters[0].title, "复述");
  assert.deepEqual([state.chapterCalls, dm.mock.callCount(), state.calls.filter(c => c.includes("publish_manual_upload")).length], [2, 1, 1]);
});
