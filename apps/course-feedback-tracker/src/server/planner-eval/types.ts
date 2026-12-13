export type PlannerEvalFormSide = "parent" | "student";
export type PlannerEvalTaskStatus = "unsent" | "sent" | "completed" | "declined";
export type PlannerEvalSyncStatus = "matched" | "duplicate" | "unlinked" | "exception";

export interface PlannerEvalScores {
  service: number;
  plan: number;
  execute: number;
  overall: number;
}

export interface PlannerEvalTask {
  taskId: string;
  evalMonth: string;
  studentId: string;
  studentName: string;
  plannerUserId: string;
  plannerName: string;
  plannerRoleSnapshot: string | null;
  parentStatus: PlannerEvalTaskStatus;
  studentStatus: PlannerEvalTaskStatus;
  parentResponseId: string | null;
  studentResponseId: string | null;
  /** 有值则删卷腾槽时退回「已发」；否则「未发」 */
  parentSentAt?: string | null;
  studentSentAt?: string | null;
  frozen: boolean;
}

export interface PlannerEvalIncomingResponse {
  responseRecordId: string;
  formSide: PlannerEvalFormSide;
  evalMonth: string;
  plannerNameRaw: string;
  studentNameRaw: string;
  scores: PlannerEvalScores | null;
  comment: string;
  submittedAt: string;
  /** 缺维等解析问题 */
  parseException?: string;
}

export interface PlannerEvalBinding {
  responseRecordId: string;
  taskId: string;
  formSide: PlannerEvalFormSide;
}

export interface PlannerEvalMatchOutcome {
  responseRecordId: string;
  formSide: PlannerEvalFormSide;
  evalMonth: string;
  taskId: string | null;
  syncStatus: PlannerEvalSyncStatus;
  exceptionCode: string | null;
  plannerNameRaw: string;
  studentNameRaw: string;
  scores: PlannerEvalScores | null;
  comment: string;
  submittedAt: string;
  /** 库内主标签；缺省时 UI 可用 defaultTagFromComment 作初始建议 */
  tagPrimary?: string | null;
  tagSecondary?: string | null;
  boundBy?: "name" | "manual";
}

export interface PlanningStudentRow {
  id: string;
  name: string;
  plannerId: string;
  plannerName: string;
  plannerRole: string | null;
  plannerActive: boolean;
}

export interface PlannerTeacherScoreRow {
  plannerUserId: string;
  plannerName: string;
  n: number;
  sampleSparse: boolean;
  noScore: boolean;
  rank: number | null;
  scores: {
    service: number | null;
    plan: number | null;
    execute: number | null;
    overall: number | null;
    total: number | null;
  };
}
