import { ChevronDown, ChevronUp, Copy, Pencil } from "lucide-react";
import { useEffect, useState } from "react";
import { cancellationTier } from "../../../../course-feedback-tracker/src/cancellation/rules";
import { conflictMap } from "@/domain/conflict";
import { isAllDay, sessionOf } from "@/domain/staff";
import { WEEKDAYS, dayLabel, monthKey, calendarSpan as span, weekday, DAY } from "@/domain/time";
import { CANCEL_TIERS, KINDS, TIER_TEXT, familyOf, isCancelled, studentsOf, teachersOf } from "@/domain/types";
import type { Entry } from "@/domain/types";
import { ConflictMark, Glyph, Pop, Select } from "../ui";
import { useEntries } from "./Board";
import { conflictText, useStaff } from "./model";
import type { Block } from "./model";

/** 点一下日程先看这张小卡片：谁、几点、在哪、撞没撞；常用的几步直接在这里做 */
export function Peek({ e, at, onClose }: { e: Entry; at: HTMLElement; onClose: () => void }) {
  const { name, me, now, edit, create, apply } = useStaff();
  const { entries = [] } = useEntries(e.startsAt - DAY, e.startsAt + DAY);
  const [busy, setBusy] = useState(false);
  const [showAllTeachers, setShowAllTeachers] = useState(false);
  // 晚托是合起来画的一条，操作要落到每一行上
  const night = sessionOf(entries.find((x) => x.id === e.id) ?? e, entries), draft = (e as Block).layer === "draft", can = me.phase >= 3 && !draft, off = isCancelled(e);
  const hits = draft ? [] : conflictMap(entries).get(e.id) ?? [];
  const run = async (f: Promise<boolean>) => { setBusy(true); const ok = await f; setBusy(false); if (ok) onClose(); };
  const cancel = (tier: string) => run(apply({ changes: [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: tier })) } }], done: tier ? "已取消这节" : "已恢复上课" }));
  // 按现在的时间该收多少放第一个，省得一上来就指着最贵的
  const fit = cancellationTier({ startMs: e.startsAt }, now, "personal").tier, tiers = [fit, ...CANCEL_TIERS.filter((t) => t !== fit)];
  const lesson = familyOf(e.kind) === "lesson", single = lesson && e.kind !== "evening";
  useEffect(() => { const f = (k: KeyboardEvent) => { if (k.key === "Enter" && can && !(k.target as Element).closest(".pop button, input, textarea")) { k.preventDefault(); edit(night[0]); } }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, [can, e, edit]);
  const students = night.flatMap((x) => x.seats.flatMap((s) => s.students.map((id) => ({ id, s, x })))), shifts = night.length > 1 ? night.filter((x) => !studentsOf(x).length) : [];
  return (
    <Pop at={at} side="beside" focus className="peek lesson-peek" label={e.title} onClose={onClose}>
      <header className={`k-${e.kind}`}><i className="tile"><Glyph kind={e.kind} size={17} /></i><div><h2>{e.title}</h2><p>{KINDS[e.kind].label !== e.title && KINDS[e.kind].label}{off && "，已取消"}{draft && "，还没发布的草稿"}</p></div></header>
      <dl>
        <dt>时间</dt><dd>{dayLabel(e.startsAt)} {WEEKDAYS[weekday(e.startsAt)]} {isAllDay(e) ? "整天" : span(Math.min(...night.map((x) => x.startsAt)), Math.max(...night.map((x) => x.endsAt)))}</dd>
        {e.place && <><dt>地点</dt><dd>{e.place}</dd></>}
        {shifts.length ? <><dt>值班</dt><dd>{shifts.sort((a, b) => a.startsAt - b.startsAt).map((x) => <p key={x.id}>{teachersOf(x).join("、")}<span>{span(x.startsAt, x.endsAt)}</span></p>)}</dd></> : teachersOf(e).length > 0 && <><dt>老师</dt><dd>{teachersOf(e).length > 6 && !showAllTeachers ? <button type="button" className="peek-fold" onClick={() => setShowAllTeachers(true)}><span>共 {teachersOf(e).length} 位老师</span><ChevronDown size={14} /></button> : <>{teachersOf(e).join("、")}{teachersOf(e).length > 6 && <button type="button" className="peek-fold inline" onClick={() => setShowAllTeachers(false)}>收起<ChevronUp size={13} /></button>}</>}</dd></>}
        {students.length > 0 && <><dt>学生</dt><dd>{students.slice(0, 8).map(({ id, s, x }) => <p key={id + x.id} className={s.cancel ? "off" : ""}>{name(id)}<span>{night.length > 1 ? span(x.startsAt, x.endsAt) : s.cancel ? TIER_TEXT[s.cancel] ?? s.cancel : s.price && single ? `¥${s.price}` : ""}</span></p>)}{students.length > 8 && <p>还有 {students.length - 8} 位</p>}</dd></>}
        {e.seats[0]?.info && <><dt>内容</dt><dd>{e.seats[0].info}</dd></>}
      </dl>
      {hits.length > 0 && <div className="peek-hit"><ConflictMark /><ul>{[...new Set(hits.map((c) => conflictText(c, name)))].slice(0, 3).map((t) => <li key={t}>{t}</li>)}</ul></div>}
      {can ? <footer>
        <button className="btn sm primary" onClick={() => edit(night[0])}><Pencil size={14} />修改</button>
            {single && e.seats.length === 1 && <Select className="btn sm" label="取消这节" text={off ? undefined : "取消这节"} value={e.seats[0].cancel} disabled={busy} onChange={(v) => { if (v !== e.seats[0].cancel) void cancel(v); }} options={(off ? ["", ...tiers] : tiers).map((id) => ({ id: id as string, label: id ? `${TIER_TEXT[id]}${id === fit && !off ? "（按现在算）" : ""}` : "恢复上课" }))} />}
            <div className="grow" /><button className="btn sm ghost" onClick={() => create({ startsAt: e.startsAt + 7 * DAY }, e)}><Copy size={14} />再排一节</button>
      </footer> : <footer><span className="quiet">{draft ? `到「下月排课」里改 ${Number(monthKey(e.startsAt).slice(5))} 月的草稿` : "现在以飞书为准，要改请到飞书"}</span></footer>}
    </Pop>
  );
}
