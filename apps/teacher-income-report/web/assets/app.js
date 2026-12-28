import { EVENING_HOURLY_RATE, buildReportFromCsv, cleanText, isDepartedTeacher, parseCsv, parseNumber, splitTeachers } from "./report-core.js";
import {
  DEFAULT_PAYROLL_PARAMETERS,
  buildFeedbackRanking,
  buildFeedbackRates,
  buildPayrollReport,
  normalizeMoneyText,
  parseBaseSalaryCsv,
  parseReimbursementsCsv,
  parseStudentOwnershipCsv,
  parseTaxSocialCsv,
  parseTeacherScoresCsv,
  validateEveningPayrollRow,
} from "./payroll-core.js";
import {
  adjustedLessonAmounts,
  actualLessonAmount,
  effectiveLessonMultiplier,
  expandRecurringAdjustments,
  lessonAmountFromUnitPrice,
  recurringAdjustmentRows,
} from "./income-calculations.js";
import {
  AMOUNT_MISMATCH_NOTE,
  UNKNOWN_RATE_NOTE,
  adjustedGroupAmount,
  adjustedLessonRowAmount,
  defaultGroupUnitPrice,
  defaultLessonRowUnitPrice,
  groupHasAmountMismatch,
  groupHasUnknownRate,
  lessonRowEntries,
  lessonRowRateNote,
  rowsHaveSharedLessons,
} from "./lesson-adjust.js";
import { buildIncomeWorkbook } from "./income-workbook.js";
import {
  buildConfigImportCandidate,
  canCreateFeishuDocClient,
  currentClientShanghaiMonth,
  formatFileSize,
  formatShortDateTime,
  hasCustomLessonAdjustment,
  isDownstreamGiftRow,
  isTeacherHidden,
  legacyLessonGroupKey,
  normalizeTeacherKey,
  partitionPayrollRows,
  pruneLessonAdjustments,
  runSafeExportGuard,
  sortPayrollRows,
  stableLessonGroupKey,
  stableLessonRowKey,
  toggleHiddenTeacher,
  validateCsvContentForSlot,
} from "./payroll-helpers.js";
import {
  deleteLocalCsvFile,
  fileRecordKey,
  loadAllLocalCsvFiles,
  saveLocalCsvFile,
} from "./local-files.js";
import {
  callPayrollApi,
  completeFeishuLogin,
  fetchCloudCsvText,
  getSignedInUser,
  isLocalHost,
  isLocalOnlyMode,
  signDownloadFromCloud,
  signOutCloud,
  startFeishuLogin,
  uploadCsvToCloud,
} from "./cloudbase-client.js";

const MASTER_STORAGE_KEY = "jingshi.teacher-income.master.v1";
const ADJUSTMENT_STORAGE_KEY = "jingshi.teacher-income.adjustments.v1";
const LESSON_ADJ_STORAGE_KEY = "jingshi.teacher-income.lesson-adjustments.v1";
const HIDDEN_TEACHERS_STORAGE_KEY = "jingshi.teacher-income.hidden-teachers.v1";
const SORT_MODE_STORAGE_KEY = "jingshi.teacher-income.sort-mode.v1";

/** 三类手填调整：key 是 state 里的字段名，同时也是传给 buildPayrollReport 的参数名 */
const ADJUSTMENT_KINDS = {
  extraAdjustments: {
    title: "额外收入与扣款",
    hint: "正数计为额外收入，负数计为罚款；合计并入课时反馈奖金，参与 Bonus 计算。自动沿用到后续月份，修改或删除从当前月起生效，不影响之前月份。",
    totalLabel: "额外收入与扣款合计",
    placeholder: "例如：临时代课补贴",
  },
  netPayAdjustments: {
    title: "实发工资调整",
    hint: "对实发工资的最后调整，不进 Bonus、不影响公司总成本。加钱填正数，扣钱填负数。",
    totalLabel: "实发工资调整合计",
    placeholder: "例如：上月多扣返还 / 借支扣回",
  },
  companyCostAdjustments: {
    title: "公司成本调整",
    hint: "对公司总成本的最后调整，不影响老师实发工资。增加成本填正数，减少填负数。",
    totalLabel: "公司成本调整合计",
    placeholder: "例如：团建分摊 / 社保补缴",
  },
};

// 会话级内存缓存（storagePath -> CSV 原文）：切月 0 重复下载，退出登录自动清空，不落盘到共享域名的 localStorage
const fileTextCache = new Map();
// 每个槽位作用域（slot::scope）的操作代次，用于丢弃过期异步下载，防止旧请求覆盖新替换的文件
const fileOpSeq = new Map();
function bumpFileOpSeq(slot, scope) {
  const key = fileRecordKey(slot, scope);
  const next = (fileOpSeq.get(key) || 0) + 1;
  fileOpSeq.set(key, next);
  return next;
}
function isCurrentFileOp(slot, scope, seq, expectedStoragePath) {
  const key = fileRecordKey(slot, scope);
  if (fileOpSeq.get(key) !== seq) return false;
  if (expectedStoragePath !== undefined) {
    return (state.savedFiles[key]?.storagePath || "") === expectedStoragePath;
  }
  return true;
}

const state = {
  cloudEnabled: false,
  currentUser: null,
  stateVersion: 1,
  stateConflict: false,
  shanghaiMonth: currentClientShanghaiMonth(),
  syncStatus: "idle", // idle | saving | saved | error | conflict | local
  syncMessage: "",
  lessonReport: null,
  lessonRows: [],
  month: "",
  selectedTeacher: "",
  sortMode: loadSortModePreference(),
  hiddenTeachers: [],
  hiddenFilter: "all",
  hiddenSearch: "",
  // 仅保存用户手改过的课时单价 / 乘数 / 乘数原因；换 CSV 不清空
  adjustments: {},
  extraAdjustments: {},
  netPayAdjustments: {},
  companyCostAdjustments: {},
  master: {
    baseSalaries: [],
    studentOwnership: [],
    parameters: { ...DEFAULT_PAYROLL_PARAMETERS },
    nameAliases: {},
  },
  monthly: {
    taxSocialByMonth: {},
    reimbursementsByMonth: {},
    teacherScoresByMonth: {},
    teacherScoreSourcesByMonth: {},
  },
  // 已保存的文件元数据，key = `${slot}::${scope}`
  savedFiles: {},
  // 每个文件的加载态：{ status: "idle" | "loading" | "loaded" | "error", error?: string }
  fileLoadStates: {},
  uploadingSlots: {},
  // 每月飞书表格导出记录，key = YYYY-MM
  feishuExports: {},
  feishuExportingMonth: "",
  excelExporting: false,
  feishuErrorsByMonth: {}, // month -> { message, code }
  feishuWarningsByMonth: {}, // month -> string[]
  sources: {
    lessonFee: "未上传",
    taxSocial: "未上传",
    reimbursements: "未上传",
    baseSalaries: "项目默认",
    studentOwnership: "项目默认",
    parameters: "项目默认",
  },
  editingMaster: null,
  hiddenDrawerOpen: false,
  editorDirty: false,
};

// 单次 render 周期内的工资报告缓存，避免重复双遍重算
let renderPayrollCache = null;

const els = {
  authGate: document.getElementById("authGate"),
  authMessage: document.getElementById("authMessage"),
  authError: document.getElementById("authError"),
  feishuLoginButton: document.getElementById("feishuLoginButton"),
  authSignOutButton: document.getElementById("authSignOutButton"),
  localModeButton: document.getElementById("localModeButton"),
  workspaceShell: document.getElementById("workspaceShell"),
  statusBadge: document.getElementById("statusBadge"),
  syncBadge: document.getElementById("syncBadge"),
  userBadge: document.getElementById("userBadge"),
  signOutButton: document.getElementById("signOutButton"),
  lessonFeeInput: document.getElementById("lessonFeeInput"),
  taxSocialInput: document.getElementById("taxSocialInput"),
  reimbursementInput: document.getElementById("reimbursementInput"),
  teacherScoresInput: document.getElementById("teacherScoresInput"),
  lessonFeeStatus: document.getElementById("lessonFeeStatus"),
  taxSocialStatus: document.getElementById("taxSocialStatus"),
  reimbursementStatus: document.getElementById("reimbursementStatus"),
  teacherScoresStatus: document.getElementById("teacherScoresStatus"),
  lessonFeeStateBadge: document.getElementById("lessonFeeStateBadge"),
  taxSocialStateBadge: document.getElementById("taxSocialStateBadge"),
  reimbursementStateBadge: document.getElementById("reimbursementStateBadge"),
  teacherScoresStateBadge: document.getElementById("teacherScoresStateBadge"),
  taxSocialScopeTag: document.getElementById("taxSocialScopeTag"),
  reimbursementsScopeTag: document.getElementById("reimbursementsScopeTag"),
  teacherScoresScopeTag: document.getElementById("teacherScoresScopeTag"),
  exportConfigJsonButton: document.getElementById("exportConfigJsonButton"),
  importConfigJsonButton: document.getElementById("importConfigJsonButton"),
  importConfigJsonInput: document.getElementById("importConfigJsonInput"),
  monthSelect: document.getElementById("monthSelect"),
  teacherSelect: document.getElementById("teacherSelect"),
  prevTeacherButton: document.getElementById("prevTeacherButton"),
  nextTeacherButton: document.getElementById("nextTeacherButton"),
  teacherPositionBadge: document.getElementById("teacherPositionBadge"),
  hideCurrentTeacherButton: document.getElementById("hideCurrentTeacherButton"),
  manageHiddenButton: document.getElementById("manageHiddenButton"),
  exportFeishuButton: document.getElementById("exportFeishuButton"),
  feishuExportBar: document.getElementById("feishuExportBar"),
  masterCards: document.getElementById("masterCards"),
  totalIncome: document.getElementById("totalIncome"),
  totalCost: document.getElementById("totalCost"),
  teacherCount: document.getElementById("teacherCount"),
  hiddenCountNote: document.getElementById("hiddenCountNote"),
  issueCount: document.getElementById("issueCount"),
  ledgerPanel: document.getElementById("ledgerPanel"),
  drawerBackdrop: document.getElementById("drawerBackdrop"),
  masterDrawer: document.getElementById("masterDrawer"),
  drawerTitle: document.getElementById("drawerTitle"),
  drawerSubtitle: document.getElementById("drawerSubtitle"),
  drawerBody: document.getElementById("drawerBody"),
  addMasterRowButton: document.getElementById("addMasterRowButton"),
  uploadMasterButton: document.getElementById("uploadMasterButton"),
  masterCsvInput: document.getElementById("masterCsvInput"),
  saveMasterButton: document.getElementById("saveMasterButton"),
  closeDrawerButton: document.getElementById("closeDrawerButton"),
  hiddenDrawer: document.getElementById("hiddenDrawer"),
  closeHiddenDrawerButton: document.getElementById("closeHiddenDrawerButton"),
  hiddenSearchInput: document.getElementById("hiddenSearchInput"),
  hiddenDrawerBody: document.getElementById("hiddenDrawerBody"),
  unsavedDialog: document.getElementById("unsavedDialog"),
  exportSelectedButton: document.getElementById("exportSelectedButton"),
  exportAllButton: document.getElementById("exportAllButton"),
};

const TEMPLATE_ROWS = {
  lessonFee: [
    ["学生", "老师", "课程类型", "上课时间", "下课时间", "课程单价", "课程时长", "课程总价格", "临时取消", "授课类型"],
    ["学生A-101", "黄钢", "英语刷题班", "2026/07/01 10:00", "2026/07/01 12:00", "280", "2", "560", "", "刷题班"],
  ],
  taxSocial: [
    ["姓名", "个税", "个人五险", "公司五险"],
    ["黄钢", "5563.80", "3717.60", "5913.60"],
  ],
  reimbursements: [
    ["老师名字", "报销类型", "报销日期", "报销明细", "报销截图", "报销金额"],
    ["黄钢", "报销", "2026/07/06", "BOSS直聘充值费用", "IMG_9710.png", "3062"],
  ],
  baseSalaries: [
    ["老师名", "雇佣属性", "基础薪水", "管理费", "市场推广", "教学顾问", "排课", "行政前台", "房租扣除", "交通报销"],
    ["黄钢", "全职", "30000", "10000", "", "", "", "", "", "0"],
  ],
  studentOwnership: [
    ["学生姓名", "归属老师(20%)", "服务老师(7%)"],
    ["学生A", "黄钢", "黄钢"],
  ],
  teacherScores: [
    ["老师", "学习提升效果", "责任心与服务态度", "个人魅力"],
    ["黄钢", "5.0", "5.0", "5.0"],
  ],
  parameters: [
    ["参数", "值"],
    ["partTimeLessonRate", "0.6"],
    ["ownerCommissionRate", "0.2"],
    ["serviceCommissionRate", "0.07"],
    ["baseSalaryDeductionMultiplier", "1.2"],
    ["fullTimeFeedbackBaseRate", "0.47"],
    ["fullTimeFeedbackStepRate", "0.05"],
    ["fullTimeFeedbackMaxRate", "0.62"],
  ],
};

const MASTER_CONFIG = {
  baseSalaries: {
    title: "老师基础薪水表",
    subtitle: "基础薪水、雇佣属性和固定费用",
    fields: [
      ["teacher", "老师"],
      ["employmentType", "属性"],
      ["baseSalary", "基础薪水", "number"],
      ["managementFee", "管理费", "number"],
      ["marketingFee", "市场推广", "number"],
      ["advisorFee", "教学顾问", "number"],
      ["schedulingFee", "排课", "number"],
      ["adminFee", "行政前台", "number"],
      ["rentDeduction", "房租扣除", "number"],
      ["transportReimbursement", "交通报销", "number"],
    ],
  },
  studentOwnership: {
    title: "学生归属服务表",
    subtitle: "归属老师 20%，服务老师 7%",
    fields: [
      ["student", "学生"],
      ["ownerTeacher", "归属老师"],
      ["serviceTeacher", "服务老师"],
    ],
  },
  teacherScores: {
    title: "当月老师评分表",
    subtitle: "每个月独立上传；仅完整评分的全职老师参与当月前 50% 排名",
    fields: [
      ["teacher", "老师"],
      ["learning", "学习提升", "number"],
      ["responsibility", "责任心与服务态度", "number"],
      ["charisma", "个人魅力", "number"],
    ],
  },
  parameters: {
    title: "薪资参数",
    subtitle: "兼职、提成和底薪扣减参数",
    fields: [
      ["partTimeLessonRate", "兼职课时系数", "number"],
      ["ownerCommissionRate", "归属提成", "number"],
      ["serviceCommissionRate", "服务奖金", "number"],
      ["baseSalaryDeductionMultiplier", "底薪扣减倍数", "number"],
      ["fullTimeFeedbackBaseRate", "全职最低系数", "number"],
      ["fullTimeFeedbackStepRate", "前 50% 单项加成", "number"],
      ["fullTimeFeedbackMaxRate", "全职最高系数", "number"],
    ],
  },
};

const FEEDBACK_METRIC_LABELS = {
  learning: "学习提升",
  responsibility: "责任心",
  charisma: "个人魅力",
};

const SLOT_CONFIG = {
  lessonFee: {
    label: "课时费 CSV",
    emptyHint: "原始课表或老师视图导出的课时费 CSV。晚托班按值班时长计薪。点击下方按钮选择文件，或直接拖入卡片。",
    statusEl: () => els.lessonFeeStatus,
    badgeEl: () => els.lessonFeeStateBadge,
    inputEl: () => els.lessonFeeInput,
  },
  taxSocial: {
    label: "五险 + 个税 CSV",
    emptyHint: "需要包含：姓名、个税、个人五险、公司五险。点击下方按钮选择文件，或直接拖入卡片。",
    statusEl: () => els.taxSocialStatus,
    badgeEl: () => els.taxSocialStateBadge,
    inputEl: () => els.taxSocialInput,
  },
  reimbursements: {
    label: "补贴报销 CSV",
    emptyHint: "未上传时按 0 处理。点击下方按钮选择文件，或直接拖入卡片。",
    statusEl: () => els.reimbursementStatus,
    badgeEl: () => els.reimbursementStateBadge,
    inputEl: () => els.reimbursementInput,
  },
  teacherScores: {
    label: "当月老师评分 CSV",
    emptyHint: "请先上传课时费并选择工资月份。每个月单独上传并参与当月前 50% 排名。",
    statusEl: () => els.teacherScoresStatus,
    badgeEl: () => els.teacherScoresStateBadge,
    inputEl: () => els.teacherScoresInput,
  },
};

function loadSortModePreference() {
  try {
    const saved = localStorage.getItem(SORT_MODE_STORAGE_KEY);
    return saved === "name" || saved === "amount" ? saved : "name";
  } catch {
    return "name";
  }
}

function saveSortModePreference(mode) {
  try {
    localStorage.setItem(SORT_MODE_STORAGE_KEY, mode);
  } catch {
    /* ignore */
  }
}

function money(value) {
  return new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", minimumFractionDigits: 2 }).format(value || 0);
}

function number(value) {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(value || 0);
}

function scoreNumber(value) {
  return value == null
    ? "—"
    : new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 3, maximumFractionDigits: 3 }).format(value);
}

function percent(value) {
  return new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 }).format(value || 0);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function downloadCsv(rows, filename) {
  const csv = rows.map((row) => row.map((cell) => `"${String(cell ?? "").replaceAll('"', '""')}"`).join(",")).join("\n");
  downloadBlob(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }), filename);
}

function downloadTemplate(key) {
  const rows = TEMPLATE_ROWS[key];
  if (!rows) return;
  const labels = {
    lessonFee: "课时费",
    taxSocial: "五险个税",
    reimbursements: "补贴报销",
    baseSalaries: "老师基础薪水",
    studentOwnership: "学生归属服务",
    teacherScores: "当月老师评分",
    parameters: "薪资参数",
  };
  downloadCsv(rows, `${labels[key] || key}-模板.csv`);
}

function round(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function teacherKey(value) {
  return normalizeTeacherKey(value, state.master.nameAliases);
}

function scopeForSlot(slot) {
  if (slot === "lessonFee") return "global";
  return state.month || "";
}

function savedFileFor(slot, scope = scopeForSlot(slot)) {
  if (!scope) return null;
  return state.savedFiles[fileRecordKey(slot, scope)] || null;
}

function fileLoadStateFor(slot, scope = scopeForSlot(slot)) {
  if (!scope) return { status: "idle", error: "" };
  return state.fileLoadStates[fileRecordKey(slot, scope)] || { status: "idle", error: "" };
}

function setFileLoadState(slot, scope, status, error = "") {
  if (!scope) return;
  state.fileLoadStates[fileRecordKey(slot, scope)] = { status, error };
}

/** 指定月份（默认当前选中月）是否存在阻断导出的文件问题（上传中 / 未同步云端 / 加载中 / 未加载 / 加载失败） */
function blockingFileIssuesForMonth(targetMonth = state.month) {
  const issues = [];
  for (const slot of Object.keys(state.uploadingSlots)) {
    issues.push({
      slot,
      scope: scopeForSlot(slot),
      kind: "loading",
      message: `${SLOT_CONFIG[slot]?.label || slot}正在处理，请等待完成后再导出`,
    });
  }
  const checkSlot = (slot, scope) => {
    if (!scope) return;
    const saved = savedFileFor(slot, scope);
    if (!saved) return;
    if (saved.syncPending) {
      issues.push({
        slot,
        scope,
        kind: "error",
        message: `${SLOT_CONFIG[slot].label}尚未同步到云端，请先点击「重试同步云端」`,
      });
      return;
    }
    const loadState = fileLoadStateFor(slot, scope);
    if (loadState.status === "loading") {
      issues.push({ slot, scope, kind: "loading", message: `${SLOT_CONFIG[slot].label}正在加载，请稍候` });
    } else if (loadState.status === "error") {
      issues.push({ slot, scope, kind: "error", message: `${SLOT_CONFIG[slot].label}加载失败：${loadState.error || "请点击重新加载"}` });
    } else if (loadState.status !== "loaded") {
      issues.push({ slot, scope, kind: "loading", message: `${SLOT_CONFIG[slot].label}尚未完成载入，请稍候` });
    }
  };
  checkSlot("lessonFee", "global");
  if (targetMonth) {
    checkSlot("taxSocial", targetMonth);
    checkSlot("reimbursements", targetMonth);
    checkSlot("teacherScores", targetMonth);
  }
  return issues;
}

function blockingFileIssuesForCurrentMonth() {
  return blockingFileIssuesForMonth(state.month);
}

function currentTaxSocial() {
  if (!state.month) return [];
  return state.monthly.taxSocialByMonth[state.month] || [];
}

function currentReimbursements() {
  if (!state.month) return [];
  return state.monthly.reimbursementsByMonth[state.month] || [];
}

function currentTeacherScores() {
  return state.month ? (state.monthly.teacherScoresByMonth[state.month] || []) : [];
}

function currentTeacherScoreSource() {
  if (!state.month) return "未选择工资月份";
  return state.monthly.teacherScoreSourcesByMonth[state.month] || "未上传";
}

function hasCompleteTeacherScore(row) {
  return ["learning", "responsibility", "charisma"].every((metric) => {
    const value = row.metrics?.[metric];
    return value != null && Number.isFinite(value) && value >= 1 && value <= 5;
  });
}

// ---------- 串行云端保存队列 + 乐观锁 ----------

let pendingCloudPatch = {};
let cloudSaveTimer = null;
let cloudSaveInFlight = null;

function hasPendingCloudSave() {
  return Boolean(cloudSaveTimer || cloudSaveInFlight || Object.keys(pendingCloudPatch).length > 0);
}

function setSyncStatus(status, message = "") {
  state.syncStatus = status;
  state.syncMessage = message;
  renderSyncBadge();
}

function renderSyncBadge() {
  if (!els.syncBadge) return;
  if (!state.cloudEnabled) {
    els.syncBadge.className = "badge muted";
    els.syncBadge.textContent = "本地离线模式（本机保存）";
    return;
  }
  if (state.stateConflict || state.syncStatus === "conflict") {
    els.syncBadge.className = "badge warn";
    els.syncBadge.textContent = state.syncMessage || "检测到其他管理员更新，请刷新页面";
  } else if (state.syncStatus === "saving") {
    els.syncBadge.className = "badge warn";
    els.syncBadge.textContent = state.syncMessage || "正在保存到云端…";
  } else if (state.syncStatus === "error") {
    els.syncBadge.className = "badge warn";
    els.syncBadge.textContent = state.syncMessage || "云端保存失败，请检查网络";
  } else {
    els.syncBadge.className = "badge info";
    els.syncBadge.textContent = state.syncMessage || "云端已保存";
  }
}

let lastCloudSaveError = null;

async function runCloudSaveLoop() {
  if (!state.cloudEnabled || state.stateConflict) return;
  if (cloudSaveInFlight) return cloudSaveInFlight;

  const task = (async () => {
    lastCloudSaveError = null;
    while (Object.keys(pendingCloudPatch).length > 0 && !state.stateConflict) {
      const payload = pendingCloudPatch;
      pendingCloudPatch = {};
      setSyncStatus("saving", "正在保存到云端…");
      try {
        const res = await callPayrollApi({
          action: "save-state",
          patch: payload,
          expectedVersion: state.stateVersion,
        });
        if (res.version) state.stateVersion = Number(res.version);
        setSyncStatus("saved", "云端已保存");
      } catch (error) {
        lastCloudSaveError = error;
        if (error.code === "STATE_CONFLICT") {
          state.stateConflict = true;
          pendingCloudPatch = { ...payload, ...pendingCloudPatch };
          setSyncStatus("conflict", "其他管理员已更新数据，请刷新后重试");
          window.alert(`${error.message}\n\n为防止覆盖同事的修改，当前页面已暂停自动写入。请刷新页面获取最新数据后再做修改。`);
          break;
        }
        console.error("云端保存失败", error);
        pendingCloudPatch = { ...payload, ...pendingCloudPatch };
        setSyncStatus("error", `云端保存失败：${error.message}`);
        break;
      }
    }
  })();

  cloudSaveInFlight = task;
  try {
    await task;
  } finally {
    cloudSaveInFlight = null;
  }
}

function queueCloudStateSave(patch, { immediate = false } = {}) {
  if (!state.cloudEnabled) return;
  pendingCloudPatch = { ...pendingCloudPatch, ...patch };
  if (cloudSaveTimer) {
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = null;
  }
  if (immediate) {
    void runCloudSaveLoop();
  } else {
    cloudSaveTimer = setTimeout(() => {
      cloudSaveTimer = null;
      void runCloudSaveLoop();
    }, 450);
  }
}

/** 导出或重要操作前强制落盘全部待保存修改；保存失败或版本冲突时明确抛错，绝不静默继续 */
async function flushCloudSaves() {
  if (!state.cloudEnabled) return;
  if (state.stateConflict) {
    const err = new Error("存在数据版本冲突，请先刷新页面");
    err.code = "STATE_CONFLICT";
    throw err;
  }
  if (cloudSaveTimer) {
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = null;
  }
  await runCloudSaveLoop();
  if (state.stateConflict) {
    const err = new Error("存在数据版本冲突，请先刷新页面");
    err.code = "STATE_CONFLICT";
    throw err;
  }
  if (lastCloudSaveError || Object.keys(pendingCloudPatch).length > 0) {
    throw lastCloudSaveError || new Error(state.syncMessage || "云端保存失败");
  }
}

function csvAmount(row) {
  const pickVal = (key) => (key in row && cleanText(row[key]) !== "" ? parseNumber(normalizeMoneyText(row[key])) : null);
  return pickVal("实际金额（¥）")
    ?? pickVal("实际金额")
    ?? pickVal("总金额（¥）")
    ?? pickVal("总金额")
    ?? pickVal("课程总价格")
    ?? 0;
}

function buildDownstreamReport(csvText, sourceName) {
  const rows = parseCsv(csvText);
  if (!rows.length) return { report: null, lessonRows: [] };

  if ("上课时间" in rows[0] && ("课程总价格" in rows[0] || "课程单价" in rows[0] || rows.every((row) => cleanText(row["课程类型"]) === "晚托班"))) {
    return { report: buildReportFromCsv(csvText, sourceName), lessonRows: rows };
  }

  const months = new Set();
  const eveningTeachers = new Set();
  const teacherMap = new Map();
  const studentMap = new Map();
  const lessonRows = [];

  const add = (map, month, name, amount, duration) => {
    if (!month || !name) return;
    const key = `${month}||${name}`;
    const current = map.get(key) || { month, name, amount: 0, duration: 0, lessons: 0 };
    current.amount = round(current.amount + amount);
    current.duration = round(current.duration + duration);
    current.lessons += 1;
    map.set(key, current);
  };

  let sourceIndex = 0;
  for (const row of rows) {
    const month = cleanText(row["月份"]);
    const teachers = splitTeachers(row["老师名"] || row["老师"]);
    const student = cleanText(row["学生"] || row["学生名"]);
    const amount = csvAmount(row);
    const duration = parseNumber(row["总时长（h）"] || row["课程时长"] || row["时长"]) ?? 0;
    const evening = cleanText(row["课程类型"]) === "晚托班";
    const isGift = isDownstreamGiftRow(row);
    if (evening) {
      const teacher = cleanText(row["老师名"] || row["老师"]);
      validateEveningPayrollRow({ month, teacher, student, duration, amount });
      const key = JSON.stringify([month, teacher]);
      if (eveningTeachers.has(key)) throw new Error(`${teacher} ${month} 晚托班月度值班汇总重复，请重新导出。`);
      eveningTeachers.add(key);
    }
    if (!month || !teachers.length) continue;
    months.add(month);
    // 学生侧这一行只算一次（赠课与晚托班不计入学生提成基数）；老师侧按人数拆成每位老师一条
    if (student && !evening && !isGift) add(studentMap, month, student, amount, duration);
    for (const entry of lessonRowEntries({ month, student, amount, duration, evening, isGift, source: row, sourceIndex }, teachers)) {
      add(teacherMap, month, entry.teacher, entry.amount, duration);
      lessonRows.push(entry);
    }
    sourceIndex += 1;
  }

  const sortedMonths = [...months].sort();
  const views = { teacher: {}, student: {} };
  const entityOptions = { teacher: {}, student: {} };

  for (const month of sortedMonths) {
    views.teacher[month] = {};
    views.student[month] = {};
    entityOptions.teacher[month] = [...teacherMap.values()]
      .filter((entry) => entry.month === month)
      .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, "zh-CN"))
      .map((entry) => {
        views.teacher[month][entry.name] = {
          view: "teacher",
          month,
          entity: entry.name,
          subjectLabel: "老师",
          counterpartyLabel: "学生",
          groups: [],
          totals: {
            lessons: entry.lessons,
            duration: entry.duration,
            amount: entry.amount,
            cancelledLessons: 0,
            cancelledDuration: 0,
            cancelledAmount: 0,
            issueCount: 0,
          },
          qualityIssues: [],
        };
        return { name: entry.name, amount: entry.amount, duration: entry.duration, lessons: entry.lessons, cancelledLessons: 0 };
      });
    entityOptions.student[month] = [...studentMap.values()]
      .filter((entry) => entry.month === month)
      .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, "zh-CN"))
      .map((entry) => {
        views.student[month][entry.name] = {
          view: "student",
          month,
          entity: entry.name,
          subjectLabel: "学生",
          counterpartyLabel: "老师",
          groups: [],
          totals: {
            lessons: entry.lessons,
            duration: entry.duration,
            amount: entry.amount,
            cancelledLessons: 0,
            cancelledDuration: 0,
            cancelledAmount: 0,
            issueCount: 0,
          },
          qualityIssues: [],
        };
        return { name: entry.name, amount: entry.amount, duration: entry.duration, lessons: entry.lessons, cancelledLessons: 0 };
      });
  }

  return {
    report: {
      metadata: { sourcePath: sourceName, generatedAt: new Date().toISOString(), defaultMonth: sortedMonths.at(-1) || "" },
      months: sortedMonths,
      views,
      entityOptions,
      recordsByRow: {},
      qualityIssues: [],
      issueCounts: {},
      issueLabels: {},
    },
    lessonRows,
    sharedLessons: rowsHaveSharedLessons(rows),
  };
}

// ---------- 课时单价 / 乘数持久化（复用 lesson-adjust 比例/合课逻辑，未手改单价保持原金额零误差） ----------

function lessonAdjustmentKey(month, teacher, group) {
  return stableLessonGroupKey(month, teacher, group);
}

function groupRecords(group) {
  return (group.rawRows || [])
    .map((rawRow) => state.lessonReport?.recordsByRow?.[String(rawRow)])
    .filter(Boolean);
}

function readLessonAdjustment(key, fallbackKey = "") {
  const saved = state.adjustments[key] || (fallbackKey ? state.adjustments[fallbackKey] : null);
  return {
    unitPrice: cleanText(saved?.unitPrice),
    multiplier: cleanText(saved?.multiplier),
    multiplierReason: cleanText(saved?.multiplierReason),
  };
}

function readGroupAdjustment(month, teacher, group) {
  const key = lessonAdjustmentKey(month, teacher, group);
  // 仅普通非赠课向后兼容旧版 6 元组键，绝不让赠课串读普通课的调整
  const fallback = group?.isGift ? "" : legacyLessonGroupKey(month, teacher, group);
  return { key, adjustment: readLessonAdjustment(key, fallback) };
}

function writeLessonAdjustment(key, patch, legacyKey = "") {
  const current = readLessonAdjustment(key, legacyKey);
  const next = {
    unitPrice: Object.prototype.hasOwnProperty.call(patch, "unitPrice") ? cleanText(patch.unitPrice) : current.unitPrice,
    multiplier: Object.prototype.hasOwnProperty.call(patch, "multiplier") ? cleanText(patch.multiplier) : current.multiplier,
    multiplierReason: Object.prototype.hasOwnProperty.call(patch, "multiplierReason")
      ? cleanText(patch.multiplierReason)
      : current.multiplierReason,
  };
  if (legacyKey && legacyKey !== key) delete state.adjustments[legacyKey];
  if (hasCustomLessonAdjustment(next)) {
    state.adjustments[key] = next;
  } else {
    delete state.adjustments[key];
  }
  persistLessonAdjustments();
}

function downstreamRowsWithKeys(month, teacher) {
  const rows = state.lessonRows.filter((entry) => entry.month === month && entry.teacher === teacher);
  const seen = new Map();
  return rows.map((entry) => {
    const base = stableLessonRowKey(entry, 0);
    const ordinal = seen.get(base) || 0;
    seen.set(base, ordinal + 1);
    return { entry, key: stableLessonRowKey(entry, ordinal) };
  });
}

function adjustedLessonReport(feedbackRatesByMonth = {}) {
  if (!state.lessonReport) return null;
  const source = state.lessonReport;
  const views = { teacher: {}, student: {} };
  const entityOptions = { teacher: {}, student: {} };

  for (const month of source.months || []) {
    views.teacher[month] = {};
    views.student[month] = source.views?.student?.[month] || {};
    const studentAmounts = new Map();

    for (const [teacher, result] of Object.entries(source.views?.teacher?.[month] || {})) {
      const hasGroups = Boolean(result.groups?.length);
      const groups = (result.groups || []).map((group) => {
        const { adjustment } = readGroupAdjustment(month, teacher, group);
        const multiplier = effectiveLessonMultiplier(
          adjustment.multiplier,
          feedbackRatesByMonth?.[month]?.get(teacherKey(teacher)),
        );
        const adjustedAmount = adjustedGroupAmount(group, groupRecords(group), adjustment.unitPrice, teacher);
        const amounts = adjustedLessonAmounts(adjustedAmount, multiplier);
        const student = cleanText(group.counterparty);
        // 严格对齐 billing-core 规则：赠课（isGift）与晚托班（evening）不计入学生提成基数
        if (student && !group.isGift && !group.evening) {
          const current = studentAmounts.get(student) || { amount: 0, duration: 0, lessons: 0 };
          current.amount = round(current.amount + amounts.commissionBaseAmount);
          current.duration = round(current.duration + (group.duration || 0));
          current.lessons += group.lessons || 0;
          studentAmounts.set(student, current);
        }
        return {
          ...group,
          amount: amounts.commissionBaseAmount,
          lessonBonus: amounts.teacherAmount,
          originalAmount: group.amount,
        };
      });
      const downstreamRows = hasGroups ? [] : downstreamRowsWithKeys(month, teacher);
      for (const { entry, key } of downstreamRows) {
        const adjustment = readLessonAdjustment(key);
        const student = cleanText(entry.student);
        if (!student || entry.isGift || entry.evening) continue;
        const current = studentAmounts.get(student) || { amount: 0, duration: 0, lessons: 0 };
        current.amount = round(current.amount + adjustedLessonRowAmount(entry, adjustment.unitPrice));
        current.duration = round(current.duration + (entry.duration || 0));
        current.lessons += 1;
        studentAmounts.set(student, current);
      }
      const amount = hasGroups
        ? round(groups.reduce((total, group) => total + group.amount, 0))
        : downstreamRows.length
          ? round(downstreamRows.reduce((total, { entry, key }) => {
            const adjustment = readLessonAdjustment(key);
            return total + adjustedLessonRowAmount(entry, adjustment.unitPrice);
          }, 0))
          : result.totals.amount;
      const lessonBonus = hasGroups
        ? round(groups.reduce((total, group) => total + group.lessonBonus, 0))
        : downstreamRows.length
          ? round(downstreamRows.reduce((total, { entry, key }) => {
            const adjustment = readLessonAdjustment(key);
            const multiplier = effectiveLessonMultiplier(
              adjustment.multiplier,
              feedbackRatesByMonth?.[month]?.get(teacherKey(teacher)),
            );
            return total + actualLessonAmount(
              adjustedLessonRowAmount(entry, adjustment.unitPrice),
              multiplier,
            );
          }, 0))
          : null;
      views.teacher[month][teacher] = {
        ...result,
        groups,
        totals: {
          ...result.totals,
          amount,
          ...(lessonBonus == null ? {} : { lessonBonus }),
        },
      };
    }

    entityOptions.teacher[month] = Object.values(views.teacher[month])
      .map((result) => ({
        name: result.entity,
        amount: result.totals.amount,
        duration: result.totals.duration,
        lessons: result.totals.lessons,
        cancelledLessons: result.totals.cancelledLessons,
      }))
      .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, "zh-CN"));

    if (studentAmounts.size) {
      entityOptions.student[month] = [...studentAmounts.entries()]
        .map(([name, value]) => ({ name, ...value, cancelledLessons: 0 }))
        .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, "zh-CN"));
    } else {
      entityOptions.student[month] = source.entityOptions?.student?.[month] || [];
    }
  }

  return {
    ...source,
    views,
    entityOptions,
  };
}

function payrollInputForMonth(targetMonth = state.month) {
  const flatten = (kind) => Object.entries(state[kind]).flatMap(([key, rows]) => {
    const [month, teacher] = JSON.parse(key);
    return rows.map((row) => ({ month, teacher, ...row }));
  });
  return {
    baseSalaries: state.master.baseSalaries,
    studentOwnership: state.master.studentOwnership,
    teacherScoresByMonth: state.monthly.teacherScoresByMonth,
    parameters: state.master.parameters,
    nameAliases: state.master.nameAliases,
    taxSocial: targetMonth ? (state.monthly.taxSocialByMonth[targetMonth] || []) : [],
    reimbursements: targetMonth ? (state.monthly.reimbursementsByMonth[targetMonth] || []) : [],
    extraAdjustments: expandRecurringAdjustments(state.extraAdjustments, state.lessonReport?.months || []),
    netPayAdjustments: flatten("netPayAdjustments"),
    companyCostAdjustments: flatten("companyCostAdjustments"),
  };
}

function computePayrollReport(targetMonth = state.month) {
  if (!state.lessonReport) return null;
  const input = payrollInputForMonth(targetMonth);
  const preview = buildPayrollReport(state.lessonReport, input);
  const feedbackRatesByMonth = Object.fromEntries(
    Object.entries(preview.byMonth).map(([month, rows]) => [
      month,
      new Map(Object.values(rows).map((row) => [teacherKey(row.teacher), row.feedbackRate])),
    ]),
  );
  return buildPayrollReport(adjustedLessonReport(feedbackRatesByMonth), input);
}

function payrollReport() {
  if (renderPayrollCache !== null) return renderPayrollCache;
  return computePayrollReport(state.month);
}

function rowsForMonth(targetMonth) {
  const payroll = targetMonth === state.month ? payrollReport() : computePayrollReport(targetMonth);
  if (!payroll || !targetMonth) return { visibleRows: [], hiddenRows: [] };
  const sorted = sortPayrollRows(Object.values(payroll.byMonth[targetMonth] || {}), state.sortMode);
  return partitionPayrollRows(sorted, state.hiddenTeachers, state.master.nameAliases);
}

function allCurrentMonthRows() {
  const payroll = payrollReport();
  if (!payroll || !state.month) return [];
  const raw = Object.values(payroll.byMonth[state.month] || {});
  return sortPayrollRows(raw, state.sortMode);
}

function currentRows() {
  const { visibleRows } = partitionPayrollRows(allCurrentMonthRows(), state.hiddenTeachers, state.master.nameAliases);
  return visibleRows;
}

function currentHiddenRows() {
  const { hiddenRows } = partitionPayrollRows(allCurrentMonthRows(), state.hiddenTeachers, state.master.nameAliases);
  return hiddenRows;
}

function currentRow() {
  const rows = currentRows();
  return rows.find((row) => row.teacher === state.selectedTeacher) || rows[0] || null;
}

// ---------- 本地与云端持久化（云端模式不往共享域名 localStorage 写薪资数据） ----------

function persistLessonAdjustments() {
  const pruned = pruneLessonAdjustments(state.adjustments);
  state.adjustments = pruned;
  if (state.cloudEnabled) {
    queueCloudStateSave({ lessonAdjustments: pruned });
    return;
  }
  try {
    localStorage.setItem(LESSON_ADJ_STORAGE_KEY, JSON.stringify({ version: 1, entries: pruned }));
  } catch (error) {
    console.warn("无法保存课时单价与乘数到本地", error);
  }
}

function restorePersistedLessonAdjustments() {
  try {
    const saved = JSON.parse(localStorage.getItem(LESSON_ADJ_STORAGE_KEY) || "null");
    if (saved?.entries && typeof saved.entries === "object") {
      state.adjustments = pruneLessonAdjustments(saved.entries);
    }
  } catch (error) {
    console.warn("读取本地保存的课时单价与乘数失败", error);
  }
}

function persistHiddenTeachers() {
  if (state.cloudEnabled) {
    queueCloudStateSave({ hiddenTeachers: state.hiddenTeachers }, { immediate: true });
    return;
  }
  try {
    localStorage.setItem(HIDDEN_TEACHERS_STORAGE_KEY, JSON.stringify(state.hiddenTeachers));
  } catch (error) {
    console.warn("无法保存排除老师名单到本地", error);
  }
}

function restorePersistedHiddenTeachers() {
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_TEACHERS_STORAGE_KEY) || "null");
    if (Array.isArray(saved)) state.hiddenTeachers = saved.filter((item) => cleanText(item));
  } catch (error) {
    console.warn("读取排除老师名单失败", error);
  }
}

function persistAdjustments() {
  const payload = { version: 1 };
  for (const kind of Object.keys(ADJUSTMENT_KINDS)) {
    payload[kind] = Object.fromEntries(
      Object.entries(state[kind])
        .map(([key, rows]) => [key, rows.filter((row) => cleanText(row.description) || cleanText(String(row.amount ?? "")))])
        .filter(([, rows]) => kind === "extraAdjustments" || rows.length > 0),
    );
  }
  if (state.cloudEnabled) {
    queueCloudStateSave({
      extraAdjustments: payload.extraAdjustments,
      netPayAdjustments: payload.netPayAdjustments,
      companyCostAdjustments: payload.companyCostAdjustments,
    });
    return;
  }
  try {
    localStorage.setItem(ADJUSTMENT_STORAGE_KEY, JSON.stringify(payload));
  } catch (error) {
    console.warn("无法把手填调整保存到浏览器", error);
  }
}

function restorePersistedAdjustments() {
  try {
    const saved = JSON.parse(localStorage.getItem(ADJUSTMENT_STORAGE_KEY) || "null");
    if (!saved || typeof saved !== "object") return;
    for (const kind of Object.keys(ADJUSTMENT_KINDS)) {
      if (saved[kind] && typeof saved[kind] === "object") state[kind] = saved[kind];
    }
  } catch (error) {
    console.warn("读取已保存的手填调整失败", error);
  }
}

function persistMasterData(key) {
  if (state.cloudEnabled) {
    const sourceField = `${key}Source`;
    queueCloudStateSave({
      [key]: state.master[key],
      [sourceField]: state.sources[key] || "云端已保存",
    }, { immediate: true });
    return;
  }
  try {
    const existing = JSON.parse(localStorage.getItem(MASTER_STORAGE_KEY) || "null");
    const sections = existing?.sections && typeof existing.sections === "object" ? existing.sections : {};
    sections[key] = state.master[key];
    localStorage.setItem(MASTER_STORAGE_KEY, JSON.stringify({
      version: 2,
      sections,
      teacherScoresByMonth: state.monthly.teacherScoresByMonth,
      teacherScoreSourcesByMonth: state.monthly.teacherScoreSourcesByMonth,
    }));
  } catch (error) {
    console.warn("无法保存主数据到浏览器", error);
  }
}

function persistMonthlyTeacherScores() {
  if (state.cloudEnabled) {
    queueCloudStateSave({
      teacherScoresByMonth: state.monthly.teacherScoresByMonth,
      teacherScoreSourcesByMonth: state.monthly.teacherScoreSourcesByMonth,
    }, { immediate: true });
    return;
  }
  try {
    const existing = JSON.parse(localStorage.getItem(MASTER_STORAGE_KEY) || "null");
    const sections = existing?.sections && typeof existing.sections === "object" ? existing.sections : {};
    localStorage.setItem(MASTER_STORAGE_KEY, JSON.stringify({
      version: 2,
      sections,
      teacherScoresByMonth: state.monthly.teacherScoresByMonth,
      teacherScoreSourcesByMonth: state.monthly.teacherScoreSourcesByMonth,
    }));
  } catch (error) {
    console.warn("无法保存当月老师评分到浏览器", error);
  }
}

function restorePersistedMasterData() {
  try {
    const saved = JSON.parse(localStorage.getItem(MASTER_STORAGE_KEY) || "null");
    if (!saved || typeof saved !== "object") return false;
    const sections = saved.sections && typeof saved.sections === "object" ? saved.sections : saved;
    const restoredKeys = [];
    if (Array.isArray(sections.baseSalaries)) {
      state.master.baseSalaries = sections.baseSalaries.filter((row) => !isDepartedTeacher(row?.teacher));
      restoredKeys.push("baseSalaries");
    }
    if (Array.isArray(sections.studentOwnership)) {
      state.master.studentOwnership = sections.studentOwnership;
      restoredKeys.push("studentOwnership");
    }
    if (sections.parameters && typeof sections.parameters === "object") {
      state.master.parameters = { ...DEFAULT_PAYROLL_PARAMETERS, ...sections.parameters };
      restoredKeys.push("parameters");
    }
    for (const key of restoredKeys) {
      state.sources[key] = "浏览器上次保存";
    }
    if (saved.teacherScoresByMonth && typeof saved.teacherScoresByMonth === "object") {
      state.monthly.teacherScoresByMonth = saved.teacherScoresByMonth;
    }
    if (saved.teacherScoreSourcesByMonth && typeof saved.teacherScoreSourcesByMonth === "object") {
      state.monthly.teacherScoreSourcesByMonth = saved.teacherScoreSourcesByMonth;
    }
    return restoredKeys.length > 0 || Object.keys(state.monthly.teacherScoresByMonth).length > 0;
  } catch (error) {
    console.warn("忽略损坏的浏览器主数据", error);
    return false;
  }
}

function parseParametersCsv(csvText) {
  const rows = parseCsv(csvText);
  const labelsByField = new Map(
    MASTER_CONFIG.parameters.fields.flatMap(([field, label]) => [[field, field], [label, field]]),
  );
  const parameters = {};
  for (const row of rows) {
    const rawName = cleanText(row["参数"] || row["字段"] || row["parameter"] || row["Parameter"]);
    const field = labelsByField.get(rawName);
    const value = parseNumber(row["值"] || row["数值"] || row["value"] || row["Value"]);
    if (field && value != null) parameters[field] = value;
  }
  return parameters;
}

function parseMasterCsv(key, csvText) {
  const options = { nameAliases: state.master.nameAliases };
  if (key === "baseSalaries") return parseBaseSalaryCsv(csvText, options);
  if (key === "studentOwnership") return parseStudentOwnershipCsv(csvText, options);
  if (key === "teacherScores") return parseTeacherScoresCsv(csvText, options);
  if (key === "parameters") return parseParametersCsv(csvText);
  throw new Error(`不支持的主数据类型：${key}`);
}

// ---------- 旧版配置迁移 / 备份导出导入 ----------

function exportConfigBackupJson() {
  const backup = {
    schema: "jingshi-teacher-income-backup-v1",
    exportedAt: new Date().toISOString(),
    baseSalaries: state.master.baseSalaries,
    studentOwnership: state.master.studentOwnership,
    parameters: state.master.parameters,
    teacherScoresByMonth: state.monthly.teacherScoresByMonth,
    teacherScoreSourcesByMonth: state.monthly.teacherScoreSourcesByMonth,
    extraAdjustments: state.extraAdjustments,
    netPayAdjustments: state.netPayAdjustments,
    companyCostAdjustments: state.companyCostAdjustments,
    lessonAdjustments: pruneLessonAdjustments(state.adjustments),
    hiddenTeachers: state.hiddenTeachers,
  };
  const dateTag = new Date().toISOString().slice(0, 10);
  downloadBlob(
    new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" }),
    `菁仕老师收入配置备份-${dateTag}.json`,
  );
}

async function importConfigBackupJson(file) {
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (error) {
    window.alert(`配置 JSON 解析失败：${error.message}`);
    return;
  }

  let candidate;
  try {
    // 纯函数构造独立候选补丁，在用户确认且云端保存成功前绝不修改内存 state
    candidate = buildConfigImportCandidate(data, state);
  } catch (error) {
    window.alert(`配置 JSON 校验失败：${error.message}`);
    return;
  }

  const { patch, importedParts } = candidate;
  if (!importedParts.length) {
    window.alert("没有在 JSON 里识别到可导入的配置字段。");
    return;
  }

  const confirmed = window.confirm(`即将导入以下配置并保存：\n- ${importedParts.join("\n- ")}\n\n确认导入吗？`);
  if (!confirmed) return;

  if (state.cloudEnabled) {
    try {
      await flushCloudSaves();
      setSyncStatus("saving", "正在导入配置到云端…");
      const res = await callPayrollApi({
        action: "save-state",
        patch,
        expectedVersion: state.stateVersion,
      });
      if (res.version) state.stateVersion = Number(res.version);
      setSyncStatus("saved", "云端已保存");
    } catch (error) {
      if (error.code === "STATE_CONFLICT") {
        state.stateConflict = true;
        setSyncStatus("conflict", "其他管理员已更新数据，请刷新后重试");
      } else {
        setSyncStatus("error", `配置导入云端失败：${error.message}`);
      }
      render();
      window.alert(`配置导入失败，原数据未变：${error.message}`);
      return;
    }
  }

  // 云端已确认落盘（或离线模式已确认）后，再应用到内存 state
  if (patch.baseSalaries) {
    state.master.baseSalaries = patch.baseSalaries;
    state.sources.baseSalaries = patch.baseSalariesSource;
  }
  if (patch.studentOwnership) {
    state.master.studentOwnership = patch.studentOwnership;
    state.sources.studentOwnership = patch.studentOwnershipSource;
  }
  if (patch.parameters) {
    state.master.parameters = patch.parameters;
    state.sources.parameters = patch.parametersSource;
  }
  if (patch.teacherScoresByMonth) {
    state.monthly.teacherScoresByMonth = patch.teacherScoresByMonth;
    state.monthly.teacherScoreSourcesByMonth = patch.teacherScoreSourcesByMonth || state.monthly.teacherScoreSourcesByMonth;
  }
  if (patch.extraAdjustments) state.extraAdjustments = patch.extraAdjustments;
  if (patch.netPayAdjustments) state.netPayAdjustments = patch.netPayAdjustments;
  if (patch.companyCostAdjustments) state.companyCostAdjustments = patch.companyCostAdjustments;
  if (patch.lessonAdjustments) state.adjustments = patch.lessonAdjustments;
  if (patch.hiddenTeachers) state.hiddenTeachers = patch.hiddenTeachers;

  if (!state.cloudEnabled) {
    persistMasterData("baseSalaries");
    persistMasterData("studentOwnership");
    persistMasterData("parameters");
    persistMonthlyTeacherScores();
    persistAdjustments();
    persistLessonAdjustments();
    persistHiddenTeachers();
  }

  render();
  window.alert(`已成功导入：${importedParts.join("、")}`);
}

// ---------- 文件载入、按需签名与强校验 ----------

function parseAndValidateSlotCsv(slot, csvText, fileName) {
  const checked = validateCsvContentForSlot(slot, csvText);

  if (slot === "lessonFee") {
    const parsed = buildDownstreamReport(csvText, fileName);
    if (!parsed.report || !parsed.report.months?.length || !parsed.lessonRows.length) {
      throw new Error("没有识别到有效工资月份或课时记录，请检查 CSV 内容");
    }
    return parsed;
  }
  if (slot === "taxSocial") {
    const rows = parseTaxSocialCsv(csvText);
    if (!rows.length) {
      throw new Error("没有识别到有效的五险+个税记录行，请检查姓名与金额列");
    }
    return { rows };
  }
  if (slot === "reimbursements") {
    const rows = parseReimbursementsCsv(csvText);
    return { rows, isEmptyValid: Boolean(checked.isEmptyValid) && rows.length === 0 };
  }
  if (slot === "teacherScores") {
    const rows = parseTeacherScoresCsv(csvText, { nameAliases: state.master.nameAliases });
    if (!rows.length) throw new Error("没有识别到有效评分行");
    if (!rows.some(hasCompleteTeacherScore)) throw new Error("没有识别到三项均为 1–5 的完整评分");
    return { rows };
  }
  throw new Error(`不支持的文件槽位：${slot}`);
}

function applyParsedLessonFee(parsed, csvText, fileName, meta = {}) {
  const { report, lessonRows, sharedLessons } = parsed;
  state.lessonReport = report;
  state.lessonRows = lessonRows;
  const months = report?.months || [];
  if (!state.month || !months.includes(state.month)) {
    state.month = report?.metadata?.defaultMonth || months.at(-1) || "";
  }
  state.sources.lessonFee = fileName;
  const unmatched = report?.qualityIssues.filter((issue) => issue.code === "evening_unmatched") || [];
  const warningParts = [];
  if (unmatched.length) {
    warningParts.push(`${unmatched.length} 行晚托出勤与值班未配对，请核对原表第 ${unmatched.slice(0, 6).map((i) => i.rawRow).join("、")} 行${unmatched.length > 6 ? "等" : ""}`);
  }
  if (sharedLessons) {
    warningParts.push("有合课的月份请上传完整课表 CSV，否则学生提成按份额算会偏少");
  }
  const warningText = warningParts.join("；");
  if (meta.storagePath) fileTextCache.set(meta.storagePath, csvText);
  state.savedFiles[fileRecordKey("lessonFee", "global")] = {
    slot: "lessonFee",
    scope: "global",
    fileName,
    storagePath: meta.storagePath || "",
    sizeBytes: meta.sizeBytes ?? new Blob([csvText]).size,
    rowCount: lessonRows.length,
    summary: warningText,
    uploadedBy: meta.uploadedBy || state.currentUser?.name || "",
    uploadedAt: meta.uploadedAt || new Date().toISOString(),
    downloadUrl: meta.downloadUrl || "",
    syncPending: Boolean(meta.syncPending),
    text: state.cloudEnabled ? undefined : csvText,
  };
  setFileLoadState("lessonFee", "global", "loaded");
  return { rowCount: lessonRows.length, summary: warningText };
}

function applyParsedMonthlySlot(slot, parsed, csvText, fileName, scope, meta = {}) {
  const rows = parsed.rows || [];
  if (slot === "taxSocial") {
    state.monthly.taxSocialByMonth[scope] = rows;
    state.sources.taxSocial = fileName;
  } else if (slot === "reimbursements") {
    state.monthly.reimbursementsByMonth[scope] = rows;
    state.sources.reimbursements = fileName;
  } else if (slot === "teacherScores") {
    state.monthly.teacherScoresByMonth[scope] = rows;
    state.monthly.teacherScoreSourcesByMonth[scope] = `${fileName} · ${state.cloudEnabled ? "云端保存" : "已保存"}`;
  }
  if (meta.storagePath) fileTextCache.set(meta.storagePath, csvText);
  state.savedFiles[fileRecordKey(slot, scope)] = {
    slot,
    scope,
    fileName,
    storagePath: meta.storagePath || "",
    sizeBytes: meta.sizeBytes ?? new Blob([csvText]).size,
    rowCount: rows.length,
    summary: "",
    uploadedBy: meta.uploadedBy || state.currentUser?.name || "",
    uploadedAt: meta.uploadedAt || new Date().toISOString(),
    downloadUrl: meta.downloadUrl || "",
    syncPending: Boolean(meta.syncPending),
    text: state.cloudEnabled ? undefined : csvText,
  };
  setFileLoadState(slot, scope, "loaded");
  return { rowCount: rows.length, summary: "" };
}

/** 获取指定已保存文件的文本：优先读会话缓存 -> 使用已有 URL -> 过期/缺失则按需重新签名一次 */
async function downloadSavedFileText(meta) {
  if (meta.storagePath && fileTextCache.has(meta.storagePath)) {
    return fileTextCache.get(meta.storagePath);
  }
  if (meta.text) return meta.text;

  const tryFetch = async (url) => {
    const text = await fetchCloudCsvText(url);
    if (meta.storagePath) fileTextCache.set(meta.storagePath, text);
    return text;
  };

  if (meta.downloadUrl) {
    try {
      return await tryFetch(meta.downloadUrl);
    } catch (error) {
      // 签名过期或 401/403：走下方重新签名重试
      if (!state.cloudEnabled) throw error;
    }
  }

  if (!state.cloudEnabled) {
    throw new Error("本地缓存缺失该文件内容，请重新上传");
  }

  const signedList = await signDownloadFromCloud([{ slot: meta.slot, scope: meta.scope }]);
  const entry = signedList[0];
  if (!entry?.exists || !entry.downloadUrl) {
    throw new Error("云端找不到该文件，可能已被移除，请刷新页面或重新上传");
  }
  meta.downloadUrl = entry.downloadUrl;
  if (entry.storagePath) meta.storagePath = entry.storagePath;
  return tryFetch(entry.downloadUrl);
}

/** 按需加载并解析当前月份所有已保存的月度文件（一次批签 + 代次校验防过期结果覆盖新文件） */
async function ensureMonthFilesLoaded(month, { forceReloadSlots = [] } = {}) {
  if (!month) return;
  const slots = ["taxSocial", "reimbursements", "teacherScores"];
  const pendingItems = [];

  for (const slot of slots) {
    const key = fileRecordKey(slot, month);
    const meta = state.savedFiles[key];
    if (!meta || meta.syncPending || state.uploadingSlots[slot]?.scope === month) continue;
    const loadState = fileLoadStateFor(slot, month);
    const force = forceReloadSlots.includes(slot);
    if (!force && loadState.status === "loaded") continue;
    const seq = bumpFileOpSeq(slot, month);
    pendingItems.push({ meta, seq, expectedStoragePath: meta.storagePath || "" });
    setFileLoadState(slot, month, "loading");
  }

  if (!pendingItems.length) return;
  render();

  if (state.cloudEnabled) {
    const needSign = pendingItems
      .map((item) => item.meta)
      .filter((m) => !(m.storagePath && fileTextCache.has(m.storagePath)) && !m.downloadUrl);
    if (needSign.length) {
      try {
        const signed = await signDownloadFromCloud(needSign.map((m) => ({ slot: m.slot, scope: m.scope })));
        for (const item of signed) {
          const meta = state.savedFiles[fileRecordKey(item.slot, item.scope)];
          if (meta && item.exists && item.downloadUrl && (!meta.storagePath || meta.storagePath === item.storagePath)) {
            meta.downloadUrl = item.downloadUrl;
            if (item.storagePath) meta.storagePath = item.storagePath;
          }
        }
      } catch (error) {
        for (const { meta, seq, expectedStoragePath } of pendingItems) {
          if (needSign.includes(meta) && isCurrentFileOp(meta.slot, meta.scope, seq, expectedStoragePath)) {
            setFileLoadState(meta.slot, meta.scope, "error", error.message || "获取下载链接失败");
          }
        }
        render();
        return;
      }
    }
  }

  await Promise.all(pendingItems.map(async ({ meta, seq, expectedStoragePath }) => {
    try {
      const text = await downloadSavedFileText(meta);
      // 丢弃过期异步返回：期间若文件已被替换或移除，绝不覆盖新状态
      if (!isCurrentFileOp(meta.slot, month, seq, expectedStoragePath)) return;
      const parsed = parseAndValidateSlotCsv(meta.slot, text, meta.fileName);
      if (
        meta.slot === "teacherScores"
        && Array.isArray(state.monthly.teacherScoresByMonth[month])
        && /网页端?修改$/.test(state.monthly.teacherScoreSourcesByMonth[month] || "")
      ) {
        setFileLoadState(meta.slot, month, "loaded");
        return;
      }
      applyParsedMonthlySlot(meta.slot, parsed, text, meta.fileName, month, meta);
    } catch (error) {
      if (!isCurrentFileOp(meta.slot, month, seq, expectedStoragePath)) return;
      console.error(`加载已保存文件 ${meta.slot}(${month}) 失败`, error);
      setFileLoadState(meta.slot, month, "error", error.message || "读取文件失败");
    }
  }));

  render();
}

async function loadSavedSlot(slot, scope) {
  if (state.uploadingSlots[slot]) return;
  if (slot === "lessonFee") {
    const meta = savedFileFor("lessonFee", "global");
    if (!meta || meta.syncPending) return;
    const seq = bumpFileOpSeq("lessonFee", "global");
    const expectedPath = meta.storagePath || "";
    setFileLoadState("lessonFee", "global", "loading");
    render();
    try {
      const text = await downloadSavedFileText(meta);
      if (!isCurrentFileOp("lessonFee", "global", seq, expectedPath)) return;
      const parsed = parseAndValidateSlotCsv("lessonFee", text, meta.fileName);
      applyParsedLessonFee(parsed, text, meta.fileName, meta);
      await ensureMonthFilesLoaded(state.month);
    } catch (error) {
      if (!isCurrentFileOp("lessonFee", "global", seq, expectedPath)) return;
      setFileLoadState("lessonFee", "global", "error", error.message || "读取失败");
    }
    render();
    return;
  }
  await ensureMonthFilesLoaded(scope, { forceReloadSlots: [slot] });
}

async function handleSlotFileUpload(slot, file) {
  if (!file) return;
  if (state.uploadingSlots[slot]) {
    window.alert(`${SLOT_CONFIG[slot].label}正在处理中，请稍候完成后再操作。`);
    return;
  }
  const scope = scopeForSlot(slot);
  if (slot !== "lessonFee" && !scope) {
    window.alert("请先上传课时费 CSV 并确定工资月份，再上传该月文件。");
    return;
  }

  state.uploadingSlots[slot] = { scope };
  try {
    await readAndSaveSlotFile(slot, scope, file);
  } finally {
    delete state.uploadingSlots[slot];
    render();
  }
}

async function readAndSaveSlotFile(slot, scope, file) {
  let csvText;
  try {
    csvText = await file.text();
  } catch (error) {
    window.alert(`读取文件失败：${error.message}`);
    return;
  }

  // 先做完整表头 + 内容校验，校验失败绝不改动当前状态和云端旧文件
  let parsed;
  try {
    parsed = parseAndValidateSlotCsv(slot, csvText, file.name);
  } catch (error) {
    window.alert(`${SLOT_CONFIG[slot].label}校验未通过，原数据未变：\n${error.message}`);
    return;
  }

  let allowEmpty = false;
  if (slot === "reimbursements" && parsed.isEmptyValid) {
    const ok = window.confirm("该补贴报销 CSV 仅包含表头、没有报销记录（全员按 0 处理）。确认用此空表替换吗？");
    if (!ok) return;
    allowEmpty = true;
  }

  // 记录替换前的云端文件，万一本次上传云端失败，用户可一键放弃替换并恢复原云端文件，保证云端与页面一致
  const prevSaved = savedFileFor(slot, scope);
  const previousCloudFile = prevSaved && !prevSaved.syncPending
    ? { ...prevSaved }
    : (prevSaved?.previousCloudFile ? { ...prevSaved.previousCloudFile } : null);

  bumpFileOpSeq(slot, scope);

  let parsedMeta;
  if (slot === "lessonFee") {
    parsedMeta = applyParsedLessonFee(parsed, csvText, file.name, { syncPending: state.cloudEnabled });
    const cur = state.savedFiles[fileRecordKey(slot, scope)];
    if (cur && previousCloudFile) cur.previousCloudFile = previousCloudFile;
    // 替换课时费 CSV 时保留 state.adjustments（已保存的乘数与单价不丢失）
    await ensureMonthFilesLoaded(state.month);
  } else {
    parsedMeta = applyParsedMonthlySlot(slot, parsed, csvText, file.name, scope, { syncPending: state.cloudEnabled });
    const cur = state.savedFiles[fileRecordKey(slot, scope)];
    if (cur && previousCloudFile) cur.previousCloudFile = previousCloudFile;
  }

  render();

  try {
    if (state.cloudEnabled) {
      if (slot === "teacherScores") await flushCloudSaves();
      setSyncStatus("saving", `正在上传「${file.name}」到云端…`);
      const commitResult = await uploadCsvToCloud({
        slot,
        scope,
        fileName: file.name,
        text: csvText,
        rowCount: parsedMeta.rowCount,
        summary: parsedMeta.summary,
        allowEmpty,
        parsedTeacherScores: slot === "teacherScores" ? parsed.rows : undefined,
        expectedVersion: slot === "teacherScores" ? state.stateVersion : undefined,
      });
      if (commitResult.stateVersion) {
        state.stateVersion = Number(commitResult.stateVersion);
      }
      if (commitResult.file?.storagePath) {
        fileTextCache.set(commitResult.file.storagePath, csvText);
      }
      state.savedFiles[fileRecordKey(slot, scope)] = {
        ...commitResult.file,
        syncPending: false,
      };
      setFileLoadState(slot, scope, "loaded");
      setSyncStatus("saved", "云端已保存");
    } else {
      await saveLocalCsvFile({
        slot,
        scope,
        fileName: file.name,
        sizeBytes: file.size || new Blob([csvText]).size,
        rowCount: parsedMeta.rowCount,
        summary: parsedMeta.summary,
        uploadedBy: "本机",
        uploadedAt: new Date().toISOString(),
        text: csvText,
      });
      if (slot === "teacherScores") persistMonthlyTeacherScores();
    }
  } catch (error) {
    console.error("持久化 CSV 文件失败", error);
    const cur = state.savedFiles[fileRecordKey(slot, scope)];
    if (!state.cloudEnabled) {
      if (cur) cur.localSaveFailed = true;
      window.alert(`文件仅在当前页面生效，未能保存到本机，请重新选择文件重试：${error.message}`);
      return;
    }
    if (cur) {
      cur.syncPending = true;
      cur.pendingText = csvText;
      cur.pendingAllowEmpty = allowEmpty;
      cur.pendingParsedScores = slot === "teacherScores" ? parsed.rows : undefined;
      if (previousCloudFile) cur.previousCloudFile = previousCloudFile;
    }
    if (error.code === "STATE_CONFLICT") {
      state.stateConflict = true;
      setSyncStatus("conflict", "其他管理员已更新数据，请刷新后重试");
    } else {
      setSyncStatus("error", `文件上传云端失败：${error.message}`);
    }
    window.alert(`文件仅在当前页面生效，尚未同步到云端：${error.message}`);
  }
}

async function retrySyncPendingFile(slot, scope) {
  if (state.uploadingSlots[slot]) return;
  const cur = savedFileFor(slot, scope);
  if (!cur?.syncPending || !cur.pendingText || !state.cloudEnabled) return;
  const opToken = { scope };
  state.uploadingSlots[slot] = opToken;
  render();
  try {
    if (slot === "teacherScores") await flushCloudSaves();
    setSyncStatus("saving", `正在重试上传「${cur.fileName}」…`);
    const commitResult = await uploadCsvToCloud({
      slot,
      scope,
      fileName: cur.fileName,
      text: cur.pendingText,
      rowCount: cur.rowCount,
      summary: cur.summary,
      allowEmpty: Boolean(cur.pendingAllowEmpty),
      parsedTeacherScores: cur.pendingParsedScores,
      expectedVersion: slot === "teacherScores" ? state.stateVersion : undefined,
    });
    if (commitResult.stateVersion) state.stateVersion = Number(commitResult.stateVersion);
    if (commitResult.file?.storagePath) fileTextCache.set(commitResult.file.storagePath, cur.pendingText);
    state.savedFiles[fileRecordKey(slot, scope)] = { ...commitResult.file, syncPending: false };
    setFileLoadState(slot, scope, "loaded");
    setSyncStatus("saved", "云端已保存");
  } catch (error) {
    if (error.code === "STATE_CONFLICT") {
      state.stateConflict = true;
      setSyncStatus("conflict", "其他管理员已更新数据，请刷新后重试");
    } else {
      setSyncStatus("error", `重试上传失败：${error.message}`);
    }
    window.alert(`重试上传云端失败：${error.message}`);
  } finally {
    if (state.uploadingSlots[slot] === opToken) delete state.uploadingSlots[slot];
    render();
  }
}

async function handleSlotFileRemove(slot) {
  if (state.uploadingSlots[slot]) return;
  const scope = scopeForSlot(slot);
  const existing = savedFileFor(slot, scope);
  if (!existing) return;

  // 若本次替换云端失败但原云端文件仍存在：明确「放弃本次替换并恢复原云端文件」，绝不制造云端与页面分歧
  if (state.cloudEnabled && existing.syncPending && existing.previousCloudFile) {
    const ok = window.confirm(`放弃未同步的「${existing.fileName}」，恢复为云端原文件「${existing.previousCloudFile.fileName}」吗？`);
    if (!ok) return;
    const prev = { ...existing.previousCloudFile, syncPending: false };
    state.savedFiles[fileRecordKey(slot, scope)] = prev;
    setFileLoadState(slot, scope, "idle");
    bumpFileOpSeq(slot, scope);
    await loadSavedSlot(slot, scope);
    return;
  }

  const confirmed = window.confirm(
    existing.syncPending
      ? `确定放弃尚未上传云端的「${existing.fileName}」吗？`
      : `确定移除已保存的「${existing.fileName}」吗？移除后下次进入不会自动载入该文件。`,
  );
  if (!confirmed) return;

  const opToken = { scope };
  bumpFileOpSeq(slot, scope);
  state.uploadingSlots[slot] = opToken;
  render();

  try {
    if (state.cloudEnabled && !existing.syncPending) {
      if (slot === "teacherScores") await flushCloudSaves();
      setSyncStatus("saving", "正在从云端移除文件…");
      const res = await callPayrollApi({
        action: "delete-file",
        slot,
        scope,
        expectedVersion: slot === "teacherScores" ? state.stateVersion : undefined,
      });
      if (res.stateVersion) state.stateVersion = Number(res.stateVersion);
      setSyncStatus("saved", "云端已保存");
    } else if (!state.cloudEnabled) {
      await deleteLocalCsvFile(slot, scope);
    }
  } catch (error) {
    if (error.code === "STATE_CONFLICT") {
      state.stateConflict = true;
      setSyncStatus("conflict", "其他管理员已更新数据，请刷新后重试");
    } else {
      setSyncStatus("error", `移除失败：${error.message}`);
    }
    window.alert(`移除文件失败：${error.message}`);
    return;
  } finally {
    if (state.uploadingSlots[slot] === opToken) delete state.uploadingSlots[slot];
  }

  if (existing.storagePath) fileTextCache.delete(existing.storagePath);
  delete state.savedFiles[fileRecordKey(slot, scope)];
  delete state.fileLoadStates[fileRecordKey(slot, scope)];
  if (slot === "lessonFee") {
    state.lessonReport = null;
    state.lessonRows = [];
    state.month = "";
    state.selectedTeacher = "";
    state.sources.lessonFee = "未上传";
  } else if (slot === "taxSocial") {
    delete state.monthly.taxSocialByMonth[scope];
    state.sources.taxSocial = "未上传";
  } else if (slot === "reimbursements") {
    delete state.monthly.reimbursementsByMonth[scope];
    state.sources.reimbursements = "未上传";
  } else if (slot === "teacherScores") {
    delete state.monthly.teacherScoresByMonth[scope];
    delete state.monthly.teacherScoreSourcesByMonth[scope];
    if (!state.cloudEnabled) persistMonthlyTeacherScores();
  }
  render();
}

// ---------- 页面渲染 ----------

function renderUploadCard(slot) {
  const cfg = SLOT_CONFIG[slot];
  const scope = scopeForSlot(slot);
  const saved = savedFileFor(slot, scope);
  const loadState = fileLoadStateFor(slot, scope);
  const isUploading = Boolean(state.uploadingSlots[slot]);
  const card = document.querySelector(`[data-upload-slot="${slot}"]`);
  const statusEl = cfg.statusEl();
  const badgeEl = cfg.badgeEl();
  const labelEl = document.querySelector(`[data-upload-label="${slot}"]`);
  const removeBtn = document.querySelector(`[data-remove-file="${slot}"]`);

  if (slot === "taxSocial" && els.taxSocialScopeTag) {
    els.taxSocialScopeTag.textContent = state.month ? `工资月份：${state.month}` : "按工资月份独立保存";
  }
  if (slot === "reimbursements" && els.reimbursementsScopeTag) {
    els.reimbursementsScopeTag.textContent = state.month ? `工资月份：${state.month}` : "按工资月份独立保存";
  }
  if (slot === "teacherScores" && els.teacherScoresScopeTag) {
    els.teacherScoresScopeTag.textContent = state.month ? `工资月份：${state.month}` : "按工资月份独立保存";
  }

  const hasMonthlyScoreEdited = slot === "teacherScores" && !saved && currentTeacherScores().length > 0;

  if (isUploading) {
    badgeEl.className = "badge warn";
    badgeEl.textContent = "保存中…";
  } else if (saved && loadState.status === "loading") {
    badgeEl.className = "badge warn";
    badgeEl.textContent = "加载中…";
  } else if (saved && loadState.status === "error") {
    badgeEl.className = "badge warn";
    badgeEl.textContent = "加载失败";
  } else if (saved?.localSaveFailed) {
    badgeEl.className = "badge warn";
    badgeEl.textContent = "本机保存失败，仅本页有效";
  } else if (saved && saved.syncPending) {
    badgeEl.className = "badge warn";
    badgeEl.textContent = "未同步云端";
  } else if (saved) {
    badgeEl.className = "badge info";
    badgeEl.textContent = state.cloudEnabled ? "已云端保存" : "已本机保存";
  } else if (hasMonthlyScoreEdited) {
    badgeEl.className = "badge info";
    badgeEl.textContent = "已维护";
  } else {
    badgeEl.className = "badge muted";
    badgeEl.textContent = "未上传";
  }

  const hasErr = Boolean(saved && (loadState.status === "error" || saved.syncPending));
  card?.classList.toggle("is-saved", Boolean((saved || hasMonthlyScoreEdited) && !hasErr));
  card?.classList.toggle("is-error", hasErr);
  if (labelEl) {
    labelEl.textContent = saved ? "替换文件" : "选择 CSV 文件";
  }
  if (removeBtn) {
    removeBtn.hidden = !saved;
    removeBtn.disabled = isUploading;
    removeBtn.textContent = saved?.syncPending && saved?.previousCloudFile
      ? "放弃替换并恢复原文件"
      : saved?.syncPending
        ? "放弃本次上传"
        : "移除";
  }

  if (saved) {
    const metaParts = [
      `${number(saved.rowCount)} ${slot === "lessonFee" ? "行" : "条"}`,
      formatFileSize(saved.sizeBytes),
      formatShortDateTime(saved.uploadedAt) ? `更新于 ${formatShortDateTime(saved.uploadedAt)}` : "",
      saved.uploadedBy ? `上传人：${saved.uploadedBy}` : "",
    ].filter(Boolean);

    const errorLine = loadState.status === "error"
      ? `<div class="file-warning-line">读取已保存文件失败（当前已禁止导出以防错算）：${escapeHtml(loadState.error)} <button type="button" class="button outline compact" data-reload-file="${escapeHtml(slot)}" data-reload-scope="${escapeHtml(scope)}">重新加载</button></div>`
      : saved.syncPending
        ? `<div class="file-warning-line">此文件仅在当前页面生效，尚未保存到云端。<button type="button" class="button outline compact" data-retry-upload="${escapeHtml(slot)}" data-retry-scope="${escapeHtml(scope)}">重试同步云端</button></div>`
        : "";

    statusEl.innerHTML = `
      <div class="file-saved-box">
        <div class="file-name-full" title="${escapeHtml(saved.fileName)}">${escapeHtml(saved.fileName)}</div>
        <div class="file-meta-line">${metaParts.map((part) => `<span>${escapeHtml(part)}</span>`).join("")}</div>
        ${saved.summary ? `<div class="file-warning-line">${escapeHtml(saved.summary)}</div>` : ""}
        ${errorLine}
      </div>
    `;
    statusEl.querySelector("[data-reload-file]")?.addEventListener("click", (event) => {
      const btn = event.currentTarget;
      void loadSavedSlot(btn.dataset.reloadFile, btn.dataset.reloadScope);
    });
    statusEl.querySelector("[data-retry-upload]")?.addEventListener("click", (event) => {
      const btn = event.currentTarget;
      void retrySyncPendingFile(btn.dataset.retryUpload, btn.dataset.retryScope);
    });
  } else if (hasMonthlyScoreEdited) {
    statusEl.innerHTML = `
      <div class="file-saved-box">
        <div class="file-name-full">${escapeHtml(`${state.month} · ${currentTeacherScoreSource()}`)}</div>
        <div class="file-meta-line"><span>${number(currentTeacherScores().length)} 位老师评分</span></div>
      </div>
    `;
  } else {
    const emptyText = slot === "teacherScores" && state.month
      ? `${state.month} 未上传当月老师评分，全职老师当前按最低系数计算。点击下方按钮上传或拖入 CSV。`
      : cfg.emptyHint;
    statusEl.innerHTML = `<p class="upload-empty-hint">${escapeHtml(emptyText)}</p>`;
  }
}

function renderUploadCards() {
  for (const slot of Object.keys(SLOT_CONFIG)) {
    renderUploadCard(slot);
  }
}

function renderMasterCards() {
  const cards = [
    ["baseSalaries", state.master.baseSalaries.length],
    ["studentOwnership", state.master.studentOwnership.length],
    ["teacherScores", currentTeacherScores().length],
    ["parameters", Object.keys(state.master.parameters).length],
  ];
  els.masterCards.innerHTML = cards.map(([key, count]) => `
    <button class="master-card" type="button" data-master="${escapeHtml(key)}">
      <span>${escapeHtml(MASTER_CONFIG[key].title)}</span>
      <strong>${number(count)} 条</strong>
      <em>${escapeHtml(key === "teacherScores" && state.month
        ? `${state.month} · ${currentTeacherScoreSource()}`
        : (key === "teacherScores" ? currentTeacherScoreSource() : (state.sources[key] || "项目默认")))}</em>
    </button>
  `).join("");
  els.masterCards.querySelectorAll("[data-master]").forEach((button) => {
    button.addEventListener("click", () => openMasterEditor(button.dataset.master));
  });
}

function renderSummary() {
  const rows = currentRows();
  const hiddenCount = currentHiddenRows().length;
  const totals = rows.reduce((acc, row) => ({
    personalTotalIncome: acc.personalTotalIncome + row.personalTotalIncome,
    companyTotalCost: acc.companyTotalCost + row.companyTotalCost,
    issueCount: acc.issueCount + row.issues.length,
  }), { personalTotalIncome: 0, companyTotalCost: 0, issueCount: 0 });
  els.totalIncome.textContent = money(totals.personalTotalIncome);
  els.totalCost.textContent = money(totals.companyTotalCost);
  els.teacherCount.textContent = number(rows.length);
  if (els.hiddenCountNote) {
    els.hiddenCountNote.textContent = hiddenCount > 0 ? `（已排除 ${number(hiddenCount)} 位）` : "";
  }
  els.issueCount.textContent = number(totals.issueCount);
  els.statusBadge.textContent = state.lessonReport
    ? `${state.month} · ${number(rows.length)} 位老师${hiddenCount > 0 ? `（已排除 ${hiddenCount}）` : ""}`
    : "等待课时费 CSV";
}

// 可搜索下拉（shadcn combobox）
const COMBOBOXES = [];
document.addEventListener("pointerdown", (event) => {
  for (const c of COMBOBOXES) if (!c.box.contains(event.target)) c.close();
});
document.addEventListener("focusin", (event) => {
  for (const c of COMBOBOXES) if (!c.box.contains(event.target)) c.close();
});

function setupCombobox(input, onSelect) {
  const box = input.closest(".combobox");
  const list = box.querySelector(".combo-list");
  const combo = { options: [], value: "", open: false, active: -1, filter: "", wasOpenOnPress: false };

  const labelOf = (value) => combo.options.find((o) => o.value === value)?.label || "";
  const filtered = () => {
    const query = combo.filter.trim().toLowerCase();
    if (!query) return combo.options;
    return combo.options.filter((o) =>
      o.label.toLowerCase().includes(query) || o.value.toLowerCase().includes(query));
  };
  const paint = () => {
    const rows = filtered();
    list.innerHTML = rows.length
      ? rows.map((o, i) => `<button type="button" class="combo-option${o.value === combo.value ? " selected" : ""}${i === combo.active ? " active" : ""}" data-value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</button>`).join("")
      : '<div class="combo-empty">没有匹配项</div>';
    list.querySelector(".combo-option.active")?.scrollIntoView({ block: "nearest" });
  };
  const close = (revert = true) => {
    if (!combo.open) return;
    combo.open = false;
    box.classList.remove("open");
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    if (revert) input.value = labelOf(combo.value);
  };
  const open = () => {
    if (input.disabled || combo.open) return;
    for (const c of COMBOBOXES) if (c.box !== box) c.close();
    combo.open = true;
    combo.active = -1;
    combo.filter = "";
    box.classList.add("open");
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    input.select();
    paint();
  };
  const choose = (value) => {
    close(false);
    input.value = labelOf(value);
    if (value !== combo.value) {
      combo.value = value;
      onSelect(value);
    }
  };

  COMBOBOXES.push({ box, close });

  input.addEventListener("pointerdown", () => {
    combo.wasOpenOnPress = combo.open;
  });
  input.addEventListener("focus", open);
  input.addEventListener("click", () => {
    if (combo.wasOpenOnPress) close();
    else open();
  });
  input.addEventListener("input", () => {
    if (!combo.open) open();
    combo.filter = input.value;
    combo.active = combo.filter.trim() ? 0 : -1;
    paint();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!combo.open) open();
      const count = filtered().length;
      if (!count) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      combo.active = (combo.active + step + count) % count;
      paint();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const rows = filtered();
      const pick = rows[combo.active] || rows[0];
      if (pick) choose(pick.value);
    } else if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  });
  list.addEventListener("pointerdown", (event) => {
    const option = event.target.closest("[data-value]");
    if (option) {
      event.preventDefault();
      choose(option.dataset.value);
    }
  });

  input._combo = {
    set(options, value, { disabled = false, placeholder = "" } = {}) {
      combo.options = options;
      combo.value = value;
      input.disabled = disabled;
      if (placeholder) input.placeholder = placeholder;
      if (combo.open) paint();
      else input.value = labelOf(value);
    },
  };
  return input._combo;
}

function renderMonthSelect() {
  const months = state.lessonReport?.months || [];
  els.monthSelect._combo.set(
    months.map((month) => ({ value: month, label: month })),
    state.month,
    { disabled: !months.length, placeholder: months.length ? "搜索月份" : "未上传课时费" },
  );
}

function renderTeacherSelect() {
  const rows = currentRows();
  if (!state.selectedTeacher || !rows.some((row) => row.teacher === state.selectedTeacher)) {
    state.selectedTeacher = rows[0]?.teacher || "";
  }
  const currentIndex = rows.findIndex((row) => row.teacher === state.selectedTeacher);
  els.teacherSelect._combo.set(
    rows.map((row, index) => ({
      value: row.teacher,
      label: `${index + 1}. ${row.teacher} · ${money(row.personalTotalIncome)}`,
    })),
    state.selectedTeacher,
    {
      disabled: !rows.length,
      placeholder: rows.length ? "搜索老师" : (allCurrentMonthRows().length ? "所有老师均已排除" : "未选择老师"),
    },
  );

  els.prevTeacherButton.disabled = currentIndex <= 0;
  els.nextTeacherButton.disabled = currentIndex < 0 || currentIndex >= rows.length - 1;
  els.teacherPositionBadge.textContent = rows.length ? `${currentIndex + 1}/${rows.length}` : "0/0";
  els.hideCurrentTeacherButton.disabled = !rows.length;

  document.querySelectorAll("[data-sort-mode]").forEach((button) => {
    button.classList.toggle("active", button.dataset.sortMode === state.sortMode);
  });

  const totalHidden = state.hiddenTeachers.length;
  const monthHidden = currentHiddenRows().length;
  els.manageHiddenButton.textContent = totalHidden > 0
    ? `已排除 ${monthHidden > 0 ? monthHidden : totalHidden} 位`
    : "排除配置";
}

function renderOutputControls() {
  const rows = currentRows();
  const hasRows = rows.length > 0;
  const blockingIssues = blockingFileIssuesForCurrentMonth();
  const blocked = blockingIssues.length > 0 || state.stateConflict || state.excelExporting;
  const existingExport = state.month ? state.feishuExports[state.month] : null;
  const monthOpenCheck = canCreateFeishuDocClient(state.month, state.shanghaiMonth);
  const isExportingThisMonth = state.feishuExportingMonth === state.month && Boolean(state.month);

  els.exportSelectedButton.disabled = !hasRows || blocked || Boolean(state.feishuExportingMonth);
  els.exportAllButton.disabled = !hasRows || blocked || Boolean(state.feishuExportingMonth);

  const canExportFeishu =
    hasRows
    && !blocked
    && state.cloudEnabled
    && !state.feishuExportingMonth
    && (Boolean(existingExport) || monthOpenCheck.ok);

  els.exportFeishuButton.disabled = !canExportFeishu;
  if (isExportingThisMonth) {
    els.exportFeishuButton.textContent = "正在同步飞书表格…";
  } else if (state.feishuExportingMonth) {
    els.exportFeishuButton.textContent = `正在导出 ${state.feishuExportingMonth}…`;
  } else if (existingExport) {
    els.exportFeishuButton.textContent = "更新本月飞书表格";
  } else {
    els.exportFeishuButton.textContent = "导出到飞书表格";
  }

  renderFeishuExportBar(existingExport, monthOpenCheck, hasRows, blockingIssues);
}

function renderFeishuExportBar(existingExport, monthOpenCheck, hasRows, blockingIssues) {
  if (!state.month) {
    els.feishuExportBar.hidden = true;
    return;
  }
  els.feishuExportBar.hidden = false;
  els.feishuExportBar.className = "feishu-export-bar";

  if (state.stateConflict) {
    els.feishuExportBar.classList.add("is-error");
    els.feishuExportBar.innerHTML = `
      <div class="feishu-bar-info">
        <span class="badge warn">数据版本冲突</span>
        <span>其他管理员刚刚更新了云端数据，为防止覆盖或导出旧数据，请先刷新页面同步最新版本。</span>
      </div>
      <div class="feishu-bar-actions">
        <button id="reloadAfterConflictButton" type="button" class="button primary compact">刷新加载最新数据</button>
      </div>
    `;
    document.getElementById("reloadAfterConflictButton")?.addEventListener("click", () => window.location.reload());
    return;
  }

  if (blockingIssues.length > 0) {
    const isError = blockingIssues.some((i) => i.kind === "error");
    els.feishuExportBar.classList.add(isError ? "is-error" : "is-warn");
    els.feishuExportBar.innerHTML = `
      <div class="feishu-bar-info">
        <span class="badge warn">${isError ? "文件加载异常 · 已暂停导出" : "正在加载本月文件"}</span>
        <span>${escapeHtml(blockingIssues.map((i) => i.message).join("；"))}</span>
      </div>
    `;
    return;
  }

  const monthError = state.feishuErrorsByMonth[state.month];
  if (monthError) {
    els.feishuExportBar.classList.add("is-error");
    // 只有明确为 SPREADSHEET_NOT_FOUND（1310214 / 1310249）才允许重建；1310213 权限不足绝不重建
    const isNotFound = monthError.code === "SPREADSHEET_NOT_FOUND";
    els.feishuExportBar.innerHTML = `
      <div class="feishu-bar-info">
        <span class="badge warn">${monthError.code === "SPREADSHEET_FORBIDDEN" ? "飞书权限不足" : "飞书导出失败"}</span>
        <span>${escapeHtml(monthError.message)}</span>
      </div>
      <div class="feishu-bar-actions">
        ${isNotFound ? '<button id="recreateFeishuButton" type="button" class="button primary compact">重新创建本月飞书表格</button>' : ""}
        <button id="dismissFeishuErrorButton" type="button" class="button ghost compact">关闭提示</button>
      </div>
    `;
    document.getElementById("recreateFeishuButton")?.addEventListener("click", () => {
      void exportToFeishu({ recreate: true });
    });
    document.getElementById("dismissFeishuErrorButton")?.addEventListener("click", () => {
      delete state.feishuErrorsByMonth[state.month];
      renderOutputControls();
    });
    return;
  }

  if (!state.cloudEnabled) {
    els.feishuExportBar.classList.add("is-warn");
    els.feishuExportBar.innerHTML = `
      <div class="feishu-bar-info">
        <span class="badge muted">本地离线模式</span>
        <span class="feishu-bar-meta">当前为本地离线调试模式，飞书表格导出需要在腾讯云线上环境登录后使用；本地可使用右侧 Excel 下载。</span>
      </div>
    `;
    return;
  }

  if (existingExport) {
    const warnings = state.feishuWarningsByMonth[state.month] || [];
    const failedLast = existingExport.status === "failed";
    els.feishuExportBar.classList.add(failedLast ? "is-warn" : "is-ready");
    const hiddenNote = existingExport.hiddenCount > 0 ? `（已排除 ${existingExport.hiddenCount} 位）` : "";
    const meta = [
      `含 ${existingExport.teacherCount} 位老师${hiddenNote}`,
      formatShortDateTime(existingExport.exportedAt) ? `更新于 ${formatShortDateTime(existingExport.exportedAt)}` : "",
      existingExport.exportedBy ? `操作人：${existingExport.exportedBy}` : "",
    ].filter(Boolean).join(" · ");
    const warnHtml = warnings.length
      ? `<div class="file-warning-line">提示：${escapeHtml(warnings.join("；"))}</div>`
      : failedLast && existingExport.lastError
        ? `<div class="file-warning-line">上次更新未完成（原文档链接已保留，可点「更新本月飞书表格」重试）：${escapeHtml(existingExport.lastError)}</div>`
        : "";
    els.feishuExportBar.innerHTML = `
      <div class="feishu-bar-info">
        <span class="badge ${failedLast ? "warn" : "info"}">${failedLast ? "上次更新异常" : "飞书表格已同步"}</span>
        <strong>${escapeHtml(existingExport.title)}</strong>
        <span class="feishu-bar-meta">${escapeHtml(meta)} · 再次点击「更新本月飞书表格」将原地覆盖此文档，链接不变</span>
        ${warnHtml}
      </div>
      <div class="feishu-bar-actions">
        <a class="button outline compact" href="${escapeHtml(existingExport.url)}" target="_blank" rel="noopener noreferrer">打开飞书表格</a>
        <button id="copyFeishuUrlButton" type="button" class="button ghost compact">复制链接</button>
      </div>
    `;
    document.getElementById("copyFeishuUrlButton")?.addEventListener("click", async (event) => {
      const btn = event.currentTarget;
      try {
        await navigator.clipboard.writeText(existingExport.url);
        btn.textContent = "已复制";
        setTimeout(() => { btn.textContent = "复制链接"; }, 1800);
      } catch {
        window.prompt("复制飞书表格链接：", existingExport.url);
      }
    });
    return;
  }

  if (!monthOpenCheck.ok) {
    els.feishuExportBar.classList.add("is-warn");
    els.feishuExportBar.innerHTML = `
      <div class="feishu-bar-info">
        <span class="badge warn">未到导出日期</span>
        <span>${escapeHtml(monthOpenCheck.reason)}</span>
      </div>
    `;
    return;
  }

  els.feishuExportBar.innerHTML = `
    <div class="feishu-bar-info">
      <span class="badge muted">本月尚未导出</span>
      <span class="feishu-bar-meta">${hasRows
        ? `点击「导出到飞书表格」将创建《菁仕老师收入汇总-${escapeHtml(state.month)}》，后续修改可原地覆盖更新，链接不变。`
        : "当前月份没有可导出的老师（请检查是否全部被排除）。"}</span>
    </div>
  `;
}

function ledgerItem(kind, label, amount, source, formula = "") {
  return `
    <div class="ledger-row ${kind}">
      <div>
        <strong>${escapeHtml(label)}</strong>
        <span>${escapeHtml(source)}</span>
        ${formula ? `<em>${escapeHtml(formula)}</em>` : ""}
      </div>
      <b>${kind === "minus" ? "-" : kind === "total" ? "=" : "+"} ${money(amount)}</b>
    </div>
  `;
}

function feedbackDescription(row) {
  const extra = row.feedbackExtraRate ? ` · 额外 +${percent(row.feedbackExtraRate)}` : "";
  if (row.feedbackType === "part_time") return `兼职课时系数${extra}`;
  if (row.feedbackMissingScore) return `缺少当月评分，按全职 0 项前 50% 计算${extra}`;
  const labels = (row.qualifiedMetricKeys || []).map((metric) => FEEDBACK_METRIC_LABELS[metric]);
  return (labels.length ? `全职前 50%：${labels.join("、")}` : "全职 0 项前 50%") + extra;
}

function scoreLegendHtml(ranking) {
  return `<div class="score-ranking-legend">
    <strong>${escapeHtml(state.month || "未选择月份")} 当月排名</strong>
    <span><i></i>蓝色高亮 = 该项进入前 50%</span>
    <span>参与排名 ${number(ranking.eligibleCount)} 人 · 名义前 50% ${number(ranking.winnerCount)} 人</span>
    <span>分界线：学习提升 ${scoreNumber(ranking.metrics.learning.cutoff)} · 责任心 ${scoreNumber(ranking.metrics.responsibility.cutoff)} · 个人魅力 ${scoreNumber(ranking.metrics.charisma.cutoff)}</span>
  </div>`;
}

function top50Text(row) {
  if (!row) return "—";
  if (!row.eligible) return row.rankingNote || "不参与排名";
  return row.qualifiedMetricKeys.length
    ? row.qualifiedMetricKeys.map((metric) => FEEDBACK_METRIC_LABELS[metric]).join("、")
    : "0 项";
}

function scoreEditorModel(scores) {
  const ranking = buildFeedbackRanking(state.master.baseSalaries, scores, state.master.nameAliases);
  const rates = buildFeedbackRates(
    state.master.baseSalaries,
    scores,
    { ...DEFAULT_PAYROLL_PARAMETERS, ...state.master.parameters },
    state.master.nameAliases,
  );
  const teachers = ranking.teachers.map((row) => ({ ...row, totalRate: rates.get(row.key)?.rate }));
  return { ranking, teachers, byTeacher: new Map(teachers.map((row) => [row.teacher, row])) };
}

function readEditorRows(key) {
  const config = MASTER_CONFIG[key];
  const rows = [];
  for (const input of els.drawerBody.querySelectorAll("input[data-field]")) {
    const rowIndex = Number(input.dataset.row);
    const field = input.dataset.field;
    const type = config.fields.find(([name]) => name === field)?.[2];
    if (!rows[rowIndex]) rows[rowIndex] = {};
    const rawValue = input.value.trim();
    if (field === "extraRate") {
      rows[rowIndex].extraRate = Number(rawValue || 0) / 100;
      continue;
    }
    rows[rowIndex][field] = type === "number"
      ? (key === "teacherScores" && rawValue === "" ? null : Number(rawValue || 0))
      : rawValue;
  }
  return rows;
}

function teacherScoresFromEditorRows(rows) {
  return rows
    .filter((row) => row?.teacher)
    .map((row) => ({
      teacher: row.teacher,
      metrics: {
        learning: row.learning,
        responsibility: row.responsibility,
        charisma: row.charisma,
      },
      extraRate: Number.isFinite(row.extraRate) ? row.extraRate : 0,
    }));
}

function refreshScorePreview() {
  const { ranking, byTeacher } = scoreEditorModel(teacherScoresFromEditorRows(readEditorRows("teacherScores")));
  const legend = els.drawerBody.querySelector(".score-ranking-legend");
  if (legend) legend.outerHTML = scoreLegendHtml(ranking);
  els.drawerBody.querySelectorAll("tbody tr").forEach((tr) => {
    const row = byTeacher.get(tr.querySelector('[data-field="teacher"]')?.value.trim());
    tr.querySelectorAll("input[data-field]").forEach((input) => {
      const field = input.dataset.field;
      if (FEEDBACK_METRIC_LABELS[field]) {
        input.closest("td").classList.toggle("score-top50", Boolean(row?.qualifiedMetricKeys.includes(field)));
      }
    });
    tr.querySelector('[data-preview="average"]').innerHTML = `<strong>${scoreNumber(row?.average)}</strong>`;
    tr.querySelector('[data-preview="totalRate"]').innerHTML = `<strong>${row?.totalRate == null ? "—" : percent(row.totalRate)}</strong>`;
    tr.querySelector('[data-preview="top50"]').textContent = top50Text(row);
  });
}

function scorePreviewCells(rowIndex, row) {
  return `<td class="numeric" data-preview="average"><strong>${scoreNumber(row?.average)}</strong></td>`
    + extraRateCell(rowIndex, row?.extraRate)
    + `<td class="numeric" data-preview="totalRate"><strong>${row?.totalRate == null ? "—" : percent(row.totalRate)}</strong></td>`
    + `<td data-preview="top50">${escapeHtml(top50Text(row))}</td>`;
}

function extraRateCell(rowIndex, extraRate) {
  const value = extraRate ? Math.round(extraRate * 10000) / 100 : "";
  return `<td class="numeric"><input class="extra-rate-input" data-row="${rowIndex}" data-field="extraRate" type="number" step="0.5" min="0" placeholder="0" title="额外课时系数（百分点），如知识竞赛奖励 10 / 5 / 2.5" value="${value}" /></td>`;
}

function lessonMultiplierDetails(adjustment, row) {
  const automatic = cleanText(adjustment.multiplier) === "";
  return {
    automatic,
    value: effectiveLessonMultiplier(adjustment.multiplier, row.feedbackRate),
    reason: automatic ? `自动读取课时系数 ${percent(row.feedbackRate)}` : adjustment.multiplierReason,
  };
}

function adjustmentKey(month, teacher) {
  return JSON.stringify([month, teacher]);
}

function adjustmentRows(kind, month, teacher) {
  return kind === "extraAdjustments"
    ? recurringAdjustmentRows(state[kind], month, teacher)
    : state[kind][adjustmentKey(month, teacher)] || [];
}

function renderAdjustmentEditor(kind, row, total) {
  const config = ADJUSTMENT_KINDS[kind];
  const rows = adjustmentRows(kind, state.month, row.teacher);
  const savePlace = state.cloudEnabled ? "云端自动保存" : "本机浏览器自动保存";
  return `
    <section class="extra-adjustment-section" data-adjustment-kind="${kind}">
      <div class="lesson-section-head">
        <div>
          <h3>${escapeHtml(config.title)}</h3>
          <p>${escapeHtml(config.hint)} 填写内容会${savePlace}。</p>
        </div>
        <button class="button outline compact" type="button" data-adjust-add>添加项目</button>
      </div>
      <div class="extra-adjustment-list">
        ${rows.length ? rows.map((entry, index) => `
          <div class="extra-adjustment-row">
            <label>
              <span>项目说明</span>
              <input type="text" value="${escapeHtml(entry.description)}" placeholder="${escapeHtml(config.placeholder)}" data-adjust-description="${index}" />
            </label>
            <label>
              <span>调整金额（元）</span>
              <input class="number-input" type="number" step="0.01" value="${escapeHtml(entry.amount)}" placeholder="增加填正数，减少填负数" data-adjust-amount="${index}" />
            </label>
            <button class="button danger compact" type="button" data-adjust-delete="${index}">删除</button>
          </div>
        `).join("") : '<div class="empty-state small">暂无项目</div>'}
      </div>
      <div class="extra-adjustment-total">
        <span>${escapeHtml(config.totalLabel)}</span>
        <strong>${money(total)}</strong>
      </div>
    </section>
  `;
}

function bindAdjustmentEditors(row) {
  els.ledgerPanel.querySelectorAll("[data-adjustment-kind]").forEach((section) => {
    const kind = section.dataset.adjustmentKind;
    const rows = adjustmentRows(kind, state.month, row.teacher).map((entry) => ({ ...entry }));
    const save = () => {
      state[kind][adjustmentKey(state.month, row.teacher)] = rows;
      persistAdjustments();
    };
    section.querySelector("[data-adjust-add]")?.addEventListener("click", () => {
      rows.push({ description: "", amount: "" });
      state[kind][adjustmentKey(state.month, row.teacher)] = rows;
      render();
    });
    section.querySelectorAll("[data-adjust-description]").forEach((input) => {
      input.addEventListener("change", () => {
        rows[Number(input.dataset.adjustDescription)].description = input.value;
        save();
      });
    });
    section.querySelectorAll("[data-adjust-amount]").forEach((input) => {
      input.addEventListener("change", () => {
        rows[Number(input.dataset.adjustAmount)].amount = input.value;
        save();
        render();
      });
    });
    section.querySelectorAll("[data-adjust-delete]").forEach((button) => {
      button.addEventListener("click", () => {
        rows.splice(Number(button.dataset.adjustDelete), 1);
        save();
        render();
      });
    });
  });
}

function renderCommissionRows(row) {
  if (!row.commissionRows.length) return '<div class="empty-state small">没有提成明细</div>';
  return `
    <div class="mini-table">
      ${row.commissionRows.map((entry) => `
        <div>
          <span>${escapeHtml(entry.type === "owner" ? "归属提成" : "服务奖金")}</span>
          <strong>${escapeHtml(entry.student)}</strong>
          <em>${entry.studentFee < 0 ? `${money(entry.studentFee)} 按 ¥0.00 计提` : money(entry.studentFee)} × ${percent(entry.rate)} = ${money(entry.amount)}</em>
        </div>
      `).join("")}
    </div>
  `;
}

function renderLessonDetails(row) {
  const result = state.lessonReport?.views?.teacher?.[state.month]?.[row.teacher];
  if (result?.groups?.length) {
    return `
      <section class="lesson-section">
        <div class="lesson-section-head">
          <div>
            <h3>课时费明细</h3>
            <p>${escapeHtml(state.month)} · ${number(result.totals.lessons)} 课 · 原始课时费 ${money(result.totals.amount)} · 实际金额 = 调整后总金额 × 乘数（手改乘数与单价自动保存，重传 CSV 不丢失）</p>
          </div>
          <span class="badge">${number(result.groups.length)} 个分组</span>
        </div>
        <div class="lesson-table-wrap">
          <table class="lesson-table">
            <thead>
              <tr>
                <th>学生</th>
                <th>课程类型</th>
                <th>授课类型</th>
                <th>取消/上课状态</th>
                <th class="numeric">总时长（h）</th>
                <th class="numeric">取消时长（h）</th>
                <th class="numeric">课程单价（¥）</th>
                <th class="numeric">乘数</th>
                <th>乘数原因</th>
                <th class="numeric">总金额（¥）</th>
                <th class="numeric">实际金额（¥）</th>
                <th>原始数据</th>
              </tr>
            </thead>
            <tbody>
              ${result.groups.map((group, index) => {
                const { adjustment } = readGroupAdjustment(state.month, row.teacher, group);
                const records = groupRecords(group);
                const defaultPrice = defaultGroupUnitPrice(group, records);
                const displayUnitPrice = adjustment.unitPrice !== "" ? adjustment.unitPrice : defaultPrice;
                const unitPriceEdited = adjustment.unitPrice !== "" && adjustment.unitPrice !== defaultPrice;
                const multiplier = lessonMultiplierDetails(adjustment, row);
                const adjustedAmount = adjustedGroupAmount(group, records, adjustment.unitPrice, row.teacher);
                const actual = actualLessonAmount(adjustedAmount, multiplier.value);
                const giftBadge = group.isGift ? ' <span class="badge info">赠课</span>' : "";
                const statusText = group.statusLabel ?? group.cancellationStatus;
                const unknownRateBadge = groupHasUnknownRate(records) ? ` <span class="badge warn">${UNKNOWN_RATE_NOTE}</span>` : "";
                const mismatchBadge = groupHasAmountMismatch(records) ? ` <span class="badge warn">${AMOUNT_MISMATCH_NOTE}</span>` : "";
                return `
                  <tr>
                    <td><strong>${escapeHtml(group.counterparty || "—")}</strong>${giftBadge}</td>
                    <td>${escapeHtml(group.courseType)}</td>
                    <td>${escapeHtml(group.teachingType)}</td>
                    <td><span class="badge">${escapeHtml(statusText)}</span>${unknownRateBadge}${mismatchBadge}</td>
                    <td class="numeric">${number(group.duration)}</td>
                    <td class="numeric">${number(group.cancelledDuration)}</td>
                    <td class="numeric"><input class="table-input number-input${unitPriceEdited ? " is-custom" : ""}" type="number" min="0" step="0.01" value="${escapeHtml(displayUnitPrice)}" placeholder="${escapeHtml(group.unitPriceLabel)}" data-lesson-unit-price="${index}" ${group.evening ? 'readonly title="晚托班按个人值班时长计费，请在课表修正起止时间"' : 'title="修改后自动保存；清空可恢复读取 CSV 单价"'} /></td>
                    <td class="numeric"><input class="table-input number-input${!multiplier.automatic ? " is-custom" : ""}" type="number" min="0" step="0.01" value="${escapeHtml(multiplier.value)}" title="默认自动读取当月课时系数；输入数值可永久覆盖并保存，清空后恢复自动" data-lesson-multiplier="${index}" /></td>
                    <td><input class="table-input reason-input${!multiplier.automatic ? " is-custom" : ""}" type="text" value="${escapeHtml(multiplier.reason)}" ${multiplier.automatic ? "readonly" : ""} data-lesson-multiplier-reason="${index}" /></td>
                    <td class="numeric"><strong>${number(adjustedAmount)}</strong></td>
                    <td class="numeric"><strong>${number(actual)}</strong></td>
                    <td>${group.rawRows?.length ? `${group.rawRows.length} 行明细` : "—"}</td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  const rows = downstreamRowsWithKeys(state.month, row.teacher);
  if (!rows.length) return '<section class="lesson-section"><div class="empty-state small">没有可罗列的课时明细</div></section>';
  return `
    <section class="lesson-section">
      <div class="lesson-section-head">
        <div>
          <h3>课时费明细</h3>
          <p>${escapeHtml(state.month)} · 来自下游课时费 CSV · 实际金额 = 调整后总金额 × 乘数（手改乘数与单价自动保存，重传 CSV 不丢失）</p>
        </div>
      </div>
      <div class="lesson-table-wrap">
        <table class="lesson-table compact">
          <thead>
            <tr>
              <th>学生</th>
              <th class="numeric">时长（h）</th>
              <th class="numeric">课程单价（¥）</th>
              <th class="numeric">乘数</th>
              <th>乘数原因</th>
              <th class="numeric">总金额（¥）</th>
              <th class="numeric">实际金额（¥）</th>
              <th>来源</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(({ entry, key }, index) => {
              const adjustment = readLessonAdjustment(key);
              const defaultPrice = defaultLessonRowUnitPrice(entry);
              const displayUnitPrice = adjustment.unitPrice !== "" ? adjustment.unitPrice : defaultPrice;
              const unitPriceEdited = adjustment.unitPrice !== "" && adjustment.unitPrice !== defaultPrice;
              const multiplier = lessonMultiplierDetails(adjustment, row);
              const adjustedAmount = adjustedLessonRowAmount(entry, adjustment.unitPrice);
              const actual = actualLessonAmount(adjustedAmount, multiplier.value);
              return `
                <tr>
                  <td><strong>${escapeHtml(entry.evening ? "—" : entry.student || "未填写学生")}</strong></td>
                  <td class="numeric">${number(entry.duration)}</td>
                  <td class="numeric"><input class="table-input number-input${unitPriceEdited ? " is-custom" : ""}" type="number" min="0" step="0.01" value="${escapeHtml(displayUnitPrice)}" data-row-unit-price="${index}" ${entry.evening ? "readonly" : ""} /></td>
                  <td class="numeric"><input class="table-input number-input${!multiplier.automatic ? " is-custom" : ""}" type="number" min="0" step="0.01" value="${escapeHtml(multiplier.value)}" title="默认自动读取当月课时系数；输入数值可永久覆盖并保存，清空后恢复自动" data-row-multiplier="${index}" /></td>
                  <td><input class="table-input reason-input${!multiplier.automatic ? " is-custom" : ""}" type="text" value="${escapeHtml(multiplier.reason)}" ${multiplier.automatic ? "readonly" : ""} data-row-multiplier-reason="${index}" /></td>
                  <td class="numeric"><strong>${number(adjustedAmount)}</strong></td>
                  <td class="numeric"><strong>${number(actual)}</strong></td>
                  <td>${escapeHtml(cleanText(entry.source?.课程类型 || entry.source?.授课类型 || "汇总行"))}${lessonRowRateNote(entry) ? ` <span class="badge warn">${lessonRowRateNote(entry)}</span>` : ""}</td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function bindLessonInputs(row) {
  const result = state.lessonReport?.views?.teacher?.[state.month]?.[row.teacher];
  if (result?.groups?.length) {
    els.ledgerPanel.querySelectorAll("[data-lesson-unit-price]").forEach((input) => {
      input.addEventListener("change", () => {
        const group = result.groups[Number(input.dataset.lessonUnitPrice)];
        const key = lessonAdjustmentKey(state.month, row.teacher, group);
        const legacy = group.isGift ? "" : legacyLessonGroupKey(state.month, row.teacher, group);
        const defaultPrice = defaultGroupUnitPrice(group, groupRecords(group));
        const nextVal = cleanText(input.value);
        writeLessonAdjustment(key, { unitPrice: nextVal === defaultPrice ? "" : nextVal }, legacy);
        render();
      });
    });
    els.ledgerPanel.querySelectorAll("[data-lesson-multiplier]").forEach((input) => {
      input.addEventListener("change", () => {
        const group = result.groups[Number(input.dataset.lessonMultiplier)];
        const key = lessonAdjustmentKey(state.month, row.teacher, group);
        const legacy = group.isGift ? "" : legacyLessonGroupKey(state.month, row.teacher, group);
        const nextVal = cleanText(input.value);
        writeLessonAdjustment(key, nextVal === "" ? { multiplier: "", multiplierReason: "" } : { multiplier: nextVal }, legacy);
        render();
      });
    });
    els.ledgerPanel.querySelectorAll("[data-lesson-multiplier-reason]").forEach((input) => {
      input.addEventListener("change", () => {
        const group = result.groups[Number(input.dataset.lessonMultiplierReason)];
        const key = lessonAdjustmentKey(state.month, row.teacher, group);
        const legacy = group.isGift ? "" : legacyLessonGroupKey(state.month, row.teacher, group);
        writeLessonAdjustment(key, { multiplierReason: input.value }, legacy);
      });
    });
  } else {
    const rows = downstreamRowsWithKeys(state.month, row.teacher);
    els.ledgerPanel.querySelectorAll("[data-row-unit-price]").forEach((input) => {
      input.addEventListener("change", () => {
        const { entry, key } = rows[Number(input.dataset.rowUnitPrice)];
        const defaultPrice = defaultLessonRowUnitPrice(entry);
        const nextVal = cleanText(input.value);
        writeLessonAdjustment(key, { unitPrice: nextVal === defaultPrice ? "" : nextVal });
        render();
      });
    });
    els.ledgerPanel.querySelectorAll("[data-row-multiplier]").forEach((input) => {
      input.addEventListener("change", () => {
        const { key } = rows[Number(input.dataset.rowMultiplier)];
        const nextVal = cleanText(input.value);
        writeLessonAdjustment(key, nextVal === "" ? { multiplier: "", multiplierReason: "" } : { multiplier: nextVal });
        render();
      });
    });
    els.ledgerPanel.querySelectorAll("[data-row-multiplier-reason]").forEach((input) => {
      input.addEventListener("change", () => {
        const { key } = rows[Number(input.dataset.rowMultiplierReason)];
        writeLessonAdjustment(key, { multiplierReason: input.value });
      });
    });
  }

  bindAdjustmentEditors(row);
}

function renderLedger() {
  const row = currentRow();
  if (!row) {
    const allCount = allCurrentMonthRows().length;
    els.ledgerPanel.innerHTML = allCount > 0
      ? '<div class="empty-state">当前月份的所有老师均已被排除，点击上方「已排除」按钮可恢复显示。</div>'
      : '<div class="empty-state">上传课时费 CSV 后，选择老师查看收入来源、扣减和合计。</div>';
    return;
  }
  state.selectedTeacher = row.teacher;
  const bonusBeforeDeduction = round(row.lessonBonus + row.ownerCommission + row.serviceCommission + row.managementFee);
  els.ledgerPanel.innerHTML = `
    <div class="ledger-head">
      <div>
        <p class="eyebrow">Income Detail</p>
        <h2>${escapeHtml(row.teacher)}</h2>
        <p>${escapeHtml(row.employmentType)} · 课时系数 ${percent(row.feedbackRate)} · ${escapeHtml(feedbackDescription(row))}</p>
      </div>
      <div class="headline-total">
        <span>实发工资</span>
        <strong>${money(row.personalTotalIncome)}</strong>
      </div>
    </div>

    ${renderLessonDetails(row)}

    ${renderAdjustmentEditor("extraAdjustments", row, row.extraAdjustmentTotal)}

    <section class="ledger">
      <h3>Bonus 计算</h3>
      ${ledgerItem(row.feedbackMissingScore ? "warning" : "plus", "课时反馈奖金", row.lessonBonus, "课时奖金小计 + 额外收入与扣款", `${money(row.lessonBaseBonus)} + ${money(row.extraAdjustmentTotal)} · 课时系数 ${percent(row.feedbackRate)} 已由每节课乘数体现 · ${feedbackDescription(row)}`)}
      ${ledgerItem("plus", "学员介绍提成", row.ownerCommission, "来源：学生归属服务表 + 学生当月学费", `学生学费 × ${percent(state.master.parameters.ownerCommissionRate)}`)}
      ${ledgerItem("plus", "服务/管理奖金", row.serviceCommission, "来源：学生归属服务表 + 学生当月学费", `学生学费 × ${percent(state.master.parameters.serviceCommissionRate)}`)}
      ${ledgerItem("plus", "管理费", row.managementFee, "来源：老师基础薪水表", "计入 Bonus，和其他奖金一起抵扣基础薪水")}
      ${ledgerItem("subtotal", "Bonus 扣减前小计", bonusBeforeDeduction, "课时反馈奖金 + 介绍提成 + 服务奖金 + 管理费")}
      ${ledgerItem("minus", "基础薪水扣减", row.baseSalaryDeduction, "来源：老师基础薪水表 + 参数", `${money(row.baseSalary)} × ${number(state.master.parameters.baseSalaryDeductionMultiplier)}`)}
      ${ledgerItem("total", "Bonus 公式结果", row.bonusSalary, "Bonus 扣减前小计 - 基础薪水扣减")}
    </section>

    <section class="ledger">
      <h3>实发工资</h3>
      ${ledgerItem("plus", "基础薪水", row.baseSalary, "来源：老师基础薪水表")}
      ${ledgerItem("minus", "房租扣除", row.rentDeduction, "来源：老师基础薪水表")}
      ${ledgerItem(row.bonusSalary < 0 ? "warning" : "plus", "实际计入 Bonus", row.appliedBonusSalary, "来源：上方 Bonus 公式结果", row.bonusSalary < 0 ? `${money(row.bonusSalary)} 按 ¥0.00 计入实发工资` : "")}
      ${ledgerItem("plus", "补贴报销", row.reimbursement, "来源：补贴报销 CSV")}
      ${ledgerItem("plus", "交通报销", row.transportReimbursement, "来源：老师基础薪水表")}
      ${ledgerItem("minus", "个人五险", row.personalSocialInsurance, "来源：五险 + 个税 CSV")}
      ${ledgerItem("minus", "个税", row.tax, "来源：五险 + 个税 CSV")}
      ${ledgerItem(row.netPayAdjustmentTotal < 0 ? "minus" : "plus", "实发工资调整", Math.abs(row.netPayAdjustmentTotal), "来源：下方手填项目")}
      ${ledgerItem("total", "实发工资", row.personalTotalIncome, "基础薪水 - 房租扣除 + 实际计入 Bonus + 补贴报销 + 交通报销 - 个人五险 - 个税 + 实发工资调整")}
    </section>

    ${renderAdjustmentEditor("netPayAdjustments", row, row.netPayAdjustmentTotal)}

    <section class="ledger">
      <h3>公司成本</h3>
      ${ledgerItem("plus", "基础薪水", row.baseSalary, "来源：老师基础薪水表")}
      ${ledgerItem("minus", "房租扣除", row.rentDeduction, "来源：老师基础薪水表")}
      ${ledgerItem(row.bonusSalary < 0 ? "warning" : "plus", "实际计入 Bonus", row.appliedBonusSalary, "来源：上方 Bonus 公式结果", row.bonusSalary < 0 ? `${money(row.bonusSalary)} 按 ¥0.00 计入公司成本` : "")}
      ${ledgerItem("plus", "补贴报销", row.reimbursement, "来源：补贴报销 CSV")}
      ${ledgerItem("plus", "交通报销", row.transportReimbursement, "来源：老师基础薪水表")}
      ${ledgerItem("plus", "公司五险", row.companySocialInsurance, "来源：五险 + 个税 CSV")}
      ${ledgerItem(row.companyCostAdjustmentTotal < 0 ? "minus" : "plus", "公司成本调整", Math.abs(row.companyCostAdjustmentTotal), "来源：下方手填项目")}
      ${ledgerItem("total", "公司总成本", row.companyTotalCost, "基础薪水 - 房租扣除 + 实际计入 Bonus + 补贴报销 + 交通报销 + 公司五险 + 公司成本调整")}
    </section>

    ${renderAdjustmentEditor("companyCostAdjustments", row, row.companyCostAdjustmentTotal)}

    <section class="source-panel">
      <h3>提成来源明细</h3>
      ${renderCommissionRows(row)}
    </section>

    <section class="source-panel">
      <h3>数据提醒</h3>
      ${row.issues.length ? row.issues.map((issue) => `<span class="badge warn">${escapeHtml(issue.label)}</span>`).join(" ") : '<span class="badge">数据完整</span>'}
    </section>
  `;
  bindLessonInputs(row);
}

// ---------- 导出模型（飞书表格与 Excel 共用，均排除已隐藏老师） ----------

function payrollSummaryRow(row) {
  return [
    row.teacher,
    row.employmentType,
    row.baseSalary,
    row.managementFee,
    row.rentDeduction,
    row.lessonFee,
    row.feedbackRate,
    (row.qualifiedMetricKeys || []).map((metric) => FEEDBACK_METRIC_LABELS[metric]).join("、") || "0 项",
    feedbackDescription(row),
    row.lessonBaseBonus,
    row.extraAdjustmentTotal,
    row.lessonBonus,
    row.ownerCommission,
    row.serviceCommission,
    row.baseSalaryDeduction,
    row.bonusSalary,
    row.appliedBonusSalary,
    row.reimbursement,
    row.transportReimbursement,
    row.personalSocialInsurance,
    row.tax,
    row.netPayAdjustmentTotal,
    row.personalTotalIncome,
    row.companySocialInsurance,
    row.companyCostAdjustmentTotal,
    row.companyTotalCost,
    row.issues.map((issue) => issue.label).join("；"),
  ];
}

const SUMMARY_HEADERS = [
  "老师",
  "雇佣属性",
  "基础薪水",
  "管理费",
  "房租扣除",
  "月度课时费",
  "课时系数",
  "前 50% 项目",
  "评分说明",
  "课时奖金小计",
  "额外收入与扣款",
  "课时反馈奖金",
  "学员介绍提成",
  "服务/管理奖金",
  "基础薪水扣减",
  "Bonus 公式结果",
  "实际计入 Bonus",
  "补贴报销",
  "交通报销",
  "个人五险",
  "个税",
  "实发工资调整",
  "实发工资",
  "公司五险",
  "公司成本调整",
  "公司总成本",
  "数据提醒",
];

function teacherExportModel(row, month) {
  const result = state.lessonReport?.views?.teacher?.[month]?.[row.teacher];
  const lessonRows = result?.groups?.length
    ? result.groups.map((group) => {
      const { adjustment } = readGroupAdjustment(month, row.teacher, group);
      const records = groupRecords(group);
      const multiplier = lessonMultiplierDetails(adjustment, row);
      const effectivePrice = adjustment.unitPrice !== "" ? adjustment.unitPrice : defaultGroupUnitPrice(group, records);
      const adjustedAmount = adjustedGroupAmount(group, records, adjustment.unitPrice, row.teacher);
      return [
        group.counterparty,
        group.courseType,
        group.teachingType,
        group.statusLabel ?? group.cancellationStatus,
        group.duration,
        parseNumber(effectivePrice) ?? "",
        multiplier.value,
        multiplier.reason,
        adjustedAmount,
        actualLessonAmount(adjustedAmount, multiplier.value),
        group.rawRows?.join(" ") || "",
      ];
    })
    : downstreamRowsWithKeys(month, row.teacher).map(({ entry, key }) => {
      const adjustment = readLessonAdjustment(key);
      const multiplier = lessonMultiplierDetails(adjustment, row);
      const effectivePrice = adjustment.unitPrice !== "" ? adjustment.unitPrice : defaultLessonRowUnitPrice(entry);
      const adjustedAmount = adjustedLessonRowAmount(entry, adjustment.unitPrice);
      return [
        entry.student,
        cleanText(entry.source?.课程类型 || ""),
        cleanText(entry.source?.授课类型 || ""),
        cleanText(entry.source?.["取消/上课状态"] || entry.source?.临时取消 || ""),
        entry.duration,
        parseNumber(effectivePrice) ?? "",
        multiplier.value,
        multiplier.reason,
        adjustedAmount,
        actualLessonAmount(adjustedAmount, multiplier.value),
        entry.sourceIndex,
      ];
    });

  const bonusBeforeDeduction = round(row.lessonBonus + row.ownerCommission + row.serviceCommission + row.managementFee);
  const adjustmentLines = (entries, source) =>
    entries.map((entry) => [entry.amount < 0 ? "减项" : "加项", entry.description || "未填写说明", source, "", entry.amount]);
  return {
    teacher: row.teacher,
    employmentType: row.employmentType,
    personalTotalIncome: row.personalTotalIncome,
    companyTotalCost: row.companyTotalCost,
    financialHeaders: ["类型", "项目", "来源", "公式/说明", "金额"],
    financialRows: [
      [row.feedbackMissingScore ? "提醒" : "小计", "课时奖金小计", "课时明细实际金额合计", `课时系数 ${row.feedbackRate} 已由每节课乘数体现 · ${feedbackDescription(row)}`, row.lessonBaseBonus],
      ...row.extraAdjustments.map((entry) => [entry.amount < 0 ? "减项" : "加项", entry.description || "未填写说明", "额外收入与扣款", "", entry.amount]),
      ["合计", "课时反馈奖金", "课时奖金小计 + 额外收入与扣款", `${row.lessonBaseBonus} + ${row.extraAdjustmentTotal}`, row.lessonBonus],
      ["加项", "学员介绍提成", "学生归属服务表", `学生学费 × ${state.master.parameters.ownerCommissionRate}`, row.ownerCommission],
      ["加项", "服务/管理奖金", "学生归属服务表", `学生学费 × ${state.master.parameters.serviceCommissionRate}`, row.serviceCommission],
      ["加项", "管理费", "老师基础薪水表", "计入 Bonus", row.managementFee],
      ["小计", "Bonus 扣减前小计", "课时反馈奖金 + 介绍提成 + 服务奖金 + 管理费", "", bonusBeforeDeduction],
      ["减项", "基础薪水扣减", "老师基础薪水表 + 参数", `${row.baseSalary} × ${state.master.parameters.baseSalaryDeductionMultiplier}`, row.baseSalaryDeduction],
      ["合计", "Bonus 公式结果", "", "", row.bonusSalary],
      [row.bonusSalary < 0 ? "调整" : "加项", "实际计入 Bonus", "Bonus 公式结果", row.bonusSalary < 0 ? `${row.bonusSalary} 按 0 计入` : "", row.appliedBonusSalary],
      ["加项", "基础薪水", "老师基础薪水表", "", row.baseSalary],
      ["减项", "房租扣除", "老师基础薪水表", "", row.rentDeduction],
      ["加项", "补贴报销", "补贴报销 CSV", "", row.reimbursement],
      ["加项", "交通报销", "老师基础薪水表", "", row.transportReimbursement],
      ["减项", "个人五险", "五险 + 个税 CSV", "", row.personalSocialInsurance],
      ["减项", "个税", "五险 + 个税 CSV", "", row.tax],
      ...adjustmentLines(row.netPayAdjustments, "实发工资调整"),
      ["合计", "实发工资", "基础薪水 - 房租扣除 + 实际计入 Bonus + 补贴报销 + 交通报销 - 个人五险 - 个税 + 实发工资调整", "", row.personalTotalIncome],
      ["加项", "公司五险", "五险 + 个税 CSV", "", row.companySocialInsurance],
      ...adjustmentLines(row.companyCostAdjustments, "公司成本调整"),
      ["合计", "公司总成本", "基础薪水 - 房租扣除 + 实际计入 Bonus + 补贴报销 + 交通报销 + 公司五险 + 公司成本调整", "", row.companyTotalCost],
    ],
    lessonHeaders: [
      "学生",
      "课程类型",
      "授课类型",
      "状态",
      "时长（h）",
      "单价",
      "乘数",
      "乘数原因",
      "总金额",
      "实际金额",
      "原始行",
    ],
    lessonRows,
    lessonCurrencyColumns: [6, 9, 10],
    extraHeaders: ["项目说明", "调整金额（元）"],
    extraRows: [
      ...row.extraAdjustments.map((entry) => [entry.description || "未填写说明", entry.amount]),
      ["合计", row.extraAdjustmentTotal],
    ],
    extraCurrencyColumns: [2],
    commissionHeaders: ["提成类型", "学生", "来源学生", "计提基数", "比例", "金额"],
    commissionRows: row.commissionRows.map((entry) => [
      entry.type === "owner" ? "归属提成" : "服务奖金",
      entry.student,
      entry.sourceStudent,
      entry.commissionBase,
      entry.rate,
      entry.amount,
    ]),
  };
}

function buildExportModel(rows, month = state.month) {
  return {
    month,
    summaryHeaders: SUMMARY_HEADERS,
    summaryRows: rows.map(payrollSummaryRow),
    summaryCurrencyColumns: [3, 4, 5, 6, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
    summaryRateColumns: [7],
    teachers: rows.map((row) => teacherExportModel(row, month)),
  };
}

async function exportToFeishu({ recreate = false } = {}) {
  const targetMonth = state.month;
  if (!targetMonth || !state.cloudEnabled || state.feishuExportingMonth || state.excelExporting) return;

  // 在任何 await 之前立刻加导出锁，防止双击或等待期间重入
  state.feishuExportingMonth = targetMonth;
  delete state.feishuErrorsByMonth[targetMonth];
  delete state.feishuWarningsByMonth[targetMonth];
  renderOutputControls();

  try {
    const guard = await runSafeExportGuard({
      targetMonth,
      getCurrentMonth: () => state.month,
      hasConflict: () => state.stateConflict,
      getBlockingIssues: (m) => blockingFileIssuesForMonth(m),
      flushSaves: flushCloudSaves,
      buildSnapshot: (m) => {
        const { visibleRows, hiddenRows } = rowsForMonth(m);
        return { rows: visibleRows, hiddenCount: hiddenRows.length };
      },
    });
    if (!guard.ok) {
      state.feishuErrorsByMonth[targetMonth] = { message: guard.reason, code: guard.code };
      return;
    }

    const model = buildExportModel(guard.snapshot.rows, targetMonth);
    const result = await callPayrollApi({
      action: "export-feishu",
      month: targetMonth,
      model,
      hiddenCount: guard.snapshot.hiddenCount,
      recreate,
    });
    const recordMonth = result.exportRecord?.month || targetMonth;
    if (result.exportRecord) {
      state.feishuExports[recordMonth] = result.exportRecord;
    }
    if (Array.isArray(result.warnings) && result.warnings.length) {
      state.feishuWarningsByMonth[recordMonth] = result.warnings;
    }
  } catch (error) {
    console.error("导出飞书表格失败", error);
    state.feishuErrorsByMonth[targetMonth] = {
      message: error.message || "导出飞书表格失败，请稍后重试",
      code: error.code || "EXPORT_FAILED",
    };
  } finally {
    state.feishuExportingMonth = "";
    renderOutputControls();
  }
}

async function downloadIncomeWorkbook(rows, filename, month = state.month) {
  await buildIncomeWorkbook(window.writeXlsxFile, buildExportModel(rows, month)).toFile(filename);
}

async function exportAllTeachers() {
  const targetMonth = state.month;
  if (!targetMonth || state.excelExporting || state.feishuExportingMonth) return;
  state.excelExporting = true;
  renderOutputControls();
  try {
    const guard = await runSafeExportGuard({
      targetMonth,
      getCurrentMonth: () => state.month,
      hasConflict: () => state.stateConflict,
      getBlockingIssues: (m) => blockingFileIssuesForMonth(m),
      flushSaves: flushCloudSaves,
      buildSnapshot: (m) => {
        const { visibleRows } = rowsForMonth(m);
        return { rows: visibleRows };
      },
    });
    if (!guard.ok) {
      window.alert(guard.reason);
      return;
    }
    await downloadIncomeWorkbook(guard.snapshot.rows, `老师收入汇总-${targetMonth}.xlsx`, targetMonth);
  } finally {
    state.excelExporting = false;
    renderOutputControls();
  }
}

async function exportSelectedTeacher() {
  const targetMonth = state.month;
  const targetTeacher = state.selectedTeacher;
  if (!targetMonth || state.excelExporting || state.feishuExportingMonth) return;
  state.excelExporting = true;
  renderOutputControls();
  try {
    const guard = await runSafeExportGuard({
      targetMonth,
      getCurrentMonth: () => state.month,
      hasConflict: () => state.stateConflict,
      getBlockingIssues: (m) => blockingFileIssuesForMonth(m),
      flushSaves: flushCloudSaves,
      buildSnapshot: (m) => {
        const { visibleRows } = rowsForMonth(m);
        const row = visibleRows.find((r) => r.teacher === targetTeacher) || visibleRows[0];
        return { rows: row ? [row] : [] };
      },
    });
    if (!guard.ok) {
      window.alert(guard.reason);
      return;
    }
    const row = guard.snapshot.rows[0];
    await downloadIncomeWorkbook([row], `${row.teacher}-${targetMonth}-收入详情.xlsx`, targetMonth);
  } finally {
    state.excelExporting = false;
    renderOutputControls();
  }
}

// ---------- 排除老师管理抽屉 ----------

function setTeacherHidden(teacher, hide) {
  const beforeRows = currentRows();
  const prevIndex = beforeRows.findIndex((row) => row.teacher === teacher);
  state.hiddenTeachers = toggleHiddenTeacher(state.hiddenTeachers, teacher, hide, state.master.nameAliases);
  persistHiddenTeachers();

  if (hide && state.selectedTeacher === teacher) {
    const nextRows = currentRows();
    state.selectedTeacher = nextRows[Math.min(prevIndex, nextRows.length - 1)]?.teacher || "";
  }
  render();
  if (state.hiddenDrawerOpen) renderHiddenDrawerBody();
}

function openHiddenDrawer() {
  state.hiddenDrawerOpen = true;
  state.hiddenSearch = "";
  state.hiddenFilter = "all";
  els.hiddenSearchInput.value = "";
  renderHiddenDrawerBody();
  els.drawerBackdrop.classList.add("open");
  els.hiddenDrawer.classList.add("open");
  els.hiddenDrawer.setAttribute("aria-hidden", "false");
}

function closeHiddenDrawer() {
  state.hiddenDrawerOpen = false;
  els.hiddenDrawer.classList.remove("open");
  els.hiddenDrawer.setAttribute("aria-hidden", "true");
  if (!state.editingMaster) els.drawerBackdrop.classList.remove("open");
}

function renderHiddenDrawerBody() {
  const monthRows = allCurrentMonthRows();
  const monthByKey = new Map(monthRows.map((row) => [teacherKey(row.teacher), row]));
  const combined = new Map();

  for (const row of monthRows) {
    const key = teacherKey(row.teacher);
    combined.set(key, {
      teacher: row.teacher,
      employmentType: row.employmentType,
      personalTotalIncome: row.personalTotalIncome,
      inCurrentMonth: true,
      hidden: isTeacherHidden(row.teacher, state.hiddenTeachers, state.master.nameAliases),
    });
  }
  for (const base of state.master.baseSalaries) {
    const key = teacherKey(base.teacher);
    if (!key || combined.has(key)) continue;
    combined.set(key, {
      teacher: base.teacher,
      employmentType: base.employmentType || "—",
      personalTotalIncome: null,
      inCurrentMonth: false,
      hidden: isTeacherHidden(base.teacher, state.hiddenTeachers, state.master.nameAliases),
    });
  }
  for (const name of state.hiddenTeachers) {
    const key = teacherKey(name);
    if (!key || combined.has(key)) continue;
    const monthRow = monthByKey.get(key);
    combined.set(key, {
      teacher: monthRow?.teacher || name,
      employmentType: monthRow?.employmentType || "历史记录",
      personalTotalIncome: monthRow?.personalTotalIncome ?? null,
      inCurrentMonth: Boolean(monthRow),
      hidden: true,
    });
  }

  document.querySelectorAll("[data-hidden-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.hiddenFilter === state.hiddenFilter);
  });

  const query = state.hiddenSearch.trim().toLowerCase();
  const items = [...combined.values()]
    .sort((a, b) => Number(b.hidden) - Number(a.hidden) || a.teacher.localeCompare(b.teacher, "zh-CN-u-co-pinyin"))
    .filter((item) => {
      if (state.hiddenFilter === "hidden" && !item.hidden) return false;
      if (state.hiddenFilter === "visible" && item.hidden) return false;
      if (query && !item.teacher.toLowerCase().includes(query)) return false;
      return true;
    });

  if (!items.length) {
    els.hiddenDrawerBody.innerHTML = '<div class="empty-state small">没有匹配的老师</div>';
    return;
  }

  els.hiddenDrawerBody.innerHTML = `
    <div class="hidden-teacher-list">
      ${items.map((item) => `
        <div class="hidden-teacher-item${item.hidden ? " is-hidden" : ""}">
          <div class="hidden-teacher-info">
            <strong>${escapeHtml(item.teacher)}</strong>
            <span>${escapeHtml(item.employmentType)}${item.inCurrentMonth ? ` · 本月实发 ${money(item.personalTotalIncome)}` : " · 本月无课表记录"}</span>
          </div>
          <div class="hidden-teacher-actions">
            <span class="badge ${item.hidden ? "muted" : "info"}">${item.hidden ? "已排除" : "参与导出"}</span>
            <button type="button" class="button ${item.hidden ? "outline" : "ghost"} compact" data-toggle-hide="${escapeHtml(item.teacher)}" data-next-hide="${item.hidden ? "0" : "1"}">
              ${item.hidden ? "恢复显示" : "排除"}
            </button>
          </div>
        </div>
      `).join("")}
    </div>
  `;

  els.hiddenDrawerBody.querySelectorAll("[data-toggle-hide]").forEach((button) => {
    button.addEventListener("click", () => {
      setTeacherHidden(button.dataset.toggleHide, button.dataset.nextHide === "1");
    });
  });
}

// ---------- 主数据编辑抽屉 ----------

function emptyMasterRow(key) {
  const config = MASTER_CONFIG[key];
  return Object.fromEntries(config.fields.map(([field]) => [field, ""]));
}

function deleteEditorRow(button) {
  button.closest("tr")?.remove();
  state.editorDirty = true;
  els.drawerBody.querySelectorAll("tbody tr").forEach((row, rowIndex) => {
    row.querySelectorAll("[data-row]").forEach((input) => {
      input.dataset.row = String(rowIndex);
    });
  });
  if (state.editingMaster === "teacherScores") refreshScorePreview();
}

function deleteCell() {
  return '<td class="editor-action"><button class="button danger compact" type="button" data-delete-row>删除</button></td>';
}

function addMasterRow() {
  const key = state.editingMaster;
  if (!key || key === "parameters") return;
  const tbody = els.drawerBody.querySelector("tbody");
  if (!tbody) return;
  const config = MASTER_CONFIG[key];
  const rowIndex = tbody.querySelectorAll("tr").length;
  const row = emptyMasterRow(key);
  const tr = document.createElement("tr");
  tr.innerHTML = config.fields.map(([field,, type]) => `
    <td>
      <input data-row="${rowIndex}" data-field="${escapeHtml(field)}" type="${type === "number" ? "number" : "text"}" step="0.001" ${key === "teacherScores" && type === "number" ? 'min="1" max="5"' : ""} value="${escapeHtml(row[field] ?? "")}" />
    </td>
  `).join("")
    + (key === "teacherScores" ? scorePreviewCells(rowIndex, null) : "")
    + deleteCell();
  tbody.appendChild(tr);
  tr.querySelector("[data-delete-row]")?.addEventListener("click", (event) => deleteEditorRow(event.currentTarget));
  tr.querySelector("input")?.focus();
}

function openMasterEditor(key) {
  if (state.hiddenDrawerOpen) closeHiddenDrawer();
  state.editingMaster = key;
  const config = MASTER_CONFIG[key];
  els.drawerTitle.textContent = key === "teacherScores" && state.month
    ? `${state.month} · ${config.title}`
    : config.title;
  els.drawerSubtitle.textContent = config.subtitle;
  els.addMasterRowButton.disabled = key === "parameters";
  els.uploadMasterButton.disabled = false;

  const scoreModel = key === "teacherScores" ? scoreEditorModel(currentTeacherScores()) : null;
  const rows = key === "parameters"
    ? [state.master.parameters]
    : key === "teacherScores"
      ? scoreModel.teachers.map((row) => ({ ...row, ...(row.metrics || {}) }))
      : state.master[key];

  const scoreLegend = scoreModel ? scoreLegendHtml(scoreModel.ranking) : "";
  const extraHeaders = key === "teacherScores" ? "<th>三项均分</th><th>额外课时系数 (%)</th><th>总课时系数</th><th>前 50% 项</th>" : "";
  const actionHeader = key === "parameters" ? "" : "<th>操作</th>";

  els.drawerBody.innerHTML = `
    ${scoreLegend}
    <div class="editor-table-wrap">
      <table class="editor-table">
        <thead>
          <tr>${config.fields.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join("")}${extraHeaders}${actionHeader}</tr>
        </thead>
        <tbody>
          ${rows.map((row, rowIndex) => `
            <tr>
              ${config.fields.map(([field,, type]) => `
                <td class="${key === "teacherScores" && row.qualifiedMetricKeys?.includes(field) ? "score-top50" : ""}">
                  <input data-row="${rowIndex}" data-field="${escapeHtml(field)}" type="${type === "number" ? "number" : "text"}" step="0.001" ${key === "teacherScores" && type === "number" ? 'min="1" max="5"' : ""} value="${escapeHtml(row[field] ?? "")}" />
                </td>
              `).join("")}
              ${key === "teacherScores" ? scorePreviewCells(rowIndex, row) : ""}
              ${key === "parameters" ? "" : deleteCell()}
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
  els.drawerBody.querySelectorAll("[data-delete-row]").forEach((button) => {
    button.addEventListener("click", (event) => deleteEditorRow(event.currentTarget));
  });
  state.editorDirty = false;
  els.drawerBackdrop.classList.add("open");
  els.masterDrawer.classList.add("open");
  els.masterDrawer.setAttribute("aria-hidden", "false");
}

function saveMasterEditor() {
  const key = state.editingMaster;
  if (!key) return;
  const rows = readEditorRows(key);
  if (key === "parameters") {
    state.master.parameters = { ...state.master.parameters, ...rows[0] };
  } else if (key === "teacherScores") {
    if (!state.month) {
      window.alert("请先选择工资月份，再编辑当月评分。");
      return;
    }
    state.monthly.teacherScoresByMonth[state.month] = teacherScoresFromEditorRows(rows);
    state.monthly.teacherScoreSourcesByMonth[state.month] = state.cloudEnabled ? "云端网页修改" : "网页端修改";
    persistMonthlyTeacherScores();
  } else {
    state.master[key] = rows.filter((row) => Object.values(row).some((value) => cleanText(value)));
  }
  if (key !== "teacherScores") {
    state.sources[key] = state.cloudEnabled ? "云端网页修改" : "网页端修改";
    persistMasterData(key);
  }
  closeDrawer();
  render();
}

function requestCloseDrawer() {
  if (state.hiddenDrawerOpen) {
    closeHiddenDrawer();
    return;
  }
  if (!state.editingMaster || els.unsavedDialog.open) return;
  if (!state.editorDirty) {
    closeDrawer();
    return;
  }
  els.unsavedDialog.returnValue = "";
  els.unsavedDialog.showModal();
}

function closeDrawer() {
  els.masterDrawer.classList.remove("open");
  els.masterDrawer.setAttribute("aria-hidden", "true");
  if (!state.hiddenDrawerOpen) els.drawerBackdrop.classList.remove("open");
  state.editingMaster = null;
}

function render() {
  renderPayrollCache = computePayrollReport();
  try {
    renderSyncBadge();
    renderUploadCards();
    renderMonthSelect();
    renderTeacherSelect();
    renderOutputControls();
    renderMasterCards();
    renderSummary();
    renderLedger();
  } finally {
    renderPayrollCache = null;
  }
}

// ---------- 启动与飞书登录门禁 ----------

function showAuthGate({ message, error = "", showLogin = false, showSignOut = false }) {
  els.workspaceShell.hidden = true;
  els.authGate.hidden = false;
  els.authMessage.textContent = message;
  els.authError.hidden = !error;
  els.authError.textContent = error;
  els.feishuLoginButton.hidden = !showLogin;
  els.authSignOutButton.hidden = !showSignOut;
  els.localModeButton.hidden = !isLocalHost();
}

function showWorkspace() {
  els.authGate.hidden = true;
  els.workspaceShell.hidden = false;
  if (state.cloudEnabled && state.currentUser) {
    els.userBadge.hidden = false;
    els.userBadge.textContent = `${state.currentUser.name}（${state.currentUser.role === "super" ? "超管" : "管理员"}）`;
    els.signOutButton.hidden = false;
  } else {
    els.userBadge.hidden = true;
    els.signOutButton.hidden = true;
  }
}

async function loadPublicDefaults() {
  try {
    const response = await fetch("./assets/payroll/defaults.json", { cache: "no-store" });
    if (!response.ok) throw new Error("no defaults");
    const defaults = await response.json();
    state.master.baseSalaries = defaults.baseSalaries || [];
    state.master.studentOwnership = defaults.studentOwnership || [];
    state.master.parameters = { ...DEFAULT_PAYROLL_PARAMETERS, ...(defaults.parameters || {}) };
    state.master.nameAliases = defaults.nameAliases || {};
  } catch (error) {
    console.warn("未加载项目默认主数据", error);
  }
}

function applyCloudState(cloudState) {
  if (!cloudState) return;
  if (cloudState.version) state.stateVersion = Number(cloudState.version);
  if (Array.isArray(cloudState.baseSalaries)) {
    state.master.baseSalaries = cloudState.baseSalaries;
    state.sources.baseSalaries = cloudState.baseSalariesSource || "云端已保存";
  }
  if (Array.isArray(cloudState.studentOwnership)) {
    state.master.studentOwnership = cloudState.studentOwnership;
    state.sources.studentOwnership = cloudState.studentOwnershipSource || "云端已保存";
  }
  if (cloudState.parameters && typeof cloudState.parameters === "object") {
    state.master.parameters = { ...DEFAULT_PAYROLL_PARAMETERS, ...cloudState.parameters };
    state.sources.parameters = cloudState.parametersSource || "云端已保存";
  }
  if (cloudState.teacherScoresByMonth && typeof cloudState.teacherScoresByMonth === "object") {
    state.monthly.teacherScoresByMonth = cloudState.teacherScoresByMonth;
  }
  if (cloudState.teacherScoreSourcesByMonth && typeof cloudState.teacherScoreSourcesByMonth === "object") {
    state.monthly.teacherScoreSourcesByMonth = cloudState.teacherScoreSourcesByMonth;
  }
  if (cloudState.extraAdjustments && typeof cloudState.extraAdjustments === "object") {
    state.extraAdjustments = cloudState.extraAdjustments;
  }
  if (cloudState.netPayAdjustments && typeof cloudState.netPayAdjustments === "object") {
    state.netPayAdjustments = cloudState.netPayAdjustments;
  }
  if (cloudState.companyCostAdjustments && typeof cloudState.companyCostAdjustments === "object") {
    state.companyCostAdjustments = cloudState.companyCostAdjustments;
  }
  if (cloudState.lessonAdjustments && typeof cloudState.lessonAdjustments === "object") {
    state.adjustments = pruneLessonAdjustments(cloudState.lessonAdjustments);
  }
  if (Array.isArray(cloudState.hiddenTeachers)) {
    state.hiddenTeachers = cloudState.hiddenTeachers.filter((item) => cleanText(item));
  }
}

async function hydrateSavedFilesAndRender() {
  if (savedFileFor("lessonFee", "global")) return loadSavedSlot("lessonFee", "global");
  await ensureMonthFilesLoaded(state.month);
  render();
}

async function bootLocalMode() {
  state.cloudEnabled = false;
  state.currentUser = null;
  await loadPublicDefaults();
  restorePersistedMasterData();
  restorePersistedAdjustments();
  restorePersistedLessonAdjustments();
  restorePersistedHiddenTeachers();

  try {
    const localFiles = await loadAllLocalCsvFiles();
    for (const file of localFiles) {
      state.savedFiles[fileRecordKey(file.slot, file.scope)] = file;
    }
  } catch (error) {
    console.warn("读取本地保存文件失败", error);
  }

  showWorkspace();
  await hydrateSavedFilesAndRender();
}

async function bootCloudMode() {
  showAuthGate({ message: "正在验证飞书登录状态…" });
  const loginError = await completeFeishuLogin();
  if (loginError) {
    showAuthGate({ message: "请使用飞书管理员账号登录", error: loginError, showLogin: true });
    return;
  }

  const signedIn = await getSignedInUser();
  if (!signedIn) {
    showAuthGate({ message: "请使用飞书账号登录菁仕老师收入详情", showLogin: true });
    return;
  }

  showAuthGate({ message: "正在载入云端薪资数据与已保存文件…" });
  try {
    const [bootstrap] = await Promise.all([
      callPayrollApi({ action: "bootstrap" }),
      loadPublicDefaults(),
    ]);
    state.cloudEnabled = true;
    state.currentUser = bootstrap.user;
    if (bootstrap.shanghaiMonth) state.shanghaiMonth = bootstrap.shanghaiMonth;

    applyCloudState(bootstrap.state);

    for (const file of bootstrap.files || []) {
      state.savedFiles[fileRecordKey(file.slot, file.scope)] = file;
    }
    for (const exp of bootstrap.feishuExports || []) {
      state.feishuExports[exp.month] = exp;
    }

    showWorkspace();
    setSyncStatus("saved", "云端已同步");
    await hydrateSavedFilesAndRender();
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") {
      showAuthGate({ message: "登录状态已失效，请重新使用飞书登录", error: error.message, showLogin: true });
    } else if (error.code === "FORBIDDEN") {
      showAuthGate({ message: "当前飞书账号暂无访问权限", error: error.message, showSignOut: true });
    } else {
      showAuthGate({
        message: "连接云端服务失败",
        error: error.message || "请检查网络或云函数配置后刷新重试",
        showLogin: false,
        showSignOut: true,
      });
    }
  }
}

// ---------- 事件绑定 ----------

els.feishuLoginButton.addEventListener("click", () => startFeishuLogin());
els.authSignOutButton.addEventListener("click", async () => {
  fileTextCache.clear();
  await signOutCloud().catch(() => undefined);
  window.location.reload();
});
els.signOutButton.addEventListener("click", async () => {
  fileTextCache.clear();
  await signOutCloud().catch(() => undefined);
  window.location.reload();
});
els.localModeButton.addEventListener("click", () => {
  if (!isLocalHost()) return;
  void bootLocalMode();
});

for (const slot of Object.keys(SLOT_CONFIG)) {
  const input = SLOT_CONFIG[slot].inputEl();
  input.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) await handleSlotFileUpload(slot, file);
  });

  const card = document.querySelector(`[data-upload-slot="${slot}"]`);
  card?.addEventListener("dragover", (event) => {
    event.preventDefault();
    card.classList.add("is-dragover");
  });
  card?.addEventListener("dragleave", (event) => {
    if (!card.contains(event.relatedTarget)) card.classList.remove("is-dragover");
  });
  card?.addEventListener("drop", async (event) => {
    event.preventDefault();
    card.classList.remove("is-dragover");
    const file = event.dataTransfer?.files?.[0];
    if (file) await handleSlotFileUpload(slot, file);
  });
}

document.querySelectorAll("[data-remove-file]").forEach((button) => {
  button.addEventListener("click", () => {
    void handleSlotFileRemove(button.dataset.removeFile);
  });
});

els.exportConfigJsonButton?.addEventListener("click", exportConfigBackupJson);
els.importConfigJsonButton?.addEventListener("click", () => {
  els.importConfigJsonInput.value = "";
  els.importConfigJsonInput.click();
});
els.importConfigJsonInput?.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (file) await importConfigBackupJson(file);
});

setupCombobox(els.monthSelect, async (value) => {
  state.month = value;
  state.selectedTeacher = "";
  await ensureMonthFilesLoaded(value);
  render();
});

setupCombobox(els.teacherSelect, (value) => {
  state.selectedTeacher = value;
  render();
});

els.prevTeacherButton.addEventListener("click", () => {
  const rows = currentRows();
  const idx = rows.findIndex((row) => row.teacher === state.selectedTeacher);
  if (idx > 0) {
    state.selectedTeacher = rows[idx - 1].teacher;
    render();
  }
});

els.nextTeacherButton.addEventListener("click", () => {
  const rows = currentRows();
  const idx = rows.findIndex((row) => row.teacher === state.selectedTeacher);
  if (idx >= 0 && idx < rows.length - 1) {
    state.selectedTeacher = rows[idx + 1].teacher;
    render();
  }
});

document.querySelectorAll("[data-sort-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    const mode = button.dataset.sortMode;
    if (mode !== "name" && mode !== "amount") return;
    state.sortMode = mode;
    saveSortModePreference(mode);
    render();
  });
});

els.hideCurrentTeacherButton.addEventListener("click", () => {
  const row = currentRow();
  if (!row) return;
  setTeacherHidden(row.teacher, true);
});

els.manageHiddenButton.addEventListener("click", openHiddenDrawer);
els.closeHiddenDrawerButton.addEventListener("click", closeHiddenDrawer);
els.hiddenSearchInput.addEventListener("input", (event) => {
  state.hiddenSearch = event.target.value;
  renderHiddenDrawerBody();
});
document.querySelectorAll("[data-hidden-filter]").forEach((button) => {
  button.addEventListener("click", () => {
    state.hiddenFilter = button.dataset.hiddenFilter;
    renderHiddenDrawerBody();
  });
});

els.saveMasterButton.addEventListener("click", saveMasterEditor);
els.addMasterRowButton.addEventListener("click", addMasterRow);
els.uploadMasterButton.addEventListener("click", () => {
  els.masterCsvInput.value = "";
  els.masterCsvInput.click();
});
els.masterCsvInput.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  const key = state.editingMaster;
  if (!file || !key) return;
  if (key === "teacherScores") {
    // 统一走评分 CSV 槽位上传流程，确保文件与评分状态一致保存
    await handleSlotFileUpload("teacherScores", file);
    if (state.editingMaster === "teacherScores") openMasterEditor("teacherScores");
    return;
  }
  try {
    const text = await file.text();
    const imported = parseMasterCsv(key, text);
    if (key === "parameters") {
      if (!Object.keys(imported).length) throw new Error("没有识别到参数和值");
      state.master.parameters = { ...DEFAULT_PAYROLL_PARAMETERS, ...imported };
    } else {
      if (!imported.length) throw new Error("没有识别到有效数据行");
      state.master[key] = imported;
    }
    state.sources[key] = `${file.name} · ${state.cloudEnabled ? "云端保存" : "浏览器保存"}`;
    persistMasterData(key);
    openMasterEditor(key);
    render();
  } catch (error) {
    window.alert(`CSV 导入失败：${error.message}`);
  }
});

els.closeDrawerButton.addEventListener("click", requestCloseDrawer);
els.drawerBackdrop.addEventListener("click", requestCloseDrawer);
els.drawerBody.addEventListener("input", () => {
  state.editorDirty = true;
  if (state.editingMaster === "teacherScores") refreshScorePreview();
});
els.unsavedDialog.addEventListener("close", () => {
  if (els.unsavedDialog.returnValue === "save") saveMasterEditor();
  if (els.unsavedDialog.returnValue === "discard") closeDrawer();
});
window.addEventListener("beforeunload", (event) => {
  const hasSyncPending = Object.values(state.savedFiles).some((f) => f?.syncPending || f?.localSaveFailed);
  if (
    (state.editingMaster && state.editorDirty)
    || hasPendingCloudSave()
    || Object.keys(state.uploadingSlots).length > 0
    || hasSyncPending
  ) {
    event.preventDefault();
  }
});

els.exportFeishuButton.addEventListener("click", () => void exportToFeishu());
els.exportSelectedButton.addEventListener("click", () => void exportSelectedTeacher());
els.exportAllButton.addEventListener("click", () => void exportAllTeachers());
document.querySelectorAll("[data-template]").forEach((button) => {
  button.addEventListener("click", () => downloadTemplate(button.dataset.template));
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") requestCloseDrawer();
});

if (isLocalOnlyMode()) {
  void bootLocalMode();
} else {
  void bootCloudMode();
}
