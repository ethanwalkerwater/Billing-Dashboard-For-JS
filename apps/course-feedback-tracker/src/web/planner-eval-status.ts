import type { PlannerEvalTaskStatus } from "../server/planner-eval/types";

export function plannerSlotLabel(status: PlannerEvalTaskStatus): string {
  if (status === "completed") return "已填写";
  if (status === "sent") return "已发未填";
  if (status === "declined") return "已拒绝";
  return "未发";
}

/** 蓝=已填写，黄=已发未填，虚线=未发（色弱友好，不只靠红绿）。 */
export function plannerSlotClass(status: PlannerEvalTaskStatus): string {
  if (status === "completed") return "border-blue-300 bg-blue-50 text-blue-800";
  if (status === "sent") return "border-amber-300 bg-amber-50 text-amber-900";
  if (status === "declined") return "border-orange-300 bg-orange-50 text-orange-900";
  return "border-dashed border-zinc-300 bg-transparent text-zinc-500";
}

export function formatScore3(value: number | null | undefined): string {
  return value == null || Number.isNaN(value) ? "—" : value.toFixed(3);
}

/** 异常区给教务看的中文；英文 code 只留在代码/日志。 */
export function exceptionCodeLabel(code: string | null | undefined): string {
  switch (code) {
    case "name_mismatch":
      return "姓名对不上";
    case "no_matching_task":
      return "找不到对应任务";
    case "month_mismatch":
      return "评价月份不一致";
    case "missing_dimension":
      return "量表缺题";
    case "missing_month":
      return "缺少评价月份";
    case "identity_tampered":
      return "表单身份被改";
    case "binding_side_mismatch":
      return "绑定身份不一致";
    case "invalid_fields":
      return "字段无法识别";
    case "":
    case null:
    case undefined:
      return "未关联";
    default:
      return "对账异常";
  }
}
