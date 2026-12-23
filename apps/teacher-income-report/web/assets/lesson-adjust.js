// 老师收入页「改课程单价后重算金额」：比例全部来自 billing-core 的 chargeRate / parse*Rate，这里不另写比例表。
import { EVENING_HOURLY_RATE, NORMAL_STATUS, cleanText, parseCancellationRate, parseDiscountRate, parseNumber, splitAmount, teacherShare } from "./report-core.js";
import { lessonAmountFromUnitPrice } from "./income-calculations.js";

const round = (value) => lessonAmountFromUnitPrice(value, 1);

export const UNKNOWN_RATE_NOTE = "含未知优惠/取消标记，按原比例重算";
export const BAD_MANUAL_DISCOUNT_NOTE = "折扣填写有误，按原比例重算";

// 收费比例已知 → 新单价 × 时长 × 比例；未知（null）→ 不能当 0：按原金额占「原单价 × 时长」的比例重算，算不出就保留原金额
function amountAtUnitPrice(unitPrice, duration, chargeRate, originalUnitPrice, originalAmount) {
  if (chargeRate != null) return lessonAmountFromUnitPrice(unitPrice, duration, chargeRate);
  const base = (originalUnitPrice || 0) * (duration || 0);
  return base > 0 ? lessonAmountFromUnitPrice(unitPrice, duration, (originalAmount || 0) / base) : round(originalAmount || 0);
}

export function lessonAdjustmentKey(month, teacher, group) {
  // 没有优惠时 statusLabel === cancellationStatus，旧 key 不变
  return JSON.stringify([month, teacher, group.counterparty, group.courseType, group.teachingType, group.statusLabel ?? group.cancellationStatus]);
}

export const AMOUNT_MISMATCH_NOTE = "金额与规则不一致";

// billing-core 逐节判出的 amount_mismatch；只提示，不拦、不改金额
export function groupHasAmountMismatch(records) {
  return records.some((record) => record.issues?.some((issue) => issue.code === "amount_mismatch"));
}

export function groupHasUnknownRate(records) {
  return records.some((record) => record.chargeRate == null);
}

export function defaultGroupUnitPrice(group, records) {
  if (group.unitPrices?.length === 1) return String(group.unitPrices[0]);
  if (groupHasUnknownRate(records)) return "";
  const weightedDuration = records.reduce((total, record) => total + (record.duration || 0) * record.chargeRate, 0);
  // 合上的课 group.amount 只是这位老师的份额，单价要用整节金额反推
  const amount = records.some((record) => record.teachers?.length > 1)
    ? records.reduce((total, record) => total + (record.amount || 0), 0)
    : group.amount;
  // 全是 0 元优惠课时加权时长为 0，留空而不是显示 0 / NaN
  return weightedDuration ? String(round((amount || 0) / weightedDuration)) : "";
}

// 单价没改（等于默认单价）→ 保留原金额，不重算：原金额以飞书为准，可能和规则算出来的不一样
// 合上的课：新单价先算整节，再只取 teacher 这位老师的份额（规则同 billing-core），别的老师不受影响
export function adjustedGroupAmount(group, records, unitPrice, teacher) {
  if (group.evening) return group.amount;
  const numericUnitPrice = parseNumber(unitPrice);
  if (numericUnitPrice == null || numericUnitPrice === parseNumber(defaultGroupUnitPrice(group, records))) return round(group.amount || 0);
  // 找不到逐节记录（正常走不到）：看不出几位老师，按这位老师原来那份占「原单价 × 时长」的比例重算，合课就还是平分后的那份
  if (!records.length) {
    return group.unitPrices?.length === 1 && group.unitPrices[0] > 0
      ? amountAtUnitPrice(numericUnitPrice, group.duration, null, group.unitPrices[0], group.amount)
      : round(numericUnitPrice * (group.duration || 0));
  }
  return round(records.reduce((total, record) => (
    total + teacherShare(record, teacher, amountAtUnitPrice(numericUnitPrice, record.duration, record.chargeRate, record.unitPrice, record.amount))
  ), 0));
}

// 上传「课时收费报表」导出 CSV 的逐行路径：比例 = 「取消/上课状态」× 「价格优惠」× 手填「折扣（%）」（旧 CSV 没有的列按 1）
export function lessonRowChargeRate(entry) {
  const cancellation = cleanText(entry.source?.["取消/上课状态"]);
  const discount = cleanText(entry.source?.["价格优惠"]);
  const manual = cleanText(entry.source?.["折扣（%）"]);
  const cancelRate = !cancellation || cancellation === NORMAL_STATUS ? 1 : parseCancellationRate(cancellation);
  const discountRate = discount ? parseDiscountRate(discount) : 1;
  const manualPercent = manual ? parseNumber(manual) : 100;
  return cancelRate == null || discountRate == null || manualPercent == null ? null : cancelRate * discountRate * manualPercent / 100;
}

export function lessonRowHasUnknownRate(entry) {
  return lessonRowChargeRate(entry) == null;
}

// 比例算不出时给哪句提示：手填折扣不是数字就直说折扣填错
export function lessonRowRateNote(entry) {
  if (!lessonRowHasUnknownRate(entry)) return "";
  const manual = cleanText(entry.source?.["折扣（%）"]);
  return manual && parseNumber(manual) == null ? BAD_MANUAL_DISCOUNT_NOTE : UNKNOWN_RATE_NOTE;
}

function sourceUnitPrice(entry) {
  const source = entry.source || {};
  return parseNumber(source["课程单价"] ?? source["单价"] ?? source["课程单价（¥）"]);
}

// 逐行路径（上传课时账单导出的 CSV）：学生视角导出的一行可能有多位老师，拆成每位老师一条，
// 老师侧按人数平分、各记全时长。amount 是份额，rowAmount 是整行金额；几条共用 sourceIndex，手填调整按「行 + 老师」存，互不影响
// shortcut: 老师视角导出的一行只有一位老师、金额已是份额，看不出是合课，改单价会按整节重算；有合课的月份请上传完整课表 CSV，要支持得在导出里加人数列
export function lessonRowEntries(row, teachers) {
  const shares = teachers.length > 1 ? splitAmount(row.amount, teachers.length) : [row.amount];
  return teachers.map((teacher, shareIndex) => ({
    ...row,
    teacher,
    amount: shares[shareIndex],
    rowAmount: row.amount,
    shareIndex,
    shareCount: teachers.length,
  }));
}

// 老师视角导出一行只有一位老师、金额已是份额：同一个「原始行」出现在不同老师名下就是合课，学生提成要用完整课表才准
// shortcut: 只传了一位老师的导出看不出合课，不会提示；要准得在导出里加人数列
export function rowsHaveSharedLessons(rows) {
  const teacherOf = new Map();
  for (const row of rows) {
    if (cleanText(row["课程类型"]) === "晚托班") continue;
    const teacher = cleanText(row["老师名"]);
    if (!teacher) continue;
    for (const raw of cleanText(row["原始行"]).split(/\s+/).filter(Boolean)) {
      if (teacherOf.has(raw) && teacherOf.get(raw) !== teacher) return true;
      teacherOf.set(raw, teacher);
    }
  }
  return false;
}

export function defaultLessonRowUnitPrice(entry) {
  if (entry.evening) return String(EVENING_HOURLY_RATE);
  const sourcePrice = sourceUnitPrice(entry);
  if (sourcePrice != null) return String(sourcePrice);
  const rate = lessonRowChargeRate(entry);
  const weightedDuration = (entry.duration || 0) * (rate ?? 1);
  return weightedDuration ? String(round((entry.rowAmount ?? entry.amount ?? 0) / weightedDuration)) : "";
}

export function adjustedLessonRowAmount(entry, unitPrice) {
  if (entry.evening) return entry.amount;
  const numericUnitPrice = parseNumber(unitPrice);
  if (numericUnitPrice == null || numericUnitPrice === parseNumber(defaultLessonRowUnitPrice(entry))) return round(entry.amount || 0);
  const rowAmount = amountAtUnitPrice(numericUnitPrice, entry.duration, lessonRowChargeRate(entry), sourceUnitPrice(entry), entry.rowAmount ?? entry.amount);
  return entry.shareCount > 1 ? splitAmount(rowAmount, entry.shareCount)[entry.shareIndex] : rowAmount;
}
