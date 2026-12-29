/**
 * 飞书电子表格（Sheets v2 / v3）导出与安全原地覆写。
 *
 * 关键可靠性保证：
 * 1. 遵循飞书官方 API 规范：
 *    - 更新列宽 PUT /dimension_range 使用 1-based 两端包含区间 + dimensionProperties.fixedSize；
 *    - 批量写入 values_batch_update 遵守单次 ≤ 5000 行 / ≤ 100 列（超 100 列显式报错不静默截断）；
 *    - 精准错误分类：仅在文档存在性查询（querySheets）收到官方 1310214（不存在）/ 1310249（已删除）时
 *      返回 SPREADSHEET_NOT_FOUND 允许重建；1310213（权限不足）返回 SPREADSHEET_FORBIDDEN；其他子资源异常不触发重建。
 * 2. Write-Before-Delete + 逐批回滚：
 *    - 逐批 addSheet(__new_*) 并即时记录 sheetId，任意批次或写值失败时立即清理全部已建临时表，原工资表毫发无损；
 *    - 全部数据写完后再切换旧表名 -> 新表改正式名并设冻结行 -> 删除旧表。
 * 3. 原子互斥协调（executeLockedFeishuExport）：
 *    - 先经数据库行锁抢占 lockId，再决定新建或覆写，所有写回（落 token / ready / failed）均校验 lockId 归属，
 *      彻底杜绝双管理员并发重复建表或互相破坏。
 */

const FEISHU_ORIGIN = "https://open.feishu.cn";
const MAX_SHEETS_PER_SPREADSHEET = 300;
const MAX_ROWS_PER_VALUE_RANGE = 4000;
const MAX_COLS_PER_VALUE_RANGE = 100;

const COLORS = {
  ink: "#18212B",
  pale: "#F5F1E8",
  white: "#FFFFFF",
  muted: "#526071",
};

export interface TeacherExportSection {
  teacher: string;
  employmentType: string;
  personalTotalIncome: number;
  companyTotalCost: number;
  financialHeaders: string[];
  financialRows: (string | number | null | undefined)[][];
  lessonHeaders: string[];
  lessonRows: (string | number | null | undefined)[][];
  lessonCurrencyColumns: number[];
  extraHeaders: string[];
  extraRows: (string | number | null | undefined)[][];
  extraCurrencyColumns: number[];
  commissionHeaders: string[];
  commissionRows: (string | number | null | undefined)[][];
}

export interface IncomeExportModel {
  month: string;
  summaryHeaders: string[];
  summaryRows: (string | number | null | undefined)[][];
  summaryCurrencyColumns: number[];
  summaryRateColumns: number[];
  teachers: TeacherExportSection[];
  exportedAtLabel?: string;
}

export interface SheetStylePatch {
  rangeSuffix: string;
  style: {
    font?: { bold?: boolean; fontSize?: string };
    foreColor?: string;
    backColor?: string;
    hAlign?: 0 | 1 | 2;
    vAlign?: 0 | 1 | 2;
    formatter?: string;
  };
}

export interface ColumnWidthRun {
  /** 1-based inclusive start column index */
  startIndex: number;
  /** 1-based inclusive end column index */
  endIndex: number;
  fixedSize: number;
}

export interface SheetPlan {
  title: string;
  rowCount: number;
  colCount: number;
  frozenRowCount: number;
  rows: (string | number)[][];
  merges: string[];
  styles: SheetStylePatch[];
  columnWidthRuns: ColumnWidthRun[];
}

export interface FeishuSheetsPlan {
  title: string;
  sheets: SheetPlan[];
}

export class FeishuSheetsError extends Error {
  readonly code: string;
  readonly apiCode?: number;

  constructor(message: string, options: { code?: string; apiCode?: number } = {}) {
    super(message);
    this.name = "FeishuSheetsError";
    this.code = options.code ?? "FEISHU_API_ERROR";
    this.apiCode = options.apiCode;
  }
}

export function columnLetter(index1Based: number): string {
  let n = Math.max(1, Math.floor(index1Based));
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

export function currentShanghaiMonth(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${year}-${month}`;
}

export function formatShanghaiTimestamp(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

export function canCreateFeishuDocForMonth(month: string, now: Date = new Date()): { ok: boolean; currentMonth: string; reason?: string } {
  const currentMonth = currentShanghaiMonth(now);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return { ok: false, currentMonth, reason: `工资月份格式无效：${month}` };
  }
  if (month > currentMonth) {
    return {
      ok: false,
      currentMonth,
      reason: `尚未到 ${month}-01（当前北京时间为 ${currentMonth}），暂不能创建该月新飞书表格`,
    };
  }
  return { ok: true, currentMonth };
}

export function safeSheetName(value: string): string {
  const cleaned = String(value || "老师")
    .replace(/[\\/*?:\[\]]/g, "-")
    .replace(/^'+|'+$/g, "")
    .trim();
  return (cleaned || "老师").slice(0, 31);
}

export function uniqueSheetName(usedNames: Set<string>, preferred: string): string {
  const base = safeSheetName(preferred);
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    const tail = `-${suffix}`;
    candidate = `${base.slice(0, 31 - tail.length)}${tail}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function cellValue(value: unknown): string | number {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? value : "";
  return String(value);
}

function padRow(row: (string | number | null | undefined)[], colCount: number): (string | number)[] {
  const out = row.slice(0, colCount).map(cellValue);
  while (out.length < colCount) out.push("");
  return out;
}

function groupConsecutiveColumns(cols: number[]): [number, number][] {
  const sorted = [...new Set(cols)].filter((c) => c >= 1).sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const col of sorted) {
    const prev = runs.at(-1);
    if (prev && prev[1] + 1 === col) prev[1] = col;
    else runs.push([col, col]);
  }
  return runs;
}

/** 将列宽数组合并为 1-based 两端包含的区间，最小化 dimension_range 调用次数 */
export function buildColumnWidthRuns(widths: number[]): ColumnWidthRun[] {
  const runs: ColumnWidthRun[] = [];
  for (let i = 0; i < widths.length; i += 1) {
    const col1Based = i + 1;
    const fixedSize = widths[i];
    const prev = runs.at(-1);
    if (prev && prev.fixedSize === fixedSize && prev.endIndex + 1 === col1Based) {
      prev.endIndex = col1Based;
    } else {
      runs.push({ startIndex: col1Based, endIndex: col1Based, fixedSize });
    }
  }
  return runs;
}

function assertColLimit(colCount: number, label: string): void {
  if (colCount > MAX_COLS_PER_VALUE_RANGE) {
    throw new FeishuSheetsError(
      `工作表「${label}」列数为 ${colCount}，超过飞书单次写入 ${MAX_COLS_PER_VALUE_RANGE} 列上限，拒绝截断导出`,
      { code: "COLUMN_LIMIT_EXCEEDED" },
    );
  }
}

function buildSummarySheet(model: IncomeExportModel): SheetPlan {
  const colCount = Math.max(1, model.summaryHeaders.length);
  assertColLimit(colCount, "本月汇总");
  const lastCol = columnLetter(colCount);
  const subtitle = model.exportedAtLabel
    ? `更新时间：${model.exportedAtLabel} · 共 ${model.summaryRows.length} 位老师`
    : `共 ${model.summaryRows.length} 位老师`;

  const rows: (string | number)[][] = [
    padRow([`老师收入汇总 · ${model.month}`], colCount),
    padRow([subtitle], colCount),
    padRow(model.summaryHeaders, colCount),
    ...model.summaryRows.map((row) => padRow(row, colCount)),
  ];

  const styles: SheetStylePatch[] = [
    {
      rangeSuffix: `A1:${lastCol}1`,
      style: { font: { bold: true, fontSize: "14pt/1.5" }, foreColor: COLORS.white, backColor: COLORS.ink, hAlign: 0, vAlign: 1 },
    },
    {
      rangeSuffix: `A2:${lastCol}2`,
      style: { font: { fontSize: "10pt/1.5" }, foreColor: COLORS.muted, backColor: COLORS.pale, hAlign: 0, vAlign: 1 },
    },
    {
      rangeSuffix: `A3:${lastCol}3`,
      style: { font: { bold: true, fontSize: "10pt/1.5" }, foreColor: COLORS.white, backColor: COLORS.ink, hAlign: 1, vAlign: 1 },
    },
  ];

  if (model.summaryRows.length > 0) {
    const startRow = 4;
    const endRow = 3 + model.summaryRows.length;
    styles.push({
      rangeSuffix: `A${startRow}:${lastCol}${endRow}`,
      style: { font: { fontSize: "10pt/1.5" }, foreColor: COLORS.ink, vAlign: 1 },
    });
    for (const [startCol, endCol] of groupConsecutiveColumns(model.summaryCurrencyColumns)) {
      styles.push({
        rangeSuffix: `${columnLetter(startCol)}${startRow}:${columnLetter(endCol)}${endRow}`,
        style: { formatter: "¥#,##0.00", hAlign: 2 },
      });
    }
    for (const [startCol, endCol] of groupConsecutiveColumns(model.summaryRateColumns)) {
      styles.push({
        rangeSuffix: `${columnLetter(startCol)}${startRow}:${columnLetter(endCol)}${endRow}`,
        style: { formatter: "0.0%", hAlign: 2 },
      });
    }
  }

  const widths = model.summaryHeaders.map((header) => (
    header.includes("提醒") || header.includes("说明") ? 220 : 118
  ));

  return {
    title: "本月汇总",
    rowCount: rows.length,
    colCount,
    frozenRowCount: 3,
    rows,
    merges: [`A1:${lastCol}1`, `A2:${lastCol}2`],
    styles,
    columnWidthRuns: buildColumnWidthRuns(widths),
  };
}

function buildTeacherSheet(model: IncomeExportModel, teacher: TeacherExportSection, usedNames: Set<string>): SheetPlan {
  const colCount = Math.max(
    6,
    teacher.lessonHeaders.length,
    teacher.financialHeaders.length,
    teacher.extraHeaders.length,
    teacher.commissionHeaders.length,
  );
  assertColLimit(colCount, teacher.teacher);
  const lastCol = columnLetter(colCount);
  const rows: (string | number)[][] = [];
  const merges: string[] = [];
  const styles: SheetStylePatch[] = [];

  const pushRow = (values: (string | number | null | undefined)[]) => {
    rows.push(padRow(values, colCount));
    return rows.length;
  };

  const titleRow = pushRow([`${teacher.teacher} · ${model.month} 工资情况`]);
  merges.push(`A${titleRow}:${lastCol}${titleRow}`);
  styles.push({
    rangeSuffix: `A${titleRow}:${lastCol}${titleRow}`,
    style: { font: { bold: true, fontSize: "14pt/1.5" }, foreColor: COLORS.white, backColor: COLORS.ink, hAlign: 0, vAlign: 1 },
  });

  const metaRow = pushRow([
    "雇佣属性",
    teacher.employmentType,
    "实发工资",
    teacher.personalTotalIncome,
    "公司总成本",
    teacher.companyTotalCost,
  ]);
  styles.push(
    { rangeSuffix: `A${metaRow}:${lastCol}${metaRow}`, style: { font: { fontSize: "10pt/1.5" }, foreColor: COLORS.ink, backColor: COLORS.pale, vAlign: 1 } },
    { rangeSuffix: `A${metaRow}:A${metaRow}`, style: { font: { bold: true } } },
    { rangeSuffix: `C${metaRow}:C${metaRow}`, style: { font: { bold: true } } },
    { rangeSuffix: `E${metaRow}:E${metaRow}`, style: { font: { bold: true } } },
    { rangeSuffix: `D${metaRow}:D${metaRow}`, style: { formatter: "¥#,##0.00", font: { bold: true }, hAlign: 2 } },
    { rangeSuffix: `F${metaRow}:F${metaRow}`, style: { formatter: "¥#,##0.00", font: { bold: true }, hAlign: 2 } },
  );

  pushRow([]);

  const addSection = (
    sectionTitle: string,
    headers: string[],
    bodyRows: (string | number | null | undefined)[][],
    currencyCols: number[],
    rateCols: number[] = [],
  ) => {
    const secRow = pushRow([sectionTitle]);
    merges.push(`A${secRow}:${lastCol}${secRow}`);
    styles.push({
      rangeSuffix: `A${secRow}:${lastCol}${secRow}`,
      style: { font: { bold: true, fontSize: "11pt/1.5" }, foreColor: COLORS.ink, backColor: COLORS.pale, hAlign: 0, vAlign: 1 },
    });

    const headerRow = pushRow(headers);
    const headerEnd = columnLetter(Math.max(1, headers.length));
    styles.push({
      rangeSuffix: `A${headerRow}:${headerEnd}${headerRow}`,
      style: { font: { bold: true, fontSize: "10pt/1.5" }, foreColor: COLORS.white, backColor: COLORS.ink, hAlign: 1, vAlign: 1 },
    });

    if (bodyRows.length > 0) {
      const startRow = rows.length + 1;
      for (const bodyRow of bodyRows) pushRow(bodyRow);
      const endRow = rows.length;
      styles.push({
        rangeSuffix: `A${startRow}:${headerEnd}${endRow}`,
        style: { font: { fontSize: "10pt/1.5" }, foreColor: COLORS.ink, vAlign: 1 },
      });
      for (const [startCol, endCol] of groupConsecutiveColumns(currencyCols)) {
        styles.push({
          rangeSuffix: `${columnLetter(startCol)}${startRow}:${columnLetter(endCol)}${endRow}`,
          style: { formatter: "¥#,##0.00", hAlign: 2 },
        });
      }
      for (const [startCol, endCol] of groupConsecutiveColumns(rateCols)) {
        styles.push({
          rangeSuffix: `${columnLetter(startCol)}${startRow}:${columnLetter(endCol)}${endRow}`,
          style: { formatter: "0.0%", hAlign: 2 },
        });
      }
    }

    pushRow([]);
  };

  addSection("收入计算", teacher.financialHeaders, teacher.financialRows, [5]);
  addSection("课时费明细", teacher.lessonHeaders, teacher.lessonRows, teacher.lessonCurrencyColumns);
  addSection("额外收入与扣款", teacher.extraHeaders, teacher.extraRows, teacher.extraCurrencyColumns);
  addSection("提成来源明细", teacher.commissionHeaders, teacher.commissionRows, [4, 6], [5]);

  const widths = Array.from({ length: colCount }, (_, index) => (index < 4 ? 148 : 118));

  return {
    title: uniqueSheetName(usedNames, teacher.teacher),
    rowCount: rows.length,
    colCount,
    frozenRowCount: 3,
    rows,
    merges,
    styles,
    columnWidthRuns: buildColumnWidthRuns(widths),
  };
}

export function buildFeishuSheetsPlan(model: IncomeExportModel): FeishuSheetsPlan {
  const usedNames = new Set<string>(["本月汇总"]);
  return {
    title: `菁仕老师收入汇总-${model.month}`,
    sheets: [
      buildSummarySheet(model),
      ...model.teachers.map((teacher) => buildTeacherSheet(model, teacher, usedNames)),
    ],
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 精准分类飞书错误码：
 * - 1310213 / HTTP 403 -> SPREADSHEET_FORBIDDEN（权限不足，绝不引导重建）；
 * - 仅在文档存在性查询（context = "document_lookup"）且收到精确官方错误码 1310214（不存在）或 1310249（已删除）时
 *   返回 SPREADSHEET_NOT_FOUND 允许重建；子资源错误（如单个 sheet 异常）绝不误判为文档不存在。
 */
export function classifyFeishuErrorCode(
  apiCode: number | undefined,
  status: number,
  msg: string,
  context: "document_lookup" | "operation" = "operation",
): string {
  if (apiCode === 1310213 || status === 403 || /no\s*permission|forbidden|权限不足/i.test(msg)) {
    return "SPREADSHEET_FORBIDDEN";
  }
  if (context === "document_lookup" && (apiCode === 1310214 || apiCode === 1310249)) {
    return "SPREADSHEET_NOT_FOUND";
  }
  return "FEISHU_API_ERROR";
}

function isRetryableFeishuCode(status: number, code: number | undefined): boolean {
  if (status === 429 || status >= 500) return true;
  return code === 99991400 || code === 90221 || code === 1310219;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

async function runWithConcurrency<T>(tasks: Array<() => Promise<T>>, concurrency = 4): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await tasks[idx]();
    }
  });
  await Promise.all(workers);
  return results;
}

interface FeishuApiEnvelope<T> {
  code: number;
  msg?: string;
  data?: T;
}

export class FeishuSheetsClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private token?: { value: string; expiresAt: number };

  constructor(options: { appId: string; appSecret: string; fetchImpl?: typeof fetch; maxRetries?: number }) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 4;
  }

  private async getToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const response = await this.fetchImpl(`${FEISHU_ORIGIN}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    const body = (await response.json()) as { code: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (!response.ok || body.code !== 0 || !body.tenant_access_token) {
      throw new FeishuSheetsError(`飞书鉴权失败：${body.msg || `HTTP ${response.status}`}`, { apiCode: body.code });
    }
    this.token = {
      value: body.tenant_access_token,
      expiresAt: Date.now() + Math.max(60, body.expire ?? 7200) * 1000,
    };
    return this.token.value;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    options: { attempt?: number; context?: "document_lookup" | "operation" } = {},
  ): Promise<T> {
    const attempt = options.attempt ?? 0;
    const context = options.context ?? "operation";
    const token = await this.getToken();
    let response: Response;
    try {
      response = await this.fetchImpl(`${FEISHU_ORIGIN}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
          ...init.headers,
        },
      });
    } catch (error) {
      if (attempt < this.maxRetries) {
        await delay(300 * 2 ** attempt);
        return this.request(path, init, { attempt: attempt + 1, context });
      }
      throw new FeishuSheetsError(`无法连接飞书开放平台：${error instanceof Error ? error.message : String(error)}`);
    }

    const body = (await response.json().catch(() => ({}))) as FeishuApiEnvelope<T>;
    if ((!response.ok || body.code !== 0) && isRetryableFeishuCode(response.status, body.code) && attempt < this.maxRetries) {
      const retryAfter = Number(response.headers.get("retry-after") ?? 0);
      await delay(retryAfter > 0 ? retryAfter * 1000 : 400 * 2 ** attempt);
      return this.request(path, init, { attempt: attempt + 1, context });
    }

    if (!response.ok || body.code !== 0) {
      const msg = body.msg || `HTTP ${response.status}`;
      const code = classifyFeishuErrorCode(body.code, response.status, msg, context);
      throw new FeishuSheetsError(`飞书接口失败（${path.split("?")[0]}）：${msg}`, { code, apiCode: body.code });
    }
    return (body.data ?? {}) as T;
  }

  async createSpreadsheet(input: { title: string; folderToken?: string }): Promise<{ spreadsheetToken: string; url: string; title: string }> {
    const payload: Record<string, string> = { title: input.title };
    if (input.folderToken) payload.folder_token = input.folderToken;
    const data = await this.request<{ spreadsheet?: { spreadsheet_token: string; url: string; title: string } }>(
      "/open-apis/sheets/v3/spreadsheets",
      { method: "POST", body: JSON.stringify(payload) },
    );
    const sheet = data.spreadsheet;
    if (!sheet?.spreadsheet_token) throw new FeishuSheetsError("飞书未返回新建表格的 spreadsheet_token");
    return {
      spreadsheetToken: sheet.spreadsheet_token,
      url: sheet.url || `https://feishu.cn/sheets/${sheet.spreadsheet_token}`,
      title: sheet.title || input.title,
    };
  }

  async grantCollaborator(spreadsheetToken: string, openId: string, perm: "view" | "edit" | "full_access" = "full_access"): Promise<void> {
    if (!openId) return;
    await this.request<unknown>(
      `/open-apis/drive/v1/permissions/${encodeURIComponent(spreadsheetToken)}/members?type=sheet&need_notification=false`,
      {
        method: "POST",
        body: JSON.stringify({ member_type: "openid", member_id: openId, perm }),
      },
    );
  }

  async querySheets(spreadsheetToken: string): Promise<Array<{ sheet_id: string; title: string; grid_properties?: { row_count?: number; column_count?: number } }>> {
    const data = await this.request<{ sheets?: Array<{ sheet_id: string; title: string; grid_properties?: { row_count?: number; column_count?: number } }> }>(
      `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(spreadsheetToken)}/sheets/query`,
      {},
      { context: "document_lookup" },
    );
    return data.sheets ?? [];
  }

  private async sheetsBatchUpdate(spreadsheetToken: string, requests: Record<string, unknown>[]) {
    if (!requests.length) return [] as Array<Record<string, unknown>>;
    const replies: Array<Record<string, unknown>> = [];
    for (const batch of chunkArray(requests, 20)) {
      const data = await this.request<{ replies?: Array<Record<string, unknown>> }>(
        `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(spreadsheetToken)}/sheets_batch_update`,
        { method: "POST", body: JSON.stringify({ requests: batch }) },
      );
      replies.push(...(data.replies ?? []));
    }
    return replies;
  }

  /**
   * 安全原地覆写（Write-Before-Delete + 逐批记录可回滚 ID）：
   * 1. 清理残留临时表 __new_* / __old_*（若存在正常表），校验 oldSheets + newSheets <= 300；
   * 2. 逐批 addSheet(__new_*) 并立即把每批返回的 sheetId 写入 createdSheetIds -> 扩容 -> 批量写值；
   *    任何批次建表或写值失败，立即回滚清理全部已建的 createdSheetIds，旧工资表毫发无损；
   * 3. 全部数据写完后，重命名旧表 -> 新表改正式名并冻结表头 -> 删除旧表；
   * 4. 样式、合并与 1-based 列宽作为最后美化步骤，局部失败记录 warnings[] 不推翻已完整落盘的数据。
   */
  async overwriteSpreadsheet(spreadsheetToken: string, plan: FeishuSheetsPlan): Promise<{ sheetCount: number; warnings: string[] }> {
    const tokenPath = encodeURIComponent(spreadsheetToken);
    const warnings: string[] = [];
    const existingSheets = await this.querySheets(spreadsheetToken);

    const staleTemp = existingSheets.filter((s) => s.title.startsWith("__new_"));
    let oldSheets = existingSheets.filter((s) => !s.title.startsWith("__new_"));
    if (staleTemp.length > 0 && oldSheets.length > 0) {
      await this.sheetsBatchUpdate(
        spreadsheetToken,
        staleTemp.map((sheet) => ({ deleteSheet: { sheetId: sheet.sheet_id } })),
      ).catch(() => undefined);
    } else if (oldSheets.length === 0) {
      oldSheets = existingSheets;
    }

    if (oldSheets.length + plan.sheets.length > MAX_SHEETS_PER_SPREADSHEET) {
      throw new FeishuSheetsError(
        `本次需要写入 ${plan.sheets.length} 个工作表，加上现有 ${oldSheets.length} 个旧表将超过飞书单文档 ${MAX_SHEETS_PER_SPREADSHEET} 个工作表上限；请先排除不需要导出的老师或精简工作表后重试`,
        { code: "SHEET_LIMIT_EXCEEDED" },
      );
    }

    const nonce = Date.now().toString(36).slice(-4);
    const createdSheetIds: string[] = [];

    try {
      // 1. 逐批创建临时新表，每批成功立刻记录 ID，确保第 2 批失败也能回滚第 1 批
      const addRequests = plan.sheets.map((_sheet, index) => ({
        addSheet: {
          properties: {
            title: `__new_${index}_${nonce}`.slice(0, 31),
            index: oldSheets.length + index,
          },
        },
      }));
      for (const batch of chunkArray(addRequests, 20)) {
        const data = await this.request<{ replies?: Array<Record<string, unknown>> }>(
          `/open-apis/sheets/v2/spreadsheets/${tokenPath}/sheets_batch_update`,
          { method: "POST", body: JSON.stringify({ requests: batch }) },
        );
        const batchReplies = data.replies ?? [];
        for (let i = 0; i < batchReplies.length; i += 1) {
          const added = batchReplies[i].addSheet as { properties?: { sheetId?: string } } | undefined;
          const sheetId = added?.properties?.sheetId;
          if (!sheetId) throw new FeishuSheetsError("创建新工作表未返回 sheetId");
          createdSheetIds.push(sheetId);
        }
      }
      if (createdSheetIds.length !== plan.sheets.length) {
        throw new FeishuSheetsError(`创建工作表数量不匹配：预期 ${plan.sheets.length}，实际 ${createdSheetIds.length}`);
      }

      // 2. 扩容超出默认 20 列 / 200 行的新表
      for (let i = 0; i < plan.sheets.length; i += 1) {
        const sheet = plan.sheets[i];
        const sheetId = createdSheetIds[i];
        if (sheet.colCount > 20) {
          await this.request(`/open-apis/sheets/v2/spreadsheets/${tokenPath}/dimension_range`, {
            method: "POST",
            body: JSON.stringify({ dimension: { sheetId, majorDimension: "COLUMNS", length: sheet.colCount - 20 } }),
          });
        }
        if (sheet.rowCount > 200) {
          await this.request(`/open-apis/sheets/v2/spreadsheets/${tokenPath}/dimension_range`, {
            method: "POST",
            body: JSON.stringify({ dimension: { sheetId, majorDimension: "ROWS", length: sheet.rowCount - 200 } }),
          });
        }
      }

      // 3. 分片批量写入全部工作表数据
      const valueRanges: Array<{ range: string; values: (string | number)[][] }> = [];
      for (let i = 0; i < plan.sheets.length; i += 1) {
        const sheet = plan.sheets[i];
        const sheetId = createdSheetIds[i];
        const endCol = columnLetter(sheet.colCount);
        for (let rowOffset = 0; rowOffset < sheet.rows.length; rowOffset += MAX_ROWS_PER_VALUE_RANGE) {
          const slice = sheet.rows.slice(rowOffset, rowOffset + MAX_ROWS_PER_VALUE_RANGE);
          const startRow = rowOffset + 1;
          const endRow = rowOffset + slice.length;
          valueRanges.push({
            range: `${sheetId}!A${startRow}:${endCol}${endRow}`,
            values: slice,
          });
        }
      }
      for (const batch of chunkArray(valueRanges, 8)) {
        await this.request(`/open-apis/sheets/v2/spreadsheets/${tokenPath}/values_batch_update`, {
          method: "POST",
          body: JSON.stringify({ valueRanges: batch }),
        });
      }
    } catch (error) {
      // 建表或写数据阶段任何失败：回滚清理全部已建临时表，原有工资表毫发无损
      if (createdSheetIds.length > 0 && oldSheets.length > 0) {
        await this.sheetsBatchUpdate(
          spreadsheetToken,
          createdSheetIds.map((sheetId) => ({ deleteSheet: { sheetId } })),
        ).catch(() => undefined);
      }
      throw error;
    }

    // 4. 全部数据写入成功：切换旧表名 -> 新表改正式名并冻结表头 -> 删除旧表
    if (oldSheets.length > 0) {
      await this.sheetsBatchUpdate(
        spreadsheetToken,
        oldSheets.map((sheet, index) => ({
          updateSheet: {
            properties: {
              sheetId: sheet.sheet_id,
              title: `__old_${index}_${nonce}`.slice(0, 31),
            },
          },
        })),
      );
    }

    await this.sheetsBatchUpdate(
      spreadsheetToken,
      plan.sheets.map((sheet, index) => ({
        updateSheet: {
          properties: {
            sheetId: createdSheetIds[index],
            title: sheet.title,
            index,
            frozenRowCount: sheet.frozenRowCount,
          },
        },
      })),
    );

    if (oldSheets.length > 0) {
      await this.sheetsBatchUpdate(
        spreadsheetToken,
        oldSheets.map((sheet) => ({ deleteSheet: { sheetId: sheet.sheet_id } })),
      );
    }

    // 5. 样式、合并与 1-based 列宽美化（容错，不覆盖已完整写入的数据）
    try {
      const allStyles = plan.sheets.flatMap((sheet, index) => {
        const sheetId = createdSheetIds[index];
        return sheet.styles.map((patch) => ({
          ranges: [`${sheetId}!${patch.rangeSuffix}`],
          style: patch.style,
        }));
      });
      for (const batch of chunkArray(allStyles, 20)) {
        await this.request(`/open-apis/sheets/v2/spreadsheets/${tokenPath}/styles_batch_update`, {
          method: "PUT",
          body: JSON.stringify({ data: batch }),
        });
      }
    } catch (error) {
      warnings.push(`部分单元格样式设置失败（数据已完整写入）：${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      const mergeTasks = plan.sheets.flatMap((sheet, index) => {
        const sheetId = createdSheetIds[index];
        return sheet.merges.map((suffix) => () =>
          this.request(`/open-apis/sheets/v2/spreadsheets/${tokenPath}/merge_cells`, {
            method: "POST",
            body: JSON.stringify({ range: `${sheetId}!${suffix}`, mergeType: "MERGE_ALL" }),
          }),
        );
      });
      await runWithConcurrency(mergeTasks, 4);
    } catch (error) {
      warnings.push(`部分标题合并单元格失败（数据已完整写入）：${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      const widthTasks = plan.sheets.flatMap((sheet, index) => {
        const sheetId = createdSheetIds[index];
        return sheet.columnWidthRuns.map((run) => () =>
          this.request(`/open-apis/sheets/v2/spreadsheets/${tokenPath}/dimension_range`, {
            method: "PUT",
            body: JSON.stringify({
              dimension: {
                sheetId,
                majorDimension: "COLUMNS",
                startIndex: run.startIndex,
                endIndex: run.endIndex,
              },
              dimensionProperties: {
                fixedSize: run.fixedSize,
              },
            }),
          }),
        );
      });
      await runWithConcurrency(widthTasks, 4);
    } catch (error) {
      warnings.push(`部分列宽调整失败（数据已完整写入）：${error instanceof Error ? error.message : String(error)}`);
    }

    return { sheetCount: plan.sheets.length, warnings };
  }
}

export interface ExportLockLease {
  acquired: boolean;
  busyBy: string;
  isNew: boolean;
  spreadsheetToken: string;
  url: string;
  title: string;
  createdAt: string;
}

export interface ExportCoordinatorDeps<TRecord> {
  acquireLock: (input: { month: string; lockId: string; actor: string; recreate: boolean }) => Promise<ExportLockLease>;
  saveCreatedToken: (input: { month: string; lockId: string; spreadsheetToken: string; url: string; title: string }) => Promise<void>;
  markReady: (input: {
    month: string;
    lockId: string;
    spreadsheetToken: string;
    url: string;
    title: string;
    teacherCount: number;
    hiddenCount: number;
    actor: string;
    createdAt: string;
  }) => Promise<TRecord>;
  markFailed: (input: { month: string; lockId: string; error: string }) => Promise<void>;
  createSpreadsheet: (input: { title: string; folderToken?: string }) => Promise<{ spreadsheetToken: string; url: string; title: string }>;
  grantCollaborator: (spreadsheetToken: string, openId: string, perm: "full_access") => Promise<void>;
  overwriteSpreadsheet: (spreadsheetToken: string, plan: FeishuSheetsPlan) => Promise<{ sheetCount: number; warnings: string[] }>;
}

/**
 * 带原子锁校验的飞书导出协调器（可脱离网络直接做并发竞态单测）：
 * - 任何飞书 API 调用之前先原子抢占数据库锁；
 * - 抢不到锁立即报 EXPORT_IN_PROGRESS；
 * - 首次建表前再次校验 1 号开放规则，建完立刻按 lockId 回写 token；
 * - 完成与失败回写均绑定 lockId 防止误写他人锁。
 */
export async function executeLockedFeishuExport<TRecord>(
  input: {
    month: string;
    lockId: string;
    actor: string;
    recreate: boolean;
    model: IncomeExportModel;
    hiddenCount: number;
    folderToken?: string;
    editorOpenIds?: string[];
    now?: Date;
  },
  deps: ExportCoordinatorDeps<TRecord>,
): Promise<{ created: boolean; warnings: string[]; exportRecord: TRecord }> {
  const now = input.now ?? new Date();
  const lease = await deps.acquireLock({
    month: input.month,
    lockId: input.lockId,
    actor: input.actor,
    recreate: input.recreate,
  });

  if (!lease.acquired) {
    throw new FeishuSheetsError(
      `${lease.busyBy || "另一位管理员"} 正在导出 ${input.month} 飞书表格，请稍候 1 分钟再试`,
      { code: "EXPORT_IN_PROGRESS" },
    );
  }

  const warnings: string[] = [];
  let spreadsheetToken = lease.spreadsheetToken;
  let url = lease.url;
  let title = lease.title;
  let created = false;

  try {
    if (lease.isNew || !spreadsheetToken) {
      const check = canCreateFeishuDocForMonth(input.month, now);
      if (!check.ok) {
        throw new FeishuSheetsError(check.reason || "当前不可创建该月飞书表格", { code: "MONTH_NOT_OPEN" });
      }
      const planTitle = `菁仕老师收入汇总-${input.month}`;
      const doc = await deps.createSpreadsheet({ title: planTitle, folderToken: input.folderToken });
      spreadsheetToken = doc.spreadsheetToken;
      url = doc.url;
      title = doc.title;
      created = true;

      await deps.saveCreatedToken({
        month: input.month,
        lockId: input.lockId,
        spreadsheetToken,
        url,
        title,
      });

      for (const openId of input.editorOpenIds ?? []) {
        try {
          await deps.grantCollaborator(spreadsheetToken, openId, "full_access");
        } catch {
          warnings.push(`自动授予管理员（${openId.slice(0, 10)}…）协作者权限失败，如打不开请在目标文件夹检查权限`);
        }
      }
    }

    const plan = buildFeishuSheetsPlan({
      ...input.model,
      month: input.month,
      exportedAtLabel: formatShanghaiTimestamp(now),
    });
    const overwrite = await deps.overwriteSpreadsheet(spreadsheetToken, plan);
    warnings.push(...overwrite.warnings);

    const exportRecord = await deps.markReady({
      month: input.month,
      lockId: input.lockId,
      spreadsheetToken,
      url,
      title,
      teacherCount: input.model.teachers.length,
      hiddenCount: input.hiddenCount,
      actor: input.actor,
      createdAt: lease.createdAt || now.toISOString(),
    });

    return { created, warnings, exportRecord };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await deps.markFailed({ month: input.month, lockId: input.lockId, error: errMsg.slice(0, 500) }).catch(() => undefined);
    throw error;
  }
}
