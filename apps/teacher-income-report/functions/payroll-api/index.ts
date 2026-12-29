/**
 * payroll-api —— 菁仕老师收入详情唯一的后端云函数。
 *
 * 安全与一致性保证：
 * - 所有表（payroll_files / payroll_state / payroll_feishu_exports）均开 RLS、不建 policy，
 *   只有这里以 service_role 读写，并强制校验飞书已登录且在 feedback_admins 中 active=true 且 role in ('admin', 'super')。
 * - 按需签名：bootstrap 只给 lessonFee/global 签 1 次 URL，月度文件切月时按需调 sign-download 签发。
 * - 服务端 CSV 校验：commit-file 读取 Storage 真实文件内容并用共享校验器核对表头、月份格式和数字字段，防非法 CSV 覆写。
 * - 乐观锁与事务：普通 save-state 用 version 条件更新；评分文件提交/删除走 PostgreSQL 事务 RPC 同时校验 version。
 * - 飞书导出原子锁：通过 rpc/payroll_acquire_export_lock 行锁抢占 lockId，所有回写均校验 lockId 归属。
 */
import { randomUUID } from "node:crypto";

import cloudbase from "@cloudbase/node-sdk";

import { validateCsvContentForSlot } from "../../web/assets/payroll-helpers.js";
import {
  FeishuSheetsClient,
  FeishuSheetsError,
  currentShanghaiMonth,
  executeLockedFeishuExport,
} from "./feishu-sheets";
import type { IncomeExportModel } from "./feishu-sheets";

const app = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV });

const VALID_SLOTS = new Set(["lessonFee", "taxSocial", "reimbursements", "teacherScores"]);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_CSV_BYTES = 20 * 1024 * 1024;

class UserError extends Error {
  readonly code: string;
  readonly extra?: Record<string, unknown>;
  constructor(message: string, code = "BAD_REQUEST", extra?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少服务端配置 ${name}`);
  return value;
}

function optionalEnv(name: string): string {
  return process.env[name]?.trim() || "";
}

const gateway = () => `https://${env("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1`;
const storageBucket = () => optionalEnv("PAYROLL_STORAGE_BUCKET") || "planning";
const serviceAuth = () => ({ authorization: `Bearer ${env("CLOUDBASE_API_KEY")}`, "content-type": "application/json" });
const eq = (value: string | number) => `eq.${encodeURIComponent(String(value))}`;

async function rest<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<T[]> {
  const response = await fetch(`${gateway()}/rdb/rest/${path}`, {
    ...init,
    headers: {
      ...serviceAuth(),
      accept: "application/json",
      "accept-profile": "public",
      "content-profile": "public",
      prefer: "return=representation",
      ...init.headers,
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`数据库请求失败：${response.status} ${text.slice(0, 240)}`);
  return text ? (JSON.parse(text) as T[]) : [];
}

async function rpc<T = Record<string, unknown>>(fnName: string, args: Record<string, unknown>): Promise<T[]> {
  return rest<T>(`rpc/${encodeURIComponent(fnName)}`, {
    method: "POST",
    body: JSON.stringify(args),
  });
}

interface AdminUser {
  uid: string;
  name: string;
  role: string;
  feishuOpenId?: string;
}

async function assertAdmin(): Promise<AdminUser> {
  let uid: string | undefined;
  try {
    const user = app.auth().getUserInfo() as { uid?: string; isAnonymous?: boolean } | undefined;
    uid = user && !user.isAnonymous ? user.uid : undefined;
  } catch {
    uid = undefined;
  }
  if (!uid) throw new UserError("请先使用飞书登录", "UNAUTHENTICATED");

  const rows = await rest<{
    user_id: string;
    display_name: string | null;
    role: string | null;
    active: boolean;
    feishu_open_id: string | null;
  }>(`feedback_admins?select=user_id,display_name,role,active,feishu_open_id&user_id=${eq(uid)}&active=eq.true`);

  const profile = rows[0];
  if (!profile) throw new UserError("当前账号未在教务白名单中，请联系管理员", "FORBIDDEN");
  const role = (profile.role || "").trim();
  if (role !== "admin" && role !== "super") {
    throw new UserError("老师收入仅对管理员开放，当前账号权限不足，请联系管理员在教务系统开通 admin 权限", "FORBIDDEN");
  }
  return {
    uid,
    name: profile.display_name?.trim() || "管理员",
    role,
    feishuOpenId: profile.feishu_open_id?.trim() || undefined,
  };
}

function validateSlotAndScope(slot: unknown, scope: unknown): { slot: string; scope: string } {
  if (typeof slot !== "string" || !VALID_SLOTS.has(slot)) {
    throw new UserError(`不支持的文件槽位：${String(slot ?? "")}`);
  }
  if (typeof scope !== "string") throw new UserError("缺少文件归属范围");
  if (slot === "lessonFee") {
    if (scope !== "global") throw new UserError("课时费 CSV 的 scope 必须为 global");
  } else if (!MONTH_RE.test(scope)) {
    throw new UserError(`月份格式无效：${scope}`);
  }
  return { slot, scope };
}

function validateStoragePath(slot: string, scope: string, path: unknown): string {
  if (typeof path !== "string") throw new UserError("缺少 storagePath");
  const pattern = new RegExp(`^payroll/${slot}/${scope}/[0-9a-f-]{36}\\.csv$`);
  if (!pattern.test(path)) throw new UserError("非法的存储路径");
  return path;
}

// ---------- CloudBase Storage（复用 planning 桶 payroll/ 前缀） ----------

async function signStorageUpload(path: string): Promise<string> {
  const response = await fetch(`${gateway()}/storages/object/upload/sign/${storageBucket()}/${path}`, {
    method: "POST",
    headers: serviceAuth(),
    body: "{}",
  });
  const body = (await response.json().catch(() => ({}))) as { fullUrl?: string };
  if (!response.ok || !body.fullUrl) throw new Error(`获取上传签名失败：${response.status}`);
  return body.fullUrl;
}

async function signStorageDownload(path: string, expiresIn = 900): Promise<string> {
  const response = await fetch(`${gateway()}/storages/object/sign/${storageBucket()}/${path}`, {
    method: "POST",
    headers: serviceAuth(),
    body: JSON.stringify({ expiresIn }),
  });
  const body = (await response.json().catch(() => ({}))) as { fullSignedURL?: string };
  if (!response.ok || !body.fullSignedURL) throw new Error(`获取文件下载链接失败：${response.status}`);
  return body.fullSignedURL;
}

async function headStorageObject(path: string): Promise<{ exists: boolean; sizeBytes: number }> {
  const response = await fetch(`${gateway()}/storages/object/authenticated/${storageBucket()}/${path}`, {
    method: "HEAD",
    headers: { authorization: `Bearer ${env("CLOUDBASE_API_KEY")}` },
  });
  if (response.status === 404) return { exists: false, sizeBytes: 0 };
  if (!response.ok) throw new Error(`校验已上传文件失败：${response.status}`);
  const sizeBytes = Number(response.headers.get("content-length") ?? 0);
  return { exists: true, sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0 };
}

async function readStorageObjectText(path: string): Promise<string> {
  const response = await fetch(`${gateway()}/storages/object/authenticated/${storageBucket()}/${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${env("CLOUDBASE_API_KEY")}` },
  });
  if (!response.ok) throw new Error(`服务端校验读取 CSV 失败：${response.status}`);
  return response.text();
}

async function deleteStorageObject(path: string): Promise<void> {
  if (!path) return;
  try {
    const response = await fetch(`${gateway()}/storages/object/${storageBucket()}/${path}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${env("CLOUDBASE_API_KEY")}` },
    });
    if (!response.ok && response.status !== 404) throw new Error(String(response.status));
  } catch (error) {
    console.warn("[payroll-api] 删除存储对象失败", path, error);
  }
}

interface PayrollFileRow {
  slot: string;
  scope: string;
  file_name: string;
  storage_path: string;
  size_bytes: number;
  row_count: number;
  summary: string;
  uploaded_by: string;
  uploaded_at: string;
}

interface PayrollStateRow {
  id: number;
  version: number;
  base_salaries: unknown[] | null;
  base_salaries_source: string;
  student_ownership: unknown[] | null;
  student_ownership_source: string;
  parameters: Record<string, number> | null;
  parameters_source: string;
  teacher_scores_by_month: Record<string, unknown[]>;
  teacher_score_sources_by_month: Record<string, string>;
  extra_adjustments: Record<string, unknown[]>;
  net_pay_adjustments: Record<string, unknown[]>;
  company_cost_adjustments: Record<string, unknown[]>;
  lesson_adjustments: Record<string, unknown>;
  hidden_teachers: string[];
  updated_by: string;
  updated_at: string;
}

interface PayrollFeishuExportRow {
  month: string;
  spreadsheet_token: string;
  url: string;
  title: string;
  status?: string;
  lock_id?: string;
  last_error?: string;
  teacher_count: number;
  hidden_count: number;
  exported_by: string;
  exported_at: string;
  created_at: string;
  updated_at?: string;
}

function serializeFile(row: PayrollFileRow, downloadUrl?: string) {
  return {
    slot: row.slot,
    scope: row.scope,
    fileName: row.file_name,
    storagePath: row.storage_path,
    sizeBytes: Number(row.size_bytes || 0),
    rowCount: Number(row.row_count || 0),
    summary: row.summary || "",
    uploadedBy: row.uploaded_by || "",
    uploadedAt: row.uploaded_at,
    ...(downloadUrl ? { downloadUrl } : {}),
  };
}

function serializeState(row: PayrollStateRow | undefined) {
  if (!row) return null;
  return {
    version: Number(row.version || 1),
    baseSalaries: row.base_salaries,
    baseSalariesSource: row.base_salaries_source || "",
    studentOwnership: row.student_ownership,
    studentOwnershipSource: row.student_ownership_source || "",
    parameters: row.parameters,
    parametersSource: row.parameters_source || "",
    teacherScoresByMonth: row.teacher_scores_by_month || {},
    teacherScoreSourcesByMonth: row.teacher_score_sources_by_month || {},
    extraAdjustments: row.extra_adjustments || {},
    netPayAdjustments: row.net_pay_adjustments || {},
    companyCostAdjustments: row.company_cost_adjustments || {},
    lessonAdjustments: row.lesson_adjustments || {},
    hiddenTeachers: Array.isArray(row.hidden_teachers) ? row.hidden_teachers : [],
    updatedBy: row.updated_by || "",
    updatedAt: row.updated_at,
  };
}

function serializeExport(row: PayrollFeishuExportRow) {
  return {
    month: row.month,
    spreadsheetToken: row.spreadsheet_token,
    url: row.url,
    title: row.title,
    status: row.status || "ready",
    lastError: row.last_error || "",
    teacherCount: Number(row.teacher_count || 0),
    hiddenCount: Number(row.hidden_count || 0),
    exportedBy: row.exported_by || "",
    exportedAt: row.exported_at,
    createdAt: row.created_at,
  };
}

async function handleBootstrap(user: AdminUser) {
  const [stateRows, fileRows, exportRows] = await Promise.all([
    rest<PayrollStateRow>("payroll_state?id=eq.1"),
    rest<PayrollFileRow>("payroll_files?order=uploaded_at.desc"),
    rest<PayrollFeishuExportRow>("payroll_feishu_exports?order=month.desc"),
  ]);

  const files = await Promise.all(
    fileRows.map(async (row) => {
      if (row.slot === "lessonFee" && row.scope === "global") {
        try {
          const downloadUrl = await signStorageDownload(row.storage_path);
          return serializeFile(row, downloadUrl);
        } catch (error) {
          console.warn("[payroll-api] 签发课时费下载链接失败", row.storage_path, error);
        }
      }
      return serializeFile(row);
    }),
  );

  // 过滤掉尚未拿到 spreadsheet_token 的空占位行（如首次创建飞书表格前失败留下的空壳）
  const exports = exportRows.filter((row) => Boolean(row.spreadsheet_token)).map(serializeExport);

  return {
    user: { uid: user.uid, name: user.name, role: user.role },
    shanghaiMonth: currentShanghaiMonth(),
    state: serializeState(stateRows[0]),
    files,
    feishuExports: exports,
  };
}

async function handleSignDownload(event: { items?: unknown }) {
  if (!Array.isArray(event.items) || !event.items.length || event.items.length > 6) {
    throw new UserError("items 须为 1–6 条文件标识");
  }
  const validated = event.items.map((item) => {
    const obj = item as { slot?: unknown; scope?: unknown };
    return validateSlotAndScope(obj?.slot, obj?.scope);
  });

  const signed = await Promise.all(
    validated.map(async ({ slot, scope }) => {
      const rows = await rest<PayrollFileRow>(`payroll_files?slot=${eq(slot)}&scope=${eq(scope)}`);
      const row = rows[0];
      if (!row) return { slot, scope, exists: false };
      const downloadUrl = await signStorageDownload(row.storage_path);
      return { slot, scope, exists: true, storagePath: row.storage_path, downloadUrl };
    }),
  );
  return { files: signed };
}

async function handleSignUpload(event: { slot?: unknown; scope?: unknown }) {
  const { slot, scope } = validateSlotAndScope(event.slot, event.scope);
  const storagePath = `payroll/${slot}/${scope}/${randomUUID()}.csv`;
  const uploadUrl = await signStorageUpload(storagePath);
  return { slot, scope, storagePath, uploadUrl };
}

async function handleCommitFile(
  user: AdminUser,
  event: {
    slot?: unknown;
    scope?: unknown;
    storagePath?: unknown;
    fileName?: unknown;
    rowCount?: unknown;
    summary?: unknown;
    allowEmpty?: unknown;
    parsedTeacherScores?: unknown;
    expectedVersion?: unknown;
  },
) {
  const { slot, scope } = validateSlotAndScope(event.slot, event.scope);
  const storagePath = validateStoragePath(slot, scope, event.storagePath);
  const fileName = typeof event.fileName === "string" ? event.fileName.trim().slice(0, 300) : "";
  if (!fileName) throw new UserError("缺少文件名");

  const meta = await headStorageObject(storagePath);
  if (!meta.exists) throw new UserError("云存储里找不到刚上传的文件，请重试上传");
  if (meta.sizeBytes <= 0) {
    await deleteStorageObject(storagePath);
    throw new UserError("上传的 CSV 文件为空，未替换原文件");
  }
  if (meta.sizeBytes > MAX_CSV_BYTES) {
    await deleteStorageObject(storagePath);
    throw new UserError("CSV 文件超过 20 MB 上限");
  }

  // 服务端读取真实上传的 CSV 并用共享校验器校验表头、月份格式与数值合法性，杜绝非法文件覆盖云端有效文件
  let verifiedRowCount = 0;
  try {
    const csvText = await readStorageObjectText(storagePath);
    const check = validateCsvContentForSlot(slot, csvText);
    const allowEmpty = Boolean(event.allowEmpty) && slot === "reimbursements";
    if (check.validRowCount <= 0 && !allowEmpty) {
      throw new UserError("CSV 未包含有效数据行，未替换原文件");
    }
    verifiedRowCount = check.validRowCount;
  } catch (error) {
    await deleteStorageObject(storagePath);
    if (error instanceof UserError) throw error;
    throw new UserError(error instanceof Error ? error.message : "CSV 内容校验失败，未替换原文件");
  }

  const summary = typeof event.summary === "string" ? event.summary.trim().slice(0, 500) : "";

  // 评分 CSV 走数据库原子事务 + 强制乐观锁 expectedVersion 校验，绝不允许缺省版本绕过
  if (slot === "teacherScores") {
    if (!Array.isArray(event.parsedTeacherScores) || !event.parsedTeacherScores.length) {
      await deleteStorageObject(storagePath);
      throw new UserError("缺少有效的评分数据");
    }
    const expectedVersion = Number(event.expectedVersion);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      await deleteStorageObject(storagePath);
      throw new UserError("缺少有效的页面版本号（expectedVersion），请刷新页面后重新上传评分");
    }
    const [res] = await rpc<{
      conflict: boolean;
      current_version: number;
      updated_by: string;
      old_storage_path: string;
      uploaded_at: string;
    }>("payroll_commit_score_file", {
      p_scope: scope,
      p_file_name: fileName,
      p_storage_path: storagePath,
      p_size_bytes: meta.sizeBytes,
      p_row_count: verifiedRowCount,
      p_summary: summary,
      p_actor: user.name,
      p_scores: event.parsedTeacherScores,
      p_source_label: `${fileName} · 云端保存`,
      p_expected_version: expectedVersion,
    });
    if (res?.conflict) {
      await deleteStorageObject(storagePath);
      const [latest] = await rest<PayrollStateRow>("payroll_state?id=eq.1");
      throw new UserError(
        `${res.updated_by || "另一位管理员"} 刚刚更新了数据，为避免互相覆盖，请先刷新加载最新数据再上传评分`,
        "STATE_CONFLICT",
        { state: serializeState(latest) },
      );
    }
    if (res?.old_storage_path && res.old_storage_path !== storagePath) {
      await deleteStorageObject(res.old_storage_path);
    }
    return {
      file: serializeFile(
        {
          slot,
          scope,
          file_name: fileName,
          storage_path: storagePath,
          size_bytes: meta.sizeBytes,
          row_count: verifiedRowCount,
          summary,
          uploaded_by: user.name,
          uploaded_at: res?.uploaded_at || new Date().toISOString(),
        },
      ),
      stateVersion: Number(res?.current_version || 1),
    };
  }

  const existing = await rest<PayrollFileRow>(`payroll_files?slot=${eq(slot)}&scope=${eq(scope)}`);
  const oldPath = existing[0]?.storage_path;
  const now = new Date().toISOString();

  const [saved] = await rest<PayrollFileRow>("payroll_files?on_conflict=slot,scope", {
    method: "POST",
    headers: { prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify([
      {
        slot,
        scope,
        file_name: fileName,
        storage_path: storagePath,
        size_bytes: meta.sizeBytes,
        row_count: verifiedRowCount,
        summary,
        uploaded_by: user.name,
        uploaded_at: now,
      },
    ]),
  });

  if (oldPath && oldPath !== storagePath) {
    await deleteStorageObject(oldPath);
  }

  return { file: serializeFile(saved) };
}

async function handleDeleteFile(user: AdminUser, event: { slot?: unknown; scope?: unknown; expectedVersion?: unknown }) {
  const { slot, scope } = validateSlotAndScope(event.slot, event.scope);

  if (slot === "teacherScores") {
    const expectedVersion = Number(event.expectedVersion);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new UserError("缺少有效的页面版本号（expectedVersion），请刷新页面后再移除评分文件");
    }
    const [res] = await rpc<{
      conflict: boolean;
      current_version: number;
      updated_by: string;
      old_storage_path: string;
    }>("payroll_delete_score_file", {
      p_scope: scope,
      p_actor: user.name,
      p_expected_version: expectedVersion,
    });
    if (res?.conflict) {
      const [latest] = await rest<PayrollStateRow>("payroll_state?id=eq.1");
      throw new UserError(
        `${res.updated_by || "另一位管理员"} 刚刚更新了数据，请先刷新加载最新数据后再移除评分文件`,
        "STATE_CONFLICT",
        { state: serializeState(latest) },
      );
    }
    if (res?.old_storage_path) {
      await deleteStorageObject(res.old_storage_path);
    }
    return { deleted: true, slot, scope, stateVersion: Number(res?.current_version || 1) };
  }

  const existing = await rest<PayrollFileRow>(`payroll_files?slot=${eq(slot)}&scope=${eq(scope)}`);
  await rest(`payroll_files?slot=${eq(slot)}&scope=${eq(scope)}`, {
    method: "DELETE",
    headers: { prefer: "return=minimal" },
  });
  if (existing[0]?.storage_path) {
    await deleteStorageObject(existing[0].storage_path);
  }
  return { deleted: true, slot, scope };
}

async function handleSaveState(
  user: AdminUser,
  event: { patch?: Record<string, unknown>; expectedVersion?: unknown },
) {
  const patch = event.patch;
  if (!patch || typeof patch !== "object") throw new UserError("缺少保存内容");

  const [current] = await rest<PayrollStateRow>("payroll_state?id=eq.1");
  if (!current) throw new Error("数据库缺少 payroll_state 初始化行");
  const currentVersion = Number(current.version || 1);
  const expectedVersion = event.expectedVersion != null ? Number(event.expectedVersion) : null;

  if (expectedVersion != null && Number.isFinite(expectedVersion) && expectedVersion !== currentVersion) {
    throw new UserError(
      `${current.updated_by || "另一位管理员"} 刚刚更新了数据，为避免互相覆盖，请先刷新加载最新数据再修改`,
      "STATE_CONFLICT",
      { state: serializeState(current) },
    );
  }

  const nextVersion = currentVersion + 1;
  const update: Record<string, unknown> = {
    version: nextVersion,
    updated_by: user.name,
    updated_at: new Date().toISOString(),
  };

  const mapField = (clientKey: string, column: string) => {
    if (Object.prototype.hasOwnProperty.call(patch, clientKey)) {
      update[column] = patch[clientKey];
    }
  };

  mapField("baseSalaries", "base_salaries");
  mapField("baseSalariesSource", "base_salaries_source");
  mapField("studentOwnership", "student_ownership");
  mapField("studentOwnershipSource", "student_ownership_source");
  mapField("parameters", "parameters");
  mapField("parametersSource", "parameters_source");
  mapField("teacherScoresByMonth", "teacher_scores_by_month");
  mapField("teacherScoreSourcesByMonth", "teacher_score_sources_by_month");
  mapField("extraAdjustments", "extra_adjustments");
  mapField("netPayAdjustments", "net_pay_adjustments");
  mapField("companyCostAdjustments", "company_cost_adjustments");
  mapField("lessonAdjustments", "lesson_adjustments");
  if (Object.prototype.hasOwnProperty.call(patch, "hiddenTeachers")) {
    if (!Array.isArray(patch.hiddenTeachers)) throw new UserError("hiddenTeachers 必须是数组");
    update.hidden_teachers = patch.hiddenTeachers
      .map((item) => String(item ?? "").trim())
      .filter(Boolean);
  }

  const updated = await rest<PayrollStateRow>(`payroll_state?id=eq.1&version=${eq(currentVersion)}`, {
    method: "PATCH",
    headers: { prefer: "return=representation" },
    body: JSON.stringify(update),
  });
  if (!updated.length) {
    const [latest] = await rest<PayrollStateRow>("payroll_state?id=eq.1");
    throw new UserError(
      `${latest?.updated_by || "另一位管理员"} 刚刚更新了数据，为避免互相覆盖，请先刷新加载最新数据再修改`,
      "STATE_CONFLICT",
      { state: serializeState(latest) },
    );
  }
  return { version: nextVersion, updatedAt: update.updated_at };
}

async function handleExportFeishu(
  user: AdminUser,
  event: {
    month?: unknown;
    model?: IncomeExportModel;
    hiddenCount?: unknown;
    recreate?: unknown;
  },
) {
  const month = typeof event.month === "string" ? event.month.trim() : "";
  if (!MONTH_RE.test(month)) throw new UserError(`工资月份格式无效：${month}`);
  const model = event.model;
  if (!model || !Array.isArray(model.teachers) || !model.teachers.length) {
    throw new UserError("当前月份没有可导出的老师数据（请检查是否全部被排除）");
  }

  const hiddenCount = Number.isFinite(Number(event.hiddenCount)) ? Math.max(0, Math.round(Number(event.hiddenCount))) : 0;
  const lockId = randomUUID();
  const client = new FeishuSheetsClient({
    appId: env("FEISHU_APP_ID"),
    appSecret: env("FEISHU_APP_SECRET"),
  });

  const editorIds = new Set<string>();
  if (user.feishuOpenId) editorIds.add(user.feishuOpenId);
  for (const id of optionalEnv("FEISHU_EXPORT_EDITOR_OPEN_IDS").split(",")) {
    const cleaned = id.trim();
    if (cleaned) editorIds.add(cleaned);
  }

  return executeLockedFeishuExport(
    {
      month,
      lockId,
      actor: user.name,
      recreate: Boolean(event.recreate),
      model,
      hiddenCount,
      folderToken: optionalEnv("FEISHU_EXPORT_FOLDER_TOKEN") || undefined,
      editorOpenIds: [...editorIds],
    },
    {
      acquireLock: async ({ month: m, lockId: lid, actor, recreate }) => {
        const [row] = await rpc<{
          acquired: boolean;
          busy_by: string;
          is_new: boolean;
          spreadsheet_token: string;
          url: string;
          title: string;
          created_at: string;
        }>("payroll_acquire_export_lock", {
          p_month: m,
          p_lock_id: lid,
          p_actor: actor,
          p_recreate: recreate,
          p_timeout_seconds: 360,
        });
        return {
          acquired: Boolean(row?.acquired),
          busyBy: row?.busy_by || "",
          isNew: Boolean(row?.is_new),
          spreadsheetToken: row?.spreadsheet_token || "",
          url: row?.url || "",
          title: row?.title || "",
          createdAt: row?.created_at || new Date().toISOString(),
        };
      },
      saveCreatedToken: async ({ month: m, lockId: lid, spreadsheetToken, url, title }) => {
        const updated = await rest<PayrollFeishuExportRow>(
          `payroll_feishu_exports?month=${eq(m)}&lock_id=${eq(lid)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              spreadsheet_token: spreadsheetToken,
              url,
              title,
              updated_at: new Date().toISOString(),
            }),
          },
        );
        if (!updated.length) throw new Error("导出锁已失效，未能记录新建文档 token");
      },
      markReady: async ({ month: m, lockId: lid, spreadsheetToken, url, title, teacherCount, hiddenCount: hc, actor, createdAt }) => {
        const doneAt = new Date().toISOString();
        const [saved] = await rest<PayrollFeishuExportRow>(
          `payroll_feishu_exports?month=${eq(m)}&lock_id=${eq(lid)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              spreadsheet_token: spreadsheetToken,
              url,
              title,
              status: "ready",
              lock_id: "",
              last_error: "",
              teacher_count: teacherCount,
              hidden_count: hc,
              exported_by: actor,
              exported_at: doneAt,
              created_at: createdAt,
              updated_at: doneAt,
            }),
          },
        );
        if (!saved) throw new Error("导出锁已被替换，未更新完成状态");
        return serializeExport(saved);
      },
      markFailed: async ({ month: m, lockId: lid, error }) => {
        await rest(`payroll_feishu_exports?month=${eq(m)}&lock_id=${eq(lid)}`, {
          method: "PATCH",
          headers: { prefer: "return=minimal" },
          body: JSON.stringify({
            status: "failed",
            lock_id: "",
            last_error: error,
            updated_at: new Date().toISOString(),
          }),
        });
      },
      createSpreadsheet: (opts) => client.createSpreadsheet(opts),
      grantCollaborator: (token, openId, perm) => client.grantCollaborator(token, openId, perm),
      overwriteSpreadsheet: (token, plan) => client.overwriteSpreadsheet(token, plan),
    },
  );
}

export async function main(event: Record<string, unknown> = {}) {
  try {
    const user = await assertAdmin();
    const action = typeof event.action === "string" ? event.action : "";
    switch (action) {
      case "bootstrap":
        return { ok: true, ...(await handleBootstrap(user)) };
      case "sign-download":
        return { ok: true, ...(await handleSignDownload(event)) };
      case "sign-upload":
        return { ok: true, ...(await handleSignUpload(event)) };
      case "commit-file":
        return { ok: true, ...(await handleCommitFile(user, event)) };
      case "delete-file":
        return { ok: true, ...(await handleDeleteFile(user, event)) };
      case "save-state":
        return { ok: true, ...(await handleSaveState(user, event as { patch?: Record<string, unknown>; expectedVersion?: unknown })) };
      case "export-feishu":
        return { ok: true, ...(await handleExportFeishu(user, event)) };
      default:
        return { ok: false, code: "UNKNOWN_ACTION", error: `未知操作：${action || "(空)"}` };
    }
  } catch (error) {
    const code = error instanceof UserError || error instanceof FeishuSheetsError ? error.code : "INTERNAL_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    const extra = error instanceof UserError && error.extra ? error.extra : {};
    console.error("[payroll-api]", code, message);
    return { ok: false, code, error: message, ...extra };
  }
}
