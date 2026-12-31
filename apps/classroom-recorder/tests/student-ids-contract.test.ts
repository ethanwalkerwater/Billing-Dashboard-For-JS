/**
 * 飞书多维表格双接口契约 + studentIds 端到端建档/合并 + 存量回填迁移 + 回填脚本回归测试。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as L from "../src/server/logic";
import * as W from "../src/server/workbench";
import { feishuGetRecord, feishuSearchRecord } from "./feishu-contract";

const scriptMod = (await import("../scripts/backfill-student-ids.mjs" as string)) as {
  fetchFeishuRecord: (token: string, recordId: string, opts?: Record<string, unknown>) => Promise<{ status: string; code?: unknown; record?: any }>;
  fetchFeishuRecordsBatch: (token: string, recordIds: string[], opts?: Record<string, unknown>) => Promise<Map<string, { status: string; code?: unknown; record?: any }>>;
  parseLinkField: (value: unknown) => { ids: string[]; malformed: boolean };
  runBackfill: (opts?: Record<string, unknown>) => Promise<{ ok: boolean; result: Record<string, any> }>;
  runCheck: (opts?: Record<string, unknown>) => Promise<{ ok: boolean; result: Record<string, any> }>;
  runVerifyLive: (opts?: Record<string, unknown>) => Promise<{ ok: boolean; result: Record<string, any> }>;
};
const { fetchFeishuRecord, fetchFeishuRecordsBatch, parseLinkField: scriptParseLinkField, runBackfill, runCheck, runVerifyLive } = scriptMod;

Object.assign(process.env, {
  CLOUDBASE_ENV_ID: "env",
  CLOUDBASE_API_KEY: "key",
  FEISHU_APP_ID: "app",
  FEISHU_APP_SECRET: "sec",
  SCHEDULE_APP_TOKEN: "sapp",
  SCHEDULE_TABLE_ID: "stable",
  TEACHER_APP_TOKEN: "tapp",
  TEACHER_TABLE_ID: "ttable",
  REPORT_BASE_URL: "https://x/report.html",
  API_BASE_URL: "https://x/api",
});
const { main, sha256 } = await import("../functions/classroom-api/index");

const START = Date.UTC(2026, 11, 30, 6, 30);

test("飞书 GET /records/:id 与 POST /records/search 的关联学生解析结果完全一致", () => {
  const getRec = feishuGetRecord("rec001", {
    teachers: ["示例老师"],
    studentIds: ["recStuB", "recStuA", "recStuA"],
    student: "示例学生",
    course: "Alevel数学",
    location: "校区A",
    startAt: START,
    endAt: START + 2 * L.HOUR,
    hours: 2,
  });
  const searchRec = feishuSearchRecord("rec001", {
    teachers: ["示例老师"],
    studentIds: ["recStuB", "recStuA"],
    student: "示例学生",
    course: "Alevel数学",
    location: "校区A",
    startAt: START,
    endAt: START + 2 * L.HOUR,
    hours: 2,
  });

  const pGet = L.parseScheduleRecord(getRec)!;
  const pSearch = L.parseScheduleRecord(searchRec)!;
  assert.deepEqual(pGet.studentIds, ["recStuA", "recStuB"]);
  assert.deepEqual(pSearch.studentIds, ["recStuA", "recStuB"]);
  assert.deepEqual(pGet, pSearch);

  const wGet = W.parseLesson(getRec)!;
  const wSearch = W.parseLesson(searchRec)!;
  assert.deepEqual(wGet[3], ["recStuA", "recStuB"]);
  assert.deepEqual(wSearch[3], ["recStuA", "recStuB"]);
  assert.deepEqual(wGet, wSearch);

  const multiElem = L.readLinkIds([{ record_ids: ["rec2"], text: "乙" }, { record_ids: ["rec1"], text: "甲" }]);
  assert.deepEqual(multiElem, ["rec1", "rec2"]);
});

test("parseLinkField / isUnparsedLinkField 严防残缺子集并区分合法空关联（运行时与脚本一致）", () => {
  for (const okEmpty of [null, undefined, "", [], { link_record_ids: [] }, { record_ids: [] }, [{ record_ids: [] }]]) {
    assert.deepEqual(L.parseLinkField(okEmpty), { ids: [], malformed: false }, JSON.stringify(okEmpty));
    assert.deepEqual(scriptParseLinkField(okEmpty), { ids: [], malformed: false }, JSON.stringify(okEmpty));
    assert.equal(L.isUnparsedLinkField(okEmpty), false);
  }
  for (const valid of [{ link_record_ids: ["rec1"] }, [{ record_ids: ["rec1"], text: "甲" }]]) {
    assert.deepEqual(L.parseLinkField(valid), { ids: ["rec1"], malformed: false }, JSON.stringify(valid));
    assert.deepEqual(scriptParseLinkField(valid), { ids: ["rec1"], malformed: false }, JSON.stringify(valid));
    assert.equal(L.isUnparsedLinkField(valid), false);
  }
  // 含部分残缺元素、混入空元素、非字符串 ID、空白 ID 或同时含冲突身份字段时，必须整体判 malformed 且返回 []
  const malformedCases = [
    [{ record_ids: ["recA"] }, { ids: ["recB"] }],
    [{ record_ids: ["recA"] }, { record_ids: [], text: "乙" }],
    [{ record_ids: ["recA"] }, { value: null, text: "乙" }],
    [{ record_ids: ["recA"], link_record_ids: ["recB"] }],
    [{ record_ids: ["recA"], link_record_ids: [null] }],
    { value: [{ record_ids: ["recA"] }], link_record_ids: ["recB"] },
    [{ record_ids: [{ id: "recA" }] }],
    { link_record_ids: ["  "] },
    { record_ids: ["recA", ""] },
    [{ ids: ["rec1"], text: "甲" }],
    { unknown_ids: ["rec1"] },
    "纯文本学生名",
  ];
  for (const bad of malformedCases) {
    assert.deepEqual(L.parseLinkField(bad), { ids: [], malformed: true }, JSON.stringify(bad));
    assert.deepEqual(scriptParseLinkField(bad), { ids: [], malformed: true }, JSON.stringify(bad));
    assert.deepEqual(L.readLinkIds(bad), []);
    assert.equal(L.isUnparsedLinkField(bad), true);
  }
});

test("端到端：复现历史空 studentIds 合并 400，真实 GET /records/:id 建档与回填后合并 200", async (t) => {
  const now = Date.now();
  const me = "ou_teacher_demo";
  const store = new Map<string, Record<string, any>>();
  const session = { _id: sha256("tok"), openId: me, name: "示例老师", scheduleName: "示例老师", expiresAt: now + 60_000 };
  const ok = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });

  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit = {}) => {
    const url = decodeURIComponent(String(input));
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.includes("tenant_access_token")) return ok({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/records/recDemo1")) {
      return ok({ code: 0, data: { record: feishuGetRecord("recDemo1", { teachers: ["示例老师"], studentIds: ["recStu01"], student: "示例学生", course: "Alevel数学", startAt: now - 4 * L.HOUR, endAt: now - 2 * L.HOUR, hours: 2 }) } });
    }
    if (url.includes("/records/recDemo2")) {
      return ok({ code: 0, data: { record: feishuGetRecord("recDemo2", { teachers: ["示例老师"], studentIds: ["recStu01"], student: "示例学生", course: "Alevel数学", startAt: now - 2 * L.HOUR, endAt: now, hours: 2 }) } });
    }
    if (url.includes("/rdb/rest/classroom_sessions")) return ok([session]);
    if (url.includes("/rdb/rest/rpc/manual_desktop_guard")) return ok(null);
    if (url.includes("/object/upload/sign/classroom/")) return ok({ fullUrl: "https://storage/signed?token=t" });
    if (url.includes("/rdb/rest/classroom_lessons")) {
      if (method === "GET" && url.includes("_id=in.")) {
        const match = url.match(/_id=in\.\(([^)]+)\)/);
        const ids = match ? match[1].split(",").map((s) => s.replace(/^"|"$/g, "")) : [];
        return ok(ids.map((id) => store.get(id)).filter(Boolean));
      }
      if (method === "GET" && url.includes("_id=eq.")) {
        const id = url.match(/_id=eq\.([^&]+)/)?.[1] ?? "";
        const row = store.get(id);
        return ok(row ? [row] : []);
      }
      if (method === "GET" && url.includes("attempts=lt.")) return ok([]);
      if (method === "POST") {
        for (const r of body) if (!store.has(r._id)) store.set(r._id, { ...r });
        return ok(null, 201);
      }
      if (method === "PATCH") {
        if (url.includes("lockedUntil=lt.") && body.lockedUntil) return ok([]);
        const id = url.match(/_id=eq\.([^&]+)/)?.[1] ?? "";
        const row = store.get(id);
        if (row) Object.assign(row, body);
        return ok(row ? [row] : []);
      }
    }
    throw new Error(`未预料到的请求 ${method} ${url}`);
  });

  // 0) 复现故障：存量 NULL + PR#64 错写的 [] 无法合并，返回 400 NOT_MERGEABLE
  store.set("recLegacy1", { _id: "recLegacy1", teacherOpenId: me, student: "示例学生", studentIds: null, course: "Alevel数学", kind: "lesson", stage: "done", startAt: now - 4 * L.HOUR, endAt: now - 2 * L.HOUR, audioVersion: 0, summary: "s1", transcript: "t1" });
  store.set("recLegacy2", { _id: "recLegacy2", teacherOpenId: me, student: "示例学生", studentIds: [], course: "Alevel数学", kind: "lesson", stage: "done", startAt: now - 2 * L.HOUR, endAt: now, audioVersion: 0, summary: "s2", transcript: "t2" });
  const badRes: any = await main({
    httpMethod: "POST",
    path: "/classroom-api/merges/merged-1111111111111111",
    queryStringParameters: {},
    headers: { authorization: "Bearer tok" },
    body: JSON.stringify({ lessonIds: ["recLegacy1", "recLegacy2"] }),
  });
  assert.equal(badRes.statusCode, 400);
  assert.equal(JSON.parse(badRes.body).error, "NOT_MERGEABLE");

  // 回填后同一组合并成功
  store.get("recLegacy1")!.studentIds = ["recStu01"];
  store.get("recLegacy2")!.studentIds = ["recStu01"];
  const fixedRes: any = await main({
    httpMethod: "POST",
    path: "/classroom-api/merges/merged-1111111111111111",
    queryStringParameters: {},
    headers: { authorization: "Bearer tok" },
    body: JSON.stringify({ lessonIds: ["recLegacy1", "recLegacy2"] }),
  });
  assert.equal(fixedRes.statusCode, 200, fixedRes.body);

  // 1) 新课通过真实 GET /records/:id 建档自动写入非空 studentIds 并合并成功
  for (const id of ["recDemo1", "recDemo2"]) {
    const res: any = await main({
      httpMethod: "POST",
      path: `/classroom-api/lessons/${id}/part-url`,
      queryStringParameters: { n: "0", first: "1" },
      headers: { authorization: "Bearer tok", "x-device": "dev1" },
    });
    assert.equal(res.statusCode, 200, res.body);
    const created = store.get(id)!;
    assert.deepEqual(created.studentIds, ["recStu01"]);
    Object.assign(created, { stage: "done", audioVersion: 0, summary: "课堂总结", transcript: "老师：好" });
  }
  const mergeId = "merged-0123456789abcdef";
  const mergeRes: any = await main({
    httpMethod: "POST",
    path: `/classroom-api/merges/${mergeId}`,
    queryStringParameters: {},
    headers: { authorization: "Bearer tok" },
    body: JSON.stringify({ lessonIds: ["recDemo1", "recDemo2"] }),
  });
  assert.equal(mergeRes.statusCode, 200, mergeRes.body);
  assert.deepEqual(store.get(mergeId)!.studentIds, ["recStu01"]);
});

test("回填脚本 backfill-student-ids.mjs：错误分类重试、防串课护栏、条件 PATCH 冲突、合并行补齐、--check 翻页与空样本", async () => {
  // 1) fetchFeishuRecord：1254043 才判 not_found；1254290 退避重试并在耗尽后报错
  let rateCalls = 0;
  const rNotFound = await fetchFeishuRecord("tok", "recMissing", {
    appToken: "a",
    tableId: "t",
    sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ code: 1254043, msg: "not found" }), { status: 200 }),
  });
  assert.equal(rNotFound.status, "not_found");

  // 裸 HTTP 404（无 1254043 业务码）与 code=0 缺 record 正文都必须记为 error，不误判 not_found
  const rRaw404 = await fetchFeishuRecord("tok", "recRaw404", {
    appToken: "a",
    tableId: "t",
    sleep: async () => {},
    fetchImpl: async () => new Response("<html>404</html>", { status: 404 }),
  });
  assert.equal(rRaw404.status, "error");
  const rEmptyOk = await fetchFeishuRecord("tok", "recEmptyOk", {
    appToken: "a",
    tableId: "t",
    sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }),
  });
  assert.equal(rEmptyOk.status, "error");
  assert.equal(rEmptyOk.code, "MISSING_RECORD_BODY");

  // batch_get 批量拉取：必须传 automatic_fields=true，且精准区分正常记录、absent_record_ids、forbidden_record_ids
  let batchBody: any = null;
  const batchMap = await fetchFeishuRecordsBatch("tok", ["recB1", "recB2", "recB3"], {
    appToken: "a",
    tableId: "t",
    sleep: async () => {},
    fetchImpl: async (_url: string, init: any) => {
      batchBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            records: [feishuGetRecord("recB1", { studentIds: ["recStu1"], student: "甲", course: "数学", startAt: START })],
            absent_record_ids: ["recB2"],
            forbidden_record_ids: ["recB3"],
          },
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(batchBody?.automatic_fields, true, "batch_get 必须带 automatic_fields=true 才能返回公式列");
  assert.equal(batchMap.get("recB1")?.status, "ok");
  assert.equal(batchMap.get("recB2")?.status, "not_found");
  assert.equal(batchMap.get("recB3")?.status, "error");

  const rRateLimit = await fetchFeishuRecord("tok", "recBusy", {
    appToken: "a",
    tableId: "t",
    maxAttempts: 3,
    sleep: async () => {},
    fetchImpl: async () => {
      rateCalls += 1;
      return new Response(JSON.stringify({ code: 1254290, msg: "rate limit" }), { status: 200 });
    },
  });
  assert.equal(rateCalls, 3);
  assert.equal(rRateLimit.status, "error");
  assert.equal(rRateLimit.code, 1254290);

  // 2) runBackfill：直走 batch_get 链路 + 全部护栏（含 created=0、字符串 created、时长推算 endAt、空地点严格匹配）+ 冲突计数 + 补齐 merged 行
  const now = Date.now();
  const lessonRows: Record<string, any>[] = [
    { _id: "recOk", kind: "lesson", stage: "done", student: "学生唯一", studentIds: [], course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recConflict", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 7200_000, endAt: now - 3600_000, generation: 1, audioVersion: 0 },
    { _id: "recHomonym", kind: "lesson", stage: "done", student: "同名学生", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recSnapDiff", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recSnapMalformedEmpty", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recSnapMalformedNull", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recGroup", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recSnapSwap", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recNewStu", kind: "lesson", stage: "done", student: "新入档学生", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recZeroCreated", kind: "lesson", stage: "done", student: "零建档学生", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recStrLateCreated", kind: "lesson", stage: "done", student: "字符串晚建档", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recDurMismatch", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recLocBlankMismatch", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
    { _id: "recApiErr", kind: "lesson", stage: "done", student: "学生唯一", studentIds: null, course: "数学", location: "线上", startAt: now - 3600_000, endAt: now, generation: 1, audioVersion: 0 },
  ];
  const mergedRows: Record<string, any>[] = [
    { _id: "merged-aaaaaaaaaaaaaaaa", kind: "merged", stage: "done", student: "学生唯一", studentIds: null, sources: ["recOk", "adhoc-0000000000000001"], generation: 1, audioVersion: 0 },
  ];
  const adhocRow = { _id: "adhoc-0000000000000001", kind: "adhoc", stage: "done", student: "", studentIds: null };
  const patchUrls: string[] = [];

  // 2a) 已失效 roster（syncedAt=0）必须 fail-closed 中止回填
  await assert.rejects(
    () =>
      runBackfill({
        now,
        pg: async (_m: string, t: string, q: string) =>
          t === "wb_cache" && q.includes("offset=0")
            ? [{ key: "roster", syncedAt: 0, data: { rows: [{ id: "recStuUnique", name: "学生唯一", created: now - 30 * L.DAY }] } }]
            : [],
      }),
    /roster 快照/,
  );

  const mockPg = async (method: string, table: string, query: string, body?: any) => {
    if (table === "wb_cache") {
      assert.ok(query.includes("order=key.asc"), "wb_cache 读取必须分页排序");
      return query.includes("offset=0")
        ? [
            {
              key: "roster",
              syncedAt: now,
              data: {
                rows: [
                  { id: "recStuUnique", name: "学生唯一", created: now - 30 * L.DAY },
                  { id: "recStuNew", name: "新入档学生", created: now - 1000 },
                  { id: "recStuZero", name: "零建档学生", created: 0 },
                  { id: "recStuStrLate", name: "字符串晚建档", created: String(now - 1000) },
                  { id: "recStuHomo1", name: "同名学生", created: now - 30 * L.DAY },
                  { id: "recStuHomo2", name: "同名学生", created: now - 30 * L.DAY },
                ],
              },
            },
            { key: "m:2026-11", syncedAt: now - L.DAY, data: { rows: [["recSnapDiff", now, now, ["recStuA"], "学生唯一", "数学"]] } },
            {
              key: "m:2026-12",
              syncedAt: now,
              data: {
                rows: [
                  ["recSnapDiff", now, now, ["recStuUnique"], "学生唯一", "数学"],
                  ["recSnapSwap", now - 3600_000, now, ["recStuOld"], "学生唯一", "数学"],
                  ["recSnapMalformedEmpty", now - 3600_000, now, ["recStuUnique", ""], "学生唯一", "数学"],
                  ["recSnapMalformedNull", now - 3600_000, now, ["recStuUnique", null], "学生唯一", "数学"],
                ],
              },
            },
          ]
        : [];
    }
    if (table === "classroom_lessons" && method === "GET") {
      if (query.includes("kind=eq.lesson")) {
        assert.ok(query.includes("order=startAt.desc,_id.asc"), "必须使用确定性排序");
        return query.includes("offset=0") ? lessonRows : [];
      }
      if (query.includes("kind=eq.merged")) return query.includes("offset=0") ? mergedRows : [];
      if (query.includes("_id=in.")) return [...lessonRows, adhocRow];
    }
    if (table === "classroom_lessons" && method === "PATCH") {
      patchUrls.push(query);
      if (query.includes("_id=eq.recConflict")) return []; // 模拟并发变更冲突
      if (query.includes("_id=eq.recOk")) {
        lessonRows[0].studentIds = body.studentIds;
        return [{ _id: "recOk" }];
      }
      if (query.includes("_id=eq.merged-aaaaaaaaaaaaaaaa")) {
        mergedRows[0].studentIds = body.studentIds;
        return [{ _id: "merged-aaaaaaaaaaaaaaaa" }];
      }
    }
    return [];
  };

  let backfillBatchUsed = false;
  const bf = await runBackfill({
    pg: mockPg,
    apply: true,
    all: true,
    now,
    getToken: async () => "tok",
    appToken: "a",
    tableId: "t",
    sleep: async () => {},
    fetchImpl: async (url: string, init: any) => {
      assert.ok(url.endsWith("/records/batch_get"), "runBackfill 生产路径必须走 batch_get");
      const req = JSON.parse(init.body);
      assert.equal(req.automatic_fields, true, "batch_get 请求必须含 automatic_fields=true");
      backfillBatchUsed = true;
      const records: any[] = [];
      const forbidden: string[] = [];
      for (const id of req.record_ids as string[]) {
        if (id === "recApiErr") {
          forbidden.push(id);
          continue;
        }
        if (id === "recGroup") {
          records.push(feishuGetRecord(id, { studentIds: ["recStuUnique", "recStuHomo1"], student: "学生唯一", course: "数学", location: "线上", startAt: now - 3600_000, hours: 1 }));
        } else if (id === "recNewStu") {
          records.push(feishuGetRecord(id, { studentIds: ["recStuNew"], student: "新入档学生", course: "数学", location: "线上", startAt: now - 3600_000, hours: 1 }));
        } else if (id === "recZeroCreated") {
          records.push(feishuGetRecord(id, { studentIds: ["recStuZero"], student: "零建档学生", course: "数学", location: "线上", startAt: now - 3600_000, hours: 1 }));
        } else if (id === "recStrLateCreated") {
          records.push(feishuGetRecord(id, { studentIds: ["recStuStrLate"], student: "字符串晚建档", course: "数学", location: "线上", startAt: now - 3600_000, hours: 1 }));
        } else if (id === "recDurMismatch") {
          // 缺下课时间但课程时长为 2 小时，应推算 endAt = startAt + 2h 与库内 1h 不匹配而跳过
          records.push(feishuGetRecord(id, { studentIds: ["recStuUnique"], student: "学生唯一", course: "数学", location: "线上", startAt: now - 3600_000, hours: 2 }));
        } else if (id === "recLocBlankMismatch") {
          records.push(feishuGetRecord(id, { studentIds: ["recStuUnique"], student: "学生唯一", course: "数学", location: "校区A", startAt: now - 3600_000, hours: 1 }));
        } else {
          const startAt = id === "recConflict" ? now - 7200_000 : now - 3600_000;
          records.push(feishuGetRecord(id, { studentIds: ["recStuUnique"], student: "学生唯一", course: "数学", location: "线上", startAt, hours: 1 }));
        }
      }
      return new Response(JSON.stringify({ code: 0, data: { records, absent_record_ids: [], forbidden_record_ids: forbidden } }), { status: 200 });
    },
  });

  assert.equal(backfillBatchUsed, true);
  assert.equal(bf.ok, false, "存在 API 错误必须返回 ok=false");
  assert.equal(bf.result.updated, 1);
  assert.equal(bf.result.conflicts, 1);
  assert.equal(bf.result.skippedHomonym, 1);
  assert.equal(bf.result.skippedSnapshotConflict, 4, "跨月冲突 + 残缺快照 ['']/[null] + 快照与飞书实时 ID 不一致均跳过且不崩溃");
  assert.equal(bf.result.skippedMissingCreated, 1, "created=0 必须跳过");
  assert.equal(bf.result.skippedCreatedAfterLesson, 2, "数字与字符串晚建档均跳过");
  assert.equal(bf.result.skippedMismatch, 2, "缺下课时间按时长推算不一致 + 空地点与校区A不一致均跳过");
  assert.equal(bf.result.skippedMultiStudent, 1);
  assert.equal(bf.result.apiErrors, 1);
  assert.equal(bf.result.mergedUpdated, 1, "依赖源课修复后同步补齐 merged 行");
  assert.ok(patchUrls.some((q) => q.includes("_id=eq.recOk") && q.includes("generation=eq.1") && q.includes("audioVersion=eq.0") && q.includes("stage=neq.removed")));

  // 3) runCheck：零样本判 inconclusive、干净窗口不读 wb_cache、超过 500 行继续翻页、上海自然日零点对齐、未命中缓存班课与依赖 merged 行均不误阻断
  let wbCacheReadsOnClean = 0;
  const emptyCheck = await runCheck({
    now,
    since: now - 1000,
    windowDays: 7,
    pg: async (_m: string, t: string) => {
      if (t === "wb_cache") wbCacheReadsOnClean += 1;
      return [];
    },
  });
  assert.equal(emptyCheck.ok, true);
  assert.equal(emptyCheck.result.status, "inconclusive");
  assert.equal(wbCacheReadsOnClean, 0, "窗口无空行时绝不读取 wb_cache 省资源点");
  const strictEmptyCheck = await runCheck({
    now,
    since: now - 1000,
    windowDays: 7,
    requireRecent: true,
    pg: async () => [],
  });
  assert.equal(strictEmptyCheck.ok, false);
  assert.equal(strictEmptyCheck.result.status, "inconclusive");

  // 上海时间 12-30 17:00，7 天窗口应包含 12-23 08:00；且未命中缓存的班课 + 依赖它的 merged 行经 live batch_get 归入人工核对，不误红
  const shDec30 = Date.parse("2026-12-30T17:00:00+08:00");
  const shDec23Morning = Date.parse("2026-12-23T08:00:00+08:00");
  const shBoundaryCheck = await runCheck({
    now: shDec30,
    since: shDec30 - 3600_000,
    windowDays: 7,
    getToken: async () => "tok",
    getRecordsBatch: async (_tok: string, ids: string[]) => {
      const m = new Map();
      for (const id of ids) {
        if (id === "recGroupMissCache") {
          m.set(id, { status: "ok", record: feishuGetRecord(id, { studentIds: ["recStu1", "recStu2"], student: "学生甲", course: "班课", location: "线上", startAt: shDec23Morning, hours: 1 }) });
        } else {
          m.set(id, { status: "ok", record: feishuGetRecord(id, { studentIds: ["recStu1"], student: "学生甲", course: "数学", location: "线上", startAt: shDec23Morning, hours: 1 }) });
        }
      }
      return m;
    },
    pg: async (_m: string, t: string, q: string) => {
      if (t === "wb_cache") {
        return q.includes("offset=0")
          ? [{ key: "roster", syncedAt: shDec30, data: { rows: [{ id: "recStu1", name: "学生甲", created: shDec23Morning - L.DAY }] } }]
          : [];
      }
      if (q.includes("createdAt=gte.")) {
        assert.ok(q.includes("audioSource=eq.app"), "近期新写入验收必须限定桌面端 audioSource=app，防止网页手动上传掩盖建档故障");
        return [{ _id: "recRecentOk", student: "学生甲", studentIds: ["recStu1"], createdAt: shDec30, audioSource: "app" }];
      }
      if (q.includes("kind=eq.lesson") && q.includes("startAt=gte.")) {
        assert.ok(q.includes(`startAt=gte.${Date.parse("2026-12-23T00:00:00+08:00")}`), "必须按上海自然日零点对齐");
        return [
          { _id: "recEarlyEmpty", student: "学生甲", studentIds: [], course: "数学", location: "线上", startAt: shDec23Morning, endAt: shDec23Morning + L.HOUR },
          { _id: "recGroupMissCache", student: "学生甲", studentIds: null, course: "班课", location: "线上", startAt: shDec23Morning, endAt: shDec23Morning + L.HOUR },
        ];
      }
      if (q.includes("kind=eq.merged") && q.includes("startAt=gte.")) {
        return [
          { _id: "merged-bbbbbbbbbbbbbbbb", student: "学生甲", studentIds: null, sources: ["recGroupMissCache", "adhoc-0000000000000001"] },
        ];
      }
      return [];
    },
  });
  assert.equal(shBoundaryCheck.ok, false, "存在真正漏填的 recEarlyEmpty 仍须阻断");
  assert.deepEqual(shBoundaryCheck.result.windowActionableSampleIds, ["recEarlyEmpty"]);
  assert.deepEqual(shBoundaryCheck.result.windowManualReviewDetails, [{ id: "recGroupMissCache", reason: "multi_student" }]);
  assert.equal(shBoundaryCheck.result.windowActionableEmptyMerged, 0, "依赖人工核对班课的 merged 行不误阻断");
  assert.equal(shBoundaryCheck.result.windowMergedManualReviewEmpty, 1);

  // 4) runVerifyLive：全部一致才 ok；存在 mismatch / notFound / 零样本均返回 ok=false
  const verifyOk = await runVerifyLive({
    now: shDec30,
    windowDays: 7,
    getToken: async () => "tok",
    getRecordsBatch: async () =>
      new Map([["recFilledOk", { status: "ok", record: feishuGetRecord("recFilledOk", { studentIds: ["recStu1"], student: "甲", course: "数学", startAt: shDec23Morning }) }]]),
    pg: async () => [{ _id: "recFilledOk", student: "甲", studentIds: ["recStu1"], startAt: shDec23Morning }],
  });
  assert.equal(verifyOk.ok, true);
  assert.equal(verifyOk.result.status, "ok");

  const verifyRes = await runVerifyLive({
    now: shDec30,
    windowDays: 7,
    getToken: async () => "tok",
    getRecordsBatch: async () =>
      new Map([
        ["recFilledOk", { status: "ok", record: feishuGetRecord("recFilledOk", { studentIds: ["recStu1"], student: "甲", course: "数学", startAt: shDec23Morning }) }],
        ["recFilledStale", { status: "ok", record: feishuGetRecord("recFilledStale", { studentIds: ["recStuNew"], student: "乙", course: "数学", startAt: shDec23Morning }) }],
      ]),
    pg: async () => [
      { _id: "recFilledOk", student: "甲", studentIds: ["recStu1"], startAt: shDec23Morning },
      { _id: "recFilledStale", student: "甲", studentIds: ["recStuOld"], startAt: shDec23Morning },
    ],
  });
  assert.equal(verifyRes.ok, false);
  assert.equal(verifyRes.result.status, "failed");
  assert.equal(verifyRes.result.matched, 1);
  assert.deepEqual(verifyRes.result.mismatches, [{ id: "recFilledStale", storedIds: ["recStuOld"], liveIds: ["recStuNew"] }]);

  const verifyAllNotFound = await runVerifyLive({
    now: shDec30,
    windowDays: 7,
    getToken: async () => "tok",
    getRecordsBatch: async () => new Map([["recDeleted", { status: "not_found" }]]),
    pg: async () => [{ _id: "recDeleted", student: "甲", studentIds: ["recStu1"], startAt: shDec23Morning }],
  });
  assert.equal(verifyAllNotFound.ok, false);
  assert.equal(verifyAllNotFound.result.status, "inconclusive");

  const verifyPartialNotFound = await runVerifyLive({
    now: shDec30,
    windowDays: 7,
    getToken: async () => "tok",
    getRecordsBatch: async () =>
      new Map([
        ["recFilledOk", { status: "ok", record: feishuGetRecord("recFilledOk", { studentIds: ["recStu1"], student: "甲", course: "数学", startAt: shDec23Morning }) }],
        ["recDeleted", { status: "not_found" }],
      ]),
    pg: async () => [
      { _id: "recFilledOk", student: "甲", studentIds: ["recStu1"], startAt: shDec23Morning },
      { _id: "recDeleted", student: "甲", studentIds: ["recStu1"], startAt: shDec23Morning },
    ],
  });
  assert.equal(verifyPartialNotFound.ok, false);
  assert.equal(verifyPartialNotFound.result.status, "needs_review");

  const verifyEmpty = await runVerifyLive({
    now: shDec30,
    windowDays: 7,
    getToken: async () => "tok",
    pg: async () => [],
  });
  assert.equal(verifyEmpty.ok, false);
  assert.equal(verifyEmpty.result.status, "inconclusive");

  // 5) toLesson：旧课表课缺少持久化 studentIds 时，允许本人查看但标 unmergeable=true，防止桌面端放行必 400 的合并组合
  const legacySchedule = L.parseScheduleRecord(feishuSearchRecord("recLeg1", { studentIds: ["recStu1"], student: "学生甲", course: "数学", startAt: shDec23Morning, hours: 1 }))!;
  const legacyLesson = L.toLesson(
    legacySchedule,
    { _id: "recLeg1", teacherOpenId: "ou_me", teacherName: "老师", student: "学生甲", studentIds: [], course: "数学", kind: "lesson", stage: "done", startAt: shDec23Morning, endAt: shDec23Morning + L.HOUR, summary: "s", reportToken: "tok", createdAt: shDec23Morning, updatedAt: shDec23Morning } as any,
    "https://x/report.html",
    "ou_me",
  );
  assert.equal(legacyLesson.status, "done");
  assert.equal(legacyLesson.unmergeable, true);
  const okLesson = L.toLesson(
    legacySchedule,
    { _id: "recLeg1", teacherOpenId: "ou_me", teacherName: "老师", student: "学生甲", studentIds: ["recStu1"], course: "数学", kind: "lesson", stage: "done", startAt: shDec23Morning, endAt: shDec23Morning + L.HOUR, summary: "s", reportToken: "tok", createdAt: shDec23Morning, updatedAt: shDec23Morning } as any,
    "https://x/report.html",
    "ou_me",
  );
  assert.equal(okLesson.unmergeable, undefined);

  const page1 = Array.from({ length: 500 }, (_, i) => ({ _id: `recP${i}`, student: "学生", studentIds: ["recStu1"], createdAt: now }));
  const page2 = [{ _id: "recBad501", student: "学生", studentIds: [], createdAt: now }];
  const pagedCheck = await runCheck({
    now,
    since: now - 1000,
    windowDays: 7,
    liveClassify: false,
    pg: async (_m: string, _t: string, q: string) => {
      if (q.includes("createdAt=gte.")) return q.includes("offset=0") ? page1 : q.includes("offset=500") ? page2 : [];
      return [];
    },
  });
  assert.equal(pagedCheck.ok, false);
  assert.equal(pagedCheck.result.recentEmptyStudentIds, 1);
  assert.deepEqual(pagedCheck.result.recentSampleIds, ["recBad501"]);
});

test("本地 PostgreSQL 回填迁移 202612300001：5 条防串课护栏、二轮补齐合并反馈、幂等且通过 manual_guard_merge", (t) => {
  if (process.getuid?.() === 0 || !/\b(1[6-9]|2\d)\./.test(spawnSync("initdb", ["--version"], { encoding: "utf8" }).stdout ?? "")) {
    t.skip("本机无可用的 PostgreSQL 16+ 非 root 实例工具");
    return;
  }
  const dir = mkdtempSync("/tmp/classroom-backfill-pg-");
  const db = `${dir}/db`;
  const env = { PATH: process.env.PATH, LC_ALL: "C", PGCLIENTENCODING: "UTF8" };
  const run = (cmd: string, args: string[], input?: string) =>
    execFileSync(cmd, args, { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const sql = (s: string) => run("psql", ["-XAtq", "-v", "ON_ERROR_STOP=1", "-h", dir, "-d", "postgres"], "set client_min_messages=warning; " + s);

  try {
    run("initdb", ["-D", db, "-A", "trust", "-E", "UTF8", "--locale=C"]);
    run("pg_ctl", ["-D", db, "-o", `-c listen_addresses='' -k ${dir}`, "-l", `${dir}/log`, "start"]);

    const migDir = fileURLToPath(new URL("../migrations/", import.meta.url));
    const allFiles = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    const beforeFiles = allFiles.filter((f) => f <= "202612290001_classroom_manual_upload.sql").map((f) => readFileSync(migDir + f, "utf8"));
    const backfillSql = readFileSync(migDir + "202612300001_classroom_backfill_student_ids.sql", "utf8");

    sql(
      "create role anon; create role authenticated; create role service_role bypassrls; create schema storage; create table storage.buckets(id text primary key,name text,public boolean);\n" +
        beforeFiles.join("\n"),
    );

    const now = Date.now();
    // 历史课落在 10 天前（> 8 天活跃窗口），由 SQL 回填；近 8 天活跃课即使快照新鲜也跳过 SQL，交实时飞书脚本处理
    const histBase = now - 10 * L.DAY;
    const t1 = histBase - 4 * L.HOUR;
    const t2 = histBase - 2 * L.HOUR;
    const t3 = histBase - 6 * L.HOUR;
    const activeStart = now - 2 * L.HOUR;
    const activeEnd = now - L.HOUR;

    sql(`
      insert into wb_cache (key, data, "syncedAt") values
      ('roster', '${JSON.stringify({
        rows: [
          { id: "recStuA", name: "示例学生甲", created: t3 - L.DAY },
          { id: "recStuB", name: "示例学生乙", created: t3 - L.DAY },
          { id: "recStuH1", name: "重名学生", created: t3 - L.DAY },
          { id: "recStuH2", name: "重名学生", created: t3 - L.DAY },
          { id: "recStuC", name: "示例学生丙", created: t3 - L.DAY },
          { id: "recStuLate", name: "晚建档学生", created: histBase },
          { id: "recStuZero", name: "零建档学生", created: 0 },
        ],
      })}', ${now}),
      ('m:2026-11', '${JSON.stringify({
        rows: [
          ["recSnapConflict", t3, t1, ["recStuB"], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
        ],
      })}', ${histBase}),
      ('m:2026-12', '${JSON.stringify({
        rows: [
          ["recOld1", t1, t2, ["recStuA"], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recBuggy2", t2, histBase, ["recStuA"], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recReassigned", t3, t1, ["recStuB"], "示例学生乙", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recHomonym", t3, t1, ["recStuH1"], "重名学生", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recSnapConflict", t3, t1, ["recStuA"], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recMalformedEmpty", t3, t1, ["recStuA", ""], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recMalformedNull", t3, t1, ["recStuA", null], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recGroup", t3, t1, ["recStuA", "recStuB"], "示例学生甲", "Alevel数学", "示例老师", "", "班课", "", 0],
          ["recTimeDiff", t3 + 60_000, t1, ["recStuA"], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recCourseDiff", t3, t1, ["recStuA"], "示例学生甲", "IG物理", "示例老师", "", "1v1", "", 0],
          ["recEndDiff", t3, t1 + 60_000, ["recStuA"], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recLocDiff", t3, t1, ["recStuA"], "示例学生甲", "Alevel数学", "示例老师", "校区B", "1v1", "", 0],
          ["recCreatedAfter", t3, t1, ["recStuLate"], "晚建档学生", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recCreatedZero", t3, t1, ["recStuZero"], "零建档学生", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recActiveWindow", activeStart, activeEnd, ["recStuA"], "示例学生甲", "Alevel数学", "示例老师", "", "1v1", "", 0],
          ["recPrepop", t3, t1, ["recStuB"], "示例学生乙", "Alevel数学", "示例老师", "", "1v1", "", 0],
        ],
      })}', ${now});

      insert into classroom_lessons ("_id","teacherOpenId","teacherName",student,"studentIds",course,kind,stage,"startAt","endAt",summary,transcript,"createdAt","updatedAt") values
      ('recOld1','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t1},${t2},'总结1','转写1',${t1},${t2}),
      ('recBuggy2','ou_t1','示例老师','示例学生甲','[]'::jsonb,'Alevel数学','lesson','done',${t2},${histBase},'总结2','转写2',${t2},${histBase}),
      ('recReassigned','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结3','转写3',${t3},${t1}),
      ('recHomonym','ou_t1','示例老师','重名学生',null,'Alevel数学','lesson','done',${t3},${t1},'总结4','转写4',${t3},${t1}),
      ('recSnapConflict','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结5','转写5',${t3},${t1}),
      ('recMalformedEmpty','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结5a','转写5a',${t3},${t1}),
      ('recMalformedNull','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结5b','转写5b',${t3},${t1}),
      ('recGroup','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结6','转写6',${t3},${t1}),
      ('recTimeDiff','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结7','转写7',${t3},${t1}),
      ('recCourseDiff','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结8','转写8',${t3},${t1}),
      ('recEndDiff','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结8a','转写8a',${t3},${t1}),
      ('recLocDiff','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结8c','转写8c',${t3},${t1}),
      ('recCreatedAfter','ou_t1','示例老师','晚建档学生',null,'Alevel数学','lesson','done',${t3},${t1},'总结8b','转写8b',${t3},${t1}),
      ('recCreatedZero','ou_t1','示例老师','零建档学生',null,'Alevel数学','lesson','done',${t3},${t1},'总结8d','转写8d',${t3},${t1}),
      ('recActiveWindow','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${activeStart},${activeEnd},'总结8e','转写8e',${activeStart},${activeEnd}),
      ('recPrepop','ou_t1','示例老师','示例学生甲','["recStuC"]'::jsonb,'Alevel数学','lesson','done',${t3},${t1},'总结9','转写9',${t3},${t1}),
      ('recRemoved','ou_t1','示例老师','示例学生甲','["recStuA"]'::jsonb,'Alevel数学','lesson','removed',${t3},${t1},null,null,${t3},${t1}),
      ('recCacheMiss','ou_t1','示例老师','示例学生甲',null,'Alevel数学','lesson','done',${t3},${t1},'总结10','转写10',${t3},${t1}),
      ('adhoc-0000000000000001','ou_t1','示例老师','',null,'随时录制','adhoc','done',${t3},${t1},'随时1','转写A',${t3},${t1}),
      ('adhoc-0000000000000002','ou_t1','示例老师','',null,'随时录制','adhoc','done',${t1},${t2},'随时2','转写B',${t1},${t2});

      alter table classroom_lessons disable trigger manual_guard_merge;
      insert into classroom_lessons ("_id","teacherOpenId","teacherName",student,"studentIds",course,kind,stage,sources,"startAt","endAt","createdAt","updatedAt") values
      ('merged-0000000000000001','ou_t1','示例老师','示例学生甲',null,'Alevel数学','merged','done','["recOld1","recBuggy2"]'::jsonb,${t2},${histBase},${now},${now}),
      ('merged-0000000000000002','ou_t1','示例老师','',null,'随时录制','merged','done','["adhoc-0000000000000001","adhoc-0000000000000002"]'::jsonb,${t1},${t2},${now},${now}),
      ('merged-0000000000000003','ou_t1','示例老师','示例学生甲',null,'Alevel数学','merged','done','["recOld1","adhoc-0000000000000001"]'::jsonb,${t1},${t2},${now},${now}),
      ('merged-0000000000000004','ou_t1','示例老师','示例学生甲',null,'Alevel数学','merged','done','["recOld1","recRemoved"]'::jsonb,${t1},${t2},${now},${now}),
      ('merged-0000000000000005','ou_t1','示例老师','示例学生甲',null,'Alevel数学','merged','done','["recOld1","recCacheMiss"]'::jsonb,${t1},${t2},${now},${now});
      alter table classroom_lessons enable trigger manual_guard_merge;
    `);

    const sourceVersionsBefore = JSON.stringify({
      recOld1: [0, "ou_t1", "示例学生甲", null, sha256("总结1"), sha256("转写1"), "lesson"],
      recBuggy2: [0, "ou_t1", "示例学生甲", [], sha256("总结2"), sha256("转写2"), "lesson"],
    });
    assert.throws(
      () => sql(`insert into classroom_lessons ("_id","teacherOpenId","teacherName",student,course,kind,stage,sources,"sourceVersions","startAt","endAt","createdAt","updatedAt") values ('merged-0000000000000099','ou_t1','示例老师','示例学生甲','Alevel数学','merged','summarizing','["recOld1","recBuggy2"]'::jsonb,'${sourceVersionsBefore}'::jsonb,${now},${now},${now},${now})`),
      /SOURCES_CHANGED/,
    );

    sql(`update classroom_lessons set location='校区A' where "_id"='recLocDiff'`);
    // roster 已被工作台置失效（syncedAt=0）或缺失时，必须 fail-closed 拒绝静默提交
    sql(`update wb_cache set "syncedAt"=0 where key='roster'`);
    assert.throws(() => sql(backfillSql), /wb_cache roster snapshot missing or invalidated/);
    sql(`delete from wb_cache where key='roster'`);
    assert.throws(() => sql(backfillSql), /wb_cache roster snapshot missing or invalidated/);
    sql(`insert into wb_cache (key, data, "syncedAt") values ('roster', '${JSON.stringify({
      rows: [
        { id: "recStuA", name: "示例学生甲", created: t3 - L.DAY },
        { id: "recStuB", name: "示例学生乙", created: t3 - L.DAY },
        { id: "recStuH1", name: "重名学生", created: t3 - L.DAY },
        { id: "recStuH2", name: "重名学生", created: t3 - L.DAY },
        { id: "recStuC", name: "示例学生丙", created: t3 - L.DAY },
        { id: "recStuLate", name: "晚建档学生", created: histBase },
        { id: "recStuZero", name: "零建档学生", created: 0 },
      ],
    })}', ${now})`);

    // 两次执行回填迁移，验证严格护栏与幂等性
    sql(backfillSql);
    sql(backfillSql);

    const getIds = (id: string) => sql(`select coalesce("studentIds"::text, 'NULL') from classroom_lessons where "_id"='${id}'`);
    assert.equal(getIds("recOld1"), '["recStuA"]');
    assert.equal(getIds("recBuggy2"), '["recStuA"]');
    assert.equal(getIds("recReassigned"), "NULL", "改派不同名跳过");
    assert.equal(getIds("recHomonym"), "NULL", "同名异人跳过");
    assert.equal(getIds("recSnapConflict"), "NULL", "跨快照 studentIds 冲突跳过");
    assert.equal(getIds("recMalformedEmpty"), "NULL", "历史快照 r[3] 含空串禁止降级成单人课");
    assert.equal(getIds("recMalformedNull"), "NULL", "历史快照 r[3] 含 null 禁止降级成单人课");
    assert.equal(getIds("recGroup"), "NULL", "多人班课跳过");
    assert.equal(getIds("recTimeDiff"), "NULL", "上课时间不一致跳过");
    assert.equal(getIds("recCourseDiff"), "NULL", "课程类型不一致跳过");
    assert.equal(getIds("recEndDiff"), "NULL", "下课时间不一致跳过");
    assert.equal(getIds("recLocDiff"), "NULL", "上课地点不一致跳过");
    assert.equal(getIds("recCreatedAfter"), "NULL", "学生建档晚于上课时间跳过");
    assert.equal(getIds("recCreatedZero"), "NULL", "学生建档时间为 0 跳过");
    assert.equal(getIds("recActiveWindow"), "NULL", "活跃 8 天窗口即使快照新鲜也跳过 SQL，交实时飞书脚本处理");
    assert.equal(getIds("recPrepop"), '["recStuC"]', "已有 studentIds 不覆盖");
    assert.equal(getIds("merged-0000000000000001"), '["recStuA"]', "纯课表合并回填");
    assert.equal(getIds("merged-0000000000000002"), "NULL", "纯随时录制合并保持 NULL");
    assert.equal(getIds("merged-0000000000000003"), '["recStuA"]', "课表+随时录制混合合并回填");
    assert.equal(getIds("merged-0000000000000004"), "NULL", "含 removed 源课不回填");
    assert.equal(getIds("merged-0000000000000005"), "NULL", "含未命中缓存源课时暂不回填");

    // 模拟回填脚本补齐未命中缓存的 recCacheMiss 后，再次执行迁移二轮补齐依赖合并行
    sql(`update classroom_lessons set "studentIds"='["recStuA"]'::jsonb where "_id"='recCacheMiss'`);
    sql(backfillSql);
    assert.equal(getIds("merged-0000000000000005"), '["recStuA"]', "源课补齐后二轮回填成功");

    // 回填后：通过 manual_guard_merge 正常插入合并反馈
    const sourceVersionsAfter = JSON.stringify({
      recOld1: [0, "ou_t1", "示例学生甲", ["recStuA"], sha256("总结1"), sha256("转写1"), "lesson"],
      recBuggy2: [0, "ou_t1", "示例学生甲", ["recStuA"], sha256("总结2"), sha256("转写2"), "lesson"],
    });
    sql(`insert into classroom_lessons ("_id","teacherOpenId","teacherName",student,"studentIds",course,kind,stage,sources,"sourceVersions","startAt","endAt","createdAt","updatedAt") values ('merged-0000000000000099','ou_t1','示例老师','示例学生甲','["recStuA"]'::jsonb,'Alevel数学','merged','summarizing','["recOld1","recBuggy2"]'::jsonb,'${sourceVersionsAfter}'::jsonb,${now},${now},${now},${now})`);
    assert.equal(sql(`select stage from classroom_lessons where "_id"='merged-0000000000000099'`), "summarizing");
  } finally {
    spawnSync("pg_ctl", ["-D", db, "-m", "immediate", "stop"], { env });
    rmSync(dir, { recursive: true, force: true });
  }
});
