import {
  EVENING_DEFAULT_MINUTES, EVENING_HOURLY_RATE, checkEveningOverlap, createEveningDutyResolver,
  eveningPay, isDepartedTeacher, validateEveningRow,
} from "@jingshi/billing-core";
import type { FeishuRecord } from "../server/feishu/types";

/**
 * 教师薪资预警的全部计算。纯函数，前后端共用，云函数里跑 aggregateSchedule，浏览器里跑 evaluateTeacher。
 */

/** 飞书课表一条记录里本系统关心的字段（已按 v1 records 接口的真实形状读取）。 */
export interface ScheduleRow {
  /** 普通合课分摊总价，晚托每位老师独立计时。 */
  teachers: string[];
  evening?: { minutes: number; day: string; endsAt: number; source: string; hasStudents: boolean; cancelled: boolean };
  studentName: string;
  /** 学员信息记录 ID → 主列原样（「张三 Rex-3777」），排课黑名单按 ID 对上学生 */
  students?: Array<{ id: string; label: string }>;
  startsAt: number;
  unitPrice: number | null;
  hours: number;
  /** 预警估值：赠课取原价，其余取课表的课程总价格 */
  amount: number;
}

/** 某老师某月的课表汇总；存 income_teacher_months */
export interface TeacherMonth {
  teacher: string;
  lessonFee: number;
  lessons: number;
  hours: number;
  students: string[];
  /** 学员信息记录 ID → 名字、尾号、本月节数；薪资预警「学生」弹层按 ID 标出排课黑名单 */
  studentLessons: Record<string, { name: string; code: string; lessons: number }>;
  /** 当月每小时平均课时费（课时费 ÷ 小时数），教务没手填单价时用它算还差几小时 */
  unitPriceAuto: number | null;
}

export interface TeacherSettings {
  baseSalary: number | null;
  unitPrice: number | null;
  /** 课时以外的固定收入（如管理费），从预警线里扣掉，课时费要覆盖的就少这么多 */
  extraIncome: number | null;
  /** 教务想看的另一个系数；不填则自定义三列为空 */
  customRate: number | null;
  note: string;
}

export interface Rates {
  min: number;
  max: number;
  /**
   * 预警线 = 基础薪水 × 底薪倍数。和「老师收入详情」的底薪扣减系数一致（Bonus = … − 基础薪水 × 1.2），
   * 课时费要覆盖底薪的 1.2 倍才算达到公司目标；基础薪水本身按收入详情的原值填，不要把 1.2 乘进去。
   */
  baseMultiplier: number;
}

export const DEFAULT_RATES: Rates = { min: 0.47, max: 0.62, baseMultiplier: 1.2 };

export type AlertStatus = "alert" | "between" | "reached" | "no-base";

export const STATUS_LABELS: Record<AlertStatus, string> = {
  alert: "预警",
  between: "区间内",
  reached: "已达标",
  "no-base": "无底薪",
};

export interface Evaluation {
  status: AlertStatus;
  /** 预警线 = 基础薪水 × 底薪倍数 − 额外收入；没底薪为 null */
  alertLine: number | null;
  predictedMin: number;
  predictedMax: number;
  /** 预测最高 − 预警线。正数已越过预警线，负数还差这么多 */
  marginToAlert: number | null;
  /** 预测最低 − 预警线。正数已达标，负数还差这么多 */
  marginToTarget: number | null;
  unitPrice: number | null;
  /** 脱离预警还要上多少小时课：|marginToAlert| ÷ (单价 × 最高系数)；已越线为 0 */
  hoursToAlert: number | null;
  /** 达标还要上多少小时课：|marginToTarget| ÷ (单价 × 最低系数)；已达标为 0 */
  hoursToTarget: number | null;
  /** 课时费 × 自定义系数；没填自定义系数为 null */
  predictedCustom: number | null;
  /** 课时费 × 自定义系数 − 预警线；没填自定义系数或没底薪为 null */
  marginCustom: number | null;
  /** |marginCustom| ÷ (单价 × 自定义系数)；已越线为 0 */
  hoursCustom: number | null;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

function monthRangeMs(month: string): [number, number] {
  const [year, monthNumber] = month.split("-").map(Number);
  if (!year || !monthNumber) throw new Error(`月份格式无效：${month}`);
  // 上海时区固定 UTC+8，不用 Intl 反查
  const offset = 8 * 3600_000;
  return [Date.UTC(year, monthNumber - 1, 1) - offset, Date.UTC(year, monthNumber, 1) - offset];
}

/** 学生关联字段的 text 形如「何小满 Wendy-3777」，尾巴是学生表的编号（有些学生编号为空只剩「-」），展示时去掉。 */
export function cleanStudentName(text: string): string {
  return text.replace(/-\d*$/, "").trim();
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/[,¥￥\s]/g, ""));
    return Number.isFinite(parsed) && value.trim() ? parsed : null;
  }
  if (Array.isArray(value) && value[0] && typeof value[0] === "object" && "text" in value[0]) {
    return readNumber((value[0] as { text: unknown }).text);
  }
  // search 接口里公式列（课程时长、课程总价格）返回 {type: 2, value: [359]}
  if (value && typeof value === "object" && Array.isArray((value as { value?: unknown }).value)) {
    return readNumber((value as { value: unknown[] }).value[0]);
  }
  return null;
}

/** 同步只需要这几列；全表 30 多列（会议信息、日历 ID…）每页都拖慢接口。 */
export const SCHEDULE_FIELDS = [
  "老师", "学生", "上课时间", "课程单价", "课程时长", "课程总价格", "价格优惠",
  "课程类型", "授课类型", "下课时间", "临时取消",
];

/**
 * 「查询记录」接口按上课时间过滤当月。飞书的 ExactDate 只精确到天（实测 isGreater 9/1 会带出 8/31 的课），
 * 所以前后各放宽一天取一个超集，精确到毫秒的月份边界仍由 aggregateSchedule 判断。
 */
export function monthSearchFilter(month: string) {
  const [start, end] = monthRangeMs(month);
  const day = 24 * 3600_000;
  return {
    conjunction: "and" as const,
    conditions: [
      { field_name: "上课时间", operator: "isGreater", value: ["ExactDate", String(start - 2 * day)] },
      { field_name: "上课时间", operator: "isLess", value: ["ExactDate", String(end + day)] },
    ],
  };
}

/**
 * 学生关联字段两种形状：list 接口带显示文本 [{text: "何小满 Wendy-3777", record_ids}]；
 * search 接口只有 {link_record_ids: [...]}，要用学生表的 记录 ID → 显示文本 对照补名字。
 */
function readStudents(value: unknown, studentNames?: ReadonlyMap<string, string>): Array<{ id: string; label: string }> {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const { text, text_arr: texts, record_ids: ids } = item as { text?: unknown; text_arr?: unknown; record_ids?: unknown };
      const label = String(text ?? "");
      if (Array.isArray(ids) && ids.length === 1) return [{ id: String(ids[0]), label }];
      if (Array.isArray(ids) && Array.isArray(texts) && ids.length === texts.length) return ids.map((id, i) => ({ id: String(id), label: String(texts[i]) }));
      // 多个 ID 但没有逐个的显示文本：ID 都留着（排课黑名单按 ID 对），名字从学生表对照补
      if (Array.isArray(ids) && ids.length > 1) return ids.map((id) => ({ id: String(id), label: studentNames?.get(String(id)) ?? "" }));
      return [{ id: "", label }];
    });
  }
  const ids = value && typeof value === "object" ? (value as { link_record_ids?: unknown }).link_record_ids : undefined;
  return Array.isArray(ids) ? ids.map((id) => ({ id: String(id), label: studentNames?.get(String(id)) ?? "" })) : [];
}

/** 飞书多选兼容旧的单选字符串和 {text}/{name} 对象，去空、去重，保留课表顺序。 */
function readSelections(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  const names = items.map((item) =>
    typeof item === "string" ? item.trim()
    : item && typeof item === "object" ? String((item as { text?: unknown; name?: unknown }).text ?? (item as { name?: unknown }).name ?? "").trim()
    : "",
  );
  return [...new Set(names.filter(Boolean))];
}

export { readSelections as readTeachers };

/** 按分平分，分不尽的零头依次给排在前面的老师，合计等于原金额：1000 分给三人 → 333.34、333.33、333.33 */
export function splitAmount(amount: number, n: number): number[] {
  const cents = Math.round(amount * 100);
  const base = Math.floor(cents / n);
  return Array.from({ length: n }, (_, i) => (base + (i < cents - base * n ? 1 : 0)) / 100);
}

function shanghaiDay(ms: number): string {
  const date = new Date(ms + 8 * 3600_000);
  return ms % 60_000 === 0 && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : "";
}

export function parseScheduleRow(fields: Record<string, unknown>, studentNames?: ReadonlyMap<string, string>, recordId = ""): ScheduleRow | null {
  const teachers = readSelections(fields["老师"]);
  const startsAt = fields["上课时间"];
  const courses = readSelections(fields["课程类型"]);
  if (courses.includes("晚托班") || readSelections(fields["授课类型"]).includes("晚托班")) {
    const source = recordId ? `飞书记录 ${recordId}` : `（${teachers.join("、")} ${startsAt}）`;
    if (courses.length !== 1 || courses[0] !== "晚托班") throw new Error(`晚托班${source}请单独选择课程类型「晚托班」`);
    const students = readStudents(fields["学生"], studentNames);
    const start = typeof startsAt === "number" ? startsAt : NaN;
    const end = typeof fields["下课时间"] === "number" ? fields["下课时间"] : NaN;
    const minutes = (end - start) / 60_000;
    const day = shanghaiDay(start);
    validateEveningRow({
      studentCount: students.length, teacherCount: teachers.length, source,
      startDate: day, endDate: shanghaiDay(end), minutes,
    });
    const cancelled = readSelections(fields["临时取消"]).length > 0;
    const hasStudents = students.length > 0;
    const duty = hasStudents && teachers.length ? EVENING_DEFAULT_MINUTES : minutes;
    return {
      teachers, startsAt: start, hours: duty / 60, evening: { minutes: duty, day, endsAt: end, source, hasStudents, cancelled },
      unitPrice: teachers.length ? EVENING_HOURLY_RATE : null, amount: teachers.length && !cancelled ? eveningPay(duty) : 0,
      studentName: students.map((s) => cleanStudentName(s.label)).filter(Boolean).join("、"),
      students: students.filter((s) => s.id),
    };
  }
  const unitPrice = readNumber(fields["课程单价"]);
  const hours = readNumber(fields["课程时长"]) ?? 0;
  const isGift = fields["价格优惠"] === "赠课-免费";
  // 已离职老师不出行（名单在 billing-core，只存哈希）；和在职老师合上的课照样按全部老师人数平分
  if (!teachers.some((name) => !isDepartedTeacher(name)) || typeof startsAt !== "number" || hours <= 0 || (!isGift && !unitPrice)) return null;
  const students = readStudents(fields["学生"], studentNames);
  return {
    teachers,
    studentName: students.map((s) => cleanStudentName(s.label)).filter(Boolean).join("、"),
    // 学生表里查不到名字的 ID 也留着：排课黑名单按 ID 对，名字缺了不影响
    students: students.filter((s) => s.id),
    startsAt,
    unitPrice,
    hours,
    amount: isGift ? Math.max(0, unitPrice ?? 0) * hours : readNumber(fields["课程总价格"]) ?? 0,
  };
}

/** 课表里有带单价的课，却一行都没解析出来：多半是字段改了形状（12-12「老师」改多选时就这样清空过整月），不能拿空结果覆盖旧数据 */
export function scheduleUnreadable(fieldsList: Array<Record<string, unknown>>, rows: Array<ScheduleRow | null>): boolean {
  return rows.every((row) => !row || row.evening) && fieldsList.some((fields) =>
    typeof fields["上课时间"] === "number" && (readNumber(fields["课程单价"]) ?? 0) > 0 && !readSelections(fields["课程类型"]).includes("晚托班"));
}

/** 飞书查询窗口比自然月宽，先去掉相邻月的课，避免相邻月录入错误阻断本月同步。 */
export function readScheduleMonth(records: FeishuRecord[], month: string, studentNames: ReadonlyMap<string, string>): TeacherMonth[] {
  const [start, end] = monthRangeMs(month);
  const selected = records.filter(({ fields }) => {
    const ms = fields["上课时间"];
    return typeof ms !== "number" || !Number.isFinite(ms) || (ms >= start && ms < end);
  });
  const rows = selected.map(({ fields, record_id }) => parseScheduleRow(fields, studentNames, record_id));
  if (scheduleUnreadable(selected.map(({ fields }) => fields), rows)) throw new Error(`课表 ${selected.length} 行一节课都没读出来，可能是字段改了；旧数据没动`);
  return aggregateSchedule(rows, month);
}

/**
 * 把整张课表按月份切出来，按老师汇总。普通合课的课时费平分，课次、小时、学生每位老师都记全
 * （2026-12-12 定：2 小时 1000 元两人合上 → 各 1 节、2 小时、500 元）。
 */
export function aggregateSchedule(rows: Array<ScheduleRow | null>, month: string): TeacherMonth[] {
  const [start, end] = monthRangeMs(month);
  const byTeacher = new Map<string, TeacherMonth>();
  const slots = new Map();
  const eveningMinutes = new Map<string, number>();
  const attendance = new Map<string, ScheduleRow[]>();
  const counted = new Set<string>();
  const duties = createEveningDutyResolver();
  for (const row of rows) {
    if (!row?.evening) continue;
    const { day, hasStudents, cancelled } = row.evening;
    if (!hasStudents) {
      // 即使独立值班已取消，也不能回退到师生同行的默认一小时。
      for (const teacher of row.teachers) duties.register(teacher, day);
      continue;
    }
    if (cancelled) continue;
    if (!attendance.has(day)) attendance.set(day, []);
    attendance.get(day)!.push(row);
  }
  for (const row of rows) {
    if (!row || row.evening?.cancelled || !row.teachers.length || row.startsAt < start || row.startsAt >= end) continue;
    const { evening } = row;
    const shares = evening ? [] : splitAmount(row.amount, row.teachers.length);
    for (const [i, teacher] of row.teachers.entries()) {
      if (isDepartedTeacher(teacher)) continue;
      if (evening?.hasStudents && !duties.claim(teacher, evening.day)) continue;
      const entry =
        byTeacher.get(teacher) ?? { teacher, lessonFee: 0, lessons: 0, hours: 0, students: [] as string[], studentLessons: {}, unitPriceAuto: null };
      let studentRows = [row];
      if (evening) {
        const { minutes, endsAt, source } = evening;
        const today = attendance.get(evening.day) ?? [];
        if (evening.hasStudents) {
          studentRows = today.filter((a) => a.teachers.includes(teacher));
        } else {
          checkEveningOverlap(slots, teacher, row.startsAt, endsAt, source);
          studentRows = today.filter((a) => a.startsAt < endsAt && a.evening!.endsAt > row.startsAt);
        }
        eveningMinutes.set(teacher, (eveningMinutes.get(teacher) ?? 0) + minutes);
      } else {
        entry.lessonFee += shares[i];
      }
      entry.lessons += 1;
      entry.hours += row.hours;
      // 一节课可能挂多个学生（刷题班），拆开各记一个
      for (const studentRow of studentRows) {
        for (const name of studentRow.studentName.split("、")) if (name && !entry.students.includes(name)) entry.students.push(name);
        for (const { id, label } of studentRow.students ?? []) {
          if (evening) {
            const key = JSON.stringify([teacher, evening.day, id]);
            if (counted.has(key)) continue;
            counted.add(key);
          }
          const seen = entry.studentLessons[id];
          if (seen) seen.lessons += 1;
          else entry.studentLessons[id] = { name: cleanStudentName(label), code: /-(\d*)$/.exec(label)?.[1] ?? "", lessons: 1 };
        }
      }
      byTeacher.set(teacher, entry);
    }
  }
  // 按老师整月计一次分，避免不足整小时的值班逐段舍入。
  for (const [teacher, minutes] of eveningMinutes) byTeacher.get(teacher)!.lessonFee += eveningPay(minutes);
  return [...byTeacher.values()]
    .map((entry) => ({
      ...entry,
      lessonFee: round2(entry.lessonFee),
      hours: round2(entry.hours),
      students: [...entry.students].sort((a, b) => a.localeCompare(b, "zh-CN")),
      // 用均价而不是最常见的单价：同一位老师 1v1 是 1000、刷题班是 350，取众数会把差距换算成离谱的小时数
      unitPriceAuto: entry.hours > 0 ? Math.round(entry.lessonFee / entry.hours) : null,
    }))
    .sort((a, b) => a.teacher.localeCompare(b.teacher, "zh-CN"));
}

export function evaluateTeacher(input: {
  lessonFee: number;
  unitPriceAuto: number | null;
  settings: TeacherSettings;
  rates: Rates;
}): Evaluation {
  const { lessonFee, settings, rates } = input;
  const predictedMin = round2(lessonFee * rates.min);
  const predictedMax = round2(lessonFee * rates.max);
  const unitPrice = settings.unitPrice ?? input.unitPriceAuto;
  const custom = settings.customRate;
  const predictedCustom = custom ? round2(lessonFee * custom) : null;
  if (settings.baseSalary == null) {
    return { status: "no-base", alertLine: null, predictedMin, predictedMax, marginToAlert: null, marginToTarget: null, unitPrice, hoursToAlert: null, hoursToTarget: null, predictedCustom, marginCustom: null, hoursCustom: null };
  }
  // 额外收入和收入详情里一样进 Bonus，抵扣「基础薪水 × 1.2」：底薪 30000、额外 10000、倍数 1 时课时费 × 系数只要够 20000
  const line = round2(settings.baseSalary * rates.baseMultiplier - (settings.extraIncome ?? 0));
  const marginToAlert = round2(predictedMax - line);
  const marginToTarget = round2(predictedMin - line);
  const hours = (margin: number, rate: number) =>
    margin >= 0 ? 0 : unitPrice ? Math.ceil((-margin / (unitPrice * rate)) * 10) / 10 : null;
  const marginCustom = predictedCustom == null ? null : round2(predictedCustom - line);
  return {
    status: predictedMax < line ? "alert" : predictedMin > line ? "reached" : "between",
    alertLine: line,
    predictedMin,
    predictedMax,
    marginToAlert,
    marginToTarget,
    unitPrice,
    hoursToAlert: hours(marginToAlert, rates.max),
    hoursToTarget: hours(marginToTarget, rates.min),
    predictedCustom,
    marginCustom,
    hoursCustom: custom && marginCustom != null ? hours(marginCustom, custom) : null,
  };
}

/** 排课黑名单里的一对（apps/schedule-blacklist 的 blacklist-api 返回） */
export interface BlacklistPair {
  id: string;
  teacher: string;
  studentId: string;
  studentName: string;
  studentCode: string;
  /** 黑名单里的备注，可能为空 */
  reason?: string;
}

/**
 * 薪资预警「学生」弹层的内容：本月学生（有学员 ID 的按 ID，只有名字的照列）+ 这位老师全部黑名单学生。
 * 黑名单按 ID 对；本月有只认得名字的学生时，没对上 ID 的黑名单学生不能断言「本月没课」，标 unknown。
 */
export function summarizeStudents(
  line: { teacher: string; students: string[]; studentLessons?: Record<string, { name: string; code: string; lessons: number }> | null },
  pairs: BlacklistPair[],
  /** 这个月的课表同步过没有；没同步过不能说「本月没课」 */
  monthSynced = true,
) {
  const month = Object.entries(line.studentLessons ?? {}).map(([id, s]) => ({ id, ...s }));
  const named = new Set(month.map((s) => s.name).filter(Boolean));
  const nameOnly = line.students.filter((name) => !named.has(name));
  const blocked = pairs
    .filter((p) => p.teacher === line.teacher)
    .map((pair) => {
      const lessons = line.studentLessons?.[pair.studentId]?.lessons ?? 0;
      return { pair, lessons, state: lessons ? ("has" as const) : nameOnly.length || !monthSynced ? ("unknown" as const) : ("none" as const) };
    });
  return {
    total: month.length + nameOnly.length,
    month: month.sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
    nameOnly,
    blocked,
    blockedIds: new Set(blocked.map((b) => b.pair.studentId)),
    hits: blocked.filter((b) => b.state === "has").length,
  };
}
