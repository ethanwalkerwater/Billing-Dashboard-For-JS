import { customUserId } from "../feishu-login";
import type { PostgrestLike } from "../../shared/rdb";

export interface PlannerEvalAdmin {
  user_id: string;
  name: string;
  active: boolean;
  can_manage: boolean;
  feedback_access: boolean;
}

/** 独立登录身份不进入 feedback_admins；只在授权校验时映射到管理员名单。 */
export function plannerEvalUserId(openId: string): string {
  return customUserId(openId).replace(/^fs_/, "pe_");
}

export function isPlannerEvalNext(next: string): boolean {
  return /^\/planner-eval(?:\/|$)/.test(new URL(next).pathname);
}

/** 飞书回调给这次登录签哪个 CloudBase 身份：回跳 /planner-eval/ 签 pe_（PlannerEvalApp 只认它），其余签 fs_。 */
export function loginIdentity(next: string, openId: string): { uid: string; plannerEval: boolean } {
  return isPlannerEvalNext(next) ? { uid: plannerEvalUserId(openId), plannerEval: true } : { uid: customUserId(openId), plannerEval: false };
}

export async function assertPlannerEvalAdmin(db: PostgrestLike, uid: string): Promise<PlannerEvalAdmin> {
  if (!uid) throw new Error("UNAUTHORIZED");
  const memberId = uid.replace(/^pe_/, "fs_");
  const result = await db.from("planner_eval_admins").select<PlannerEvalAdmin>("user_id,name,active,can_manage,feedback_access").eq("user_id", memberId);
  if (result.error) throw new Error(`校验规划评价权限失败：${result.error.message}`);
  const member = result.data?.[0];
  if (!member?.active) throw new Error("FORBIDDEN");
  return member;
}

/** 没有规划评价记录的员工沿用既有权限；被标为仅规划评价的账号禁止读取授课反馈。 */
export async function assertCourseFeedbackAccess(db: PostgrestLike, uid: string): Promise<void> {
  if (uid.startsWith("pe_")) throw new Error("FORBIDDEN");
  const result = await db.from("planner_eval_admins").select<{ feedback_access: boolean }>("feedback_access").eq("user_id", uid);
  if (result.error) throw new Error(`校验授课反馈权限失败：${result.error.message}`);
  if (result.data?.some((row) => row.feedback_access === false)) throw new Error("FORBIDDEN");
}
