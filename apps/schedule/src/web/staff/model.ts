import { createContext, useContext } from "react";
import type { Conflict } from "@/domain/conflict";
import { clock, dayLabel, span } from "@/domain/time";
import { studentsOf, teachersOf } from "@/domain/types";
import type { Entry, EntryInput, Person } from "@/domain/types";
import type { Me } from "../client";

/** 课表上看到的一块：正式日程、还没发布的草稿、AI 建议的预览 */
export interface Block extends Entry { layer: "live" | "draft" | "ghost"; planId?: string }

export interface StaffCtx {
  me: Me; people: Person[]; now: number;
  name: (id: string) => string;
  open: (e: Entry) => void;
  create: (seed: Partial<EntryInput> & { teachers?: string[]; students?: string[] }) => void;
  apply: (input: { changes: import("@/domain/types").Change[]; via?: "ai" | "manual"; done: string }) => Promise<boolean>;

}
export const Ctx = createContext<StaffCtx>(null as never);
export const useStaff = () => useContext(Ctx);

/** 家长孩子的英文名留着太长，块里只写中文名 */
export const short = (name: string) => (/^[\u4e00-\u9fa5]/.test(name) ? name.split(" ")[0] : name);
export function whoLine(e: Entry, name: (id: string) => string, row = ""): string {
  const s = studentsOf(e).map((x) => short(name(x)));
  if (s.length) return s.length > 2 ? `${s.slice(0, 2).join("、")}等 ${s.length} 人` : s.join("、");
  const t = teachersOf(e);
  if (row && t.length === 2) return `和${t.find((x) => x !== row)}`;
  return t.length > 1 ? `${t.length} 位老师` : "";
}
export const slotText = (e: Pick<Entry, "startsAt" | "endsAt">) => `${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)}`;
export function conflictText(c: Conflict, name: (id: string) => string): string {
  const at = `${dayLabel(c.other.startsAt)} ${clock(c.other.startsAt)}–${clock(c.other.endsAt)}`;
  if (c.reason === "travel") return `${name(c.who)}要从${c.other.place}赶过来，和${at}「${c.other.title}」隔不到半小时`;
  if (c.reason === "block") return `${name(c.who)}这段时间标了「${c.other.title}」`;
  return `${name(c.who)} ${at} 已有「${c.other.title}」`;
}
