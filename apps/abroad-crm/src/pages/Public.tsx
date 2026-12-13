// 不登录的公开页：家长进度页（#/p/<token>）和给学生/老师的表单（#/f/<token>）。表单样式照搬原系统；数据只来自 /abroad-api 的白名单字段。
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Check, CheckCircle2, Circle, FileText, FolderOpen, GraduationCap, ListChecks, Plus, RefreshCw, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { FileUploader } from "@/components/FileUploader";
import { cn } from "@/cn";
import { publicApi } from "@/cloudbase";
import { SCHOOL_KEYS, STAGES, addDays, md, schoolFormPayload, shDate, shMidnight, stageIndex, weekStart } from "@/lib";
import { STATUS_CONFIG } from "@/status";
import { newId, openSigned, putFiles, run, toast } from "@/ui";

interface PTask { title: string; due: string | null; done_at: string | null }
interface PApp { id?: string; ver?: string | null; seq?: number; apply_type?: string | null; school: string | null; major: string | null; app_status?: string | null; link?: string | null; academic_req?: string | null; ielts_req?: string | null }
interface PStudent { name: string; current_school?: string | null; major?: string | null; graduation_date?: string | null }
type View =
  | { kind: "progress"; student: { name: string; status: string; touched_at: string }; tasks: PTask[]; applications: PApp[]; today: string }
  | { kind: "school_confirm"; student: PStudent; applications: PApp[] }
  | { kind: "writing_files" | "application_files"; student: PStudent; files: { id: string; name: string; size: number | null; created_at: string; uploaded_by?: string | null }[]; applications: PApp[] };

export function Public({ token }: { token: string }) {
  const [v, setV] = useState<View | null>(null);
  const [version, setVersion] = useState(0); // 每次重新读取都换 key，表单按最新数据重新初始化
  const [error, setError] = useState("");
  // 院校表要重新载入时，把学生刚才没保存上的填写带过去给他核对
  const [carry, setCarry] = useState<Carry | null>(null);
  const load = useCallback(async () => {
    try { setV(await publicApi<View>(`/public?t=${encodeURIComponent(token)}`)); setVersion((n) => n + 1); setError(""); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (v) document.title = `${v.student.name} · ${v.kind === "progress" ? "留学进度" : "菁仕留学"}`; }, [v]);

  if (error) {
    const invalid = /链接无效/.test(error);
    return (
      <Centered>
        <div className="text-center space-y-3">
          <div className="h-16 w-16 rounded-full bg-destructive/10 flex items-center justify-center mx-auto"><span className="text-2xl">⚠️</span></div>
          <h2 className="text-lg font-semibold">{invalid ? "链接无效或已过期" : "暂时打不开"}</h2>
          <p className="text-sm text-muted-foreground">{invalid ? "请联系您的顾问老师获取新的链接" : error}</p>
          {!invalid && <Button variant="outline" size="sm" className="gap-1.5" onClick={() => { setError(""); void load(); }}><RefreshCw className="h-3.5 w-3.5" />重试</Button>}
        </div>
      </Centered>
    );
  }
  if (!v) return <Centered><div className="w-full max-w-2xl space-y-4"><Skeleton className="h-10 w-64" /><Skeleton className="h-48 w-full" /></div></Centered>;
  if (v.kind === "progress") return <ProgressPage v={v} />;
  if (v.kind === "school_confirm") return <SchoolConfirmForm key={version} token={token} v={v} carry={carry} reloadWith={(c) => { setCarry(c); void load(); }} />;
  return <FilesForm token={token} v={v} reload={load} />;
}

const Centered = ({ children }: { children: ReactNode }) => <div className="min-h-screen bg-background flex items-center justify-center p-4">{children}</div>;

function Header({ icon: Icon, title, children }: { icon: typeof FileText; title: string; children?: ReactNode }) {
  return (
    <div className="text-center space-y-2">
      <div className="inline-flex items-center justify-center h-12 w-12 rounded-full bg-primary/10 mb-2"><Icon className="h-6 w-6 text-primary" /></div>
      <h1 className="text-2xl font-bold">{title}</h1>
      {children ? <p className="text-sm text-muted-foreground">{children}</p> : null}
    </div>
  );
}

// ── 家长进度页 ──
function ProgressPage({ v }: { v: Extract<View, { kind: "progress" }> }) {
  const i = stageIndex(v.student.status);
  const monday = weekStart(shMidnight(v.today));
  const sunday = addDays(monday, 6);
  const done = v.tasks.filter((t) => t.done_at).sort((a, b) => b.done_at!.localeCompare(a.done_at!));
  const thisWeek = done.filter((t) => shDate(t.done_at!) >= monday && shDate(t.done_at!) <= sunday);
  const earlier = done.filter((t) => shDate(t.done_at!) < monday);
  const next = v.tasks.filter((t) => !t.done_at);
  const schools = v.applications.filter((a) => a.school || a.major); // 只填了专业的志愿也显示
  const [weekAll, setWeekAll] = useState(false);
  const [all, setAll] = useState(false);
  const cfg = STATUS_CONFIG[STAGES[i].key];
  const card = "bg-card border rounded-xl p-5 space-y-3";
  const title = (t: string, n?: number, extra?: ReactNode) => <div className="flex items-center gap-2"><h2 className="font-semibold text-sm">{t}</h2>{n !== undefined && <span className="text-[11px] text-muted-foreground bg-muted rounded px-1.5">{n}</span>}{extra}</div>;
  const item = (t: PTask, k: number, ok: boolean, dim = false) => (
    <li key={k} className={cn("flex items-center gap-2.5 text-sm py-1", dim && "text-muted-foreground")}>
      {ok ? <CheckCircle2 className="h-4 w-4 text-primary shrink-0" aria-label="已完成" /> : <Circle className="h-4 w-4 text-muted-foreground/50 shrink-0" aria-label="待完成" />}
      <span className="flex-1">{t.title}</span>
      {!ok && t.due && t.due < v.today ? <span className="text-[11px] font-medium text-orange-600">逾期</span> : null}
      <span className="text-xs text-muted-foreground">{ok ? md(shDate(t.done_at!)) : t.due ? md(t.due) : "待定"}</span>
    </li>
  );
  return (
    <div className="min-h-screen bg-background py-8 px-4">
      <div className="max-w-2xl mx-auto space-y-5">
        <Header icon={GraduationCap} title={v.student.name}>留学申请进度</Header>

        <div className={card}>
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-sm">当前阶段</h2>
            <span className="status-pill" style={{ fontSize: 12 }}><span className="inline-block rounded-full" style={{ width: 6, height: 6, backgroundColor: cfg.color }} />{cfg.label} · 第 {i + 1}/{STAGES.length} 步</span>
          </div>
          <ol className="grid grid-cols-7 gap-1" aria-label="申请阶段">{/* 手机上各步只留进度条（当前阶段名已写在右上角），避免「文书已完／成」这样断行 */}
            {STAGES.map((s, k) => (
              <li key={s.key} className="space-y-1.5">
                <div className={cn("h-1.5 rounded-full", k <= i ? "bg-primary" : "bg-muted")} />
                <p className={cn("hidden sm:block text-[10px] leading-tight text-center", k === i ? "font-semibold text-foreground" : k < i ? "text-muted-foreground" : "text-muted-foreground/60")}>{s.label}</p>
              </li>
            ))}
          </ol>
        </div>

        <div className={card}>
          {title("本周完成", thisWeek.length, <span className="ml-auto text-xs text-muted-foreground">{md(monday)} – {md(sunday)}</span>)}
          {thisWeek.length ? <ul>{(weekAll ? thisWeek : thisWeek.slice(0, 3)).map((t, k) => item(t, k, true))}</ul> : <p className="text-sm text-muted-foreground">本周还没有完成的事项</p>}
          {thisWeek.length > 3 && !weekAll ? <button type="button" className="text-xs text-primary hover:underline" onClick={() => setWeekAll(true)}>再看 {thisWeek.length - 3} 项</button> : null}
        </div>

        <div className={card}>
          {title("接下来", next.length)}
          {next.length ? <ul>{next.map((t, k) => item(t, k, false))}</ul> : <p className="text-sm text-muted-foreground">暂时没有待办，老师安排后会显示在这里</p>}
        </div>

        {schools.length ? (
          <div className={card}>
            {title("申请院校", schools.length)}
            <div className="space-y-1.5">
              {schools.map((a, k) => (
                <div key={k} className="flex items-center gap-2 text-sm">
                  <span className="text-muted-foreground w-6 text-center">{k + 1}.</span>
                  <span className="font-medium">{a.school || "学校待定"}</span>
                  {a.major && <span className="text-muted-foreground">· {a.major}</span>}
                  {a.app_status && <span className="ml-auto text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{a.app_status}</span>}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {earlier.length ? (
          <div className={card}>
            {title("之前完成", earlier.length)}
            <ul>{(all ? earlier : earlier.slice(0, 5)).map((t, k) => item(t, k, true, true))}</ul>
            {earlier.length > 5 && !all ? <button type="button" className="text-xs text-primary hover:underline" onClick={() => setAll(true)}>查看全部</button> : null}
          </div>
        ) : null}

        <p className="text-xs text-center text-muted-foreground"><ListChecks className="inline h-3 w-3 mr-1" />更新于 {md(shDate(v.student.touched_at))} · 有疑问请联系您的顾问老师</p>
      </div>
    </div>
  );
}

// ── 院校及专业确认表 ──
const EMPTY_APP: PApp = { apply_type: "", school: "", major: "", link: "", academic_req: "", ielts_req: "" };
type Basic = { current_school: string; major: string; graduation_date: string };
type Carry = { basic: Basic; apps: PApp[] };

function SchoolConfirmForm({ token, v, carry, reloadWith }: { token: string; v: Extract<View, { kind: "school_confirm" }>; carry: Carry | null; reloadWith: (c: Carry | null) => void }) {
  const origBasic: Basic = { current_school: v.student.current_school ?? "", major: v.student.major ?? "", graduation_date: v.student.graduation_date ?? "" };
  const [basic, setBasic] = useState<Basic>(origBasic);
  const [stale, setStale] = useState(""); // 需要重新载入的原因（上次其实已保存 / 老师也改了同一处）
  const [showCarry, setShowCarry] = useState(!!carry);
  const [apps, setApps] = useState<PApp[]>(v.applications.length ? v.applications : [{ ...EMPTY_APP }]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  // 这张表这一次的提交编号：断网后重发也带同一个，服务端只生效一次；「再改一下」会重新读取并换新编号
  const [requestId] = useState(newId);
  if (sent) {
    return (
      <Centered>
        <div className="text-center space-y-4 max-w-sm">
          <div className="h-16 w-16 rounded-full bg-primary/10 flex items-center justify-center mx-auto"><CheckCircle2 className="h-8 w-8 text-primary" /></div>
          <h2 className="text-xl font-bold">提交成功！</h2>
          <p className="text-sm text-muted-foreground">您的院校及专业确认信息已成功提交，顾问老师将尽快跟进。</p>
          <Button variant="outline" size="sm" onClick={() => reloadWith(null)}>再改一下</Button>
        </div>
      </Centered>
    );
  }
  const setApp = (k: number, key: keyof PApp, val: string) => setApps(apps.map((a, j) => (j === k ? { ...a, [key]: val } : a)));
  const submit = async () => {
    if (busy) return;
    if (!apps.some((a) => a.school?.trim() || a.major?.trim())) return toast("请至少填写一所院校");
    setBusy(true);
    const { applications: outgoing, removed } = schoolFormPayload(v.applications, apps);
    try {
      await publicApi("/school-confirm", {
        t: token, student: basic, orig: origBasic, // 带上打开时的原值：服务端只写学生改过的字段，不覆盖老师期间的修改
        applications: outgoing, removed, // 按 id 认回原志愿；老师期间新加的志愿不在 removed 里，不会被删
        requestId,
      });
      setSent(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/请重新载入/.test(msg)) setStale(msg); else toast(msg);
    }
    setBusy(false);
  };
  const box = "bg-card border rounded-xl p-5 space-y-4";
  return (
    <div className="min-h-screen bg-background py-8 px-4">
      <div className="max-w-3xl mx-auto space-y-6">
        <Header icon={GraduationCap} title="院校及专业确认表">请填写您的基本信息及申请院校列表，完成后点击提交</Header>
        {stale ? (
          <div className="sticky top-2 z-10 rounded-xl border border-orange-200 bg-orange-50 p-4 space-y-2 text-sm text-orange-800">
            <p className="font-medium">⚠ {stale}</p>
            <p className="text-xs">点下面的按钮看已经保存的版本；你刚才的填写会列在表单上方，方便对照重新填。</p>
            <Button size="sm" onClick={() => reloadWith({ basic, apps })}>重新载入已保存的版本</Button>
          </div>
        ) : null}
        {carry && showCarry ? (
          <div className="rounded-xl border bg-muted/40 p-4 space-y-2 text-sm">
            <div className="flex items-center justify-between"><p className="font-medium">你刚才的填写（没有保存上，下面表单是已保存的版本）</p><button type="button" className="text-xs text-muted-foreground hover:underline" onClick={() => setShowCarry(false)}>收起</button></div>
            <p className="text-xs text-muted-foreground">在读学校：{carry.basic.current_school || "—"} · 专业：{carry.basic.major || "—"} · 毕业时间：{carry.basic.graduation_date || "—"}</p>
            <ol className="text-xs text-muted-foreground list-decimal pl-5 space-y-0.5">
              {carry.apps.filter((a) => a.school || a.major).map((a, k) => <li key={k}>{SCHOOL_KEYS.map((key) => a[key]).filter(Boolean).join(" · ")}</li>)}
            </ol>
          </div>
        ) : null}
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          {/* 提交中整张表锁住，回包后不会丢掉提交途中填的内容 */}
          <fieldset disabled={busy} className="space-y-6 min-w-0">
          <div className={box}>
            <h2 className="font-semibold text-sm text-muted-foreground uppercase tracking-wide">基本信息</h2>
            <div className="grid grid-cols-2 gap-4">
              <div className="col-span-2 sm:col-span-1 space-y-1.5"><Label>姓名</Label><Input value={v.student.name} disabled /></div>
              <div className="col-span-2 sm:col-span-1 space-y-1.5"><Label>在读/毕业学校</Label><Input value={basic.current_school} onChange={(e) => setBasic({ ...basic, current_school: e.target.value })} placeholder="学校名称" /></div>
              <div className="col-span-2 sm:col-span-1 space-y-1.5"><Label>专业</Label><Input value={basic.major} onChange={(e) => setBasic({ ...basic, major: e.target.value })} placeholder="在读专业" /></div>
              <div className="col-span-2 sm:col-span-1 space-y-1.5"><Label>毕业时间</Label><Input value={basic.graduation_date} onChange={(e) => setBasic({ ...basic, graduation_date: e.target.value })} placeholder="如：2025年6月" /></div>
            </div>
          </div>

          <div className={box}>
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-sm text-muted-foreground uppercase tracking-wide">申请院校列表（共 {apps.length} 所）</h2>
              {apps.filter((a) => !a.id).length < 20 && <Button type="button" size="sm" variant="outline" className="gap-1.5" onClick={() => setApps([...apps, { ...EMPTY_APP }])}><Plus className="h-3.5 w-3.5" />添加院校</Button>}
            </div>
            <div className="space-y-4">
              {apps.map((a, index) => (
                <div key={a.id ?? `new-${index}`} className="border rounded-lg p-4 space-y-3 bg-muted/10">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-primary">第 {index + 1} 志愿</span>
                    {apps.length > 1 && <Button type="button" variant="ghost" size="icon" className="h-6 w-6 text-destructive hover:text-destructive" aria-label={`移除第 ${index + 1} 志愿`} onClick={() => setApps(apps.filter((_, j) => j !== index))}><Trash2 className="h-3.5 w-3.5" /></Button>}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1"><Label className="text-xs">申请类型</Label><Input value={a.apply_type ?? ""} onChange={(e) => setApp(index, "apply_type", e.target.value)} placeholder="冲/稳/保" className="h-8 text-sm" /></div>
                    <div className="space-y-1"><Label className="text-xs">学校名称（标准）</Label><Input value={a.school ?? ""} onChange={(e) => setApp(index, "school", e.target.value)} placeholder="学校全称" className="h-8 text-sm" /></div>
                    <div className="space-y-1"><Label className="text-xs">申请专业</Label><Input value={a.major ?? ""} onChange={(e) => setApp(index, "major", e.target.value)} placeholder="专业名称" className="h-8 text-sm" /></div>
                    <div className="space-y-1"><Label className="text-xs">专业链接</Label><Input value={a.link ?? ""} inputMode="url" onChange={(e) => setApp(index, "link", e.target.value)} placeholder="https://…" className="h-8 text-sm" /></div>
                    <div className="col-span-2 space-y-1"><Label className="text-xs">专业学术要求</Label><Textarea value={a.academic_req ?? ""} onChange={(e) => setApp(index, "academic_req", e.target.value)} placeholder="如：GPA 3.0以上，本科相关专业背景…" className="text-sm resize-none" rows={2} /></div>
                    <div className="space-y-1"><Label className="text-xs">专业雅思要求</Label><Input value={a.ielts_req ?? ""} onChange={(e) => setApp(index, "ielts_req", e.target.value)} placeholder="如：6.5（单科不低于6.0）" className="h-8 text-sm" /></div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <Button type="submit" className="w-full h-11" disabled={busy || !!stale}>{busy ? "提交中…" : stale ? "请先重新载入" : "确认提交"}</Button>
          <p className="text-xs text-center text-muted-foreground">提交后信息将自动同步至您的申请档案，如需修改可以再次打开这个链接</p>
          </fieldset>
        </form>
      </div>
    </div>
  );
}

// ── 文书材料汇总表 / 申请材料汇总表 ──
function FilesForm({ token, v, reload }: { token: string; v: Extract<View, { kind: "writing_files" | "application_files" }>; reload: () => Promise<void> }) {
  const writing = v.kind === "writing_files";
  const s = v.student;
  const upload = async (list: File[]) => {
    await run(async () => {
      const { uploads } = await publicApi<{ uploads: { path: string; url: string }[] }>("/sign-upload", { t: token, files: list.map((f) => ({ name: f.name })) });
      const { ok, failed } = await putFiles(list, uploads);
      if (ok.length) await publicApi("/add-files", { t: token, files: ok });
      if (failed.length) throw new Error(`${ok.length ? `已上传 ${ok.length} 个；` : ""}${failed.join("、")} 没传上去，请重试`);
    }, `成功上传 ${list.length} 个文件`);
    await reload();
  };
  return (
    <div className="min-h-screen bg-background py-8 px-4">
      <div className="max-w-2xl mx-auto space-y-6">
        <Header icon={writing ? FileText : FolderOpen} title={writing ? "文书材料汇总表" : "申请材料汇总表"}>
          学生：<span className="font-medium text-foreground">{s.name}</span>{s.current_school && <span>｜{s.current_school}</span>}
        </Header>

        <div className="bg-card border rounded-xl p-4">
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div><span className="text-muted-foreground">姓名：</span><span className="font-medium">{s.name}</span></div>
            <div><span className="text-muted-foreground">在读学校：</span><span className="font-medium">{s.current_school || "—"}</span></div>
            <div><span className="text-muted-foreground">专业：</span><span className="font-medium">{s.major || "—"}</span></div>
            <div><span className="text-muted-foreground">毕业时间：</span><span className="font-medium">{s.graduation_date || "—"}</span></div>
          </div>
        </div>

        {!writing && v.applications.length > 0 && (
          <div className="bg-card border rounded-xl p-4 space-y-2">
            <h3 className="text-sm font-medium">申请院校列表</h3>
            <div className="space-y-1.5">
              {v.applications.map((app, k) => (
                <div key={app.id ?? k} className="flex items-center gap-2 text-sm">
                  <span className="text-muted-foreground w-6 text-center">{app.seq ?? k + 1}.</span>
                  <span className="font-medium">{app.school || "—"}</span>
                  {app.major && <span className="text-muted-foreground">· {app.major}</span>}
                  {app.apply_type && <span className="ml-auto text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{app.apply_type}</span>}
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="bg-card border rounded-xl p-5 space-y-4">
          <div>
            <h2 className="font-semibold">{writing ? "文书材料文件" : "申请材料文件"}</h2>
            <p className="text-xs text-muted-foreground mt-1">{writing ? "请上传文书相关材料，支持 PDF、Word、图片等格式，可上传多个文件" : "请上传申请所需的各类材料，包括成绩单、推荐信、个人陈述等，支持多文件上传"}</p>
          </div>
          <FileUploader files={v.files} label={writing ? "上传文书材料" : "上传申请材料"} accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.zip,.rar"
            onUpload={upload} onOpen={(id) => void openSigned(() => publicApi<{ url: string }>(`/download?t=${encodeURIComponent(token)}&id=${id}`))} />
        </div>
        <p className="text-xs text-center text-muted-foreground"><Check className="inline h-3 w-3 mr-1" />文件上传后将自动保存，顾问老师可在后台查看和下载；需要删除请联系顾问老师</p>
      </div>
    </div>
  );
}
