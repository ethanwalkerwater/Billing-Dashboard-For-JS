import { Check, CircleDashed, RefreshCw, RotateCcw, TriangleAlert } from "lucide-react";
import { useRef, useState } from "react";
import { WEEKDAYS, addMonths, clock, dayLabel, monthKey, weekday } from "@/domain/time";
import type { LogRow } from "@/domain/types";
import type { RowDiff } from "@/domain/feishu";
import type { Settings } from "@/server/ports";
import { call, invalidate, useGet } from "../client";
import { Failed, Pop, Segmented, Skeleton, SureButton, useToast } from "../ui";
import { Bar } from "./Bar";
import { useStaff } from "./model";

interface SyncData { settings: Settings }
const STEPS = [["只看", "飞书照常用，这里只看"], ["排下月", "下月草稿在这里排，确认后写进飞书"], ["在这里改", "改动先写飞书再保存"]] as const;
/** 切之前把后果说在按钮上 */
const GO = ["", "确定，草稿发布会写进飞书", "确定，在这里改会写进飞书", "确定，飞书不再更新"], BACK = ["确定，全校只能在飞书里改课", "确定，改课要回到飞书", "确定，重新写回飞书"];
const VIA: Record<string, string> = { manual: "手动", ai: "AI", plan: "下月排课", feishu: "飞书里改的", undo: "撤回" };

// 重读期间即使切换页面，也不能从另一个入口重复提交。
let pulling = false;
export async function pullSchedule(month: string) {
  if (pulling) throw new Error("正在从飞书重读，请稍候");
  pulling = true;
  try {
    const { changed } = await call<{ changed: number }>("POST", "/sync/pull", { month });
    invalidate("/entries");
    return changed ? `${Number(month.slice(5))} 月更新了 ${changed} 个日程` : `${Number(month.slice(5))} 月已经是最新的`;
  } finally { pulling = false; }
}

export function QuickSync() {
  const { now, me } = useStaff();
  const toast = useToast(), ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
  if (me.phase === 4) return null;
  const read = async (month: string) => {
    setOpen(false);
    setBusy(true);
    try {
      const text = await pullSchedule(month);
      invalidate("/sync");
      invalidate("/logs");
      toast({ text });
    } catch (e) { toast({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  return <>
    <button ref={ref} className="btn sm quietly quick-sync" title="从飞书重读课表" aria-label="飞书同步" aria-haspopup="dialog" aria-expanded={open} aria-busy={busy} disabled={busy} onClick={() => setOpen(!open)}>
      <RefreshCw size={15} /><span>{busy ? "同步中" : "同步"}</span>
    </button>
    {open && <Pop at={ref} focus label="从飞书重读课表" onClose={() => setOpen(false)}>
      <div className="acct-menu sync-menu">
        <div className="quiet">从飞书重读课表</div>
        {["本月", "下月"].map((label, i) => {
          const month = addMonths(monthKey(now), i);
          return <button key={month} onClick={() => void read(month)}>{label}<span className="quiet">{month.slice(0, 4)} 年 {Number(month.slice(5))} 月</span></button>;
        })}
        <hr /><button className="acct-link" onClick={() => { setOpen(false); location.hash = "sync"; }}>同步记录与核对</button>
      </div>
    </Pop>}
  </>;
}

/** 和飞书并行：走到哪一步、对没对上、哪些服务迁走了、谁改了什么 */
export function Sync() {
  const { now, me } = useStaff();
  const { data, error, reload } = useGet<SyncData>("/sync");
  const logs = useGet<{ logs: LogRow[] }>("/logs");
  const toast = useToast();
  const [busy, setBusy] = useState("");
  const [diffs, setDiffs] = useState<RowDiff[] | null>(null);
  const [off, setOff] = useState<"0" | "1">("0");
  if (!data) return error ? <Failed text={error} retry={reload} /> : <Skeleton />;
  const { settings: s } = data;
  const run = async (key: string, fn: () => Promise<string | void>, back?: () => void) => { setBusy(key); try { const t = await fn(); if (t) toast({ text: t, solo: true, action: back && { label: "撤回", run: back } }); } catch (e) { toast({ text: (e as Error).message, bad: true }); } setBusy(""); invalidate("/sync"); invalidate("/logs"); };
  const month = addMonths(monthKey(now), Number(off)), label = (n: number) => `${Number(addMonths(monthKey(now), n).slice(5))} 月`;
  const checked = s.checks[month], stale = checked && now - checked.at > 864e5;
  const check = () => run("check", async () => { const r = await call<{ rows: number; unreadable: number; diffs: RowDiff[] }>("POST", "/sync/check", { month }); setDiffs(r.diffs); return r.unreadable ? `${r.unreadable} 行时间异常，请先核实` : r.diffs.length ? `${label(Number(off))}有 ${r.diffs.length} 处不一样` : `${label(Number(off))}核对过了，${r.rows} 行都一样`; });
  const pull = () => run("pull", async () => { const text = await pullSchedule(month); setDiffs(null); return text; });
  const move = (phase: number) => run("phase", async () => { await call("POST", "/settings", { phase }); window.location.reload(); return `已切到「${STEPS[phase - 1][0]}」`; });
  const syncState = !checked ? "idle" : checked.diffs || checked.unreadable ? "bad" : "ok";
  return (
    <section className="sync">
      <Bar title="飞书同步" />
      <div className={`sync-now ${syncState}`}><i>{syncState === "bad" ? <TriangleAlert size={22} /> : syncState === "idle" ? <CircleDashed size={22} strokeWidth={2.2} /> : <Check size={22} strokeWidth={2.6} />}</i><div><b>{!checked ? "还没和飞书对过" : checked.unreadable ? `有 ${checked.unreadable} 行时间异常` : checked.diffs ? `和飞书有 ${checked.diffs} 处不一样` : "和飞书一样"}</b><span>{checked ? `${dayLabel(checked.at)} ${clock(checked.at)} 核对了 ${Number(month.slice(5))} 月 ${checked.rows} 行${stale ? "，已经过了一天" : ""}` : "核对一次就知道两边对不对得上"}{s.syncedAt[month] ? `，${label(Number(off))}的课读到 ${dayLabel(s.syncedAt[month])} ${clock(s.syncedAt[month])}` : ""}</span></div>
        <div className="grow" /><Segmented label="哪个月" value={off} onChange={(v) => { setOff(v); setDiffs(null); }} options={[{ id: "0", label: label(0) }, { id: "1", label: label(1) }]} /><button className="btn" disabled={!!busy || me.phase === 4} onClick={pull}>{busy === "pull" ? "正在读飞书" : s.syncedAt[month] ? "从飞书重读" : "从飞书读入"}</button><button className="btn primary" disabled={!!busy || me.phase === 4} onClick={check}>{busy === "check" ? "正在逐行比" : "核对"}</button></div>
      {diffs && diffs.length > 0 && <ul className="why">{diffs.slice(0, 8).map((d) => <li key={d.rid}>{dayLabel(d.startsAt)} {clock(d.startsAt)}：{d.kind === "missing" ? "新课表里没有" : d.kind === "extra" ? "飞书里没有" : d.fields.join("、")}</li>)}</ul>}
      <ol className="steps">{STEPS.map(([t, d], i) => { const n = i + 1; return (
        <li key={t} className={n < s.phase ? "past" : n === s.phase ? "here" : ""} aria-current={n === s.phase ? "step" : undefined}><i>{n < s.phase ? <Check size={14} strokeWidth={3} /> : n}</i><b>{t}</b><p>{d}</p>
          {n === s.phase + 1 && (<SureButton sure={GO[i]} disabled={!!busy} onSure={() => move(n)}>切到这一步</SureButton>)}
          {n === s.phase - 1 && <SureButton className="btn sm ghost" sure={BACK[i]} disabled={!!busy} onSure={() => move(n)}>退回这一步</SureButton>}</li>); })}</ol>
      <div className="two">
        <div className="sync-card">
          <h2>同步记录</h2>
          <p className="quiet">网页保存时先写入飞书。直接在飞书修改后，请手动重读对应月份。</p>
          <ul className="sync-months">{[0, 1].map(i => {
            const m = addMonths(monthKey(now), i), c = s.checks[m];
            const bad = !!(c && (c.unreadable || c.diffs));
            const ok = !!(c && !bad && now - c.at <= 864e5);
            const txt = !s.syncedAt[m] ? "尚未读入" : !c ? "待核对" : bad ? `${c.diffs} 处差异，${c.unreadable} 行异常` : now - c.at > 864e5 ? "请重新核对" : `${c.rows} 行一致`;
            return <li key={m}><b>{label(i)}</b><span className={`mark${bad ? " stop" : ok ? " p-confirmed" : " p-changes"}`}>{txt}</span></li>;
          })}</ul>
          <button className="btn sm" disabled={!!busy} onClick={() => run("people", async () => {
            const {count} = await call<{count: number}>("POST", "/sync/people");
            invalidate("/people"); return `已更新 ${count} 位师生`;
          })}>更新师生名单</button>
        </div>
        <div><h2>谁改了什么</h2>
          {!logs.data ? <Skeleton /> : !logs.data.logs.length ? <p className="quiet">还没有改动</p> : <ul className="logs">{logs.data.logs.slice(0, 40).map((l) => <li key={l.id}><div><b>{l.summary}</b><span className="quiet">{l.via === "feishu" ? "" : `${l.actor}，`}{VIA[l.via] ?? l.via}，{dayLabel(l.at)} {WEEKDAYS[weekday(l.at)]} {clock(l.at)}</span></div>{me.phase === 3 && l.via !== "undo" && <button className="btn sm ghost" disabled={!!busy} onClick={() => run("undo", async () => { await call("POST", "/undo", { id: l.id }); invalidate("/entries"); return "已撤回"; })}><RotateCcw size={14} />撤回</button>}</li>)}</ul>}
        </div>
      </div>
    </section>
  );
}
