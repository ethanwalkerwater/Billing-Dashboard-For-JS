import { cleanText, parseCsv, parseNumber } from "./report-core.js";
import {
  DEFAULT_PAYROLL_PARAMETERS,
  PAYROLL_NAME_COLUMNS,
  canonicalName,
  reimbursementAmountHeaders,
  normalizeMoneyText,
} from "./payroll-core.js";

/**
 * 老师收入工作台的纯函数集合（前后端共用）：
 * - 排序（按姓名拼音/字母稳定顺序 vs 按金额）
 * - 排除老师（hide）
 * - 课时单价/乘数持久化（包含 isGift 与下游取消状态维度，兼容旧键回退）
 * - CSV 表头 + 内容强校验（直接共享 payroll-core 的姓名列、报销金额列、金额规范化规则，零漂移）
 * - 安全导出守卫（防止保存等待窗口切月串月或保存失败继续导出）
 * - 旧版配置导入候选构造（确认前不污染内存状态）
 */

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const NAME_COLUMNS = PAYROLL_NAME_COLUMNS;
const TAX_COLUMNS = ["个税", "个人所得税", "tax"];
const COMPANY_SOCIAL_COLUMNS = ["公司五险", "公司五险支出", "公司总支出", "五险公司总支出", "公司支出"];
const PERSONAL_SOCIAL_COLUMNS = ["个人五险", "个人五险支出", "个人支出", "五险个人支出"];

export function normalizeTeacherKey(name, nameAliases = {}) {
  return cleanText(canonicalName(name, nameAliases))
    .replace(/老师$/u, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

export function isTeacherHidden(teacher, hiddenTeachers = [], nameAliases = {}) {
  const key = normalizeTeacherKey(teacher, nameAliases);
  if (!key) return false;
  return hiddenTeachers.some((entry) => normalizeTeacherKey(entry, nameAliases) === key);
}

export function toggleHiddenTeacher(hiddenTeachers = [], teacher, hide, nameAliases = {}) {
  const cleaned = cleanText(teacher);
  const key = normalizeTeacherKey(cleaned, nameAliases);
  if (!key) return [...hiddenTeachers];
  const rest = hiddenTeachers.filter((entry) => normalizeTeacherKey(entry, nameAliases) !== key);
  return hide ? [...rest, cleaned] : rest;
}

export function partitionPayrollRows(rows = [], hiddenTeachers = [], nameAliases = {}) {
  const visibleRows = [];
  const hiddenRows = [];
  for (const row of rows) {
    if (isTeacherHidden(row.teacher, hiddenTeachers, nameAliases)) hiddenRows.push(row);
    else visibleRows.push(row);
  }
  return { visibleRows, hiddenRows };
}

export function sortPayrollRows(rows = [], sortMode = "amount") {
  const list = [...rows];
  if (sortMode === "name") {
    return list.sort((a, b) =>
      String(a.teacher || "").localeCompare(String(b.teacher || ""), "zh-CN-u-co-pinyin", {
        sensitivity: "base",
        numeric: true,
      }),
    );
  }
  return list.sort(
    (a, b) =>
      (b.personalTotalIncome || 0) - (a.personalTotalIncome || 0)
      || String(a.teacher || "").localeCompare(String(b.teacher || ""), "zh-CN-u-co-pinyin"),
  );
}

/** 识别下游账单 CSV 是否为赠课：兼容新版「价格优惠」列与历史账单「折扣原因」列 */
export function isDownstreamGiftRow(row) {
  if (!row || typeof row !== "object") return false;
  return cleanText(row["价格优惠"] || "").includes("赠课")
    || cleanText(row["折扣原因"] || "").includes("赠课");
}

export function stableLessonGroupKey(month, teacher, group) {
  return JSON.stringify([
    cleanText(month),
    cleanText(teacher),
    cleanText(group?.counterparty || ""),
    cleanText(group?.courseType || ""),
    cleanText(group?.teachingType || ""),
    cleanText(group?.statusLabel ?? group?.cancellationStatus ?? ""),
    Boolean(group?.isGift),
  ]);
}

export function legacyLessonGroupKey(month, teacher, group) {
  return JSON.stringify([
    cleanText(month),
    cleanText(teacher),
    cleanText(group?.counterparty || ""),
    cleanText(group?.courseType || ""),
    cleanText(group?.teachingType || ""),
    cleanText(group?.statusLabel ?? group?.cancellationStatus ?? ""),
  ]);
}

export function stableLessonRowKey(entry, ordinal = 0) {
  const src = entry?.source || {};
  const courseType = cleanText(src["课程类型"] || (entry?.evening ? "晚托班" : ""));
  const teachingType = cleanText(src["授课类型"] || "");
  const cancelStatus = cleanText(src["取消/上课状态"] || src["临时取消"] || src["状态"] || "");
  const isGift = Boolean(entry?.isGift) || isDownstreamGiftRow(src);
  return JSON.stringify([
    "row",
    cleanText(entry?.month || ""),
    cleanText(entry?.teacher || ""),
    cleanText(entry?.student || ""),
    courseType,
    teachingType,
    cancelStatus,
    isGift,
    ordinal,
  ]);
}

export function hasCustomLessonAdjustment(entry) {
  if (!entry || typeof entry !== "object") return false;
  return Boolean(
    cleanText(entry.unitPrice)
    || cleanText(entry.multiplier)
    || cleanText(entry.multiplierReason),
  );
}

export function pruneLessonAdjustments(adjustments = {}) {
  const cleaned = {};
  for (const [key, value] of Object.entries(adjustments || {})) {
    if (!hasCustomLessonAdjustment(value)) continue;
    cleaned[key] = {
      unitPrice: cleanText(value.unitPrice),
      multiplier: cleanText(value.multiplier),
      multiplierReason: cleanText(value.multiplierReason),
    };
  }
  return cleaned;
}

// ---------- CSV 强校验（前后端共用） ----------

/** 严格数字校验（对应 report-core.js 的 parseNumber，不清洗「元」等货币单位，防止原始课表通过校验后在 report-core 归零） */
function isValidStrictNumericCell(raw) {
  const cleaned = cleanText(raw);
  if (!cleaned || cleaned === "-" || cleaned === "—") return true;
  const normalized = cleaned.replace(/,/g, "");
  if (!/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(normalized)) return false;
  return Number.isFinite(Number(normalized));
}

/** 校验非空金额/数字单元格：与 payroll-core normalizeMoneyText 共享清洗逻辑，空/- /— 合法，非空必为合法有限数字 */
export function isValidNumericCell(raw) {
  const cleaned = cleanText(raw);
  if (!cleaned || cleaned === "-" || cleaned === "—") return true;
  const normalized = normalizeMoneyText(cleaned);
  if (!/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(normalized)) return false;
  return Number.isFinite(Number(normalized));
}

function pickCell(row, keys) {
  for (const key of keys) {
    if (key in row && cleanText(row[key]) !== "") return { key, value: row[key] };
  }
  return { key: "", value: "" };
}

function parseCsvMatrixLocal(csvText) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  const text = String(csvText || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "\"") {
      if (inQuotes && next === "\"") {
        cell += "\"";
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      row.push(cell);
      cell = "";
    } else if ((ch === "\n" || ch === "\r") && !inQuotes) {
      if (ch === "\r" && next === "\n") i += 1;
      row.push(cell);
      if (row.some((v) => cleanText(v))) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    if (row.some((v) => cleanText(v))) rows.push(row);
  }
  return rows;
}

/**
 * 强校验上传 CSV 的表头与内容（前后端共用）：
 * - 完整兼容 payroll-core 支持的所有历史列名与矩阵报销表；
 * - 严格拦截非法非数字金额（如 "abc"）、非法月份（如 "乱填"），防止误覆盖云端有效文件。
 */
export function validateCsvContentForSlot(slot, csvText) {
  const rows = parseCsv(csvText);
  const firstLine = String(csvText || "").replace(/^\ufeff/, "").split(/\r?\n/).find((line) => line.trim()) || "";
  const headerNames = rows.length
    ? Object.keys(rows[0]).map((k) => cleanText(k))
    : firstLine.split(",").map((k) => cleanText(k.replace(/^"|"$/g, "")));
  const hasAny = (candidates) => candidates.some((name) => headerNames.includes(name));

  if (slot === "lessonFee") {
    const isRawSchedule = hasAny(["上课时间"]) && hasAny(["课程总价格", "课程单价", "课程类型"]);
    const isDownstream = hasAny(["月份"]) && hasAny(["老师", "老师名"]) && hasAny(["实际金额（¥）", "实际金额", "总金额（¥）", "总金额", "课程总价格"]);
    if (!isRawSchedule && !isDownstream) {
      throw new Error("未识别到课时费 CSV 必要列名（原始课表需含「上课时间、课程总价格/课程类型」；下游导出需含「月份、老师、实际金额/总金额」）");
    }
    if (!rows.length) throw new Error("课时费 CSV 没有有效数据行");

    let validRowCount = 0;
    if (isRawSchedule) {
      const dateRe = /^\d{4}[/-]\d{1,2}[/-]\d{1,2}/;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const start = cleanText(row["上课时间"]);
        if (start && !dateRe.test(start)) {
          throw new Error(`第 ${i + 2} 行「上课时间」格式无效：${start}`);
        }
        for (const col of ["课程时长", "课程总价格"]) {
          if (col in row && !isValidStrictNumericCell(row[col])) {
            throw new Error(`第 ${i + 2} 行「${col}」不是有效数字：${row[col]}`);
          }
        }
        if ("课程单价" in row && cleanText(row["课程单价"])) {
          const hasTotal = "课程总价格" in row && cleanText(row["课程总价格"]) && cleanText(row["课程总价格"]) !== "-" && cleanText(row["课程总价格"]) !== "—";
          // 对齐 report-core 规则：总价存在时允许单价带「800元」（报 missing_unit_price，按总价计费）；缺少总价时单价必须为纯数字，防止静默归零
          const unitOk = hasTotal ? isValidNumericCell(row["课程单价"]) : isValidStrictNumericCell(row["课程单价"]);
          if (!unitOk) {
            throw new Error(`第 ${i + 2} 行「课程单价」不是有效数字：${row["课程单价"]}`);
          }
        }
        if (start && (cleanText(row["老师"]) || cleanText(row["学生"]) || cleanText(row["课程类型"]) === "晚托班")) {
          validRowCount += 1;
        }
      }
      if (validRowCount <= 0) throw new Error("原始课表 CSV 未包含有效上课时间与课程记录");
    } else {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const month = cleanText(row["月份"]);
        const teacher = cleanText(row["老师名"] || row["老师"]);
        if (!month && !teacher) continue;
        if (!MONTH_RE.test(month)) {
          throw new Error(`第 ${i + 2} 行「月份」格式无效（应为 YYYY-MM）：${month || "(空)"}`);
        }
        if (!teacher) throw new Error(`第 ${i + 2} 行缺少老师姓名`);
        for (const col of ["实际金额（¥）", "实际金额", "总金额（¥）", "总金额", "课程总价格", "总时长（h）", "课程时长", "时长"]) {
          if (col in row && !isValidNumericCell(row[col])) {
            throw new Error(`第 ${i + 2} 行「${col}」不是有效数字：${row[col]}`);
          }
        }
        validRowCount += 1;
      }
      if (validRowCount <= 0) throw new Error("下游课时费 CSV 没有有效月份与老师记录");
    }
    return { headers: headerNames, rawRowCount: rows.length, validRowCount };
  }

  if (slot === "taxSocial") {
    const hasName = hasAny(NAME_COLUMNS);
    const hasValue = hasAny(TAX_COLUMNS) || hasAny(PERSONAL_SOCIAL_COLUMNS) || hasAny(COMPANY_SOCIAL_COLUMNS);
    if (!hasName || !hasValue) {
      throw new Error("未识别到五险+个税 CSV 必要列名（需包含「姓名」及「个税 / 个人五险 / 公司五险」等列）");
    }
    let validRowCount = 0;
    const allNumCols = [...TAX_COLUMNS, ...PERSONAL_SOCIAL_COLUMNS, ...COMPANY_SOCIAL_COLUMNS];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const name = pickCell(row, NAME_COLUMNS).value;
      if (!cleanText(name)) continue;
      for (const col of allNumCols) {
        if (col in row && !isValidNumericCell(row[col])) {
          throw new Error(`第 ${i + 2} 行（${cleanText(name)}）「${col}」不是有效数字：${row[col]}`);
        }
      }
      validRowCount += 1;
    }
    if (validRowCount <= 0) throw new Error("五险+个税 CSV 未包含有效老师数据行");
    return { headers: headerNames, rawRowCount: rows.length, validRowCount };
  }

  if (slot === "reimbursements") {
    const amountCols = reimbursementAmountHeaders(headerNames);
    const isRegular = hasAny(NAME_COLUMNS) && amountCols.length > 0;
    if (isRegular) {
      let validRowCount = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const name = cleanText(pickCell(row, NAME_COLUMNS).value);
        if (!name || /总报销|营业额|占比/u.test(name)) continue;
        const picked = pickCell(row, amountCols);
        if (picked.key && !isValidNumericCell(picked.value)) {
          throw new Error(`第 ${i + 2} 行（${name}）「${picked.key}」不是有效数字：${picked.value}`);
        }
        if (picked.key && cleanText(picked.value) !== "") validRowCount += 1;
      }
      return { headers: headerNames, rawRowCount: rows.length, validRowCount, isEmptyValid: validRowCount === 0 };
    }

    // 兼容 payroll-core 支持的矩阵格式报销表
    const matrix = parseCsvMatrixLocal(csvText);
    const headerIndex = matrix.findIndex((r) => r.some((cell) => NAME_COLUMNS.includes(cleanText(cell))));
    if (headerIndex >= 0) {
      const header = matrix[headerIndex].map(cleanText);
      const teacherIdx = header.findIndex((c) => NAME_COLUMNS.includes(c));
      const reimbIdx = header.indexOf(reimbursementAmountHeaders(header)[0]);
      if (teacherIdx >= 0 && reimbIdx >= 0) {
        let validRowCount = 0;
        for (let r = headerIndex + 1; r < matrix.length; r += 1) {
          const name = cleanText(matrix[r][teacherIdx]);
          const val = cleanText(matrix[r][reimbIdx]);
          if (!name || /总报销|营业额|占比/u.test(name)) continue;
          if (val && !isValidNumericCell(val)) {
            throw new Error(`第 ${r + 1} 行（${name}）「${header[reimbIdx]}」不是有效数字：${val}`);
          }
          if (val) validRowCount += 1;
        }
        return { headers: header, rawRowCount: matrix.length - headerIndex - 1, validRowCount, isEmptyValid: validRowCount === 0 };
      }
    }

    throw new Error("未识别到补贴报销 CSV 必要列名（需包含「老师名字/姓名/老师」及「报销金额/报销」等列）");
  }

  if (slot === "teacherScores") {
    const hasTeacher = hasAny(NAME_COLUMNS);
    const hasScore = hasAny(["学习提升效果", "学习提升"]) || hasAny(["责任心与服务态度", "责任心"]) || hasAny(["个人魅力"]);
    if (!hasTeacher || !hasScore) {
      throw new Error("未识别到老师评分 CSV 必要列名（需包含「老师」及三项评分列）");
    }
    let validRowCount = 0;
    let completeCount = 0;
    const scoreCols = ["学习提升效果", "学习提升", "责任心与服务态度", "责任心", "个人魅力"];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const name = cleanText(pickCell(row, NAME_COLUMNS).value);
      if (!name) continue;
      let filledMetrics = 0;
      for (const col of scoreCols) {
        if (col in row && !["", "无评分", "-", "—"].includes(cleanText(row[col]))) {
          const num = parseNumber(row[col]);
          if (num == null || num < 0 || num > 5) {
            throw new Error(`第 ${i + 2} 行（${name}）「${col}」评分无效（应为 1–5）：${row[col]}`);
          }
          filledMetrics += 1;
        }
      }
      if (filledMetrics >= 3) completeCount += 1;
      validRowCount += 1;
    }
    if (validRowCount <= 0) throw new Error("没有识别到有效评分行");
    if (completeCount <= 0) throw new Error("没有识别到三项均为 1–5 的完整评分");
    return { headers: headerNames, rawRowCount: rows.length, validRowCount };
  }

  throw new Error(`不支持的文件槽位：${slot}`);
}

// 向后兼容旧测试导出名
export const validateCsvHeadersForSlot = validateCsvContentForSlot;

/**
 * 导出前统一安全守卫（供飞书导出、本月 Excel、当前老师 Excel 共用，可直接单测）：
 * 1. 先检查导出前阻断条件；
 * 2. await flushSaves()（若保存失败直接抛错中止）；
 * 3. 保存完成后再次核对目标月份未切换、无版本冲突、无阻断文件问题，再从固定目标月份取导出快照。
 */
export async function runSafeExportGuard({
  targetMonth,
  getCurrentMonth,
  hasConflict,
  getBlockingIssues,
  flushSaves,
  buildSnapshot,
}) {
  if (!targetMonth) return { ok: false, reason: "请先选择工资月份", code: "NO_MONTH" };
  if (hasConflict()) return { ok: false, reason: "检测到其他管理员更新了数据，请刷新后重试", code: "STATE_CONFLICT" };
  const preIssues = getBlockingIssues(targetMonth);
  if (preIssues.length > 0) {
    return { ok: false, reason: preIssues.map((i) => i.message).join("；"), code: "FILES_NOT_READY" };
  }

  try {
    await flushSaves();
  } catch (error) {
    return {
      ok: false,
      reason: `导出前保存修改失败，已取消导出：${error instanceof Error ? error.message : String(error)}`,
      code: error?.code || "SAVE_FAILED",
    };
  }

  if (getCurrentMonth() !== targetMonth) {
    return {
      ok: false,
      reason: `保存期间工资月份已切换（原 ${targetMonth}，当前 ${getCurrentMonth()}），已取消导出以防串月`,
      code: "MONTH_CHANGED",
    };
  }
  if (hasConflict()) return { ok: false, reason: "检测到其他管理员更新了数据，请刷新后重试", code: "STATE_CONFLICT" };
  const postIssues = getBlockingIssues(targetMonth);
  if (postIssues.length > 0) {
    return { ok: false, reason: postIssues.map((i) => i.message).join("；"), code: "FILES_NOT_READY" };
  }

  const snapshot = buildSnapshot(targetMonth);
  if (!snapshot || !snapshot.rows?.length) {
    return { ok: false, reason: "当前月份没有可导出的老师数据", code: "EMPTY_ROWS" };
  }
  return { ok: true, targetMonth, snapshot };
}

/**
 * 解析旧版配置备份 JSON 并构造独立候选补丁（纯函数，绝对不提前修改内存 state）。
 */
export function buildConfigImportCandidate(data, currentState) {
  if (!data || typeof data !== "object") throw new Error("JSON 根节点必须是对象");
  const masterSection = data.master?.sections || data.master || data;
  const adjSection = data.adjustments || data;
  const patch = {};
  const importedParts = [];

  if (Array.isArray(masterSection.baseSalaries) && masterSection.baseSalaries.length) {
    patch.baseSalaries = masterSection.baseSalaries;
    patch.baseSalariesSource = "从配置备份导入";
    importedParts.push(`基础薪水 ${masterSection.baseSalaries.length} 条`);
  }
  if (Array.isArray(masterSection.studentOwnership) && masterSection.studentOwnership.length) {
    patch.studentOwnership = masterSection.studentOwnership;
    patch.studentOwnershipSource = "从配置备份导入";
    importedParts.push(`归属服务 ${masterSection.studentOwnership.length} 条`);
  }
  if (masterSection.parameters && typeof masterSection.parameters === "object") {
    patch.parameters = { ...DEFAULT_PAYROLL_PARAMETERS, ...masterSection.parameters };
    patch.parametersSource = "从配置备份导入";
    importedParts.push("薪资参数");
  }
  const scoresByMonth = data.teacherScoresByMonth || data.master?.teacherScoresByMonth;
  if (scoresByMonth && typeof scoresByMonth === "object" && Object.keys(scoresByMonth).length) {
    patch.teacherScoresByMonth = { ...(currentState.monthly?.teacherScoresByMonth || {}), ...scoresByMonth };
    const sourcesByMonth = data.teacherScoreSourcesByMonth || data.master?.teacherScoreSourcesByMonth || {};
    patch.teacherScoreSourcesByMonth = { ...(currentState.monthly?.teacherScoreSourcesByMonth || {}), ...sourcesByMonth };
    importedParts.push(`月度评分 ${Object.keys(scoresByMonth).length} 个月`);
  }
  for (const [kind, title] of [
    ["extraAdjustments", "额外收入与扣款"],
    ["netPayAdjustments", "实发工资调整"],
    ["companyCostAdjustments", "公司成本调整"],
  ]) {
    if (adjSection[kind] && typeof adjSection[kind] === "object" && Object.keys(adjSection[kind]).length) {
      patch[kind] = { ...(currentState[kind] || {}), ...adjSection[kind] };
      importedParts.push(`${title} ${Object.keys(adjSection[kind]).length} 组`);
    }
  }
  if (data.lessonAdjustments && typeof data.lessonAdjustments === "object") {
    const merged = pruneLessonAdjustments({ ...(currentState.adjustments || {}), ...data.lessonAdjustments });
    patch.lessonAdjustments = merged;
    importedParts.push(`课时乘数/单价 ${Object.keys(merged).length} 项`);
  }
  if (Array.isArray(data.hiddenTeachers)) {
    patch.hiddenTeachers = data.hiddenTeachers.filter((item) => cleanText(item));
    importedParts.push(`排除老师 ${patch.hiddenTeachers.length} 位`);
  }

  return { patch, importedParts };
}

export function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortDateTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value || "";
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
  } catch {
    return date.toISOString().slice(0, 16).replace("T", " ");
  }
}

export function currentClientShanghaiMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value || "1970";
  const month = parts.find((p) => p.type === "month")?.value || "01";
  return `${year}-${month}`;
}

export function canCreateFeishuDocClient(month, shanghaiMonth) {
  if (!MONTH_RE.test(String(month || ""))) {
    return { ok: false, reason: "请先选择有效的工资月份" };
  }
  const clientNow = currentClientShanghaiMonth();
  const ref = shanghaiMonth && shanghaiMonth > clientNow ? shanghaiMonth : clientNow;
  if (month > ref) {
    return {
      ok: false,
      reason: `尚未到 ${month}-01（当前 ${ref}），1 号之后方可新建该月飞书表格`,
    };
  }
  return { ok: true, reason: "" };
}
