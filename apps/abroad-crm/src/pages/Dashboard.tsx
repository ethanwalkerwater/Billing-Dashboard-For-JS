// 学生中控台：照搬原系统的列表（状态标签页、渠道筛选、行内改状态/渠道/服务、缴费明细弹窗）。数据走 abroad-api。
import { useEffect, useState } from "react";
import { AlertTriangle, BookOpen, ChevronRight, CreditCard, Plus, RefreshCw, Search, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { PaymentRecordsEditor } from "@/components/PaymentRecordsEditor";
import { ServicesDisplay, ServicesEditor } from "@/components/ServicesEditor";
import { StatusBadge } from "@/components/StatusBadge";
import { cn } from "@/cn";
import { callApi } from "@/cloudbase";
import { cents, filterDashboardStudents, money, shMonth } from "@/lib";
import type { PaidFilter, ServiceItem } from "@/lib";
import { ALL_STATUSES, STATUS_CONFIG } from "@/status";
import type { Detail, Member, StudentRow } from "@/types";
import { Confirm, Dialog, Field, LoadError, isDupe, needsReload, newId, run, toast } from "@/ui";
import { go } from "../App";

type Reload = () => Promise<void>;
const saveStudent = (id: string, row: Record<string, unknown>, ok: string, orig?: Record<string, unknown>) => run(() => callApi({ action: "save", table: "students", id, row, orig }), ok);

// ── 新建学生档案 ──
function CreateStudentDialog({ onClose, onCreated, isAdmin }: { onClose: () => void; onCreated: Reload; isAdmin: boolean }) {
  const [f, setF] = useState({ name: "", current_school: "", major: "", graduation_date: "", consultant: "", writer: "", channel: "" });
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const [requestId] = useState(newId); // 这次新建的编号：响应丢了再点创建，只建一份档案
  const submit = async () => {
    if (busy) return; // 请求进行中，回车和按钮都不再提交
    setTried(true);
    if (!f.name.trim()) return;
    setBusy(true);
    const { channel, ...rest } = f; // 推荐渠道关系到佣金，只有管理员能填
    let created = false;
    try { await callApi({ action: "save", table: "students", row: isAdmin ? f : rest, requestId }); toast("学生档案已创建"); created = true; } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast(msg);
      created = isDupe(msg); // 「已经建好了」：第一次其实已建档，刷新列表、关掉弹窗，免得再建一份
    }
    if (created) { onClose(); await onCreated().catch(() => undefined); return; } // 先关弹窗再刷新列表，不留可编辑的空档
    setBusy(false); // 普通失败才解锁原草稿
  };
  const input = (k: keyof typeof f, label: string, placeholder: string, span = false) => (
    <Field label={label} className={span ? "col-span-2" : ""}>
      <Input value={f[k]} disabled={busy} onChange={(e) => setF({ ...f, [k]: e.target.value })} placeholder={placeholder} className="h-8 text-xs" autoFocus={k === "name"} />
      {k === "name" && tried && !f.name.trim() ? <p className="text-xs text-destructive">姓名不能为空</p> : null}
    </Field>
  );
  return (
    <Dialog title="新建学生档案" onClose={() => { if (!busy) onClose(); }} foot={<>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose} className="h-7 text-xs">取消</Button>
      <Button type="button" size="sm" disabled={busy} className="h-7 text-xs" onClick={() => void submit()}>{busy ? "创建中…" : "创建"}</Button>
    </>}>
      <form className="grid grid-cols-2 gap-2.5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {input("name", "学生姓名 *", "请输入姓名", true)}
        {input("current_school", "在读/毕业学校", "学校名称")}
        {input("major", "专业", "专业名称")}
        {input("graduation_date", "毕业时间", "如：2025年6月")}
        {input("consultant", "顾问老师", "负责顾问")}
        {input("writer", "文书老师", "负责文书")}
        {isAdmin ? input("channel", "推荐渠道方", "如：合作学校、转介绍") : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

// ── 行内改申请状态（可撤销） ──
function StatusChanger({ student, onChanged }: { student: StudentRow; onChanged: Reload }) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(student.status); // 打开菜单那一刻的阶段，作原值核对
  const pick = async (status: string) => {
    setOpen(false);
    const prev = opened;
    if (status === prev) return;
    // 带上打开时的阶段：期间别人改过就不覆盖；撤销时核对还是我刚改的那个阶段，否则不撤
    const ok = await saveStudent(student.id, { status }, "", { status: prev });
    await onChanged().catch(() => undefined);
    if (ok) toast(`状态已改为「${STATUS_CONFIG[status as keyof typeof STATUS_CONFIG].label}」`, { label: "撤销", run: () => void callApi({ action: "save", table: "students", id: student.id, row: { status: prev }, orig: { status } })
      .then(() => toast("已撤销"), (e: unknown) => toast(/刚才有人也改了/.test(String(e)) ? "阶段已被别人更新，无法撤销，已显示最新阶段" : `没撤销成功：${e instanceof Error ? e.message : String(e)}`)).then(() => onChanged()) });
  };
  return (
    <div className="relative">
      <button onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpened(student.status); setOpen(!open); }} className="focus:outline-none" aria-label="修改申请状态">
        <StatusBadge status={student.status} className="cursor-pointer hover:opacity-80 transition-opacity" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={(e) => { e.stopPropagation(); setOpen(false); }} />
          <div className="absolute left-0 top-full mt-1 z-20 bg-popover border rounded-lg shadow-lg p-1 min-w-[150px]">
            {ALL_STATUSES.map((s) => (
              <button key={s.value} className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-xs transition-colors" onClick={(e) => { e.stopPropagation(); void pick(s.value); }}>
                <span className="inline-block rounded-full w-2 h-2 shrink-0" style={{ backgroundColor: s.color }} />
                {s.label}
                {student.status === s.value && <span className="ml-auto text-primary">✓</span>}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ── 缴费情况：管理员点开是缴费明细（含佣金） ──
function PaymentCell({ student, onChanged, isAdmin, monthFilter }: { student: StudentRow; onChanged: Reload; isAdmin: boolean; monthFilter: string }) {
  const [open, setOpen] = useState(false);
  const monthAmount = monthFilter !== "all" ? (student.paid_by_month?.[monthFilter] ?? 0) : 0;
  return (
    <>
      <button onClick={isAdmin ? (e) => { e.preventDefault(); e.stopPropagation(); setOpen(true); } : undefined} className="focus:outline-none text-left" aria-label={isAdmin ? "查看缴费明细" : undefined}>
        <div className="flex flex-col gap-0.5">
          <span className={cn("inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border w-fit", student.paid ? "bg-blue-50 text-blue-700 border-blue-200" : "bg-muted text-muted-foreground border-dashed border-border")}>
            <CreditCard className="h-2.5 w-2.5 shrink-0" />
            {student.paid ? "已付费" : "未付费"}
          </span>
          {isAdmin && student.paid ? (
            monthFilter !== "all" ? (
              <span className="text-[10px] text-muted-foreground pl-0.5 tabular-nums">
                {+monthFilter.slice(5)}月 <span className="font-medium text-foreground">{money(monthAmount)}</span>
                {student.paid_total && cents(monthAmount) !== cents(student.paid_total) ? <span className="ml-1 opacity-75">· 累计 {money(student.paid_total)}</span> : null}
              </span>
            ) : student.paid_total ? (
              <span className="text-[10px] text-muted-foreground pl-0.5 tabular-nums">{money(student.paid_total)}{student.last_paid && <span className="ml-1 opacity-70">{student.last_paid}</span>}</span>
            ) : null
          ) : null}
        </div>
      </button>
      {isAdmin && open ? <PaymentDialog student={student} onClose={() => setOpen(false)} onChanged={onChanged} /> : null}
    </>
  );
}

export function PaymentDialog({ student, onClose, onChanged }: { student: StudentRow; onClose: () => void; onChanged: Reload }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const load = async () => { try { setD(await callApi<Detail>({ action: "student", id: student.id })); setError(""); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } };
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const changed = async () => { await Promise.all([load(), onChanged().catch(() => undefined)]); };
  return (
    <Dialog title={`缴费明细 · ${student.name}`} onClose={onClose} wide>
      <div onClick={(e) => e.stopPropagation()}>
        {/* 已有明细时刷新失败只在上方提示，编辑器（草稿和防重复记账编号）不能被换掉 */}
        {error && d ? <p className="mb-2 rounded-md border border-orange-200 bg-orange-50 px-3 py-2 text-xs text-orange-700">明细没刷新成功：{error} <button className="underline" onClick={() => void load()}>重新加载</button></p> : null}
        {error && !d ? <LoadError error={error} retry={() => void load()} /> : !d ? <Skeleton className="h-40 w-full" /> : (
          <PaymentRecordsEditor compact rows={d.ledger ?? []} rate={Number(d.student.commission_rate ?? 0)} channel={d.student.channel}
            onSave={async (row, id, requestId, orig) => {
              try { await callApi({ action: "save", table: "ledger", id, studentId: student.id, row, requestId, orig }); } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                toast(msg);
                // 冲突、页面旧了、这笔已经记上了：明细和外面的账本、列表一起重新载入（账本合计和 CSV 才会包含那一笔）；
                // 断网等失败保留草稿和编号，原样重试不会重复记账
                if (needsReload(msg)) await changed();
                return isDupe(msg) ? "dupe" : "fail";
              }
              toast(id ? "缴费明细已更新" : "缴费明细已添加");
              await changed();
              return "ok";
            }}
            onDelete={async (id, orig) => { await run(() => callApi({ action: "remove", table: "ledger", id, orig }), "缴费明细已删除"); await changed(); }} />
        )}
      </div>
    </Dialog>
  );
}

// ── 删除学生（管理员） ──
function DeleteStudentButton({ student, onDeleted }: { student: StudentRow; onDeleted: Reload }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(true); }}
        className="rounded p-1 text-muted-foreground opacity-0 transition-all hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100 focus:opacity-100" aria-label={`删除学生 ${student.name}`}>
        <Trash2 className="h-3.5 w-3.5" />
      </button>
      {open ? <Confirm title="确认删除学生档案" onClose={() => setOpen(false)}
        text={<><p>将删除 <strong className="font-semibold text-foreground">{student.name}</strong> 的学生档案。</p><p>关联的院校、材料、文书、成绩、缴费明细和倒计时记录也会一并移除，无法恢复。</p></>}
        onOk={async () => { if (await run(() => callApi({ action: "delete-student", id: student.id }), `已删除学生「${student.name}」`)) await onDeleted().catch(() => undefined); }} /> : null}
    </>
  );
}

// ── 推荐渠道方：管理员行内改（渠道关系到佣金） ──
function ReferralChannelCell({ student, onChanged, isAdmin }: { student: StudentRow; onChanged: Reload; isAdmin: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(student.channel ?? "");
  const [startValue, setStartValue] = useState(student.channel ?? null); // 开始编辑时的渠道，保存时作原值核对
  const [busy, setBusy] = useState(false);
  if (!isAdmin) return <span className="w-28 text-xs text-muted-foreground truncate hidden lg:block shrink-0" title={student.channel ?? ""}>{student.channel || "—"}</span>;
  if (editing) {
    return (
      <form className="w-28 shrink-0 flex items-center gap-1" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
        onSubmit={async (e) => { e.preventDefault(); setBusy(true); await saveStudent(student.id, { channel: draft.trim() || null }, "渠道老师已更新", { channel: startValue }); setEditing(false); /* 成功或冲突都退出编辑，刷新后看最新渠道 */ await onChanged().catch(() => undefined); setBusy(false); }}>
        <Input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="老师姓名" className="h-6 min-w-0 px-1.5 text-[11px]" />
        <button type="submit" disabled={busy} className="text-[10px] font-medium text-primary hover:underline shrink-0">{busy ? "…" : "保存"}</button>
      </form>
    );
  }
  return (
    <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setDraft(student.channel ?? ""); setStartValue(student.channel ?? null); setEditing(true); }}
      className="w-28 text-left text-xs text-muted-foreground truncate hover:text-primary transition-colors hidden lg:block shrink-0" title={student.channel ? "点击修改渠道老师" : "点击添加渠道老师"}>
      {student.channel || <span className="text-primary/70">+ 添加渠道老师</span>}
    </button>
  );
}

// ── 留学服务内容：行内弹层勾选 ──
function ServicesPopover({ student, onChanged }: { student: StudentRow; onChanged: Reload }) {
  const [open, setOpen] = useState(false);
  const [local, setLocal] = useState<ServiceItem[]>(student.services ?? []);
  const [openBase, setOpenBase] = useState<ServiceItem[]>(student.services ?? []); // 打开弹层那一刻的服务清单，保存时作为原值核对
  const [busy, setBusy] = useState(false);
  return (
    <div className="relative">
      <button onClick={(e) => { e.preventDefault(); e.stopPropagation(); setLocal(student.services ?? []); setOpenBase(student.services ?? []); setOpen(true); }} className="focus:outline-none text-left w-full" aria-label="修改留学服务内容">
        <div className="flex items-center gap-1 group/svc">
          <ServicesDisplay value={student.services} />
          <BookOpen className="h-2.5 w-2.5 text-muted-foreground opacity-0 group-hover/svc:opacity-60 transition-opacity shrink-0" />
        </div>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={(e) => { e.stopPropagation(); setOpen(false); }} />
          <div className="absolute right-0 top-full mt-1 z-20 bg-popover border rounded-lg shadow-xl p-3 w-[420px] max-w-[calc(100vw-260px)]" onClick={(e) => e.stopPropagation()}>
            <p className="text-xs font-semibold mb-2.5">留学服务内容</p>
            <ServicesEditor value={local} onChange={setLocal} />
            <div className="flex justify-end gap-2 mt-3 pt-2.5 border-t">
              <Button variant="outline" size="sm" className="h-6 text-xs" onClick={() => setOpen(false)}>取消</Button>
              <Button size="sm" className="h-6 text-xs" disabled={busy} onClick={async () => {
                // 成功或失败（多半是别人刚改过）都刷新列表、关掉弹层；失败时重新打开就是最新的清单
                setBusy(true); await saveStudent(student.id, { services: local }, "服务内容已更新", { services: openBase });
                await onChanged().catch(() => undefined); setOpen(false); setBusy(false);
              }}>
                {busy ? "保存中…" : "保存"}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ── 状态标签页 ──
function StatusTabs({ value, onChange, counts }: { value: string; onChange: (v: string) => void; counts: Record<string, number> }) {
  const tab = (active: boolean) => cn("px-3 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap", active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground hover:bg-accent/50");
  return (
    <div className="flex items-center gap-0.5 overflow-x-auto">
      <button aria-pressed={value === "all"} onClick={() => onChange("all")} className={tab(value === "all")}>全部<span className="ml-1.5 text-[10px] opacity-60">{counts.all ?? 0}</span></button>
      {ALL_STATUSES.map((s) => (
        <button key={s.value} aria-pressed={value === s.value} onClick={() => onChange(s.value)} className={cn(tab(value === s.value), "flex items-center gap-1.5")}>
          <span className="inline-block rounded-full w-1.5 h-1.5 shrink-0" style={{ backgroundColor: s.color }} />
          {s.label}
          {(counts[s.value] ?? 0) > 0 && <span className="text-[10px] opacity-60">{counts[s.value]}</span>}
        </button>
      ))}
    </div>
  );
}

function OverdueBanner({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <div className="flex items-center gap-2 px-6 py-2 bg-red-50 border-b border-red-200 text-red-700 text-xs shrink-0">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
      <span className="font-medium">文书超时提醒：</span>
      <span>{count} 位学生的文书撰写已超过截止时间，请尽快跟进。</span>
    </div>
  );
}

export default function Dashboard({ me, students, error, reload }: { me: Member; students: StudentRow[] | null; error: string; reload: Reload }) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [channelFilter, setChannelFilter] = useState("all");
  const [paidFilter, setPaidFilter] = useState<PaidFilter>("all");
  const [monthFilter, setMonthFilter] = useState("all");
  const [createOpen, setCreateOpen] = useState(false);
  const isAdmin = me.role === "admin";
  const refresh = () => reload().catch(() => undefined);

  const all = students ?? [];
  const thisMonth = shMonth();
  const activeMonth = isAdmin ? monthFilter : "all";
  const channels = [...new Set(all.map((s) => s.channel?.trim()).filter((c): c is string => Boolean(c)))].sort((a, b) => a.localeCompare(b, "zh-CN", { sensitivity: "base" }));
  const stats = filterDashboardStudents(all, { search, channel: channelFilter, status: statusFilter, paid: paidFilter, month: activeMonth }, thisMonth);
  const filtered = stats.filtered;
  const overdue = all.filter((s) => s.overdue).length;
  const hasFilters = Boolean(search.trim() || statusFilter !== "all" || channelFilter !== "all" || paidFilter !== "all" || activeMonth !== "all");
  const resetFilters = () => { setSearch(""); setStatusFilter("all"); setChannelFilter("all"); setPaidFilter("all"); setMonthFilter("all"); };
  const formatMonth = (m: string) => `${m.slice(0, 4)}年${+m.slice(5)}月`;
  const monthOptionLabel = (m: string) => (m === thisMonth ? `${formatMonth(m)}（本月）` : formatMonth(m));

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between px-6 h-12 border-b bg-background shrink-0">
        <div className="flex items-center gap-3">
          <h1 className="text-sm font-semibold">学生管理</h1>
          <span className="text-xs text-muted-foreground">{all.length} 名学生</span>
        </div>
        <Button size="sm" className="h-7 text-xs gap-1.5" onClick={() => setCreateOpen(true)}><Plus className="h-3.5 w-3.5" />新建学生</Button>
      </div>

      <OverdueBanner count={overdue} />
      {error && students ? (
        <div className="flex items-center gap-2 px-6 py-2 bg-orange-50 border-b border-orange-200 text-orange-700 text-xs shrink-0">
          <RefreshCw className="h-3.5 w-3.5 shrink-0" /><span>列表没刷新成功，下面可能不是最新的。</span>
          <button className="font-medium underline" onClick={refresh}>重新加载</button>
        </div>
      ) : null}

      {/* 付费状态汇总与快速筛选（管理员同时看本月及当前筛选实收金额） */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-2 border-b bg-background shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={paidFilter === "all" && activeMonth === "all"}
            onClick={() => { setPaidFilter("all"); setMonthFilter("all"); }}
            className={cn(
              "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border transition-colors",
              paidFilter === "all" && activeMonth === "all"
                ? "bg-accent text-accent-foreground border-primary/30 font-medium"
                : "bg-background text-muted-foreground border-transparent hover:bg-accent/50 hover:text-foreground",
            )}
          >
            全部学生 <span className="font-semibold tabular-nums text-foreground">{stats.totalCount}</span> 名
          </button>
          <button
            type="button"
            aria-pressed={paidFilter === "paid" && activeMonth === "all"}
            onClick={() => {
              const toggleOff = paidFilter === "paid" && activeMonth === "all";
              setMonthFilter("all");
              setPaidFilter(toggleOff ? "all" : "paid");
            }}
            className={cn(
              "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border transition-colors",
              paidFilter === "paid" && activeMonth === "all"
                ? "bg-blue-50 text-blue-800 border-blue-400 ring-1 ring-blue-300/60 font-medium"
                : "bg-blue-50/40 text-blue-700 border-blue-200 hover:bg-blue-50",
            )}
          >
            <CreditCard className="h-3.5 w-3.5 shrink-0" />
            已付费 <span className="font-semibold tabular-nums">{stats.paidCount}</span> 名
          </button>
          <button
            type="button"
            aria-pressed={paidFilter === "unpaid"}
            onClick={() => {
              setMonthFilter("all");
              setPaidFilter((prev) => (prev === "unpaid" ? "all" : "unpaid"));
            }}
            className={cn(
              "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border transition-colors",
              paidFilter === "unpaid"
                ? "bg-amber-50 text-amber-900 border-amber-400 ring-1 ring-amber-300/60 font-medium"
                : "bg-background text-muted-foreground border-dashed border-border hover:border-amber-300 hover:bg-amber-50/40 hover:text-amber-900",
            )}
          >
            未付费 <span className={cn("font-semibold tabular-nums", paidFilter === "unpaid" ? "text-amber-900" : "text-foreground")}>{stats.unpaidCount}</span> 名
          </button>
        </div>

        {isAdmin ? (
          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            {activeMonth !== "all" ? (
              <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-blue-50 border border-blue-200 text-blue-900">
                <span>{activeMonth === thisMonth ? "本月" : formatMonth(activeMonth)}实收</span>
                <span className="font-semibold tabular-nums">{money(stats.filteredAmount)}</span>
                <span className="text-[11px] text-blue-700/80">（{filtered.length} 名学生）</span>
                <button
                  type="button"
                  onClick={() => setMonthFilter("all")}
                  className="ml-0.5 text-blue-700/80 hover:text-blue-900 underline text-[11px]"
                >
                  清除
                </button>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => { setPaidFilter("all"); setMonthFilter(thisMonth); }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-background hover:bg-accent/60 hover:border-primary/30 transition-colors"
                  title={`点击筛选 ${formatMonth(thisMonth)} 付款的学生`}
                >
                  <span className="text-muted-foreground">本月实收</span>
                  <span className="font-semibold tabular-nums text-foreground">{money(stats.thisMonthAmount)}</span>
                  <span className="text-[11px] text-muted-foreground">（{stats.thisMonthCount} 名）</span>
                </button>
                {paidFilter !== "unpaid" ? (
                  <span className="text-muted-foreground tabular-nums">
                    累计实收 <strong className="font-semibold text-foreground">{money(stats.filteredAmount)}</strong>
                  </span>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-3 px-6 py-2.5 border-b bg-background shrink-0">
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input placeholder="搜索学生姓名…" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-8 h-7 text-xs w-52" />
        </div>
        <Select value={channelFilter} onValueChange={setChannelFilter}>
          <SelectTrigger className="h-7 w-36 text-xs" aria-label="筛选渠道老师"><SelectValue placeholder="全部渠道老师" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all" className="text-xs">全部渠道老师</SelectItem>
            {channels.map((c) => <SelectItem key={c} value={c} className="text-xs">{c}</SelectItem>)}
          </SelectContent>
        </Select>
        {isAdmin ? (
          <Select value={monthFilter} onValueChange={(v) => { setMonthFilter(v); if (v !== "all") setPaidFilter("all"); }}>
            <SelectTrigger className="h-7 w-40 text-xs" aria-label="筛选付款月份"><SelectValue placeholder="全部付款月份" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">全部付款月份</SelectItem>
              {stats.paymentMonths.map((m) => (
                <SelectItem key={m} value={m} className="text-xs">{monthOptionLabel(m)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        <div className="h-4 w-px bg-border" />
        <StatusTabs value={statusFilter} onChange={setStatusFilter} counts={stats.statusCounts} />
      </div>

      {/* 表头和行放在同一个滚动区里：横向滚动时一起动，表头吸顶 */}
      <div className="flex-1 overflow-y-auto overflow-x-auto">
        <div className="flex items-center px-6 py-1.5 border-b min-w-max sticky top-0 z-[5]" style={{ background: "color-mix(in oklch, var(--muted) 30%, var(--background))" }}>
          <span className="text-[11px] text-muted-foreground font-medium w-10 shrink-0">序号</span>
          <span className="text-[11px] text-muted-foreground font-medium w-36 shrink-0">姓名</span>
          <span className="text-[11px] text-muted-foreground font-medium w-32 shrink-0 hidden md:block">在读学校</span>
          <span className="text-[11px] text-muted-foreground font-medium w-24 shrink-0 hidden lg:block">专业</span>
          <span className="text-[11px] text-muted-foreground font-medium w-20 shrink-0 hidden lg:block">毕业时间</span>
          <span className="text-[11px] text-muted-foreground font-medium w-16 shrink-0 hidden md:block">顾问</span>
          <span className="text-[11px] text-muted-foreground font-medium w-28 shrink-0 hidden lg:block">推荐渠道方</span>
          <span className="text-[11px] text-muted-foreground font-medium w-28 shrink-0">申请状态</span>
          <span className="text-[11px] text-muted-foreground font-medium w-40 shrink-0">缴费情况</span>
          <span className="text-[11px] text-muted-foreground font-medium flex-1 min-w-[200px]">留学服务内容</span>
          {isAdmin && <span className="w-9 shrink-0" />}
          <span className="w-[22px] shrink-0" />
        </div>
        {error && !students ? <LoadError error={error} retry={refresh} /> : !students ? (
          <div className="px-6 py-2 space-y-1">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 py-2">
                <Skeleton className="h-3.5 w-6" /><Skeleton className="h-3.5 w-32" /><Skeleton className="h-3.5 w-24 hidden md:block" />
                <Skeleton className="h-3.5 w-20 hidden lg:block" /><Skeleton className="h-5 w-20" /><Skeleton className="h-5 w-16" /><Skeleton className="h-5 w-40" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 gap-3 text-muted-foreground">
            <div className="h-10 w-10 rounded-lg bg-muted flex items-center justify-center"><Plus className="h-5 w-5 opacity-40" /></div>
            <p className="text-sm">{all.length ? "没有符合当前筛选条件的学生" : "还没有学生"}</p>
            {!all.length ? (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setCreateOpen(true)}>新建第一个学生</Button>
            ) : hasFilters ? (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={resetFilters}>清除筛选</Button>
            ) : null}
          </div>
        ) : (
          <div>
            {[...filtered]
              .sort((a, b) => (a.paid === b.paid ? a.name.localeCompare(b.name, "zh-CN", { sensitivity: "base" }) : a.paid ? -1 : 1)) // 已付费优先，同组按拼音
              .map((s, idx) => (
                <div key={s.id} role="link" tabIndex={0}
                  onClick={() => go(`#/s/${s.id}`)}
                  onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); go(`#/s/${s.id}`); } }}
                  className={cn("group flex items-center px-6 py-2 border-b border-border/50 hover:bg-accent/30 transition-colors cursor-pointer min-w-max", s.overdue && "bg-red-50/60 hover:bg-red-50 border-red-100")}>
                  <span className="w-10 text-xs text-muted-foreground tabular-nums shrink-0">{idx + 1}</span>
                  <div className="w-36 flex items-center gap-2 shrink-0">
                    <div className={cn("h-5 w-5 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0", s.overdue ? "bg-red-100 text-red-600" : "bg-primary/10 text-primary")}>{s.name.charAt(0)}</div>
                    <span className="text-xs font-medium truncate group-hover:text-primary transition-colors">{s.name}</span>
                    {s.overdue && <AlertTriangle className="h-3 w-3 text-red-500 shrink-0" aria-label="文书超时" />}
                  </div>
                  <span className="w-32 text-xs text-muted-foreground truncate hidden md:block shrink-0">{s.current_school || "—"}</span>
                  <span className="w-24 text-xs text-muted-foreground truncate hidden lg:block shrink-0">{s.major || "—"}</span>
                  <span className="w-20 text-xs text-muted-foreground truncate hidden lg:block shrink-0">{s.graduation_date || "—"}</span>
                  <span className="w-16 text-xs text-muted-foreground truncate hidden md:block shrink-0">{s.consultant || "—"}</span>
                  <ReferralChannelCell student={s} onChanged={refresh} isAdmin={isAdmin} />
                  <div className="w-28 shrink-0"><StatusChanger student={s} onChanged={refresh} /></div>
                  <div className="w-40 shrink-0"><PaymentCell student={s} onChanged={refresh} isAdmin={isAdmin} monthFilter={activeMonth} /></div>
                  <div className="flex-1 min-w-[200px] shrink-0"><ServicesPopover student={s} onChanged={refresh} /></div>
                  {isAdmin && <div className="w-9 shrink-0 flex justify-end"><DeleteStudentButton student={s} onDeleted={refresh} /></div>}
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity shrink-0 ml-2" />
                </div>
              ))}
          </div>
        )}
      </div>

      {createOpen ? <CreateStudentDialog isAdmin={isAdmin} onClose={() => setCreateOpen(false)} onCreated={reload} /> : null}
    </div>
  );
}
