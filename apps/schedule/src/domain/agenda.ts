import { cancellationTier } from "../../../course-feedback-tracker/src/cancellation/rules";
import { familyOf } from "./types";
import type { Kind } from "./types";
import { DAY, HOUR, MINUTE, WEEKDAYS, clock, dayStart, minuteOfDay, weekday } from "./time";

/** 老师和家长手机上看的那份：网页和小程序共用 */
export interface Lesson { id: string; kind: string; title: string; startsAt: number; endsAt: number; place: string; cancelled: boolean; teachers: string[]; info?: string; students?: { name: string; cancelled: boolean }[]; tz?: number | null; child?: string }

export function dayWord(t: number, now: number): string {
  const n = Math.round((dayStart(t) - dayStart(now)) / DAY);
  return n === 0 ? "今天" : n === 1 ? "明天" : n === 2 ? "后天" : n === -1 ? "昨天" : "";
}
/** 离上课还有多久，只在一天内说 */
export function untilText(l: Pick<Lesson, "startsAt" | "endsAt">, now: number): string {
  if (now >= l.endsAt) return "已下课";
  if (now >= l.startsAt) return "正在上";
  const m = Math.ceil((l.startsAt - now) / MINUTE);
  return m < 60 ? `${m} 分钟后` : m < 24 * 60 ? `${Math.floor(m / 60)} 小时${m % 60 >= 10 ? ` ${m % 60} 分` : ""}后` : "";
}
export function byDay<T extends { startsAt: number }>(list: T[]): { day: number; list: T[] }[] {
  const m = new Map<number, T[]>();
  for (const l of [...list].sort((a, b) => a.startsAt - b.startsAt)) m.set(dayStart(l.startsAt), [...(m.get(dayStart(l.startsAt)) ?? []), l]);
  return [...m].sort((a, b) => a[0] - b[0]).map(([day, l]) => ({ day, list: l }));
}
/** 手机日历能直接打开的 .ics */
export function icsOf(...list: Pick<Lesson, "id" | "title" | "startsAt" | "endsAt" | "place" | "teachers">[]): string {
  const t = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, ""), text = (s: string) => s.replace(/[\\;,]/g, "\\$&").replace(/\n/g, "\\n");
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//jingshi//schedule//CN", ...list.flatMap((l) => ["BEGIN:VEVENT", `UID:${l.id}@schedule`, `DTSTAMP:${t(l.startsAt)}`, `DTSTART:${t(l.startsAt)}`, `DTEND:${t(l.endsAt)}`, `SUMMARY:${text(l.title)}`, `LOCATION:${text(l.place)}`, `DESCRIPTION:${text(l.teachers.join("、"))}`, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
}
/** 「46 节，2 个会」：老师的会不混进课里数 */
export const countText = (list: Pick<Lesson, "kind">[]): string => { const meets = list.filter((l) => familyOf(l.kind as Kind) === "meeting").length, n = list.length - meets; return [n ? `${n} 节` : "", meets ? `${meets} 个会` : ""].filter(Boolean).join("，"); };
/** 一个月每门课几节、几小时，多的排前面；取消的不算 */
export function monthSum(list: Pick<Lesson, "title" | "startsAt" | "endsAt" | "cancelled">[]): { title: string; n: number; hours: number }[] {
  const m = new Map<string, { title: string; n: number; hours: number }>();
  for (const l of list) if (!l.cancelled) { const x = m.get(l.title) ?? { title: l.title, n: 0, hours: 0 }; m.set(l.title, { ...x, n: x.n + 1, hours: Math.round((x.hours + (l.endsAt - l.startsAt) / HOUR) * 10) / 10 }); }
  return [...m.values()].sort((a, b) => b.n - a.n || b.hours - a.hours);
}
/** 学生在国外时，附上当地时间 */
export const localTime = (l: Pick<Lesson, "startsAt" | "tz">) => (l.tz ? `当地 ${clock(l.startsAt + l.tz * HOUR)}${dayStart(l.startsAt + l.tz * HOUR) < dayStart(l.startsAt) ? "，前一天" : ""}` : "");

export interface PlanLesson { id: string; title: string; startsAt: number; endsAt: number; place: string; teachers: string[]; reply?: { ok: boolean; note: string } | null }
export interface PlanGroup { key: string; title: string; when: string; teachers: string[]; place: string; items: PlanLesson[] }
/** 家长一次看一条固定安排，不用一节一节点 */
export function groupPlan(items: PlanLesson[]): PlanGroup[] {
  const m = new Map<string, PlanGroup>();
  for (const i of [...items].sort((a, b) => weekday(a.startsAt) - weekday(b.startsAt) || minuteOfDay(a.startsAt) - minuteOfDay(b.startsAt) || a.startsAt - b.startsAt)) {
    const when = `${WEEKDAYS[weekday(i.startsAt)]} ${clock(i.startsAt)}–${clock(i.endsAt)}`;
    const key = [when, i.title, i.teachers.join(), i.place].join("|");
    const g = m.get(key) ?? { key, title: i.title, when, teachers: i.teachers, place: i.place, items: [] };
    g.items.push(i);
    m.set(key, g);
  }
  return [...m.values()];
}

/** 家长请假前先说清楚收不收费；档位由规则算，最后以教务为准。晚托班按月算，不提 */
export function feeHint(l: Pick<Lesson, "startsAt" | "kind">, now: number, reason: "sick" | "personal"): string {
  if (l.kind === "evening") return "";
  if (reason === "sick") return "病假一般不收费，以教务回复为准";
  const { rate } = cancellationTier({ startMs: l.startsAt }, now, reason);
  return rate ? `离上课不到 ${rate === 0.3 ? 6 : 2} 小时，按规则可能要收这节课的 ${Math.round(rate * 100)}%，以教务回复为准` : "现在请假不收费，以教务回复为准";
}
