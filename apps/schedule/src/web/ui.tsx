import { Ban, Check, ChevronDown, Flag, House, MessageCircle, MessagesSquare, Moon, PencilLine, Presentation, Search, TriangleAlert, User, Users, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Kind, Person } from "@/domain/types";

/** 每一类有自己的图形，灰度下也分得开 */
const GLYPH: Record<Kind, typeof User> = { one: User, group: Users, drill: PencilLine, evening: Moon, exam: Flag, team: Presentation, duo: MessagesSquare, parent: House, consult: MessageCircle, block: Ban };
export function Glyph({ kind, size = 12 }: { kind: Kind; size?: number }) { const I = GLYPH[kind]; return <I size={size} strokeWidth={2.2} aria-hidden />; }

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { id: T; label: ReactNode }[]; onChange: (v: T) => void; label: string }) {
  const root = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number }>();
  // 弹层里第一次量不到宽度、标签里的数字会变，所以跟着尺寸重量
  useLayoutEffect(() => {
    const el = root.current?.querySelector<HTMLElement>("[aria-checked=true]");
    if (!el) return;
    const measure = () => setThumb({ x: el.offsetLeft, w: el.offsetWidth });
    measure();
    const o = new ResizeObserver(measure);
    o.observe(el);
    return () => o.disconnect();
  }, [value, options.length]);
  return (
    <div className="seg" role="radiogroup" aria-label={label} ref={root}>
      {thumb && <i className="seg-thumb" style={{ transform: `translateX(${thumb.x}px)`, width: thumb.w }} />}
      {options.map((o) => <button key={o.id} role="radio" aria-checked={o.id === value} onClick={() => onChange(o.id)}>{o.label}</button>)}
    </div>
  );
}

/** 浮在页面上的右侧面板。Esc 关、焦点圈在里面，关上后回到原来的位置 */
export function Sheet({ title, onClose, children, footer, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [leaving, setLeaving] = useState(false);
  const close = useCallback(() => { setLeaving(true); setTimeout(onClose, document.documentElement.dataset.motion === "on" ? 180 : 0); }, [onClose]);
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); }, []);
  return createPortal(
    <dialog ref={ref} className={`sheet${wide ? " wide" : ""}${leaving ? " leaving" : ""}`} onCancel={(e) => { e.preventDefault(); close(); }} onMouseDown={(e) => { if (e.target === ref.current) close(); }}>
      <div className="sheet-in">
        <header><h2>{title}</h2><button className="icon" onClick={close} aria-label="关闭"><X size={18} /></button></header>
        <div className="sheet-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </dialog>, document.body);
}

interface ToastItem { id: number; text: string; action?: { label: string; run: () => void }; bad?: boolean }
const ToastCtx = createContext<(t: Omit<ToastItem, "id">) => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function Toasts({ children }: { children: ReactNode }) {
  const [items, set] = useState<ToastItem[]>([]);
  const n = useRef(0);
  const push = useCallback((t: Omit<ToastItem, "id">) => {
    const id = ++n.current;
    set((x) => [...x.slice(-2), { ...t, id }]);
    setTimeout(() => set((x) => x.filter((i) => i.id !== id)), t.action ? 8000 : 4000);
  }, []);
  return <ToastCtx.Provider value={push}>{children}
    <div className="toasts" role="status">{items.map((t) => (
      <div key={t.id} className={`toast${t.bad ? " bad" : ""}`}>{t.bad ? <TriangleAlert size={16} /> : <Check size={16} />}<span>{t.text}</span>
        {t.action && <button onClick={() => { t.action!.run(); set((x) => x.filter((i) => i.id !== t.id)); }}>{t.action.label}</button>}</div>))}
    </div></ToastCtx.Provider>;
}

/** 选人：输入几个字就筛，回车选第一个。multi 时已选的变成可删的小块 */
export function PeoplePicker({ people, value, onChange, multi, placeholder, label, compact }: { people: Person[]; value: string[]; onChange: (v: string[]) => void; multi?: boolean; placeholder: string; label: string; compact?: boolean }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const byId = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const hits = useMemo(() => {
    const k = q.trim().toLowerCase();
    return people.filter((p) => p.active && !(multi && value.includes(p.id)) && (!k || `${p.name}${p.code ?? ""}${p.subjects?.join("") ?? ""}`.toLowerCase().includes(k))).slice(0, 60);
  }, [q, people, value, multi]);
  useEffect(() => { const f = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); }; document.addEventListener("mousedown", f); return () => document.removeEventListener("mousedown", f); }, []);
  const choose = (p: Person) => { onChange(multi ? [...value, p.id] : [p.id]); setQ(""); setI(0); setOpen(false); if (!multi) input.current?.blur(); };
  const single = !multi && value[0] ? byId.get(value[0])?.name ?? value[0] : "";
  return (
    <div className={`picker${compact ? " compact" : ""}`} ref={box}>
      <div className="picker-box" onClick={() => input.current?.focus()}>
        {compact && <Search size={15} aria-hidden />}
        {multi && value.map((v) => <span className="token" key={v}>{byId.get(v)?.name ?? v}<button aria-label={`去掉${byId.get(v)?.name ?? v}`} onClick={(e) => { e.stopPropagation(); onChange(value.filter((x) => x !== v)); }}><X size={12} /></button></span>)}
        <input ref={input} role="combobox" aria-expanded={open} aria-controls={id} aria-label={label} value={open ? q : multi ? q : single} placeholder={open && single ? single : multi && value.length ? "" : placeholder}
          onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); setI(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown") { e.preventDefault(); setI((x) => Math.min(x + 1, hits.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setI((x) => Math.max(x - 1, 0)); }
            else if (e.key === "Enter" && open && hits[i]) { e.preventDefault(); choose(hits[i]); }
            else if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); }
            else if (e.key === "Backspace" && !q && multi && value.length) onChange(value.slice(0, -1));
          }} />
        {compact && value.length > 0 ? <button className="clear" aria-label="看全部" onClick={(e) => { e.stopPropagation(); onChange([]); }}><X size={14} /></button> : !multi && <ChevronDown size={15} aria-hidden />}
      </div>
      {open && <ul className="menu" id={id} role="listbox">
        {hits.map((p, k) => <li key={p.id} role="option" aria-selected={k === i} onMouseEnter={() => setI(k)} onMouseDown={(e) => { e.preventDefault(); choose(p); }}><b>{p.name}</b><span>{p.role === "teacher" ? p.subjects?.slice(0, 2).join("、") : p.code}</span></li>)}
        {!hits.length && <li className="none">没有找到「{q}」</li>}
      </ul>}
    </div>
  );
}

export const Skeleton = ({ rows = 6 }: { rows?: number }) => <div className="skeleton" aria-label="加载中">{Array.from({ length: rows }, (_, i) => <i key={i} style={{ width: `${92 - ((i * 17) % 38)}%` }} />)}</div>;
export function Failed({ text, retry }: { text: string; retry: () => void }) { return <div className="empty"><p>{text}</p><button className="btn" onClick={retry}>再试一次</button></div>; }
export const ConflictMark = ({ label = "撞课" }: { label?: string }) => <span className="mark stop"><TriangleAlert size={12} strokeWidth={2.4} />{label}</span>;
