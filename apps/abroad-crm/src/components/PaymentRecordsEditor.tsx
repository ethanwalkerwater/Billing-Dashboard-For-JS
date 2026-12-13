import { useEffect, useRef, useState } from "react";
import { Edit2, Plus, ReceiptText, Save, Trash2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/cn";
import { commissionOf, ledgerTotals, money, newLedgerRow, shDate } from "@/lib";
import type { LedgerEntry } from "@/lib";
import { Confirm, diffRow, newId, toast } from "@/ui";

type Draft = { amount: string; paid_on: string; channel: string; commission_rate: string; commission: string; notes: string };
const TWO = /^\d+(\.\d{1,2})?$/;

/** 原系统的「缴费明细」：上面新增一笔，下面逐笔列出可改可删。另外带推荐渠道和佣金（佣金 = 金额 × 比例，可手改） */
export function PaymentRecordsEditor({ rows, rate, channel, onSave, onDelete, compact = false }: {
  rows: LedgerEntry[];
  rate: number;
  channel: string | null;
  /** 返回 "ok" / "dupe"（这笔第一次其实已记上）/ "fail" */
  onSave: (row: Record<string, unknown>, id?: string, requestId?: string, orig?: Record<string, unknown>) => Promise<"ok" | "dupe" | "fail">;
  onDelete: (id: string, orig: Record<string, unknown>) => Promise<void>;
  compact?: boolean;
}) {
  const fresh = (): Draft => ({ amount: "", paid_on: shDate(), channel: channel ?? "", commission_rate: String(rate), commission: "", notes: "" });
  const [draft, setDraftRaw] = useState<Draft>(fresh);
  // 新记一笔时，管理员没动过的渠道、比例跟着学生最新的默认值走（弹窗开着时学生资料可能被改了）；动过的才算手填
  const touched = useRef(new Set<string>());
  const setDraft = (d: Draft) => { for (const k of ["channel", "commission_rate", "commission"] as const) if (d[k] !== draft[k]) touched.current.add(k); setDraftRaw(d); };
  useEffect(() => {
    setDraftRaw((d) => ({ ...d, ...(touched.current.has("channel") ? {} : { channel: channel ?? "" }), ...(touched.current.has("commission_rate") ? {} : { commission_rate: String(rate) }) }));
  }, [channel, rate]);
  // 这一笔「添加」的编号：网络重试、连点都带同一个，服务端只记一笔；添加成功后换新编号
  const [requestId, setRequestId] = useState(newId);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Draft>(fresh);
  const [busy, setBusy] = useState(false);
  const [dropping, setDropping] = useState<LedgerEntry | null>(null);
  const t = ledgerTotals(rows);
  // 正在编辑的这笔被别人改了（或冲突后重新载入）：退出编辑，显示最新内容
  const editingSnap = useRef("");
  const editingRow = rows.find((r) => r.id === editingId);
  const editingKey = editingRow ? JSON.stringify(editingRow) : "";
  const latestKey = useRef(""); latestKey.current = editingKey; // 保存期间页面重新渲染后的最新值
  useEffect(() => {
    if (editingId && editingSnap.current && editingKey !== editingSnap.current) { setEditingId(null); toast("这笔刚被别人改过，已显示最新内容，请重新编辑"); }
  }, [editingKey, editingId]);

  const payload = (d: Draft, defaultDate: string) => {
    if (!TWO.test(d.amount.trim()) || !(Number(d.amount) > 0)) { toast("请填写本次实收金额（正数，最多两位小数）"); return null; }
    const commission = d.commission.trim() ? d.commission.trim() : String(commissionOf(d.amount, d.commission_rate || 0));
    if (!TWO.test(commission)) { toast("渠道方款项最多两位小数"); return null; }
    if (Number(commission) > Number(d.amount)) { toast("渠道方款项不能超过实收款项"); return null; }
    // 日期清空时：新记一笔用北京今天，改旧账保留它原来的日期（各传各的，不会串）
    return { amount: d.amount.trim(), paid_on: d.paid_on || defaultDate, channel: d.channel.trim(), commission_rate: d.commission_rate.trim() || "0", commission, notes: d.notes.trim() };
  };
  const add = async () => {
    if (busy) return; // 保存期间不再提交；输入框也锁住，回包不会抹掉新输入
    const full = payload(draft, shDate());
    // 没手填的渠道、比例、佣金不提交，由服务端按学生此刻的默认值计算，不会把弹窗打开时的旧默认写进账本
    // 佣金只看框里有没有填（填 0 也算手填）；清空就交给服务端按最新比例算
    const row = full && newLedgerRow(full, draft.commission, touched.current);
    if (!row) return;
    setBusy(true);
    const result = await onSave(row, undefined, requestId);
    setBusy(false);
    // 成功，或「这笔已经记上了」（第一次其实已入库、已重新载入）：清空、换新编号；断网等失败保留草稿和原编号
    if (result !== "fail") { touched.current.clear(); setDraftRaw(fresh()); setRequestId(newId()); }
  };
  const saveEdit = async () => {
    if (busy) return;
    const row = payload(editing, rows.find((r) => r.id === editingId)?.paid_on ?? shDate());
    if (!row || !editingId) return;
    setBusy(true);
    const rec = rows.find((r) => r.id === editingId);
    const d = diffRow(row, rec ? { amount: String(rec.amount), paid_on: rec.paid_on, channel: rec.channel ?? "", commission_rate: String(rec.commission_rate ?? 0), commission: String(rec.commission ?? ""), notes: rec.notes ?? "" } : {});
    // 只提交改过的字段（金额按数值比，避免 1000 和 1000.00 算改动）
    for (const k of ["amount", "commission_rate", "commission"]) if (k in d.row && rec && Number(d.row[k]) === Number((rec as unknown as Record<string, unknown>)[k])) { delete d.row[k]; delete d.orig[k]; }
    // 改了金额或比例：佣金一定明确带上（留空就是按比例算出的值，填了就是手填值），不让服务端猜
    if (rec && ("amount" in d.row || "commission_rate" in d.row) && !("commission" in d.row)) d.row.commission = row.commission;
    // 金额、比例、佣金互为计算依据：改了其中任何一个，三个原值都带上，服务端一起核对没被别人改过
    if (rec && ("amount" in d.row || "commission_rate" in d.row || "commission" in d.row)) Object.assign(d.orig, { amount: String(rec.amount), commission_rate: String(rec.commission_rate ?? 0), commission: String(rec.commission ?? "") });
    if (!Object.keys(d.row).length) { setEditingId(null); setBusy(false); return; }
    const snap = editingSnap.current;
    editingSnap.current = ""; // 自己保存引起的刷新不算「被别人改过」
    const ok = (await onSave(d.row, editingId, undefined, d.orig)) === "ok";
    setBusy(false);
    if (ok) return setEditingId(null);
    // 失败：如果是被别人改过（已重新载入、这笔变了）就退出编辑看最新内容；别的失败（如网络）保留草稿可以重试
    if (latestKey.current !== snap) setEditingId(null); else editingSnap.current = snap;
  };
  const autoOf = (d: Draft) => (d.amount && TWO.test(d.amount.trim()) ? money(commissionOf(d.amount, d.commission_rate || 0)) : "自动");
  const field = (d: Draft, set: (d: Draft) => void, k: keyof Draft, label: string, extra: Partial<React.ComponentProps<typeof Input>> = {}) => (
    <div className="space-y-1">
      <Label className="text-[11px] text-muted-foreground">{label}</Label>
      <Input value={d[k]} disabled={busy} onChange={(e) => set({ ...d, [k]: e.target.value })} className="h-7 text-xs" {...extra} />
    </div>
  );

  return (
    <div className={cn("space-y-4", compact && "space-y-3")}>
      <div className="rounded-lg border bg-muted/20 p-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2"><ReceiptText className="h-3.5 w-3.5 text-primary" /><span className="text-xs font-semibold">新增缴费记录</span></div>
          <span className="text-[11px] text-muted-foreground">每笔记录会自动计入缴费汇总和收款账本</span>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[110px_130px_1fr_80px_90px] sm:items-end">
          {field(draft, setDraft, "amount", "实收款项（元）*", { inputMode: "decimal", placeholder: "如：15000", autoFocus: compact })}
          {field(draft, setDraft, "paid_on", "付款日期", { type: "date" })}
          {field(draft, setDraft, "channel", "推荐渠道方", { placeholder: "没有可不填" })}
          {field(draft, setDraft, "commission_rate", "渠道方比例 %", { type: "number", min: 0, max: 100, step: "0.01" })}
          {field(draft, setDraft, "commission", "渠道方款项（元）", { inputMode: "decimal", placeholder: autoOf(draft) })}
          <div className="col-span-2 sm:col-span-4">{field(draft, setDraft, "notes", "备注（可选）", { placeholder: "如：第一期服务费" })}</div>
          <Button size="sm" className="h-7 gap-1 text-xs" onClick={() => void add()} disabled={busy}><Plus className="h-3 w-3" />{busy ? "添加中…" : "添加"}</Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-3 py-2">
          <span className="text-xs font-semibold">缴费明细</span>
          <span className="text-[11px] text-muted-foreground">
            {t.count} 笔 · 合计 <strong className="font-semibold text-foreground">{money(t.amount)}</strong> · 渠道方 {money(t.commission)} · 净收入 <strong className="font-semibold text-foreground">{money(t.net)}</strong>
          </span>
        </div>
        {rows.length ? (
          <div className="divide-y">
            <div className="grid grid-cols-[100px_96px_1fr_90px_1fr_52px] gap-2 px-3 py-1.5 text-[10px] text-muted-foreground">
              <span>实收款项</span><span>付款日期</span><span>渠道方 · 比例</span><span>渠道方款项</span><span>备注 · 录入</span><span />
            </div>
            {rows.map((r) => editingId === r.id ? (
              <div key={r.id} className="grid grid-cols-2 gap-2 px-3 py-2 bg-primary/[0.03] sm:grid-cols-[100px_120px_1fr_80px_90px_1fr_auto] sm:items-end">
                {field(editing, setEditing, "amount", "金额")}
                {field(editing, setEditing, "paid_on", "日期", { type: "date" })}
                {field(editing, setEditing, "channel", "渠道")}
                {field(editing, setEditing, "commission_rate", "比例 %", { type: "number", min: 0, max: 100, step: "0.01" })}
                {field(editing, setEditing, "commission", "渠道方款项", { placeholder: autoOf(editing) })}
                {field(editing, setEditing, "notes", "备注")}
                <div className="flex gap-1 pb-0.5">
                  <button className="rounded p-1 text-primary hover:bg-primary/10" disabled={busy} onClick={() => void saveEdit()} aria-label="保存缴费明细"><Save className="h-3.5 w-3.5" /></button>
                  <button className="rounded p-1 text-muted-foreground hover:bg-accent" onClick={() => setEditingId(null)} aria-label="取消编辑"><X className="h-3.5 w-3.5" /></button>
                </div>
              </div>
            ) : (
              <div key={r.id} className="grid grid-cols-[100px_96px_1fr_90px_1fr_52px] items-center gap-2 px-3 py-2">
                <span className="text-xs font-medium tabular-nums">{money(r.amount)}</span>
                <span className="text-[11px] text-muted-foreground">{r.paid_on || "未填写日期"}</span>
                <span className="truncate text-[11px] text-muted-foreground">{r.channel ? `${r.channel} · ${Number(r.commission_rate)}%` : "—"}</span>
                <span className="text-[11px] tabular-nums">{Number(r.commission) ? money(r.commission) : "—"}</span>
                <span className="truncate text-[11px] text-muted-foreground" title={r.notes ?? ""}>{[r.notes, `${shDate(r.created_at).slice(5)} ${r.created_by ?? ""}录入`].filter(Boolean).join(" · ")}</span>
                <div className="flex gap-1">
                  <button className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground" disabled={busy} aria-label="编辑缴费明细"
                    onClick={() => { editingSnap.current = JSON.stringify(r); setEditingId(r.id); setEditing({ amount: String(r.amount), paid_on: r.paid_on, channel: r.channel ?? "", commission_rate: String(r.commission_rate ?? 0), commission: Number(r.commission) !== commissionOf(r.amount, r.commission_rate ?? 0) ? String(r.commission) : "", notes: r.notes ?? "" }); }}><Edit2 className="h-3 w-3" /></button>
                  <button className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive" disabled={busy} onClick={() => setDropping(r)} aria-label="删除缴费明细"><Trash2 className="h-3 w-3" /></button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="px-3 py-7 text-center text-xs text-muted-foreground">尚无缴费明细，添加首笔记录后将自动标记为已付费。</div>
        )}
      </div>
      {dropping ? <Confirm title="删除这笔缴费记录？" text={<p>{dropping.paid_on} {money(dropping.amount)}（渠道方 {money(dropping.commission)}{dropping.notes ? `，${dropping.notes}` : ""}），删除后合计和佣金汇总会重新计算，不能恢复。</p>} onClose={() => setDropping(null)} onOk={() => onDelete(dropping.id, { amount: String(dropping.amount), paid_on: dropping.paid_on, commission: String(dropping.commission) })} /> : null}
    </div>
  );
}
