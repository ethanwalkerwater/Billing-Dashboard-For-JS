import type { LedgerEntry, ServiceItem } from "./lib";

export interface Member { user_id: string; name: string; role: "admin" | "staff" | null; active: boolean; created_at?: string }

export interface Student {
  id: string; name: string; current_school: string | null; major: string | null; graduation_date: string | null;
  status: string; consultant: string | null; writer: string | null; channel: string | null; commission_rate?: number | string;
  notes?: string | null; services: ServiceItem[]; service_teachers?: Record<string, string>;
  writing_days?: number; writing_started_at?: string | null; writing_deadline: string | null; touched_at: string; created_at: string;
}
export interface StudentRow extends Student {
  paid: boolean; paid_total?: number; last_paid?: string | null; paid_by_month?: Record<string, number>; overdue: boolean;
}

export interface Application { id: string; seq: number; apply_type: string | null; school: string | null; major: string | null; link: string | null; academic_req: string | null; ielts_req: string | null; app_status: string | null }
export interface Score { id: string; subject: string; estimated: string | null; actual: string | null }
export interface Task { id: string; title: string; due: string | null; done_at: string | null }
export interface FileRow { id: string; kind: string; name: string; size: number | null; uploaded_by: string | null; created_at: string }
export interface Link { token: string; kind: string }
export interface Log { id: number; at: string; actor: string | null; kind: string; text: string }

export interface Detail {
  student: Student; applications: Application[]; scores: Score[]; tasks: Task[]; files: FileRow[];
  links: Link[]; logs: Log[]; ledger: LedgerEntry[] | null; paid?: boolean;
}
