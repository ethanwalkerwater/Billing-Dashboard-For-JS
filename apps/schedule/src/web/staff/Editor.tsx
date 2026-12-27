import { Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { findConflicts } from "@/domain/conflict";
import { makeSeats, methodFor, reseat } from "@/domain/feishu";
import { DAY, HOUR, at, clock, dateKey, dayLabel, isMonth, span, toMinutes } from "@/domain/time";
import { CANCEL_TIERS, KINDS, PLACES, familyOf, studentsOf, teachersOf } from "@/domain/types";
import type { Change, Entry, EntryInput, Family, Kind } from "@/domain/types";
import { ConflictMark, Glyph, PeoplePicker, Segmented, Sheet } from "../ui";
import { useEntries } from "./Board";
import { conflictText, useStaff } from "./model";

type Draft = Partial<EntryInput> & { teachers?: string[]; students?: string[] };
const FIRST: Record<Family, Kind> = { lesson: "one", meeting: "team", block: "block" };
const kindsIn = (f: Family) => (Object.keys(KINDS) as Kind[]).filter((k) => KINDS[k].family === f);

/** 新建和修改用同一张表。边填边查撞课，撞了就不能保存 */
export function Editor({ entry, seed, readOnly, onClose }: { entry?: Entry; seed?: Draft; readOnly?: boolean; onClose: () => void }) {
  const { people, name, apply, me, now } = useStaff();
  const from = entry ?? seed ?? {};
  const [kind, setKind] = useState<Kind>(from.kind ?? "one");
  const [title, setTitle] = useState(entry ? entry.seats[0]?.types.join("、") || entry.title : "");
  const [teachers, setTeachers] = useState(entry ? teachersOf(entry) : seed?.teachers ?? []);
  const [students, setStudents] = useState(entry ? studentsOf(entry) : seed?.students ?? []);
  const start = from.startsAt ?? now;
  const [day, setDay] = useState(dateKey(start));
  const [a, setA] = useState(clock(start));
  const [b, setB] = useState(clock(from.endsAt ?? start + 2 * HOUR));
  const [place, setPlace] = useState(from.place ?? PLACES[0]);
  const [info, setInfo] = useState(entry?.seats[0]?.info ?? "");
  const [prices, setPrices] = useState<Record<string, string>>(() => Object.fromEntries((entry?.seats ?? []).flatMap((s) => s.students.map((x) => [x, s.price]))));
  const [cancels, setCancels] = useState<Record<string, string>>(() => Object.fromEntries((entry?.seats ?? []).flatMap((s) => (s.students.length ? s.students : [""]).map((x) => [x, s.cancel]))));
  const [weeks, setWeeks] = useState(1);
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const locked = readOnly || me.phase < 3;
  const family = familyOf(kind);

  const staff = useMemo(() => people.filter((p) => p.role === "teacher"), [people]);
  const kids = useMemo(() => people.filter((p) => p.role === "student"), [people]);
  const subjects = useMemo(() => [...new Set(staff.filter((t) => !teachers.length || teachers.includes(t.id)).flatMap((t) => t.subjects ?? []))], [staff, teachers]);
  const valid = /^\d{4}-\d\d-\d\d$/.test(day) && isMonth(day.slice(0, 7)) && toMinutes(b) > toMinutes(a);
  const startsAt = valid ? at(day, a) : start, endsAt = valid ? at(day, b) : start + HOUR;
  const near = useEntries(startsAt - DAY, startsAt + ((weeks - 1) * 7 + 1) * DAY);

  const next = useMemo((): EntryInput => {
    const types = title.split(/[、,，]/).map((x) => x.trim()).filter(Boolean);
    const base = { kind, title: title.trim() || KINDS[kind].label, startsAt, endsAt, place };
    const fresh = makeSeats(kind, { teachers, students, types: types.length ? types : [KINDS[kind].label], method: entry?.kind === kind ? entry.seats[0]?.method ?? "" : methodFor(kind, students.length), info, calendarOf: (t) => people.find((p) => p.id === t)?.openId ?? "" });
    const seats = (entry ? reseat(entry.seats, fresh, family === "lesson" && students.length > 0) : fresh).map((s) => { const k = s.students.length === 1 ? s.students[0] : ""; return { ...s, price: prices[k] ?? s.price, cancel: cancels[k] ?? s.cancel }; });
    return { ...base, seats };
  }, [kind, title, startsAt, endsAt, place, teachers, students, info, prices, cancels, people, entry, family]);

  const all = near.entries ?? [];
  const repeat = Array.from({ length: weeks }, (_, i): EntryInput => ({ ...next, startsAt: next.startsAt + i * 7 * DAY, endsAt: next.endsAt + i * 7 * DAY, seats: i ? next.seats.map((s) => ({ ...s, rid: null })) : next.seats }));
  const bad = repeat.flatMap((x) => findConflicts({ ...x, id: entry?.id }, all));
  const stop = bad.some((c) => c.level === "stop");
  const missing = !valid ? "结束要晚于开始" : family !== "block" && !teachers.length ? "还没选老师" : family === "lesson" && !students.length ? "还没选学生" : "";

  const save = async () => {
    if (bad.length && !sure) { setSure(true); return; }
    setBusy(true);
    const changes: Change[] = entry ? [{ op: "update", id: entry.id, rev: entry.rev, entry: { ...next, id: entry.id } }] : repeat.map((x) => ({ op: "create", entry: x }));
    const ok = await apply({ changes, done: entry ? "已保存" : weeks > 1 ? `已新建 ${weeks} 节` : "已新建" });
    setBusy(false);
    if (ok) onClose();
  };
  const remove = async () => { setBusy(true); const ok = await apply({ changes: [{ op: "remove", id: entry!.id, rev: entry!.rev }], done: "已删除" }); setBusy(false); if (ok) onClose(); };
  const [ask, setAsk] = useState(false);
  const shift = (v: string) => { const len = toMinutes(b) - toMinutes(a); setA(v); if (v && len > 0) { const m = Math.min(toMinutes(v) + len, 23 * 60 + 45); setB(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`); } };

  return (
    <Sheet title={entry ? entry.title : "新建日程"} onClose={onClose} footer={locked ? <p className="quiet">{readOnly ? "这是还没发布的草稿，到「下月排课」里改" : "现在课表以飞书为准，这里只能看"}</p> : <>
      {entry && entry.startsAt > now && (ask ? <span className="sure">删掉就找不回来了<button className="btn sm danger" disabled={busy} onClick={remove}>删除</button><button className="btn sm" onClick={() => setAsk(false)}>留着</button></span> : <button className="btn ghost" onClick={() => setAsk(true)}><Trash2 size={16} />删除</button>)}
      <div className="grow" />
      {missing && <span className="quiet">{missing}</span>}
      <button className="btn primary" disabled={busy || !!missing || stop} onClick={save}>{busy ? "正在写入飞书" : sure && bad.length ? "知道了，仍然保存" : "保存"}</button></>}>
      <fieldset disabled={locked} className="form">
        <Segmented label="大类" value={family} onChange={(f) => setKind(FIRST[f])} options={[{ id: "lesson", label: "课程" }, { id: "meeting", label: "会议" }, { id: "block", label: "占用" }]} />
        {family !== "block" && <div className="kinds" role="radiogroup" aria-label="类型">{kindsIn(family).map((k) => <button type="button" key={k} role="radio" aria-checked={k === kind} className={`kind k-${k}`} onClick={() => setKind(k)}><Glyph kind={k} size={14} />{KINDS[k].label}</button>)}</div>}
        <label className="field"><span>{family === "lesson" ? "科目" : "名称"}</span><input list="subjects" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={family === "lesson" ? subjects[0] ?? "IG数学" : family === "meeting" ? "例会" : "空出"} /><datalist id="subjects">{family === "lesson" && subjects.map((s) => <option key={s} value={s} />)}</datalist></label>
        <div className="field"><span>老师</span><PeoplePicker people={staff} value={teachers} onChange={setTeachers} multi label="老师" placeholder="输入名字" /></div>
        {(family !== "meeting" || kind === "parent" || kind === "consult") && <div className="field"><span>学生</span><PeoplePicker people={kids} value={students} onChange={setStudents} multi label="学生" placeholder="输入名字或学号尾号" /></div>}
        <div className="when">
          <label className="field"><span>日期</span><input type="date" value={day} onChange={(e) => setDay(e.target.value)} /></label>
          <label className="field"><span>开始</span><input type="time" step={900} value={a} onChange={(e) => shift(e.target.value)} /></label>
          <label className="field"><span>结束</span><input type="time" step={900} value={b} onChange={(e) => setB(e.target.value)} /></label>
        </div>
        {family !== "block" && <div className="field"><span>地点</span><div className="chips" role="radiogroup" aria-label="地点">{PLACES.map((p) => <button type="button" key={p} role="radio" aria-checked={p === place} onClick={() => setPlace(p)}>{p}</button>)}</div></div>}
        {!entry && family !== "block" && <label className="field"><span>重复</span><select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}><option value={1}>只这一次</option>{[2, 4, 8, 12].map((n) => <option key={n} value={n}>每周一次，共 {n} 次</option>)}</select></label>}
        {family === "lesson" && students.length > 0 && <div className="seats"><div className="seats-h"><span>学生</span><span>单价</span><span>取消</span></div>{students.map((s) => <div key={s} className={cancels[s] ? "off" : ""}><b>{name(s)}</b><input inputMode="decimal" aria-label={`${name(s)}单价`} value={prices[s] ?? ""} onChange={(e) => setPrices({ ...prices, [s]: e.target.value.replace(/[^\d.]/g, "") })} /><select aria-label={`${name(s)}取消`} value={cancels[s] ?? ""} onChange={(e) => setCancels({ ...cancels, [s]: e.target.value })}><option value="">正常上课</option>{CANCEL_TIERS.map((t) => <option key={t} value={t}>{t}</option>)}</select></div>)}</div>}
        {family === "meeting" && <label className="field"><span>会议内容</span><textarea rows={3} value={info} onChange={(e) => setInfo(e.target.value)} /></label>}
      </fieldset>
      {bad.length > 0 && <div className={`clashes${stop ? " stop" : ""}`} role="alert"><ConflictMark label={stop ? "撞课，不能保存" : "请留意"} /><ul>{bad.slice(0, 4).map((c, i) => <li key={i}>{conflictText(c, name)}</li>)}{bad.length > 4 && <li>还有 {bad.length - 4} 处</li>}</ul></div>}
      {entry && <p className="quiet when-now">{dayLabel(entry.startsAt)} {span(entry.startsAt, entry.endsAt)}</p>}
    </Sheet>
  );
}
