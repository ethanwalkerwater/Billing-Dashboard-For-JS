/** 排课黑名单的纯函数：前端、云函数、测试共用，不碰网络。 */

/** 一对不能排在一起的老师和学生；存在应用自建的飞书多维表格「排课黑名单」里。 */
export interface Pair {
  id: string;
  teacher: string;
  /** 「学员信息」表的记录 ID：课表「学生」关联字段给的就是它，靠它分清重名 */
  studentId: string;
  studentName: string;
  studentCode: string;
  reason: string;
  addedBy: string;
  addedAt: number | null;
}

export interface Student {
  id: string;
  name: string;
  /** 「学员信息」主列尾巴上的编号，重名时用来区分；没有就是空串 */
  code: string;
}

export interface Lesson {
  recordId: string;
  /** 课表「老师」是多选：合课有几位老师 */
  teachers: string[];
  studentIds: string[];
  startsAt: number | null;
  endsAt: number | null;
  course: string;
}

/**
 * 课表「课表」表里用到的列名。老师 / 学生 / 上课时间三列按字段 ID 认（KEY_FIELD_IDS），改了列名也跟得上；
 * 其余三列只是卡片上的辅助信息，找不到就空着。
 */
export interface ScheduleColumns {
  teacher: string;
  student: string;
  startsAt: string;
  endsAt: string;
  courseType: string;
  mode: string;
}
export const DEFAULT_COLUMNS: ScheduleColumns = { teacher: "老师", student: "学生", startsAt: "上课时间", endsAt: "下课时间", courseType: "课程类型", mode: "授课类型" };
/** 「课程表管理」课表三列的字段 ID（2026-11 查得）；这几列变了才需要重新查黑名单 */
export const KEY_FIELD_IDS = { teacher: "fldQ7eBLBA", student: "fldhDm6wYP", startsAt: "fldgLgadgx" } as const;
export const columnNames = (c: ScheduleColumns) => [c.teacher, c.student, c.startsAt, c.endsAt, c.courseType, c.mode];
/**
 * 一对的已排课：加一对时单独查到的（overrides）优先，其余用打开页面时全表那次的结果（global）。
 * null = 查不到（不能当作「没有」）。全表重查成功时页面会清空 overrides。
 */
export function lessonsFor<T>(pairId: string, global: Record<string, T[]> | null, overrides: Record<string, T[] | null>): T[] | null {
  if (pairId in overrides) return overrides[pairId];
  return global ? (global[pairId] ?? []) : null;
}

/** 黑名单表的列（setup-feishu.ts 建表时用同一份） */
export const PAIR_FIELDS = { teacher: "老师", studentName: "学生", studentId: "学生ID", reason: "原因", addedBy: "添加人", addedAt: "添加时间" } as const;
/** 「提醒记录」表的列：发过的卡记一笔，用 uuid 挡飞书事件重推（重推最长隔 6 小时，消息自带的 uuid 只管 1 小时） */
/**
 * deliveredAt（送达时间）只会被写上、不会被清掉：并发时另一路改不掉它，查账时有它就算已发送。
 * messageUuid + card 是首次登记时定下的「这一张卡」：同一事件不管重推几次、并发几路，发的都是同一个 uuid、同一份内容，飞书 1 小时内去重。
 */
export const ALERT_FIELDS = { uuid: "uuid", lesson: "课程记录", pairs: "撞了谁", startsAt: "上课时间", sentAt: "发送时间", status: "状态", deliveredAt: "送达时间", messageUuid: "消息uuid", card: "卡片", notified: "已通知" } as const;
/** 待发送 → 发送中 → 已发送。被拒或结果未知都留在「发送中」：55 分钟内重推用同一个 uuid 再发（飞书去重），超过就标「待核对」并私信，不再重发 */
/** failed（发送失败）只在老数据里出现（现在被拒也留在「发送中」）；superseded（已过期）= 同一事件重推时这节课已改妥 / 删掉 / 开课，旧账结清 */
export const ALERT_STATUS = { queued: "待发送", sending: "发送中", sent: "已发送", check: "待核对", failed: "发送失败", superseded: "已过期" } as const;

/** 查账时的有效状态：有送达时间就算已发送，不管状态列被并发的另一路改成了什么 */
export function effectiveStatus(fields: Record<string, unknown>): string {
  return Number(fields[ALERT_FIELDS.deliveredAt]) > 0 ? ALERT_STATUS.sent : readText(fields[ALERT_FIELDS.status]);
}
export const STUDENT_DISPLAY_FIELD = "学生+联系方式";

/** 「学员信息」主列形如「张三 Leo-3777」；编号为空时只剩「-」。 */
export function parseStudentLabel(text: string): { name: string; code: string } {
  const match = /^(.*?)-(\d*)$/.exec(text.trim());
  return match ? { name: match[1].trim(), code: match[2] } : { name: text.trim(), code: "" };
}

/** 飞书文本字段可能是字符串，也可能是 [{text}] 片段 */
export function readText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : ((item as { text?: string })?.text ?? ""))).join("").trim();
  if (value && typeof value === "object" && "text" in value) return readText((value as { text: unknown }).text);
  return "";
}

/** 课表「老师」多选：接口给字符串数组；旧数据 / 测试里还有单个字符串、[{text}] 片段。去空、去重、保留顺序 */
export function readTeachers(value: unknown): string[] {
  const names = (Array.isArray(value) ? value : [value]).map(readText);
  return [...new Set(names.filter(Boolean))];
}

/** 关联字段：list / batch_get 是 [{record_ids:[…]}]，search 是 {link_record_ids:[…]} */
export function readLinkIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => ((item as { record_ids?: string[] })?.record_ids ?? []));
  const ids = (value as { link_record_ids?: unknown } | null)?.link_record_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

function readMs(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

export function parseLesson(recordId: string, fields: Record<string, unknown>, c: ScheduleColumns = DEFAULT_COLUMNS): Lesson {
  const courseType = Array.isArray(fields[c.courseType]) ? (fields[c.courseType] as unknown[]).map(readText).filter(Boolean).join("、") : readText(fields[c.courseType]);
  const mode = readText(fields[c.mode]);
  return {
    recordId,
    teachers: readTeachers(fields[c.teacher]),
    studentIds: readLinkIds(fields[c.student]),
    startsAt: readMs(fields[c.startsAt]),
    endsAt: readMs(fields[c.endsAt]),
    course: [courseType, mode].filter(Boolean).join(" · "),
  };
}

/** 黑名单表「学生」列存学员信息主列原样（「张三 Leo-3777」），读出时拆成名字和尾号 */
export function parsePair(recordId: string, fields: Record<string, unknown>): Pair {
  const label = parseStudentLabel(readText(fields[PAIR_FIELDS.studentName]));
  return {
    id: recordId,
    teacher: readText(fields[PAIR_FIELDS.teacher]),
    studentId: readText(fields[PAIR_FIELDS.studentId]),
    studentName: label.name,
    studentCode: label.code,
    reason: readText(fields[PAIR_FIELDS.reason]),
    addedBy: readText(fields[PAIR_FIELDS.addedBy]),
    addedAt: readMs(fields[PAIR_FIELDS.addedAt]),
  };
}

/** 这节课撞了哪几对黑名单：合课任一位老师和学生在黑名单里就算。已经开始的课不管：改过去的记录不该吵到教务群。 */
export function findConflicts(lesson: Lesson, pairs: Pair[], now: number): Pair[] {
  if (lesson.startsAt === null || lesson.startsAt < now) return [];
  return pairs.filter((pair) => lesson.teachers.includes(pair.teacher) && lesson.studentIds.includes(pair.studentId));
}

/** 飞书「多维表格记录变更」事件里的一条变更 */
export interface RecordAction {
  record_id?: string;
  action?: string;
  before_value?: Array<{ field_id?: string; field_value?: unknown }>;
  after_value?: Array<{ field_id?: string; field_value?: unknown }>;
}

/**
 * 新增的记录、或者老师 / 学生 / 上课时间变了才查；日历 ID、会议信息这类机器人回写不查。
 * 事件里没有字段明细时（形状不认识）宁可多查一次。
 */
export function isRelevantAction(action: RecordAction, watchedFieldIds: ReadonlySet<string>): boolean {
  if (!action.record_id || action.action === "record_deleted") return false;
  if (action.action === "record_added") return true;
  const changed = [...(action.before_value ?? []), ...(action.after_value ?? [])].map((item) => item.field_id).filter(Boolean);
  if (changed.length === 0) return true;
  return changed.some((id) => watchedFieldIds.has(id as string));
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 上海时区固定 UTC+8 */
function shanghai(ms: number) {
  const d = new Date(ms + 8 * 3600_000);
  const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return { date: `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`, weekday: WEEKDAYS[d.getUTCDay()], hm };
}

/** 例：12月3日 周三 19:00–21:00 */
export function formatLessonTime(startsAt: number, endsAt: number | null): string {
  const start = shanghai(startsAt);
  return `${start.date} ${start.weekday} ${start.hm}${endsAt ? `–${shanghai(endsAt).hm}` : ""}`;
}

/** 有尾号写「名字 · 尾号」；重名又没尾号写「名字 · 无尾号」；其余只写名字（网站、弹层、群卡片同一个规则） */
export function studentLabel(student: { name: string; code: string }, duplicateNames: ReadonlySet<string> = new Set()): string {
  const code = student.code || (duplicateNames.has(student.name) ? "无尾号" : "");
  return code ? `${student.name} · ${code}` : student.name;
}

export function duplicateNames(students: Pick<Student, "name">[]): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const { name } of students) (seen.has(name) ? dup : seen).add(name);
  return dup;
}
