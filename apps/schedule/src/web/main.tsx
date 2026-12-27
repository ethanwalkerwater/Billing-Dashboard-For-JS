import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { call, forget, setTransport } from "./client";
import type { Me } from "./client";
import { applyMotion } from "./motion";
import { Skeleton, Toasts } from "./ui";
import { StaffApp } from "./staff/StaffApp";
import { MeApp } from "./me/MeApp";
import logo from "./logo-blue.svg";
import "./styles.css";

const DEMO = import.meta.env.MODE === "demo";
const KEY = "schedule-token";
const token = { get: () => localStorage.getItem(KEY) ?? "", set: (t: string) => (t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY)) };

async function boot() {
  if (DEMO) { localStorage.setItem("schedule-motion", localStorage.getItem("schedule-motion") ?? "on"); }
  applyMotion();
  let role = new URLSearchParams(location.search).get("as") ?? "staff";
  let feishu: (() => Promise<void>) | undefined;
  let consume: (() => Promise<boolean>) | undefined;
  if (DEMO) {
    const demo = (await import("@/demo/seed")).buildDemo();
    await demo.ready;
    setTransport(async (m, p, b) => { await new Promise((r) => setTimeout(r, p === "/ai" ? 900 : 60)); return demo.call(role, m, p, b && JSON.parse(JSON.stringify(b))); });
  } else {
    const cloud = await import("./cloud");
    setTransport((m, p, b) => cloud.request(token.get(), m, p, b));
    feishu = cloud.signIn; consume = async () => { const t = await cloud.finishSignIn(); if (t) token.set(t); return !!t; };
  }
  createRoot(document.getElementById("root")!).render(<StrictMode><Toasts><App initial={role} setRole={(r) => { role = r; }} feishu={feishu} consume={consume} /></Toasts></StrictMode>);
}

function App({ initial, setRole, feishu, consume }: { initial: string; setRole: (r: string) => void; feishu?: () => Promise<void>; consume?: () => Promise<boolean> }) {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<"load" | "login" | "in">("load");
  const [err, setErr] = useState("");
  const [as, setAs] = useState(initial);
  const load = useCallback(async () => { try { setMe(await call<Me>("GET", "/me")); setState("in"); } catch (e) { setErr(token.get() ? (e as Error).message : ""); setState("login"); } }, []);
  useEffect(() => { void (async () => { try { await consume?.(); } catch (e) { setErr((e as Error).message); setState("login"); return; } await load(); })(); }, [load, consume]);
  useEffect(() => { if (state !== "in") return; const t = setInterval(() => setMe((m) => m && { ...m, now: m.now + 60_000 }), 60_000); return () => clearInterval(t); }, [state]);
  const logout = () => { if (DEMO) return; forget(); token.set(""); setMe(null); setErr(""); setState("login"); };
  const swap = async (r: string) => { forget(); setRole(r); setAs(r); setMe(null); await load(); };
  return <>
    {state === "load" || (state === "in" && !me) ? <div className="page"><Skeleton /></div> : state === "login" ? <Login err={err} feishu={feishu} done={load} /> : me!.role === "staff" ? <StaffApp key="staff" me={me!} demo={DEMO} logout={logout} /> : <div className={DEMO ? "phone" : ""} key={as}><MeApp me={me!} logout={logout} /></div>}
    {DEMO && <div className="demo-as" role="group" aria-label="演示身份">{([["staff", "教务"], ["teacher", "老师"], ["family", "家长"]] as const).map(([r, t]) => <button key={r} aria-pressed={as === r} onClick={() => void swap(r)}>{t}</button>)}</div>}
  </>;
}

function Login({ err, feishu, done }: { err: string; feishu?: () => Promise<void>; done: () => void }) {
  const [code, setCode] = useState("");
  const [bad, setBad] = useState(err);
  const [busy, setBusy] = useState(false);
  const enter = async (e: React.FormEvent) => { e.preventDefault(); setBusy(true); setBad(""); try { const r = await call<{ token: string }>("POST", "/login/invite", { code }); token.set(r.token); done(); } catch (x) { setBad((x as Error).message); } setBusy(false); };
  return <main className="login"><img src={logo} alt="菁仕教育" width={44} height={42} /><h1>菁仕课表</h1>
    <button className="btn primary big" disabled={busy} onClick={() => { setBusy(true); feishu?.().catch((e: Error) => { setBad(e.message); setBusy(false); }); }}>教务和老师用飞书登录</button>
    <form onSubmit={enter}><label className="field"><span>家长用邀请码</span><input value={code} onChange={(e) => setCode(e.target.value)} autoCapitalize="characters" autoComplete="off" placeholder="8 位，教务老师会发给你" /></label><button className="btn big" disabled={busy || code.replace(/[\s-]/g, "").length < 8}>看课表</button></form>
    {bad && <p className="why" role="alert">{bad}</p>}</main>;
}
void boot();
