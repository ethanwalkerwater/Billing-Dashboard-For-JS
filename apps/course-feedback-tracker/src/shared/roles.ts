/**
 * 月度课程反馈的权限，存在 feedback_admins.role（迁移 202611110001_feedback_roles.sql），只管这一个产品。
 * - teacher：飞书登录自动开通。可看已定稿评分和课程类型。
 * - admin：再加问卷跟踪、草稿、每份反馈明细、文字评价、导出反馈、发布定稿。
 * - super：admin 的全部权限，再加「管理员设置」里给别人改权限。
 * 数据库里 is_feedback_detail() 与 canViewDetail 同一口径，RLS 才是真正的门，前端只负责不显示。
 */
export type Role = "teacher" | "admin" | "super";

export const ROLES: Role[] = ["teacher", "admin", "super"];

export const ROLE_LABELS: Record<Role, string> = {
  teacher: "普通老师",
  admin: "可看反馈详情",
  super: "超级管理员",
};

export const canViewDetail = (role: Role | null | undefined) => role === "admin" || role === "super";

/** 问卷链接、同步结果、重算和发布仅对教务开放。 */
export const ADMIN_ACTIONS = new Set([
  "monthly-feedback-links", "sync-tasks", "sync-responses", "recompute-scores",
  "publish-scores", "export-schedule-csv", "export-feedback-csv", "course-trend",
]);

export type Page = "tracking" | "scores" | "course-types" | "admin";

/** 这个权限能进哪些页面；地址栏手动改 hash 进不去的页面回到第一个可访问页面。 */
export function allowedPages(role: Role): Page[] {
  if (!canViewDetail(role)) return ["scores", "course-types"];
  return role === "super" ? ["tracking", "scores", "course-types", "admin"] : ["tracking", "scores", "course-types"];
}

export function isFeedbackTimer(type: string | undefined, triggerSource: string | undefined) {
  return type === "Timer" && triggerSource === "timer";
}
