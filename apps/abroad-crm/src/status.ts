// 申请状态的颜色和文字，照搬原系统（lib/status.ts）。颜色只是辅助，每个状态都带文字。
import type { Stage } from "./lib";

export const STATUS_CONFIG: Record<Stage, { label: string; color: string }> = {
  consulting: { label: "顾问对接中", color: "#e05252" },
  writing: { label: "文书撰写中", color: "#e07c2a" },
  writing_complete: { label: "文书已完成", color: "#0f8b8d" },
  submitted: { label: "申请已递交", color: "#c9b800" },
  offer: { label: "已有 Offer", color: "#3a9e5a" },
  visa: { label: "签证办理中", color: "#3a6fd8" },
  completed: { label: "结单", color: "#8b5cf6" },
};

export const ALL_STATUSES = (Object.entries(STATUS_CONFIG) as [Stage, { label: string; color: string }][]).map(([value, cfg]) => ({ value, ...cfg }));
