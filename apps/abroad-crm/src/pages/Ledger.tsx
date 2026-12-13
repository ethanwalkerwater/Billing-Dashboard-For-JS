// 收款账本（管理员）：每月两个维度——实收款项、渠道方款项（加渠道方比例）；本月收款 / 本月新增（按录入日期）/ 全部历史，按渠道方汇总应付款项，CSV 跟随当前筛选。样式沿用原系统。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, Plus, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/cn";
import { callApi } from "@/cloudbase";
import { cents, ledgerCsv, ledgerTotals, money, shDate, shMonth } from "@/lib";
import type { LedgerEntry } from "@/lib";
import type { StudentRow } from "@/types";
import { Dialog, Empty, LoadError, downloadText, toast } from "@/ui";
import { PaymentDialog } from "./Dashboard";

const ALL = "all";

export function Ledger({ students, onChanged }: { students: StudentRow[]; onChanged: () => Promise<void> }) {
  const [rows, setRows] = useState<LedgerEntry[] | null>(null);
  const [error, setError] = useState("");
  const [month, setMonth] = useState(shMonth()); // ALL = 全部历史
  const [basis, setBasis] = useState<"paid" | "created">("paid"); // 按收款日期 / 按录入日期筛月份
  const [channel, setChannel] = useState(ALL);
  const [q, setQ] = useState("");
  const [picking, setPicking] = useState(false);
  const [openFor, setOpenFor] = useState<StudentRow | null>(null);

  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true);
    try { setRows((await callApi<{ rows: LedgerEntry[] }>({ action: "ledger" })).rows); setError(""); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setLoading(false);
  }, []);
  useEffect(() => { void load(); }, [load]);
  // 记账后连学生列表一起刷新；刷新失败只提示
  const changed = async () => { await Promise.all([load(), onChanged().catch(() => toast("学生列表没刷新成功，稍后刷新页面"))]); };

  const all = rows ?? [];
  const thisMonth = shMonth();
  const channels = useMemo(() => [...new Set(all.map((r) => r.channel).filter(Boolean) as string[])].sort((a, b) => a.localeCompare(b, "zh-CN")), [all]);
  const monthOf = (r: LedgerEntry) => (basis === "paid" ? r.paid_on.slice(0, 7) : shDate(r.created_at).slice(0, 7));
  const months = [...new Set([thisMonth, ...all.map(monthOf)])].sort().reverse();
  const shown = all.filter((r) => (month === ALL || monthOf(r) === month) && (channel === ALL || r.channel === channel) && (!q.trim() || (r.student_name ?? "").includes(q.trim())));
  const t = ledgerTotals(shown);
  const byChannel = [...shown.reduce((m, r) => {
    if (!Number(r.commission)) return m;
    const k = r.channel || "未填渠道";
    const v = m.get(k) ?? { n: 0, amount: 0, commission: 0, rates: new Set<number>() };
    v.rates.add(Number(r.commission_rate));
    m.set(k, { n: v.n + 1, amount: v.amount + cents(r.amount), commission: v.commission + cents(r.commission), rates: v.rates });
    return m;
  }, new Map<string, { n: number; amount: number; commission: number; rates: Set<number> }>())].sort((a, b) => b[1].commission - a[1].commission);
  const period = month !== ALL ? `${+month.slice(5)}月${basis === "created" ? "录入的" : ""}` : "全部";
  const tab = (active: boolean) => cn("px-3 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap", active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground hover:bg-accent/50");
  const studentOf = (id: string) => students.find((s) => s.id === id) ?? null;

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between px-6 h-12 border-b bg-background shrink-0">
        <div className="flex items-center gap-3"><h1 className="text-sm font-semibold">收款账本</h1><span className="text-xs text-muted-foreground">{all.length} 笔</span></div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="h-7 text-xs gap-1.5" disabled={!shown.length || loading || !!error} title={error ? "账本没刷新成功，重新加载后再下载" : undefined}
            onClick={() => downloadText(`收款账本-${month !== ALL ? `${month}${basis === "created" ? "录入" : ""}` : "全部"}${channel !== ALL ? `-${channel}` : ""}.csv`, ledgerCsv(shown))}>
            <Download className="h-3.5 w-3.5" />下载 CSV
          </Button>
          <Button size="sm" className="h-7 text-xs gap-1.5" onClick={() => setPicking(true)}><Plus className="h-3.5 w-3.5" />记一笔</Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 px-6 py-2.5 border-b bg-background shrink-0">
        <div className="flex items-center gap-0.5">
          <button aria-pressed={month === thisMonth && basis === "paid"} className={tab(month === thisMonth && basis === "paid")} onClick={() => { setMonth(thisMonth); setBasis("paid"); }}>本月收款</button>
          <button aria-pressed={month === thisMonth && basis === "created"} className={tab(month === thisMonth && basis === "created")} onClick={() => { setMonth(thisMonth); setBasis("created"); }}>本月新增</button>
          <button aria-pressed={month === ALL} className={tab(month === ALL)} onClick={() => setMonth(ALL)}>全部历史</button>
        </div>
        <div className="h-4 w-px bg-border" />
        <Select value={month} onValueChange={setMonth}>
          <SelectTrigger className="h-7 w-32 text-xs" aria-label="选择月份"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL} className="text-xs">全部月份</SelectItem>
            {months.map((m) => <SelectItem key={m} value={m} className="text-xs">{`${m.slice(0, 4)} 年 ${+m.slice(5)} 月`}</SelectItem>)}
          </SelectContent>
        </Select>
        {month !== ALL ? (
          <Select value={basis} onValueChange={(v) => setBasis(v as "paid" | "created")}>
            <SelectTrigger className="h-7 w-32 text-xs" aria-label="按哪个日期算月份"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="paid" className="text-xs">按收款日期</SelectItem><SelectItem value="created" className="text-xs">按录入日期</SelectItem></SelectContent>
          </Select>
        ) : null}
        <Select value={channel} onValueChange={setChannel}>
          <SelectTrigger className="h-7 w-36 text-xs" aria-label="推荐渠道"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL} className="text-xs">全部渠道老师</SelectItem>
            {channels.map((c) => <SelectItem key={c} value={c} className="text-xs">{c}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input placeholder="搜索学生姓名…" value={q} onChange={(e) => setQ(e.target.value)} className="pl-8 h-7 text-xs w-44" />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
        {error ? <LoadError error={error} retry={() => void load()} /> : <>
          <div className="grid grid-cols-3 gap-3 max-w-3xl">
            {([[`${period}实收款项`, money(t.amount), `${t.count} 笔`], ["渠道方款项", money(t.commission), t.amount ? `占实收 ${Math.round((t.commission / t.amount) * 1000) / 10}%` : ""], ["净收入", money(t.net), "实收 − 渠道方"]] as const).map(([k, v, sub]) => (
              <div key={k} className="border rounded-lg p-3 bg-card">
                <p className="text-[11px] text-muted-foreground">{k}</p>
                <p className="text-lg font-semibold tabular-nums mt-0.5">{v}</p>
                <p className="text-[10px] text-muted-foreground">{sub}</p>
              </div>
            ))}
          </div>

          {rows === null ? <Skeleton className="h-48 w-full" /> : shown.length ? (
            <div className="flex flex-col xl:flex-row gap-4 items-start">
              <div className="flex-1 min-w-0 border rounded-lg overflow-hidden w-full">
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead><tr className="border-b bg-muted/30">{["收款日期", "学生", "实收款项", "渠道方", "渠道方比例", "渠道方款项", "净收入", "备注", "录入"].map((h, i) => <th key={h} className={cn("px-3 py-2 text-left text-[11px] font-medium text-muted-foreground whitespace-nowrap", [2, 4, 5, 6].includes(i) && "text-right")}>{h}</th>)}</tr></thead>
                    <tbody>
                      {shown.map((r) => (
                        <tr key={r.id} className="border-b last:border-b-0 hover:bg-accent/20 cursor-pointer text-xs" onClick={() => setOpenFor(studentOf(r.student_id))}>
                          <td className="px-3 py-2 whitespace-nowrap">{r.paid_on}</td>
                          <td className="px-3 py-2 font-medium whitespace-nowrap">{r.student_name || "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{money(r.amount)}</td>
                          <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">{r.channel || "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">{r.channel || Number(r.commission_rate) ? `${Number(r.commission_rate)}%` : "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{Number(r.commission) ? money(r.commission) : "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums font-medium">{money(Number(r.amount) - Number(r.commission))}</td>
                          <td className="px-3 py-2 text-muted-foreground max-w-[180px] truncate" title={r.notes ?? ""}>{r.notes || "—"}</td>
                          <td className="px-3 py-2 text-[11px] text-muted-foreground whitespace-nowrap">{shDate(r.created_at).slice(5)} {r.created_by}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              {byChannel.length ? (
                <div className="w-full xl:w-64 shrink-0 border rounded-lg overflow-hidden">
                  <div className="border-b bg-muted/30 px-3 py-2 text-xs font-semibold">{period}应付渠道方</div>
                  {byChannel.map(([k, v]) => (
                    <div key={k} className="flex items-center justify-between gap-2 px-3 py-2 border-b last:border-b-0 text-xs">
                      <span className="min-w-0">
                        <span className="block truncate">{k}</span>
                        <span className="block text-[10px] text-muted-foreground">{v.n} 笔 · 实收 {money(v.amount / 100)} · {[...v.rates].sort((a, b) => a - b).map((x) => `${x}%`).join(" / ")}</span>
                      </span>
                      <span className="font-semibold tabular-nums shrink-0">{money(v.commission / 100)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : <div className="border rounded-lg"><Empty title={all.length ? `${period}没有收款记录` : "还没有收款记录，点右上角「记一笔」"} /></div>}
        </>}
      </div>

      {picking ? <PickStudent students={students} onClose={() => setPicking(false)} onPick={(s) => { setPicking(false); setOpenFor(s); }} /> : null}
      {openFor ? <PaymentDialog student={openFor} onClose={() => setOpenFor(null)} onChanged={changed} /> : null}
    </div>
  );
}

function PickStudent({ students, onClose, onPick }: { students: StudentRow[]; onClose: () => void; onPick: (s: StudentRow) => void }) {
  const [q, setQ] = useState("");
  const list = students.filter((s) => !q.trim() || s.name.includes(q.trim())).slice(0, 50);
  const dup = (s: StudentRow) => students.filter((x) => x.name === s.name).length > 1;
  return (
    <Dialog title="给哪位学生记账" onClose={onClose}>
      <Input autoFocus placeholder="输入学生姓名" value={q} onChange={(e) => setQ(e.target.value)} className="h-8 text-xs" onKeyDown={(e) => { if (e.key === "Enter" && list.length === 1) onPick(list[0]); }} />
      <div className="max-h-72 overflow-y-auto -mx-1">
        {list.map((s) => (
          <button key={s.id} type="button" onClick={() => onPick(s)} className="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded hover:bg-accent text-left">
            <span className="text-xs font-medium">{s.name}{dup(s) ? <span className="ml-1 text-[11px] text-muted-foreground">（{s.current_school || "未填学校"}）</span> : null}</span>
            <span className="text-[11px] text-muted-foreground">{s.channel ? `${s.channel} · ${Number(s.commission_rate ?? 0)}%` : "无渠道"}</span>
          </button>
        ))}
        {!list.length ? <p className="px-2.5 py-4 text-xs text-muted-foreground">没有找到</p> : null}
      </div>
    </Dialog>
  );
}
