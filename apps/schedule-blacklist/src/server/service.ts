/** 黑名单的读写、新加一对时查已排的课、课表变更时发群提醒。依赖从参数传入，测试里换成假的。 */
import { createHash, randomUUID } from "node:crypto";

import {
  ALERT_FIELDS,
  ALERT_STATUS,
  effectiveStatus,
  DEFAULT_COLUMNS,
  KEY_FIELD_IDS,
  PAIR_FIELDS,
  STUDENT_DISPLAY_FIELD,
  columnNames,
  duplicateNames,
  findConflicts,
  formatLessonTime,
  isRelevantAction,
  parseLesson,
  parsePair,
  parseStudentLabel,
  readText,
  studentLabel,
} from "../domain/blacklist";
import type { Lesson, Pair, RecordAction, ScheduleColumns, Student } from "../domain/blacklist";
import { FeishuApiError } from "./errors";
import type { FeishuClient } from "./feishu";

export interface Config {
  scheduleAppToken: string;
  scheduleTableId: string;
  studentTableId: string;
  blacklistAppToken: string;
  blacklistTableId: string;
  /** 同一张多维表格里的「提醒记录」表：发过的卡记一笔，飞书事件隔几小时重推也不会再发 */
  alertTableId: string;
  /** 教务群；没配就只记日志不发（机器人还没进群时） */
  chatId?: string;
  /** 飞书网页版租户域名，拼「打开这节课」链接 */
  feishuWebOrigin: string;
  siteUrl: string;
  /** 课表老师 / 学生 / 上课时间的字段 ID，默认 KEY_FIELD_IDS */
  keyFieldIds?: { teacher: string; student: string; startsAt: string };
  /** 提醒「待核对」时私信谁（open_id，BLACKLIST_ALERT_OPEN_IDS） */
  alertOpenIds?: string[];
}

export interface Deps {
  feishu: Pick<FeishuClient, "listRecords" | "searchRecords" | "batchGetRecords" | "createRecord" | "updateRecord" | "batchCreateRecords" | "batchUpdateRecords" | "deleteRecord" | "listFields" | "sendCard" | "sendText">;
  config: Config;
  now: () => number;
  log?: (message: string) => void;
}

export interface UpcomingLesson {
  recordId: string;
  startsAt: number;
  /** 这节课一共几位学生（刷题班多人） */
  students: number;
  time: string;
  course: string;
  url: string;
}

export class InputError extends Error {}

const blacklistTable = (c: Config) => ({ appToken: c.blacklistAppToken, tableId: c.blacklistTableId });
const alertTable = (c: Config) => ({ appToken: c.blacklistAppToken, tableId: c.alertTableId });
const scheduleTable = (c: Config) => ({ appToken: c.scheduleAppToken, tableId: c.scheduleTableId });
const keyIds = (c: Config) => c.keyFieldIds ?? KEY_FIELD_IDS;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** 发卡的时间预算：云函数 60 秒超时，留出余量 */
const SEND_BUDGET_MS = 45_000;

// ---------- 课表的列 ----------

let columnsCache: { columns: ScheduleColumns; teacherOptions: string[]; at: number } | undefined;
let columnsInFlight: Promise<{ columns: ScheduleColumns; teacherOptions: string[]; at: number }> | undefined;

/** 清掉实例缓存（列改名时、测试之间） */
export function resetCaches() {
  columnsCache = undefined;
  columnsInFlight = undefined;
}

/**
 * 按字段 ID 找课表三列的当前列名（有人改了列名也跟得上），顺手拿「老师」多选的选项。实例内缓存 10 分钟。
 * 三列里有一列按 ID 都找不到（被删了）就报错：宁可让这次事件失败重推、日志里看得见，也不能静默漏提醒。
 */
async function scheduleColumns(deps: Deps) {
  if (columnsCache && deps.now() - columnsCache.at < 600_000) return columnsCache;
  // 同一次请求里几处同时要（打开网站时老师名单和查未来课并行）只读一次字段
  columnsInFlight ??= readScheduleColumns(deps).finally(() => {
    columnsInFlight = undefined;
  });
  return columnsInFlight;
}

async function readScheduleColumns(deps: Deps) {
  const fields = await deps.feishu.listFields(scheduleTable(deps.config));
  const ids = keyIds(deps.config);
  const byId = new Map(fields.map((f) => [f.field_id, f]));
  const missing = (Object.entries(ids) as Array<[keyof typeof ids, string]>).filter(([, id]) => !byId.has(id)).map(([key]) => DEFAULT_COLUMNS[key]);
  if (missing.length) throw new Error(`课表里按字段 ID 找不到：${missing.join("、")}（检查 KEY_FIELD_IDS）`);
  const byName = new Set(fields.map((f) => f.field_name));
  const optional = (name: string) => (byName.has(name) ? name : "");
  const columns: ScheduleColumns = {
    teacher: byId.get(ids.teacher)!.field_name,
    student: byId.get(ids.student)!.field_name,
    startsAt: byId.get(ids.startsAt)!.field_name,
    endsAt: optional(DEFAULT_COLUMNS.endsAt),
    courseType: optional(DEFAULT_COLUMNS.courseType),
    mode: optional(DEFAULT_COLUMNS.mode),
  };
  const teacherOptions = (byId.get(ids.teacher)!.property?.options ?? []).map((o) => o.name.trim()).filter(Boolean);
  columnsCache = { columns, teacherOptions, at: deps.now() };
  return columnsCache;
}

// ---------- 黑名单读写 ----------

/** 读全部记录（含同一对的重复记录，删的时候要一起删） */
async function loadPairRecords(deps: Deps): Promise<Pair[]> {
  const records = await deps.feishu.listRecords(blacklistTable(deps.config));
  return records.map((r) => parsePair(r.record_id, r.fields)).filter((p) => p.teacher && p.studentId);
}

/** 同一对老师和学生只留最早那条（两位教务同时加、或有人在飞书表里手动重复加时会有多条） */
export async function loadPairs(deps: Deps): Promise<Pair[]> {
  const seen = new Set<string>();
  return (await loadPairRecords(deps))
    .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0))
    .filter((p) => {
      const key = `${p.teacher}|${p.studentId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** 老师名单就是课表「老师」多选的选项 */
export async function loadTeachers(deps: Deps): Promise<string[]> {
  const { teacherOptions } = await scheduleColumns(deps);
  return [...new Set(teacherOptions)].sort((a, b) => a.localeCompare(b, "zh-CN"));
}

export async function loadStudents(deps: Deps): Promise<Student[]> {
  const records = await deps.feishu.listRecords({ appToken: deps.config.scheduleAppToken, tableId: deps.config.studentTableId, fieldNames: [STUDENT_DISPLAY_FIELD] });
  const students: Student[] = [];
  for (const record of records) {
    const text = readText(record.fields[STUDENT_DISPLAY_FIELD]);
    if (!text) continue;
    students.push({ id: record.record_id, ...parseStudentLabel(text) });
  }
  return students.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

const RECORD_ID = /^rec[A-Za-z0-9]{2,40}$/;

/** 撤销删除时带回的原添加人和时间；由 handler 验过签名才传进来 */
export interface Restore {
  reason: string;
  addedBy: string;
  addedAt: number;
  studentName: string;
  studentCode: string;
}

export async function addPair(deps: Deps, input: { teacher?: unknown; studentId?: unknown; reason?: unknown }, me: string, restore?: Restore) {
  const teacher = typeof input.teacher === "string" ? input.teacher.trim() : "";
  const studentId = typeof input.studentId === "string" ? input.studentId.trim() : "";
  const reason = restore ? restore.reason : typeof input.reason === "string" ? input.reason.trim() : "";
  if (!teacher || teacher.length > 50) throw new InputError("请选择老师");
  if (!RECORD_ID.test(studentId)) throw new InputError("请选择学生");
  if (reason.length > 200) throw new InputError("原因最多 200 字");

  const pairs = await loadPairs(deps);
  let student: Student | undefined;
  if (restore) {
    // 撤销：按删除时签下的快照恢复，老师已从课表选项移除、学员记录已删的也能原样恢复
    student = { id: studentId, name: restore.studentName, code: restore.studentCode };
  } else {
    let [teachers, students] = await Promise.all([loadTeachers(deps), loadStudents(deps)]);
    if (!teachers.includes(teacher)) {
      // 老师选项缓存 10 分钟：刚在课表里加的老师先刷新一次再判断
      resetCaches();
      teachers = await loadTeachers(deps);
    }
    if (!teachers.includes(teacher)) throw new InputError(`课表里没有叫「${teacher}」的老师`);
    student = students.find((s) => s.id === studentId);
    if (!student) throw new InputError("学员信息里找不到这位学生");
  }
  const existing = pairs.find((p) => p.teacher === teacher && p.studentId === studentId);
  if (existing) return { pair: existing, duplicate: true as const, upcoming: await upcomingOrNull(deps, teacher, studentId) };

  const addedBy = restore?.addedBy ?? me;
  const addedAt = restore?.addedAt ?? deps.now();
  const record = await deps.feishu.createRecord({
    ...blacklistTable(deps.config),
    // 网络重试时飞书按 client_token 去重，不会建出两条
    clientToken: randomUUID(),
    fields: {
      [PAIR_FIELDS.teacher]: teacher,
      [PAIR_FIELDS.studentName]: `${student.name}-${student.code}`,
      [PAIR_FIELDS.studentId]: studentId,
      [PAIR_FIELDS.reason]: reason,
      [PAIR_FIELDS.addedBy]: addedBy,
      [PAIR_FIELDS.addedAt]: addedAt,
    },
  });
  const pair: Pair = { id: record.record_id, teacher, studentId, studentName: student.name, studentCode: student.code, reason, addedBy, addedAt };
  return { pair, duplicate: false as const, upcoming: await upcomingOrNull(deps, teacher, studentId) };
}

/** 已经写进黑名单了，查已排的课失败不能让「加入」报错；页面显示「查不到」 */
async function upcomingOrNull(deps: Deps, teacher: string, studentId: string): Promise<UpcomingLesson[] | null> {
  try {
    return await upcomingLessons(deps, teacher, studentId);
  } catch (error) {
    deps.log?.(`查已排的课失败：${errorText(error)}`);
    return null;
  }
}

/**
 * 删这一对：同一老师和学生的所有记录一起删，免得删了一条、重复的那条还在提醒。
 * 先删副本、最后删页面传来的那条：中途失败时那条还在，页面点「再试一次」会重新列出剩下的再删。
 * 那条已经不在了就当删过了。返回删掉的那一对（撤销时用），已经不在时返回 null。
 */
export async function removePair(deps: Deps, id: unknown): Promise<Pair | null> {
  if (typeof id !== "string" || !RECORD_ID.test(id)) throw new InputError("记录编号无效");
  const records = await loadPairRecords(deps);
  const target = records.find((p) => p.id === id);
  if (!target) return null;
  const copies = records.filter((p) => p.id !== id && p.teacher === target.teacher && p.studentId === target.studentId);
  for (const copy of copies) await deps.feishu.deleteRecord({ ...blacklistTable(deps.config), recordId: copy.id });
  await deps.feishu.deleteRecord({ ...blacklistTable(deps.config), recordId: id });
  return target;
}

// ---------- 已排的课 ----------

export function lessonUrl(config: Config, recordId: string): string {
  return `${config.feishuWebOrigin}/base/${config.scheduleAppToken}?table=${config.scheduleTableId}&record=${recordId}`;
}

/** 今天以后已排的课（可只看一位老师）。按天过滤只精确到天：取昨天以后，再在本地按此刻筛。 */
async function futureLessons(deps: Deps, teacher?: string): Promise<Lesson[]> {
  try {
    return await searchFuture(deps, teacher);
  } catch (error) {
    // 热实例里缓存的列名可能刚被改掉（飞书会拒绝旧列名）：按字段 ID 重新认一次再查
    resetCaches();
    deps.log?.(`查未来课失败，刷新列名后重试：${errorText(error)}`);
    return searchFuture(deps, teacher);
  }
}

async function searchFuture(deps: Deps, teacher?: string): Promise<Lesson[]> {
  const { columns } = await scheduleColumns(deps);
  const conditions = [{ field_name: columns.startsAt, operator: "isGreater", value: ["Yesterday"] }];
  // 多选上 is 是「完全等于」，会漏掉合课；contains 查回来再在本地按名字确认
  if (teacher) conditions.unshift({ field_name: columns.teacher, operator: "contains", value: [teacher] });
  const records = await deps.feishu.searchRecords({ ...scheduleTable(deps.config), fieldNames: columnNames(columns).filter(Boolean), filter: { conjunction: "and", conditions } });
  const now = deps.now();
  return records
    .map((r) => parseLesson(r.record_id, r.fields, columns))
    .filter((l) => l.startsAt !== null && l.startsAt >= now)
    .sort((a, b) => (a.startsAt as number) - (b.startsAt as number));
}

function toUpcoming(config: Config, lesson: Lesson): UpcomingLesson {
  return { recordId: lesson.recordId, startsAt: lesson.startsAt as number, students: lesson.studentIds.length, time: formatLessonTime(lesson.startsAt as number, lesson.endsAt), course: lesson.course, url: lessonUrl(config, lesson.recordId) };
}

/** 每一对在今天以后已排了哪些课：黑名单里新加的一对、或者事件漏掉的，靠这里在页面上露出来 */
export function matchUpcoming(config: Config, pairs: Pair[], lessons: Lesson[]): Record<string, UpcomingLesson[]> {
  const result: Record<string, UpcomingLesson[]> = {};
  for (const pair of pairs) {
    const hits = lessons.filter((l) => l.teachers.includes(pair.teacher) && l.studentIds.includes(pair.studentId));
    if (hits.length) result[pair.id] = hits.map((l) => toUpcoming(config, l));
  }
  return result;
}

export async function upcomingLessons(deps: Deps, teacher: string, studentId: string): Promise<UpcomingLesson[]> {
  const lessons = await futureLessons(deps, teacher);
  return lessons.filter((l) => l.teachers.includes(teacher) && l.studentIds.includes(studentId)).map((l) => toUpcoming(deps.config, l));
}

/** 网站打开时一次拿齐：黑名单、老师和学生候选、每对已排的课 */
export async function loadAll(deps: Deps) {
  // 已排的课查不到时名单照样给，页面把那一列显示成「查不到」，不当作「没有冲突」
  const [pairs, teachers, students, lessons] = await Promise.all([
    loadPairs(deps),
    loadTeachers(deps),
    loadStudents(deps),
    futureLessons(deps).catch((error: unknown) => {
      deps.log?.(`查已排的课失败：${errorText(error)}`);
      return null;
    }),
  ]);
  return { pairs, teachers, students, upcoming: lessons ? matchUpcoming(deps.config, pairs, lessons) : null };
}

// ---------- 群提醒 ----------

const sha40 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);

/**
 * 记账键（提醒记录的 uuid 列）= 事件 ID + 课程记录：飞书重推同一个事件不会再发；教务又改了这节课（新事件）仍撞，会再提醒。
 * 没有事件 ID 时退回「课程 + 撞的几对 + 上课时间」的哈希。发给飞书的消息 uuid 不在这里算，见 cardUuid（按整张卡的内容）。
 */
export function alertKeys(lesson: Lesson, pairs: Pair[], eventId?: string): { logKey: string; messageUuid: string } {
  // messageUuid 这里只作为没有事件 ID 时的记账回退键
  const messageUuid = sha40([lesson.recordId, pairs.map((p) => `${p.teacher}/${p.studentId}`).sort().join(","), lesson.startsAt].join("|"));
  return { logKey: eventId ? sha40(`event|${eventId}|${lesson.recordId}`) : messageUuid, messageUuid };
}

/** 消息 uuid 按要发的整张卡算：同一个 uuid 永远对应同一份内容（飞书的要求），内容一样的卡 1 小时内只出一张 */
export const cardUuid = (lessonRecordId: string, card: Record<string, unknown>) => sha40(`card|${lessonRecordId}|${JSON.stringify(card)}`);

/** lark_md 里拼进去的名字要转义，否则名字或原因里写 <at id=all></at> 就能 @ 全群 */
const md = (text: string) => text.replace(/[&<>*_~`[\]()]/g, (c) => `&#${c.charCodeAt(0)};`);

/** 一节课一张卡：撞了几位都写在同一张里；合课撞到不止一位老师时逐位写清是哪位老师和哪位学生 */
export function alertCard(input: { lesson: Lesson; pairs: Pair[]; config: Config; operatorOpenId?: string; duplicateNames?: ReadonlySet<string> }) {
  const { lesson, pairs, config } = input;
  const who = input.operatorOpenId && /^ou_[A-Za-z0-9]+$/.test(input.operatorOpenId) ? `<at id=${input.operatorOpenId}></at> ` : "";
  const teachers = [...new Set(pairs.map((p) => p.teacher))];
  const studentIds = [...new Set(pairs.map((p) => p.studentId))];
  const label = (p: Pair) => studentLabel({ name: p.studentName, code: p.studentCode }, input.duplicateNames);
  const names = (list: Pair[]) => list.map((p) => `**${md(label(p))}**`).join("、");
  const headline =
    teachers.length > 1
      ? `这节课 ${lesson.teachers.length} 位老师合上，${teachers.map((t) => `**${md(t)}** 和 ${names(pairs.filter((p) => p.teacher === t))}`).join("；")} 在排课黑名单里。`
      : lesson.studentIds.length > 1
        ? `这节课 ${lesson.studentIds.length} 位学生里，${names(pairs)} 在 **${md(teachers[0])}** 的黑名单里。`
        : `**${md(teachers[0])}** 和 ${names(pairs)} 在排课黑名单里。`;
  // 原因是教务手填的，整段用 plain_text，不经过 markdown
  const reasonLabel = (p: Pair) => (teachers.length > 1 ? `${p.teacher} × ${label(p)}` : label(p));
  const reason = pairs.length === 1 ? pairs[0].reason || "未填" : pairs.map((p) => `${reasonLabel(p)}：${p.reason || "未填"}`).join("\n");
  const rows = [`**上课**　${formatLessonTime(lesson.startsAt as number, lesson.endsAt)}`, lesson.course ? `**课程**　${md(lesson.course)}` : ""].filter(Boolean);
  // 链接只带唯一的那位老师 / 那位学生，几位时不带，让页面列出全部
  const query = [teachers.length === 1 ? `teacher=${encodeURIComponent(teachers[0])}` : "", studentIds.length === 1 ? `student=${encodeURIComponent(studentIds[0])}` : ""].filter(Boolean).join("&");
  const blacklistUrl = query ? `${config.siteUrl}?${query}` : config.siteUrl;
  return {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: { tag: "plain_text", content: "这节课不能排，请改掉" } },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: `${who}${headline}` } },
      { tag: "div", text: { tag: "lark_md", content: rows.join("\n") } },
      { tag: "div", text: { tag: "plain_text", content: `原因　${reason}` } },
      {
        tag: "action",
        actions: [
          { tag: "button", type: "primary", text: { tag: "plain_text", content: "打开这节课" }, url: lessonUrl(config, lesson.recordId) },
          { tag: "button", type: "default", text: { tag: "plain_text", content: "查看黑名单" }, url: blacklistUrl },
        ],
      },
    ],
  };
}

interface AlertRow {
  id: string;
  status: string;
  at: number;
  /** 首次登记定下的消息 uuid 和卡片：同一事件重推 / 并发时都发这一张，飞书 1 小时内去重 */
  messageUuid?: string;
  card?: Record<string, unknown>;
  /** 待核对的私信至少送到一个人了 */
  notified?: boolean;
}

/** 一次把这批课的记账键都查出来（每次查 20 个，用 or），已发送的直接跳过，不用逐课查 */
async function findAlerts(deps: Deps, keys: string[]): Promise<Map<string, AlertRow>> {
  const found = new Map<string, AlertRow>();
  for (let i = 0; i < keys.length; i += 20) {
    const rows = await deps.feishu.searchRecords({
      ...alertTable(deps.config),
      fieldNames: [ALERT_FIELDS.uuid, ALERT_FIELDS.status, ALERT_FIELDS.sentAt, ALERT_FIELDS.deliveredAt, ALERT_FIELDS.messageUuid, ALERT_FIELDS.card, ALERT_FIELDS.notified],
      filter: { conjunction: "or", conditions: keys.slice(i, i + 20).map((key) => ({ field_name: ALERT_FIELDS.uuid, operator: "is", value: [key] })) },
    });
    for (const row of rows) {
      const key = readText(row.fields[ALERT_FIELDS.uuid]);
      const next = rowOf(row);
      // 并发时同一个键可能有两行：按「已发送 > 待核对 > 发送中 > 待发送 > 发送失败」认最靠前的
      const prev = found.get(key);
      if (!prev || STATUS_RANK.indexOf(next.status) < STATUS_RANK.indexOf(prev.status)) found.set(key, next);
    }
  }
  return found;
}

const STATUS_RANK: string[] = [ALERT_STATUS.sent, ALERT_STATUS.check, ALERT_STATUS.superseded, ALERT_STATUS.sending, ALERT_STATUS.queued, ALERT_STATUS.failed, ""];

function rowOf(row: { record_id: string; fields: Record<string, unknown> }): AlertRow {
  let card: Record<string, unknown> | undefined;
  try {
    card = JSON.parse(readText(row.fields[ALERT_FIELDS.card]) || "null") ?? undefined;
  } catch {
    card = undefined;
  }
  return { id: row.record_id, status: effectiveStatus(row.fields), at: Number(row.fields[ALERT_FIELDS.sentAt]) || 0, messageUuid: readText(row.fields[ALERT_FIELDS.messageUuid]) || undefined, card, notified: readText(row.fields[ALERT_FIELDS.notified]) === "是" };
}

/** 记账键 → 固定的 client_token（uuid 格式）：同一事件同一节课并发处理两次时飞书只建一份，跟同批别的课无关 */
function stableToken(key: string): string {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** 飞书「消息正在发送中」：结果未知，按网络断在半路处理（不能当拒发重发） */
const IN_PROGRESS_CODES = new Set([230049]);
/** 飞书明确回了错误码（拒发、机器人不在群里、限流…）：确定没发出去，可以放心重发 */
const definitelyNotSent = (error: unknown) =>
  error instanceof FeishuApiError && typeof error.code === "number" && error.code !== 0 && !IN_PROGRESS_CODES.has(error.code) && (error.status ?? 400) < 500;

/** 同一个错误码一小时只私信一次（实例内记，冷启动后可能多发一条，可以接受） */
const notified = new Map<string, number>();
/** 返回有没有至少一个人收到；收到了才开始节流，全失败下次还会再试 */
async function notifyDevs(deps: Deps, key: string, text: string): Promise<boolean> {
  const last = notified.get(key);
  if (last !== undefined && deps.now() - last < 3600_000) return true;
  let ok = false;
  for (const openId of deps.config.alertOpenIds ?? []) {
    ok = (await deps.feishu.sendText({ openId, text }).then(() => true).catch(() => false)) || ok;
  }
  if (ok) notified.set(key, deps.now());
  else deps.log?.(`私信没发出去（${key}）：${text}`);
  return ok;
}

/** 测试之间清掉私信节流 */
export function resetNotified() {
  notified.clear();
}

interface Conflict {
  lesson: Lesson;
  hits: Pair[];
  keys: { logKey: string; messageUuid: string };
  row?: AlertRow;
}

const alertFields = (c: Conflict, status: string, now: number, card: Record<string, unknown>, messageUuid: string) => ({
  [ALERT_FIELDS.uuid]: c.keys.logKey,
  [ALERT_FIELDS.lesson]: c.lesson.recordId,
  [ALERT_FIELDS.pairs]: c.hits.map((p) => `${p.teacher} × ${studentLabel({ name: p.studentName, code: p.studentCode })}`).join("、"),
  [ALERT_FIELDS.startsAt]: c.lesson.startsAt,
  [ALERT_FIELDS.sentAt]: now,
  [ALERT_FIELDS.status]: status,
  [ALERT_FIELDS.messageUuid]: messageUuid,
  [ALERT_FIELDS.card]: JSON.stringify(card),
});

/**
 * 课表记录变更（feedback-api 收到飞书事件后转过来）：只看新增、或改了老师 / 学生 / 上课时间的记录，
 * 回读这几条课（事件里的值不全，也不可信），撞黑名单就往教务群发卡片。全程只读写飞书，不碰数据库。
 *
 * 提醒记录（持久去重，状态流转）：
 * - 新冲突逐课登记成「待发送」，同时定下这张卡的消息 uuid 和内容（重推、并发都发这一张；`npm run alerts` 能看到没发的）；
 * - 按开课先后一节一节：登记 → 只给这一节标「发送中」→ 发卡 → 立刻标「已发送」写送达时间；
 * - 被拒或结果未知都留在「发送中」：55 分钟内重推用同一个 uuid 再发（飞书去重）；超过 55 分钟标「待核对」、私信，不再重发。
 * 一节课发失败不影响别的课；有失败就回 failed>0，feedback-api 回非 200 让飞书重推。发卡超过 45 秒预算时剩下的留给重推。
 */
export async function handleScheduleChange(deps: Deps, input: { actions: RecordAction[]; operatorOpenId?: string; eventId?: string }) {
  const actions = Array.isArray(input.actions) ? input.actions : [];
  const result = { checked: 0, alerts: 0, skipped: 0, failed: 0 };
  const log = (r: typeof result) => {
    deps.log?.(`课表变更 event=${input.eventId ?? "-"} 动作 ${actions.length} 查 ${r.checked} 发 ${r.alerts} 跳过 ${r.skipped} 失败 ${r.failed}`);
    return r;
  };
  if (actions.length === 0) return result;
  const watched = new Set(Object.values(keyIds(deps.config)));
  const recordIds = [...new Set(actions.filter((a) => isRelevantAction(a, watched)).map((a) => a.record_id as string))].filter((id) => RECORD_ID.test(id));
  if (recordIds.length === 0) return result;

  const started = deps.now();
  const [first, got, pairs] = await Promise.all([scheduleColumns(deps), deps.feishu.batchGetRecords({ ...scheduleTable(deps.config), recordIds }), loadPairs(deps)]);
  let columns = first.columns;
  // 有记录缺了缓存里的关键列名：可能是热实例里列刚被改名（也可能只是格子空着），按字段 ID 重新认一次（一次飞书调用）
  if (got.records.some((r) => !(columns.teacher in r.fields) || !(columns.student in r.fields) || !(columns.startsAt in r.fields))) {
    resetCaches();
    columns = (await scheduleColumns(deps)).columns;
  }
  // 没权限读的、请求了却没有任何说法的，都算失败（让飞书重推、日志里看得见）；只有明确「已删除」的跳过
  const explained = new Set([...got.records.map((r) => r.record_id), ...got.forbidden, ...got.absent]);
  const unexplained = recordIds.filter((id) => !explained.has(id));
  if (got.forbidden.length || unexplained.length) {
    result.failed += got.forbidden.length + unexplained.length;
    deps.log?.(`读不到这些课：没权限 ${got.forbidden.join(",") || "-"}；没返回 ${unexplained.join(",") || "-"}`);
  }
  const now = deps.now();
  result.checked = got.records.length;
  const conflicts: Conflict[] = got.records
    .map((record) => {
      const lesson = parseLesson(record.record_id, record.fields, columns);
      const hits = findConflicts(lesson, pairs, now);
      return { lesson, hits, keys: alertKeys(lesson, hits, input.eventId) };
    })
    .filter((c) => c.hits.length > 0)
    // 近的先处理；同一时间按记账键排
    .sort((a, b) => (a.lesson.startsAt as number) - (b.lesson.startsAt as number) || a.keys.logKey.localeCompare(b.keys.logKey));

  if (conflicts.length === 0 || !deps.config.chatId) {
    for (const c of conflicts) deps.log?.(`黑名单冲突（未配置群，未发送）：${c.lesson.recordId} ${c.hits.map((p) => `${p.teacher} × ${p.studentName}`).join("、")}`);
    await settleStale();
    return log(result);
  }

  // 1. 对照提醒记录，分出要发的
  const rows = await findAlerts(deps, conflicts.map((c) => c.keys.logKey));
  const todo: Conflict[] = [];
  for (const c of conflicts) {
    c.row = rows.get(c.keys.logKey);
    const status = c.row?.status;
    if (status === ALERT_STATUS.sent || status === ALERT_STATUS.superseded || (status === ALERT_STATUS.check && c.row?.notified)) {
      result.skipped += 1;
    } else if (status === ALERT_STATUS.check || (status === ALERT_STATUS.sending && (!c.row?.messageUuid || !c.row?.card || now - (c.row as AlertRow).at >= 55 * 60_000))) {
      // 发送中超过 55 分钟（或升级前的老记录没存 uuid / 卡片，没法用同一张卡安全补发）：不知道送没送到，交给人核对。
      // 只补私信、不再发群卡；私信一个人都没收到就算失败，重推时再补
      try {
        const ok = await notifyDevs(deps, `check:${c.keys.logKey}`, `排课黑名单：课程 ${c.lesson.recordId} 的群提醒没能确认送达（标了「待核对」）。先在教务群里按这节课找一下有没有卡，确实没有再手动提醒教务。`);
        await deps.feishu.updateRecord({ ...alertTable(deps.config), recordId: (c.row as AlertRow).id, fields: { [ALERT_FIELDS.status]: ALERT_STATUS.check, [ALERT_FIELDS.notified]: ok ? "是" : "" } });
        if (status !== ALERT_STATUS.check) deps.log?.(`提醒待核对：${c.lesson.recordId} 发送结果未知，不再重发`);
        result[ok ? "skipped" : "failed"] += 1;
      } catch (error) {
        result.failed += 1;
        deps.log?.(`标待核对失败 ${c.lesson.recordId}：${errorText(error)}`);
      }
    } else {
      todo.push(c);
    }
  }

  // 2. 按开课先后一节一节来：登记（定下这张卡）→ 标「发送中」→ 发卡 → 标「已发送」写送达时间。
  //    - 同一张表并发写飞书会报 1254291，所以全部串行；每课一个固定 client_token：同一事件并发、内容一样时飞书返回先建的那条（两路发同一张卡），
//      内容不一样时飞书报错（2026-11-27 实测），这一路算失败，重推时查到先建的那条再接着走；
  //    - 每节开始前看时间预算（函数 60 秒超时、上游等 55 秒）：不够就停，还没碰的保持原状（没登记 / 待发送），算失败留给重推；
  //    - 只给马上要发的那一节标「发送中」，没尝试过的不会被误当成「可能发过」。
  let dup: Set<string> | undefined; // 要组新卡时才读学员信息，判断重名要不要写「无尾号」
  const cardOf = async (c: Conflict) => {
    dup ??= duplicateNames(await loadStudents(deps).catch(() => []));
    return alertCard({ lesson: c.lesson, pairs: c.hits, config: deps.config, operatorOpenId: input.operatorOpenId, duplicateNames: dup });
  };
  for (let i = 0; i < todo.length; i++) {
    const c = todo[i];
    if (deps.now() - started > SEND_BUDGET_MS) {
      result.failed += todo.length - i;
      deps.log?.(`时间预算用完，剩 ${todo.length - i} 节留给重推`);
      break;
    }
    try {
      if (!c.row) {
        const card = await cardOf(c);
        c.row = rowOf(await deps.feishu.createRecord({ ...alertTable(deps.config), clientToken: stableToken(c.keys.logKey), fields: alertFields(c, ALERT_STATUS.queued, now, card, cardUuid(c.lesson.recordId, card)) }));
        // 并发的另一路可能已经发完了（飞书按 client_token 返回了它那份）
        if (c.row.status === ALERT_STATUS.sent) {
          result.skipped += 1;
          continue;
        }
      }
      const row = c.row;
      // 登记、排队这段时间里课可能已经开始了：开课了就不发，没送达的账结清
      if ((c.lesson.startsAt as number) < deps.now()) {
        await deps.feishu.updateRecord({ ...alertTable(deps.config), recordId: row.id, fields: { [ALERT_FIELDS.status]: ALERT_STATUS.superseded } });
        result.skipped += 1;
        continue;
      }
      // 发首次登记的那张卡（同一个 uuid、同一份内容）；没存卡片的只可能是「待发送」的老记录（没发过），按现在的课表组一张
      const card = row.card ?? (await cardOf(c));
      const uuid = row.card && row.messageUuid ? row.messageUuid : cardUuid(c.lesson.recordId, card);
      // 发送时间是「首次尝试」：已经在发送中的保留原时间
      await deps.feishu.updateRecord({ ...alertTable(deps.config), recordId: row.id, fields: { [ALERT_FIELDS.status]: ALERT_STATUS.sending, [ALERT_FIELDS.sentAt]: row.status === ALERT_STATUS.sending ? row.at : deps.now() } });
      try {
        await deps.feishu.sendCard({ chatId: deps.config.chatId, card, uuid });
      } catch (error) {
        // 被拒也留在「发送中」：这一次被拒说明不了并发的另一次、或之前那次有没有送到。
        // 55 分钟内飞书重推会用同一张卡再发（送到过的飞书去重）；超过就标「待核对」私信，不会静默丢，也不会重复发
        if (definitelyNotSent(error)) {
          const code = (error as FeishuApiError).code;
          const hint =
            code === 99991400
              ? "是飞书限流，55 分钟内飞书重推时会用同一张卡自动补发，不用手动"
              : "① 先把排课机器人拉回教务群 / 改对 BLACKLIST_CHAT_ID；② 55 分钟内飞书重推会自动补发，别急着手动；③ 过了 1 小时 npm run alerts 里还有「待核对」的，先在群里按那节课找卡，确实没有再手动告诉教务";
          await notifyDevs(deps, `reject:${code}`, `排课黑名单：教务群的提醒被飞书拒了（错误码 ${code}：${errorText(error)}），课程 ${c.lesson.recordId}。${hint}。`);
        }
        throw error;
      }
      result.alerts += 1;
      try {
        await deps.feishu.updateRecord({ ...alertTable(deps.config), recordId: row.id, fields: { [ALERT_FIELDS.status]: ALERT_STATUS.sent, [ALERT_FIELDS.deliveredAt]: deps.now() } });
      } catch (error) {
        // 卡已经发出去了：这里失败不算失败。同一事件 1 小时内重推会用同一张卡再发（飞书去重）；之后会标待核对
        deps.log?.(`提醒已发但没记上状态：${c.lesson.recordId}：${errorText(error)}`);
      }
    } catch (error) {
      result.failed += 1;
      deps.log?.(`发提醒失败 event=${input.eventId ?? "-"} lesson=${c.lesson.recordId}：${errorText(error)}`);
    }
  }
  await settleStale();
  return log(result);

  async function settleStale() {
    // 3. 同一事件重推时，有的课已经改妥 / 删掉 / 开课了：它的旧账（没送达的待发送 / 发送中 / 待核对）结清成「已过期」，
    //    不用再发、也不用人核对。放在发卡之后，免得耽误临近开课的那几节
    if (input.eventId) {
      const stillConflicting = new Set(conflicts.map((c) => c.lesson.recordId));
      const settled = [...got.records.map((r) => r.record_id), ...got.absent].filter((id) => !stillConflicting.has(id));
      if (settled.length) {
        const keyOf = new Map(settled.map((id) => [sha40(`event|${input.eventId}|${id}`), id]));
        try {
          const stale = await findAlerts(deps, [...keyOf.keys()]);
          for (const [key, row] of stale) {
            if (row.status !== ALERT_STATUS.queued && row.status !== ALERT_STATUS.sending && row.status !== ALERT_STATUS.check) continue;
            await deps.feishu.updateRecord({ ...alertTable(deps.config), recordId: row.id, fields: { [ALERT_FIELDS.status]: ALERT_STATUS.superseded } });
            deps.log?.(`课程 ${keyOf.get(key)} 已经不撞了，旧提醒记录结清`);
          }
        } catch (error) {
          result.failed += 1;
          deps.log?.(`结清旧提醒记录失败：${errorText(error)}`);
        }
      }
    }
  }
}
