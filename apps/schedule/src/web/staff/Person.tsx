import { ChevronDown, ChevronUp, Copy, Star } from "lucide-react";
import { useMemo } from "react";
import { planEntries } from "@/domain/plan";
import { sheetText, tallyOf } from "@/domain/staff";
import { WEEKDAYS, addMonths, clock, dayLabel, dayStart, monthKey, monthRange, weekday } from "@/domain/time";
import { familyOf, isCancelled, planLabel, planState, studentsOf, teachersOf } from "@/domain/types";
import type { Person } from "@/domain/types";
import { useGet } from "../client";
import type { PeopleData, PlanRow } from "../client";
import { useToast } from "../ui";
import { useEntries } from "./Board";
import { useStaff } from "./model";

const KEY = "pinned-people";
export const readPins = (): string[] => { try { const v = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } };
export const savePins = (ids: string[]) => { try { localStorage.setItem(KEY, JSON.stringify(ids)); } catch { /* 存不了就只管这一次 */ } };

/** 一个人的课表抬头：这个月上多少、下一节、下个月排到哪了，能复制了发给本人。代替飞书里一人一个的视图 */
export function PersonBar({ person, drafts, withDrafts, day, from, to, pins, pin, show, goPlans }: { /** 屏上正看着草稿 */ drafts: boolean; withDrafts: () => void; person: Person; day: number; from: number; to: number; pins: string[]; pin: (ids: string[]) => void; show: (id: string) => void; goPlans: (month: string, who: string) => void }) {
  const { now, name, people } = useStaff(), toast = useToast();
  const month = monthKey(day), [a, b] = monthRange(month), { entries } = useEntries(Math.min(a, from), Math.max(b, to)), soon = useEntries(dayStart(now), monthRange(addMonths(monthKey(now), 1))[1]).entries;
  const access = useGet<PeopleData>("/people").data?.accounts.filter((x) => x.active && x.role !== "staff" && x.people.includes(person.id)) ?? [];
  const next = addMonths(monthKey(now), 1), plan = useGet<{ plans: PlanRow[] }>(person.role === "student" ? `/plans?month=${next}` : null).data?.plans.find((p) => p.studentId === person.id);
  const mine = useMemo(() => { const of = (e: import("@/domain/types").Entry) => (person.role === "teacher" ? teachersOf(e) : studentsOf(e)).includes(person.id); return { all: (entries ?? []).filter(of), soon: (soon ?? []).filter((e) => of(e) && e.startsAt > now && !isCancelled(e) && familyOf(e.kind) !== "block").sort((x, y) => x.startsAt - y.startsAt)[0] }; }, [entries, soon, person, now]);
  const t = tallyOf(mine.all.filter((e) => e.startsAt >= a && e.startsAt < b)), bound = access.reduce((n, x) => n + x.bound, 0);
  // 跨月那一周：后半截的课可能还在下个月的草稿里
  const [first, last] = to - from < 32 * 864e5 ? [monthKey(from), monthKey(to - 864e5)] : [month, month];
  const early = useGet<{ plans: PlanRow[] }>(first !== last && first > monthKey(now) ? `/plans?month=${first}` : null).data?.plans ?? [];
  const soft = [...early, ...(useGet<{ plans: PlanRow[] }>(last > monthKey(now) ? `/plans?month=${last}` : null).data?.plans ?? [])].flatMap(planEntries).filter((e) => (person.role === "teacher" ? teachersOf(e) : studentsOf(e)).includes(person.id));
  const copy = () => {
    const on = (e: import("@/domain/types").Entry) => e.startsAt >= from && e.startsAt < to && (to - from < 32 * 864e5 || monthKey(e.startsAt) === month), sure = mine.all.filter(on), maybe = soft.filter(on);
    // 没有正式课就别复制一句「没有课」发给家长：草稿里有就说在草稿里
    if (!sure.some((e) => !isCancelled(e)) && !(drafts && maybe.length)) { toast({ text: maybe.length ? `${Number(monthKey(maybe[0].startsAt).slice(5))} 月还在草稿里，没有复制` : "这段时间没有课，没有复制", bad: true, ...(maybe.length ? { action: { label: "显示草稿", run: withDrafts } } : {}) }); return; }
    void navigator.clipboard.writeText(sheetText(person, drafts ? [...sure, ...maybe] : sure, name, drafts && maybe.length > 0)).then(() => toast(!drafts && maybe.length ? { text: `复制好了，但 ${Number(monthKey(maybe[0].startsAt).slice(5))} 月的 ${maybe.length} 节还在草稿里，没有放进去`, bad: true, action: { label: "显示草稿", run: withDrafts } } : { text: "课表复制好了，去微信粘贴" }), () => toast({ text: "没复制成", bad: true }));
  };
  const peers = people.filter((p) => p.role === person.role && p.active), at = peers.findIndex((p) => p.id === person.id), on = pins.includes(person.id);
  return <div className="pbar">
    <div className="pb-who"><h2>{person.name}</h2><div className="pb-step"><button aria-label="上一位" title="上一位" disabled={at < 1} onClick={() => show(peers[at - 1].id)}><ChevronUp size={14} /></button><button aria-label="下一位" title="下一位" disabled={at < 0 || at >= peers.length - 1} onClick={() => show(peers[at + 1].id)}><ChevronDown size={14} /></button></div></div>
    <dl>
      <div><dt>{Number(month.slice(5))} 月</dt><dd><b>{t.lessons}</b> 节课，<b>{t.hours}</b> 小时{t.meets > 0 && <>，<b>{t.meets}</b> 个会</>}</dd></div>
      {t.by.length > 0 && <div className="pb-by"><dt>科目</dt><dd>{t.by.slice(0, 3).map(([k, n]) => `${k} ${n}`).join("、")}{t.by.length > 3 && ` 等 ${t.by.length} 科`}</dd></div>}
      <div><dt>下一节</dt><dd>{mine.soon ? `${dayStart(mine.soon.startsAt) === dayStart(now) ? "今天" : `${dayLabel(mine.soon.startsAt)} ${WEEKDAYS[weekday(mine.soon.startsAt)]}`} ${clock(mine.soon.startsAt)} ${mine.soon.title}` : soon ? "还没有排" : ""}</dd></div>
      {person.role === "student" && <div><dt>{Number(next.slice(5))} 月</dt><dd><button className="link" onClick={() => goPlans(next, person.id)}>{plan ? (planState(plan) === "published" ? "已进课表" : planLabel(plan)) : "还没起草"}</button></dd></div>}
      <div className="pb-see"><dt>{person.role === "student" ? "家长" : "本人"}</dt><dd>{bound ? `${bound} 个微信能看` : "还不能看"}</dd></div>
    </dl>
    <button className="btn sm" onClick={copy}><Copy size={14} />复制课表</button>
    <button className="icon" aria-pressed={on} aria-label={on ? "不再常看" : "加到常看"} title={on ? "不再常看" : "加到常看"} onClick={() => pin(on ? pins.filter((x) => x !== person.id) : [...pins, person.id])}><Star size={17} fill={on ? "currentColor" : "none"} /></button>
  </div>;
}

export function Pins({ pins, who, show }: { pins: string[]; who?: string; show: (id: string) => void }) {
  const { people } = useStaff(), list = pins.flatMap((id) => people.find((p) => p.id === id) ?? []);
  if (!list.length) return null;
  return <div className="pins" role="group" aria-label="常看">{list.map((p) => <button key={p.id} aria-pressed={who === p.id} onClick={() => show(who === p.id ? "" : p.id)}><Star size={12} fill="currentColor" />{p.name}</button>)}</div>;
}
