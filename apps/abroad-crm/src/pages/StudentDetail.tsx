// 学生详情：照搬原系统的布局（顶栏改状态、基本信息行内编辑、八个标签页、右侧信息栏），新增「进展日程」标签和「家长进度页」链接。
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ReactNode } from "react";
import {
  AlertTriangle, ArrowLeft, Check, ClipboardList, Clock, Copy, CreditCard, Edit2, ExternalLink, FileText, GraduationCap,
  Link2, ListChecks, Plus, Save, School, Settings, Timer, Trash2, Upload, Users, X,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { FileUploader } from "@/components/FileUploader";
import { PaymentRecordsEditor } from "@/components/PaymentRecordsEditor";
import { StatusBadge } from "@/components/StatusBadge";
import { StudentScoresPanel } from "@/components/StudentScoresPanel";
import { cn } from "@/cn";
import { callApi } from "@/cloudbase";
import { SERVICES, addDays, ledgerTotals, md, money, shDate, stageIndex } from "@/lib";

const shTime = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(11, 16);
import { ALL_STATUSES, STATUS_CONFIG } from "@/status";
import type { Application, Detail, FileRow, Member, Task } from "@/types";
import { Confirm, LoadError, copy, diffRow, isDupe, needsReload, newId, openSigned, putFiles, run, toast, useDraft } from "@/ui";
import { go } from "../App";

const TEMPLATE = ["确定选校名单", "收齐文书素材", "个人陈述初稿", "推荐信定稿", "个人陈述定稿", "递交网申", "确认 Offer", "准备签证材料", "递交签证"];
export const linkUrl = (kind: string, token: string) => `${location.origin}/abroad-crm/#/${kind === "progress" ? "p" : "f"}/${token}`;
const WRITING_GROUP = ["personal_statement", "recommendation", "resume"];

type SaveStatus = "ok" | "dupe" | "fail";
type Save = (table: string, row: Record<string, unknown>, id?: string, ok?: string, requestId?: string, orig?: Record<string, unknown>) => Promise<boolean>;
type Tab = "schools" | "scores" | "writing" | "application" | "completed" | "teachers" | "payment" | "tasks" | "forms";

export default function StudentDetail({ me, id, tab, onChanged }: { me: Member; id: string; tab?: string; onChanged: () => Promise<void> }) {
  const isAdmin = me.role === "admin";
  const [d, setD] = useState<Detail | null>(null);
  const [missing, setMissing] = useState("");
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [editingInfo, setEditingInfo] = useState(false);
  const [rotating, setRotating] = useState("");
  const statusAtOpen = useRef<string | null>(null);

  const load = useCallback(async () => {
    // flushSync：重新载入后立刻渲染，保存失败时紧接着的 conflicts() 就能看到库内新值（一次就列出冲突字段）
    try { const next = await callApi<Detail>({ action: "student", id }); flushSync(() => { setD(next); setMissing(""); }); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 已经有内容时刷新失败只提示，不把页面换成错误页（正在填的草稿、记账防重复编号都还在）
      if (dRef.current && !/学生不存在/.test(msg)) toast(`没刷新成功：${msg}`); else setMissing(msg);
    }
  }, [id]);
  const dRef = useRef<Detail | null>(null); dRef.current = d;
  useEffect(() => { void load(); }, [load]);

  const refresh = async () => { await load(); void onChanged().catch(() => undefined); };
  /** 保存并返回这一次的结果（ok / dupe = 第一次其实已入库 / fail），由发起操作的组件决定要不要换新编号；同页别的保存不会串 */
  const saveStatus = async (...[table, row, rowId, ok, requestId, orig]: Parameters<Save>): Promise<SaveStatus> => {
    try {
      await callApi({ action: "save", table, id: rowId, studentId: id, row, requestId, orig });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast(msg);
      if (needsReload(msg)) await load(); // 冲突、页面旧了、或第一次其实已入库：重新载入，让列表里看得到最新的那一条
      return isDupe(msg) ? "dupe" : "fail";
    }
    if (ok) toast(ok);
    await refresh();
    return "ok";
  };
  const save: Save = async (...args) => (await saveStatus(...args)) === "ok";
  /** 删除；undoable 时先从页面藏起来，6 秒内可撤销，过了才真删（原记录不变） */
  const remove = async (table: string, rowId: string, undoable?: boolean) => {
    if (!undoable) { if (await run(() => callApi({ action: "remove", table, id: rowId }), "已删除")) await refresh(); return; }
    setHidden((h) => new Set(h).add(rowId));
    const show = () => setHidden((h) => { const n = new Set(h); n.delete(rowId); return n; });
    const timer = setTimeout(() => void run(() => callApi({ action: "remove", table, id: rowId }), "已删除").then(async (ok) => { if (ok) await refresh(); show(); }), 6000);
    toast("6 秒后删除", { label: "撤销", run: () => { clearTimeout(timer); show(); } });
  };

  const active = ((tab as Tab) || "schools") as Tab;
  const setTab = (t: Tab) => { location.hash = `#/s/${id}/${t}`; };

  if (missing) {
    return /学生不存在/.test(missing) ? (
      <div className="flex items-center justify-center h-full">
        <div className="text-center space-y-2">
          <p className="text-sm text-muted-foreground">学生不存在</p>
          <Button variant="outline" size="sm" className="text-xs h-7" onClick={() => go("#/")}>返回列表</Button>
        </div>
      </div>
    ) : <LoadError error={missing} retry={() => void load()} />;
  }
  if (!d) return <div className="p-6 space-y-3"><Skeleton className="h-5 w-40" /><Skeleton className="h-20 w-full" /><Skeleton className="h-64 w-full" /></div>;

  const s = d.student;
  const token = (kind: string) => d.links.find((l) => l.kind === kind)?.token;
  const makeLink = async (kind: string) => {
    const r = await run(() => callApi<{ link: { token: string } }>({ action: "link", studentId: id, kind }), "链接已生成");
    if (r) { await load(); await copy(linkUrl(kind, r.link.token), "链接已生成并复制"); }
  };
  const files = (kind: string) => d.files.filter((f) => f.kind === kind);
  const apps = d.applications;
  const tasks = d.tasks.filter((t) => !hidden.has(t.id));
  const openCount = tasks.filter((t) => !t.done_at).length;
  const changeStatus = async (status: string) => {
    const prev = statusAtOpen.current ?? s.status; // 打开下拉那一刻的阶段（用完即清，键盘直接选时用当前值）
    statusAtOpen.current = null;
    if (status === prev) return;
    // 带上打开时的阶段；撤销时核对还是我刚改的那个阶段（期间别人改了就撤不了，会提示并重新载入）
    if (await save("students", { status }, s.id, undefined, undefined, { status: prev })) toast(`状态已改为「${STATUS_CONFIG[status as keyof typeof STATUS_CONFIG].label}」`, { label: "撤销", run: () => void save("students", { status: prev }, s.id, "已撤销", undefined, { status }) });
  };

  return (
    <div className="flex flex-col h-full">
      {/* ── 顶栏 ── */}
      <div className="flex items-center gap-3 px-5 h-12 border-b shrink-0 bg-background">
        <button className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors" onClick={() => go("#/")}>
          <ArrowLeft className="h-3.5 w-3.5" />返回
        </button>
        <span className="text-muted-foreground/40">/</span>
        <span className="text-xs font-medium">{s.name}</span>
        <div className="ml-auto flex items-center gap-2">
          <Select value={s.status} onValueChange={(v) => void changeStatus(v)} onOpenChange={(o) => { if (o) statusAtOpen.current = s.status; }}>
            <SelectTrigger className="h-6 text-[11px] w-auto border-0 bg-transparent shadow-none px-0 gap-1 focus:ring-0" aria-label="申请状态">
              <StatusBadge status={s.status} />
            </SelectTrigger>
            <SelectContent>
              {ALL_STATUSES.map((x) => (
                <SelectItem key={x.value} value={x.value} className="text-xs">
                  <span className="flex items-center gap-2"><span className="inline-block rounded-full w-2 h-2" style={{ backgroundColor: x.color }} />{x.label}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex flex-1 overflow-hidden">
        {/* ── 左：主内容 ── */}
        <div className="flex-1 overflow-y-auto">
          <InfoHeader d={d} isAdmin={isAdmin} editing={editingInfo} setEditing={setEditingInfo} save={save} />

          <div className="flex flex-wrap border-b px-6 gap-0 shrink-0 bg-background sticky top-0 z-10">
            <TabBtn active={active === "schools"} onClick={() => setTab("schools")}><School className="h-3.5 w-3.5" />申请院校清单<Count n={apps.length} /></TabBtn>
            <TabBtn active={active === "scores"} onClick={() => setTab("scores")}><GraduationCap className="h-3.5 w-3.5" />成绩</TabBtn>
            <TabBtn active={active === "writing"} onClick={() => setTab("writing")}><FileText className="h-3.5 w-3.5" />文书材料汇总<Count n={files("writing").length} /></TabBtn>
            <TabBtn active={active === "application"} onClick={() => setTab("application")}><Upload className="h-3.5 w-3.5" />申请材料汇总<Count n={files("application").length} /></TabBtn>
            <TabBtn active={active === "completed"} onClick={() => setTab("completed")}><Check className="h-3.5 w-3.5" />已完成文书<Count n={files("ps").length + files("rl").length + files("cv").length} /></TabBtn>
            <TabBtn active={active === "teachers"} onClick={() => setTab("teachers")}><Users className="h-3.5 w-3.5" />服务负责老师</TabBtn>
            {isAdmin && <TabBtn active={active === "payment"} onClick={() => setTab("payment")}><CreditCard className="h-3.5 w-3.5" />缴费明细</TabBtn>}
            <TabBtn active={active === "tasks"} onClick={() => setTab("tasks")}><ListChecks className="h-3.5 w-3.5" />进展日程<Count n={openCount} /></TabBtn>
            <TabBtn active={active === "forms"} onClick={() => setTab("forms")}><ClipboardList className="h-3.5 w-3.5" />外接表单链接</TabBtn>
          </div>

          <div className="px-6 py-4">
            {active === "schools" && <Schools apps={apps} save={save} remove={remove} hasToken={!!token("school_confirm")} />}
            {active === "scores" && <StudentScoresPanel scores={d.scores.filter((x) => !hidden.has(x.id))} add={(row, requestId) => saveStatus("scores", row, undefined, "成绩记录已添加", requestId)} save={(row, rowId) => {
              const prev = d.scores.find((x) => x.id === rowId);
              const diff = diffRow(row, prev ? { subject: prev.subject, estimated: prev.estimated, actual: prev.actual } : {});
              return diff.changed ? save("scores", diff.row, rowId, "成绩记录已更新", undefined, diff.orig) : Promise.resolve(true);
            }} remove={(rowId) => void remove("scores", rowId, true)} />}
            {active === "writing" && <FilesTab studentId={id} kind="writing" label="上传文书材料" files={files("writing")} refresh={refresh} link={token("writing_files") ? linkUrl("writing_files", token("writing_files")!) : null}
              hint="可在“外接表单链接”标签生成文书材料上传链接，方便学生/老师直接上传文件" />}
            {active === "application" && <FilesTab studentId={id} kind="application" label="上传申请材料" files={files("application")} refresh={refresh} link={token("application_files") ? linkUrl("application_files", token("application_files")!) : null}
              hint="可在“外接表单链接”标签生成申请材料上传链接，方便顾问老师直接上传材料" />}
            {active === "completed" && (
              <div className="space-y-5">
                <p className="text-xs text-muted-foreground">文书老师可在此上传已完成的个人陈述、推荐信、个人简历，按类型分组展示。</p>
                {([["ps", "个人陈述", "📝"], ["rl", "推荐信", "✉️"], ["cv", "个人简历", "💼"]] as const).map(([kind, label, icon]) => (
                  <div key={kind} className="space-y-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm">{icon}</span>
                      <h4 className="text-xs font-semibold text-foreground">{label}</h4>
                      <span className="text-[10px] text-muted-foreground">({files(kind).length} 个文件)</span>
                    </div>
                    <FilesTab studentId={id} kind={kind} label={`上传${label}`} files={files(kind)} refresh={refresh} bare />
                  </div>
                ))}
              </div>
            )}
            {active === "teachers" && (
              <div className="space-y-4 max-w-xl">
                <p className="text-xs text-muted-foreground">为每项留学服务分配负责老师。个人陈述、推荐信和个人简历由同一位文书老师负责，倒计时将在触发条件满足后开始计算。</p>
                <ServiceTeachersPanel d={d} save={save} />
                <div className="pt-2"><CountdownCard d={d} canEdit refresh={refresh} /></div>
              </div>
            )}
            {isAdmin && active === "payment" && (
              <PaymentRecordsEditor rows={d.ledger ?? []} rate={Number(s.commission_rate ?? 0)} channel={s.channel}
                onSave={(row, rowId, requestId, orig) => saveStatus("ledger", row, rowId, rowId ? "缴费明细已更新" : "缴费明细已添加", requestId, orig)}
                onDelete={async (rowId, orig) => {
                  try { await callApi({ action: "remove", table: "ledger", id: rowId, orig }); toast("已删除"); } catch (e) { toast(e instanceof Error ? e.message : String(e)); }
                  await refresh(); // 删成功或被拒（别人改过）都重新载入，显示最新明细
                }} />
            )}
            {active === "tasks" && <TasksTab saveStatus={saveStatus} tasks={tasks} save={save} remove={remove} progressUrl={token("progress") ? linkUrl("progress", token("progress")!) : null}
              fill={async () => { await run(() => callApi({ action: "add-tasks", studentId: id, titles: TEMPLATE }), "已添加常用日程"); await refresh(); /* 被拒（别人刚加过）也刷新，看到已有的日程 */ }} />}
            {active === "forms" && (
              <div className="space-y-3 max-w-xl">
                <p className="text-xs text-muted-foreground mb-4">生成独立链接后可发送给学生、家长或相关老师，表单提交后数据自动同步至学生档案。</p>
                <FormLinkCard label="家长进度页" icon={ListChecks} description="家长打开就能看到当前阶段、本周完成的事和接下来的安排（不含金额）" kind="progress" token={token("progress")} onMake={makeLink} onRotate={setRotating} />
                <FormLinkCard label="院校及专业确认表" icon={School} description="学生填写申请院校、专业及要求，提交后自动同步至申请院校清单" kind="school_confirm" token={token("school_confirm")} onMake={makeLink} onRotate={setRotating} />
                <FormLinkCard label="文书材料汇总表" icon={FileText} description="顾问/文书老师上传文书相关文件，支持多文件上传和下载" kind="writing_files" token={token("writing_files")} onMake={makeLink} onRotate={setRotating} />
                <FormLinkCard label="申请材料汇总表" icon={Upload} description="顾问老师上传申请所需材料，支持多文件上传和下载" kind="application_files" token={token("application_files")} onMake={makeLink} onRotate={setRotating} />
              </div>
            )}
          </div>
        </div>

        {/* ── 右：信息栏 ── */}
        <div className="w-56 shrink-0 border-l overflow-y-auto px-4 py-4 space-y-4 hidden xl:block">
          <div><SideTitle>申请状态</SideTitle><StatusBadge status={s.status} /></div>
          <div className="space-y-2">
            <SideTitle>基本信息</SideTitle>
            {([["在读学校", s.current_school], ["专业", s.major], ["毕业时间", s.graduation_date], ["顾问老师", s.consultant], ["文书老师", s.writer], ["推荐渠道方", s.channel], ...(isAdmin ? [["渠道方比例", `${Number(s.commission_rate ?? 0)}%`]] : [])] as [string, string | null][]).map(([label, value]) => (
              <div key={label}><p className="text-[10px] text-muted-foreground">{label}</p><p className="text-xs font-medium mt-0.5">{value || "—"}</p></div>
            ))}
          </div>
          <div className="space-y-1.5">
            <SideTitle>缴费情况</SideTitle>
            {(() => {
              const paid = isAdmin ? !!d.ledger?.length : !!d.paid;
              return <>
                <span className={cn("inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border", paid ? "bg-green-50 text-green-700 border-green-200" : "bg-muted text-muted-foreground border-border")}>{paid ? "✓ 已付费" : "未付费"}</span>
                {isAdmin && d.ledger?.length ? <p className="text-xs text-muted-foreground">{money(ledgerTotals(d.ledger).amount)}<span className="ml-1">{d.ledger[0].paid_on}</span></p> : null}
              </>;
            })()}
          </div>
          {s.notes && <div><SideTitle>备注</SideTitle><p className="text-xs text-muted-foreground leading-relaxed whitespace-pre-wrap">{s.notes}</p></div>}
          <div className="space-y-1.5">
            <SideTitle>表单状态</SideTitle>
            {([["家长进度页", "progress"], ["院校确认表", "school_confirm"], ["文书材料表", "writing_files"], ["申请材料表", "application_files"]] as const).map(([label, kind]) => (
              <div key={kind} className="flex items-center justify-between">
                <span className="text-[11px] text-muted-foreground">{label}</span>
                <span className={cn("text-[10px] font-medium", token(kind) ? "text-primary" : "text-muted-foreground/50")}>{token(kind) ? "✓ 已生成" : "未生成"}</span>
              </div>
            ))}
          </div>
          <div><SideTitle>文书倒计时</SideTitle><CountdownCard d={d} canEdit={false} refresh={refresh} /></div>
          <div className="space-y-1.5">
            <SideTitle>最近动态</SideTitle>
            {d.logs.length ? d.logs.slice(0, 8).map((l) => (
              <div key={l.id}><p className="text-[11px] leading-snug">{l.text}</p><p className="text-[10px] text-muted-foreground">{l.actor} · {shDate(l.at).slice(5)}</p></div>
            )) : <p className="text-[11px] text-muted-foreground">暂无</p>}
          </div>
        </div>
      </div>

      {rotating ? <Confirm title="重新生成链接？" danger="重新生成" onClose={() => setRotating("")} onOk={() => makeLink(rotating)}
        text={<p>旧链接会立即失效，已经发出去的旧链接打开会提示「链接无效」。新链接会自动复制。</p>} /> : null}
    </div>
  );
}

const SideTitle = ({ children }: { children: ReactNode }) => <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">{children}</p>;
const Count = ({ n }: { n: number }) => (n > 0 ? <span className="ml-1 text-[10px] bg-muted rounded px-1">{n}</span> : null);

function TabBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button onClick={onClick} className={cn("flex shrink-0 items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap [&>svg]:shrink-0", active ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground hover:border-border")}>
      {children}
    </button>
  );
}

// ── 姓名 + 基本信息（行内编辑） ──
function InfoHeader({ d, isAdmin, editing, setEditing, save }: { d: Detail; isAdmin: boolean; editing: boolean; setEditing: (v: boolean) => void; save: Save }) {
  const s = d.student;
  const keys = [["name", "姓名"], ["current_school", "在读学校"], ["major", "专业"], ["graduation_date", "毕业时间"], ["consultant", "顾问老师"], ["writer", "文书老师"], ...(isAdmin ? [["channel", "推荐渠道方"], ["commission_rate", "渠道方比例（%）"]] : [])] as const;
  const initial = () => Object.fromEntries([...keys.map(([k]) => k), "notes"].map((k) => [k, String((s as unknown as Record<string, unknown>)[k] ?? "")]));
  // 草稿以打开时为底；别人期间改了（冲突后重新载入）就换成最新值，只保留我改过的字段
  const { draft: f, setDraft: setF, reset, getBase, conflicts } = useDraft(initial());
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!f.name?.trim()) return toast("姓名不能为空");
    setBusy(true);
    const next = { ...f, ...(isAdmin ? { commission_rate: Number(f.commission_rate || 0) } : {}) };
    // 和开始编辑时的原值比，只提交改过的字段；原值不会被编辑期间的刷新偷偷换掉
    const d = diffRow(next, getBase());
    if (!d.changed || await save("students", d.row, s.id, "信息已更新", undefined, d.orig)) setEditing(false);
    else {
      const c = conflicts(); // 别人也改了我改的字段：告诉我库里现在是什么，再点保存才覆盖
      if (c.length) toast(`${c.map((x) => `「${keys.find(([k]) => k === x.key)?.[1] ?? x.key}」已被别人改成「${x.now || "空"}」`).join("，")}；核对后再点保存会用你填的值覆盖`);
    }
    setBusy(false);
  };
  return (
    <div className="px-6 pt-5 pb-4 border-b">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center text-sm font-bold text-primary shrink-0">{s.name.charAt(0)}</div>
          <div>
            <h1 className="text-base font-semibold leading-tight">{s.name}</h1>
            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
              {s.current_school && <span className="text-xs text-muted-foreground">{s.current_school}</span>}
              {s.major && <span className="text-xs text-muted-foreground">· {s.major}</span>}
              {s.graduation_date && <span className="text-xs text-muted-foreground">· {s.graduation_date}</span>}
            </div>
          </div>
        </div>
        {!editing ? (
          <Button variant="ghost" size="sm" className="h-6 text-xs gap-1 text-muted-foreground" onClick={() => { reset(); setEditing(true); }}><Edit2 className="h-3 w-3" />编辑</Button>
        ) : (
          <div className="flex gap-1.5">
            <Button size="sm" className="h-6 text-xs" disabled={busy} onClick={() => void submit()}><Save className="h-3 w-3 mr-1" />保存</Button>
            <Button variant="outline" size="sm" className="h-6 text-xs" onClick={() => setEditing(false)}>取消</Button>
          </div>
        )}
      </div>
      {editing && (
        <div className="mt-4 grid grid-cols-3 gap-2.5">
          {keys.map(([key, label]) => (
            <div key={key} className="space-y-1">
              <Label className="text-[11px] text-muted-foreground">{label}</Label>
              <Input value={f[key]} type={key === "commission_rate" ? "number" : "text"} min={0} max={100} step="0.01" onChange={(e) => setF({ ...f, [key]: e.target.value })} className="h-7 text-xs" />
            </div>
          ))}
          <div className="col-span-3 space-y-1">
            <Label className="text-[11px] text-muted-foreground">备注</Label>
            <Textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} className="text-xs resize-none" rows={2} />
          </div>
        </div>
      )}
    </div>
  );
}

// ── 申请院校清单（行内编辑） ──
const APP_FIELDS = [["seq", "#"], ["apply_type", "类型"], ["school", "学校名称"], ["major", "申请专业"], ["link", "专业链接"], ["academic_req", "学术要求"], ["ielts_req", "雅思要求"], ["app_status", "项目状态"]] as const;

const DRAFT = "__draft";
function Schools({ apps, save, remove, hasToken }: { apps: Application[]; save: Save; remove: (t: string, id: string) => Promise<void>; hasToken: boolean }) {
  const [dropping, setDropping] = useState<Application | null>(null);
  // 「添加院校」先在本地加一行草稿，填了内容点保存才入库；取消就丢掉，不会留下空志愿（也不会算一次更新）
  const [draft, setDraft] = useState<Application | null>(null);
  const [draftRequest, setDraftRequest] = useState(""); // 这条新志愿的编号：回车、连点、网络重试都只入库一条
  const rows = draft ? [...apps, draft] : apps;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground">共 {apps.length} 所院校{hasToken && <span className="ml-2 text-primary">· 院校确认表已生成</span>}</p>
        <Button size="sm" variant="outline" className="h-6 text-xs gap-1" disabled={!!draft} onClick={() => { setDraftRequest(newId()); setDraft({ id: DRAFT, seq: Math.min(99, Math.max(0, ...apps.map((a) => a.seq ?? 0)) + 1), apply_type: null, school: null, major: null, link: null, academic_req: null, ielts_req: null, app_status: null }); }}><Plus className="h-3 w-3" />添加院校</Button>
      </div>
      <div className="border rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr className="border-b bg-muted/30">{[...APP_FIELDS.map(([, h]) => h), ""].map((h, i) => <th key={i} className="px-3 py-2 text-left text-[11px] font-medium text-muted-foreground whitespace-nowrap">{h}</th>)}</tr></thead>
            <tbody>
              {rows.length === 0 ? (
                <tr><td colSpan={9} className="px-4 py-8 text-center text-xs text-muted-foreground">暂无申请院校，点击"添加院校"开始录入</td></tr>
              ) : rows.map((app) => app.id === DRAFT
                ? <AppRow key={DRAFT} app={app} isNew onCancel={() => setDraft(null)} onSave={async (row) => { if (!String(row.school ?? "").trim() && !String(row.major ?? "").trim()) { toast("请至少填写学校或专业"); return false; } const ok = await save("applications", row, undefined, "已添加", draftRequest); if (ok) setDraft(null); return ok; }} onDelete={() => setDraft(null)} />
                : <AppRow key={app.id} app={app} onSave={(row, base) => {
                  const d = diffRow({ ...row, seq: Number(row.seq) }, isNaN(Number(base.seq)) ? base : { ...base, seq: Number(base.seq) });
                  return d.changed ? save("applications", d.row, app.id, "已保存", undefined, d.orig) : Promise.resolve(true); // 只提交改过的字段
                }} onDelete={() => setDropping(app)} />)}
            </tbody>
          </table>
        </div>
      </div>
      {!hasToken && <p className="text-[11px] text-muted-foreground">💡 可在"外接表单链接"标签生成院校确认表链接，发给学生填写后自动同步至此列表</p>}
      {dropping ? <Confirm title="删除这所院校？" onClose={() => setDropping(null)} onOk={() => remove("applications", dropping.id)}
        text={<p>{dropping.school || "未填学校"}{dropping.major ? ` · ${dropping.major}` : ""}，删除后不能恢复。</p>} /> : null}
    </div>
  );
}

function AppRow({ app, onSave, onDelete, isNew, onCancel }: { app: Application; onSave: (row: Record<string, unknown>, base: Record<string, string>) => Promise<boolean>; onDelete: () => void; isNew?: boolean; onCancel?: () => void }) {
  const [editing, setEditing] = useState(!!isNew); // 新加的草稿行直接进入编辑
  const init = () => Object.fromEntries(APP_FIELDS.map(([k]) => [k, String(app[k] ?? "")]));
  const { draft: f, setDraft: setF, reset, getBase, conflicts } = useDraft(init()); // 别人期间改了这条：没改的字段跟最新值，我改的字段原值不动
  const [saving, setSaving] = useState(false); // Hook 要在下面「只读态提前返回」之前
  const tone = app.apply_type === "冲" ? "bg-red-50 text-red-600" : app.apply_type === "稳" ? "bg-blue-50 text-blue-600" : app.apply_type === "保" ? "bg-green-50 text-green-600" : "bg-muted text-muted-foreground";
  if (!editing) {
    return (
      <tr className="border-b hover:bg-accent/20 group text-xs">
        <td className="px-3 py-2 text-center text-muted-foreground w-10">{app.seq}</td>
        <td className="px-3 py-2 w-16">{app.apply_type ? <span className={cn("inline-block px-1.5 py-0.5 rounded text-[10px] font-medium", tone)}>{app.apply_type}</span> : "—"}</td>
        <td className="px-3 py-2 font-medium max-w-[160px] truncate">{app.school || "—"}</td>
        <td className="px-3 py-2 text-muted-foreground max-w-[140px] truncate">{app.major || "—"}</td>
        <td className="px-3 py-2">{app.link ? <a href={app.link} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline flex items-center gap-1 text-[11px]"><ExternalLink className="h-3 w-3" />查看</a> : "—"}</td>
        <td className="px-3 py-2 text-muted-foreground max-w-[180px] truncate" title={app.academic_req ?? ""}>{app.academic_req || "—"}</td>
        <td className="px-3 py-2 text-muted-foreground">{app.ielts_req || "—"}</td>
        <td className="px-3 py-2 text-muted-foreground">{app.app_status || "—"}</td>
        <td className="px-3 py-2 w-16">
          <div className="flex gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            <button className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground" aria-label="编辑院校" onClick={() => { reset(); setEditing(true); }}><Edit2 className="h-3 w-3" /></button>
            <button className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive" aria-label="删除院校" onClick={onDelete}><Trash2 className="h-3 w-3" /></button>
          </div>
        </td>
      </tr>
    );
  }
  const ph: Record<string, string> = { apply_type: "冲/稳/保", school: "学校名称", major: "申请专业", link: "https://…", academic_req: "学术要求", ielts_req: "如：6.5", app_status: "进行中" };
  const submit = async () => {
    if (saving) return; // 请求进行中，回车和按钮都不再提交
    setSaving(true);
    const ok = await onSave({ ...f, seq: Number(f.seq) || app.seq }, getBase());
    setSaving(false);
    if (ok) return setEditing(false);
    const c = conflicts();
    if (c.length) toast(`这所院校的 ${c.map((x) => `「${APP_FIELDS.find(([k]) => k === x.key)?.[1] ?? x.key}」`).join("")} 已被别人改过；核对后再点保存会用你填的值覆盖`);
  };
  return (
    <tr className="border-b bg-primary/3 text-xs">
      {APP_FIELDS.map(([k]) => (
        <td key={k} className={cn("px-2 py-1.5", k === "seq" && "w-10", k === "apply_type" && "w-16")}>
          <Input value={f[k]} placeholder={ph[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} className={cn("h-6 text-xs px-1.5", k === "seq" && "w-10 text-center px-1")} />
        </td>
      ))}
      <td className="px-2 py-1.5 w-16">
        <div className="flex gap-1">
          <button className="p-1 rounded bg-primary/10 hover:bg-primary/20 text-primary" aria-label="保存" disabled={saving} onClick={() => void submit()}><Check className="h-3 w-3" /></button>
          <button className="p-1 rounded hover:bg-accent text-muted-foreground" aria-label="取消" onClick={() => { if (isNew) return onCancel?.(); reset(); setEditing(false); }}><X className="h-3 w-3" /></button>
        </div>
      </td>
    </tr>
  );
}

// ── 材料（签名直传） ──
function FilesTab({ studentId, kind, label, files, refresh, link, hint, bare }: { studentId: string; kind: string; label: string; files: FileRow[]; refresh: () => Promise<void>; link?: string | null; hint?: string; bare?: boolean }) {
  const [dropping, setDropping] = useState<{ id: string; name: string } | null>(null);
  const upload = async (list: File[]) => {
    await run(async () => {
      const { uploads } = await callApi<{ uploads: { path: string; url: string }[] }>({ action: "sign-upload", studentId, kind, files: list.map((f) => ({ name: f.name })) });
      const { ok, failed } = await putFiles(list, uploads);
      if (ok.length) await callApi({ action: "add-files", studentId, kind, files: ok });
      if (failed.length) throw new Error(`${ok.length ? `已上传 ${ok.length} 个；` : ""}${failed.join("、")} 没传上去，请重试`);
    }, `成功上传 ${list.length} 个文件`);
    await refresh();
  };
  const uploader = (
    <FileUploader files={files} label={label} onUpload={upload} onOpen={(fid) => void openSigned(() => callApi<{ url: string }>({ action: "download", id: fid }))} onDelete={setDropping} />
  );
  const dialog = dropping ? <Confirm title={`删除「${dropping.name}」？`} onClose={() => setDropping(null)} onOk={async () => { if (await run(() => callApi({ action: "remove-file", id: dropping.id }), "已删除")) await refresh(); }} text={<p>文件会从存储里删掉，不能恢复。</p>} /> : null;
  if (bare) return <>{uploader}{dialog}</>;
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground">共 {files.length} 个文件{link && <span className="ml-2 text-primary">· 外接上传链接已生成</span>}</p>
        {link && <LinkChip url={link} />}
      </div>
      {uploader}
      {!link && hint && <p className="text-[11px] text-muted-foreground">💡 {hint}</p>}
      {dialog}
    </div>
  );
}

function LinkChip({ url }: { url: string }) {
  return (
    <div className="flex items-center gap-1.5 bg-muted/50 rounded px-2 py-1">
      <Link2 className="h-3 w-3 text-muted-foreground" />
      <span className="text-[11px] text-muted-foreground font-mono truncate max-w-[240px]">{url}</span>
      <button onClick={() => void copy(url)} className="text-muted-foreground hover:text-primary" aria-label="复制链接"><Copy className="h-3 w-3" /></button>
      <a href={url} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-primary" aria-label="打开链接"><ExternalLink className="h-3 w-3" /></a>
    </div>
  );
}

// ── 服务负责老师 ──
function ServiceTeachersPanel({ d, save }: { d: Detail; save: Save }) {
  const services = d.student.services ?? [];
  // 草稿以打开时为底；别人期间改了分工（冲突后重新载入）就换成最新值，只保留我改过的那几项
  const { draft: teachers, setDraft: setTeachers, getBase, conflicts, markSaved } = useDraft(d.student.service_teachers ?? {});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const writing = services.filter((x) => WRITING_GROUP.includes(x.type));
  const others = services.filter((x) => !WRITING_GROUP.includes(x.type));
  const def = (key: string) => SERVICES.find((x) => x.key === key);
  const qty = (x: { type: string; qty: number }) => { const dd = def(x.type); return dd && "qty" in dd && x.qty > 1 ? `×${x.qty}` : ""; };
  if (services.length === 0) return <div className="py-8 text-center text-xs text-muted-foreground">尚未配置留学服务内容，请先在主控台为该学生添加服务项目</div>;
  return (
    <div className="space-y-4">
      {writing.length > 0 && (
        <div className="border rounded-lg p-3 space-y-2.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium">文书撰写组</span>
            <span className="text-[10px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded">个人陈述 / 推荐信 / 个人简历 — 由同一位老师负责</span>
          </div>
          <div className="flex items-center gap-2">
            <Label className="text-[11px] text-muted-foreground w-16 shrink-0">负责老师</Label>
            <Input placeholder="输入老师姓名" disabled={busy} value={teachers[WRITING_GROUP[0]] ?? teachers[writing[0].type] ?? ""} className="h-7 text-xs flex-1"
              onChange={(e) => { const next = { ...teachers }; WRITING_GROUP.forEach((k) => { next[k] = e.target.value; }); setTeachers(next); setDirty(true); }} />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {writing.map((x) => <span key={x.type} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-violet-50 text-violet-700 text-[11px] border border-violet-100">{def(x.type)?.label ?? x.type}<span className="opacity-70">{qty(x)}</span></span>)}
          </div>
        </div>
      )}
      {others.length > 0 && (
        <div className="border rounded-lg p-3 space-y-2.5">
          <span className="text-xs font-medium">其他服务</span>
          <div className="space-y-2">
            {others.map((x) => (
              <div key={x.type} className="flex items-center gap-2">
                <span className="text-[11px] text-muted-foreground w-28 shrink-0">{def(x.type)?.label ?? x.type}<span className="opacity-60"> {qty(x)}</span></span>
                <Input placeholder="输入负责老师姓名" disabled={busy} value={teachers[x.type] ?? ""} onChange={(e) => { setTeachers({ ...teachers, [x.type]: e.target.value }); setDirty(true); }} className="h-7 text-xs flex-1" />
              </div>
            ))}
          </div>
        </div>
      )}
      {dirty && (
        <div className="flex justify-end">
          <Button size="sm" className="h-7 text-xs" disabled={busy} onClick={async () => { setBusy(true); const snap = teachers; if (await save("students", { service_teachers: snap }, d.student.id, "负责老师已保存", undefined, { service_teachers: getBase() })) { markSaved(snap); setDirty(false); } else if (conflicts().length) toast("有服务的负责老师刚被别人改过；核对后再点保存会用你填的覆盖"); setBusy(false); }}>
            {busy ? "保存中…" : "保存负责老师"}
          </Button>
        </div>
      )}
    </div>
  );
}

// ── 文书撰写倒计时（实时走秒只在本页计时，不请求服务器） ──
function CountdownCard({ d, canEdit, refresh }: { d: Detail; canEdit: boolean; refresh: () => Promise<void> }) {
  const s = d.student;
  const [editingDays, setEditingDays] = useState(false);
  const [daysInput, setDaysInput] = useState(String(s.writing_days ?? 7));
  const [editingDeadline, setEditingDeadline] = useState(false);
  const [deadlineInput, setDeadlineInput] = useState("");
  const [resetting, setResetting] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  // 打开「调整天数 / 修改截止 / 重置」那一刻的值，保存时作原值核对（期间别人改过就不覆盖）
  // 三种操作互斥，各自只记自己打开那一刻的值，不会被另一个编辑框改写
  const deadlineAtOpen = useRef<string | null>(s.writing_deadline);
  const daysAtOpen = useRef<number>(s.writing_days ?? 7);
  const openDeadline = () => { deadlineAtOpen.current = s.writing_deadline; setEditingDays(false); };
  const openDays = () => { daysAtOpen.current = s.writing_days ?? 7; setEditingDeadline(false); };
  const op = async (o: string, input?: unknown, ok = "已更新") => {
    const orig = o === "days" ? { writing_days: daysAtOpen.current } : { writing_deadline: deadlineAtOpen.current };
    const r = await run(() => callApi({ action: "deadline", studentId: s.id, op: o, input, orig }), ok);
    setEditingDays(false); setEditingDeadline(false); // 成功或冲突都收起，重新载入后看到最新的
    await refresh();
    return r;
  };

  const isStarted = !!s.writing_deadline;
  const deadlineDate = s.writing_deadline ? new Date(s.writing_deadline) : null;
  const finished = stageIndex(s.status) >= 2; // 文书已完成之后不算超时
  const isOverdue = isStarted && !finished && !!deadlineDate && deadlineDate.getTime() < now;
  const remainMs = deadlineDate ? deadlineDate.getTime() - now : null;
  const remainDays = remainMs != null ? Math.floor(remainMs / 86400000) : null;
  const remainHours = remainMs != null ? Math.floor((remainMs % 86400000) / 3600000) : null;
  const remainMins = remainMs != null ? Math.floor((remainMs % 3600000) / 60000) : null;
  const remainSecs = remainMs != null ? Math.floor((remainMs % 60000) / 1000) : null;

  return (
    <div className={cn("border rounded-lg p-4 space-y-3", isOverdue ? "border-red-200 bg-red-50/60" : isStarted && !finished ? "border-orange-200 bg-orange-50/40" : "border-border")}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 flex-wrap">
          <Timer className={cn("h-4 w-4", isOverdue ? "text-red-500" : isStarted && !finished ? "text-orange-500" : "text-muted-foreground")} />
          <span className="text-xs font-semibold">文书撰写倒计时</span>
          {isOverdue && <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-red-100 text-red-600 text-[10px] font-medium"><AlertTriangle className="h-2.5 w-2.5" />已超时</span>}
          {isStarted && !isOverdue && !finished && <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-600 text-[10px] font-medium"><Clock className="h-2.5 w-2.5" />进行中</span>}
          {isStarted && finished && <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-medium"><Check className="h-2.5 w-2.5" />文书已完成</span>}
        </div>
        {canEdit && (
          <div className="flex items-center gap-1.5">
            {isStarted && <Button variant="outline" size="sm" className="h-6 text-[11px] px-2" onClick={() => { openDeadline(); setEditingDeadline(false); setResetting(true); }}>重置</Button>}
            {!isStarted && <Button size="sm" className="h-6 text-[11px] px-2" onClick={() => void op("start", undefined, "倒计时已启动")}>手动启动</Button>}
          </div>
        )}
      </div>

      {isStarted && deadlineDate && !finished && (
        <div className="space-y-2">
          {isOverdue ? (
            <div className="text-sm font-bold text-red-600">已超过截止时间 {Math.ceil(-remainMs! / 86400000)} 天</div>
          ) : (
            <div className="flex items-baseline gap-1"><span className={cn("font-bold tabular-nums text-orange-600", canEdit ? "text-2xl" : "text-base")}>{remainDays}天 {remainHours}时 {remainMins}分 {remainSecs}秒</span></div>
          )}
          {s.writing_started_at && (() => {
            const total = deadlineDate.getTime() - new Date(s.writing_started_at).getTime();
            const pct = Math.min(100, Math.max(0, ((now - new Date(s.writing_started_at).getTime()) / total) * 100));
            return (
              <div className="space-y-0.5">
                <Progress value={pct} className={cn("h-1.5", isOverdue ? "[&>div]:bg-red-500" : pct > 80 ? "[&>div]:bg-orange-500" : "[&>div]:bg-green-500")} />
                <div className="flex justify-between text-[10px] text-muted-foreground"><span>已用 {Math.round(pct)}%</span><span>剩余 {Math.max(0, 100 - Math.round(pct))}%</span></div>
              </div>
            );
          })()}
        </div>
      )}
      {isStarted && deadlineDate && (
        <div className="flex flex-wrap items-center gap-x-3 text-[11px] text-muted-foreground">
          <span>开始：{s.writing_started_at ? shDate(s.writing_started_at) : "—"}</span>
          <span>截止：{shDate(deadlineDate)} {shTime(deadlineDate)}（北京时间）</span>
        </div>
      )}
      {!isStarted && <p className="text-xs text-muted-foreground">触发条件：顾问老师上传定校名单（申请院校 ≥1 所）+ 上传文书材料后，倒计时自动开始；也可手动启动。</p>}

      {canEdit && (
        <div className="pt-2 border-t space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-muted-foreground">撰写周期：<strong>{s.writing_days ?? 7} 天</strong></span>
            <button onClick={() => { openDays(); setDaysInput(String(s.writing_days ?? 7)); setEditingDays(!editingDays); }} className="text-[11px] text-primary hover:underline flex items-center gap-0.5"><Settings className="h-2.5 w-2.5" />调整天数</button>
          </div>
          {editingDays && (
            <div className="flex items-center gap-2">
              <Input type="number" min={1} max={365} value={daysInput} onChange={(e) => setDaysInput(e.target.value)} className="h-6 text-xs w-20" />
              <Button size="sm" className="h-6 text-xs px-2" onClick={() => void op("days", parseInt(daysInput) || 7, "天数已更新")}>保存</Button>
              <Button variant="outline" size="sm" className="h-6 text-xs px-2" onClick={() => setEditingDays(false)}>取消</Button>
            </div>
          )}
          {isStarted && (
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-muted-foreground">调整截止时间</span>
              <button onClick={() => { openDeadline(); setDeadlineInput(deadlineDate ? `${shDate(deadlineDate)}T${shTime(deadlineDate)}` : ""); setEditingDeadline(!editingDeadline); }} className="text-[11px] text-primary hover:underline flex items-center gap-0.5"><Edit2 className="h-2.5 w-2.5" />修改</button>
            </div>
          )}
          {editingDeadline && (
            <div className="flex items-center gap-2">
              <Input type="datetime-local" aria-label="截止时间（北京时间）" value={deadlineInput} onChange={(e) => setDeadlineInput(e.target.value)} className="h-6 text-xs flex-1" />
              <Button size="sm" className="h-6 text-xs px-2" disabled={!deadlineInput} onClick={() => void op("adjust", deadlineInput, "截止时间已调整")}>保存</Button>
              <Button variant="outline" size="sm" className="h-6 text-xs px-2" onClick={() => setEditingDeadline(false)}>取消</Button>
            </div>
          )}
        </div>
      )}
      {resetting ? <Confirm title="重置文书倒计时？" danger="重置" onClose={() => setResetting(false)} onOk={() => op("reset", undefined, "倒计时已重置")} text={<p>开始时间和截止时间会清空，之后可以手动启动，或在条件满足时自动开始。</p>} /> : null}
    </div>
  );
}

// ── 进展日程（家长进度页显示的就是这里） ──
function TasksTab({ tasks, save, remove, fill, progressUrl, saveStatus }: { saveStatus: (...a: Parameters<Save>) => Promise<SaveStatus>; tasks: Task[]; save: Save; remove: (t: string, id: string, undoable?: boolean) => Promise<void>; fill: () => Promise<void>; progressUrl: string | null }) {
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const today = shDate();
  const [toggling, setToggling] = useState<Set<string>>(new Set());
  const open = tasks.filter((t) => !t.done_at);
  const done = tasks.filter((t) => t.done_at).sort((a, b) => b.done_at!.localeCompare(a.done_at!));
  const [addRequest, setAddRequest] = useState(newId); // 这条新日程的编号：网络重试只入库一条
  const add = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    // 成功，或「第一次其实已加上」（已重新载入能看到）：清空草稿、换新编号，下一条不会撞旧编号；断网等失败保留原编号重试
    if ((await saveStatus("tasks", { title: title.trim(), due: due || null }, undefined, "已添加", addRequest)) !== "fail") { setTitle(""); setDue(""); setAddRequest(newId()); }
    setBusy(false);
  };
  const row = (t: Task) => (
    <div key={t.id} className="group flex items-center gap-3 px-3 py-2 border-b last:border-b-0 hover:bg-accent/20">
      <button type="button" aria-label={t.done_at ? "标为未完成" : "标为完成"} disabled={toggling.has(t.id)} onClick={async () => {
          // 带原完成状态：两人同时勾，只有一人算完成（周报不会多算）；请求中禁用，连点不会误报冲突
          setToggling((x) => new Set(x).add(t.id));
          await save("tasks", { done_at: t.done_at ? null : new Date().toISOString() }, t.id, undefined, undefined, { done_at: t.done_at });
          setToggling((x) => { const n = new Set(x); n.delete(t.id); return n; });
        }}
        className={cn("h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors", t.done_at ? "bg-primary border-primary text-primary-foreground" : "border-input hover:border-primary")}>
        {t.done_at && <Check className="h-3 w-3" />}
      </button>
      <span className={cn("flex-1 text-xs", t.done_at && "text-muted-foreground line-through")}>{t.title}</span>
      {t.done_at ? <span className="text-[11px] text-muted-foreground">{md(shDate(t.done_at))} 完成</span> : (
        <span className="flex items-center gap-1.5">
          {t.due && t.due < today ? <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-red-100 text-red-600 text-[10px] font-medium"><AlertTriangle className="h-2.5 w-2.5" />逾期</span>
            : t.due && t.due <= addDays(today, 3) ? <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-600 text-[10px] font-medium"><Clock className="h-2.5 w-2.5" />快到期</span> : null}
          <DueInput value={t.due} onSave={(due, orig) => save("tasks", { due }, t.id, undefined, undefined, { due: orig })} />
        </span>
      )}
      <button className="p-1 rounded text-muted-foreground opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-destructive/10 hover:text-destructive" aria-label="删除" onClick={() => void remove("tasks", t.id, true)}><Trash2 className="h-3 w-3" /></button>
    </div>
  );
  return (
    <div className="space-y-3 max-w-2xl">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">这里的待办和完成情况会显示在家长进度页上（家长只看得到事项和日期）。</p>
        {progressUrl ? <LinkChip url={progressUrl} /> : null}
      </div>
      <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <Input placeholder="添加一项，如「个人陈述初稿」" readOnly={busy} value={title} onChange={(e) => setTitle(e.target.value)} className="h-7 text-xs flex-1" />
        <Input type="date" aria-label="截止日期" readOnly={busy} value={due} onChange={(e) => setDue(e.target.value)} className="h-7 w-36 text-xs" />
        <Button type="submit" size="sm" className="h-7 text-xs gap-1" disabled={busy || !title.trim()}><Plus className="h-3 w-3" />添加</Button>
      </form>
      <div className="border rounded-lg overflow-hidden">
        <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2"><span className="text-xs font-semibold">待办</span><span className="text-[11px] text-muted-foreground">{open.length} 项</span></div>
        {open.length ? open.map(row) : (
          <div className="px-3 py-7 text-center text-xs text-muted-foreground space-y-2">
            <p>暂无待办</p>
            {!done.length && <Button variant="outline" size="sm" className="h-6 text-xs" disabled={busy} onClick={async () => { setBusy(true); await fill(); setBusy(false); }}>{busy ? "添加中…" : `添加常用日程（${TEMPLATE.length} 项）`}</Button>}
          </div>
        )}
      </div>
      {done.length > 0 && (
        <div className="border rounded-lg overflow-hidden">
          <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2"><span className="text-xs font-semibold">已完成</span><span className="text-[11px] text-muted-foreground">{done.length} 项</span></div>
          {done.map(row)}
        </div>
      )}
    </div>
  );
}

/** 截止日期：本地先改，失焦或回车时才保存（逐位敲日期不会每敲一下就存一次） */
function DueInput({ value, onSave }: { value: string | null; onSave: (due: string | null, orig: string | null) => Promise<unknown> }) {
  const [v, setV] = useState(value ?? "");
  const start = useRef(value); // 开始改的那一刻的日期，保存时作原值核对（期间别人改过就不覆盖）
  const focused = useRef(false);
  const latest = useRef(value); latest.current = value;
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (!focused.current) { setV(value ?? ""); start.current = value; } }, [value]);
  // 只从失焦这一个入口保存；保存后（成功或冲突重新载入）都回到库里的值，不让旧输入留在框里被再次提交
  const commit = async () => {
    if ((v || null) === start.current || (v && !/^\d{4}-\d{2}-\d{2}$/.test(v))) { setV(latest.current ?? ""); start.current = latest.current; return; } // 没改：也回到库里最新的值
    setSaving(true); // 在途时禁用，不让下一次输入被这次的返回抹掉
    try { await onSave(v || null, start.current); } finally { setSaving(false); }
    setV(latest.current ?? ""); start.current = latest.current;
  };
  return <Input type="date" aria-label="截止日期" disabled={saving} value={v} onFocus={() => { focused.current = true; start.current = value; }} onChange={(e) => setV(e.target.value)} onBlur={() => { focused.current = false; commit(); }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} className="h-6 w-32 text-[11px] px-1.5" />;
}

// ── 外接表单链接卡片 ──
function FormLinkCard({ label, icon: Icon, description, kind, token, onMake, onRotate }: {
  label: string; icon: typeof School; description: string; kind: string; token?: string; onMake: (kind: string) => Promise<void>; onRotate: (kind: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const url = token ? linkUrl(kind, token) : null;
  return (
    <div className="border rounded-lg p-3 space-y-2.5 hover:border-primary/30 transition-colors">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="h-7 w-7 rounded-md bg-primary/8 flex items-center justify-center shrink-0"><Icon className="h-3.5 w-3.5 text-primary/70" /></div>
          <div><p className="text-xs font-medium">{label}</p><p className="text-[11px] text-muted-foreground">{description}</p></div>
        </div>
        <Button size="sm" variant={token ? "outline" : "default"} className="h-6 text-[11px] px-2.5 shrink-0" disabled={busy}
          onClick={async () => { if (token) return onRotate(kind); setBusy(true); await onMake(kind); setBusy(false); }}>
          {token ? "重新生成" : "生成链接"}
        </Button>
      </div>
      {url && (
        <div className="flex items-center gap-1.5 bg-muted/50 rounded px-2.5 py-1.5">
          <Link2 className="h-3 w-3 text-muted-foreground shrink-0" />
          <span className="text-[11px] text-muted-foreground flex-1 truncate font-mono">{url}</span>
          <button onClick={() => void copy(url)} className="shrink-0 text-muted-foreground hover:text-primary transition-colors p-0.5" aria-label={`复制${label}链接`}><Copy className="h-3 w-3" /></button>
          <a href={url} target="_blank" rel="noopener noreferrer" className="shrink-0 text-muted-foreground hover:text-primary transition-colors p-0.5" aria-label={`打开${label}`}><ExternalLink className="h-3 w-3" /></a>
        </div>
      )}
    </div>
  );
}
