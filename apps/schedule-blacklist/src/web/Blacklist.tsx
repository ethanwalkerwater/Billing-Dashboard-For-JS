/** 排课黑名单主页，照设计稿 docs/排课黑名单.html（v5）。搜索框只管「查」，「加」在弹窗表单里（AddDialog）。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

import { duplicateNames, lessonsFor } from "@/domain/blacklist";
import type { Pair, Student } from "@/domain/blacklist";
import type { UpcomingLesson } from "@/server/service";
import { AddDialog } from "./AddDialog";
import type { AddInput } from "./AddDialog";
import { ApiError, callBlacklistApi } from "./cloudbase";
import { Icon } from "./icons";

interface ListData {
  me: string;
  pairs: Pair[];
  teachers: string[];
  students: Student[];
  /** null：课表这次没查到，页面显示「查不到」而不是「没有」 */
  upcoming: Record<string, UpcomingLesson[]> | null;
}
interface AddResult {
  pair: Pair;
  duplicate: boolean;
  upcoming: UpcomingLesson[] | null;
}
type Chip = { type: "t" | "s"; id: string };
type Option = Chip & { hit: boolean | null; n: number };
interface Toast {
  text: string;
  label: string;
  run: () => void;
  undoable: boolean;
  sticky: boolean;
}

const PER_GROUP = 6;
const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
const thisYear = String(new Date().getFullYear());

function fmtAddedAt(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms + 8 * 3600_000);
  const md = `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return String(d.getUTCFullYear()) === thisYear ? md : `${d.getUTCFullYear()}-${md}`;
}
const fmtDay = (ms: number) => {
  const d = new Date(ms + 8 * 3600_000);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
};

export function Blacklist({ onSignOut }: { onSignOut: () => void }) {
  const [data, setData] = useState<ListData | null>(null);
  const [load, setLoad] = useState<"loading" | "error" | "ready" | "denied">("loading");
  const [view, setView] = useState<"all" | "clash">("all");
  const [chips, setChips] = useState<Chip[]>([]);
  const [q, setQ] = useState("");
  const [by, setBy] = useState<"teacher" | "student">("teacher");
  const [open, setOpen] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [active, setActive] = useState(-1);
  /** 加一对的弹窗：null 关着；打开时可以带上已选的老师 / 学生 */
  const [addFor, setAddFor] = useState<{ teacher?: string; studentId?: string } | null>(null);
  const [justAdded, setJustAdded] = useState<string | null>(null);
  const [failedDel, setFailedDel] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const qRef = useRef<HTMLInputElement>(null);
  const focusNext = useRef<string | null>(null);
  const quietFocus = useRef(false);

  // 群卡片「查看黑名单」带 ?teacher=&student=：第一次成功拿到名单时套用一次（首次失败、点「重试」成功后也会套用）
  const urlApplied = useRef(false);
  const applyUrlFilter = useCallback((result: ListData) => {
    if (urlApplied.current) return;
    urlApplied.current = true;
    {
      const params = new URLSearchParams(window.location.search);
      const next: Chip[] = [];
      const teacher = params.get("teacher");
      const student = params.get("student");
      // 老师已从课表选项移除、学员已删的旧配对也要能从链接定位到（教务要来清理它们）
      if (teacher && (result.teachers.includes(teacher) || result.pairs.some((p) => p.teacher === teacher))) next.push({ type: "t", id: teacher });
      if (student && (result.students.some((s) => s.id === student) || result.pairs.some((p) => p.studentId === student))) next.push({ type: "s", id: student });
      if (next.length) setChips(next);
    }
  }, []);

  // ---- 读数据 ----
  const reload = useCallback(async () => {
    setLoad("loading");
    try {
      const result = await callBlacklistApi<ListData>({ action: "list" });
      setData(result);
      applyUrlFilter(result);
      // 全表查课成功：之前单独查的结果作废，以这次为准；全表那次没查到就保留单独查过的
      if (result.upcoming) setPairUpcoming({});
      setLoad("ready");
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.reason === "NO_ACCESS") setLoad("denied");
      else if (error instanceof ApiError && error.reason === "LOGIN") onSignOut();
      else setLoad("error");
      return null;
    }
  }, [onSignOut, applyUrlFilter]);


  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!focusNext.current) return;
    const target = document.querySelector<HTMLElement>(focusNext.current);
    focusNext.current = null;
    quietFocus.current = true;
    target?.focus();
    quietFocus.current = false;
  });

  const pairs = useMemo(() => data?.pairs ?? [], [data]);
  const studentById = useMemo(() => new Map((data?.students ?? []).map((s) => [s.id, s])), [data]);
  const dup = useMemo(() => duplicateNames(data?.students ?? []), [data]);
  /** 打开页面时全表查一次今天以后的课；加一对时单独查这一对。单独查的结果优先，两边互不抹掉 */
  const [pairUpcoming, setPairUpcoming] = useState<Record<string, UpcomingLesson[] | null>>({});
  const lessonsOf = useCallback((p: Pair) => lessonsFor(p.id, data?.upcoming ?? null, pairUpcoming), [data, pairUpcoming]);
  const someUnknown = pairs.some((p) => lessonsOf(p) === null);
  const upcomingOf = useCallback((p: Pair) => lessonsOf(p) ?? [], [lessonsOf]);

  /** 学员信息里找不到（被删了）就用黑名单里存的名字 */
  const studentOf = useCallback(
    (id: string, fallback?: Pair): Student => studentById.get(id) ?? { id, name: fallback?.studentName ?? "（已删除的学生）", code: fallback?.studentCode ?? "" },
    [studentById],
  );
  const codeOf = (s: Student) => s.code || (dup.has(s.name) ? "无尾号" : "");
  const sName = (s: Student): ReactNode => (
    <span className="sn">
      {s.name}
      {codeOf(s) ? <span className="code">· {codeOf(s)}</span> : null}
    </span>
  );
  const sText = (s: Student) => (codeOf(s) ? `${s.name} · ${codeOf(s)}` : s.name);

  const tChip = chips.find((c) => c.type === "t");
  const sChip = chips.find((c) => c.type === "s");
  const clashCount = pairs.filter((p) => upcomingOf(p).length).length;

  // ---- 搜索候选：选了一边以后，另一边只标出「和他不能排」的 ----
  const suggestions = useMemo(() => {
    const text = q.trim().toLowerCase();
    if (!data) return { items: [] as Option[], more: 0 };
    const ts: Option[] = tChip
      ? []
      : data.teachers
          .filter((t) => !text || t.toLowerCase().includes(text))
          .map((t) => ({ type: "t", id: t, hit: sChip ? pairs.some((p) => p.teacher === t && p.studentId === sChip.id) : null, n: pairs.filter((p) => p.teacher === t).length }));
    const ss: Option[] = sChip
      ? []
      : data.students
          .filter((s) => !text || `${s.name}${s.code}`.toLowerCase().includes(text))
          .map((s) => ({ type: "s", id: s.id, hit: tChip ? pairs.some((p) => p.teacher === tChip.id && p.studentId === s.id) : null, n: pairs.filter((p) => p.studentId === s.id).length }));
    const order = (list: Option[]) => list.sort((a, b) => Number(b.hit === true) - Number(a.hit === true));
    return {
      items: [...order(ts).slice(0, PER_GROUP), ...order(ss).slice(0, PER_GROUP)],
      more: Math.max(0, ts.length - PER_GROUP) + Math.max(0, ss.length - PER_GROUP),
    };
  }, [data, q, tChip, sChip, pairs]);

  /** 当前搜索范围里的对（不管冲突视图）：冲突视图判断「没有」还是「查不到」要看这个范围 */
  const inScope = useMemo(() => {
    const text = q.trim().toLowerCase();
    let list = pairs.filter((p) => (!tChip || p.teacher === tChip.id) && (!sChip || p.studentId === sChip.id));
    if (text) list = list.filter((p) => `${p.teacher}${studentOf(p.studentId, p).name}${studentOf(p.studentId, p).code}${p.reason}`.toLowerCase().includes(text));
    return list;
  }, [pairs, tChip, sChip, q, studentOf]);
  const unknownInScope = inScope.some((p) => lessonsOf(p) === null);

  const rows = useMemo(() => {
    let list = inScope;
    if (view === "clash") list = list.filter((p) => upcomingOf(p).length);
    if (view === "clash") return [...list].sort((a, b) => upcomingOf(a)[0].startsAt - upcomingOf(b)[0].startsAt);
    const key = (p: Pair) => (by === "teacher" ? p.teacher : `${studentOf(p.studentId, p).name}${studentOf(p.studentId, p).code}`);
    const sub = (p: Pair) => (by === "teacher" ? studentOf(p.studentId, p).name : p.teacher);
    return [...list].sort((a, b) => key(a).localeCompare(key(b), "zh-CN") || sub(a).localeCompare(sub(b), "zh-CN"));
  }, [inScope, view, by, upcomingOf, studentOf]);

  useEffect(() => {
    if (active >= 0) document.getElementById(`opt-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  // ---- toast ----
  // sticky 是提示本身的属性（撤销失败要一直留着）；鼠标悬停 / 聚焦只是暂停计时，两者分开，离开时不会把常驻提示变成会消失的
  const [toastHover, setToastHover] = useState(false);
  useEffect(() => {
    if (!toast || toast.sticky || toastHover) return;
    const timer = setTimeout(() => setToast(null), 10_000);
    return () => clearTimeout(timer);
  }, [toast, toastHover]);
  const runToast = () => {
    const t = toast;
    setToast(null);
    t?.run();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (addFor) return; // 弹窗开着时快捷键归弹窗
      const el = document.activeElement as HTMLInputElement | null;
      const typing = !!el?.matches?.("input:not([type=checkbox]),textarea") && !!el.value;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && toast?.undoable && !typing) {
        e.preventDefault();
        runToast();
      } else if (e.key === "/" && !el?.matches?.("input,textarea")) {
        e.preventDefault();
        focusSearch(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // ---- 交互 ----
  function focusSearch(openMenu: boolean) {
    if (openMenu && chips.length < 2) setMenu(true);
    quietFocus.current = true;
    qRef.current?.focus();
    quietFocus.current = false;
  }

  /** 换配对时只清当前编辑区；某一对保存失败的记录留着，选回那一对时带回原因、能直接再试 */
  function resetPairState() {
    setJustAdded(null);
    setOpen(null);
    setFailedDel(null);
  }

  function pick(chip: Chip, fromTable = false) {
    const whole = fromTable || view === "clash";
    const next = whole ? [chip] : [...chips.filter((c) => c.type !== chip.type), chip];
    next.sort((a) => (a.type === "t" ? -1 : 1));
    if (whole) setView("all");
    setChips(next);
    setQ("");
    setActive(-1);
    resetPairState();
    setMenu(false); // 选好一位后候选先收起，继续打字或按 ↓ 再展开
    if (!whole) focusNext.current = "#q";
  }

  function unchip(i: number) {
    setChips(chips.filter((_, j) => j !== i));
    resetPairState();
    setMenu(true);
    focusNext.current = "#q";
  }

  /** 弹窗里点「加入黑名单」：失败就 throw，弹窗留着显示原因 */
  async function save(input: AddInput) {
    const result = await callBlacklistApi<AddResult>({ action: "add", ...input });
    applyAdded(result);
    setAddFor(null);
    const p = result.pair;
    setJustAdded(p.id);
    setFlash(p.id);
    setTimeout(() => setFlash(null), 1600);
    // 正看着这一对的结论就落在「移出黑名单」上，否则落在表里新加那一行
    focusNext.current = tChip?.id === p.teacher && sChip?.id === p.studentId ? "#unblock" : `[data-trash="${p.id}"]`;
    if (result.duplicate) return;
    const undo = async () => {
      try {
        await callBlacklistApi({ action: "remove", id: p.id });
        removeLocal(p.id);
        setJustAdded(null);
        focusNext.current = "#q";
      } catch {
        setToast({ text: `没撤销成功 · ${p.teacher} 和 ${sText(studentOf(p.studentId, p))} 仍在黑名单里`, label: "再试一次", run: () => void undo(), undoable: false, sticky: true });
      }
    };
    setToast({ text: `已加入黑名单 · ${p.teacher} 和 ${sText(studentOf(p.studentId, p))}`, label: "撤销", run: () => void undo(), undoable: true, sticky: false });
  }

  function applyAdded(result: AddResult) {
    setData((d) => (!d || d.pairs.some((p) => p.id === result.pair.id) ? d : { ...d, pairs: [...d.pairs, result.pair] }));
    setPairUpcoming((m) => ({ ...m, [result.pair.id]: result.upcoming }));
  }

  function removeLocal(id: string) {
    setData((d) => (d ? { ...d, pairs: d.pairs.filter((p) => p.id !== id) } : d));
  }

  async function del(id: string) {
    const p = pairs.find((x) => x.id === id);
    if (!p) return;
    const order = rows.map((x) => x.id);
    const next = order[order.indexOf(id) + 1] ?? order[order.indexOf(id) - 1];
    try {
      const { restoreToken } = await callBlacklistApi<{ restoreToken?: string }>({ action: "remove", id });
      setFailedDel(null);
      setOpen(null);
      removeLocal(id);
      focusNext.current = next ? `[data-trash="${next}"]` : "#q";
      const undo = async () => {
        try {
          // 服务端签的凭据：撤销后添加人和时间还是原来的
          const result = await callBlacklistApi<AddResult>({ action: "add", teacher: p.teacher, studentId: p.studentId, reason: p.reason, restoreToken });
          applyAdded(result);
          setFlash(result.pair.id);
          setTimeout(() => setFlash(null), 1600);
          focusNext.current = `[data-trash="${result.pair.id}"]`;
        } catch {
          setToast({ text: `没撤销成功 · ${p.teacher} 和 ${sText(studentOf(p.studentId, p))} 仍已移出`, label: "再试一次", run: () => void undo(), undoable: false, sticky: true });
        }
      };
      setToast({ text: `已移出 · ${p.teacher} 和 ${sText(studentOf(p.studentId, p))}`, label: "撤销", run: () => void undo(), undoable: true, sticky: false });
    } catch {
      setFailedDel(id);
    }
  }

  // ---- 渲染片段 ----
  const off = load !== "ready";
  const both = chips.length === 2;
  const menuOpen = menu && !off && chips.length < 2;
  const placeholder = chips.length === 0 ? "搜老师或学生" : chips.length === 1 ? `再选一位${chips[0].type === "t" ? "学生" : "老师"}，看能不能排` : "";

  const lessonsBlock = (p: Pair) => {
    const list = upcomingOf(p);
    return (
      <div className="lessons">
        <div className="lessons-h">
          <Icon.warnS />
          已经排了 {list.length} 节，去课表改掉
        </div>
        {list.map((l) => (
          <div className="lesson" key={l.recordId}>
            <span>{l.time.split(" ").slice(0, 2).join(" ")}</span>
            <span>{l.time.split(" ")[2]}</span>
            <span className="mut">
              {l.course}
              {l.students > 1 ? ` · ${l.students} 位学生` : ""}
            </span>
            <a href={l.url} target="_blank" rel="noreferrer">
              打开这节课 ↗
            </a>
          </div>
        ))}
      </div>
    );
  };
  const unknownLine = (
    <span className="unknown">
      <Icon.q />
      暂时查不到已排的课 ·{" "}
      <button className="link-btn" onClick={() => void reload()}>
        重试
      </button>
    </span>
  );

  function verdict(t: string, sid: string) {
    const s = studentOf(sid);
    const hit = pairs.find((p) => p.teacher === t && p.studentId === sid);
    const who = (
      <>
        {t} 和 {sName(s)}
      </>
    );
    if (hit) {
      const list = upcomingOf(hit);
      return (
        <div className="verdict no" role="status">
          <div className="v-head">
            <div className="v-mark">
              <Icon.ban />
            </div>
            <div>
              <b>不能排</b>
              <div className="v-sub">
                {who}
                {hit.reason ? ` · ${hit.reason}` : ""}
              </div>
            </div>
            <div className="act">
              {failedDel === hit.id ? (
                <span className="err-line" role="alert">
                  <Icon.warnS />
                  没删掉
                </span>
              ) : null}
              <button className="btn outline sm" id="unblock" onClick={() => void del(hit.id)}>
                {failedDel === hit.id ? "再试一次" : "移出黑名单"}
              </button>
            </div>
          </div>
          <div className="v-body">
            {lessonsOf(hit) === null ? unknownLine : list.length ? lessonsBlock(hit) : <div className="none-line">今天以后没有排这对的课</div>}
            <div className="v-meta">{justAdded === hit.id ? `${hit.addedBy} 刚刚加入` : `${hit.addedBy} 加于 ${fmtAddedAt(hit.addedAt)}`}</div>
          </div>
        </div>
      );
    }
    return (
      <div className="verdict ok" role="status">
        <div className="v-head">
          <div className="v-mark">
            <Icon.check />
          </div>
          <div>
            <b>可以排</b>
            <div className="v-sub">{who} 不在黑名单里</div>
          </div>
          <div className="act">
            <button className="btn outline sm" onClick={() => setAddFor({ teacher: t, studentId: sid })}>
              <Icon.ban />
              加入黑名单
            </button>
          </div>
        </div>
      </div>
    );
  }

  const colgroup = (
    <colgroup>
      <col style={{ width: by === "student" ? 230 : 140 }} />
      <col style={{ width: by === "student" ? 140 : 230 }} />
      <col />
      <col style={{ width: 170 }} />
      <col style={{ width: 170 }} />
      <col style={{ width: 120 }} />
    </colgroup>
  );

  function table() {
    const one = tChip ?? sChip;
    if (!rows.length) {
      const name = one ? (one.type === "t" ? one.id : sText(studentOf(one.id))) : "";
      let msg: string;
      if (view === "clash" && unknownInScope)
        return (
          <div className="empty slim">
            <h3 style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>{unknownLine}</h3>
          </div>
        );
      if (view === "clash") msg = one && q ? `${name} 的已排冲突里没有「${q}」` : one ? `${name} 没有已排的冲突课` : q ? `已排冲突里没有「${q}」` : "今天以后没有排到黑名单里的课";
      else if (one && q) msg = `${name} 的黑名单里没有「${q}」`;
      else if (one) msg = `${name} 没有黑名单，和谁都能排`;
      else msg = `没有找到「${q}」`;
      return (
        <div className="empty slim">
          <h3>{msg}</h3>
        </div>
      );
    }
    const byT = by === "teacher" || view === "clash";
    let last = "";
    return (
      <>
        {unknownInScope ? <div className="lessons-banner">{unknownLine}</div> : null}
        <div className="table">
          <table>
            {colgroup}
            <thead>
              <tr>
                <th>{byT ? "老师" : "学生"}</th>
                <th>{byT ? "学生" : "老师"}</th>
                <th>原因</th>
                <th>已排的课</th>
                <th>添加人</th>
                <th>
                  <span className="hide">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => {
                const st = studentOf(p.studentId, p);
                const k = byT ? p.teacher : st.id;
                const first = k !== last || view === "clash"; // 冲突视图按日期排，同一位老师不连续，每行都写
                last = k;
                const tBtn = (
                  <>
                    <button className="who" onClick={() => pick({ type: "t", id: p.teacher }, true)}>
                      {p.teacher}
                    </button>
                    {data && !data.teachers.includes(p.teacher) ? (
                      // 课表「老师」选项里没有这个名字（多半改名了）：这一对不会再触发提醒
                      <span className="missing">课表里没有</span>
                    ) : null}
                  </>
                );
                const sBtn = (
                  <button className="who" onClick={() => pick({ type: "s", id: p.studentId }, true)}>
                    {sName(st)}
                  </button>
                );
                const list = upcomingOf(p);
                const failed = failedDel === p.id;
                return [
                  <tr key={p.id} className={`${first ? "first" : "cont"} ${flash === p.id ? "flash" : ""} ${failed ? "failed" : ""}`}>
                    <td className="k">{first ? (byT ? tBtn : sBtn) : null}</td>
                    <td>{byT ? sBtn : tBtn}</td>
                    <td className="reason" title={p.reason}>
                      {p.reason || <span className="dash">—</span>}
                    </td>
                    <td>
                      {lessonsOf(p) === null ? (
                        <span className="unknown" aria-label="查不到">
                          <Icon.q />
                        </span>
                      ) : list.length ? (
                        <button className="tag-warn" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>
                          <Icon.warnS />
                          {list.length} 节 · 最近 {fmtDay(list[0].startsAt)}
                        </button>
                      ) : (
                        <span className="dash">—</span>
                      )}
                    </td>
                    <td className="by">{`${p.addedBy} · ${fmtAddedAt(p.addedAt)}`}</td>
                    <td className="x">
                      {failed ? (
                        <span className="row-err" role="alert">
                          <Icon.warnS />
                          没删掉 ·{" "}
                          <button className="link-btn" data-trash={p.id} onClick={() => void del(p.id)}>
                            重试
                          </button>
                        </span>
                      ) : (
                        <button className="icon-btn" data-trash={p.id} aria-label={`把${p.teacher}和${sText(st)}移出黑名单`} onClick={() => void del(p.id)}>
                          <Icon.trash />
                        </button>
                      )}
                    </td>
                  </tr>,
                  open === p.id && lessonsOf(p) !== null ? (
                    <tr className="sub" key={`${p.id}-sub`}>
                      <td />
                      <td colSpan={5}>{lessonsBlock(p)}</td>
                    </tr>
                  ) : null,
                ];
              })}
            </tbody>
          </table>
        </div>
        <div className="foot">{rows.length === pairs.length ? `共 ${pairs.length} 对` : `${rows.length} / ${pairs.length} 对`}</div>
      </>
    );
  }

  if (load === "denied") {
    return (
      <>
        <div className="denied-top">
          <div className="logo">菁</div>
          <b>菁仕教育</b>
          <span>排课黑名单</span>
        </div>
        <div className="denied">
          <div className="empty" style={{ border: 0, padding: 0 }}>
            <div className="ic">
              <Icon.lock />
            </div>
          </div>
          <h2>只有教务能看排课黑名单</h2>
          <p className="mut">请管理员在反馈工作台「管理员设置」里给你开通</p>
          <button className="btn outline" style={{ marginTop: 8 }} onClick={onSignOut}>
            换个账号登录
          </button>
        </div>
      </>
    );
  }

  const busy = load === "loading" || load === "error";
  const items = suggestions.items;
  const otherName = chips[0] ? (chips[0].type === "t" ? chips[0].id : sText(studentOf(chips[0].id))) : "";

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="logo">菁</div>
          <div>
            <b>菁仕教育</b>
            <span>排课黑名单</span>
          </div>
        </div>
        <nav className="nav">
          <button className={`nav-btn ${view === "all" ? "on" : ""}`} aria-current={view === "all" ? "page" : undefined} onClick={() => (setView("all"), setChips([]), setQ(""), setOpen(null))}>
            <Icon.ban />
            黑名单<span className="cnt">{busy ? "–" : pairs.length}</span>
          </button>
          <button className={`nav-btn ${view === "clash" ? "on" : ""}`} aria-current={view === "clash" ? "page" : undefined} onClick={() => (setView("clash"), setChips([]), setQ(""), setOpen(null))}>
            <Icon.warn />
            有已排冲突<span className={`cnt ${!busy && clashCount ? "warn" : ""}`}>{busy || (someUnknown && clashCount === 0) ? "–" : `${clashCount} 对`}</span>
          </button>
        </nav>
        <button className="me" onClick={onSignOut} title="退出登录" style={{ border: 0, background: "none", textAlign: "left" }}>
          <div className="avatar">{(data?.me ?? "教").slice(0, 1)}</div>
          <div>
            <b>{data?.me ?? "教务"}</b>
            <span>退出登录</span>
          </div>
        </button>
      </aside>
      <main>
        <div className="top">
          {view === "clash" ? (
            <>
              排课黑名单<span>/</span>
              <b>有已排冲突</b>
            </>
          ) : (
            <b>排课黑名单</b>
          )}
        </div>
        <div className="page">
          <div className="bar">
            <div className="search">
              <div
                className={`field ${off ? "off" : ""}`}
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest("[data-unchip]")) return;
                  focusSearch(true);
                }}
              >
                <Icon.search />
                {chips.map((c, i) => (
                  <span className="chip" key={c.type}>
                    <small>{c.type === "t" ? "老师" : "学生"}</small>
                    {c.type === "t" ? c.id : sName(studentOf(c.id))}
                    <button data-unchip aria-label={`去掉${c.type === "t" ? "老师" : "学生"}`} onClick={() => unchip(i)}>
                      <Icon.x />
                    </button>
                  </span>
                ))}
                <input
                  id="q"
                  ref={qRef}
                  role="combobox"
                  aria-label="搜老师或学生"
                  aria-autocomplete="list"
                  aria-controls="menu"
                  aria-expanded={menuOpen}
                  aria-activedescendant={menuOpen && active >= 0 ? `opt-${active}` : undefined}
                  aria-describedby={menuOpen && suggestions.more ? "menu-more" : undefined}
                  placeholder={placeholder}
                  value={q}
                  autoComplete="off"
                  disabled={off}
                  onChange={(e) => (setQ(e.target.value), setActive(-1), setMenu(true))}
                  onFocus={() => !quietFocus.current && chips.length < 2 && setMenu(true)}
                  onBlur={() => setTimeout(() => document.activeElement !== qRef.current && setMenu(false), 120)}
                  onKeyDown={(e) => {
                    // 中文输入法组词时方向键和回车归输入法
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    const n = items.length;
                    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
                      e.preventDefault();
                      setMenu(true);
                      setActive((a) => (a + (e.key === "ArrowDown" ? 1 : -1) + n) % n);
                    } else if (e.key === "Enter" && menuOpen && n) {
                      e.preventDefault();
                      const o = items[Math.max(active, 0)];
                      pick({ type: o.type, id: o.id });
                    } else if (e.key === "Backspace" && !q && chips.length) {
                      unchip(chips.length - 1);
                    } else if (e.key === "Escape") {
                      setMenu(false);
                      setActive(-1);
                    }
                  }}
                />
                {!both && !off ? (
                  <span className="kbd" aria-hidden="true">
                    /
                  </span>
                ) : null}
              </div>
              {menuOpen ? (
                <ul className="menu" id="menu" role="listbox" aria-label="候选">
                  {items.length === 0 ? (
                    <li className="none">没有叫「{q}」的老师或学生</li>
                  ) : (
                    items.map((o, i) => (
                      <MenuRow key={`${o.type}:${o.id}`} first={i === 0 || items[i - 1].type !== o.type} option={o} index={i} active={i === active} otherName={otherName} label={o.type === "t" ? o.id : sName(studentOf(o.id))} onPick={() => pick({ type: o.type, id: o.id })} />
                    ))
                  )}
                  {suggestions.more ? <li className="more" id="menu-more">还有 {suggestions.more} 位，继续输入名字或尾号</li> : null}
                </ul>
              ) : null}
            </div>
            {view !== "clash" && ((!both && pairs.length > 0) || off) ? (
              <div className="seg" role="group" aria-label="分组">
                <button aria-pressed={by === "teacher"} disabled={off} onClick={() => (setBy("teacher"), setOpen(null))}>
                  按老师
                </button>
                <button aria-pressed={by === "student"} disabled={off} onClick={() => (setBy("student"), setOpen(null))}>
                  按学生
                </button>
              </div>
            ) : null}
            <span style={{ flex: 1 }} />
            {!pairs.length && !chips.length && !off ? null : (
              <button
                className="btn"
                disabled={off}
                onClick={() => setAddFor({ teacher: tChip?.id, studentId: sChip?.id })}
              >
                <Icon.plus />
                加一对
              </button>
            )}
          </div>

          {load === "loading" ? (
            <div className="table">
              <table>
                {colgroup}
                <tbody>
                  {[56, 110, 150, 60, 80, 0].map((_, i) => (
                    <tr key={i}>
                      {[56, 110, 150, 60, 80].map((w, j) => (
                        <td key={j}>
                          <div className="sk" style={{ width: w }} />
                        </td>
                      ))}
                      <td />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : load === "error" ? (
            <div className="empty">
              <div className="ic">
                <Icon.cloud />
              </div>
              <h3>名单没加载出来</h3>
              <p>现在不能查也不能改，免得按旧名单排错</p>
              <button className="btn outline" onClick={() => void reload()}>
                <Icon.refresh />
                重试
              </button>
            </div>
          ) : tChip && sChip ? (
            verdict(tChip.id, sChip.id)
          ) : !pairs.length && !chips.length && !q ? (
            <div className="empty">
              <div className="ic">
                <Icon.ban />
              </div>
              <h3 style={{ marginBottom: 16 }}>还没有黑名单</h3>
              <button className="btn" onClick={() => setAddFor({})}>
                <Icon.plus />
                加入第一对
              </button>
            </div>
          ) : (
            table()
          )}
        </div>
      </main>

      {addFor && data ? (
        <AddDialog
          teachers={data.teachers.map((t) => ({ id: t, text: t, label: t }))}
          students={data.students.map((st) => ({ id: st.id, text: sText(st), label: sName(st) }))}
          pairs={pairs}
          initial={addFor}
          onSave={save}
          onClose={() => setAddFor(null)}
        />
      ) : null}

      <div className={`toast ${toast ? "show" : ""}`} role="status" aria-live="polite" onMouseEnter={() => setToastHover(true)} onMouseLeave={() => setToastHover(false)} onFocus={() => setToastHover(true)} onBlur={() => setToastHover(false)}>
        <span>{toast?.text}</span>
        <button onClick={runToast} tabIndex={toast ? 0 : -1}>
          {toast?.label}
          {toast?.undoable ? <kbd>{isMac ? "⌘Z" : "Ctrl+Z"}</kbd> : null}
        </button>
      </div>
    </div>
  );
}

function MenuRow(props: { first: boolean; option: Option; index: number; active: boolean; otherName: string; label: ReactNode; onPick: () => void }) {
  const { option: o } = props;
  return (
    <>
      {props.first ? (
        <li className="grp" role="presentation">
          {o.type === "t" ? "老师" : "学生"}
        </li>
      ) : null}
      <li
        className="opt"
        role="option"
        id={`opt-${props.index}`}
        aria-selected={props.active}
        onMouseDown={(e) => {
          e.preventDefault();
          props.onPick();
        }}
      >
        {props.label}
        {o.hit === true ? (
          <span className="n no">
            <Icon.banS />和{props.otherName}不能排
          </span>
        ) : o.hit === null && o.n ? (
          <span className="n">{o.n} 位不能排</span>
        ) : null}
      </li>
    </>
  );
}
