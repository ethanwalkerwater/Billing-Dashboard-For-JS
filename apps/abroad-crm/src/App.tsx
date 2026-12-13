import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown, GraduationCap, LayoutDashboard, LogIn, LogOut, Send, ShieldCheck, UserCog, Users, Wallet } from "lucide-react";

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/cn";
import { auth, callApi, completeFeishuLogin, signedInUid, startFeishuLogin } from "./cloudbase";
import { Digest, Members } from "./pages/Admin";
import Dashboard from "./pages/Dashboard";
import { Ledger } from "./pages/Ledger";
import { Public } from "./pages/Public";
import StudentDetail from "./pages/StudentDetail";
import type { Member, StudentRow } from "./types";
import { Toaster } from "./ui";

// 地址：#/（学生）、#/s/<id>/<tab>、#/ledger、#/digest、#/members；公开页 #/p/<token>（家长进度）、#/f/<token>（表单）
export const go = (hash: string) => { if (location.hash !== hash) location.hash = hash; };
function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash.replace(/^#\/?/, "").split("/");
}

type Phase = { k: "checking" } | { k: "login"; error?: string | null } | { k: "pending"; member: Member } | { k: "error"; error: string } | { k: "ready"; me: Member };

export function App() {
  const route = useHash();
  if (route[0] === "p" || route[0] === "f") return <><Public key={route[1]} token={route[1] ?? ""} /><Toaster /></>;
  return <><Staff route={route} /><Toaster /></>;
}

function Staff({ route }: { route: string[] }) {
  const [phase, setPhase] = useState<Phase>({ k: "checking" });
  const [students, setStudents] = useState<StudentRow[] | null>(null);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    void (async () => {
      const error = await completeFeishuLogin();
      try {
        if (!(await signedInUid())) return setPhase({ k: "login", error }); // 读登录状态出错也进下面的错误页，不会停在骨架屏
        // join：已开通直接返回；第一次来登记成待开通，并飞书通知管理员
        const { member } = await callApi<{ member: Member }>({ action: "join" });
        setPhase(member?.active && member.role ? { k: "ready", me: member } : { k: "pending", member });
      } catch (cause) {
        setPhase({ k: "error", error: cause instanceof Error ? cause.message : String(cause) });
      }
    })();
  }, []);

  const reload = useCallback(async () => {
    try { setStudents((await callApi<{ students: StudentRow[] }>({ action: "overview" })).students); setLoadError(""); } catch (e) { setLoadError(e instanceof Error ? e.message : String(e)); throw e; }
  }, []);
  useEffect(() => { if (phase.k === "ready") reload().catch(() => undefined); }, [phase.k, reload]);

  const signOut = async () => { await auth.signOut(); setPhase({ k: "login" }); };

  if (phase.k === "checking") return <LayoutSkeleton />;
  if (phase.k === "login") return <Gate error={phase.error}><Button className="w-full gap-2" onClick={startFeishuLogin}><LogIn className="h-4 w-4" />用飞书登录</Button></Gate>;
  if (phase.k === "pending") return <Gate title="等管理员开通">
    <p className="text-xs text-muted-foreground">{phase.member.name}，申请已发给管理员，开通后刷新即可使用。</p>
    <div className="flex gap-2"><Button size="sm" variant="outline" className="flex-1" onClick={() => location.reload()}>刷新</Button><Button size="sm" variant="ghost" className="flex-1" onClick={() => void signOut()}>换个账号</Button></div>
  </Gate>;
  if (phase.k === "error") return <Gate title="打不开" error={phase.error}>
    <div className="flex gap-2"><Button size="sm" className="flex-1" onClick={() => location.reload()}>重试</Button><Button size="sm" variant="ghost" className="flex-1" onClick={() => void signOut()}>换个账号</Button></div>
  </Gate>;

  const me = phase.me;
  const admin = me.role === "admin";
  const [page, id, tab] = route;
  const view = page === "s" && id ? "student" : admin && (page === "ledger" || page === "digest" || page === "members") ? page : "students";

  return (
    <div className="flex h-screen overflow-hidden bg-background">
      <Sidebar me={me} view={view} onSignOut={() => void signOut()} />
      <main className="flex-1 overflow-auto">
        {view === "students" ? <Dashboard me={me} students={students} error={loadError} reload={reload} /> : null}
        {view === "student" ? <StudentDetail key={id} me={me} id={id!} tab={tab} onChanged={reload} /> : null}
        {view === "ledger" ? <Ledger students={students ?? []} onChanged={reload} /> : null}
        {view === "digest" ? <Digest /> : null}
        {view === "members" ? <Members me={me} /> : null}
      </main>
    </div>
  );
}

/** 原系统的深色侧栏（220px）：工作台两项照旧，管理员另有「管理」一组 */
function Sidebar({ me, view, onSignOut }: { me: Member; view: string; onSignOut: () => void }) {
  const admin = me.role === "admin";
  const item = (icon: typeof Users, label: string, hash: string, active: boolean) => {
    const Icon = icon;
    return (
      <button key={label} type="button" onClick={() => go(hash)}
        className={cn("w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-[13px] transition-colors duration-100",
          active ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium" : "text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground")}>
        <Icon className={cn("h-3.5 w-3.5 shrink-0", active ? "text-sidebar-primary" : "opacity-60")} />{label}
      </button>
    );
  };
  const onStudents = view === "students" || view === "student";
  return (
    <aside className="flex flex-col shrink-0 border-r border-sidebar-border" style={{ width: 220, background: "var(--sidebar)", color: "var(--sidebar-foreground)" }}>
      <div className="flex items-center gap-2.5 px-4 h-12 border-b border-sidebar-border shrink-0">
        <div className="h-6 w-6 rounded-md bg-sidebar-primary/20 flex items-center justify-center shrink-0"><GraduationCap className="h-3.5 w-3.5 text-sidebar-primary" /></div>
        <span className="text-sm font-semibold text-sidebar-foreground truncate">留学申请管理</span>
      </div>
      <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-0.5">
        <p className="px-2 mb-1 text-[10px] font-semibold uppercase tracking-widest text-sidebar-foreground/40">工作台</p>
        {item(LayoutDashboard, "学生中控台", "#/", onStudents)}
        {item(Users, "全部学生", "#/", onStudents)}
        {admin ? <>
          <p className="px-2 mt-4 mb-1 text-[10px] font-semibold uppercase tracking-widest text-sidebar-foreground/40">管理</p>
          {item(Wallet, "收款账本", "#/ledger", view === "ledger")}
          {item(Send, "飞书周报", "#/digest", view === "digest")}
          {item(UserCog, "成员", "#/members", view === "members")}
        </> : null}
      </nav>
      <div className="px-2 py-3 border-t border-sidebar-border shrink-0">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md hover:bg-sidebar-accent/60 transition-colors">
              <div className="h-6 w-6 rounded-full bg-sidebar-primary/30 flex items-center justify-center text-[11px] font-bold text-sidebar-primary shrink-0">{me.name.charAt(0)}</div>
              <div className="flex-1 min-w-0 text-left">
                <p className="text-[12px] font-medium text-sidebar-foreground truncate leading-none">{me.name}</p>
                <p className="text-[10px] text-sidebar-foreground/40 mt-0.5 flex items-center gap-1">{admin && <ShieldCheck className="h-2.5 w-2.5 text-sidebar-primary" />}{admin ? "管理员" : "普通用户"}</p>
              </div>
              <ChevronDown className="h-3 w-3 text-sidebar-foreground/40 shrink-0" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-44 mb-1">
            <DropdownMenuItem onClick={onSignOut} className="text-destructive focus:text-destructive cursor-pointer text-xs"><LogOut className="mr-2 h-3.5 w-3.5" />退出登录</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </aside>
  );
}

function LayoutSkeleton() {
  return (
    <div className="flex h-screen bg-background">
      <div className="shrink-0" style={{ width: 220, background: "var(--sidebar)" }} />
      <div className="flex-1 p-6 space-y-3"><Skeleton className="h-5 w-40" /><Skeleton className="h-8 w-full" /><Skeleton className="h-64 w-full" /></div>
    </div>
  );
}

function Gate({ title, error, children }: { title?: string; error?: string | null; children: ReactNode }) {
  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-card border rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center"><GraduationCap className="h-4.5 w-4.5 text-primary" /></div>
          <div><p className="text-sm font-semibold">{title ?? "留学申请管理"}</p><p className="text-[11px] text-muted-foreground">菁仕教育 · 飞书登录</p></div>
        </div>
        {error ? <p className="rounded-md border border-orange-200 bg-orange-50 px-3 py-2 text-xs text-orange-700">{error}</p> : null}
        {children}
      </div>
    </div>
  );
}
