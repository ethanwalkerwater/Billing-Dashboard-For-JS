import { CalendarDays, CalendarPlus, Inbox, RefreshCw, Sparkles, UsersRound } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { DAY, addMonths, dayStart, monthKey, weekStart } from "@/domain/time";
import type { Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import type { Me, PeopleData } from "../client";
import logo from "../logo-blue.svg";
import { MonthCal, useToast } from "../ui";
import { Assistant } from "./Assistant";
import { Account, AccountCtx } from "./Bar";
import { Board, Layers } from "./Board";
import type { BoardState } from "./Board";
import { Editor } from "./Editor";
import { Ctx } from "./model";
import type { Block, StaffCtx } from "./model";
import { Peek } from "./Peek";
import { People } from "./People";
import { Pins, readPins, savePins } from "./Person";
import { Plans } from "./Plans";
import { Requests, useRequests } from "./Requests";
import { Sync } from "./Sync";

const PAGES = [["board", "课表", CalendarDays], ["plans", "下月排课", CalendarPlus], ["requests", "待处理", Inbox], ["people", "人员", UsersRound], ["sync", "飞书同步", RefreshCw]] as const;
type Page = (typeof PAGES)[number][0];
const here = (): Page => PAGES.find(([p]) => p === location.hash.slice(1).split("/")[0])?.[0] ?? "board";
/** #board/某人：一个人的课表有自己的地址，能收藏、能发给同事 */
const whoHere = () => { const id = location.hash.startsWith("#board/") ? decodeURIComponent(location.hash.slice(7)) : ""; return id ? [id] : []; };

export function StaffApp({ me, demo, logout }: { me: Me; demo: boolean; logout: () => void }) {
  const toast = useToast();
  const [page, setPage] = useState<Page>(here);
  // 走地址里的 #，浏览器的后退、前进和收藏都管用
  useEffect(() => { const on = () => { setPage(here()); if (here() === "board") setState((s) => (s.who[0] === whoHere()[0] ? s : { ...s, who: whoHere() })); }; addEventListener("hashchange", on); return () => removeEventListener("hashchange", on); }, []);
  const go = (p: Page) => { location.hash = p; };
  const [state, setState] = useState<BoardState>({ view: innerWidth < 900 ? "day" : "week", day: dayStart(me.now), who: whoHere(), hide: [], drafts: false, dense: (() => { try { return !!localStorage.getItem("week-dense"); } catch { return false; } })() });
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
      async apply({ changes, via = "manual", done, undo }) {
        const id = requestId();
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

  useEffect(() => { const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === "k") { e.preventDefault(); go("board"); setAi((v) => !v); } }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  const label = PAGES.find(([p]) => p === page)![1];
  const day0 = (d: number) => setState((s) => ({ ...s, day: d }));
  const [calMonth, setCalMonth] = useState(monthKey(me.now));
  useEffect(() => setCalMonth(monthKey(state.day)), [state.day]);
  const [wFrom, wTo] = state.view === "day" ? [state.day, state.day] : state.view === "week" ? [weekStart(state.day), weekStart(state.day) + 6 * DAY] : [0, 0];
  const patch = useCallback((p: Partial<BoardState>) => setState((s) => ({ ...s, ...p })), []);
  const [pins, setPins] = useState(readPins), pin = (ids: string[]) => { setPins(ids); savePins(ids); };
  // 换了人，地址跟着换；不留一串后退
  useEffect(() => { if (page === "board" && whoHere()[0] !== state.who[0]) history.replaceState(null, "", state.who[0] ? `#board/${encodeURIComponent(state.who[0])}` : "#board"); }, [state.who, page]);
  const goPlans = (m: string, who?: string) => { setAi(false); setPlanMonth(m); setPlanWho(who ?? ""); go("plans"); };
  return (
    <Ctx.Provider value={ctx}><AccountCtx.Provider value={{ name: me.name, logout }}>
      <div className={`shell${ai && page === "board" ? " with-ai" : ""}`}>
        <nav className="side" aria-label="主导航">
          <div className="brand"><img src={logo} alt="" width={24} height={23} /><b>菁仕课表</b></div>
          <div className="nav">{PAGES.map(([p, t, I]) => <button key={p} title={t} aria-current={p === page ? "page" : undefined} onClick={() => go(p)}><I size={17} strokeWidth={2} /><span>{t}</span>{p === "requests" && todo > 0 && <em className="count">{todo}</em>}</button>)}</div>
          {page === "board" && <div className="side-cal"><MonthCal month={calMonth} setMonth={setCalMonth} now={me.now} value={state.view === "day" ? state.day : null} marks={(d) => (state.view === "week" && d >= wFrom && d <= wTo ? { label: "这一周" } : undefined)} onPick={day0} /><Layers state={state} set={patch} /><Pins pins={pins} who={state.who[0]} show={(id) => patch({ who: id ? [id] : [] })} /></div>}
          <div className="account"><Account full /></div>
        </nav>
        <main aria-label={label}>
          <div className="page" key={page}>
            {page === "board" ? <Board state={state} set={patch} ghosts={ghosts} moving={moving} fresh={fresh} {...{ pins, pin, goPlans }} ai={!ai && <button className="btn sm quietly ai-btn" title="AI 排课（⌘K）" onClick={() => { setPeek(null); setAi(true); }}><Sparkles size={15} /><span>AI 排课</span></button>} /> : page === "plans" ? <Plans month={planMonth} setMonth={setPlanMonth} who={planWho} /> : page === "requests" ? <Requests /> : page === "people" ? <People show={(id) => { patch({ who: [id], view: "week" }); go("board"); }} /> : <Sync />}
          </div>
        </main>
        {ai && page === "board" && <Assistant demo={demo} onGhosts={showGhosts} onDrafts={() => patch({ drafts: true })} onClose={() => setAi(false)} goPlans={goPlans} />}
        {peek && <Peek key={peek.e.id + peek.e.rev} {...peek} onClose={() => setPeek(null)} />}
        {edit && <Editor {...edit} onClose={() => setEdit(null)} />}
      </div>
    </AccountCtx.Provider></Ctx.Provider>
  );
}
