import { DAY, HOUR, overlaps } from "./time";
import { ONLINE, familyOf } from "./types";
import type { Entry, EntryInput } from "./types";

export interface Conflict {
  level: "stop" | "warn";
  reason: "teacher" | "student" | "travel" | "block";
  who: string;
  other: Pick<Entry, "id" | "title" | "startsAt" | "endsAt" | "place">;
}
type Slot = Pick<EntryInput, "kind" | "startsAt" | "endsAt" | "place" | "seats"> & { id?: string };

/** 已取消的席位不占人 */
const live = (e: Pick<Slot, "seats">) => e.seats.filter((s) => !s.cancel);
/** 同一个自习室里一位老师带好几个学生，各自起止时间不同，不算撞 */
const shared = (a: Slot, b: Slot) => a.place === b.place && ["drill", "evening"].includes(a.kind) && ["drill", "evening"].includes(b.kind);
/** 晚托、整天的考试：学生人在校区或当天有事，中间照样会去上一节课，只提醒 */
const loose = (e: Slot) => e.kind === "evening" || (e.kind === "exam" && e.endsAt - e.startsAt >= 10 * HOUR);
export const TRAVEL_MS = HOUR / 2;

/** 新日程放进课表会撞上谁。老师、学生同一时间有别的事 = stop；占用段、换校区赶不及 = warn */
export function findConflicts(entry: Slot, all: Entry[], ignore: ReadonlySet<string> = new Set()): Conflict[] {
  const out: Conflict[] = [];
  const mine = live(entry);
  const teachers = new Set(mine.flatMap((s) => s.teachers));
  const students = new Set(mine.flatMap((s) => s.students));
  if (!teachers.size && !students.size) return out;
  for (const e of all) {
    if (e.id === entry.id || ignore.has(e.id)) continue;
    if (e.startsAt >= entry.endsAt + DAY || e.endsAt <= entry.startsAt - DAY) continue;
    const seats = live(e);
    const t = [...new Set(seats.flatMap((s) => s.teachers))].filter((x) => teachers.has(x));
    const other = { id: e.id, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, place: e.place };
    if (overlaps(e, entry)) {
      const soft = familyOf(e.kind) === "block" || familyOf(entry.kind) === "block";
      if (!shared(entry, e)) for (const who of t) out.push({ level: soft ? "warn" : "stop", reason: soft ? "block" : "teacher", who, other });
      for (const who of new Set(seats.flatMap((s) => s.students))) if (students.has(who)) out.push({ level: soft || (loose(e) !== loose(entry)) ? "warn" : "stop", reason: soft ? "block" : "student", who, other });
      continue;
    }
    const gap = e.startsAt >= entry.endsAt ? e.startsAt - entry.endsAt : entry.startsAt - e.endsAt;
    if (gap < TRAVEL_MS && e.place && entry.place && e.place !== entry.place && e.place !== ONLINE && entry.place !== ONLINE && familyOf(e.kind) !== "block") {
      for (const who of t) out.push({ level: "warn", reason: "travel", who, other });
    }
  }
  return out;
}
/** 整月里互相撞上的日程 id → 冲突，画课表用 */
export function conflictMap(entries: Entry[]): Map<string, Conflict[]> {
  const out = new Map<string, Conflict[]>();
  const sorted = [...entries].sort((a, b) => a.startsAt - b.startsAt);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length && sorted[j].startsAt < sorted[i].endsAt; j++) {
      const hits = findConflicts(sorted[i], [sorted[j]]).filter((c) => c.level === "stop");
      if (!hits.length) continue;
      const { id, title, startsAt, endsAt, place } = sorted[i];
      out.set(id, [...(out.get(id) ?? []), ...hits]);
      out.set(sorted[j].id, [...(out.get(sorted[j].id) ?? []), ...hits.map((h) => ({ ...h, other: { id, title, startsAt, endsAt, place } }))]);
    }
  }
  return out;
}

/** 几个日程互相撞在一起算一处：数字和「逐个看」都按处来 */
export function clashSpots(map: Map<string, Conflict[]>): string[][] {
  const left = new Set(map.keys()), out: string[][] = [];
  for (const id of map.keys()) {
    if (!left.delete(id)) continue;
    const spot = [id];
    for (let i = 0; i < spot.length; i++) for (const c of map.get(spot[i]) ?? []) if (left.delete(c.other.id)) spot.push(c.other.id);
    out.push(spot);
  }
  return out;
}
