/**
 * 「学生」列：点「N 位」弹出这位老师的排课黑名单（含本月没课的，没有也写明）和本月学生，不用跳去黑名单网站。
 * 黑名单在 apps/schedule-blacklist（云函数 blacklist-api），按学员信息记录 ID 对上；老师账号拿不到黑名单，只看学生。
 * 内容由 summarizeStudents（src/domain/income.ts，有测试）算；设计稿 docs/排课黑名单.html「薪资预警」。
 */
import { Ban, CircleHelp, TriangleAlert, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { summarizeStudents } from "@/domain/income";
import type { BlacklistPair } from "@/domain/income";
import { app } from "./cloudbase";
import type { TeacherLine } from "./useIncomeData";

export interface Blacklist {
  pairs: BlacklistPair[];
  /** denied：老师账号，不显示黑名单；error：没读到，弹层里给「重试」 */
  status: "loading" | "ok" | "denied" | "error";
  retry: () => void;
}

/** 一次页面打开读一次（一次云函数调用，只读飞书表） */
export function useBlacklistPairs(): Blacklist {
  const [state, setState] = useState<Omit<Blacklist, "retry">>({ pairs: [], status: "loading" });
  const load = useCallback(() => {
    setState((s) => ({ ...s, status: "loading" }));
    app
      .callFunction({ name: "blacklist-api", data: { action: "pairs" } })
      .then((res) => {
        const payload = res.result as { ok?: boolean; pairs?: BlacklistPair[]; reason?: string };
        if (payload?.ok) setState({ pairs: payload.pairs ?? [], status: "ok" });
        else setState({ pairs: [], status: payload?.reason === "NO_ACCESS" || payload?.reason === "LOGIN" ? "denied" : "error" });
      })
      .catch(() => setState({ pairs: [], status: "error" }));
  }, []);
  useEffect(load, [load]);
  return { ...state, retry: load };
}

/** 尾号规则和排课黑名单网站一致：有尾号写「· 尾号」，重名又没尾号写「· 无尾号」 */
function Label({ name, code, dup }: { name: string; code: string; dup?: ReadonlySet<string> }) {
  const tail = code || (dup?.has(name) ? "无尾号" : "");
  return (
    <span className="whitespace-nowrap">
      {name || "（学员信息里没有）"}
      {tail ? <span className="text-muted-foreground ml-[3px] text-xs font-normal">· {tail}</span> : null}
    </span>
  );
}

export function StudentsCell({ line, blacklist, monthSynced }: { line: TeacherLine; blacklist: Blacklist; monthSynced: boolean }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; right: number; maxHeight: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const sum = summarizeStudents(line, blacklist.pairs, monthSynced);
  const showBlacklist = blacklist.status === "ok";
  const names = [...sum.month.map((m) => m.name), ...sum.blocked.filter((b) => !line.studentLessons?.[b.pair.studentId]).map((b) => b.pair.studentName)].filter(Boolean);
  const dup = new Set(names.filter((n, i) => names.indexOf(n) !== i));

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  /** 按钮下方放得下就往下展开，否则往上；高度不超过那一侧剩下的空间（内容多了弹层内滚动） */
  const place = useCallback(() => {
    if (!button.current) return;
    const rect = button.current.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - rect.right - 8);
    const below = window.innerHeight - rect.bottom - 14;
    const above = rect.top - 14;
    setPos(below >= 320 || below >= above ? { top: rect.bottom + 6, right, maxHeight: below } : { bottom: window.innerHeight - rect.top + 6, right, maxHeight: above });
  }, []);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("button")?.focus();
    const onDown = (e: MouseEvent) => {
      if (!panel.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    // 弹层是 fixed 定位：外面滚动时跟着按钮重新定位，按钮滚出视野就收起；窗口变化直接重新定位
    const onScroll = (e: Event) => {
      if ((e.target instanceof Node && panel.current?.contains(e.target)) || !button.current) return;
      const rect = button.current.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) setOpen(false);
      else place();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  // 黑名单没读到时，没学生的老师也要能点开重试
  if (sum.total === 0 && !sum.blocked.length && blacklist.status !== "error") return <span className="text-muted-foreground">—</span>;

  return (
    <>
      <button ref={button} className="inline-flex items-center gap-1.5 font-medium" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="decoration-muted-foreground/60 underline decoration-dashed underline-offset-4">{sum.total} 位</span>
        {blacklist.status === "ok" && sum.hits ? (
          <span className="inline-flex h-5 items-center gap-1 rounded-[5px] border border-yellow-300 bg-yellow-50 px-1.5 text-xs font-medium text-yellow-800" title={`本月学生里有 ${sum.hits} 位和${line.teacher}不能排`}>
            <TriangleAlert className="size-3" />
            {sum.hits} 位不能排
          </span>
        ) : null}
      </button>
      {open && pos
        ? createPortal(
            <div
              ref={panel}
              role="dialog"
              aria-modal="true"
              aria-label={`${line.teacher} 的学生`}
              className="bg-background fixed z-50 w-[360px] overflow-auto rounded-[10px] border text-left shadow-[0_8px_30px_rgba(0,0,0,.12)]"
              style={{ top: pos.top, bottom: pos.bottom, right: pos.right, maxHeight: Math.max(120, pos.maxHeight) }}
              onKeyDown={(e) => {
                if (e.key === "Escape") close();
                if (e.key !== "Tab") return;
                const items = [...(panel.current?.querySelectorAll<HTMLElement>("button,a") ?? [])];
                const first = items[0];
                const last = items[items.length - 1];
                if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last?.focus());
                else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first?.focus());
              }}
            >
              <div className="flex items-center gap-2 border-b py-2.5 pr-2 pl-3.5">
                <b className="text-sm font-semibold">{line.teacher}</b>
                <span className="text-muted-foreground text-[13px]">本月 {sum.total} 位学生</span>
                <button className="text-muted-foreground hover:bg-muted hover:text-foreground ml-auto grid size-8 place-items-center rounded-md" aria-label="关闭" onClick={close}>
                  <X className="size-3.5" />
                </button>
              </div>
              {blacklist.status === "error" ? (
                <div className="text-muted-foreground flex items-center gap-1.5 px-3.5 py-2.5 text-[13px]">
                  <CircleHelp className="size-3.5" />
                  排课黑名单没读到 ·
                  <button className="text-foreground underline underline-offset-2" onClick={blacklist.retry}>
                    重试
                  </button>
                </div>
              ) : null}
              {showBlacklist ? (
                <div className="px-3.5 py-2.5">
                  {sum.blocked.length ? (
                    <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-orange-700">
                      <Ban className="size-3" />
                      黑名单 · 不能排 {sum.blocked.length} 位{sum.hits ? ` · 本月有课 ${sum.hits} 位` : ""}
                    </div>
                  ) : (
                    <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
                      <Ban className="size-3" />
                      黑名单 · 没有不能排的学生
                    </div>
                  )}
                  {sum.blocked.map(({ pair, lessons, state }) => (
                    <div key={pair.id} className="flex h-[30px] items-center gap-2 text-[13px]">
                      <Label name={pair.studentName} code={pair.studentCode} dup={dup} />
                      {pair.reason ? <span className="text-muted-foreground min-w-0 truncate text-xs" title={pair.reason}>{pair.reason}</span> : null}
                      {state === "has" ? (
                        <span className="ml-auto inline-flex h-6 items-center gap-1 rounded-md border border-yellow-300 bg-yellow-50 px-2 text-xs font-medium text-yellow-800">
                          <TriangleAlert className="size-3" />
                          本月 {lessons} 节
                        </span>
                      ) : (
                        <span className="text-muted-foreground ml-auto text-xs">{state === "none" ? "本月没课" : monthSynced ? "重新同步后才能核对" : "同步课表后核对"}</span>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
              {sum.total ? (
                <div className="border-t px-3.5 py-2.5 first:border-t-0">
                  <div className="text-muted-foreground mb-1.5 text-xs">本月学生</div>
                  <div className="flex flex-wrap gap-1.5">
                    {sum.month.map((s) =>
                      blacklist.status === "ok" && sum.blockedIds.has(s.id) ? (
                        <span key={s.id} className="inline-flex h-6 items-center gap-1 rounded-md border border-orange-200 bg-orange-50 px-2 text-[13px] text-orange-700">
                          <Ban className="size-3" />
                          <Label name={s.name || blacklist.pairs.find((p) => p.studentId === s.id)?.studentName || ""} code={s.code} dup={dup} />
                        </span>
                      ) : (
                        <span key={s.id} className="bg-muted inline-flex h-6 items-center rounded-md px-2 text-[13px]">
                          <Label name={s.name} code={s.code} dup={dup} />
                        </span>
                      ),
                    )}
                    {sum.nameOnly.map((name) => (
                      <span key={`n:${name}`} className="bg-muted inline-flex h-6 items-center rounded-md px-2 text-[13px]">
                        {name}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
