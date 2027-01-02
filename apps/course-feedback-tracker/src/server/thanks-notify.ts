/**
 * 感谢礼通知老师：评分定稿后才私信老师，避开深夜和上课前后，任意两条至少隔 30 秒。
 * 发不出去的留在飞书「感谢礼通知」队列表里，定时器补发。规则和文案见 docs/thanks-notify.md。
 */

export type Giver = "student" | "parent" | "both";

export interface ThanksNotice {
  taskId: string;
  teacherName: string;
  studentName: string;
  giver: Giver;
  /** 礼物 id；对不上 GIFTS 时按礼物名原文写 */
  giftId: string | null;
  giftLabel: string;
  note: string;
}

export const GIFTS: Record<string, { qty: string; that: string; item: string; emoji: string }> = {
  coffee: { qty: "一杯", that: "这杯", item: "咖啡", emoji: "☕" },
  flowers: { qty: "一束", that: "这束", item: "花", emoji: "💐" },
  cake: { qty: "一块", that: "这块", item: "蛋糕", emoji: "🍰" },
  pennant: { qty: "一面", that: "这面", item: "锦旗", emoji: "🏅" },
};

/** 历史记录只存礼物名：按后台默认名对回 id */
export const GIFT_ID_BY_LABEL: Record<string, string> = {
  请老师喝一杯: "coffee", 送老师一束花: "flowers", 给老师一点甜: "cake", 为老师送上荣誉: "pennant",
};

export function giverOf(task: { student_response_id: string | null; parent_response_id: string | null }): Giver {
  if (task.student_response_id && task.parent_response_id) return "both";
  return task.parent_response_id ? "parent" : "student";
}

const teacherCall = (name: string) => (/[A-Za-z]$/.test(name) ? `${name} 老师` : `${name}老师`);

export function thanksMessage(notice: ThanksNotice): { title: string; text: string } {
  const from = { student: "学生", parent: "家长", both: "学生和家长" }[notice.giver];
  const who = { student: `${notice.studentName}同学`, parent: `${notice.studentName}的家长`, both: `${notice.studentName}和家长` }[notice.giver];
  const gift = notice.giftId ? GIFTS[notice.giftId] : undefined;
  const title = gift
    ? `${teacherCall(notice.teacherName)}，你收到了${gift.qty}来自${from}的${gift.item} ${gift.emoji}`
    : `${teacherCall(notice.teacherName)}，你收到了来自${from}的「${notice.giftLabel}」`;
  const text = [
    "你的辛苦有被看见！",
    `${who}送了你${gift ? gift.qty + gift.item : `「${notice.giftLabel}」`}，谢谢你一直以来的用心。礼物会辛苦教务老师代劳，过几天送到你手上。`,
    `TA 还悄悄写了一句：\n「${notice.note}」`,
    `愿${gift ? gift.that + gift.item : "这份心意"}让你今天多一点开心 😊`,
  ].join("\n\n");
  return { title, text };
}

const MD_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "*": "&#42;", "_": "&#95;", "~": "&#126;", "`": "&#96;", "[": "&#91;", "]": "&#93;" };
const escapeMd = (value: string) => value.replace(/[&<>*_~`[\]]/g, (char) => MD_ESCAPES[char]);

/**
 * 每段一个 div。第二段「谁送了你什么」加粗（用户 12-11 要求），其余用 plain_text：
 * 感谢语和名字是学生写的，不解析 markdown 和 @。队列里存的是纯文字，加粗在这里做，已进队列的也生效。
 */
export function thanksCard(message: { title: string; text: string }): Record<string, unknown> {
  const elements = message.text.split("\n\n").map((paragraph, index) => {
    const end = paragraph.indexOf("，");
    if (index === 1 && paragraph.includes("送了你") && end > 0) {
      return { tag: "div", text: { tag: "lark_md", content: `**${escapeMd(paragraph.slice(0, end))}**${escapeMd(paragraph.slice(end))}` } };
    }
    return { tag: "div", text: { tag: "plain_text", content: paragraph } };
  });
  return {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: { tag: "plain_text", content: message.title } },
    elements,
  };
}

// ---- 什么时候能发 ----

export const COOLDOWN_MS = 30_000;
export const LESSON_BUFFER_MS = 10 * 60_000;
const SEND_FROM_HOUR = 8;
const SEND_UNTIL_HOUR = 22;
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

export interface Lesson {
  startMs: number;
  endMs: number;
  cancelled: boolean;
}

export function isQuietHours(nowMs: number): boolean {
  const hour = new Date(nowMs + SHANGHAI_OFFSET_MS).getUTCHours();
  return hour < SEND_FROM_HOUR || hour >= SEND_UNTIL_HOUR;
}

/** 课前 10 分钟到下课后 10 分钟之间的课；临时取消的不算 */
export function busyLesson(nowMs: number, lessons: Lesson[]): Lesson | null {
  return lessons.find((lesson) => !lesson.cancelled &&
    lesson.startMs - LESSON_BUFFER_MS <= nowMs && nowMs < lesson.endMs + LESSON_BUFFER_MS) ?? null;
}

const clock = (ms: number) => new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(11, 16);

// ---- 队列与发送 ----

export type QueueStatus = "待发" | "已发" | "发不了";

export interface QueueRow {
  recordId: string;
  taskId: string;
  teacher: string;
  student: string;
  title: string;
  text: string;
  status: QueueStatus;
  reason: string;
  attempts: number;
  submittedMs: number;
}

export interface QueuePatch {
  status?: QueueStatus;
  reason?: string;
  sentMs?: number;
  attempts?: number;
}

export interface NotifyDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  queue: {
    byTask(taskId: string): Promise<QueueRow | null>;
    add(row: Omit<QueueRow, "recordId">): Promise<QueueRow>;
    pending(): Promise<QueueRow[]>;
    /** 最近一条发出的时间（只看近一天）；没有为 null */
    lastSentMs(): Promise<number | null>;
    update(recordId: string, patch: QueuePatch): Promise<void>;
  };
  /** 老师信息表里的飞书账号；表里找不到这位老师为 null */
  teacher(name: string): Promise<{ openId: string | null; active: boolean } | null>;
  /** 这位老师今天前后的课 */
  lessons(name: string, nowMs: number): Promise<Lesson[]>;
  send(openId: string, card: Record<string, unknown>): Promise<void>;
  alert(text: string): Promise<void>;
}

const MAX_ATTEMPTS = 3;

export async function enqueue(deps: NotifyDeps, notice: ThanksNotice): Promise<QueueRow> {
  const existing = await deps.queue.byTask(notice.taskId);
  if (existing) return existing;
  const { title, text } = thanksMessage(notice);
  return deps.queue.add({
    taskId: notice.taskId, teacher: notice.teacherName, student: notice.studentName, title, text,
    status: "待发", reason: "等待评分定稿", attempts: 0, submittedMs: deps.now(),
  });
}

type Outcome = "sent" | "held" | "failed";

async function hold(deps: NotifyDeps, row: QueueRow, reason: string): Promise<Outcome> {
  reason = `${RELEASED} · ${reason}`;
  if (row.reason !== reason) await deps.queue.update(row.recordId, { reason });
  return "held";
}

async function giveUp(deps: NotifyDeps, row: QueueRow, reason: string, attempts = row.attempts): Promise<Outcome> {
  await deps.queue.update(row.recordId, { status: "发不了", reason, attempts });
  await deps.alert(`感谢礼通知没能发给${row.teacher}（${row.student}送的）：${reason}。请线下转告老师，队列表里能看到原文。`).catch(() => undefined);
  return "failed";
}

/**
 * 试着发一条，等够 30 秒间隔再发。
 * lastSent 是共享的「上一条发出时间」，发出后就地更新。
 */
async function attempt(deps: NotifyDeps, row: QueueRow, lastSent: { ms: number | null }): Promise<Outcome> {
  if (isQuietHours(deps.now())) return hold(deps, row, "不在 8:00–22:00，早上补发");
  const teacher = await deps.teacher(row.teacher);
  if (!teacher) return giveUp(deps, row, "老师信息表里找不到这位老师");
  if (!teacher.active) return giveUp(deps, row, "老师已离职");
  if (!teacher.openId) return giveUp(deps, row, "老师信息表里没有飞书账号");
  const lesson = busyLesson(deps.now(), await deps.lessons(row.teacher, deps.now()));
  if (lesson) return hold(deps, row, `正在上课（${clock(lesson.endMs)} 下课），下课后补发`);
  const gap = lastSent.ms === null ? 0 : lastSent.ms + COOLDOWN_MS - deps.now();
  if (gap > 0) await deps.sleep(gap);
  try {
    await deps.send(teacher.openId, thanksCard(row));
  } catch (error) {
    const attempts = row.attempts + 1;
    const why = error instanceof Error ? error.message : String(error);
    if (attempts >= MAX_ATTEMPTS) return giveUp(deps, row, `连续 ${attempts} 次发送失败：${why}`, attempts);
    await deps.queue.update(row.recordId, { attempts, reason: `${RELEASED} · 发送失败，稍后重试：${why}` });
    return "failed";
  }
  lastSent.ms = deps.now();
  try {
    await deps.queue.update(row.recordId, { status: "已发", reason: "", sentMs: lastSent.ms });
  } catch (error) {
    // 已经发出去了：这一行还是「待发」，下次会再发一遍
    console.error("[thanks-notify] 已发出但没能标成已发，可能重发", row.taskId, error);
  }
  return "sent";
}

// taskId 的月份来自 createStableTaskId。只在定稿时放行，补发定时器不唤醒数据库。
const RELEASED = "已定稿";
export async function releaseThanks(deps: NotifyDeps, courseMonth: string) {
  const prefix = `ft_${courseMonth.replace("-", "")}_`;
  for (const row of await deps.queue.pending()) {
    if (row.taskId.startsWith(prefix) && !row.reason.startsWith(RELEASED)) {
      await deps.queue.update(row.recordId, { reason: RELEASED });
    }
  }
}

/** 同一位老师的几条不挨着：按送出顺序轮流取各位老师的下一条。 */
export function interleave(rows: QueueRow[]): QueueRow[] {
  const byTeacher = new Map<string, QueueRow[]>();
  for (const row of [...rows].sort((a, b) => a.submittedMs - b.submittedMs)) {
    byTeacher.set(row.teacher, [...(byTeacher.get(row.teacher) ?? []), row]);
  }
  const lanes = [...byTeacher.values()];
  const order: QueueRow[] = [];
  for (let i = 0; lanes.some((lane) => i < lane.length); i += 1) {
    for (const lane of lanes) if (i < lane.length) order.push(lane[i]);
  }
  return order;
}

/** 定时器 / 补发脚本：把队列里能发的发掉。budgetMs 到了就停（云函数有超时），剩下的下次再发。 */
export async function drain(deps: NotifyDeps, budgetMs = Infinity) {
  const result = { sent: 0, held: 0, failed: 0, left: 0 };
  if (isQuietHours(deps.now())) return result;
  const rows = interleave((await deps.queue.pending()).filter((row) => row.reason.startsWith(RELEASED)));
  if (!rows.length) return result;
  const started = deps.now();
  const lastSent = { ms: await deps.queue.lastSentMs() };
  const busyTeachers = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const wait = lastSent.ms === null ? 0 : Math.max(0, lastSent.ms + COOLDOWN_MS - deps.now());
    if (deps.now() + wait - started > budgetMs) {
      result.left = rows.length - index;
      break;
    }
    if (busyTeachers.has(row.teacher)) {
      result.held += 1;
      continue;
    }
    try {
      const outcome = await attempt(deps, row, lastSent);
      if (outcome === "held") busyTeachers.add(row.teacher);
      result[outcome] += 1;
    } catch (error) {
      // 读老师表、课表或写队列出错：这一行留着下次再试，不挡后面的
      console.error("[thanks-notify] 补发出错", row.taskId, error);
      result.failed += 1;
    }
  }
  return result;
}
