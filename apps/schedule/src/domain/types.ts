/**
 * 菁仕课表的数据形状。
 *
 * 一个「日程」（Entry）是大家看到的一件事：一节班课、一场例会、一段占用。
 * 飞书课表里它可能是好几行：班课一个学生一行（各有单价和取消），例会一位老师一行。
 * 所以日程下面挂「席位」（Seat），一个席位正好对应飞书一行，写回去不丢东西。
 */

export type Kind = "one" | "group" | "drill" | "evening" | "exam" | "team" | "duo" | "parent" | "consult" | "block";
export type Family = "lesson" | "meeting" | "block";

export const KINDS: Record<Kind, { label: string; family: Family }> = {
  one: { label: "一对一", family: "lesson" },
  group: { label: "班课", family: "lesson" },
  drill: { label: "刷题自习", family: "lesson" },
  evening: { label: "晚托班", family: "lesson" },
  exam: { label: "考试模考", family: "lesson" },
  team: { label: "老师会议", family: "meeting" },
  duo: { label: "一对一会议", family: "meeting" },
  parent: { label: "家长会议", family: "meeting" },
  consult: { label: "咨询面谈", family: "meeting" },
  block: { label: "占用", family: "block" },
};
export const FAMILIES: Record<Family, string> = { lesson: "课程", meeting: "会议", block: "占用" };
export const familyOf = (kind: Kind) => KINDS[kind].family;

/** 「临时取消」的五个选项，原文写回飞书，由 billing-core 计费 */
export const CANCEL_TIERS = ["0h-70%", "2h-50%", "6h-30%", "学生病假-0%", "提前取消-0%"] as const;
export type CancelTier = (typeof CANCEL_TIERS)[number];
/** 给人看的说法；写回飞书的还是原文 */
export const TIER_TEXT: Record<string, string> = { "": "正常上课", "0h-70%": "临上课取消，收 70%", "2h-50%": "不到 2 小时，收 50%", "6h-30%": "不到 6 小时，收 30%", "学生病假-0%": "病假，不收", "提前取消-0%": "提前取消，不收" };
export const PLACES = ["文定", "滨江", "杨浦", "松江", "徐滨", "网课"];
export const ONLINE = "网课";

export interface Seat {
  /** 飞书 record_id。录课、报告、反馈都用它当主键，新建后必须尽快拿到 */
  rid: string | null;
  /** 老师的课表名 */
  teachers: string[];
  /** 学员信息的 record_id */
  students: string[];
  /** 下面几项是飞书原文，原样保留：下游按字符串匹配 */
  types: string[];
  method: string;
  price: string;
  cancel: string;
  promo: string;
  info: string;
  /** 时差（小时，相对北京） */
  tz: number | null;
  /** 老师-日历：日历同步认这个人 */
  calendar: string;
}

export interface Entry {
  id: string;
  kind: Kind;
  title: string;
  startsAt: number;
  endsAt: number;
  place: string;
  seats: Seat[];
  /** 每改一次加一，保存时核对，防止两位教务互相覆盖 */
  rev: number;
  seriesId?: string | null;
}

export type EntryInput = Omit<Entry, "id" | "rev"> & { id?: string };

export const teachersOf = (e: Pick<Entry, "seats">) => [...new Set(e.seats.flatMap((s) => s.teachers))];
export const studentsOf = (e: Pick<Entry, "seats">) => [...new Set(e.seats.flatMap((s) => s.students))];
export const isCancelled = (e: Pick<Entry, "seats">) => e.seats.length > 0 && e.seats.every((s) => s.cancel !== "");

export interface Person {
  /** 老师 = 课表名；学生 = 学员信息 record_id */
  id: string;
  role: "teacher" | "student";
  name: string;
  /** 学号尾号或手机尾号，同名时区分 */
  code?: string;
  /** 飞书 open_id，日历同步和通知用 */
  openId?: string;
  subjects?: string[];
  active: boolean;
}

/** 一份下月排课草稿：发布之前不进正式课表，也不写飞书 */
export type PlanStatus = "draft" | "sent" | "changes" | "confirmed" | "published";
export const PLAN_STATUS: Record<PlanStatus, string> = { draft: "没发", sent: "等家长回复", changes: "家长想改", confirmed: "家长已确认", published: "已进课表" };

/** 发过又改了、还没再发：家长那边正等着，要和「没发」分开 */
export const planState = (p: Pick<Plan, "status" | "sentAt">): PlanStatus | "stale" => (p.status === "draft" && p.sentAt ? "stale" : p.status);
export const planLabel = (p: Pick<Plan, "status" | "sentAt">) => { const s = planState(p); return s === "stale" ? "改了没发" : PLAN_STATUS[s]; };
const PLAN_ORDER = ["stale", "changes", "confirmed", "sent", "draft", "published"];
/** 要教务动手的排前面 */
export const byPlan = (a: Plan, b: Plan) => PLAN_ORDER.indexOf(planState(a)) - PLAN_ORDER.indexOf(planState(b)) || (b.repliedAt ?? 0) - (a.repliedAt ?? 0);

export interface PlanItem {
  id: string;
  kind: Kind;
  title: string;
  startsAt: number;
  endsAt: number;
  place: string;
  teachers: string[];
  types: string[];
  method: string;
  price: string;
  /** 家长对这一节的回复 */
  reply?: { ok: boolean; note: string } | null;
  /** 发布后对应的正式日程 */
  entryId?: string | null;
}
export interface Plan {
  id: string;
  studentId: string;
  month: string;
  status: PlanStatus;
  items: PlanItem[];
  /** 家长的整体留言 */
  message: string;
  note: string;
  sentAt: number | null;
  repliedAt: number | null;
  /** 发布前是什么状态，撤回发布时用 */
  publishedFrom?: PlanStatus;
  /** 上一次发给家长之前的样子：发错了能撤回，家长上次说了什么也还查得到 */
  /** 刚加进来的几节和加之前的状态，撤回时用；null = 加之前没有这份草稿 */
  added?: { ids: string[]; status: PlanStatus | null };
  /** 家长确认之后，因放假又拿掉了几节 */
  cut?: number;
  /** 放假拿掉的那几节，不放假了放回来 */
  rested?: PlanItem[];
  before?: Pick<Plan, "status" | "items" | "message" | "note" | "sentAt" | "repliedAt">;
  rev: number;
}

/** 请假 / 调课申请：老师和家长只提交，教务处理完课表才变 */
export type RequestStatus = "open" | "done" | "rejected" | "withdrawn";
export interface ChangeRequest {
  id: string;
  entryId: string;
  /** 申请人：老师课表名或学生 record_id */
  personId: string;
  role: "teacher" | "student";
  kind: "leave" | "move";
  reason: "personal" | "sick";
  note: string;
  /** 提交那一刻的收费档位，之后处理多晚都按它 */
  tier: string;
  createdAt: number;
  /** 批的时候改了课表哪几条记录，「处理过」里靠它撤回 */
  logs?: string[];
  closedAt?: number;
  /** 提交时那节课是什么样。课后来又改了，记录里还是当时的 */
  about?: string;
  /** 对方自己挑的几个开始时间，按先后 */
  want?: number[];
  status: RequestStatus;
  reply: string;
  /** 处理完课表变成了什么样 */
  result?: string;
}

/** 一处改动：人手动改、AI 提议、草稿发布，都走这一种，同一条写入路径 */
export type Change =
  | { op: "create"; entry: EntryInput }
  | { op: "update"; id: string; rev: number; entry: EntryInput }
  | { op: "remove"; id: string; rev: number };

export interface LogRow {
  id: string;
  at: number;
  actor: string;
  /** manual / ai / plan / feishu / undo */
  via: string;
  summary: string;
  entryId: string;
  before: Entry | null;
  after: Entry | null;
}
