import assert from "node:assert/strict";
import test from "node:test";

import {
  FeishuSheetsClient,
  FeishuSheetsError,
  buildColumnWidthRuns,
  buildFeishuSheetsPlan,
  canCreateFeishuDocForMonth,
  classifyFeishuErrorCode,
  columnLetter,
  currentShanghaiMonth,
  executeLockedFeishuExport,
} from "../functions/payroll-api/feishu-sheets";
import type { IncomeExportModel } from "../functions/payroll-api/feishu-sheets";

function makeTeacher(name: string) {
  return {
    teacher: name,
    employmentType: "全职",
    personalTotalIncome: 32000,
    companyTotalCost: 39000,
    financialHeaders: ["类型", "项目", "来源", "公式/说明", "金额"],
    financialRows: [["合计", "实发工资", "", "", 32000]],
    lessonHeaders: ["学生", "课程类型", "授课类型", "状态", "时长（h）", "单价", "乘数", "乘数原因", "总金额", "实际金额", "原始行"],
    lessonRows: [["学生A", "一对一", "线上", "正常", 2, 500, 0.7, "手改乘数", 1000, 700, "2"]],
    lessonCurrencyColumns: [6, 9, 10],
    extraHeaders: ["项目说明", "调整金额（元）"],
    extraRows: [["代课补贴", 500], ["合计", 500]],
    extraCurrencyColumns: [2],
    commissionHeaders: ["提成类型", "学生", "来源学生", "计提基数", "比例", "金额"],
    commissionRows: [["归属提成", "学生A", "学生A", 1000, 0.2, 200]],
  };
}

function sampleModel(teacherCount = 2): IncomeExportModel {
  const summaryHeaders = Array.from({ length: 27 }, (_, i) => (i === 0 ? "老师" : i === 26 ? "数据提醒" : `列${i + 1}`));
  const names = teacherCount === 2 ? ["黄钢", "李/老师"] : Array.from({ length: teacherCount }, (_, i) => `老师${i + 1}`);
  return {
    month: "2026-12",
    exportedAtLabel: "2026-12-28 18:00",
    summaryHeaders,
    summaryRows: names.map((name, idx) => [name, ...Array.from({ length: 26 }, (_, i) => i + idx * 10)]),
    summaryCurrencyColumns: [3, 4, 23],
    summaryRateColumns: [7],
    teachers: names.map(makeTeacher),
  };
}

test("columnLetter handles single and double letter Excel/Feishu columns", () => {
  assert.equal(columnLetter(1), "A");
  assert.equal(columnLetter(26), "Z");
  assert.equal(columnLetter(27), "AA");
  assert.equal(columnLetter(28), "AB");
});

test("buildColumnWidthRuns uses 1-based inclusive indices matching Feishu API", () => {
  assert.deepEqual(buildColumnWidthRuns([148, 148, 148, 148, 118, 118]), [
    { startIndex: 1, endIndex: 4, fixedSize: 148 },
    { startIndex: 5, endIndex: 6, fixedSize: 118 },
  ]);
});

test("canCreateFeishuDocForMonth opens new month only after the 1st in Asia/Shanghai", () => {
  const decEnd = new Date("2026-12-31T15:30:00Z");
  assert.equal(currentShanghaiMonth(decEnd), "2026-12");
  assert.equal(canCreateFeishuDocForMonth("2026-12", decEnd).ok, true);
  assert.equal(canCreateFeishuDocForMonth("2026-11", decEnd).ok, true);
  assert.equal(canCreateFeishuDocForMonth("2027-01", decEnd).ok, false);

  const janFirst = new Date("2026-12-31T16:05:00Z");
  assert.equal(currentShanghaiMonth(janFirst), "2027-01");
  assert.equal(canCreateFeishuDocForMonth("2027-01", janFirst).ok, true);
});

test("classifyFeishuErrorCode only maps document_lookup 1310214/1310249 to SPREADSHEET_NOT_FOUND", () => {
  assert.equal(classifyFeishuErrorCode(1310213, 403, "no permission", "document_lookup"), "SPREADSHEET_FORBIDDEN");
  assert.equal(classifyFeishuErrorCode(1310214, 404, "spreadsheet not found", "document_lookup"), "SPREADSHEET_NOT_FOUND");
  assert.equal(classifyFeishuErrorCode(1310249, 400, "spreadsheet deleted", "document_lookup"), "SPREADSHEET_NOT_FOUND");
  // 普通子操作或宽泛 not found 绝不误导重建文档
  assert.equal(classifyFeishuErrorCode(1310214, 404, "sheet not found", "operation"), "FEISHU_API_ERROR");
  assert.equal(classifyFeishuErrorCode(90201, 404, "range not found", "document_lookup"), "FEISHU_API_ERROR");
});

test("buildFeishuSheetsPlan rejects over 100 columns instead of silently truncating", () => {
  const wideModel = sampleModel(1);
  wideModel.summaryHeaders = Array.from({ length: 101 }, (_, i) => `列${i + 1}`);
  assert.throws(
    () => buildFeishuSheetsPlan(wideModel),
    (err: unknown) => err instanceof FeishuSheetsError && err.code === "COLUMN_LIMIT_EXCEEDED",
  );
});

test("FeishuSheetsClient writes new sheets BEFORE deleting old sheets and sends valid 1-based dimensionProperties.fixedSize", async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  let createdIndex = 0;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });

    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

    if (url.includes("/tenant_access_token/internal")) {
      return json({ code: 0, tenant_access_token: "t-test", expire: 7200 });
    }
    if (url.includes("/sheets/query")) {
      return json({ code: 0, data: { sheets: [{ sheet_id: "old_1", title: "本月汇总" }, { sheet_id: "old_2", title: "已排除老师" }] } });
    }
    if (url.includes("/sheets_batch_update")) {
      const reqs = (body as { requests: Array<Record<string, unknown>> }).requests;
      const replies = reqs.map((req) => {
        if (req.addSheet) {
          createdIndex += 1;
          return { addSheet: { properties: { sheetId: `new_${createdIndex}` } } };
        }
        return {};
      });
      return json({ code: 0, data: { replies } });
    }
    if (method === "PUT" && url.includes("/dimension_range")) {
      const payload = body as {
        dimension?: { sheetId?: string; majorDimension?: string; startIndex?: number; endIndex?: number };
        dimensionProperties?: { fixedSize?: number };
        properties?: unknown;
      };
      assert.equal(payload.properties, undefined, "must not send invalid properties field");
      assert.ok(payload.dimensionProperties && typeof payload.dimensionProperties.fixedSize === "number");
      assert.ok((payload.dimension?.startIndex ?? 0) >= 1, "startIndex must be 1-based");
      assert.ok((payload.dimension?.endIndex ?? 0) >= (payload.dimension?.startIndex ?? 0), "endIndex must be inclusive >= startIndex");
    }
    return json({ code: 0, data: {} });
  }) as typeof fetch;

  const client = new FeishuSheetsClient({ appId: "app", appSecret: "sec", fetchImpl: mockFetch });
  const result = await client.overwriteSpreadsheet("sht_existing", buildFeishuSheetsPlan(sampleModel()));

  assert.equal(result.sheetCount, 3);
  assert.deepEqual(result.warnings, []);

  const valuesIdx = calls.findIndex((c) => c.url.includes("/values_batch_update"));
  const deleteOldIdx = calls.findIndex(
    (c) =>
      c.url.includes("/sheets_batch_update")
      && ((c.body as { requests: Array<Record<string, unknown>> }).requests).some(
        (r) => (r.deleteSheet as { sheetId?: string })?.sheetId === "old_1",
      ),
  );
  assert.ok(valuesIdx > 0 && deleteOldIdx > valuesIdx, "new sheets must finish writing values before old sheets are deleted");
});

test("FeishuSheetsClient rolls back first batch of created sheets if second addSheet batch fails", async () => {
  const deletedSheetIds: string[] = [];
  let addBatchCalls = 0;
  let createdIndex = 0;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

    if (url.includes("/tenant_access_token/internal")) {
      return json({ code: 0, tenant_access_token: "t-test", expire: 7200 });
    }
    if (url.includes("/sheets/query")) {
      return json({ code: 0, data: { sheets: [{ sheet_id: "old_keep", title: "本月汇总" }] } });
    }
    if (url.includes("/sheets_batch_update")) {
      const reqs = (body as { requests: Array<Record<string, unknown>> }).requests;
      if (reqs[0]?.addSheet) {
        addBatchCalls += 1;
        if (addBatchCalls === 2) {
          return json({ code: 50000, msg: "simulated batch 2 failure" }, 400);
        }
        return json({
          code: 0,
          data: {
            replies: reqs.map(() => {
              createdIndex += 1;
              return { addSheet: { properties: { sheetId: `tmp_${createdIndex}` } } };
            }),
          },
        });
      }
      if (reqs[0]?.deleteSheet) {
        for (const r of reqs) deletedSheetIds.push((r.deleteSheet as { sheetId: string }).sheetId);
      }
      return json({ code: 0, data: { replies: [] } });
    }
    return json({ code: 0, data: {} });
  }) as typeof fetch;

  const client = new FeishuSheetsClient({ appId: "app", appSecret: "sec", fetchImpl: mockFetch, maxRetries: 0 });
  // 25 teachers + 1 summary = 26 sheets -> 2 batches (20 + 6)
  await assert.rejects(() => client.overwriteSpreadsheet("sht_existing", buildFeishuSheetsPlan(sampleModel(25))));

  assert.equal(deletedSheetIds.length, 20, "all 20 sheets from batch 1 must be rolled back");
  assert.equal(deletedSheetIds.includes("old_keep"), false, "old sheet must remain untouched");
});

test("executeLockedFeishuExport serializes concurrent first-time exports so only ONE spreadsheet is created", async () => {
  // 模拟数据库行锁表（等价 payroll_acquire_export_lock）
  let row: {
    status: string;
    lockId: string;
    spreadsheetToken: string;
    url: string;
    title: string;
    exportedBy: string;
    createdAt: string;
  } | null = null;
  let createCalls = 0;

  const makeDeps = () => ({
    acquireLock: async ({ lockId, actor, recreate }: { month: string; lockId: string; actor: string; recreate: boolean }) => {
      if (!row) {
        row = { status: "exporting", lockId, spreadsheetToken: "", url: "", title: "", exportedBy: actor, createdAt: "2026-12-28T00:00:00Z" };
        return { acquired: true, busyBy: "", isNew: true, spreadsheetToken: "", url: "", title: "", createdAt: row.createdAt };
      }
      if (row.status === "exporting") {
        return { acquired: false, busyBy: row.exportedBy, isNew: false, spreadsheetToken: row.spreadsheetToken, url: row.url, title: row.title, createdAt: row.createdAt };
      }
      row.status = "exporting";
      row.lockId = lockId;
      row.exportedBy = actor;
      return {
        acquired: true,
        busyBy: "",
        isNew: !row.spreadsheetToken || recreate,
        spreadsheetToken: recreate ? "" : row.spreadsheetToken,
        url: recreate ? "" : row.url,
        title: recreate ? "" : row.title,
        createdAt: row.createdAt,
      };
    },
    saveCreatedToken: async ({ lockId, spreadsheetToken, url, title }: { month: string; lockId: string; spreadsheetToken: string; url: string; title: string }) => {
      assert.equal(row?.lockId, lockId);
      row!.spreadsheetToken = spreadsheetToken;
      row!.url = url;
      row!.title = title;
    },
    markReady: async ({ lockId, spreadsheetToken, url, title }: { month: string; lockId: string; spreadsheetToken: string; url: string; title: string }) => {
      assert.equal(row?.lockId, lockId);
      row!.status = "ready";
      row!.lockId = "";
      return { month: "2026-12", spreadsheetToken, url, title, status: "ready" };
    },
    markFailed: async ({ lockId }: { month: string; lockId: string; error: string }) => {
      if (row?.lockId === lockId) {
        row.status = "failed";
        row.lockId = "";
      }
    },
    createSpreadsheet: async ({ title }: { title: string }) => {
      createCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { spreadsheetToken: `sht_${createCalls}`, url: `https://feishu.cn/sheets/sht_${createCalls}`, title };
    },
    grantCollaborator: async () => undefined,
    overwriteSpreadsheet: async () => ({ sheetCount: 3, warnings: [] }),
  });

  const model = sampleModel();
  const [resA, resB] = await Promise.allSettled([
    executeLockedFeishuExport({ month: "2026-12", lockId: "lock-A", actor: "管理员甲", recreate: false, model, hiddenCount: 0, now: new Date("2026-12-28T05:00:00Z") }, makeDeps()),
    executeLockedFeishuExport({ month: "2026-12", lockId: "lock-B", actor: "管理员乙", recreate: false, model, hiddenCount: 0, now: new Date("2026-12-28T05:00:00Z") }, makeDeps()),
  ]);

  assert.equal(createCalls, 1, "concurrent first-time exports must create at most ONE Feishu spreadsheet");
  const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
  const rejected = [resA, resB].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal((rejected[0] as PromiseRejectedResult).reason.code, "EXPORT_IN_PROGRESS");
});
