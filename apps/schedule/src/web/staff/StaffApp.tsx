import { CalendarDays, CalendarPlus, ChevronsUpDown, Inbox, RefreshCw, Sparkles, UsersRound } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { addMonths, dayStart, monthKey } from "@/domain/time";
import type { Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import type { Me, PeopleData } from "../client";
import logo from "../logo-blue.svg";
import { applyMotion, motionOn } from "../motion";
import { useToast } from "../ui";
import { Assistant } from "./Assistant";
import { Board } from "./Board";
import type { BoardState } from "./Board";
import { Editor } from "./Editor";
import { Ctx } from "./model";
import type { Block, StaffCtx } from "./model";
import { People } from "./People";
import { Plans } from "./Plans";
import { Requests, useRequests } from "./Requests";
import { Sync } from "./Sync";

const PAGES = [["board", "课表", CalendarDays], ["plans", "下月排课", CalendarPlus], ["requests", "待处理", Inbox], ["people", "人员", UsersRound], ["sync", "并行", RefreshCw]] as const;
type Page = (typeof PAGES)[number][0];
const here = (): Page => PAGES.find(([p]) => p === location.hash.slice(1))?.[0] ?? "board";

export function StaffApp({ me, demo, logout }: { me: Me; demo: boolean; logout: () => void }) {
  const toast = useToast();
  const [page, setPage] = useState<Page>(here);
  // 走地址里的 #，浏览器的后退、前进和收藏都管用
  useEffect(() => { const on = () => setPage(here()); addEventListener("hashchange", on); return () => removeEventListener("hashchange", on); }, []);
  const go = (p: Page) => { location.hash = p; };
  const [state, setState] = useState<BoardState>({ view: innerWidth < 900 ? "day" : "week", day: dayStart(me.now), who: [], hide: [], drafts: false });
  const [ai, setAi] = useState(false);
  const [planMonth, setPlanMonth] = useState(addMonths(monthKey(me.now), 1));
  const [ghosts, setGhosts] = useState<Entry[]>([]);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [edit, setEdit] = useState<{ entry?: Entry; seed?: Parameters<StaffCtx["create"]>[0]; readOnly?: boolean } | null>(null);
  const [menu, setMenu] = useState(false);
  const [motion, setMotion] = useState(motionOn());
  const people = useGet<PeopleData>("/people");
  const requests = useRequests();
  const todo = requests.data?.requests.filter((r) => r.status === "open").length ?? 0;
  const [moving, setMoving] = useState<ReadonlySet<string>>(new Set());
  const showGhosts = useCallback((g: Entry[], from: string[] = []) => { setMoving(new Set(from)); setFresh(new Set(g.map((e) => e.id))); setGhosts(g); }, []);

  const ctx = useMemo((): StaffCtx => {
    const list = people.data?.people ?? [], byId = new Map(list.map((p) => [p.id, p.name]));
    const send = async (changes: Parameters<StaffCtx["apply"]>[0]["changes"], via: string, id: string, allowWarn: boolean) => call<{ entries?: Entry[]; logs?: string[]; closed?: string[] }>("POST", "/changes", { changes, via, requestId: id, allowWarn });
    return {
      me, people: list, now: me.now, name: (id) => byId.get(id) ?? id,
      open: (e) => { const layer = (e as Block).layer; if (layer !== "ghost") setEdit({ entry: e, readOnly: layer === "draft" }); },
      create: (seed) => setEdit({ seed }),
      async apply({ changes, via = "manual", done }) {
        const id = requestId();
        try {
          // 提醒类的问题在编辑面板、拖动提示和 AI 方案里都已经摆出来了，走到这里就是看过
          const r = await send(changes, via, id, true);
          setFresh(new Set((r.entries ?? []).map((e) => e.id)));
          invalidate("/entries"); invalidate("/logs");
          const ids = r.logs ?? [], requests = r.closed ?? [];
          if (requests.length) invalidate("/requests");
          toast({ text: requests.length ? `${done}，对应的申请也办结了` : done, action: ids.length ? { label: ids.length > 1 ? `撤回这 ${ids.length} 个` : "撤回", run: () => void call("POST", "/undo", { ids, requests }).then(() => { invalidate("/entries"); invalidate("/logs"); invalidate("/requests"); toast({ text: "已撤回" }); }, (e: Error) => toast({ text: e.message, bad: true })) } : undefined });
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
  useEffect(() => {
    if (!menu) return;
    const out = (e: PointerEvent) => { if (!(e.target as Element).closest(".account, .me-menu")) setMenu(false); }, esc = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
    addEventListener("pointerdown", out); addEventListener("keydown", esc);
    return () => { removeEventListener("pointerdown", out); removeEventListener("keydown", esc); };
  }, [menu]);
  const items = <><button role="menuitemcheckbox" aria-checked={motion} onClick={() => { applyMotion(!motion); setMotion(!motion); }}>动效：{motion ? "开" : "关"}</button><button role="menuitem" onClick={logout}>退出登录</button></>;
  const label = PAGES.find(([p]) => p === page)![1];
  return (
    <Ctx.Provider value={ctx}>
      <div className={`shell${ai && page === "board" ? " with-ai" : ""}`}>
        <nav className="side" aria-label="主导航">
          <div className="brand"><img src={logo} alt="" width={26} height={25} /><div><b>菁仕教育</b><span>课表</span></div></div>
          <div className="nav">{PAGES.map(([p, t, I]) => <button key={p} title={t} aria-current={p === page ? "page" : undefined} onClick={() => go(p)}><I size={16} /><span>{t}</span>{p === "requests" && todo > 0 && <span className="count">{todo}</span>}</button>)}</div>
          <div className="account">{menu && <div className="menu up" role="menu">{items}</div>}
            <button aria-expanded={menu} onClick={() => setMenu(!menu)}><i>{me.name.slice(0, 1)}</i><span>{me.name}</span><ChevronsUpDown size={14} /></button></div>
        </nav>
        <main>
          <div className="top"><span>课表</span>{page !== "board" && <><i>/</i><b>{label}</b></>}<div className="grow" />{page === "board" && !ai && <button className="btn sm" onClick={() => setAi(true)}><Sparkles size={15} />AI 排课<kbd>⌘K</kbd></button>}<div className="me-menu"><button className="icon" aria-label={`${me.name}的菜单`} aria-expanded={menu} onClick={() => setMenu(!menu)}><i>{me.name.slice(0, 1)}</i></button>{menu && <div className="menu" role="menu">{items}</div>}</div></div>
          <div className="page" key={page}>
            {page === "board" ? <Board state={state} set={(p) => setState((s) => ({ ...s, ...p }))} ghosts={ghosts} moving={moving} fresh={fresh} /> : page === "plans" ? <Plans month={planMonth} setMonth={setPlanMonth} /> : page === "requests" ? <Requests /> : page === "people" ? <People show={(id) => { setState((s) => ({ ...s, who: [id], view: "week" })); go("board"); }} /> : <Sync />}
          </div>
        </main>
        {ai && page === "board" && <Assistant demo={demo} onGhosts={showGhosts} onClose={() => setAi(false)} goPlans={(m) => { setAi(false); setPlanMonth(m); go("plans"); }} />}
        {edit && <Editor {...edit} onClose={() => setEdit(null)} />}
      </div>
    </Ctx.Provider>
  );
}
