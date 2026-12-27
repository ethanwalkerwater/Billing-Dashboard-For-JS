import { Check, RotateCcw, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { WEEKDAYS, addMonths, clock, dayLabel, monthKey, weekday } from "@/domain/time";
import type { LogRow } from "@/domain/types";
import type { RowDiff } from "@/domain/feishu";
import type { Settings } from "@/server/ports";
import { call, invalidate, useGet } from "../client";
import { Failed, Segmented, Skeleton, SureButton, Switch, useToast } from "../ui";
import { Bar } from "./Bar";
import { useStaff } from "./model";

interface SyncData { settings: Settings; consumers: { id: string; name: string; reads: string }[] }
const STEPS = [["只看", "飞书照常用，这里只看"], ["排下月", "下月草稿在这里排，确认后写进飞书"], ["在这里改", "改动先写飞书再保存，两边始终一样"], ["停用飞书", "所有服务都改读新课表之后"]] as const;
/** 切之前把后果说在按钮上 */
const GO = ["", "确定，草稿发布会写进飞书", "确定，在这里改会写进飞书", "确定，飞书不再更新"], BACK = ["确定，全校只能在飞书里改课", "确定，改课要回到飞书", "确定，重新写回飞书"];
const VIA: Record<string, string> = { manual: "手动", ai: "AI", plan: "下月排课", feishu: "飞书里改的", undo: "撤回" };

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
  const { settings: s, consumers } = data;
  const left = consumers.filter((c) => !s.moved.includes(c.id)).length, stale = s.checked && now - s.checked.at > 864e5;
  const run = async (key: string, fn: () => Promise<string | void>, back?: () => void) => { setBusy(key); try { const t = await fn(); if (t) toast({ text: t, solo: true, action: back && { label: "撤回", run: back } }); } catch (e) { toast({ text: (e as Error).message, bad: true }); } setBusy(""); invalidate("/sync"); invalidate("/logs"); };
  const month = addMonths(monthKey(now), Number(off)), label = (n: number) => `${Number(addMonths(monthKey(now), n).slice(5))} 月`;
  const check = () => run("check", async () => { const r = await call<{ rows: number; diffs: RowDiff[] }>("POST", "/sync/check", { month }); setDiffs(r.diffs); return r.diffs.length ? `${label(Number(off))}有 ${r.diffs.length} 处不一样` : `${label(Number(off))}核对过了，${r.rows} 行都一样`; });
  const change = (key: string, body: Partial<Settings>, was: Partial<Settings>, text: string) => run(key, async () => { await call("POST", "/settings", body); return text; }, () => void run(key, async () => { await call("POST", "/settings", was); return "已撤回"; }));
  const pull = () => run("pull", async () => { const r = await call<{ changed: number }>("POST", "/sync/pull", { month }); setDiffs(null); invalidate("/entries"); return r.changed ? `更新了 ${r.changed} 个日程` : "本来就是最新的"; });
  const move = (phase: number) => run("phase", async () => { await call("POST", "/settings", { phase }); invalidate("/me"); return `已切到「${STEPS[phase - 1][0]}」`; });
  return (
    <section className="sync">
      <Bar title="飞书同步" />
      <div className={`sync-now${s.checked?.diffs ? " bad" : ""}`}><i>{s.checked?.diffs ? <TriangleAlert size={22} /> : <Check size={22} strokeWidth={2.6} />}</i><div><b>{!s.checked ? "还没和飞书对过" : s.checked.diffs ? `和飞书有 ${s.checked.diffs} 处不一样` : "和飞书一样"}</b><span>{s.checked ? `${dayLabel(s.checked.at)} ${clock(s.checked.at)} 核对了 ${Number(s.checked.month.slice(5))} 月 ${s.checked.rows} 行${stale ? "，已经过了一天" : ""}` : "核对一次就知道两边对不对得上"}{s.syncedAt[month] ? `，${label(Number(off))}的课读到 ${dayLabel(s.syncedAt[month])} ${clock(s.syncedAt[month])}` : ""}</span></div>
        <div className="grow" /><Segmented label="哪个月" value={off} onChange={(v) => { setOff(v); setDiffs(null); }} options={[{ id: "0", label: label(0) }, { id: "1", label: label(1) }]} /><button className="btn" disabled={!!busy || me.phase === 4} onClick={pull}>{busy === "pull" ? "正在读飞书" : s.syncedAt[month] ? "从飞书重读" : "从飞书读入"}</button><button className="btn primary" disabled={!!busy || me.phase === 4} onClick={check}>{busy === "check" ? "正在逐行比" : "核对"}</button></div>
      {diffs && diffs.length > 0 && <ul className="why">{diffs.slice(0, 8).map((d) => <li key={d.rid}>{dayLabel(d.startsAt)} {clock(d.startsAt)}：{d.kind === "missing" ? "新课表里没有" : d.kind === "extra" ? "飞书里没有" : d.fields.join("、")}</li>)}</ul>}
      <ol className="steps">{STEPS.map(([t, d], i) => { const n = i + 1; return (
        <li key={t} className={n < s.phase ? "past" : n === s.phase ? "here" : ""} aria-current={n === s.phase ? "step" : undefined}><i>{n < s.phase ? <Check size={14} strokeWidth={3} /> : n}</i><b>{t}</b><p>{d}</p>
          {n === s.phase + 1 && (n === 4 && left > 0 ? <span className="wait">还差 {left} 个服务</span> : <SureButton sure={GO[i]} disabled={!!busy} onSure={() => move(n)}>切到这一步</SureButton>)}
          {n === s.phase - 1 && <SureButton className="btn sm ghost" sure={BACK[i]} disabled={!!busy} onSure={() => move(n)}>退回这一步</SureButton>}</li>); })}</ol>
      <div className="two">
        <div>
          <h2>改读新课表的服务<span className="quiet">{consumers.length - left} / {consumers.length}</span></h2>
          <ul className="consumers">{consumers.map((c) => { const on = s.moved.includes(c.id); return <li key={c.id}><div><b>{c.name}</b><span className="quiet">{on ? "读新课表" : `读飞书：${c.reads}`}</span></div><Switch label={`${c.name}改读新课表`} on={on} disabled={!!busy} onChange={() => void change("moved", { moved: on ? s.moved.filter((x) => x !== c.id) : [...s.moved, c.id] }, { moved: s.moved }, on ? `${c.name}记回读飞书` : `${c.name}记为读新课表`)} /></li>; })}</ul>
          <label className="opt-row"><div><b>AI 方案没有提醒时直接执行</b><span>只有一个方案才会，改完能撤回</span></div><Switch label="AI 直接执行" on={s.aiAuto} disabled={!!busy} onChange={() => void change("auto", { aiAuto: !s.aiAuto }, { aiAuto: s.aiAuto }, s.aiAuto ? "AI 先给方案，不直接改" : "AI 没有提醒时会直接改")} /></label>
        </div>
        <div><h2>谁改了什么</h2>
          {!logs.data ? <Skeleton /> : !logs.data.logs.length ? <p className="quiet">还没有改动</p> : <ul className="logs">{logs.data.logs.slice(0, 40).map((l) => <li key={l.id}><div><b>{l.summary}</b><span className="quiet">{l.via === "feishu" ? "" : `${l.actor}，`}{VIA[l.via] ?? l.via}，{dayLabel(l.at)} {WEEKDAYS[weekday(l.at)]} {clock(l.at)}</span></div>{me.phase === 3 && l.via !== "undo" && <button className="btn sm ghost" disabled={!!busy} onClick={() => run("undo", async () => { await call("POST", "/undo", { id: l.id }); invalidate("/entries"); return "已撤回"; })}><RotateCcw size={14} />撤回</button>}</li>)}</ul>}
        </div>
      </div>
    </section>
  );
}
