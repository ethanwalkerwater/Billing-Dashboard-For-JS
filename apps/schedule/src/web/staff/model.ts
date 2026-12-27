import { createContext, useContext } from "react";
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

export { conflictText, short, slotText, whoLine } from "@/domain/staff";
