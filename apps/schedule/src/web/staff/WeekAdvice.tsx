import { ArrowRight, ChevronDown, ChevronRight } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { dayLabel, fromMinutes, MINUTE, monthKey, span, WEEKDAYS, weekday } from "@/domain/time";
import type { Availability, Proposal } from "@/server/assistant";
import { planEntries } from "@/domain/plan";
import type { Entry } from "@/domain/types";
import { useCached, type PlanRow } from "../client";
import { matchesLesson, useStaff } from "./model";

type Saved = Map<number, "已存草稿" | "已排课">;

function useMonth(month?: string) {
  const live = useCached<{ entries: Entry[] }>(month ? "/entries?month=" + month : null);
  const drafts = useCached<{ plans: PlanRow[] }>(month ? "/plans?month=" + month : null);
  return useMemo(() => ({ live: live?.entries ?? [], drafts: drafts?.plans.flatMap(planEntries) ?? [] }), [live, drafts]);
}

// 同一周最多跨两个月。按师生和完整时间匹配，不依赖提示条寿命，撤回后也随课表恢复。
export function useSavedLessons(p: Proposal | null, pick: Record<number, number>) {
  const months = [...new Set(p?.compare?.rows.map(r => monthKey(r.suggestedDay ?? r.day)))];
  const first = useMonth(months[0]), last = useMonth(months[1]);
  return useMemo(() => {
    const saved: Saved = new Map();
    const compare = p?.compare;
    if (!compare) return saved;
    compare.rows.forEach((r, i) => {
      const c = p.groups[i].options[pick[i]]?.changes[0];
      if (c?.op !== "create") return;
      const same = (e: Entry) => matchesLesson(e, c.entry, compare.teacher, r.student);
      if (first.live.some(same) || last.live.some(same)) saved.set(i, "已排课");
      else if (first.drafts.some(same) || last.drafts.some(same)) saved.set(i, "已存草稿");
    });
    return saved;
  }, [first, last, p, pick]);
}

const dow = (day: number) => WEEKDAYS[weekday(day)];
const times = (ranges: [number, number][]) => ranges.map(([a, b]) => span(a, b)).join("、") || "无";

function Timeline({ data, window: [a, b], slot, label }: {
  data: Availability; window: [number, number]; slot?: { startsAt: number; endsAt: number }; label: string;
}) {
  const { day, free } = data;
  const step = Math.ceil((b - a) / 240) * 60;
  const ticks = [a];
  for (let t = Math.ceil((a + (b - a) / 5) / step) * step; t <= b - (b - a) / 5; t += step) ticks.push(t);
  ticks.push(b);
  const percent = (time: number) => (time - day - a * MINUTE) / ((b - a) * MINUTE) * 100;
  const bar = (x: number, y: number, kind: string, key = 0) =>
    <i key={kind + key} className={kind} style={{ left: percent(x) + "%", width: (percent(y) - percent(x)) + "%" }} />;
  const track = (name: string, intervals: [number, number][], shared = false) => {
    const description = name + (shared ? "" : "占用") + " " + times(intervals);
    return <div className="slot-row" title={description}>
      <span>{name}</span>
      <div className="slot-track" role="img" aria-label={description}>
        {intervals.map(([x, y], i) => bar(x, y, shared ? "slot-free" : "slot-busy", i))}
        {shared && slot && slot.startsAt >= day + a * MINUTE && slot.endsAt <= day + b * MINUTE &&
          bar(slot.startsAt, slot.endsAt, "slot-pick")}
      </div>
    </div>;
  };
  return <section className="slot-day">
    <div><b>{dow(day)} · {label}</b><strong>{data.rest ? "当天放假" : free.length ? times(free) : "无共同空档"}</strong></div>
    {!data.rest && <>
      <div className="slot-row"><span /><div className="slot-axis">
        {ticks.map(t => <span key={t} style={{ left: (t - a) / (b - a) * 100 + "%" }}>{fromMinutes(t)}</span>)}
      </div></div>
      {track("老师", data.teacher)}
      {track("学生", data.student)}
      {track("共同空档", free, true)}
    </>}
  </section>;
}

export function WeekAdvice({ compare, groups, pick, onPick, locate, viewing, saved }: {
  saved: Saved;
  compare: NonNullable<Proposal["compare"]>; groups: Proposal["groups"]; pick: Record<number, number>;
  onPick: (index: number, option: number) => void; locate: (index: number) => void; viewing?: string;
}) {
  const { name } = useStaff();
  const { rows } = compare;
  const media = useMemo(() => matchMedia("(max-height: 769px) and (max-width: 900px)"), []);
  const compact = useSyncExternalStore(notify => {
    media.addEventListener("change", notify);
    return () => media.removeEventListener("change", notify);
  }, () => media.matches);
  const [index, select] = useState(() => Math.max(0, rows.findIndex((r, i) => r.suggestedDay || !groups[i].options.length)));
  const row = rows[index], group = groups[index], selected = group.options[pick[index]];
  const status = saved.get(index);
  const different = viewing && viewing !== row.student && viewing !== compare.teacher;
  const link = status === "已存草稿" ? "在课表中查看草稿" : status ? "查看已排课程"
    : different ? "切到" + name(row.student) : "查看" + name(row.student) + "课表";
  const change = selected?.changes[0];
  const slot = change?.op === "create" ? change.entry : undefined;
  const previous = row.availability?.at(-1)?.teacher.filter(([, b]) => slot && b <= slot.startsAt);
  const gap = slot && previous?.length ? Math.floor((slot.startsAt - Math.max(...previous.map(([, b]) => b))) / MINUTE) : 0;
  const moved = rows.filter((r, i) => r.suggestedDay && !saved.has(i)).length, pending = groups.filter(g => !g.options.length).length;
  const regular = rows.length - saved.size - moved - pending;
  const summary = [saved.size && saved.size + " 节已保存", regular && regular + " 节按原日排", moved && moved + " 节需改期", pending && pending + " 节待协调"];
  return <div className="week-advice">
    <div className="slot-summary">{summary.filter(Boolean).join(" · ")}</div>
    {rows.map((r, i) => {
      const state = saved.get(i);
      const option = groups[i].options[pick[i]];
      return <button className="suggestion" key={r.day} aria-pressed={i === index} onClick={() => select(i)}>
        <span>{dow(r.day)}<small>{dayLabel(r.day)}</small></span>
        <span><b>{name(r.student)}</b><small>{r.suggestedDay && dow(r.suggestedDay) + " "}{option?.title ?? "暂不安排"}</small></span>
        <strong data-warn={!state && (!option || !!r.suggestedDay || !!option.detail)}>{state ?? (!option ? "待协调" : r.suggestedDay ? "确认改期" : option.detail ? "课间较短" : "原日可排")}</strong>
        {index === i ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
      </button>;
    })}
    <section className="slot-info">
      {different && <p className="quiet view-context">左侧正在看 {name(viewing)} 的课表</p>}
      <div className="slot-actions">
        <button className="inspect" onClick={() => locate(index)} aria-pressed={viewing === row.student}>
          {link} <ArrowRight size={14} />
        </button>
        {!status && group.options.length > 1 && <label>换时间 <ChevronDown size={14}/>
          <select aria-label={name(row.student) + "的备选时间"} value={pick[index]} onChange={e => onPick(index, Number(e.target.value))}>
            {group.options.map((o, k) => <option key={k} value={k}>{k ? "备选" : "推荐"}　{o.title}{o.detail && " · 课间较短"}</option>)}
          </select>
        </label>}
      </div>
      {status ? <p role="status">{name(row.student)} · {dayLabel(row.suggestedDay ?? row.day)} {dow(row.suggestedDay ?? row.day)} <b>{selected.title}</b><br/>{status === "已存草稿" ? "已存入草稿，尚未发布。" : "已排入正式课表。"}</p> : <>
        {row.suggestedDay && <p>请先确认改到 {dayLabel(row.suggestedDay)} {dow(row.suggestedDay)} <b>{selected.title}</b></p>}
        {group.title && <p className="quiet">{row.suggestedDay ? dow(row.day) + group.title.split(" · ")[0] : group.title}
          {gap >= 30 && gap <= 90 && " · 老师课间 " + gap + " 分钟"}</p>}
        {selected?.detail && <p className="warnline">{selected.detail}</p>}
        {row.availability?.length > 0 && <>
          <div className="slot-key"><i className="slot-busy"/>已占用<i className="slot-free"/>共同空档<i className="slot-pick"/>建议上课</div>
          {row.availability.map(d => {
            const original = row.day === d.day;
            const chart = <Timeline key={d.day} data={d} window={compare.window} slot={slot} label={original ? "原日" : "建议日"} />;
            return original && row.suggestedDay && compact
              ? <details className="original-day" key={d.day}><summary>查看{dow(d.day)}原日空档</summary>{chart}</details>
              : chart;
          })}
        </>}
      </>}
    </section>
  </div>;
}
