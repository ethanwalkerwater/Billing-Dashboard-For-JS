import { CircleAlert } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { findConflicts } from "@/domain/conflict";
import { DAY, HOUR, WEEKDAYS, clock, dayLabel, dayStart, minuteOfDay, weekday } from "@/domain/time";
import { leaveWays, moveSlots } from "@/domain/staff";
import { CANCEL_TIERS, TIER_TEXT, studentsOf, teachersOf } from "@/domain/types";
import type { ChangeRequest, Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import { DatePick, Failed, Glyph, Segmented, Select, Skeleton, TimePick, useToast } from "../ui";
import { Bar } from "./Bar";
import { useEntries } from "./Board";
import { conflictText, short, slotText, useStaff } from "./model";

export interface RequestRow extends ChangeRequest { who: string; entry: Entry | null }
export const useRequests = () => useGet<{ requests: RequestRow[] }>("/requests");

export function Requests() {
  const { data, error, reload } = useRequests();
  const [tab, setTab] = useState<"open" | "past">("open");
  const list = (data?.requests ?? []).filter((r) => (r.status === "open") === (tab === "open")).sort((a, b) => (tab === "open" ? (a.entry?.startsAt ?? 0) - (b.entry?.startsAt ?? 0) : b.createdAt - a.createdAt));
  const open = data?.requests.filter((r) => r.status === "open").length;
  return (
    <section className="requests">
      <Bar title="待处理"><Segmented label="状态" value={tab} onChange={setTab} options={[{ id: "open", label: `没处理${open ? ` ${open}` : ""}` }, { id: "past", label: "处理过" }]} /></Bar>
      {!data ? error ? <Failed text={error} retry={reload} /> : <Skeleton /> : !list.length ? <div className="empty"><p>{tab === "open" ? "都处理完了" : "还没有处理过的申请"}</p></div> : <ul className={`req-list ${tab}`}>{list.map((r) => <Row key={r.id} r={r} others={list.filter((o) => o.id !== r.id && o.entryId === r.entryId && o.status === "open")} />)}</ul>}
    </section>
  );
}

const ago = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.round(ms / 60000))} 分钟前` : ms < DAY ? `${Math.round(ms / HOUR)} 小时前` : `${Math.round(ms / DAY)} 天前`);

function Row({ r, others }: { r: RequestRow; others: RequestRow[] }) {
  const { now, me, open, name, people } = useStaff();
  const toast = useToast();
  const [tier, setTier] = useState(r.tier || (r.role === "student" && r.entry?.kind !== "evening" ? "提前取消-0%" : ""));
  const [pick, setPick] = useState(-1);
  const [own, setOwn] = useState<{ day: number; min: number } | null>(null);
  const back = useRef<HTMLInputElement>(null);
  const [reply, setReply] = useState("");
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState(false);
  const [why, setWhy] = useState("");
  const e = r.entry;
  const cover = r.kind === "leave" && r.role === "teacher" && r.status === "open" && !!e;
  const near = useEntries(dayStart(now), Math.max(dayStart(now) + 21 * DAY, cover ? e.startsAt + 16 * DAY : 0));
  const slots = r.kind === "move" && e && r.status === "open" && near.entries ? moveSlots(e, near.entries, now, r.note) : [];

  // 老师来不了：先找人代，再挪时间，最后才是取消
  const ways = useMemo(() => (cover && near.entries ? leaveWays(e, r.personId, near.entries, now, dayStart(e.startsAt) + DAY, people) : []), [cover, near.entries, people]); // eslint-disable-line react-hooks/exhaustive-deps
  const way = ways[pick];
  const chosen = own ? (() => { const s = own.day + own.min * 60000; return e && s > now && s !== e.startsAt ? { startsAt: s, endsAt: s + e.endsAt - e.startsAt } : null; })() : slots[pick] ?? null;
  // 第 3 步之前课表在飞书里改，这里只把申请关掉；课已经被删的也一样
  const direct = me.phase >= 3 && !!e;
  const bad = own && chosen && e ? findConflicts({ ...e, ...chosen }, near.entries ?? []) : [];

  const finish = async (status: "done" | "rejected") => {
    if (status === "rejected" && !reply.trim()) { setWhy("不同意要写一句为什么，对方会看到"); back.current?.focus(); return; }
    const next = direct && status === "done" ? (way ? { ...way.entry, id: e.id } : r.kind === "move" ? { ...e, ...chosen! } : { ...e, seats: e.seats.map((s) => (r.role === "teacher" || s.students.includes(r.personId) ? { ...s, cancel: tier || "提前取消-0%" } : s)) }) : null;
    setBusy(true);
    try {
      const { logs, closed } = await call<{ logs?: string[]; closed?: string[] }>("POST", "/requests/resolve", { id: r.id, status, reply, requestId: requestId(), allowWarn: warn, ...(next ? { changes: [{ op: "update", id: e!.id, rev: e!.rev, entry: next }] } : {}) });
      setGone(true);
      toast({ text: status === "rejected" ? "已回复，课表没动" : !direct ? "已告诉对方" : way && way.kind !== "cancel" ? `已改好，${way.title}` : r.kind === "move" ? `已改到${dayLabel(next!.startsAt)} ${clock(next!.startsAt)}` : "已取消这节课", action: logs?.length ? { label: "撤回", run: () => void call("POST", "/undo", { ids: logs, requests: closed ?? [r.id] }).then(() => { invalidate("/requests"); invalidate("/entries"); toast({ text: "已撤回，申请回到待处理" }); }, (x: Error) => toast({ text: x.message, bad: true })) } : undefined });
      setTimeout(() => { invalidate("/requests"); invalidate("/entries"); }, 260);
    } catch (x) { if (x instanceof ApiError && x.extra.confirm) setWarn(true); if (x instanceof ApiError && x.extra.stale) invalidate("/"); toast({ text: (x as Error).message, bad: true }); }
    setBusy(false);
  };

  const act = r.kind === "move" ? "想换时间" : r.reason === "sick" ? "请病假" : "请假", with_ = e ? [...studentsOf(e), ...teachersOf(e)].filter((x) => x !== r.personId).map((x) => short(name(x))).join("、") : "";
  const where = e ? `${slotText(e)} ${e.title}` : "";
  if (r.status !== "open") return (
    <li className="req past"><div>
      <p><b>{short(r.who)}</b>{r.role === "teacher" && "老师"}{act}<span className="quiet">{r.about || where}</span></p>
      <p className="quiet">{[r.status === "done" ? "已同意" : r.status === "withdrawn" ? "对方撤回了" : "没同意", r.result && (TIER_TEXT[r.result] ?? r.result), r.reply && `回复「${r.reply}」`].filter(Boolean).join("，")}</p>
      {e && r.about && r.about !== where && <button className="req-entry" onClick={(ev) => open(e, ev.currentTarget)}>现在是 {where}</button>}
    </div></li>);
  return (
    <li className={`req${gone ? " gone" : ""}`}><div>
      <header className={`k-${e?.kind ?? "block"}`}><i className="tile"><Glyph kind={e?.kind ?? "block"} size={17} /></i><div><p><b>{short(r.who)}</b>{r.role === "teacher" && "老师"}{act}<span className="quiet">{ago(now - r.createdAt)}</span></p>
        {e ? <button className="req-entry" onClick={(ev) => open(e, ev.currentTarget)}>{where}{with_ && <span>{with_}</span>}</button> : <span className="quiet">{r.about ? `${r.about}，已经不在课表里` : "这节课已经不在课表里"}</span>}</div></header>
      {r.note && <blockquote>{r.note}</blockquote>}
      {others.length > 0 && <p className="req-also"><CircleAlert size={14} />{others.map((o) => `${short(o.who)}也为这节课提了${o.kind === "move" ? "换时间" : "请假"}`).join("，")}，批一条，另一条一起办结</p>}
      {r.kind === "move" ? near.entries && e && <Field label={slots.length ? "师生都空的时间" : "三周内没有师生都空的时间"}><div className="chips" role="radiogroup" aria-label="改到">{slots.map((s, i) => <button key={s.startsAt} role="radio" aria-checked={!own && i === pick} onClick={() => { setOwn(null); setPick(i); }}>{dayLabel(s.startsAt)} {WEEKDAYS[weekday(s.startsAt)]} {clock(s.startsAt)}</button>)}<button role="radio" aria-checked={!!own} onClick={() => setOwn({ day: dayStart(Math.max(e.startsAt, now)), min: minuteOfDay(e.startsAt) })}>自选时间</button>{own && <span className="own"><DatePick now={now} min={dayStart(now)} value={own.day} onChange={(day) => setOwn({ ...own, day })} /><TimePick label="开始" value={own.min} onChange={(min) => setOwn({ ...own, min })} />{!chosen ? <span className="quiet">选一个以后的、和原来不同的时间</span> : bad[0] && <span className="why">{conflictText(bad[0], name)}</span>}</span>}</div></Field>
        : cover && direct ? <Field label="这节课怎么办"><div className="chips" role="radiogroup" aria-label="怎么安排">{ways.map((w, i) => <button key={w.title} role="radio" aria-checked={i === pick} onClick={() => { setPick(i); setWarn(false); }}>{w.title}</button>)}</div></Field>
          : r.role === "student" && e && e.kind !== "evening" && <Field label="收费"><Select className="btn sm" label="收费" value={tier} onChange={setTier} options={CANCEL_TIERS.map((t) => ({ id: t as string, label: TIER_TEXT[t] }))} /></Field>}
      <footer>
        <input ref={back} value={reply} aria-invalid={!!why} onChange={(x) => { setReply(x.target.value); setWhy(""); }} placeholder="给对方回一句" aria-label="回复" />
        <button className="btn" disabled={busy} onClick={() => finish("rejected")}>不同意</button>
        <button className="btn primary" disabled={busy || (direct && cover && !way) || (direct && r.kind === "move" && (!chosen || bad.some((c) => c.level === "stop")))} onClick={() => finish("done")}>{!direct ? (e ? "已在飞书改好" : "知道了") : warn ? "仍然改" : r.kind === "move" ? "改时间" : cover && way?.kind !== "cancel" ? "就这样改" : "取消这节课"}</button>
        {why && <span className="why">{why}</span>}
      </footer>
    </div></li>
  );
}
const Field = ({ label, children }: { label: string; children: ReactNode }) => <div className="req-field"><span>{label}</span>{children}</div>;
