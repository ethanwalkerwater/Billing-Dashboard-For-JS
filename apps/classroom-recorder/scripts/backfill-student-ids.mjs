#!/usr/bin/env node
/**
 * 核对与补填未命中 wb_cache 的课表课 studentIds（批量直查飞书 POST /records/batch_get，含 automatic_fields=true），
 * 同步补齐依赖的合并反馈，并提供上线后入库与合并窗口健康巡检、7 天活跃窗口实时飞书抽检。
 *
 * 默认只读干跑（不写库）；加 --apply 才写入；加 --check 做上线后巡检；加 --verify-live 核对已回填的 7 天活跃课与实时飞书一致。
 *
 * 严格防串课护栏（与迁移 202612300001_classroom_backfill_student_ids.sql 完全同构）：
 *   1. wb_cache roster 必须存在，且目标学生姓名在全校 roster 内唯一（排除同名异人）；
 *   2. 目标 studentId 必须单人（长度 1）且在 roster 中对应同一姓名、建档时间 0 < created <= startAt；
 *   3. wb_cache 全月份快照里该 record_id 无跨学生 studentIds 冲突历史，且若快照已知该课则与实时 ID 一致；
 *   4. 飞书实时记录的 student、startAt、endAt、course、location 全部与数据库行精确一致；
 *   5. 条件 PATCH 同时校验 generation、audioVersion、student、kind、stage<>removed、studentIds 为空。
 *
 * 用法：
 *   PATH=/opt/homebrew/bin:$PATH node apps/classroom-recorder/scripts/backfill-student-ids.mjs [--days 30 | --all]
 *   PATH=/opt/homebrew/bin:$PATH node apps/classroom-recorder/scripts/backfill-student-ids.mjs --apply [--days 30 | --all]
 *   PATH=/opt/homebrew/bin:$PATH node apps/classroom-recorder/scripts/backfill-student-ids.mjs --check [--since <epochMs>] [--window 7] [--require-recent]
 *   PATH=/opt/homebrew/bin:$PATH node apps/classroom-recorder/scripts/backfill-student-ids.mjs --verify-live [--window 7]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const PAGE_SIZE = 500;
const FEISHU_NOT_FOUND_CODE = 1254043;
const FEISHU_RETRYABLE_CODES = new Set([1254290, 99991400, 99991403]);
const SCHEDULE_ID_RE = /^rec[A-Za-z0-9]+$/;

/** 与 src/server/logic.ts lessonWindow 一致：按上海自然日零点对齐 */
export function shanghaiDayStart(ms) {
  const day = new Date(ms + 8 * HOUR_MS).toISOString().slice(0, 10);
  return Date.parse(`${day}T00:00:00+08:00`);
}

function loadEnvFile() {
  const envFile = path.join(appRoot, "server.env");
  if (!fs.existsSync(envFile)) return;
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

function requireEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`缺少环境变量 ${name}`);
  return v;
}

const PG_BASE = () => `https://${requireEnv("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1/rdb/rest`;
const eq = (s) => `eq.${encodeURIComponent(String(s))}`;

export function normalizeIds(ids) {
  return [...new Set((ids ?? []).filter((id) => typeof id === "string").map((id) => id.trim()).filter(Boolean))].sort();
}

function extractStringIdArray(ids) {
  if (!Array.isArray(ids)) return { ids: [], malformed: true };
  const out = [];
  for (const id of ids) {
    if (typeof id !== "string" || !id.trim()) return { ids: [], malformed: true };
    out.push(id.trim());
  }
  return { ids: out, malformed: false };
}

function parseLinkObject(rec) {
  const candidates = [];
  if ("value" in rec) {
    const inner = parseLinkField(rec.value);
    if (inner.malformed) return { ids: [], malformed: true };
    candidates.push(inner.ids);
  }
  for (const key of ["record_ids", "link_record_ids"]) {
    if (!(key in rec)) continue;
    const parsed = extractStringIdArray(rec[key]);
    if (parsed.malformed) return { ids: [], malformed: true };
    candidates.push(normalizeIds(parsed.ids));
  }
  if (!candidates.length) return { ids: [], malformed: Object.keys(rec).length > 0 };
  const firstSig = JSON.stringify(candidates[0]);
  if (candidates.some((c) => JSON.stringify(c) !== firstSig)) return { ids: [], malformed: true };
  return { ids: candidates[0], malformed: false };
}

/** 与 src/server/feishu-fields.ts parseLinkField 完全同构 */
export function parseLinkField(value) {
  if (value == null) return { ids: [], malformed: false };
  if (typeof value === "string") return { ids: [], malformed: value.trim() !== "" };
  if (Array.isArray(value)) {
    if (!value.length) return { ids: [], malformed: false };
    const out = [];
    let hasEmpty = false;
    let hasNonEmpty = false;
    for (const item of value) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return { ids: [], malformed: true };
      if (!("record_ids" in item) && !("link_record_ids" in item) && !("value" in item)) {
        return { ids: [], malformed: true };
      }
      const parsed = parseLinkObject(item);
      if (parsed.malformed) return { ids: [], malformed: true };
      if (parsed.ids.length) {
        hasNonEmpty = true;
        out.push(...parsed.ids);
      } else {
        hasEmpty = true;
      }
    }
    if (hasEmpty && hasNonEmpty) return { ids: [], malformed: true };
    return { ids: normalizeIds(out), malformed: false };
  }
  if (typeof value === "object") {
    return parseLinkObject(value);
  }
  return { ids: [], malformed: true };
}

export function textOf(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (Array.isArray(value)) return value.map(textOf).join("").trim();
  if (typeof value === "object") {
    if ("value" in value) return textOf(value.value);
    if (typeof value.text === "string") return value.text.trim();
    if (typeof value.name === "string") return value.name.trim();
  }
  return "";
}

/** 与 src/server/logic.ts readNumber 一致 */
export function readNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (Array.isArray(value)) return readNumber(value[0]);
  if (value && typeof value === "object") {
    if ("value" in value) return readNumber(value.value);
    if ("text" in value) return readNumber(value.text);
  }
  return null;
}

export function readMs(value) {
  const n = readNumber(value);
  if (n != null) return n < 10_000_000_000 ? n * 1000 : n;
  return null;
}

export function studentFromLabel(label) {
  const parts = label.split(/[｜│|]/).map((p) => p.trim());
  const i = parts.findIndex((p) => /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(p));
  return i >= 0 ? (parts[i + 1] ?? "") : "";
}

async function defaultPg(method, table, query, body, prefer) {
  const res = await fetch(`${PG_BASE()}/${table}${query ? `?${query}` : ""}`, {
    method,
    headers: {
      authorization: `Bearer ${requireEnv("CLOUDBASE_API_KEY")}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(prefer ? { prefer } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`PostgREST ${method} ${table} 失败：${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : [];
}

async function defaultFeishuToken() {
  const res = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: requireEnv("FEISHU_APP_ID"), app_secret: requireEnv("FEISHU_APP_SECRET") }),
  });
  const data = await res.json();
  if (!res.ok || data.code !== 0 || !data.tenant_access_token) throw new Error(`飞书鉴权失败：HTTP ${res.status} code=${data.code} ${data.msg ?? ""}`);
  return data.tenant_access_token;
}

/** 仅将 1254043 视作记录不存在；限流 / 5xx 有限指数退避重试；其余错误显式返回 error，绝不静默跳过 */
export async function fetchFeishuRecord(token, recordId, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxAttempts = opts.maxAttempts ?? 3;
  const app = opts.appToken ?? requireEnv("SCHEDULE_APP_TOKEN");
  const table = opts.tableId ?? requireEnv("SCHEDULE_TABLE_ID");
  const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${app}/tables/${table}/records/${encodeURIComponent(recordId)}?automatic_fields=true`;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let res;
    try {
      res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
    } catch (err) {
      if (attempt < maxAttempts) {
        await sleep(300 * 2 ** (attempt - 1));
        continue;
      }
      return { status: "error", code: "NETWORK", message: String(err) };
    }
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    if (res.status === 429 || res.status >= 500 || FEISHU_RETRYABLE_CODES.has(data.code)) {
      if (attempt < maxAttempts) {
        await sleep(300 * 2 ** (attempt - 1));
        continue;
      }
      return { status: "error", code: data.code ?? res.status, message: data.msg ?? `HTTP ${res.status}` };
    }
    if (data.code === FEISHU_NOT_FOUND_CODE) {
      return { status: "not_found" };
    }
    if (!res.ok || data.code !== 0) {
      return { status: "error", code: data.code ?? res.status, message: data.msg ?? `HTTP ${res.status}` };
    }
    if (!data.data?.record || typeof data.data.record !== "object") {
      return { status: "error", code: "MISSING_RECORD_BODY", message: "飞书返回 code=0 但缺少 record 正文" };
    }
    return { status: "ok", record: data.data.record };
  }
  return { status: "error", code: "RETRY_EXHAUSTED", message: "retry exhausted" };
}

/** 批量拉取飞书记录（POST /records/batch_get，每次最多 100 条，必带 automatic_fields: true 以返回公式列「老师课程ID」） */
export async function fetchFeishuRecordsBatch(token, recordIds, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxAttempts = opts.maxAttempts ?? 3;
  const app = opts.appToken ?? requireEnv("SCHEDULE_APP_TOKEN");
  const table = opts.tableId ?? requireEnv("SCHEDULE_TABLE_ID");
  const results = new Map();

  for (let i = 0; i < recordIds.length; i += 100) {
    const chunk = recordIds.slice(i, i + 100);
    const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${app}/tables/${table}/records/batch_get`;
    let settled = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ record_ids: chunk, automatic_fields: true }),
        });
      } catch (err) {
        if (attempt < maxAttempts) {
          await sleep(300 * 2 ** (attempt - 1));
          continue;
        }
        for (const id of chunk) results.set(id, { status: "error", code: "NETWORK", message: String(err) });
        settled = true;
        break;
      }
      const text = await res.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = {};
      }
      if (res.status === 429 || res.status >= 500 || FEISHU_RETRYABLE_CODES.has(data.code)) {
        if (attempt < maxAttempts) {
          await sleep(300 * 2 ** (attempt - 1));
          continue;
        }
        for (const id of chunk) results.set(id, { status: "error", code: data.code ?? res.status, message: data.msg ?? `HTTP ${res.status}` });
        settled = true;
        break;
      }
      if (!res.ok || data.code !== 0 || !data.data || !Array.isArray(data.data.records)) {
        for (const id of chunk) results.set(id, { status: "error", code: data.code ?? res.status, message: data.msg ?? `HTTP ${res.status}` });
        settled = true;
        break;
      }
      const byId = new Map(data.data.records.filter((r) => r && typeof r.record_id === "string").map((r) => [r.record_id, r]));
      const absent = new Set(Array.isArray(data.data.absent_record_ids) ? data.data.absent_record_ids : []);
      const forbidden = new Set(Array.isArray(data.data.forbidden_record_ids) ? data.data.forbidden_record_ids : []);
      for (const id of chunk) {
        if (byId.has(id)) results.set(id, { status: "ok", record: byId.get(id) });
        else if (absent.has(id)) results.set(id, { status: "not_found" });
        else if (forbidden.has(id)) results.set(id, { status: "error", code: "FORBIDDEN", message: "forbidden_record_ids" });
        else results.set(id, { status: "error", code: "MISSING_IN_BATCH", message: "record omitted from batch_get response" });
      }
      settled = true;
      break;
    }
    if (!settled) {
      for (const id of chunk) results.set(id, { status: "error", code: "RETRY_EXHAUSTED", message: "retry exhausted" });
    }
  }
  return results;
}

/** 用确定性排序翻页读全量，不因并列时间戳或超 500 行截断漏行 */
async function fetchAllPages(pg, table, baseFilter, orderBy) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await pg("GET", table, `${baseFilter}&order=${orderBy}&limit=${PAGE_SIZE}&offset=${offset}`);
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}

/** 分页读取 wb_cache 的有效 roster（syncedAt > 0 + 同名异人 + 正数建档时间）与全月快照（严格校验 r[3] 防残缺降级） */
async function loadSafetyContext(pg) {
  const caches = await fetchAllPages(pg, "wb_cache", "select=key,data,syncedAt", "key.asc");
  const rosterRow = caches.find((c) => c.key === "roster");
  const rosterSyncedAt = Number(rosterRow?.syncedAt ?? 0);
  const rosterItems = rosterSyncedAt > 0 && Array.isArray(rosterRow?.data?.rows) ? rosterRow.data.rows : [];
  const rosterById = new Map();
  const rosterCreatedById = new Map();
  const nameIds = new Map();
  for (const s of rosterItems) {
    const id = typeof s?.id === "string" ? s.id.trim() : "";
    const name = typeof s?.name === "string" ? s.name.trim() : "";
    if (!id || !name) continue;
    rosterById.set(id, name);
    const createdMs = readMs(s?.created);
    rosterCreatedById.set(id, createdMs != null && createdMs > 0 ? createdMs : 0);
    const norm = name.toLowerCase();
    if (!nameIds.has(norm)) nameIds.set(norm, new Set());
    nameIds.get(norm).add(id);
  }
  const uniqueNames = new Set([...nameIds.entries()].filter(([, set]) => set.size === 1).map(([n]) => n));

  const monthCaches = caches
    .filter((c) => String(c.key ?? "").startsWith("m:"))
    .sort((a, b) => (Number(a.syncedAt ?? 0) - Number(b.syncedAt ?? 0)) || String(a.key).localeCompare(String(b.key)));

  const seenSids = new Map();
  const malformedSnapshotIds = new Set();
  const latestSnapshotById = new Map();
  for (const c of monthCaches) {
    const rows = Array.isArray(c.data?.rows) ? c.data.rows : [];
    for (const r of rows) {
      const id = typeof r?.[0] === "string" ? r[0] : "";
      if (!id) continue;
      const parsedSids = extractStringIdArray(r?.[3]);
      if (parsedSids.malformed) {
        malformedSnapshotIds.add(id);
        continue;
      }
      const sids = normalizeIds(parsedSids.ids);
      if (!sids.length) continue;
      const sig = JSON.stringify(sids);
      if (!seenSids.has(id)) seenSids.set(id, new Set());
      seenSids.get(id).add(sig);
      latestSnapshotById.set(id, {
        sids,
        student: typeof r?.[4] === "string" ? r[4].trim() : "",
        course: typeof r?.[5] === "string" ? r[5].trim() : "",
        location: typeof r?.[7] === "string" ? r[7].trim() : "",
        startAt: readMs(r?.[1]),
        endAt: readMs(r?.[2]),
      });
    }
  }
  const conflictingRecords = new Set([
    ...malformedSnapshotIds,
    ...[...seenSids.entries()].filter(([, set]) => set.size > 1).map(([id]) => id),
  ]);
  const snapshotSidsById = new Map(
    [...seenSids.entries()]
      .filter(([id, set]) => set.size === 1 && !malformedSnapshotIds.has(id))
      .map(([id, set]) => [id, JSON.parse([...set][0])]),
  );
  return {
    hasRoster: rosterSyncedAt > 0 && rosterById.size > 0,
    rosterSyncedAt,
    rosterById,
    rosterCreatedById,
    uniqueNames,
    conflictingRecords,
    snapshotSidsById,
    latestSnapshotById,
  };
}

/** 本地零成本预检（与 SQL 及回填脚本共享） */
function classifyLocalPrecheck(row, safety) {
  const expectedStudent = (row.student ?? "").trim();
  if (!expectedStudent) return "blank_student";
  if (safety.conflictingRecords.has(row._id)) return "snapshot_conflict";
  if (safety.hasRoster && !safety.uniqueNames.has(expectedStudent.toLowerCase())) return "homonym";
  return "";
}

/** 仅用 wb_cache 快照判断已知不可自动回填的原因（无飞书调用） */
function classifySnapshotOnly(row, safety) {
  const local = classifyLocalPrecheck(row, safety);
  if (local) return local;
  const snap = safety.latestSnapshotById.get(row._id);
  if (!snap) return "";
  const expectedStudent = (row.student ?? "").trim();
  const expectedCourse = (row.course ?? "").trim();
  const expectedLocation = (row.location ?? "").trim();
  if (snap.sids.length > 1) return "multi_student";
  if (snap.sids.length === 1) {
    const rosterCreated = safety.rosterCreatedById.get(snap.sids[0]) ?? 0;
    if (rosterCreated <= 0) return "missing_created";
    if (rosterCreated > row.startAt) return "created_after_lesson";
    const rosterName = safety.rosterById.get(snap.sids[0]);
    if (rosterName !== expectedStudent) return "field_mismatch";
  }
  if (
    snap.student !== expectedStudent ||
    snap.startAt !== row.startAt ||
    snap.endAt == null ||
    row.endAt == null ||
    snap.endAt !== row.endAt ||
    snap.course !== expectedCourse ||
    snap.location !== expectedLocation
  ) {
    return "field_mismatch";
  }
  return "";
}

/** runBackfill 与 runCheck 共用的实时飞书记录分类器，确保回填与巡检口径 100% 一致 */
export function classifyLiveRecord(row, safety, feishuRes) {
  if (!feishuRes || feishuRes.status === "error") {
    return { kind: "api_error", reason: "api_error" };
  }
  if (feishuRes.status === "not_found" || !feishuRes.record) {
    return { kind: "skip", reason: "not_found" };
  }
  const f = feishuRes.record.fields ?? {};
  const parsed = parseLinkField(f["学生"]);
  if (parsed.malformed) return { kind: "skip", reason: "malformed_link" };
  if (!parsed.ids.length) return { kind: "skip", reason: "no_link" };
  if (parsed.ids.length !== 1) return { kind: "skip", reason: "multi_student" };

  const snapIds = safety.snapshotSidsById.get(row._id);
  if (snapIds && JSON.stringify(snapIds) !== JSON.stringify(parsed.ids)) {
    return { kind: "skip", reason: "snapshot_conflict" };
  }
  const rosterCreated = safety.rosterCreatedById.get(parsed.ids[0]) ?? 0;
  if (rosterCreated <= 0) return { kind: "skip", reason: "missing_created" };
  if (rosterCreated > row.startAt) return { kind: "skip", reason: "created_after_lesson" };

  const expectedStudent = (row.student ?? "").trim();
  const expectedCourse = (row.course ?? "").trim();
  const expectedLocation = (row.location ?? "").trim();
  const liveName = (studentFromLabel(textOf(f["老师课程ID"])) || textOf(f["学生"])).trim();
  const rosterName = safety.rosterById.get(parsed.ids[0]);
  const liveStart = readMs(f["上课时间"]);
  const hours = readNumber(f["课程时长"]);
  const liveEnd = readMs(f["下课时间"]) ?? (liveStart != null && hours != null && hours > 0 ? liveStart + hours * HOUR_MS : null);
  const liveCourse = textOf(f["课程类型"]);
  const liveLocation = textOf(f["上课地点"]);

  if (
    liveName !== expectedStudent ||
    rosterName !== expectedStudent ||
    liveStart !== row.startAt ||
    liveEnd == null ||
    row.endAt == null ||
    liveEnd !== row.endAt ||
    liveCourse !== expectedCourse ||
    liveLocation !== expectedLocation
  ) {
    return { kind: "skip", reason: "field_mismatch" };
  }
  return { kind: "match", ids: parsed.ids };
}

function hasFeishuConfig(opts) {
  return Boolean(
    opts.getRecordsBatch ||
      opts.getRecord ||
      opts.fetchImpl ||
      (process.env.FEISHU_APP_ID?.trim() &&
        process.env.FEISHU_APP_SECRET?.trim() &&
        process.env.SCHEDULE_APP_TOKEN?.trim() &&
        process.env.SCHEDULE_TABLE_ID?.trim()),
  );
}

async function fetchLiveMap(ids, opts) {
  if (!ids.length) return new Map();
  const token = await (opts.getToken ?? defaultFeishuToken)();
  if (opts.getRecordsBatch) return await opts.getRecordsBatch(token, ids);
  if (opts.getRecord) {
    const map = new Map();
    for (const id of ids) map.set(id, await opts.getRecord(token, id));
    return map;
  }
  return await fetchFeishuRecordsBatch(token, ids, opts);
}

/** 补齐依赖源课已被修复的 kind=merged 行的 studentIds */
export async function reconcileMergedRows(pg, apply) {
  const mergedRows = await fetchAllPages(
    pg,
    "classroom_lessons",
    "kind=eq.merged&stage=neq.removed&or=(studentIds.is.null,studentIds.eq.%5B%5D)&select=_id,student,sources,generation,audioVersion",
    "startAt.desc,_id.asc",
  );
  const stats = { mergedScanned: mergedRows.length, mergedMatched: 0, mergedUpdated: 0, mergedConflicts: 0 };
  if (!mergedRows.length) return stats;

  const allSourceIds = [...new Set(mergedRows.flatMap((m) => (Array.isArray(m.sources) ? m.sources.map(String) : [])))];
  const sourceMap = new Map();
  for (let i = 0; i < allSourceIds.length; i += 80) {
    const chunk = allSourceIds.slice(i, i + 80).map((id) => `"${id}"`).join(",");
    const srcs = await pg("GET", "classroom_lessons", `_id=in.(${encodeURIComponent(chunk)})&stage=neq.removed&select=_id,kind,student,studentIds`);
    for (const s of srcs) sourceMap.set(s._id, s);
  }

  for (const m of mergedRows) {
    const ids = Array.isArray(m.sources) ? m.sources.map(String) : [];
    if (!ids.length) continue;
    const srcs = ids.map((id) => sourceMap.get(id));
    if (srcs.some((s) => !s)) continue;
    const lessonSrcs = srcs.filter((s) => (s.kind ?? "lesson") === "lesson");
    if (!lessonSrcs.length) continue;
    const idSigs = lessonSrcs.map((s) => JSON.stringify(normalizeIds(Array.isArray(s.studentIds) ? s.studentIds : [])));
    if (idSigs.some((sig) => sig === "[]") || new Set(idSigs).size !== 1) continue;
    const mName = (m.student ?? "").trim();
    if (mName && !lessonSrcs.some((s) => (s.student ?? "").trim() === mName)) continue;

    const targetIds = JSON.parse(idSigs[0]);
    stats.mergedMatched += 1;
    if (apply) {
      const cond = [
        `_id=${eq(m._id)}`,
        "kind=eq.merged",
        "stage=neq.removed",
        ...(m.generation != null ? [`generation=eq.${m.generation}`] : []),
        ...(m.audioVersion != null ? [`audioVersion=eq.${m.audioVersion}`] : []),
        "or=(studentIds.is.null,studentIds.eq.%5B%5D)",
        "select=_id",
      ].join("&");
      const patched = await pg("PATCH", "classroom_lessons", cond, { studentIds: targetIds }, "return=representation");
      if (patched.length) stats.mergedUpdated += 1;
      else stats.mergedConflicts += 1;
    }
  }
  return stats;
}

export async function runCheck(opts = {}) {
  const pg = opts.pg ?? defaultPg;
  const now = opts.now ?? Date.now();
  const since = opts.since ?? now - DAY_MS;
  const windowDays = opts.windowDays ?? 7;
  const requireRecent = Boolean(opts.requireRecent);
  if (!Number.isFinite(since)) throw new Error("--since 必须是毫秒时间戳");
  if (!Number.isFinite(windowDays) || windowDays < 0) throw new Error("--window 必须是非负天数");

  // 严格验收仅抽检桌面端 app 自然建档的课表课，防止网页手动上传（audioSource=manual）掩盖 scheduledLesson 建档故障；
  // 活跃 7 天合并窗口仍覆盖 app + manual 全来源。
  const recentRows = await fetchAllPages(
    pg,
    "classroom_lessons",
    `kind=eq.lesson&audioSource=eq.app&stage=neq.removed&createdAt=gte.${Math.floor(since)}&select=_id,student,studentIds,stage,createdAt,audioSource`,
    "createdAt.desc,_id.asc",
  );
  const recentNamed = recentRows.filter((r) => (r.student ?? "").trim() !== "");
  const recentEmpty = recentNamed.filter((r) => normalizeIds(Array.isArray(r.studentIds) ? r.studentIds : []).length === 0);

  // 与 logic.ts lessonWindow 一致：上海时区 windowDays 天前零点起算
  const windowFrom = shanghaiDayStart(now) - windowDays * DAY_MS;
  const windowLessons = await fetchAllPages(
    pg,
    "classroom_lessons",
    `kind=eq.lesson&stage=neq.removed&startAt=gte.${windowFrom}&select=_id,student,studentIds,course,location,stage,startAt,endAt`,
    "startAt.desc,_id.asc",
  );
  const windowNamed = windowLessons.filter((r) => (r.student ?? "").trim() !== "");
  const windowEmptyAll = windowNamed.filter((r) => normalizeIds(Array.isArray(r.studentIds) ? r.studentIds : []).length === 0);

  const windowMerged = await fetchAllPages(
    pg,
    "classroom_lessons",
    `kind=eq.merged&stage=neq.removed&startAt=gte.${windowFrom}&select=_id,student,studentIds,sources`,
    "startAt.desc,_id.asc",
  );
  const windowEmptyMerged = windowMerged.filter((m) => {
    const hasScheduledSource = Array.isArray(m.sources) && m.sources.some((s) => SCHEDULE_ID_RE.test(String(s)));
    return hasScheduledSource && normalizeIds(Array.isArray(m.studentIds) ? m.studentIds : []).length === 0;
  });

  // 仅在窗口存在待分类空行时才按需加载 wb_cache，稳态全绿巡检零 wb_cache 读取
  const safety = windowEmptyAll.length > 0 || windowEmptyMerged.length > 0 ? await loadSafetyContext(pg).catch(() => null) : null;
  const canLive = opts.liveClassify !== false && Boolean(safety?.hasRoster) && hasFeishuConfig(opts);

  const windowActionableEmpty = [];
  const windowManualReviewDetails = [];
  const manualReasonById = new Map();
  const unresolvedEmpty = [];
  let apiErrors = 0;

  for (const r of windowEmptyAll) {
    // 联网模式与 runBackfill 走完全同一条判断树（本地预检 -> 实时 batch_get），离线模式回退快照分类
    const skipReason = safety ? (canLive ? classifyLocalPrecheck(r, safety) : classifySnapshotOnly(r, safety)) : "";
    if (skipReason) {
      windowManualReviewDetails.push({ id: r._id, reason: skipReason });
      manualReasonById.set(r._id, skipReason);
    } else {
      unresolvedEmpty.push(r);
    }
  }

  // 对未命中 wb_cache 的窗口空行做一次 batch_get，与 runBackfill 共用同一分类器，杜绝有意跳过项误红
  if (unresolvedEmpty.length > 0) {
    if (canLive) {
      const liveMap = await fetchLiveMap(unresolvedEmpty.map((r) => r._id), opts);
      for (const r of unresolvedEmpty) {
        const res = classifyLiveRecord(r, safety, liveMap.get(r._id));
        if (res.kind === "api_error") {
          apiErrors += 1;
          windowActionableEmpty.push(r._id);
        } else if (res.kind === "skip") {
          windowManualReviewDetails.push({ id: r._id, reason: res.reason });
          manualReasonById.set(r._id, res.reason);
        } else {
          windowActionableEmpty.push(r._id);
        }
      }
    } else {
      for (const r of unresolvedEmpty) windowActionableEmpty.push(r._id);
    }
  }

  // 区分「可自动补齐却仍为空的 merged 行（阻断）」与「因源课待人工核对而被有意跳过的 merged 行（不误阻断）」
  const windowActionableEmptyMerged = [];
  const windowMergedManualReviewDetails = [];
  if (windowEmptyMerged.length > 0) {
    const lessonById = new Map(windowLessons.map((r) => [r._id, r]));
    const missingSrcIds = [
      ...new Set(
        windowEmptyMerged
          .flatMap((m) => (Array.isArray(m.sources) ? m.sources.map(String) : []))
          .filter((id) => SCHEDULE_ID_RE.test(id) && !lessonById.has(id)),
      ),
    ];
    for (let i = 0; i < missingSrcIds.length; i += 80) {
      const chunk = missingSrcIds.slice(i, i + 80).map((id) => `"${id}"`).join(",");
      const extra = await pg(
        "GET",
        "classroom_lessons",
        `_id=in.(${encodeURIComponent(chunk)})&stage=neq.removed&select=_id,kind,student,studentIds,course,location,stage,startAt,endAt`,
      );
      for (const s of extra) lessonById.set(s._id, s);
    }

    // 对窗口外且空 studentIds 的源课同样做一次分类
    const extraEmptySrcs = missingSrcIds
      .map((id) => lessonById.get(id))
      .filter((s) => s && (s.kind ?? "lesson") === "lesson" && normalizeIds(Array.isArray(s.studentIds) ? s.studentIds : []).length === 0);
    const extraUnresolved = [];
    for (const s of extraEmptySrcs) {
      if (manualReasonById.has(s._id)) continue;
      const skipReason = safety ? (canLive ? classifyLocalPrecheck(s, safety) : classifySnapshotOnly(s, safety)) : "";
      if (skipReason) manualReasonById.set(s._id, skipReason);
      else extraUnresolved.push(s);
    }
    if (extraUnresolved.length > 0 && canLive) {
      const extraLiveMap = await fetchLiveMap(extraUnresolved.map((s) => s._id), opts);
      for (const s of extraUnresolved) {
        const res = classifyLiveRecord(s, safety, extraLiveMap.get(s._id));
        if (res.kind === "api_error") apiErrors += 1;
        else if (res.kind === "skip") manualReasonById.set(s._id, res.reason);
      }
    }

    for (const m of windowEmptyMerged) {
      const schedIds = (Array.isArray(m.sources) ? m.sources.map(String) : []).filter((id) => SCHEDULE_ID_RE.test(id));
      const allPresent = schedIds.length > 0 && schedIds.every((id) => lessonById.has(id));
      if (!allPresent) {
        windowActionableEmptyMerged.push(m._id);
        continue;
      }
      const emptySchedIds = schedIds.filter((id) => {
        const src = lessonById.get(id);
        return normalizeIds(Array.isArray(src?.studentIds) ? src.studentIds : []).length === 0;
      });
      if (emptySchedIds.length > 0 && emptySchedIds.every((id) => manualReasonById.has(id))) {
        windowMergedManualReviewDetails.push({
          id: m._id,
          reason: "source_manual_review",
          sources: emptySchedIds.map((id) => ({ id, reason: manualReasonById.get(id) })),
        });
      } else {
        windowActionableEmptyMerged.push(m._id);
      }
    }
  }

  const hardOk =
    recentEmpty.length === 0 &&
    windowActionableEmpty.length === 0 &&
    windowActionableEmptyMerged.length === 0 &&
    apiErrors === 0;
  const inconclusive = hardOk && recentNamed.length === 0;
  const ok = hardOk && (!requireRecent || !inconclusive);
  const result = {
    mode: "check",
    status: !hardOk ? "failed" : inconclusive ? "inconclusive" : "ok",
    since,
    windowDays,
    windowFrom,
    requireRecent,
    apiErrors,
    recentChecked: recentNamed.length,
    recentEmptyStudentIds: recentEmpty.length,
    recentSampleIds: recentEmpty.slice(0, 10).map((r) => r._id),
    windowLessonsChecked: windowNamed.length,
    windowEmptyLessons: windowEmptyAll.length,
    windowActionableEmpty: windowActionableEmpty.length,
    windowActionableSampleIds: windowActionableEmpty.slice(0, 10),
    windowManualReviewEmpty: windowManualReviewDetails.length,
    windowManualReviewSampleIds: windowManualReviewDetails.slice(0, 10).map((x) => x.id),
    windowManualReviewDetails,
    windowMergedChecked: windowMerged.length,
    windowEmptyMerged: windowEmptyMerged.length,
    windowActionableEmptyMerged: windowActionableEmptyMerged.length,
    windowMergedSampleIds: windowActionableEmptyMerged.slice(0, 10),
    windowMergedManualReviewEmpty: windowMergedManualReviewDetails.length,
    windowMergedManualReviewDetails,
  };
  return { ok, result };
}

/** 一次性抽检：将活跃窗口内已回填的课表课 studentIds 与实时飞书对比，捕捉过期 wb_cache 写入的陈旧 ID */
export async function runVerifyLive(opts = {}) {
  const pg = opts.pg ?? defaultPg;
  const now = opts.now ?? Date.now();
  const windowDays = opts.windowDays ?? 7;
  if (!Number.isFinite(windowDays) || windowDays < 0) throw new Error("--window 必须是非负天数");

  const windowFrom = shanghaiDayStart(now) - windowDays * DAY_MS;
  const rows = await fetchAllPages(
    pg,
    "classroom_lessons",
    `kind=eq.lesson&stage=neq.removed&startAt=gte.${windowFrom}&select=_id,student,studentIds,startAt`,
    "startAt.desc,_id.asc",
  );
  const filled = rows.filter((r) => normalizeIds(Array.isArray(r.studentIds) ? r.studentIds : []).length > 0);
  const liveMap = await fetchLiveMap(filled.map((r) => r._id), opts);

  let matched = 0;
  let apiErrors = 0;
  const mismatches = [];
  const notFound = [];
  const malformed = [];

  for (const r of filled) {
    const stored = normalizeIds(r.studentIds);
    const res = liveMap.get(r._id);
    if (!res || res.status === "error") {
      apiErrors += 1;
      continue;
    }
    if (res.status === "not_found" || !res.record) {
      notFound.push({ id: r._id, storedIds: stored });
      continue;
    }
    const parsed = parseLinkField(res.record.fields?.["学生"]);
    if (parsed.malformed) {
      malformed.push({ id: r._id, storedIds: stored });
      continue;
    }
    if (JSON.stringify(stored) !== JSON.stringify(parsed.ids)) {
      mismatches.push({ id: r._id, storedIds: stored, liveIds: parsed.ids });
    } else {
      matched += 1;
    }
  }

  const hasHardFailure = apiErrors > 0 || mismatches.length > 0 || malformed.length > 0;
  const status = hasHardFailure
    ? "failed"
    : filled.length === 0
      ? "inconclusive"
      : notFound.length > 0
        ? matched === 0
          ? "inconclusive"
          : "needs_review"
        : "ok";
  const ok = status === "ok";
  return {
    ok,
    result: {
      mode: "verify-live",
      status,
      windowDays,
      windowFrom,
      checked: filled.length,
      matched,
      mismatches,
      notFound,
      malformed,
      apiErrors,
    },
  };
}

export async function runBackfill(opts = {}) {
  const pg = opts.pg ?? defaultPg;
  const apply = Boolean(opts.apply);
  const all = Boolean(opts.all);
  const days = opts.days ?? 30;
  const now = opts.now ?? Date.now();

  const safety = await loadSafetyContext(pg);
  if (!safety.hasRoster) {
    throw new Error("wb_cache 缺少有效 roster 快照（或 syncedAt<=0 已失效），请先刷新工作台 /work/ 后再执行回填");
  }

  const baseFilter = [
    "kind=eq.lesson",
    "stage=neq.removed",
    "or=(studentIds.is.null,studentIds.eq.%5B%5D)",
    ...(all ? [] : [`startAt=gte.${Math.floor(now - days * DAY_MS)}`]),
    "select=_id,student,studentIds,course,location,stage,startAt,endAt,generation,audioVersion",
  ].join("&");
  const rows = await fetchAllPages(pg, "classroom_lessons", baseFilter, "startAt.desc,_id.asc");

  const stats = {
    mode: apply ? "apply" : "dry-run",
    scanned: rows.length,
    matched: 0,
    updated: 0,
    conflicts: 0,
    skippedBlankStudent: 0,
    skippedNotFound: 0,
    skippedNoLink: 0,
    skippedMalformed: 0,
    skippedMultiStudent: 0,
    skippedHomonym: 0,
    skippedSnapshotConflict: 0,
    skippedMissingCreated: 0,
    skippedCreatedAfterLesson: 0,
    skippedMismatch: 0,
    apiErrors: 0,
  };

  // 先过本地零成本护栏，仅对候选记录批量查飞书（batch_get 每次 100 条，大幅省 API 与限流风险）
  const candidates = [];
  for (const row of rows) {
    const localReason = classifyLocalPrecheck(row, safety);
    if (localReason === "blank_student") {
      stats.skippedBlankStudent += 1;
      continue;
    }
    if (localReason === "snapshot_conflict") {
      stats.skippedSnapshotConflict += 1;
      continue;
    }
    if (localReason === "homonym") {
      stats.skippedHomonym += 1;
      continue;
    }
    candidates.push(row);
  }

  const liveMap = await fetchLiveMap(candidates.map((r) => r._id), opts);
  const skipCounter = {
    not_found: "skippedNotFound",
    malformed_link: "skippedMalformed",
    no_link: "skippedNoLink",
    multi_student: "skippedMultiStudent",
    snapshot_conflict: "skippedSnapshotConflict",
    missing_created: "skippedMissingCreated",
    created_after_lesson: "skippedCreatedAfterLesson",
    field_mismatch: "skippedMismatch",
  };

  for (const row of candidates) {
    const verdict = classifyLiveRecord(row, safety, liveMap.get(row._id));
    if (verdict.kind === "api_error") {
      stats.apiErrors += 1;
      continue;
    }
    if (verdict.kind === "skip") {
      stats[skipCounter[verdict.reason]] += 1;
      continue;
    }

    stats.matched += 1;
    if (apply) {
      const cond = [
        `_id=${eq(row._id)}`,
        "kind=eq.lesson",
        "stage=neq.removed",
        `student=${eq(row.student)}`,
        ...(row.generation != null ? [`generation=eq.${row.generation}`] : []),
        ...(row.audioVersion != null ? [`audioVersion=eq.${row.audioVersion}`] : []),
        "or=(studentIds.is.null,studentIds.eq.%5B%5D)",
        "select=_id",
      ].join("&");
      const patched = await pg("PATCH", "classroom_lessons", cond, { studentIds: verdict.ids }, "return=representation");
      if (patched.length) stats.updated += 1;
      else stats.conflicts += 1;
    }
  }

  const mergedStats = await reconcileMergedRows(pg, apply);
  const result = { ...stats, ...mergedStats };
  return { ok: stats.apiErrors === 0, result };
}

async function cli() {
  loadEnvFile();
  const args = process.argv.slice(2);
  const argValue = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes("--check")) {
    const since = argValue("--since") !== undefined ? Number(argValue("--since")) : undefined;
    const windowDays = argValue("--window") !== undefined ? Number(argValue("--window")) : 7;
    const requireRecent = args.includes("--require-recent");
    const { ok, result } = await runCheck({ since, windowDays, requireRecent });
    console.log(JSON.stringify(result, null, 2));
    if (!ok) process.exit(1);
    return;
  }
  if (args.includes("--verify-live")) {
    const windowDays = argValue("--window") !== undefined ? Number(argValue("--window")) : 7;
    const { ok, result } = await runVerifyLive({ windowDays });
    console.log(JSON.stringify(result, null, 2));
    if (!ok) process.exit(1);
    return;
  }
  const apply = args.includes("--apply");
  const all = args.includes("--all");
  const days = argValue("--days") !== undefined ? Number(argValue("--days")) : 30;
  const { ok, result } = await runBackfill({ apply, all, days });
  console.log(JSON.stringify(result, null, 2));
  if (!ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await cli();
}
