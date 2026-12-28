import { cleanText, eveningPay, isDepartedTeacher, splitTeachers, parseCsv, parseNumber } from "./report-core.js";

export const DEFAULT_PAYROLL_PARAMETERS = {
  fullTimeFeedbackBaseRate: 0.47,
  fullTimeFeedbackStepRate: 0.05,
  fullTimeFeedbackMaxRate: 0.62,
  partTimeLessonRate: 0.6,
  ownerCommissionRate: 0.2,
  serviceCommissionRate: 0.07,
  baseSalaryDeductionMultiplier: 1.2,
};

const NAME_ALIASES = {
  "Valentina 林": "Valentina Lin",
  "Valentina林": "Valentina Lin",
  "LOH JIAN WEN": "罗健文",
  "Loh Jian Wen": "罗健文",
  "王冰清": "王冰青",
  "马": "马怡婷",
  "华老师": "华心晨",
  "唐老师": "丁琪佳",
  "高": "高志勇",
};

const MISSING = {
  baseSalary: "missing_base_salary",
  taxSocial: "missing_tax_social",
  tax: "missing_tax",
  socialInsurance: "missing_social_insurance",
  reimbursement: "missing_reimbursement",
  feedbackScore: "missing_feedback_score",
};

function round(value) {
  if (value == null || !Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function normalizeKey(value, aliases = {}) {
  const text = cleanText(value).replace(/老师$/u, "").replace(/\s+/g, "");
  const canonical = aliases[cleanText(value)] || aliases[text] || NAME_ALIASES[cleanText(value)] || NAME_ALIASES[text] || text;
  return cleanText(canonical).replace(/老师$/u, "").replace(/\s+/g, "").toLowerCase();
}

export function canonicalName(value, aliases = {}) {
  const text = cleanText(value);
  const compact = text.replace(/老师$/u, "").replace(/\s+/g, "");
  return aliases[text] || aliases[compact] || NAME_ALIASES[text] || NAME_ALIASES[compact] || text;
}

export function cleanStudentName(value) {
  return cleanText(value)
    .replace(/-\d+$/u, "")
    .replace(/-$/u, "")
    .trim();
}

function pick(row, candidates) {
  for (const name of candidates) {
    if (Object.prototype.hasOwnProperty.call(row, name) && cleanText(row[name])) return row[name];
  }
  return "";
}

export const PAYROLL_NAME_COLUMNS = ["老师名字", "老师名", "老师", "姓名", "name", "Name"];

export const REIMBURSEMENT_NON_AMOUNT_COLUMNS = new Set([
  "报销类型",
  "报销日期",
  "报销明细",
  "报销截图",
  "报销说明",
  "报销备注",
  "报销凭证",
  "报销单号",
]);

export function isReimbursementAmountHeader(header) {
  const cleaned = cleanText(header);
  if (!cleaned || REIMBURSEMENT_NON_AMOUNT_COLUMNS.has(cleaned)) return false;
  return ["报销", "补贴报销", "报销金额", "金额"].includes(cleaned)
    || /报销$/u.test(cleaned)
    || /报销金额/u.test(cleaned);
}

export function reimbursementAmountHeaders(headers) {
  const preferred = ["报销金额", "补贴报销", "报销", "金额"];
  return [
    ...preferred.filter((key) => headers.includes(key)),
    ...headers.filter((key) => !preferred.includes(key) && isReimbursementAmountHeader(key)),
  ];
}

export function normalizeMoneyText(value) {
  return cleanText(value).replace(/[,，￥¥元\s]/g, "");
}

function rowName(row) {
  return pick(row, PAYROLL_NAME_COLUMNS);
}

function parseMoney(value) {
  return parseNumber(normalizeMoneyText(value)) ?? 0;
}

export function parseBaseSalaryCsv(csvText, options = {}) {
  const rows = parseCsv(csvText);
  return rows
    .map((row) => {
      const name = rowName(row);
      if (!cleanText(name)) return null;
      return {
        teacher: canonicalName(name, options.nameAliases),
        employmentType: cleanText(pick(row, ["雇佣属性", "属性", "类型"])) || "全职",
        baseSalary: parseMoney(pick(row, ["基础薪水", "基础收入 基础薪水", "基础收入-基础薪水", "底薪"])),
        managementFee: parseMoney(pick(row, ["管理费", "基础收入 管理费"])),
        marketingFee: parseMoney(pick(row, ["市场推广", "基础收入 市场推广"])),
        advisorFee: parseMoney(pick(row, ["教学顾问", "基础收入 教学顾问"])),
        schedulingFee: parseMoney(pick(row, ["排课", "基础收入 排课"])),
        adminFee: parseMoney(pick(row, ["行政前台", "基础收入 行政前台"])),
        rentDeduction: parseMoney(pick(row, ["房租扣除", "基础支出 房租扣除"])),
        transportReimbursement: parseMoney(pick(row, ["交通报销"])),
        sourceName: cleanText(name),
      };
    })
    .filter(Boolean);
}

export function parseStudentOwnershipCsv(csvText, options = {}) {
  return parseCsv(csvText)
    .map((row) => {
      const student = pick(row, ["学生姓名", "学生", "学生名"]);
      if (!cleanText(student)) return null;
      return {
        student: cleanStudentName(student),
        ownerTeacher: canonicalName(pick(row, ["归属老师(20%)", "归属老师", "介绍老师"]), options.nameAliases),
        serviceTeacher: canonicalName(pick(row, ["服务老师(7%)", "服务老师", "管理老师"]), options.nameAliases),
        sourceStudent: cleanText(student),
      };
    })
    .filter(Boolean);
}

export function parseTaxSocialCsv(csvText, options = {}) {
  return parseCsv(csvText)
    .map((row) => {
      const name = rowName(row);
      if (!cleanText(name)) return null;
      return {
        teacher: canonicalName(name, options.nameAliases),
        tax: parseMoney(pick(row, ["个税", "个人所得税", "tax"])),
        companySocialInsurance: parseMoney(pick(row, ["公司五险", "公司五险支出", "公司总支出", "五险公司总支出", "公司支出"])),
        personalSocialInsurance: parseMoney(pick(row, ["个人五险", "个人五险支出", "个人支出", "五险个人支出"])),
        sourceName: cleanText(name),
      };
    })
    .filter(Boolean);
}

function parseCsvMatrix(csvText) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, "");

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (char === "\"") {
      if (inQuotes && next === "\"") {
        cell += "\"";
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      row.push(cell);
      cell = "";
    } else if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(cell);
      if (row.some((value) => cleanText(value))) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    if (row.some((value) => cleanText(value))) rows.push(row);
  }
  return rows;
}

export function parseReimbursementsCsv(csvText, options = {}) {
  const regularRows = parseCsv(csvText);
  const amountHeaders = reimbursementAmountHeaders(Object.keys(regularRows[0] || {}));
  const regular = regularRows
    .map((row) => {
      const name = rowName(row);
      const amount = pick(row, amountHeaders);
      if (!cleanText(name) || !cleanText(amount)) return null;
      return {
        teacher: canonicalName(name, options.nameAliases),
        reimbursement: parseMoney(amount),
        sourceName: cleanText(name),
      };
    })
    .filter(Boolean);
  if (regular.length) return aggregateReimbursements(regular, options.nameAliases);

  const matrix = parseCsvMatrix(csvText);
  const headerIndex = matrix.findIndex((row) => row.some((cell) => PAYROLL_NAME_COLUMNS.includes(cleanText(cell))));
  if (headerIndex < 0) return [];
  const header = matrix[headerIndex].map(cleanText);
  const teacherIndex = header.findIndex((cell) => PAYROLL_NAME_COLUMNS.includes(cell));
  const reimbursementIndex = header.indexOf(reimbursementAmountHeaders(header)[0]);
  if (teacherIndex < 0 || reimbursementIndex < 0) return [];

  return aggregateReimbursements(matrix.slice(headerIndex + 1)
    .map((row) => {
      const name = cleanText(row[teacherIndex]);
      const amount = cleanText(row[reimbursementIndex]);
      if (!name || /总报销|营业额|占比/u.test(name)) return null;
      return {
        teacher: canonicalName(name, options.nameAliases),
        reimbursement: parseMoney(amount),
        sourceName: name,
      };
    })
    .filter(Boolean), options.nameAliases);
}

function aggregateReimbursements(rows, aliases = {}) {
  const byTeacher = new Map();
  for (const row of rows) {
    const key = normalizeKey(row.teacher, aliases);
    const current = byTeacher.get(key) || {
      teacher: row.teacher,
      reimbursement: 0,
      sourceName: row.sourceName,
      sourceNames: [],
    };
    current.reimbursement = round(current.reimbursement + row.reimbursement);
    if (row.sourceName) current.sourceNames.push(row.sourceName);
    byTeacher.set(key, current);
  }
  return [...byTeacher.values()].map((row) => ({
    teacher: row.teacher,
    reimbursement: row.reimbursement,
    sourceName: [...new Set(row.sourceNames)].join(" / ") || row.sourceName,
  }));
}

export function parseTeacherScoresCsv(csvText, options = {}) {
  return parseCsv(csvText)
    .map((row) => {
      const name = rowName(row);
      if (!cleanText(name)) return null;
      const learning = parseNumber(pick(row, ["学习提升效果", "学习提升"]));
      const responsibility = parseNumber(pick(row, ["责任心与服务态度", "责任心"]));
      const charisma = parseNumber(pick(row, ["个人魅力"]));
      // 额外课时系数按百分点填写：10 或 10% 都表示 +10%
      const extraPercent = parseNumber(cleanText(pick(row, ["额外课时系数", "额外加成"])).replace(/%$/, ""));
      return {
        teacher: canonicalName(name, options.nameAliases),
        metrics: { learning, responsibility, charisma },
        extraRate: extraPercent ? round(extraPercent / 100) : 0,
        sourceName: cleanText(name),
      };
    })
    .filter(Boolean);
}

function indexByTeacher(rows, aliases = {}) {
  const map = new Map();
  for (const row of rows || []) {
    if (!row.teacher) continue;
    map.set(normalizeKey(row.teacher, aliases), row);
  }
  return map;
}

function indexReimbursementsByTeacher(rows, aliases = {}) {
  const map = new Map();
  for (const row of rows || []) {
    if (!row.teacher) continue;
    const key = normalizeKey(row.teacher, aliases);
    const current = map.get(key) || { ...row, reimbursement: 0 };
    current.reimbursement = round(current.reimbursement + (row.reimbursement || 0));
    map.set(key, current);
  }
  return map;
}

const FEEDBACK_METRICS = ["learning", "responsibility", "charisma"];

function isValidFeedbackScore(value) {
  return value != null && Number.isFinite(value) && value >= 1 && value <= 5;
}

function extraRateOf(score) {
  const value = Number(score?.extraRate);
  return Number.isFinite(value) ? value : 0;
}

function hasAllScores(score) {
  return Boolean(score) && FEEDBACK_METRICS.every((metric) => (
    isValidFeedbackScore(score.metrics?.[metric])
  ));
}

export function buildFeedbackRanking(baseRows, scoreRows, aliases = {}) {
  const baseByTeacher = indexByTeacher(baseRows, aliases);
  const scoreByTeacher = indexByTeacher(scoreRows, aliases);
  const fullTimeScores = [];

  for (const [key, base] of baseByTeacher.entries()) {
    const score = scoreByTeacher.get(key);
    if (cleanText(base.employmentType) === "全职" && hasAllScores(score)) {
      fullTimeScores.push({ key, teacher: base.teacher, metrics: score.metrics });
    }
  }

  const winnersByMetric = new Map(FEEDBACK_METRICS.map((metric) => [metric, new Set()]));
  const winnerCount = Math.floor(fullTimeScores.length * 0.5);
  const metrics = {};

  for (const metric of winnersByMetric.keys()) {
    const sorted = fullTimeScores
      .slice()
      .sort((a, b) => b.metrics[metric] - a.metrics[metric] || a.teacher.localeCompare(b.teacher, "zh-CN"));
    const cutoff = winnerCount > 0 ? sorted[winnerCount - 1]?.metrics[metric] : null;
    sorted
      .filter((entry) => cutoff != null && entry.metrics[metric] >= cutoff)
      .forEach((entry) => winnersByMetric.get(metric).add(entry.key));
    metrics[metric] = {
      cutoff,
      winners: sorted
        .filter((entry) => cutoff != null && entry.metrics[metric] >= cutoff)
        .map((entry) => entry.teacher),
    };
  }

  const eligibleKeys = new Set(fullTimeScores.map((entry) => entry.key));
  const teachers = (scoreRows || [])
    .map((score) => {
      const key = normalizeKey(score.teacher, aliases);
      const base = baseByTeacher.get(key);
      const complete = hasAllScores(score);
      const eligible = eligibleKeys.has(key);
      const values = FEEDBACK_METRICS.map((metric) => score.metrics?.[metric]);
      const rankingNote = !complete
        ? "评分不完整或超出 1–5"
        : !base
          ? "未在基础薪水表"
          : cleanText(base.employmentType) !== "全职"
            ? "兼职，不参与排名"
            : "";
      return {
        key,
        teacher: score.teacher,
        metrics: score.metrics || {},
        extraRate: extraRateOf(score),
        average: complete
          ? round(values.reduce((sum, value) => sum + value, 0) / values.length)
          : null,
        complete,
        eligible,
        rankingNote,
        qualifiedMetricKeys: FEEDBACK_METRICS.filter((metric) => winnersByMetric.get(metric).has(key)),
      };
    })
    .sort((a, b) => (b.average ?? -Infinity) - (a.average ?? -Infinity)
      || a.teacher.localeCompare(b.teacher, "zh-CN"));

  return {
    eligibleCount: fullTimeScores.length,
    winnerCount,
    metrics,
    teachers,
  };
}

export function buildFeedbackRates(baseRows, scoreRows, params, aliases = {}) {
  const scoreByTeacher = indexByTeacher(scoreRows, aliases);
  const ranking = buildFeedbackRanking(baseRows, scoreRows, aliases);
  const rankedByTeacher = new Map(
    ranking.teachers.map((entry) => [normalizeKey(entry.teacher, aliases), entry]),
  );

  const rates = new Map();
  for (const row of baseRows || []) {
    const key = normalizeKey(row.teacher, aliases);
    const score = scoreByTeacher.get(key);
    const extraRate = extraRateOf(score);
    if (cleanText(row.employmentType) !== "全职") {
      rates.set(key, {
        rate: round(params.partTimeLessonRate + extraRate),
        extraRate,
        type: "part_time",
        qualifiedMetrics: 0,
        qualifiedMetricKeys: [],
        missingScore: false,
      });
      continue;
    }

    if (!hasAllScores(score)) {
      rates.set(key, {
        rate: round(params.fullTimeFeedbackBaseRate + extraRate),
        extraRate,
        type: "full_time",
        qualifiedMetrics: 0,
        qualifiedMetricKeys: [],
        missingScore: true,
      });
      continue;
    }

    const qualifiedMetricKeys = rankedByTeacher.get(key)?.qualifiedMetricKeys || [];
    const qualifiedMetrics = qualifiedMetricKeys.length;
    const rate = Math.min(
      params.fullTimeFeedbackMaxRate,
      params.fullTimeFeedbackBaseRate + qualifiedMetrics * params.fullTimeFeedbackStepRate,
    );
    // 额外课时系数（如知识竞赛奖励）叠加在封顶之后，不受全职最高系数限制
    rates.set(key, {
      rate: round(rate + extraRate),
      extraRate,
      type: "full_time",
      qualifiedMetrics,
      qualifiedMetricKeys,
      missingScore: false,
    });
  }
  return rates;
}

export function validateEveningPayrollRow({ month, teacher, student, duration, amount }) {
  const minutes = Math.round(duration * 60);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || splitTeachers(teacher).length !== 1 || student ||
      !(minutes > 0) || Math.abs(minutes / 60 - duration) > 0.000001 || amount !== eveningPay(minutes)) {
    throw new Error("晚托班需要每位老师的月度值班时长和对应课时费，请上传完整原始课表或老师视图导出的未打折 CSV。");
  }
}

function buildStudentFees(reportData, month) {
  const fees = new Map();
  const students = reportData.entityOptions?.student?.[month] || [];
  for (const student of students) {
    const key = cleanStudentName(student.name).replace(/\s+/g, "").toLowerCase();
    const amount = round(student.amount - (student.eveningFee ?? 0));
    if (student.eveningFee && !amount) continue;
    fees.set(key, { student: cleanStudentName(student.name), amount });
  }
  return fees;
}

function buildCommissions(reportData, month, ownershipRows, params, aliases = {}) {
  const studentFees = buildStudentFees(reportData, month);
  const byTeacher = new Map();

  const add = (teacher, type, studentEntry, sourceStudent, rate) => {
    if (!teacher || !studentEntry) return;
    const key = normalizeKey(teacher, aliases);
    const current = byTeacher.get(key) || { ownerCommission: 0, serviceCommission: 0, rows: [] };
    const commissionBase = Math.max(studentEntry.amount, 0);
    const amount = round(commissionBase * rate);
    if (type === "owner") current.ownerCommission = round(current.ownerCommission + amount);
    if (type === "service") current.serviceCommission = round(current.serviceCommission + amount);
    current.rows.push({
      type,
      student: studentEntry.student,
      sourceStudent,
      teacher: canonicalName(teacher, aliases),
      studentFee: studentEntry.amount,
      commissionBase,
      rate,
      amount,
    });
    byTeacher.set(key, current);
  };

  for (const row of ownershipRows || []) {
    const studentKey = cleanStudentName(row.student).replace(/\s+/g, "").toLowerCase();
    const studentEntry = studentFees.get(studentKey);
    add(row.ownerTeacher, "owner", studentEntry, row.sourceStudent || row.student, params.ownerCommissionRate);
    add(row.serviceTeacher, "service", studentEntry, row.sourceStudent || row.student, params.serviceCommissionRate);
  }

  return byTeacher;
}

function teacherNamesForMonth(reportData, month, baseRows, extraRows) {
  const names = new Map();
  for (const option of reportData.entityOptions?.teacher?.[month] || []) names.set(normalizeKey(option.name), option.name);
  for (const row of baseRows || []) names.set(normalizeKey(row.teacher), row.teacher);
  for (const rows of extraRows) {
    for (const row of rows || []) names.set(normalizeKey(row.teacher), row.teacher);
  }
  // 已离职老师不出工资行；他的课照常算进学生归属和服务提成，其他老师的历史工资不变
  return [...names.values()].filter((name) => !isDepartedTeacher(name)).sort((a, b) => a.localeCompare(b, "zh-CN"));
}

export function buildPayrollReport(reportData, input = {}) {
  const params = { ...DEFAULT_PAYROLL_PARAMETERS, ...(input.parameters || {}) };
  const aliases = input.nameAliases || {};
  const baseRows = input.baseSalaries || [];
  const ownershipRows = input.studentOwnership || [];
  const reimbursementRows = input.reimbursements || [];
  const taxSocialRows = input.taxSocial || [];
  // 三类手填调整共用同一种行形状：{ month, teacher, description, amount }
  //   extraAdjustments        额外收入与扣款，并入课时反馈奖金（进 Bonus）
  //   netPayAdjustments       实发工资的最后调整，只加减实发工资
  //   companyCostAdjustments  公司总成本的最后调整，只加减公司总成本
  const normalizeAdjustments = (rows) => (rows || [])
    .map((row) => ({
      month: cleanText(row?.month ?? row?.["月份"]),
      teacher: canonicalName(
        row?.teacher ?? row?.teacherName ?? row?.["老师"] ?? row?.["老师姓名"],
        aliases,
      ),
      description: cleanText(
        row?.description ?? row?.desc ?? row?.label ?? row?.["项目说明"],
      ),
      amount: round(parseMoney(row?.amount ?? row?.number ?? row?.["调整金额（元）"])),
    }))
    .filter((row) => row.teacher && (row.description || row.amount));
  const extraAdjustmentRows = normalizeAdjustments(input.extraAdjustments);
  const netPayAdjustmentRows = normalizeAdjustments(input.netPayAdjustments);
  const companyCostAdjustmentRows = normalizeAdjustments(input.companyCostAdjustments);
  const baseByTeacher = indexByTeacher(baseRows, aliases);
  const reimbursementsByTeacher = indexReimbursementsByTeacher(reimbursementRows, aliases);
  const taxSocialByTeacher = indexByTeacher(taxSocialRows, aliases);
  const months = reportData.months || [];
  const byMonth = {};

  for (const month of months) {
    const monthlyExtraAdjustmentRows = extraAdjustmentRows.filter((row) => row.month === month);
    const monthlyNetPayAdjustmentRows = netPayAdjustmentRows.filter((row) => row.month === month);
    const monthlyCompanyCostAdjustmentRows = companyCostAdjustmentRows.filter((row) => row.month === month);
    const scoreRows = input.teacherScoresByMonth?.[month] || [];
    const feedbackRates = buildFeedbackRates(baseRows, scoreRows, params, aliases);
    const commissionsByTeacher = buildCommissions(reportData, month, ownershipRows, params, aliases);
    byMonth[month] = {};
    for (const teacher of teacherNamesForMonth(reportData, month, baseRows, [
      reimbursementRows,
      taxSocialRows,
      monthlyExtraAdjustmentRows,
      monthlyNetPayAdjustmentRows,
      monthlyCompanyCostAdjustmentRows,
    ])) {
      const key = normalizeKey(teacher, aliases);
      const base = baseByTeacher.get(key);
      const reimbursement = reimbursementsByTeacher.get(key);
      const taxSocial = taxSocialByTeacher.get(key);
      const feedback = feedbackRates.get(key) || {
        rate: params.partTimeLessonRate,
        extraRate: 0,
        type: "part_time",
        qualifiedMetrics: 0,
        qualifiedMetricKeys: [],
        missingScore: false,
      };
      const lessonFee = round(reportData.views?.teacher?.[month]?.[teacher]?.totals?.amount || 0);
      const commissions = commissionsByTeacher.get(key) || { ownerCommission: 0, serviceCommission: 0, rows: [] };
      const baseSalary = round(base?.baseSalary || 0);
      const managementFee = round(base?.managementFee || 0);
      const rentDeduction = round(base?.rentDeduction || 0);
      // 管理费计入 Bonus（和课时反馈奖金、提成一起抵扣 基础薪水 × 1.2），不再算固定收入
      const fixedIncome = round(baseSalary - rentDeduction);
      const adjustedLessonBonus = reportData.views?.teacher?.[month]?.[teacher]?.totals?.lessonBonus;
      const lessonBaseBonus = adjustedLessonBonus != null && Number.isFinite(Number(adjustedLessonBonus))
        ? round(Number(adjustedLessonBonus))
        : round(lessonFee * feedback.rate);
      const forTeacher = (rows) => rows
        .filter((row) => normalizeKey(row.teacher, aliases) === key)
        .map(({ description, amount }) => ({ description, amount }));
      const sumOf = (rows) => round(rows.reduce((sum, row) => sum + row.amount, 0));
      const extraAdjustments = forTeacher(monthlyExtraAdjustmentRows);
      const extraAdjustmentTotal = sumOf(extraAdjustments);
      const netPayAdjustments = forTeacher(monthlyNetPayAdjustmentRows);
      const netPayAdjustmentTotal = sumOf(netPayAdjustments);
      const companyCostAdjustments = forTeacher(monthlyCompanyCostAdjustmentRows);
      const companyCostAdjustmentTotal = sumOf(companyCostAdjustments);
      const lessonBonus = round(lessonBaseBonus + extraAdjustmentTotal);
      const baseSalaryDeduction = round(baseSalary * params.baseSalaryDeductionMultiplier);
      const bonusSalary = round(
        lessonBonus + commissions.ownerCommission + commissions.serviceCommission + managementFee - baseSalaryDeduction,
      );
      const appliedBonusSalary = Math.max(0, bonusSalary);
      const reimbursementAmount = round(reimbursement?.reimbursement || 0);
      const transportReimbursement = round(base?.transportReimbursement || 0);
      const tax = round(taxSocial?.tax || 0);
      const personalSocialInsurance = round(taxSocial?.personalSocialInsurance || 0);
      const companySocialInsurance = round(taxSocial?.companySocialInsurance || 0);
      // personalTotalIncome 在页面上叫「实发工资」（字段名保留，避免下游改名）
      const personalTotalIncome = round(
        fixedIncome + appliedBonusSalary + reimbursementAmount + transportReimbursement - personalSocialInsurance - tax + netPayAdjustmentTotal,
      );
      const companyTotalCost = round(
        fixedIncome + appliedBonusSalary + reimbursementAmount + transportReimbursement + companySocialInsurance + companyCostAdjustmentTotal,
      );
      const issues = [];
      if (!base) issues.push({ code: MISSING.baseSalary, label: "缺少基础薪水" });
      if (!taxSocial) issues.push({ code: MISSING.taxSocial, label: "缺少五险+个税" });
      if (!reimbursement) issues.push({ code: MISSING.reimbursement, label: "缺少报销，按 0 处理" });
      if (feedback.missingScore) issues.push({
        code: MISSING.feedbackScore,
        label: `缺少当月评分，按全职 0 项前 50%（${round(feedback.rate * 100)}%）计算`,
      });
      if (bonusSalary < 0) issues.push({
        code: "bonus_negative",
        label: "Bonus 为负数，实际计入收入与公司成本时按 0 处理",
      });

      byMonth[month][teacher] = {
        teacher,
        employmentType: base?.employmentType || "未知",
        baseSalary,
        managementFee,
        rentDeduction,
        fixedIncome,
        lessonFee,
        lessonBaseBonus,
        extraAdjustments,
        extraAdjustmentTotal,
        netPayAdjustments,
        netPayAdjustmentTotal,
        companyCostAdjustments,
        companyCostAdjustmentTotal,
        feedbackRate: feedback.rate,
        feedbackExtraRate: feedback.extraRate,
        feedbackType: feedback.type,
        qualifiedMetrics: feedback.qualifiedMetrics,
        qualifiedMetricKeys: feedback.qualifiedMetricKeys,
        feedbackMissingScore: feedback.missingScore,
        lessonBonus,
        ownerCommission: round(commissions.ownerCommission),
        serviceCommission: round(commissions.serviceCommission),
        commissionRows: commissions.rows,
        baseSalaryDeduction,
        bonusSalary,
        appliedBonusSalary,
        reimbursement: reimbursementAmount,
        transportReimbursement,
        personalSocialInsurance,
        companySocialInsurance,
        tax,
        personalTotalIncome,
        companyTotalCost,
        issues,
      };
    }
  }

  return { months, byMonth, parameters: params };
}
