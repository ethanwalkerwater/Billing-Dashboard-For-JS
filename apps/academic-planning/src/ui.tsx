// shadcn/ui（new-york，zinc，浅色）的手写版本，样式在 styles.css，和 docs/学业规划.html 原型一致。
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { dueCls, dueText, md, today, ymd } from "./lib";
import { data, doneDate, memberOf, ownerName, render, st, staff, stu, toastState } from "./store";
import type { Student, Task } from "./store";

const IC: Record<string, string> = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  chev: '<path d="m9 18 6-6-6-6"/>',
  chevd: '<path d="m6 9 6 6 6-6"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  team: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
  cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  clip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  msg: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5M12 3v12"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22M18 2H6v7a6 6 0 0 0 12 0V2z"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  route: '<circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  chevs: '<path d="m7 15 5 5 5-5M7 9l5-5 5 5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  eye: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
  copy: '<rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  pencil: '<path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/>',
  trash: '<path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
};
export const Ic = ({ n, s = 16 }: { n: string; s?: number }) => (
  <svg className="i" viewBox="0 0 24 24" style={{ width: s, height: s }} dangerouslySetInnerHTML={{ __html: IC[n] }} />
);

const AV = [["#dbeafe", "#1e40af"], ["#ede9fe", "#5b21b6"], ["#fce7f3", "#9d174d"], ["#d1fae5", "#065f46"], ["#ffedd5", "#9a3412"], ["#fef9c3", "#854d0e"], ["#e4e4e7", "#18181b"]];
const SAV = [["#e0e7ff", "#3730a3"], ["#dcfce7", "#166534"], ["#fae8ff", "#86198f"], ["#ffe4e6", "#9f1239"], ["#cffafe", "#155e75"]];
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0);

/** 负责人头像：老师、学生（stu）、家长（par），没有就是虚线圈 */
export function Ava({ o, sid, cls = "" }: { o: string | null | undefined; sid?: string | null; cls?: string }) {
  if (!o) return <span className={`ava ${cls} none`} title="未指定"><Ic n="user" s={11} /></span>;
  const [bg, fg] = o === "stu" ? ["#e0f2fe", "#075985"] : o === "par" ? ["#fef3c7", "#92400e"] : AV[hash(o) % AV.length];
  const s = stu(sid);
  const t = o === "stu" ? (s?.name[0] ?? "学") : o === "par" ? "家" : (memberOf(o)?.name[0] ?? "?");
  return <span className={`ava ${cls}`} style={{ background: bg, color: fg }} title={ownerName(o, sid)}>{t}</span>;
}
export function SAva({ s, cls = "" }: { s: Student; cls?: string }) {
  const [bg, fg] = SAV[hash(s.id) % SAV.length];
  return <span className={`ava ${cls}`} style={{ background: bg, color: fg }}>{s.name[0]}</span>;
}

export function Ring({ d, n, sz = 16 }: { d: number; n: number; sz?: number }) {
  const r = (sz - 4) / 2, c = 2 * Math.PI * r, f = n ? d / n : 0;
  return (
    <svg className="ring" width={sz} height={sz} viewBox={`0 0 ${sz} ${sz}`}>
      <circle cx={sz / 2} cy={sz / 2} r={r} fill="none" stroke="#e4e4e7" strokeWidth="2" />
      <circle cx={sz / 2} cy={sz / 2} r={r} fill="none" stroke={f === 1 ? "var(--green)" : "#18181b"} strokeWidth="2" strokeDasharray={`${c * f} ${c}`} transform={`rotate(-90 ${sz / 2} ${sz / 2})`} strokeLinecap="round" />
    </svg>
  );
}

export function Due({ t }: { t: Task }) {
  if (t.done_at) return <span className="due">{md(doneDate(t))}</span>;
  if (!t.due) return null;
  return <span className={`due ${t.est ? "" : dueCls(t.due)}`}>{dueText(t.due, t.est)}</span>;
}

const pad = (n: number) => String(n).padStart(2, "0");
const isoOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** shadcn Calendar（单选）：周一开头，显示上下月的日子；再点一次已选的日子就清掉 */
export function Calendar({ value, onSelect }: { value: string | null | undefined; onSelect: (v: string) => void }) {
  const [month, setMonth] = useState(() => (value || today()).slice(0, 7));
  const [y, m] = month.split("-").map(Number);
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const weeks = Math.ceil((offset + new Date(y, m, 0).getDate()) / 7);
  const days = Array.from({ length: weeks * 7 }, (_, i) => new Date(y, m - 1, 1 - offset + i));
  const now = today();
  const shift = (n: number) => { const d = new Date(y, m - 1 + n, 1); setMonth(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`); };
  return (
    <div className="cal">
      <div className="cal-cap">
        <button type="button" className="btn ghost icon sm cal-nav" aria-label="上个月" onClick={() => shift(-1)}><Ic n="back" /></button>
        <span>{y}年{m}月</span>
        <button type="button" className="btn ghost icon sm cal-nav" aria-label="下个月" onClick={() => shift(1)}><Ic n="chev" /></button>
      </div>
      <div className="cal-grid" role="grid">
        {["一", "二", "三", "四", "五", "六", "日"].map((w) => <span key={w} className="cal-wd">{w}</span>)}
        {days.map((d) => {
          const iso = isoOf(d);
          const cls = [iso === value ? "sel" : "", iso === now ? "today" : "", d.getMonth() !== m - 1 ? "out" : ""].join(" ");
          return <button type="button" key={iso} className={`cal-d ${cls}`} aria-selected={iso === value} aria-label={iso} onClick={() => onSelect(iso === value ? "" : iso)}>{d.getDate()}</button>;
        })}
      </div>
    </div>
  );
}

/** Date Picker：Popover + Calendar。弹层用 fixed 定位，在对话框里也不会被裁掉；下面放不下就往上翻 */
export function DateBtn({ v, onChange, variant = "ghost", label = "截止", full }: { v: string | null | undefined; onChange: (v: string) => void; variant?: string; label?: string; full?: boolean }) {
  const key = `date-${useId()}`;
  const ref = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });
  const open = st.pop === key;
  const toggle = () => {
    const r = ref.current!.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, window.innerWidth - 264));
    setPos(window.innerHeight - r.bottom < 320 && r.top > 320 ? { left, top: undefined, bottom: window.innerHeight - r.top + 4 } : { left, top: r.bottom + 4 });
    st.pop = open ? null : key;
    render();
  };
  return (
    <span className="pick dpk" style={full ? { display: "flex" } : undefined}>
      <button ref={ref} type="button" className={`btn ${variant} ${full ? "full" : "sm"} trigger ${v ? "" : "is-ph"}`} aria-haspopup="dialog" aria-expanded={open} onClick={toggle}>
        <Ic n="cal" />{v ? ymd(v) : label}
      </button>
      {/* 挂到 body 上：对话框有 transform，fixed 定位会跟着它走 */}
      {open ? createPortal(<div className="popover cal-pop" style={{ position: "fixed", ...pos }}><Calendar value={v} onSelect={(d) => { st.pop = null; onChange(d); render(); }} /></div>, document.body) : null}
    </span>
  );
}

export const Empty = ({ icon, t, d, children }: { icon: string; t: string; d?: string; children?: ReactNode }) => (
  <div className="empty"><div className="empty-media"><Ic n={icon} s={20} /></div><div className="empty-t">{t}</div>{d ? <div className="empty-d">{d}</div> : null}{children}</div>
);

/** 学生选择器（Combobox：Popover + Command），我负责的排前面 */
export function Picker({ k, sid, onPick, variant = "ghost", full }: { k: string; sid: string | null | undefined; onPick: (sid: string) => void; variant?: string; full?: boolean }) {
  const [q, setQ] = useState("");
  const s = stu(sid);
  const open = st.pop === k;
  const list = [...data.students]
    .sort((a, b) => Number(b.planner_id === st.me) - Number(a.planner_id === st.me) || a.name.localeCompare(b.name, "zh"))
    .filter((x) => !q.trim() || x.name.toLowerCase().includes(q.trim().toLowerCase()));
  useEffect(() => { if (!open) setQ(""); }, [open]);
  return (
    <div className="pick" style={full ? { display: "flex" } : undefined}>
      <button type="button" className={`btn ${variant} sm trigger ${full ? "full" : ""} ${s ? "" : "is-ph"}`} aria-haspopup="listbox" onClick={() => { st.pop = open ? null : k; render(); }}>
        {s ? <><SAva s={s} cls="xs" />{s.name}</> : <><Ic n="user" />选择学生</>}
        <span className="chev"><Ic n="chevs" /></span>
      </button>
      {open ? (
        <div className="popover cmd">
          <div className="cmd-in"><Ic n="search" /><input autoFocus placeholder="搜索姓名" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && list[0]) { e.preventDefault(); st.pop = null; onPick(list[0].id); } }} /></div>
          <div className="cmd-list" role="listbox">
            {list.map((x) => (
              <button type="button" key={x.id} className={`cmd-item ${x.id === sid ? "on" : ""}`} onClick={() => { st.pop = null; onPick(x.id); }}>
                <SAva s={x} cls="xs" />{x.name}<small>{x.grade}</small>{x.id === sid ? <span className="ck"><Ic n="check" /></span> : null}
              </button>
            ))}
            {!list.length ? <div className="cmd-empty">没有找到这个学生</div> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** 负责人选项：老师（规划师在前）+ 这个学生 + 家长 */
export const OwnerOpts = ({ sid }: { sid?: string | null }) => (
  <>
    {staff().map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
    <option value="stu">{ownerName("stu", sid)}</option>
    <option value="par">{ownerName("par", sid)}</option>
  </>
);
export function OwnerSel({ o, sid, onChange, ph = "未指定" }: { o: string | null; sid?: string | null; onChange: (v: string) => void; ph?: string }) {
  return (
    <span className="ownsel">
      <Ava o={o} sid={sid} cls="xs" />
      <select className={`select ${o ? "" : "is-ph"}`} aria-label="负责人" value={o ?? ""} onChange={(e) => onChange(e.target.value)}>
        <option value="">{ph}</option><OwnerOpts sid={sid} />
      </select>
    </span>
  );
}

export function FTile({ name, mime, preview }: { name: string; mime?: string; preview?: string }) {
  if (preview || /^image\//.test(mime ?? "")) return <span className="ftile img">{preview ? <img src={preview} alt="" /> : <Ic n="image" s={15} />}</span>;
  const ext = (name.split(".").pop() || "").toLowerCase();
  const pdf = ext === "pdf", doc = /^docx?$/.test(ext);
  return <span className={`ftile ${pdf ? "pdf" : doc ? "docx" : ""}`}>{pdf ? "PDF" : doc ? "DOC" : "FILE"}</span>;
}

export function Toast() {
  const { msg, act, on } = toastState;
  return (
    <div className={`toast ${on ? "on" : ""}`} role="status">
      <span>{msg}</span>
      {act ? <button type="button" onClick={() => { toastState.on = false; act[1](); render(); }}>{act[0]}</button> : null}
    </div>
  );
}
