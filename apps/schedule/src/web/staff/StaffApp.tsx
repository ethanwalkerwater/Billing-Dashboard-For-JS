import { CalendarDays, CalendarPlus, Inbox, PanelLeftClose, PanelLeftOpen, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { addMonths, dayStart, monthKey } from "@/domain/time";
import type { Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import type { Me, PeopleData } from "../client";
import logo from "../logo-blue.svg";
import { useToast } from "../ui";
import { Assistant } from "./Assistant";
import { Account, AccountCtx, ACCOUNT_PAGES } from "./Bar";
import { Board } from "./Board";
import type { BoardState } from "./Board";
import { Editor } from "./Editor";
import { Ctx } from "./model";
import type { Block, StaffCtx } from "./model";
import { Peek } from "./Peek";
import { People } from "./People";
import { readPins, savePins } from "./Person";
import { Plans } from "./Plans";
import { Requests, useRequests } from "./Requests";
import { QuickSync, Sync } from "./Sync";

const PAGES = [["board", "课表", CalendarDays], ["plans", "下月排课", CalendarPlus], ["requests", "待处理", Inbox]] as const;
const ROUTES = [...PAGES, ...ACCOUNT_PAGES];
type Page = (typeof ROUTES)[number][0];
const here = (): Page => ROUTES.find(([p]) => p === location.hash.slice(1).split("/")[0])?.[0] ?? "board";
/** #board/某人：一个人的课表有自己的地址，能收藏、能发给同事 */
const whoHere = () => { const id = location.hash.startsWith("#board/") ? decodeURIComponent(location.hash.slice(7)) : ""; return id ? [id] : []; };

const screenMode = () => innerWidth <= 900 ? "mobile" : innerWidth < 1100 ? "tablet" : "desktop";

export function StaffApp({ me, demo, logout }: { me: Me; demo: boolean; logout: () => void }) {
  const toast = useToast();
  const [page, setPage] = useState<Page>(here);
  // 走地址里的 #，浏览器的后退、前进和收藏都管用
  useEffect(() => { const on = () => { setPage(here()); if (here() === "board") setState((s) => (s.who[0] === whoHere()[0] ? s : { ...s, who: whoHere() })); }; addEventListener("hashchange", on); return () => removeEventListener("hashchange", on); }, []);
  const go = (p: Page) => { location.hash = p; };
  const [state, setState] = useState<BoardState>({ view: innerWidth < 900 ? "day" : "week", mode: "teacher", day: dayStart(me.now), who: whoHere(), hide: [], drafts: false, dense: (() => { try { return !!localStorage.getItem("week-dense"); } catch { return false; } })() });
  const [ai, setAi] = useState(false);
  const [planWho, setPlanWho] = useState("");
  const [planMonth, setPlanMonth] = useState(addMonths(monthKey(me.now), 1));
  const [ghosts, setGhosts] = useState<Entry[]>([]);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [edit, setEdit] = useState<{ entry?: Entry; seed?: Parameters<StaffCtx["create"]>[0]; like?: Entry } | null>(null);
  const [peek, setPeek] = useState<{ e: Entry; at: HTMLElement } | null>(null);
  const people = useGet<PeopleData>("/people");
  const requests = useRequests();
  const todo = requests.data?.requests.filter((r) => r.status === "open").length ?? 0;
  const [moving, setMoving] = useState<ReadonlySet<string>>(new Set());
  const showGhosts = useCallback((g: Entry[], from: string[] = []) => { setMoving(new Set(from)); setFresh(new Set(g.map((e) => e.id))); setGhosts(g); }, []);

  const ctx = useMemo((): StaffCtx => {
    const list = people.data?.people ?? [], byId = new Map(list.map((p) => [p.id, p.name]));
    const send = async (changes: Parameters<StaffCtx["apply"]>[0]["changes"], via: string, id: string, allowWarn: boolean) => call<{ entries?: Entry[]; logs?: string[]; closed?: string[] }>("POST", "/changes", { changes, via, requestId: id, allowWarn });
    const undoable: StaffCtx["undoable"] = (done, ids, requests, undo) => toast({ text: requests.length ? `${done}，对应的申请也办结了` : done, action: ids.length ? { label: "撤回", run: () => void call("POST", "/undo", { ids, requests }).then(() => undo?.()).then(() => { invalidate("/entries"); invalidate("/logs"); invalidate("/requests"); toast({ text: "已撤回" }); }, (e: Error) => toast({ text: e.message, bad: true })) } : undefined });
    return {
      undoable, me, people: list, now: me.now, name: (id) => byId.get(id) ?? id,
      open: (e, at) => { if ((e as Block).layer !== "ghost") setPeek({ e, at: at ?? (document.activeElement as HTMLElement) }); },
      edit: (e) => { setPeek(null); if (me.phase >= 3) setEdit({ entry: e }); },
      create: (seed, like) => { setPeek(null); if (me.phase >= 3) setEdit({ seed, like }); else toast({ text: "现在以飞书为准，新日程请先在飞书里加" }); },
      async apply({ changes, via = "manual", done, undo, id = requestId() }) {
        try {
          // 提醒类的问题在编辑面板、拖动提示和 AI 方案里都已经摆出来了，走到这里就是看过
          const r = await send(changes, via, id, true);
          setFresh(new Set((r.entries ?? []).map((e) => e.id)));
          invalidate("/entries"); invalidate("/logs");
          const ids = r.logs ?? [], requests = r.closed ?? [];
          if (requests.length) invalidate("/requests");
          undoable(done, ids, requests, undo);
          return true;
        } catch (e) {
          if (e instanceof ApiError && e.extra.stale) invalidate("/entries");
          toast({ text: (e as Error).message, bad: true });
          return false;
        }
      },
    };
  }, [people.data, me, toast]);

  useEffect(() => { const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === "k") { e.preventDefault(); if (here() !== "board") go("board"); setAi((v) => !v); } }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  const label = ROUTES.find(([p]) => p === page)![1];
  const [side, setSide] = useState<HTMLDivElement | null>(null);
  const [screen, setScreen] = useState(screenMode);
  useEffect(() => {
    const change = () => setScreen(screenMode());
    addEventListener("resize", change);
    return () => removeEventListener("resize", change);
  }, []);
  const [preference, setPreference] = useState(() => {
    try { return localStorage.getItem("schedule-sidebar"); } catch { return null; }
  });
  const [aiExpanded, setAiExpanded] = useState(false);
  const withAi = ai && page === "board";
  const expanded = screen !== "mobile" && (withAi ? aiExpanded : preference ? preference === "open" : screen === "desktop");
  const toggleSide = () => {
    if (withAi) return setAiExpanded(!expanded);
    const next = expanded ? "closed" : "open";
    setPreference(next);
    try { localStorage.setItem("schedule-sidebar", next); } catch { /* 仅本次生效 */ }
  };
  const sideLabel = expanded ? "收起侧边栏" : "展开侧边栏";
  const patch = useCallback((p: Partial<BoardState>) => setState((s) => ({ ...s, ...p })), []);
  const [pins, setPins] = useState(readPins), pin = (ids: string[]) => { setPins(ids); savePins(ids); };
  // 换了人，地址跟着换；不留一串后退
  useEffect(() => { if (page === "board" && whoHere()[0] !== state.who[0]) history.replaceState(null, "", state.who[0] ? `#board/${encodeURIComponent(state.who[0])}` : "#board"); }, [state.who, page]);
  const goPlans = (m: string, who?: string) => { setAi(false); setPlanMonth(m); setPlanWho(who ?? ""); go("plans"); };
  return (
    <Ctx.Provider value={ctx}><AccountCtx.Provider value={{ name: me.name, logout }}>
      <div className={`shell${withAi ? " with-ai" : ""}${expanded ? "" : " compact"}`}>
        <nav className="side" aria-label="主导航">
          <div className="brand">
            {expanded && <><img src={logo} alt="" width={24} height={23} /><div className="brand-name"><small>菁仕教育</small><b>菁仕课表</b></div></>}
            {page !== "sync" && <QuickSync />}
            <button className="icon side-toggle" title={sideLabel} aria-label={sideLabel} aria-expanded={expanded} aria-controls="side-context" onClick={toggleSide}>
              {expanded ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}
            </button>
          </div>
          <div className="nav">{PAGES.map(([p, t, I]) => <button key={p} title={t} aria-current={p === page ? "page" : undefined} onClick={() => { if (p === "board") patch({ who: [] }); go(p); }}><I size={17} strokeWidth={2} /><span>{t}</span>{p === "requests" && todo > 0 && <em className="count">{todo}</em>}</button>)}</div>
          <div id="side-context" className="side-context" ref={setSide} />
          <div className="account"><Account full activePage={page === "people" || page === "sync" ? label : undefined} /></div>
        </nav>
        <main aria-label={label}>
          <div className="page" key={page}>
            {page === "board" ? <Board side={expanded ? side : null} state={state} set={patch} ghosts={ghosts} moving={moving} fresh={fresh} {...{ pins, pin, goPlans }} ai={!ai && <button className="btn tinted ai-btn" title="AI 排课（⌘K）" onClick={() => { setPeek(null); setAi(true); }}><Sparkles size={15} /><span>AI 排课</span><kbd className="kbd-hint">⌘K</kbd></button>} /> : page === "plans" ? <Plans side={expanded ? side : null} month={planMonth} setMonth={setPlanMonth} who={planWho} /> : page === "requests" ? <Requests /> : page === "people" ? <People show={(id) => { patch({ who: [id], view: "week", mode: people.data?.people.find((p) => p.id === id)?.role === "student" ? "student" : "teacher" }); location.hash = `board/${encodeURIComponent(id)}`; }} /> : <Sync />}
          </div>
        </main>
        {withAi && <Assistant demo={demo} viewing={state.who.length === 1 ? state.who[0] : undefined} onCompare={(id, mode, day) => {
          setPeek(null);
          patch({ who: [id], mode, day: dayStart(day), view: "week", hide: [], drafts: monthKey(day) > monthKey(me.now) });
        }} onGhosts={showGhosts} onDrafts={() => patch({ drafts: true })} onClose={() => setAi(false)} goPlans={goPlans} />}
        {peek && <Peek key={peek.e.id + peek.e.rev} {...peek} onClose={() => setPeek(null)} />}
        {edit && <Editor {...edit} onClose={() => setEdit(null)} />}
      </div>
    </AccountCtx.Provider></Ctx.Provider>
  );
}
