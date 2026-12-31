import { createContext, useContext } from "react";
import { KINDS, studentsOf, teachersOf } from "@/domain/types";
import type { Entry, EntryInput, Person } from "@/domain/types";
import type { Me } from "../client";

/** 课表上看到的一块：正式日程、还没发布的草稿、AI 建议的预览 */
export interface Block extends Entry { layer: "live" | "draft" | "ghost"; planId?: string; suggestion?: "新建" | "确认改期" }

export function matchesLesson(e: Entry, slot: EntryInput, teacher: string, student: string) {
  return e.kind === "one" && e.startsAt === slot.startsAt && e.endsAt === slot.endsAt
    && e.seats.some(s => !s.cancel && s.students.includes(student) && s.teachers.includes(teacher));
}

export interface StaffCtx {
  me: Me; people: Person[]; now: number;
  name: (id: string) => string;
  /** 点一下先看小卡片，要改再进编辑面板 */
  open: (e: Entry, at?: HTMLElement) => void;
  edit: (e: Entry) => void;
  create: (seed: Partial<EntryInput> & { teachers?: string[]; students?: string[] }, like?: Entry) => void;
  /** 已经改好了，给一个撤回 */
  undoable: (done: string, ids: string[], requests: string[], undo?: () => Promise<void>) => void;
  apply: (input: { id?: string; changes: import("@/domain/types").Change[]; via?: "ai" | "manual"; done: string; undo?: () => Promise<void> }) => Promise<boolean>;
}
export const Ctx = createContext<StaffCtx>(null as never);
export const useStaff = () => useContext(Ctx);

export { conflictText, short, slotText, whoLine } from "@/domain/staff";

/** 按当前可见日程分行。单列的全体活动不重复放入个人行，手选对比始终保留空行。 */
export function scheduleRows(blocks: Block[], people: Person[], mode: Person["role"], selected: Person[]) {
  const every: Block[] = [], loose = new Map<string, Block[]>();
  if (selected.length) {
    const rows: [Person, Block[]][] = selected.map((p) => [p, blocks.filter((e) => (p.role === "teacher" ? teachersOf(e) : studentsOf(e)).includes(p.id))]);
    return { blocks, rows, every, loose: [] as [string, Block[]][] };
  }
  const roster = people.filter((p) => p.role === mode && p.active);
  const by = new Map<string, Block[]>(roster.map((p) => [p.id, []]));
  for (const e of blocks) {
    const ids = mode === "teacher" ? teachersOf(e) : studentsOf(e);
    if (mode === "teacher" && !ids.length) {
      const k = e.kind === "block" ? "学生不来" : e.kind === "drill" || e.kind === "evening" || e.kind === "exam" ? KINDS[e.kind].label : "没写老师";
      loose.set(k, [...(loose.get(k) ?? []), e]);
    } else if (mode === "teacher" && ids.length >= 5 && ids.length >= roster.length * 0.6) every.push(e);
    else for (const id of ids) by.get(id)?.push(e);
  }
  const order = ["晚托班", "刷题自习", "考试模考", "没写老师", "学生不来"];
  const rows: [Person, Block[]][] = [];
  for (const p of roster) {
    const list = by.get(p.id)!;
    if (list.length) rows.push([p, list]);
  }
  return { blocks, rows, every, loose: [...loose].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])) };
}
