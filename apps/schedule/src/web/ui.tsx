import { matches } from "@/domain/pinyin";
import { Ban, Check, ChevronLeft, ChevronRight, ChevronsUpDown, Flag, House, MessageCircle, MessagesSquare, Minus, Moon, PencilLine, Plus, Presentation, Search, TriangleAlert, User, Users, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { DAY, WEEKDAYS, addMonths, dateKey, dayLabel, dayStart, fromMinutes, monthKey, monthRange, weekStart, weekday } from "@/domain/time";
import type { Kind, Person } from "@/domain/types";

/** 每一类有自己的图形，灰度下也分得开 */
const GLYPH: Record<Kind, typeof User> = { one: User, group: Users, drill: PencilLine, evening: Moon, exam: Flag, team: Presentation, duo: MessagesSquare, parent: House, consult: MessageCircle, block: Ban };
export function Glyph({ kind, size = 12 }: { kind: Kind; size?: number }) { const I = GLYPH[kind]; return <I size={size} strokeWidth={2.2} aria-hidden />; }

/** 单选组：左右方向键换，焦点跟着走 */
export function arrow<T>(e: KeyboardEvent<HTMLElement>, ids: T[], value: T, onChange: (v: T) => void) {
  const d = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[e.key];
  if (!d) return;
  e.preventDefault();
  const k = (ids.indexOf(value) + d + ids.length) % ids.length;
  onChange(ids[k]);
  (e.currentTarget.querySelectorAll("[role=radio]")[k] as HTMLElement).focus();
}
export function Segmented<T extends string>({ value, options, onChange, label, wide }: { value: T; options: { id: T; label: ReactNode }[]; onChange: (v: T) => void; label: string; wide?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number }>();
  // 弹层里第一次量不到宽度、标签里的数字会变，所以跟着尺寸重量
  useLayoutEffect(() => {
    const el = root.current?.querySelector<HTMLElement>("[aria-checked=true]");
    if (!el) return;
    const measure = () => setThumb({ x: el.offsetLeft, w: el.offsetWidth });
    measure();
    const o = new ResizeObserver(measure);
    o.observe(el, { box: "border-box" });
    return () => o.disconnect();
  }, [value, options.length]);
  return (
    <div className={`seg${wide ? " wide" : ""}`} role="radiogroup" aria-label={label} ref={root} onKeyDown={(e) => arrow(e, options.map((o) => o.id), value, onChange)}>
      {thumb && <i className="seg-thumb" style={{ transform: `translateX(${thumb.x}px)`, width: thumb.w }} />}
      {options.map((o) => <button type="button" key={o.id} role="radio" aria-checked={o.id === value} tabIndex={o.id === value ? 0 : -1} onClick={() => onChange(o.id)}>{o.label}</button>)}
    </div>
  );
}

/** 从某个按钮长出来的浮层。放在最顶层，不会被面板裁掉；点外面、按 Esc 就收 */
/** 点空白处是为了关掉弹层，那一下不能再当成「在这里新建」 */
let shutAt = 0;
export const justShut = () => Date.now() - shutAt < 500;
export function Pop({ at, onClose, children, className = "", side = "below", label, list, focus }: { focus?: boolean; at: RefObject<HTMLElement | null> | HTMLElement; onClose: (esc?: boolean) => void; children: ReactNode; className?: string; side?: "below" | "beside"; label?: string; list?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const shut = useRef(onClose); shut.current = onClose;
  const now = useRef(at), again = useRef(() => {}); now.current = at;
  const anchor = () => (now.current instanceof HTMLElement ? now.current : now.current.current);
  // 改了日期，那节课换了格子：等它滑到位再贴过去
  useEffect(() => { again.current(); const t = setTimeout(() => again.current(), 340); return () => clearTimeout(t); }, [at]);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showPopover();
    const from = document.activeElement as HTMLElement | null;
    if (focus) el.focus({ preventScroll: true });
    const place = () => {
      const a = anchor()?.getBoundingClientRect();
      if (a && !a.width) return;
      if (!a || innerWidth <= 600) { el.style.cssText = ""; return; }
      const w = el.offsetWidth, h = el.offsetHeight, gap = 6, pad = 10;
      let x = a.left, y = a.bottom + gap, from = "top left";
      if (side === "beside") { x = a.right + 10; y = a.top - 12; from = "left top"; if (x + w > innerWidth - pad) { x = a.left - w - 10; from = "right top"; } if (x < pad) { x = Math.min(Math.max(a.left, pad), innerWidth - w - pad); y = a.bottom + gap; from = "top"; } }
      else if (y + h > innerHeight - pad && a.top - gap - h > pad) { y = a.top - gap - h; from = "bottom left"; }
      el.style.left = `${Math.max(pad, Math.min(x, innerWidth - w - pad))}px`;
      el.style.top = `${Math.max(pad, Math.min(y, innerHeight - h - pad))}px`;
      el.style.transformOrigin = from;
      if (list) el.style.minWidth = `${a.width}px`;
    };
    place(); again.current = place;
    const o = new ResizeObserver(place); o.observe(el);
    const out = (e: PointerEvent) => { const t = e.target as Node; if (!el.contains(t) && !anchor()?.contains(t)) { shutAt = Date.now(); shut.current(); } };
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key !== "Escape" || el.querySelector("[popover]:popover-open")) return; e.preventDefault(); e.stopPropagation(); shut.current(true); };
    const roll = (e: Event) => { if (!el.contains(e.target as Node)) place(); };
    document.addEventListener("pointerdown", out, true); document.addEventListener("keydown", esc, true); addEventListener("scroll", roll, true); addEventListener("resize", place);
    return () => { if (focus && (el.contains(document.activeElement) || document.activeElement === document.body)) (anchor()?.isConnected ? anchor() : from)?.focus({ preventScroll: true }); o.disconnect(); document.removeEventListener("pointerdown", out, true); document.removeEventListener("keydown", esc, true); removeEventListener("scroll", roll, true); removeEventListener("resize", place); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <div ref={ref} popover="manual" tabIndex={focus ? -1 : undefined} className={`pop ${className}`} role={label ? "dialog" : undefined} aria-label={label}>{children}</div>;
}

/** 弹出式选择：点开一列，当前那项打勾 */
export function Select<T extends string>({ value, options, onChange, label, className = "", disabled, text }: { /** 按钮上写动作而不是当前值 */ text?: string; value: T; options: { id: T; label: string; note?: string }[]; onChange: (v: T) => void; label: string; className?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
  const ref = useRef<HTMLButtonElement>(null), list = useRef<HTMLUListElement>(null);
  const cur = options.find((o) => o.id === value);
  const show = () => { setI(Math.max(0, options.findIndex((o) => o.id === value))); setOpen(true); };
  useEffect(() => { if (open) list.current?.querySelector("[data-on=true]")?.scrollIntoView({ block: "nearest" }); }, [i, open]);
  const pick = (v: T) => { onChange(v); setOpen(false); ref.current?.focus(); };
  return <>
    <button type="button" ref={ref} className={`popup ${className}`} disabled={disabled} role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-label={label} onClick={() => (open ? setOpen(false) : show())}
      onKeyDown={(e) => { const d = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0; if (d) { e.preventDefault(); if (!open) show(); else setI((i + d + options.length) % options.length); } else if (open && e.key === "Enter") { e.preventDefault(); pick(options[i].id); } }}><span>{text ?? cur?.label ?? "选择"}</span><ChevronsUpDown size={13} strokeWidth={2.4} aria-hidden /></button>
    {open && <Pop at={ref} list onClose={() => setOpen(false)} className="list"><ul tabIndex={-1} role="listbox" aria-label={label} ref={list}>{options.map((o, k) => <li key={o.id} role="option" aria-selected={o.id === value} data-on={k === i} onMouseEnter={() => setI(k)} onClick={() => pick(o.id)}><i>{o.id === value && <Check size={14} strokeWidth={2.6} />}</i><b>{o.label}</b>{o.note && <span>{o.note}</span>}</li>)}</ul></Pop>}
  </>;
}

/** 选好一格就跳到下一个还空着的格子，一路填下去不用摸鼠标 */
function hop(from: HTMLElement | null) {
  const all = [...(from?.closest(".rows")?.querySelectorAll<HTMLInputElement>("input[role=combobox]") ?? [])], next = all.slice(all.indexOf(from as HTMLInputElement) + 1).find((x) => !x.value);
  if (next) setTimeout(() => { next.focus(); next.click(); }, 0);
}

/** 能打字也能选的一格：科目、名称。没有的名字要点一下「用新名称」才算数，免得打错字多出一个科目 */
export function Combo({ value, groups, onChange, label, placeholder, free = "新名称" }: { value: string; groups: { name: string; items: string[] }[]; onChange: (v: string) => void; label: string; placeholder: string; free?: string }) {
  const [q, setQ] = useState<string | null>(null);
  const [i, setI] = useState(0);
  const box = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), list = useRef<HTMLUListElement>(null), id = useId();
  const k = (q ?? "").trim().toLowerCase(), seen = new Set<string>();
  const shown = groups.map((g) => ({ name: g.name, items: g.items.filter((x) => !seen.has(x) && seen.add(x) && matches(x, k)) })).filter((g) => g.items.length);
  const flat = shown.flatMap((g) => g.items).slice(0, 80), extra = k && !flat.some((x) => x.toLowerCase() === k) ? q!.trim() : "", rows = [...flat, ...(extra ? [extra] : [])];
  const open = q !== null;
  useEffect(() => { if (open) list.current?.querySelector("[data-on=true]")?.scrollIntoView({ block: "nearest" }); }, [i, open]);
  const pick = (v: string) => { onChange(v); setQ(null); hop(input.current); };
  let n = -1;
  return (
    <div className="combo" ref={box}>
      <input ref={input} role="combobox" aria-expanded={open} aria-controls={id} aria-label={label} autoComplete="off" value={q ?? value} placeholder={value || placeholder} onClick={() => { if (!open) { setQ(""); setI(0); } }}
        onChange={(e) => { setQ(e.target.value); setI(0); }} onBlur={() => setQ(null)}
        onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!open) setQ(""); else setI(Math.max(0, Math.min(i + (e.key === "ArrowDown" ? 1 : -1), rows.length - 1))); } else if (e.key === "Enter" && open) { e.preventDefault(); if (rows[i]) pick(rows[i]); } }} />
      {value && !open ? <button type="button" className="clear" aria-label={`清掉${label}`} onClick={() => { onChange(""); input.current?.focus(); setQ(""); }}><X size={13} strokeWidth={2.6} /></button> : <ChevronsUpDown size={13} strokeWidth={2.4} aria-hidden />}
      {open && rows.length > 0 && <Pop at={box} list onClose={() => setQ(null)} className="list"><ul tabIndex={-1} role="listbox" id={id} aria-label={label} ref={list} onPointerDown={(e) => e.preventDefault()}>
        {shown.map((g) => <li key={g.name} role="presentation" className="gr">{g.name && <h4>{g.name}</h4>}<ul role="presentation">{g.items.map((x) => { const at = ++n; return <li key={x} role="option" aria-selected={x === value} data-on={at === i} onMouseEnter={() => setI(at)} onClick={() => pick(x)}><i>{x === value && <Check size={14} strokeWidth={2.6} />}</i><b>{x}</b></li>; })}</ul></li>)}
        {extra && <li role="option" aria-selected={false} className="new" data-on={i === rows.length - 1} onMouseEnter={() => setI(rows.length - 1)} onClick={() => pick(extra)}><i><Plus size={14} strokeWidth={2.6} /></i><b>{extra}</b><span>{free}</span></li>}
      </ul></Pop>}
    </div>
  );
}

/** 一个月的小日历：侧栏跳日期、选日期、重复预览、手机月视图都用它 */
export function MonthCal({ month, setMonth, now, value, marks, onPick, minDay, maxDay, plain, big }: { month: string; setMonth?: (m: string) => void; now: number; value?: number | null; marks?: (d: number) => { on?: boolean; off?: boolean; bad?: boolean; dots?: number; soft?: boolean; label?: string } | undefined; onPick: (d: number) => void; minDay?: number; maxDay?: number; plain?: boolean; big?: boolean }) {
  const [from, to] = monthRange(month), start = weekStart(from), weeks = Math.ceil((to - start) / DAY / 7), grid = useRef<HTMLDivElement>(null);
  // 整个月只占一次 Tab，里面用方向键走，走出这个月就翻页
  const stop = value && value >= from && value < to ? dayStart(value) : dayStart(now) >= from && dayStart(now) < to ? dayStart(now) : from;
  const walk = (e: KeyboardEvent<HTMLElement>) => {
    const n = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[e.key], at = Number((e.target as HTMLElement).dataset.d);
    if (!n || !at) return;
    e.preventDefault();
    const to1 = at + n * DAY, go = () => grid.current?.querySelector<HTMLElement>(`[data-d="${to1}"]:not(.out)`)?.focus();
    if (to1 >= from && to1 < to) go(); else if (setMonth) { setMonth(monthKey(to1)); setTimeout(go, 30); }
  };
  return (
    <div className={`mc${big ? " big" : ""}`}>
      {!plain && <header><b>{month.slice(0, 4)}年{Number(month.slice(5))}月</b><button type="button" className="icon" aria-label="上个月" onClick={() => setMonth?.(addMonths(month, -1))}><ChevronLeft size={16} /></button><button type="button" className="icon" aria-label="下个月" onClick={() => setMonth?.(addMonths(month, 1))}><ChevronRight size={16} /></button></header>}
      <div className="mc-w" aria-hidden>{WEEKDAYS.map((w) => <span key={w}>{w.slice(1)}</span>)}</div>
      <div className="mc-d" key={month} ref={grid} onKeyDown={walk}>{Array.from({ length: weeks * 7 }, (_, i) => { const d = start + i * DAY, out = d < from || d >= to, m = marks?.(d);
        return <button type="button" key={d} data-d={d} tabIndex={d === stop ? 0 : -1} disabled={(minDay !== undefined && d < minDay) || (maxDay !== undefined && d > maxDay)} className={`${out ? "out " : ""}${d === dayStart(now) ? "today " : ""}${d === value || m?.on ? "sel " : ""}${m?.off ? "off " : ""}${m?.bad ? "bad" : ""}`} aria-current={d === value ? "date" : undefined} aria-label={`${dayLabel(d)}${m?.label ? `，${m.label}` : ""}`} onClick={() => onPick(d)}><b>{Number(dateKey(d).slice(8))}</b>{m?.dots !== undefined && <i className={m.soft ? "soft" : undefined}>{Array.from({ length: Math.min(3, m.dots) }, (_, k) => <u key={k} />)}</i>}</button>; })}</div>
    </div>
  );
}
export function DatePick({ value, onChange, now, label = "日期", min, max, year }: { value: number; onChange: (d: number) => void; now: number; label?: string; min?: number; max?: number; year?: boolean }) {
  const [open, setOpen] = useState(false), [m, setM] = useState(monthKey(value)), ref = useRef<HTMLButtonElement>(null);
  return <><button type="button" ref={ref} className="popup date" aria-label={`${label} ${dayLabel(value)}`} aria-expanded={open} onClick={() => { setM(monthKey(value)); setOpen(!open); }}
    onKeyDown={(e) => { const d = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0; if (d && !open) { e.preventDefault(); const next = value + d * DAY; if ((min === undefined || next >= min) && (max === undefined || next <= max)) onChange(next); } }}><span>{year ? `${dateKey(value).slice(0, 4)}年` : ""}{dayLabel(value)} {WEEKDAYS[weekday(value)]}</span></button>
    {open && <Pop at={ref} onClose={() => setOpen(false)} label={label} className="cal"><MonthCal month={m} setMonth={setM} now={now} value={dayStart(value)} minDay={min} maxDay={max} onPick={(d) => { onChange(d); setOpen(false); ref.current?.focus(); }} /></Pop>}</>;
}

/** 认「1730」「17:30」「9」「5点半」 */
export function readTime(v: string): number | null {
  const t = v.trim().replace(/[：点时]/g, ":").replace(/半/, "30").replace(/分/, ""), m = /^(\d{1,2}):?(\d{2})?:?$/.exec(t) ?? /^(\d{1,2}):(\d{1,2})$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]) * 60 + Number(m[2] ?? 0);
  return n <= 24 * 60 - 1 && Number(m[2] ?? 0) < 60 ? n : null;
}
/** 时间：点开选，也能直接打；上下键一次 15 分钟 */
export function TimePick({ value, onChange, label, from }: { value: number; onChange: (min: number) => void; label: string; from?: number }) {
  const [q, setQ] = useState<string | null>(null), box = useRef<HTMLInputElement>(null), list = useRef<HTMLUListElement>(null);
  const open = q !== null, base = from !== undefined ? from + 15 : 7 * 60;
  const steps = Array.from({ length: Math.max(0, Math.floor((23 * 60 + 45 - base) / 15) + 1) }, (_, i) => base + i * 15);
  useLayoutEffect(() => { if (open) list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "center" }); }, [open]);
  const len = (m: number) => { const d = m - from!; return d < 60 ? `${d} 分钟` : `${Math.round((d / 60) * 100) / 100} 小时`; };
  const toast = useToast(), off = useRef(false);
  // 打完点别处也算数；认不出来就说一声，不要悄悄跳回原来的
  const done = () => { if (off.current) { off.current = false; return; } const n = q ? readTime(q) : null; if (n !== null && n !== value) onChange(n); else if (q && n === null) toast({ text: `「${q}」不是时间，还是 ${fromMinutes(value)}`, bad: true }); setQ(null); };
  return <><input ref={box} className="popup time" inputMode="numeric" aria-label={label} value={q ?? fromMinutes(value)} onFocus={(e) => e.target.select()} onClick={() => { if (!open) setQ(fromMinutes(value)); }} onChange={(e) => setQ(e.target.value)} onBlur={done}
    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); done(); } if (e.key === "Escape" && open) setQ(null); const d = e.key === "ArrowDown" ? 15 : e.key === "ArrowUp" ? -15 : 0; if (d) { e.preventDefault(); const n = Math.max(0, Math.min(23 * 60 + 45, (q !== null ? readTime(q) ?? value : value) + d)); setQ(q === null ? null : fromMinutes(n)); onChange(n); } }} />
    {open && steps.length > 0 && <Pop at={box} onClose={(esc) => (esc ? setQ(null) : done())} className="list times"><ul tabIndex={-1} role="listbox" aria-label={label} ref={list} onPointerDown={(e) => e.preventDefault()}>{steps.map((m) => <li key={m} role="option" aria-selected={m === value} data-on={m === value} onClick={() => { onChange(m); setQ(null); }}><b>{fromMinutes(m)}</b>{from !== undefined && <span>{len(m)}</span>}</li>)}</ul></Pop>}</>;
}
export const Switch = ({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) => <button type="button" role="switch" className="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}><i /></button>;
export const Stepper = ({ value, onChange, min = 1, max = 60, label }: { value: number; onChange: (v: number) => void; min?: number; max?: number; label: string }) => <span className="stepper" role="group" aria-label={label}><button type="button" aria-label="减一" disabled={value <= min} onClick={() => onChange(value - 1)}><Minus size={14} strokeWidth={2.4} /></button><b aria-live="polite">{value}</b><button type="button" aria-label="加一" disabled={value >= max} onClick={() => onChange(value + 1)}><Plus size={14} strokeWidth={2.4} /></button></span>;

/** 浮在页面上的右侧面板。Esc 关、焦点圈在里面，关上后回到原来的位置 */
export function Sheet({ title, onClose, children, footer, dirty, head, onSubmit, onSave, saveHint }: { /** ⌘回车 */ onSubmit?: () => void; onSave?: () => void; saveHint?: string; dirty?: boolean; title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; head?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [leaving, setLeaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const close = useCallback(() => { setLeaving(true); setTimeout(onClose, document.documentElement.dataset.motion === "on" ? 200 : 0); }, [onClose]);
  const leave = () => (dirty ? setAsking(true) : close());
  useEffect(() => { const d = ref.current!, from = document.activeElement as HTMLElement | null; if (!d.open) d.showModal();
    d.querySelector<HTMLElement>(".sheet-in")?.focus();
    const back = () => { const id = from?.dataset.flip?.split("@")[0]; (id ? document.querySelector<HTMLElement>(`[data-flip="${CSS.escape(from!.dataset.flip!)}"]`) ?? document.querySelector<HTMLElement>(`[data-flip="${CSS.escape(id)}"], [data-flip^="${CSS.escape(id)}@"]`) : from)?.focus({ preventScroll: true }); };
    // 改过时间的块会换地方重画，等它画好再找一次
    return () => { back(); setTimeout(() => { if (document.activeElement === document.body) back(); }, 500); }; }, []);
  // 双击空白打开面板时，第二下落在背景上，不能当成「点外面关掉」
  const born = useRef(Date.now());
  // 手机上按住往下拉就关
  const pull = useRef<{ y: number; d: number } | null>(null);
  const grab = (e: React.TouchEvent) => { const t = e.target as Element; pull.current = matchMedia("(max-width: 900px)").matches && !t.closest("input, textarea, .pop") && (t.closest("header") || ref.current!.querySelector(".sheet-body")!.scrollTop <= 0) ? { y: e.touches[0].clientY, d: 0 } : null; };
  const drag = (e: React.TouchEvent) => { const p = pull.current; if (!p) return; p.d = Math.max(0, e.touches[0].clientY - p.y); ref.current!.style.transition = "none"; ref.current!.style.transform = p.d > 6 ? `translateY(${p.d}px)` : ""; };
  const drop = () => { const p = pull.current, el = ref.current!; pull.current = null; if (!p) return; el.style.transition = "transform .24s cubic-bezier(.2,.8,.2,1)"; if (p.d > 80 && !dirty) { el.style.transform = "translateY(100%)"; setTimeout(onClose, 200); } else { el.style.transform = ""; if (p.d > 80) leave(); } };
  return createPortal(
    <dialog ref={ref} onTouchStart={grab} onTouchMove={drag} onTouchEnd={drop} onKeyDown={(e) => { if (onSubmit && e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSubmit(); } }} className={`sheet${leaving ? " leaving" : ""}`} onCancel={(e) => { e.preventDefault(); leave(); }} onMouseDown={(e) => { if (e.target === ref.current && Date.now() - born.current > 500) leave(); }}>
      <div className="sheet-in" tabIndex={-1}>
        <header><h2>{title}</h2>{head}<button className="icon round" onClick={leave} aria-label="关闭"><X size={16} strokeWidth={2.4} /></button></header>
        <div className="sheet-body">{children}</div>
        {asking ? <footer className="asking" role="alertdialog" aria-label="还没保存"><div className="ask-msg"><b>改动还没保存</b>{!onSave && saveHint && <span className="why">{saveHint}</span>}</div><div className="grow" /><button className="btn" onClick={close}>不保存</button><button className="btn" autoFocus={!onSave} onClick={() => setAsking(false)}>继续改</button>{onSave && <button className="btn primary" autoFocus onClick={() => { setAsking(false); onSave(); }}>保存</button>}</footer> : footer && <footer>{footer}</footer>}
      </div>
    </dialog>, document.body);
}

interface ToastItem { /** 设置类的撤回只在提示条上，不进 ⌘Z */ solo?: boolean; id: number; text: string; action?: { label: string; run: () => void }; bad?: boolean; back?: boolean }
const ToastCtx = createContext<(t: Omit<ToastItem, "id">) => void>(() => {});
/** AI 面板里说「撤回刚才的」用：退一步，没有可退的返回 false */
export const undoLast = { run: () => false };
export const useToast = () => useContext(ToastCtx);
export function Toasts({ children }: { children: ReactNode }) {
  const [items, set] = useState<ToastItem[]>([]);
  const n = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  // 弹窗在浏览器最顶层，提示也要升上去才不会被盖住
  useEffect(() => { const el = box.current; if (!el?.showPopover) return; if (el.matches(":popover-open")) el.hidePopover(); if (items.length) el.showPopover(); }, [items]);
  // 能撤回的一步步记着：⌘Z 从最近的往回退；提示条没了也还能退
  const steps = useRef<{ run: () => void }[]>([]), after = useRef(false);
  const undo = useCallback((x = steps.current.at(-1)) => { if (!x) return; steps.current = steps.current.filter((y) => y !== x); after.current = true; x.run(); }, []);
  undoLast.run = () => { if (!steps.current.length) return false; undo(); return true; };
  const push = useCallback((t: Omit<ToastItem, "id">) => {
    const id = ++n.current, back = !!t.action && !t.solo && /^(撤回|收回)/.test(t.action.label);
    let item: ToastItem = { ...t, id };
    if (back) { const step = { run: t.action!.run }; steps.current = [...steps.current, step].slice(-20); item = { ...item, back, action: { label: t.action!.label, run: () => undo(step) } }; }
    else if (after.current && !t.bad && steps.current.length) item = { ...item, back: true, action: { label: "再撤一步", run: () => undo() } };
    after.current = false;
    // 只留最新一条，叠起来会盖住课表；没做成的提示不能把上一次的「撤回」盖掉
    set((x) => [...(t.bad ? x.filter((i) => i.back).slice(-1) : []), item]);
    setTimeout(() => set((x) => x.filter((i) => i.id !== id)), t.action ? 8000 : 4000);
  }, [undo]);
  useEffect(() => { const f = (e: globalThis.KeyboardEvent) => { if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== "z" || !steps.current.length || (e.target as Element).closest?.("input, textarea, dialog")) return; e.preventDefault(); undo(); }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, [undo]);
  return <ToastCtx.Provider value={push}>{children}
    <div className="toasts" role="status" popover="manual" ref={box}>{items.map((t) => (
      <div key={t.id} className={`toast${t.bad ? " bad" : ""}`}>{t.bad ? <TriangleAlert size={16} /> : <Check size={16} strokeWidth={2.6} />}<span>{t.text}</span>
        {t.action && <button onClick={() => { t.action!.run(); set((x) => x.filter((i) => i.id !== t.id)); }}>{t.action.label}</button>}</div>))}
    </div></ToastCtx.Provider>;
}

/** 选人：输入几个字就筛，回车选第一个。multi 时已选的变成可删的小块 */
export function PeoplePicker({ people, value, onChange, multi, placeholder, label, compact, max, quick, keep, picked }: { /** 选过的不在这里显示时，打开名单时在框里提示 */ picked?: string[]; /** 一次加好几位：选完名单不收，接着打下一个 */ keep?: boolean; people: Person[]; value: string[]; onChange: (v: string[]) => void; multi?: boolean; placeholder: string; label: string; compact?: boolean; max?: number; quick?: { label: string; run: () => void } }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const byId = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const hits = useMemo(() => {
    const k = q.trim().toLowerCase();
    return people.filter((p) => p.active && !(multi && value.includes(p.id)) && !picked?.includes(p.id) && matches(`${p.name}${p.code ?? ""}${p.subjects?.join("") ?? ""}`, k)).slice(0, 60);
  }, [q, people, value, multi, picked]);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { if (open) list.current?.querySelector("[data-on=true]")?.scrollIntoView({ block: "nearest" }); }, [i, open]);
  const choose = (p: Person) => { onChange(multi ? [...value, p.id] : [p.id]); setQ(""); setI(0); if ((!multi && !keep) || (max && value.length + 1 >= max)) { setOpen(false); hop(input.current); } else if (q) setOpen(false); }; // 打字选的：名单先收起，不盖住下面几栏，接着打字又会出来
  const single = !multi && value[0] ? byId.get(value[0])?.name ?? value[0] : "", full = !!max && value.length >= max;
  return (
    <div className={`picker${compact ? " compact" : ""}`} ref={box}>
      <div className="picker-box" onClick={() => input.current?.focus()}>
        {compact && <Search size={14} strokeWidth={2.4} aria-hidden />}
        {multi && value.map((v) => <span className="token" key={v}>{byId.get(v)?.name ?? v}<button type="button" aria-label={`去掉${byId.get(v)?.name ?? v}`} onClick={(e) => { e.stopPropagation(); onChange(value.filter((x) => x !== v)); }}><X size={11} strokeWidth={2.6} /></button></span>)}
        {!full && <input ref={input} role="combobox" aria-expanded={open} aria-controls={id} aria-label={label} autoComplete="off" value={open ? q : multi ? q : single} placeholder={open && single ? single : multi && value.length ? "再加一位" : open && picked?.length ? `已选 ${picked.map((v) => byId.get(v)?.name.split(" ")[0] ?? v).join("、")}` : placeholder}
          onFocus={(e) => { if (!e.target.dataset.quiet) setOpen(true); delete e.target.dataset.quiet; }} onClick={() => setOpen(true)} onBlur={() => { setOpen(false); setQ(""); }} onChange={(e) => { setQ(e.target.value); setOpen(true); setI(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setI((x) => Math.min(x + 1, hits.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setI((x) => Math.max(x - 1, 0)); }
            else if (e.key === "Enter" && open && keep && !q && i === 0 && (picked ?? value).length) { e.preventDefault(); setOpen(false); } // 选完再按回车是「好了」，不是再加排第一的那位
            else if (e.key === "Enter" && open && hits[i]) { e.preventDefault(); choose(hits[i]); }
            else if (e.key === "Backspace" && !q && multi && value.length) onChange(value.slice(0, -1));
          }} />}
        {compact && value.length > 0 ? <button type="button" className="clear" aria-label="看全部" onClick={(e) => { e.stopPropagation(); onChange([]); }}><X size={12} strokeWidth={2.6} /></button> : !compact && !full && <ChevronsUpDown size={13} strokeWidth={2.4} aria-hidden />}
      </div>
      {open && !full && <Pop at={box} list onClose={() => setOpen(false)} className="list"><ul tabIndex={-1} id={id} role="listbox" aria-label={label} ref={list} onPointerDown={(e) => e.preventDefault()}>
        {quick && !q && <li role="option" aria-selected={false} className="new" onClick={() => { quick.run(); setOpen(false); }}><i><Users size={14} /></i><b>{quick.label}</b></li>}
        {hits.map((p, k) => <li key={p.id} role="option" aria-selected={value.includes(p.id)} data-on={k === i} onMouseEnter={() => setI(k)} onClick={() => choose(p)}><b>{p.name}</b><span>{p.role === "teacher" ? p.subjects?.slice(0, 2).join("、") : p.code}</span></li>)}
        {!hits.length && <li className="none">没有找到「{q}」</li>}
      </ul>{keep && !q && <button type="button" tabIndex={-1} className="list-done" onPointerDown={(e) => e.preventDefault()} onClick={() => setOpen(false)}>选好了</button>}</Pop>}
    </div>
  );
}

/** 删了找不回来的操作：点一下先变成确认，4 秒不点就变回去 */
export function SureButton({ className = "btn sm", label, sure, disabled, onSure, children }: { className?: string; label?: string; sure: string; disabled?: boolean; onSure: () => void; children: ReactNode }) {
  const [armed, setArmed] = useState(false), at = useRef(0);
  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(false), 4000); return () => clearTimeout(t); }, [armed]);
  return <button type="button" className={armed ? `${className.replace("ghost", "")} danger` : className} aria-label={armed ? sure : label} disabled={disabled} onBlur={() => setArmed(false)} onClick={() => { if (!armed) { at.current = Date.now(); setArmed(true); } else if (Date.now() - at.current > 500) { setArmed(false); onSure(); } }}>{armed ? sure : children}</button>;
}

export const Skeleton = ({ rows = 6 }: { rows?: number }) => <div className="skeleton" aria-label="加载中">{Array.from({ length: rows }, (_, i) => <i key={i} style={{ width: `${92 - ((i * 17) % 38)}%` } as CSSProperties} />)}</div>;
export function Failed({ text, retry }: { text: string; retry: () => void }) { return <div className="empty"><p>{text}</p><button className="btn" onClick={retry}>再试一次</button></div>; }
export const ConflictMark = ({ label = "撞课" }: { label?: string }) => <span className="mark stop"><TriangleAlert size={12} strokeWidth={2.4} />{label}</span>;
