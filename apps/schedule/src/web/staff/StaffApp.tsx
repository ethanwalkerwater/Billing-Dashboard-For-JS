import { CalendarDays, CalendarPlus, ChevronsUpDown, Inbox, RefreshCw, Sparkles, UsersRound } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { dayStart } from "@/domain/time";
import type { Entry } from "@/domain/types";
import { ApiError, call, invalidate, requestId, useGet } from "../client";
import type { Me, PeopleData } from "../client";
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

export function StaffApp({ me, demo, logout }: { me: Me; demo: boolean; logout: () => void }) {
  const toast = useToast();
  const [page, setPage] = useState<Page>(() => (PAGES.some(([p]) => p === location.hash.slice(1)) ? (location.hash.slice(1) as Page) : "board"));
  const go = (p: Page) => { history.replaceState(null, "", `#${p}`); setPage(p); };
  const [state, setState] = useState<BoardState>({ view: innerWidth < 900 ? "day" : "week", day: dayStart(me.now), who: [], hide: [], drafts: false });
  const [ai, setAi] = useState(false);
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
    const send = async (changes: Parameters<StaffCtx["apply"]>[0]["changes"], via: string, id: string, allowWarn: boolean) => call<{ entries?: Entry[] }>("POST", "/changes", { changes, via, requestId: id, allowWarn });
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
          // 只改了一个日程时，给一个马上反悔的机会
          const last = changes.length === 1 ? (await call<{ logs: { id: string }[] }>("GET", "/logs").catch(() => null))?.logs[0] : undefined;
          toast({ text: done, action: last && { label: "撤回", run: () => void call("POST", "/undo", { id: last.id }).then(() => { invalidate("/entries"); invalidate("/logs"); toast({ text: "已撤回" }); }, (e: Error) => toast({ text: e.message, bad: true })) } });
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
  return (
    <Ctx.Provider value={ctx}>
      <div className={`shell${ai && page === "board" ? " with-ai" : ""}`}>
        <nav className="side" aria-label="主导航">
          <div className="brand"><img src={`${import.meta.env.BASE_URL}logo-blue.svg`} alt="" width={26} height={25} /><div><b>菁仕教育</b><span>课表</span></div></div>
          <div className="nav">{PAGES.map(([p, t, I]) => <button key={p} title={t} aria-current={p === page ? "page" : undefined} onClick={() => go(p)}><I size={16} /><span>{t}</span>{p === "requests" && todo > 0 && <span className="count">{todo}</span>}</button>)}</div>
          <div className="account">{menu && <div className="menu up" role="menu"><button role="menuitemcheckbox" aria-checked={motion} onClick={() => { applyMotion(!motion); setMotion(!motion); }}>动效：{motion ? "开" : "关"}</button><button role="menuitem" onClick={logout}>退出登录</button></div>}
            <button aria-expanded={menu} onClick={() => setMenu(!menu)}><i>{me.name.slice(0, 1)}</i><span>{me.name}</span><ChevronsUpDown size={14} /></button></div>
        </nav>
        <main>
          <div className="top"><span>课表</span>{page !== "board" && <><i>/</i><b>{label}</b></>}<div className="grow" />{page === "board" && !ai && <button className="btn sm" onClick={() => setAi(true)}><Sparkles size={15} />AI 排课<kbd>⌘K</kbd></button>}</div>
          <div className="page" key={page}>
            {page === "board" ? <Board state={state} set={(p) => setState((s) => ({ ...s, ...p }))} ghosts={ghosts} moving={moving} fresh={fresh} /> : page === "plans" ? <Plans /> : page === "requests" ? <Requests /> : page === "people" ? <People show={(id) => { setState((s) => ({ ...s, who: [id], view: "week" })); go("board"); }} /> : <Sync />}
          </div>
        </main>
        {ai && page === "board" && <Assistant demo={demo} onGhosts={showGhosts} onClose={() => setAi(false)} goPlans={() => { setAi(false); go("plans"); }} />}
        {edit && <Editor {...edit} onClose={() => setEdit(null)} />}
      </div>
    </Ctx.Provider>
  );
}
