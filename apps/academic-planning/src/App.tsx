import { useEffect, useState, useSyncExternalStore } from "react";

import { auth, callApi, completeFeishuLogin, signedInUid, startFeishuLogin } from "./cloudbase";
import { days } from "./lib";
import { applyHash, go, home, viewAs } from "./nav";
import { NewMenu, Overlay, RoleList, setSignOut } from "./overlay";
import { Members, NewStudent, StudentPage, Students, Team, Todo } from "./pages";
import { Ava, Ic, SAva, Toast } from "./ui";
import {
  data, getVersion, isAdmin, isPlanner, isSuper, loadAll, memberOf, openLeaves, refreshIfStale, render, roleName, self, setSelf, st, stu, subscribe, overdue,
} from "./store";
import type { Member } from "./store";

type Phase = { k: "checking" } | { k: "login"; error?: string | null } | { k: "pending"; member: Member } | { k: "error"; error: string } | { k: "ready" };

export function App() {
  const [phase, setPhase] = useState<Phase>({ k: "checking" });
  useSyncExternalStore(subscribe, getVersion);

  useEffect(() => {
    void (async () => {
      const error = await completeFeishuLogin();
      const uid = await signedInUid();
      if (!uid) return setPhase({ k: "login", error });
      try {
        // join：已开通直接返回；第一次来就登记成待开通，并飞书通知超级管理员
        const { member } = await callApi<{ member: Member }>({ action: "join" });
        if (!member?.active || !member.role) return setPhase({ k: "pending", member });
        setSelf(uid);
        await loadAll();
        applyHash();
        setPhase({ k: "ready" });
      } catch (cause) {
        setPhase({ k: "error", error: cause instanceof Error ? cause.message : String(cause) });
      }
    })();
  }, []);

  useEffect(() => {
    if (phase.k !== "ready") return;
    const onPop = () => applyHash();
    const onVis = () => { if (document.visibilityState === "visible") void refreshIfStale(); };
    // 点外面关掉弹出层（学生选择器、下拉菜单）
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (st.pop && !el.closest(".pick,.cal-pop")) { st.pop = null; render(); }
      if (st.menu && !el.closest(".popover,[data-menu]")) { st.menu = null; render(); }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (st.pop || st.menu) { st.pop = st.menu = null; render(); } else if (st.detail || st.modal) go({});
    };
    window.addEventListener("popstate", onPop);
    document.addEventListener("visibilitychange", onVis);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("visibilitychange", onVis);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [phase.k]);

  const signOut = async () => {
    await auth.signOut();
    setPhase({ k: "login" });
  };
  setSignOut(() => void signOut());

  if (phase.k === "checking") return <p className="gate-wait">正在打开…</p>;
  if (phase.k === "login") return <Gate title="菁仕规划" error={phase.error}><button type="button" className="btn" style={{ width: "100%" }} onClick={startFeishuLogin}>用飞书登录</button></Gate>;
  if (phase.k === "pending") return <Gate title="等管理员开通">
    <p className="muted" style={{ margin: 0 }}>{phase.member.name}，{phase.member.active ? "请联系管理员开通，" : "你的申请已经发给管理员，"}开通后刷新这个页面就能用。</p>
    <button type="button" className="btn outline" style={{ width: "100%" }} onClick={() => location.reload()}>刷新</button>
    <button type="button" className="btn ghost" style={{ width: "100%" }} onClick={() => void signOut()}>换个账号</button>
  </Gate>;
  if (phase.k === "error") return <Gate title="打不开" error={phase.error}><button type="button" className="btn" style={{ width: "100%" }} onClick={() => location.reload()}>重试</button></Gate>;
  return <Shell onSignOut={() => void signOut()} />;
}

function Gate({ title, error, children }: { title: string; error?: string | null; children: React.ReactNode }) {
  return (
    <main className="gate">
      <div className="card gate-card">
        <div className="row" style={{ gap: 12 }}><span className="logo">规</span><div><b>{title}</b>{title === "菁仕规划" ? null : <div className="muted" style={{ fontSize: 13 }}>菁仕规划</div>}</div></div>
        {error ? <p className="gate-err">{error}</p> : null}
        {children}
      </div>
    </main>
  );
}

function Shell({ onSignOut }: { onSignOut: () => void }) {
  const s = st.page === "student" ? stu(st.sid) : undefined;
  const page = { todo: Todo, team: Team, students: Students, student: StudentPage, new: NewStudent, members: Members }[st.page];
  const title = s ? s.name : { todo: "我的待办", team: "团队待办", students: "学生", new: "新建学生", members: "老师和权限", student: "学生" }[st.page];
  const h = home();
  const v = memberOf(st.me);
  const mine = openLeaves().filter((t) => t.owner === st.me && t.due && days(t.due) <= 0).length;
  const pending = data.members.filter((m) => !m.role && !m.active).length;
  const quick = isPlanner() ? data.students.filter((x) => x.planner_id === st.me) : [];
  const Page = page;
  const sub = s || st.page === "new";
  return (
    <>
      <div id="app">
        <div className="app">
          <nav className="sidebar">
            <div className="sb-h"><div className="sb-btn lg"><span className="logo">规</span><span className="tx"><b>菁仕规划</b></span></div></div>
            <div className="sb-c">
              <div className="sb-group">
                <button type="button" className={`sb-btn ${st.page === h ? "on" : ""}`} onClick={() => go({ page: h })}><Ic n={isAdmin() ? "team" : "inbox"} />{isAdmin() ? "团队待办" : "我的待办"}{mine ? <span className="cnt red">{mine}</span> : null}</button>
                <button type="button" className={`sb-btn ${st.page === "students" || st.page === "new" || (s && !quick.includes(s)) ? "on" : ""}`} onClick={() => go({ page: "students" })}><Ic n="users" />学生<span className="cnt">{data.students.length}</span></button>
                {isSuper() ? <button type="button" className={`sb-btn ${st.page === "members" ? "on" : ""}`} onClick={() => go({ page: "members" })}><Ic n="shield" />老师和权限{pending ? <span className="cnt red">{pending}</span> : null}</button> : null}
              </div>
              {quick.length ? (
                <div className="sb-group"><div className="sb-label">我负责的学生</div>
                  {quick.map((x) => {
                    const o = openLeaves().filter((t) => t.student_id === x.id && overdue(t)).length;
                    return <button type="button" key={x.id} className={`sb-btn ${s === x ? "on" : ""}`} onClick={() => go({ page: "student", sid: x.id, stab: "tasks", owner: "" })}><SAva s={x} cls="xs" />{x.name}{o ? <span className="cnt red">{o}</span> : null}</button>;
                  })}
                </div>
              ) : null}
            </div>
            <div className="sb-f">
              {st.menu === "role" ? <div className="popover dd"><RoleList onSignOut={onSignOut} /></div> : null}
              <button type="button" className="sb-btn lg" data-menu="" onClick={() => { st.menu = st.menu === "role" ? null : "role"; render(); }}>
                <Ava o={self} cls="sq" /><span className="tx"><b>{memberOf(self)?.name}</b><span>{roleName(memberOf(self))}</span></span><Ic n="chevs" />
              </button>
            </div>
          </nav>
          <div className="inset">
            {st.me !== self ? (
              <div className="viewas"><Ava o={st.me} cls="xs" />正在以 {v?.name} 的身份查看<span className="grow" /><button type="button" className="btn outline sm" onClick={() => viewAs(self)}>回到自己</button></div>
            ) : null}
            <header className="header">
              <div className="bc">{sub ? <><button type="button" onClick={() => go({ page: "students" })}>学生</button><Ic n="chev" /><b>{title}</b></> : <b>{title}</b>}</div>
              <div className="hdr-r">
                <button type="button" className="btn sm" data-menu="" onClick={() => { st.menu = st.menu === "new" ? null : "new"; render(); }}><Ic n="plus" />新建</button>
                {st.menu === "new" ? <div className="popover dd"><NewMenu /></div> : null}
              </div>
            </header>
            <div className="mtop">
              {sub ? <button type="button" className="btn ghost icon sm back" aria-label="返回" onClick={() => go({ page: "students" })}><Ic n="back" /></button> : null}
              <h1>{title}</h1>
              <button type="button" className="btn ghost icon" aria-label="我" onClick={() => { st.modal = { type: "role", _k: Date.now() }; st.anim = true; render(); }}><Ava o={self} cls="sm" /></button>
            </div>
            <section className="main"><Page /></section>
          </div>
        </div>
        <nav className="tabbar">
          <button type="button" className={st.page === h ? "on" : ""} onClick={() => go({ page: h })}><Ic n={isAdmin() ? "team" : "inbox"} />{isAdmin() ? "团队" : "待办"}{mine ? <span className="dotn">{mine}</span> : null}</button>
          <button type="button" aria-label="新建" onClick={() => { st.modal = { type: "actions", _k: Date.now() }; st.anim = true; render(); }}><span className="plus"><Ic n="plus" /></span></button>
          <button type="button" className={["students", "student", "new"].includes(st.page) ? "on" : ""} onClick={() => go({ page: "students" })}><Ic n="users" />学生</button>
        </nav>
      </div>
      <div id="ovl"><Overlay /></div>
      <Toast />
    </>
  );
}
