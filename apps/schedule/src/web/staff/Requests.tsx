import { useState } from "react";
import { DAY, HOUR, WEEKDAYS, clock, dayLabel, dayStart, weekday } from "@/domain/time";
import { readCommand } from "@/domain/ai";
import { propose } from "@/domain/solver";
import { CANCEL_TIERS } from "@/domain/types";
import type { ChangeRequest, Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import { Failed, Glyph, Segmented, Skeleton, useToast } from "../ui";
import { useEntries } from "./Board";
import { slotText, useStaff } from "./model";

export interface RequestRow extends ChangeRequest { who: string; entry: Entry | null }
export const useRequests = () => useGet<{ requests: RequestRow[] }>("/requests");

export function Requests() {
  const { data, error, reload } = useRequests();
  const [tab, setTab] = useState<"open" | "past">("open");
  const list = (data?.requests ?? []).filter((r) => (r.status === "open") === (tab === "open")).sort((a, b) => (tab === "open" ? (a.entry?.startsAt ?? 0) - (b.entry?.startsAt ?? 0) : b.createdAt - a.createdAt));
  const open = data?.requests.filter((r) => r.status === "open").length;
  return (
    <section className="requests">
      <div className="bar"><h1>待处理</h1><Segmented label="状态" value={tab} onChange={setTab} options={[{ id: "open", label: `没处理${open ? ` ${open}` : ""}` }, { id: "past", label: "处理过" }]} /></div>
      {!data ? error ? <Failed text={error} retry={reload} /> : <Skeleton /> : !list.length ? <div className="empty"><p>{tab === "open" ? "都处理完了" : "还没有处理过的申请"}</p></div> : <ul className="req-list">{list.map((r) => <Row key={r.id} r={r} />)}</ul>}
    </section>
  );
}

const ago = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.round(ms / 60000))} 分钟前` : ms < DAY ? `${Math.round(ms / HOUR)} 小时前` : `${Math.round(ms / DAY)} 天前`);

function Row({ r }: { r: RequestRow }) {
  const { now, me, open } = useStaff();
  const toast = useToast();
  const [tier, setTier] = useState(r.tier || (r.role === "student" && r.entry?.kind !== "evening" ? "提前取消-0%" : ""));
  const [pick, setPick] = useState(-1);
  const [reply, setReply] = useState("");
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState(false);
  const e = r.entry;
  const near = useEntries(dayStart(now), dayStart(now) + 21 * DAY);
  const slots = r.kind === "move" && e && r.status === "open" && near.entries ? options(e, near.entries, now, r.note) : [];

  const finish = async (status: "done" | "rejected") => {
    const next = e && status === "done" ? (r.kind === "move" ? { ...e, ...slots[pick] } : { ...e, seats: e.seats.map((s) => (r.role === "teacher" || s.students.includes(r.personId) ? { ...s, cancel: tier || "提前取消-0%" } : s)) }) : null;
    setBusy(true);
    try {
      await call("POST", "/requests/resolve", { id: r.id, status, reply, requestId: requestId(), allowWarn: warn, ...(next ? { changes: [{ op: "update", id: e!.id, rev: e!.rev, entry: next }] } : {}) });
      setGone(true);
      toast({ text: status === "rejected" ? "已回复，课表没动" : r.kind === "move" ? `已改到${dayLabel(next!.startsAt)} ${clock(next!.startsAt)}` : "已取消这节课" });
      setTimeout(() => { invalidate("/requests"); invalidate("/entries"); }, 260);
    } catch (x) { if (x instanceof ApiError && x.extra.confirm) setWarn(true); if (x instanceof ApiError && x.extra.stale) invalidate("/"); toast({ text: (x as Error).message, bad: true }); }
    setBusy(false);
  };

  return (
    <li className={`req ${r.kind}${gone ? " gone" : ""}`}><div>
      <div className="req-main">
        <p><b>{r.who}</b>{r.role === "teacher" ? "老师" : ""}{r.kind === "move" ? "想换时间" : r.reason === "sick" ? "请病假" : "请假"}<span className="quiet">{ago(now - r.createdAt)}</span></p>
        {e ? <button className="req-entry" onClick={() => open(e)}><Glyph kind={e.kind} size={14} />{slotText(e)} {e.title}</button> : <span className="quiet">这节课已经不在课表里</span>}
        {r.note && <blockquote>{r.note}</blockquote>}
        {r.status !== "open" && <p className="quiet">{r.status === "done" ? "已处理" : "没同意"}{r.reply && `：${r.reply}`}</p>}
      </div>
      {r.status === "open" && <div className="req-act">
        {r.kind === "move" ? near.entries && (slots.length ? <div className="chips" role="radiogroup" aria-label="改到">{slots.map((s, i) => <button key={s.startsAt} role="radio" aria-checked={i === pick} onClick={() => setPick(i)}>{dayLabel(s.startsAt)} {WEEKDAYS[weekday(s.startsAt)]} {clock(s.startsAt)}</button>)}</div> : <p className="quiet">三周内没有师生都空的时间</p>) : r.role === "student" && e?.kind !== "evening" && <label className="tier"><span>收费</span><select value={tier} onChange={(x) => setTier(x.target.value)}>{CANCEL_TIERS.map((t) => <option key={t}>{t}</option>)}</select></label>}
        <input value={reply} onChange={(x) => setReply(x.target.value)} placeholder="给对方回一句" aria-label="回复" />
        <button className="btn sm" disabled={busy} onClick={() => finish("rejected")}>不同意</button>
        <button className="btn sm primary" disabled={busy || me.phase < 3 || !e || (r.kind === "move" && pick < 0)} onClick={() => finish("done")}>{warn ? "知道了，仍然保存" : r.kind === "move" ? "改时间" : "取消这节课"}</button>
      </div>}
    </div></li>
  );
}

/** 换时间：同一位老师、同样长，三周内师生都空的前几个，每天最多一个 */
function options(e: Entry, all: Entry[], now: number, note: string) {
  // 对方写了「周日下午」就先找周日下午，找不到再看别的时间
  const { window } = readCommand(note, [], now, []);
  const days = [...note.matchAll(/(?:周|星期|礼拜)([一二三四五六日天])/g)].map((m) => "一二三四五六日".indexOf(m[1].replace("天", "日")));
  const want = { window, weekdays: days.length ? days : /周末/.test(note) ? [5, 6] : [] };
  const s = e.seats[0];
  const search = (weekdays: number[], window: [number, number]) => propose({ students: [...new Set(e.seats.flatMap((x) => x.students))], teachers: s.teachers, types: s.types, kind: e.kind, place: e.place, minutes: (e.endsAt - e.startsAt) / 60000, perWeek: 1, from: dayStart(now) + DAY, to: dayStart(now) + 21 * DAY, weekdays, window }, all.filter((x) => x.id !== e.id), now);
  const wanted = want.weekdays.length || want.window ? search(want.weekdays, want.window ?? [540, 1290]) : [];
  const found = wanted.length ? wanted : search([], [540, 1290]);
  const seen = new Set<number>();
  return found.flatMap((o) => o.slots).filter((x) => { const d = dayStart(x.startsAt); return !seen.has(d) && !!seen.add(d); }).sort((a, b) => a.startsAt - b.startsAt).slice(0, 5).map(({ startsAt, endsAt }) => ({ startsAt, endsAt }));
}
