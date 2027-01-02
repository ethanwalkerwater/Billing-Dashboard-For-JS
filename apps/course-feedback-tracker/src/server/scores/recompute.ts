import { courseMonthToCollectionMonth } from "../../domain";
import type { LessonRow } from "../../domain";
import { applyFrozenLessons, keepCourseLessons } from "../export/csv";
import type { NameAlias } from "../tasks/types";

/**
 * 从这个课程月份起，老师分数由评分脚本按快照计算，并且重复反馈保留第一份（与问卷跟踪的任务占位一致）。
 * 之前的月份已经对外公布过，是导入的定稿（feedback_score_results.source = history），不自动重算。
 */
export const LIVE_SCORES_FROM = "2026-09";

/** 评分脚本或入参口径变了就加一，所有未定稿月份下次刷新时会重算。 */
// 2：只按「课程」算课时和权重（咨询、考试、会议、自习、作业等不算），见 domain/lesson-kind.ts
// 3：4 分算 5 分的两条规则（连续打 4 分、评分标准高），见 functions/feedback-score/index.py
// 4：答卷按「反馈课程月份」归属（可以月中提前评）；评价过的学生-老师课时定稿（applyFrozenLessons）
// 5：顺带算官网「课堂体验」三项偏好（preferences），见 functions/feedback-score/index.py
// 6：评分标准高改看超过 3 个历史课程月份的原始分，允许不连续、持续触发
// 7：覆盖率 / 加权课时不含「不统计的学生」
// 8：课表「老师」改多选，合上的课每位老师各记全部课时（评分脚本按「、」拆老师；定稿按记录ID+老师）
// 9：学生 / 家长分项只给两方都没评的学生补均分（总分不变）
export const SCORE_ENGINE_VERSION = "9";

export interface PriorDetailRow {
  student: string;
  teacher: string;
  matched: boolean;
  scores: Record<string, number | null>;
}

export interface ScoreHistoryMonth {
  course_month: string;
  detail: PriorDetailRow[];
}

export interface ScoreRequest {
  courseMonth: string;
  scheduleCsv: string;
  feedbackCsv: string;
  dedupeKeep: "first" | "last";
  aliases: NameAlias[];
  teacherNames: string[];
  /** 本月之前所有已存月份的原始明细，含 5 分；不能把 adjusted 当作原始分 */
  priorDetails: ScoreHistoryMonth[];
  /** 工作台「不统计的学生」，覆盖率和加权课时都不算他们 */
  excludedStudents: string[];
}

/** 老师 → 偏好维度 → 「偏右侧选择 × 课时」的和、课时和、份数 */
export type MonthPreferences = Record<string, Record<string, { weighted: number; hours: number; responses: number }>>;

export interface ScoreResponse {
  ok: boolean;
  error?: string;
  teachers?: unknown[];
  stats?: Record<string, unknown>;
  detail?: unknown[];
  preferences?: MonthPreferences;
}

export interface StoredResult {
  course_month: string;
  status: "draft" | "final";
  source: "live" | "history";
  teachers: unknown[];
  stats: Record<string, unknown>;
  detail: unknown[];
  /** 导入的历史月份由补算脚本单独写这一列 */
  preferences?: MonthPreferences;
  error: string | null;
  inputs_hash: string | null;
  computed_at: string;
  published_at?: string;
  published_by?: string;
}

export interface ScoreStore {
  snapshot(kind: "schedule" | "feedback", month: string): Promise<string | undefined>;
  result(courseMonth: string): Promise<Pick<StoredResult, "status" | "source" | "inputs_hash"> | undefined>;
  saveResult(row: StoredResult): Promise<void>;
  aliases(): Promise<NameAlias[]>;
  teacherNames(): Promise<string[]>;
  /** 「课程类型」页的手动设定 */
  courseTypeOverrides(): Promise<Map<string, boolean>>;
  /** 一次读取本月之前的原始明细，避免逐月发请求 */
  history(beforeMonth: string): Promise<ScoreHistoryMonth[]>;
  /** 这一轮（收集月份）里有人评价过、课时已定稿的任务 */
  frozenLessons(collectionMonth: string): Promise<Array<{ studentName: string; teacherName: string; lessons: LessonRow[] }>>;
  /** 工作台「不统计的学生」，所有月份通用 */
  excludedStudents(): Promise<string[]>;
}

/** 课程月份 M 的反馈从 M 月生成名单起就能填（预填了反馈课程月份），晚交的到 M+1 月；M+1 月过完，M 就定稿。 */
export function isFinalMonth(courseMonth: string, currentMonth: string): boolean {
  return currentMonth > courseMonthToCollectionMonth(courseMonth);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type RecomputeOutcome = "history" | "final" | "missing-input" | "unchanged" | "computed";

/**
 * 只在输入真的变了时才算：课表快照、答卷快照、别名、老师显示名和算法版本一起做哈希，
 * 和上次存的一样就直接返回。刷新反馈后答卷没变（最常见的情况）不会调用评分函数。
 */
export async function recomputeMonth(input: {
  store: ScoreStore;
  compute: (request: ScoreRequest) => Promise<ScoreResponse>;
  courseMonth: string;
  currentMonth: string;
  /** 手动重算：已定稿的月份也重算一次 */
  force?: boolean;
  /** 提前发布：收集月份还没过完也定稿 */
  publishedBy?: string;
}): Promise<RecomputeOutcome> {
  const { store, courseMonth } = input;
  if (courseMonth < LIVE_SCORES_FROM) return "history";
  const existing = await store.result(courseMonth);
  if (existing?.status === "final" && !input.force) return "final";

  const collectionMonth = courseMonthToCollectionMonth(courseMonth);
  const [rawScheduleCsv, feedbackCsv, aliases, teacherNames, overrides, frozen, history, excludedStudents] = await Promise.all([
    store.snapshot("schedule", courseMonth),
    store.snapshot("feedback", collectionMonth),
    store.aliases(),
    store.teacherNames(),
    store.courseTypeOverrides(),
    store.frozenLessons(collectionMonth),
    store.history(courseMonth),
    store.excludedStudents(),
  ]);
  if (!rawScheduleCsv || !feedbackCsv) return "missing-input";

  // 评价过的学生-老师按评价时的课算权重；再只把「课程」交给评分：咨询、考试、会议这类课表占位不算老师总课时，
  // 也不参与学生权重。课程类型设定一改，过滤后的课表就变，下面的哈希跟着变，未定稿月份会自动重算。
  const scheduleCsv = keepCourseLessons(applyFrozenLessons(rawScheduleCsv, frozen), overrides).csv;
  const priorDetails = history
    .filter((month) => month.course_month < courseMonth)
    .sort((a, b) => a.course_month.localeCompare(b.course_month))
    .map(({ course_month, detail }) => ({
      course_month,
      detail: detail.map(({ student, teacher, matched, scores }) => ({ student, teacher, matched, scores })),
    }));
  const request: ScoreRequest = {
    courseMonth,
    scheduleCsv,
    feedbackCsv,
    dedupeKeep: "first",
    aliases,
    teacherNames,
    priorDetails,
    excludedStudents: [...excludedStudents].sort((a, b) => a.localeCompare(b, "zh-CN")),
  };
  // 定稿过的月份（到期或提前发布）手动重算后仍是定稿
  const status = input.publishedBy || existing?.status === "final" || isFinalMonth(courseMonth, input.currentMonth) ? "final" : "draft";
  const hash = await sha256(JSON.stringify({ v: SCORE_ENGINE_VERSION, request }));
  if (!input.force && existing?.inputs_hash === hash && existing.status === status) return "unchanged";

  const response = await input.compute(request);
  if (!response.ok && existing?.status === "final") throw new Error(response.error ?? "评分计算失败");
  const computedAt = new Date().toISOString();
  await store.saveResult({
    course_month: courseMonth,
    status: response.ok ? status : "draft",
    source: "live",
    teachers: response.ok ? (response.teachers ?? []) : [],
    stats: response.ok ? (response.stats ?? {}) : {},
    detail: response.ok ? (response.detail ?? []) : [],
    preferences: response.ok ? (response.preferences ?? {}) : {},
    error: response.ok ? null : (response.error ?? "评分计算失败"),
    inputs_hash: response.ok ? hash : null,
    computed_at: computedAt,
    ...(response.ok && input.publishedBy ? { published_at: computedAt, published_by: input.publishedBy } : {}),
  });
  return "computed";
}
