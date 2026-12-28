import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import * as L from "../src/server/logic";
import * as R from "../src/server/risks";
import { refused } from "../src/web/snapshot";
import { riskFingerprint, riskLessonTitle } from "../src/admin/risks";
import * as analyzeMod from "../functions/classroom-api/review/analyze.cjs";
import * as jobsMod from "../functions/classroom-api/review/jobs.cjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function sampleTranscript(count: number): string {
  return Array.from({ length: count }, (_, i) => {
    const start = i * 10;
    const end = start + 8;
    const mm = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
    const speaker = i % 3 === 1 ? "学生" : "老师";
    return `[${speaker} ${mm(start)}-${mm(end)}] 第${i}句对话内容`;
  }).join("\n");
}

test("decideTeacherVotes: 3票全过/多数票/三票互异omit/非法type判omit/keyLines校验与回退", () => {
  const finding = {
    evidence: [
      { line: 5, speaker: "学生" },
      { line: 6, speaker: "老师" },
      { line: 7, speaker: "学生" },
    ],
  };

  // 全票 B + keyLines 共识
  assert.deepEqual(
    analyzeMod.decideTeacherVotes(
      [
        { decision: "keep", type: "B", keyLines: [6] },
        { decision: "keep", type: "B", keyLines: [6, 999] }, // 越界行被过滤
        { decision: "keep", type: "B", keyLines: [6] },
      ],
      finding,
      20,
    ),
    { teacher: true, teacherType: "B", keyLines: [6] },
  );

  // 多数票（B, C, B → B）
  assert.deepEqual(
    analyzeMod.decideTeacherVotes(
      [
        { decision: "keep", type: "B", keyLines: [6] },
        { decision: "keep", type: "C", keyLines: [6] },
        { decision: "keep", type: "B", keyLines: [] },
      ],
      finding,
      20,
    ),
    { teacher: true, teacherType: "B", keyLines: [6] },
  );

  // 三票互异（A/B/C 各 1）保守 omit
  assert.equal(
    analyzeMod.decideTeacherVotes(
      [
        { decision: "keep", type: "A", keyLines: [6] },
        { decision: "keep", type: "B", keyLines: [6] },
        { decision: "keep", type: "C", keyLines: [6] },
      ],
      finding,
      20,
    ),
    null,
  );

  // 单票 keep 但 type 非法 → omit
  assert.equal(
    analyzeMod.decideTeacherVotes(
      [
        { decision: "keep", type: "B", keyLines: [6] },
        { decision: "keep", type: "D", keyLines: [6] },
        { decision: "keep", type: "B", keyLines: [6] },
      ],
      finding,
      20,
    ),
    null,
  );

  // 无有效 keyLines 时回退到非「学生」evidence 行（第 6 行）
  assert.deepEqual(
    analyzeMod.decideTeacherVotes(
      [
        { decision: "keep", type: "A", keyLines: [18] }, // 不在 evidence ±2 窗口内
        { decision: "keep", type: "A" },
        { decision: "keep", type: "A", keyLines: [] },
      ],
      finding,
      20,
    ),
    { teacher: true, teacherType: "A", keyLines: [6] },
  );
});

test("verifyForTeacher: 0候选落none / 预算不足落skipped / 单路失败仅重试失败路 / 重试仍失败保底主分析", async () => {
  const transcript = sampleTranscript(20);
  const lines = analyzeMod.parseTranscript(transcript);
  const groups = analyzeMod.batches(lines, []);

  // 1. 0 候选 → none
  const usageNone: Record<string, unknown> = {};
  const general = [{ id: "g1", priority: "一般", category: "课堂用语", evidence: [{ line: 6, ...lines[6] }] }];
  const outNone = await analyzeMod.verifyForTeacher(general, lines, groups, usageNone, Date.now() + 60_000);
  assert.equal(usageNone.teacherReview, "none");
  assert.equal(outNone.length, 1);

  const cand = [
    { id: "u1", priority: "紧急", category: "师生交往边界", evidence: [{ line: 6, ...lines[6] }] },
    { id: "i1", priority: "重要", category: "学习任务安排", evidence: [{ line: 10, ...lines[10] }] }, // 非课堂用语，不参选
  ];

  // 2. 预算不足 → skipped
  const usageSkip: Record<string, unknown> = {};
  const outSkip = await analyzeMod.verifyForTeacher(cand, lines, groups, usageSkip, Date.now() + 10_000);
  assert.equal(usageSkip.teacherReview, "skipped");
  assert.equal(usageSkip.teacherReviewError, "BUDGET_EXHAUSTED");
  assert.equal(outSkip.length, 2);

  // 3. 第 1 路全 omit 即短路（只发 1 次调用，省 2/3 token）
  let omitCalls = 0;
  const usageShort: Record<string, unknown> = {};
  const outShort = await analyzeMod.verifyForTeacher(
    cand,
    lines,
    groups,
    usageShort,
    Date.now() + 120_000,
    async () => {
      omitCalls++;
      return JSON.stringify({ decisions: [{ index: 0, decision: "omit", type: "", keyLines: [], reason: "玩笑" }] });
    },
  );
  assert.equal(omitCalls, 1);
  assert.equal(usageShort.teacherReview, "ok");
  assert.equal(usageShort.teacherKept, 0);
  assert.equal((outShort[0] as any).teacher, undefined);

  // 4. 第 1 路 keep → 2/3 路并行；若其中 1 路失败仅重试失败路（共 1 + 2 + 1 = 4 次）
  let calls = 0;
  const usageRetry: Record<string, unknown> = {};
  const outOk = await analyzeMod.verifyForTeacher(
    cand,
    lines,
    groups,
    usageRetry,
    Date.now() + 120_000,
    async () => {
      calls++;
      if (calls === 2) throw new Error("MODEL_HTTP_502");
      return JSON.stringify({ decisions: [{ index: 0, decision: "keep", type: "A", keyLines: [6], reason: "ok" }] });
    },
  );
  assert.equal(calls, 4);
  assert.equal(usageRetry.teacherReview, "ok");
  assert.equal(usageRetry.teacherKept, 1);
  assert.equal((outOk[0] as any).teacher, true);
  assert.equal((outOk[0] as any).teacherType, "A");
  assert.deepEqual((outOk[0] as any).keyLines, [6]);
  assert.equal((outOk[1] as any).teacher, undefined);

  // 5. 全部失败 → failed，照常保留主管 findings
  const usageFail: Record<string, unknown> = {};
  const outFail = await analyzeMod.verifyForTeacher(
    cand,
    lines,
    groups,
    usageFail,
    Date.now() + 120_000,
    async () => {
      throw new Error("MODEL_HTTP_429");
    },
  );
  assert.equal(usageFail.teacherReview, "failed");
  assert.equal(usageFail.teacherReviewError, "MODEL_HTTP_429");
  assert.equal(outFail.length, 2);
  assert.equal((outFail[0] as any).teacher, undefined);
});

test("matchSourceTranscript: 按 source_hash 匹配 rawTranscript/transcript，二次编辑失配返回 null", () => {
  const t0 = "[老师 00:00-00:05] 原文";
  const t1 = "[老师 00:00-00:05] 改过一次";
  const t2 = "[老师 00:00-00:05] 改过两次";
  assert.equal(jobsMod.matchSourceTranscript({ rawTranscript: t0, transcript: t1 }, sha256(t0)), t0);
  assert.equal(jobsMod.matchSourceTranscript({ rawTranscript: t0, transcript: t1 }, sha256(t1)), t1);
  assert.equal(jobsMod.matchSourceTranscript({ rawTranscript: t0, transcript: t2 }, sha256(t1)), null);
});

test("risks.ts: next 白名单、过期边界、音频 TTL 截断、前后文切分与 >11 句拆段", () => {
  // next 白名单
  assert.equal(R.sanitizeRiskNext("/risks"), "/risks");
  assert.equal(R.sanitizeRiskNext("/risks/recAbc123"), "/risks/recAbc123");
  assert.equal(R.sanitizeRiskNext("/risks/adhoc-0123456789abcdef"), "/risks/adhoc-0123456789abcdef");
  assert.equal(R.sanitizeRiskNext("/risks/merged-0123456789abcdef"), null);
  assert.equal(R.sanitizeRiskNext("https://evil.example/risks"), null);
  assert.equal(R.sanitizeRiskNext("//evil.example"), null);
  assert.equal(R.sanitizeRiskNext("/lessons/recAbc123"), null);

  // 过期与 TTL 截断
  const now = 1_800_000_000_000;
  assert.equal(R.isRiskLessonExpired({ startAt: now - L.AUDIO_KEEP_MS, audioDeletedAt: null }, now), true);
  assert.equal(R.isRiskLessonExpired({ startAt: now - L.AUDIO_KEEP_MS + 1, audioDeletedAt: null }, now), false);
  assert.equal(R.isRiskLessonExpired({ startAt: now - 1000, audioDeletedAt: now }, now), true);
  assert.equal(R.riskAudioTtlSec(now - L.AUDIO_KEEP_MS + 120_000, now), 120);
  assert.equal(R.riskAudioTtlSec(now - 1000, now), 3600);
  assert.equal(R.riskAudioTtlSec(now - L.AUDIO_KEEP_MS, now), 1);

  // 可播音频白名单
  assert.equal(R.isPlayableAudioFile("rec1", "rec1/merged.mp3"), true);
  assert.equal(R.isPlayableAudioFile("rec1", "rec1/early.mp3"), true);
  assert.equal(R.isPlayableAudioFile("rec1", "rec2/merged.mp3"), false);
  assert.equal(R.isPlayableAudioFile("rec1", null), false);

  // 原文匹配与 differsFromEdited
  const raw = sampleTranscript(35);
  const edited = raw.replace("第10句对话内容", "第10句改后内容");
  const resEdited = R.resolveRiskTranscript({ rawTranscript: raw, transcript: edited }, sha256(raw));
  assert.equal(resEdited.differsFromEdited, true);
  assert.equal(resEdited.parsed?.length, 35);
  const resSame = R.resolveRiskTranscript({ rawTranscript: null, transcript: raw }, sha256(raw));
  assert.equal(resSame.differsFromEdited, false);

  // lineB - lineA = 11 不拆段（窗口相邻不省句）
  const cardNoSplit = R.buildTeacherRiskCard(
    { id: "f1", type: "B", evidence: [{ line: 10 }, { line: 21 }], keyLines: [10, 21] },
    resEdited.parsed,
  )!;
  assert.equal(cardNoSplit.segments.length, 1);
  assert.equal(cardNoSplit.segments[0].lines[0].line, 5);
  assert.equal(cardNoSplit.segments[0].lines.at(-1)!.line, 26);

  // lineB - lineA = 12 拆成 2 段，中间省略 1 句（第 16 行）
  const cardSplit = R.buildTeacherRiskCard(
    { id: "f2", type: "C", evidence: [{ line: 10 }, { line: 22 }], keyLines: [10, 22] },
    resEdited.parsed,
  )!;
  assert.equal(cardSplit.segments.length, 2);
  assert.equal(cardSplit.segments[0].lines.at(-1)!.line, 15);
  assert.equal(cardSplit.segments[1].lines[0].line, 17);
  assert.equal(cardSplit.segments[1].omittedBefore, 1);
  assert.equal(cardSplit.segments[1].gapSecBefore, 12); // 第17句 start=170 - 第15句 end=158

  // 确认白名单结构不含任何主管字段
  const serialized = JSON.stringify(cardSplit);
  for (const forbidden of ["priority", "category", "title", "check", "owner", "note", "history"]) {
    assert.equal(serialized.includes(`"${forbidden}"`), false, `不应含主管字段 ${forbidden}`);
  }

  // 原文无法匹配时降级用 evidence 本身
  const fallback = R.buildTeacherRiskCard(
    { id: "f3", type: "A", evidence: [{ line: 2, speaker: "老师", start: 20, end: 25, text: "原话" }] },
    null,
  )!;
  assert.equal(fallback.segments.length, 1);
  assert.equal(fallback.segments[0].lines[0].text, "原话");
  assert.equal(fallback.segments[0].lines[0].hit, true);
});

test("logic.ts: toLesson 合课搭档不泄露 riskCount，adhocLesson 仅 adhoc 挂 riskCount", () => {
  const sched: L.ScheduleLesson = {
    id: "rec100",
    student: "测试学生",
    course: "雅思口语",
    teachers: ["张老师", "李老师"],
    location: "文定",
    startAt: 1_800_000_000_000,
    endAt: 1_800_003_600_000,
    cancelled: false,
  };
  const doc = {
    _id: "rec100",
    teacherOpenId: "ou_teacher_a",
    teacherName: "张老师",
    kind: "lesson" as const,
    student: "测试学生",
    course: "雅思口语",
    location: "文定",
    startAt: sched.startAt,
    endAt: sched.endAt,
    stage: "done" as const,
    attempts: 0,
    lockedUntil: 0,
    segments: {},
    copied: false,
    summary: "今日课堂表现很好",
    createdAt: sched.startAt,
    updatedAt: sched.endAt,
  };
  const mine = L.toLesson(sched, doc, "https://app.jsjy.asia/classroom/report.html", "ou_teacher_a", 2);
  assert.equal(mine.riskCount, 2);
  const partner = L.toLesson(sched, doc, "https://app.jsjy.asia/classroom/report.html", "ou_teacher_b", 2);
  assert.equal(partner.riskCount, undefined);

  const adhoc = L.adhocLesson({ ...doc, _id: "adhoc-0123456789abcdef", kind: "adhoc", course: "补习" }, "https://app.jsjy.asia/classroom/report.html", 3);
  assert.equal(adhoc.riskCount, 3);
  const meeting = L.adhocLesson({ ...doc, _id: "adhoc-fedcba9876543210", kind: "meeting", course: "周会" }, "https://app.jsjy.asia/classroom/report.html", 3);
  assert.equal(meeting.riskCount, undefined);
});

test("snapshot.ts 与前端 risks 辅助函数：410 拒读旧快照、标题兜底与指纹排序", () => {
  assert.equal(refused({ status: 410 }), true);
  assert.equal(refused({ status: 404 }), true);
  assert.equal(refused({ status: 500 }), false);
  assert.equal(riskLessonTitle({ student: "", course: "", kind: "adhoc" }), "随时录制");
  assert.equal(riskLessonTitle({ student: "", course: "口语模考", kind: "adhoc" }), "口语模考");
  assert.equal(riskLessonTitle({ student: "测试学生", course: "托福阅读", kind: "lesson" }), "测试学生 · 托福阅读");
  assert.equal(riskFingerprint([{ id: "b" }, { id: "a" }]), "a,b");
});

test("迁移 SQL 契约校验：单一触发器、3 个只读 RPC、精准 dismiss 继承与权限回收", () => {
  const sql = fs.readFileSync(path.join(appRoot, "migrations/202612280002_classroom_risk_teacher.sql"), "utf8");
  assert.match(sql, /drop trigger if exists classroom_content_review_enqueue/);
  assert.match(sql, /drop trigger if exists fupan_track_source/);
  assert.match(sql, /create trigger classroom_review_sync_source/);
  assert.match(sql, /public\.teacher_risk_lessons\(p_teacher text, p_since bigint\)/);
  assert.match(sql, /public\.teacher_risk_counts\(p_teacher text, p_since bigint\)/);
  assert.match(sql, /public\.teacher_risk_lesson_items\(p_teacher text, p_lesson text, p_since bigint\)/);
  assert.match(sql, /create index if not exists classroom_content_reviews_teacher_risk_idx/);
  assert.match(sql, /r\.findings @> '\[\{"teacher": true\}\]'::jsonb/);
  assert.match(sql, /and prior\.result = 'dismiss'/);
  assert.match(sql, /revoke all on function[\s\S]*from public, anon, authenticated/);
  assert.equal(/from public\.fupan_current_reviews/.test(sql), false, "不得从 fupan_current_reviews 查，避免 DISTINCT ON 优化屏障");
});

test("classroom-api 路由集成：鉴权隔离、先鉴权再410、白名单字段、30天内0条与登录state.next透传", async (t) => {
  const envBackup = { ...process.env };
  Object.assign(process.env, {
    CLOUDBASE_ENV_ID: "env",
    CLOUDBASE_API_KEY: "key",
    REPORT_BASE_URL: "https://app.jsjy.asia/classroom/report.html",
    API_BASE_URL: "https://app.jsjy.asia/classroom-api",
    FEISHU_APP_ID: "app_id",
    FEISHU_APP_SECRET: "app_secret",
    ADMIN_OPEN_IDS: "ou_admin_0001",
  });
  t.after(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in envBackup)) delete process.env[k];
    }
    Object.assign(process.env, envBackup);
  });

  const { main, sha256: apiHash } = await import("../functions/classroom-api/index");
  const now = Date.now();
  const rawText = sampleTranscript(20);
  const editedText = rawText.replace("第6句对话内容", "第6句温和修改");
  const rawHash = sha256(rawText);

  const sessions: Record<string, any> = {
    [apiHash("tok_admin")]: { _id: apiHash("tok_admin"), openId: "ou_admin_0001", name: "超管", scheduleName: "超管", expiresAt: now + 3600_000 },
    [apiHash("tok_teacher")]: { _id: apiHash("tok_teacher"), openId: "ou_teacher_001", name: "张老师", scheduleName: "张", expiresAt: now + 3600_000 },
  };
  const lessons: Record<string, any> = {
    recMine: {
      _id: "recMine", teacherOpenId: "ou_teacher_001", student: "测试学生", course: "雅思", kind: "lesson",
      startAt: now - 3600_000, endAt: now, audioSec: 3600, mergedFileId: "recMine/merged.mp3",
      audioDeletedAt: null, transcript: editedText, rawTranscript: rawText,
    },
    recExpired: {
      _id: "recExpired", teacherOpenId: "ou_teacher_001", student: "测试学生", course: "托福", kind: "lesson",
      startAt: now - L.AUDIO_KEEP_MS - 10_000, endAt: now - L.AUDIO_KEEP_MS, audioSec: 3600,
      mergedFileId: null, audioDeletedAt: now - 1000, transcript: rawText, rawTranscript: null,
    },
    recOtherExpired: {
      _id: "recOtherExpired", teacherOpenId: "ou_teacher_002", student: "他班学生", course: "数学", kind: "lesson",
      startAt: now - L.AUDIO_KEEP_MS - 10_000, endAt: now - L.AUDIO_KEEP_MS, audioSec: 3600,
      mergedFileId: null, audioDeletedAt: now - 1000, transcript: rawText, rawTranscript: null,
    },
    recDismissed: {
      _id: "recDismissed", teacherOpenId: "ou_teacher_001", student: "测试学生", course: "写作", kind: "lesson",
      startAt: now - 3600_000, endAt: now, audioSec: 1800, mergedFileId: null,
      audioDeletedAt: null, transcript: rawText, rawTranscript: null,
    },
  };
  let savedAuthRow: any = null;
  let signedTtl: number | null = null;
  let lastRpcTeacher: string | null = null;

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? "GET").toUpperCase();
    const ok = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });

    if (url.includes("/rdb/rest/classroom_admin_sessions")) {
      const m = /_id=eq\.([^&]+)/.exec(url);
      const row = m ? sessions[decodeURIComponent(m[1])] : undefined;
      return ok(row ? [row] : []);
    }
    if (url.includes("/rdb/rest/classroom_admins")) return ok([]);
    if (url.includes("/rdb/rest/classroom_auth") && method === "POST") {
      savedAuthRow = JSON.parse(String(init.body))[0];
      return ok(null, 201);
    }
    if (url.includes("/rdb/rest/classroom_lessons")) {
      const m = /_id=eq\.([^&]+)/.exec(url);
      const row = m ? lessons[decodeURIComponent(m[1])] : undefined;
      return ok(row ? [row] : []);
    }
    if (url.includes("/rdb/rest/rpc/teacher_risk_lessons")) {
      const params = JSON.parse(String(init.body));
      lastRpcTeacher = params.p_teacher;
      return ok(params.p_teacher === "ou_teacher_001" ? [{
        lessonId: "recMine", student: "测试学生", course: "雅思", kind: "lesson",
        startAt: lessons.recMine.startAt, endAt: lessons.recMine.endAt, audioSec: 3600,
        items: [{ id: "f1", type: "B" }],
      }] : []);
    }
    if (url.includes("/rdb/rest/rpc/teacher_risk_lesson_items")) {
      const params = JSON.parse(String(init.body));
      if (params.p_lesson === "recMine") {
        return ok({
          sourceHash: rawHash,
          version: 2,
          items: [{ id: "f1", type: "B", evidence: [{ line: 6, speaker: "老师", start: 60, end: 68, text: "第6句对话内容" }], keyLines: [6] }],
        });
      }
      return ok({ sourceHash: rawHash, version: 2, items: [] });
    }
    if (url.includes("/v1/storages/object/sign/classroom/")) {
      signedTtl = JSON.parse(String(init.body)).expiresIn;
      return ok({ fullSignedURL: "https://cos.example/recMine/merged.mp3?sign=ok" });
    }
    throw new Error(`未预期的请求: ${method} ${url}`);
  });

  const callHttp = async (e: Parameters<typeof main>[0]) => (await main(e)) as { statusCode: number; body: string };

  // 1. 管理员不切视角访问 /admin/risks → 只查 ou_admin_0001 本人（绝不查全校）
  const rAdminSelf = await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/risks", headers: { authorization: "Bearer tok_admin" } });
  assert.equal(rAdminSelf.statusCode, 200);
  assert.equal(lastRpcTeacher, "ou_admin_0001");
  assert.deepEqual(JSON.parse(rAdminSelf.body).lessons, []);

  // 2. 管理员切视角到 ou_teacher_001 → 看到张老师的课
  const rAdminViewAs = await callHttp({
    httpMethod: "GET", path: "/classroom-api/admin/risks",
    headers: { authorization: "Bearer tok_admin", "x-view-as": "ou_teacher_001" },
  });
  assert.equal(rAdminViewAs.statusCode, 200);
  assert.equal(lastRpcTeacher, "ou_teacher_001");
  assert.equal(JSON.parse(rAdminViewAs.body).lessons.length, 1);

  // 3. 管理员不切视角访问他人已过期课 → 先鉴权回 404（绝不泄露 410 防枚举，绝不复用 canSee/canOpen）
  const rEnum = await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/risks/recOtherExpired", headers: { authorization: "Bearer tok_admin" } });
  assert.equal(rEnum.statusCode, 404);

  // 4. 老师访问本人已过期课 → 回 410 EXPIRED，不含任何提醒和 audioUrl
  const rExp = await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/risks/recExpired", headers: { authorization: "Bearer tok_teacher" } });
  assert.equal(rExp.statusCode, 410);
  assert.equal(JSON.parse(rExp.body).error, "EXPIRED");

  // 5. 老师访问本人有效课（已改转写）→ 原文切出未洗白原话 + differsFromEdited=true + TTL<=3600 + 无主管字段
  const rMine = await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/risks/recMine", headers: { authorization: "Bearer tok_teacher" } });
  assert.equal(rMine.statusCode, 200);
  const mineBody = JSON.parse(rMine.body);
  assert.equal(mineBody.differsFromEdited, true);
  assert.equal(mineBody.audioUrl, "https://cos.example/recMine/merged.mp3?sign=ok");
  assert.ok(signedTtl !== null && signedTtl <= 3600 && signedTtl >= 1);
  assert.equal(mineBody.items[0].segments[0].lines.find((l: any) => l.line === 6).text, "第6句对话内容");
  for (const forbidden of ["priority", "category", "title", "check", "owner", "note", "history"]) {
    assert.equal(rMine.body.includes(`"${forbidden}"`), false);
  }

  // 6. 30 天内但提醒已被主管排除（0 条）且无合法录音 → 200 items=[] + audioUrl=null
  const rZero = await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/risks/recDismissed", headers: { authorization: "Bearer tok_teacher" } });
  assert.equal(rZero.statusCode, 200);
  const zeroBody = JSON.parse(rZero.body);
  assert.deepEqual(zeroBody.items, []);
  assert.equal(zeroBody.audioUrl, null);

  // 7. /admin/boot?risks=1&risk=recMine 一次请求同时返回列表与详情（把 3 次请求压为 1 次）
  const rBootRisk = await callHttp({
    httpMethod: "GET",
    path: "/classroom-api/admin/boot",
    queryStringParameters: { risks: "1", risk: "recMine" },
    headers: { authorization: "Bearer tok_teacher" },
  });
  assert.equal(rBootRisk.statusCode, 200);
  const bootBody = JSON.parse(rBootRisk.body);
  assert.equal(bootBody.risks.length, 1);
  assert.equal(bootBody.riskDetail.id, "recMine");
  assert.equal(bootBody.riskDetail.status, 200);
  assert.equal(bootBody.riskDetail.data.items.length, 1);

  // 8. /admin/login?next=... 仅透传合法 /risks 路径，拒绝外部链接与 workbench
  await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/login", queryStringParameters: { next: "/risks/recMine" } });
  assert.equal(savedAuthRow.next, "/risks/recMine");
  await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/login", queryStringParameters: { next: "https://evil.com" } });
  assert.equal(savedAuthRow.next, undefined);
  await callHttp({ httpMethod: "GET", path: "/classroom-api/admin/login", queryStringParameters: { to: "workbench", next: "/risks/recMine" } });
  assert.equal(savedAuthRow.next, undefined);
});
