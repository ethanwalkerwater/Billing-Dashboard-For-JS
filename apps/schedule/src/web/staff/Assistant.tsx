import { ArrowLeft, ArrowRight, ArrowUp, Check, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { clock, fromMinutes, dayLabel, WEEKDAYS, weekday } from "@/domain/time";
import { itemsOf, splitAhead } from "@/domain/plan";
import { teachersOf } from "@/domain/types";
import type { Entry } from "@/domain/types";
import type { Proposal, ProposalOption } from "@/server/assistant";
import type { Idea } from "@/server/ideas";
import { call, invalidate } from "../client";
import { ConflictMark, useToast, undoLast } from "../ui";
import type { Block } from "./model";
import { conflictText, useStaff } from "./model";

const TRY = ["给叶知秋排 3 节晚上的课，下周一江予安，周二裴南星，周三温以宁", "给林听澜下个月每周二、四晚上排两小时IG数学", "Emma Zhou 明天请假", "周六下午 3 点到 5 点哪些老师有空", "取消林听澜周五的课", "按最近的规律起草下个月课表"];
const isSchedule = (p: Proposal) => p.groups.length > 0 && p.groups.every(g => g.options.every(o => o.changes.every(c => c.op === "create" && ["one", "group"].includes(c.entry.kind))));
const ghostsOf = (o?: ProposalOption): Entry[] => (o?.changes ?? []).flatMap((c, i) => (c.op === "remove" ? [] : [{ ...c.entry, id: `ghost-${i}`, rev: 0 } as Entry]));

/** 按钮和结果说的是真做的那件事：取消就写取消 */
const verbOf = (o?: ProposalOption) => (o && /^取消/.test(o.title) ? { go: "确认取消", done: "已取消" } : o?.changes[0]?.op === "update" ? { go: "就这样改", done: "已改好" } : { go: "就这样排", done: "已排好" });

/** 说一句话，AI 给方案；方案先以虚线落在课表上，点了才真的改 */
export function Assistant({ onDrafts, onGhosts, onClose, goPlans, demo, onCompare, viewing }: { viewing?: string; onCompare: (id: string, mode: "teacher" | "student", day: number) => void; /** 打开「下月草稿」这一层 */ onDrafts: () => void; onGhosts: (g: Entry[], from?: string[]) => void; onClose: () => void; goPlans: (month: string, student?: string) => void; demo: boolean }) {
  const { apply, undoable, name, me, create, now } = useStaff();
  const toast = useToast();
  const [overlay, setOverlay] = useState(true);
  const [checking, setChecking] = useState(false);

  const [text, setText] = useState("");
  const [said, setSaid] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [p, setP] = useState<Proposal | null>(null);
  const [pick, setPick] = useState<Record<number, number>>({});
  const [done, setDone] = useState<Set<number>>(new Set());
  // 说过的话留在上面；接着说的时候一起带给服务端
  const [past, setPast] = useState<{ said: string; got: string }[]>([]);
  // AI 自己看出来的事；点开一件就当成一个方案，不算「说过的话」
  const [ideas, setIdeas] = useState<Idea[] | null>(null), [idea, setIdea] = useState<string | null>(null);
  const look = () => call<{ ideas: Idea[] }>("GET", "/ai/ideas").then((r) => setIdeas(r.ideas), () => setIdeas([]));
  useEffect(() => { void look(); }, []);
  const box = useRef<HTMLTextAreaElement>(null), latest = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (past.length) latest.current?.scrollIntoView({ block: "start", behavior: document.documentElement.dataset.motion === "on" ? "smooth" : "auto" }); }, [past.length, p]);
  useEffect(() => { box.current?.focus({ preventScroll: true }); return () => onGhosts([]); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const show = (q: Proposal, sel: Record<number, number>, skip: Set<number>) => {
    const ghosts: Block[] = [], moving: string[] = [];
    q.groups.forEach((g, i) => {
      if (skip.has(i)) return;
      const option = g.options[sel[i]];
      const row = q.compare?.rows[i];
      for (const e of ghostsOf(option)) ghosts.push({ ...e, layer: "ghost", id: `ghost-${ghosts.length}`, suggestion: row ? row.suggestedDay ? "确认改期" : "新建" : undefined });
      for (const c of option?.changes ?? []) if (c.op !== "create") moving.push(c.id);
    });
    onGhosts(ghosts, moving);
  };
  const left = (p?.groups ?? []).map((_, i) => i).filter((i) => !done.has(i) && pick[i] !== undefined);
  const review = (q: Proposal, sel: Record<number, number>, index = -1) => {
    const row = q.compare?.rows[index];
    const first = q.groups.flatMap((g, i) => ghostsOf(g.options[sel[i]]))[0];
    const teacher = q.compare?.teacher ?? (first && teachersOf(first)[0]);
    const day = row?.suggestedDay ?? row?.day ?? first?.startsAt ?? q.compare?.rows[0]?.day;
    if (day && teacher) onCompare(row?.student ?? teacher, row ? "student" : "teacher", day);
    if (overlay || !q.compare) show(q, sel, new Set());
  };
  const locate = (i: number) => {
    if (!p) return;
    review(p, pick, i);
    setChecking(matchMedia("(max-width: 900px)").matches);
  };
  const ask = async (line: string) => {
    if (!line.trim() || busy) return;
    // 上一句问了「是不是某某」，回一个「是」就当点了第一个
    if (p?.choices && /^(是|对|嗯|好|没错)[的啊呀]?[。！]?$/.test(line.trim())) line = p.choices[0].say;
    // 「就这样排吧」：方案留着，按钮要自己点
    if (left.length && /^(?:就这样|可以|行|好|好的|确认|没问题|就这么)(?:排|改|办|定)?(?:吧|了|啊)?[。！]?$/.test(line.trim())) { setText(""); setErr("请在课表中核对建议，确认后手动新建课程。"); return; }
    if (p?.compare && !/(周|星期|礼拜).*[一二三四五六日天]/.test(line) && /^(?:只|把|再|改|换|晚|早|延后|提前)/.test(line.trim())) {
      setErr("可直接选择备选时间。要调整日期，请重新说明老师和各天的学生。"); return;
    }
    if (said && !idea) setPast((l) => [...l, { said, got: done.size ? `已改好 ${done.size} 个` : (p?.heard.split("\n")[0] || p?.ask) ?? "" }]);
    if (/^(?:把?刚才(?:的|那个|那步)?|上一步)?(?:撤回|撤销|不算|恢复)(?:掉|一下)?(?:刚才|上一步|刚刚)?(?:的|那个|那步|改动)*了?[。！]?$/.test(line.trim())) { const did = undoLast.run(); setSaid(line); setText(""); setErr(""); setPick({}); setDone(new Set()); onGhosts([]); setP({ groups: [], by: "rules", heard: did ? "已退回上一步。" : "", ask: did ? undefined : "没有能撤回的改动。更早的在「飞书同步」的改动记录里撤回。" }); return; }
    const before = said && !idea && !p?.compare ? [...past.map((x) => x.said), said].slice(-4) : [];
    setIdea(null); setSaid(line); setText(""); setBusy(true); setErr(""); setP(null); setDone(new Set()); onGhosts([]);
    try {
      const r = await call<{ proposal: Proposal; applied: boolean; logs?: string[]; closed?: string[] }>("POST", "/ai", { text: line, before, done: done.size > 0 });
      const sel = Object.fromEntries(r.proposal.groups.map((g, i) => [i, g.options.length && !g.hold ? 0 : -1]).filter(([, v]) => v !== -1)) as Record<number, number>;
      setP(r.proposal); setPick(sel);
      // 排的是下个月：把那边已有的草稿也显示出来，看得到挤不挤
      if (!box.current) return;
      if (r.proposal.compare || isSchedule(r.proposal)) { review(r.proposal, sel); return; }
      if (r.proposal.plan) onDrafts();
      if (r.applied) { setDone(new Set([0])); invalidate("/entries"); undoable("已直接改好", r.logs ?? [], r.closed ?? []); } else show(r.proposal, sel, new Set());
    } catch (e) { setErr((e as Error).message); setText(line); } finally { setBusy(false); }
  };
  const open = (x: Idea) => {
    if (x.to === "requests") { location.hash = "requests"; return; }
    if (x.to) { goPlans(x.to.month, x.to.student); return; }
    const q = x.proposal!, sel = Object.fromEntries(q.groups.flatMap((g, i) => (g.options.length && !g.hold ? [[i, 0]] : []))) as Record<number, number>;
    setPast([]); setIdea(x.key); setSaid(x.text); setErr(""); setDone(new Set()); setP(q); setPick(sel); show(q, sel, new Set());
  };
  const after = idea && done.size > 0 && done.size >= (p?.groups ?? []).filter((g) => g.options.length).length ? ideas?.[ideas.findIndex((x) => x.key === idea) + 1] : undefined;
  const home = () => { setIdea(null); setSaid(""); setP(null); setPick({}); setDone(new Set()); setErr(""); onGhosts([]); void look(); };
  const choose = (g: number, o: number) => { const n = { ...pick, [g]: o }; setPick(n); if (isSchedule(p!)) review(p!, n); else show(p!, n, done); };
  const go = async (which: number[]) => {
    const list = which.flatMap((g) => p!.groups[g].options[pick[g]]?.changes ?? []);
    setBusy(true);
    // 以后月份的课先进草稿，家长确认了才进课表；写课表没成功就把草稿也退掉，不留一半
    const { soon, months, later } = p!.plan ? { soon: [], months: [{ month: p!.plan.month, items: list.flatMap((c) => (c.op === "create" ? itemsOf(c.entry) : [])) }], later: list.length } : splitAhead(list, now);
    const added: { id: string; rev: number }[] = [];
    const takeOut = async () => { for (const x of added) await call("POST", "/plans/unadd", { id: x.id, rev: x.rev }); invalidate("/plans"); };
    try {
      for (const x of months) added.push(...(await call<{ plans: typeof added }>("POST", "/plans/add", x)).plans);
      if (later) invalidate("/plans");
      if (!soon.length) {
        toast({ text: months.length > 1 ? `${later} 节放进了草稿` : `${later} 节放进了 ${Number(months[0].month.slice(5))} 月草稿`, action: { label: "撤回", run: () => void takeOut().then(() => toast({ text: "已从草稿里拿掉" }), (e: Error) => { invalidate("/plans"); toast({ text: e.message, bad: true }); }) } });
        goPlans(months[0].month);
      } else if (await apply({ changes: soon, via: "ai", done: later ? `${soon.length} 节进了课表，${later} 节放进草稿` : `已改 ${list.length} 个日程`, undo: later ? takeOut : undefined })) {
        if (later) onDrafts();
        const d = new Set([...done, ...which]); setDone(d); show(p!, pick, d);
      } else await takeOut();
    } catch (e) { setErr((e as Error).message); await takeOut().catch(() => undefined); }
    setBusy(false);
  };
  const plan = async () => { setBusy(true); try { const r = await call<{ made: number; plans: { id: string; rev: number }[] }>("POST", "/plans/draft", p!.draft); invalidate("/plans"); toast({ text: r.made ? `起草了 ${r.made} 份` : "没有新起草的，都已经有草稿或没有固定规律", action: r.made ? { label: "撤回", run: () => void Promise.allSettled(r.plans.map((x) => call("POST", "/plans/drop", x))).then(() => { invalidate("/plans"); toast({ text: "已撤回" }); }) } : undefined }); goPlans(p!.draft!.month); } catch (e) { setErr((e as Error).message); } setBusy(false); };

  return (
    <aside className={checking ? "ai checking" : "ai"} aria-label="AI 排课">
      {checking && <button className="resume-ai" onClick={() => setChecking(false)}><Sparkles size={16} />返回排课建议</button>}
      <header>{said ? <button className="icon" aria-label="回到要处理的事" onClick={() => { setPast([]); home(); }}><ArrowLeft size={18} /></button> : <Sparkles size={16} />}<h2>AI 排课</h2><button className="icon" aria-label="关闭" onClick={onClose}><X size={18} /></button></header>
      <div className="ai-body" aria-live="polite">
        {!said && ideas && ideas.length > 0 && <section className="ideas"><h3>要处理的事</h3><ul>{ideas.map((x, i) => <li key={x.key} style={{ "--i": i } as CSSProperties}><button onClick={() => open(x)}><b>{x.text}</b><ArrowRight size={16} /></button></li>)}</ul></section>}
        {!said && ideas && !ideas.length && <p className="ideas-none"><Check size={16} />接下来两周没有要处理的事</p>}
        {!said && <section className="try-sec"><h3>试试这样问</h3><ul className="tries">{(demo ? TRY.slice(0, 4) : TRY.slice(5)).map((t) => <li key={t}><button onClick={() => ask(t)}>{t}</button></li>)}</ul></section>}
        {past.map((x, i) => <div className="earlier" key={i}><p className="said">{x.said}</p>{x.got && <p>{x.got}</p>}</div>)}
        {said && (idea ? <h3 className="idea-now">{said}</h3> : <p className="said" ref={latest}>{said}</p>)}
        {busy && !p && <p className="thinking"><i /><i /><i /><span className="sr">正在找时间</span></p>}
        {err && <p className="why">{err}</p>}
        {p?.compare ? <section className="advice">
          <div>
            <h3>{name(p.compare.teacher)} · 一对一排课方案</h3>
            <p className="quiet">{p.heard}</p>
          </div>
          <div className="compare-tools">
            <button className="week-link" onClick={() => locate(-1)}>查看老师周课表 <ArrowRight size={14} /></button>
            <label><input type="checkbox" checked={overlay} onChange={e => {
              setOverlay(e.target.checked);
              if (e.target.checked) show(p, pick, new Set()); else onGhosts([]);
            }} />显示建议</label>
          </div>
          {(["按原日新建", "先确认改期", "待协调"] as const).map((title, section) => {
            const rows = p.compare!.rows.map((r, i) => ({ ...r, i, date: r.suggestedDay ?? r.day }))
              .filter(r => section === (r.suggestedDay ? 1 : p.groups[r.i].options.length ? 0 : 2))
              .sort((a, b) => a.date - b.date);
            if (!rows.length) return null;
            return <section className="steps-for-day" data-pending={section > 0 || undefined} key={title}>
              <h4>{title} · {rows.length} 节</h4>
              {rows.map(({ i, day, date, student, suggestedDay }) => {
                const g = p.groups[i], option = g.options[pick[i]];
                return <div className="suggestion" key={day}>
                  <button className="inspect" aria-pressed={viewing === student} onClick={() => locate(i)}>
                    <span>{dayLabel(date)} {WEEKDAYS[weekday(date)]}</span>
                    <strong>{name(student)} <ArrowRight size={14} /></strong>
                  </button>
                  {option && <div className="advice-time"><b>{option.title}</b>
                    {g.options.length > 1 && <label>换时间 <span aria-hidden>⌄</span>
                      <select aria-label={name(student) + "的备选时间"} value={pick[i]} onChange={e => {
                        const next = { ...pick, [i]: Number(e.target.value) };
                        setPick(next); review(p, next, viewing === student ? i : -1);
                      }}>{g.options.map((o,k) => <option key={k} value={k}>{k ? "备选" : "推荐"}　{o.title}</option>)}</select>
                    </label>}
                  </div>}
                  {suggestedDay && <p>先问学生能否从{WEEKDAYS[weekday(day)]}改到{WEEKDAYS[weekday(date)]}。</p>}
                  {g.title && <small>{suggestedDay && WEEKDAYS[weekday(day)]}{g.title}</small>}
                  {option?.detail && <small className="warnline">{option.detail}</small>}
                </div>;
              })}
            </section>;
          })}
          {left.length > 0 && <p className="advice-help">{me.phase < 3 ? "课表只读，请在飞书中排课。" : overlay ? "点课表中的虚线时段，核对师生、科目和校区后手动保存。" : "打开「显示建议」可在课表中定位时段。"}{p.compare.rows.some(r => r.suggestedDay) && "橙色时段请先确认改期。"}</p>}
          <p className="quiet">{p.by === "model" ? demo ? "DeepSeek 实测回放" : "DeepSeek 方案" : demo ? "模拟课表" : "课表规则建议"}{p.compare.syncedAt > 0 && " · " + dayLabel(p.compare.syncedAt) + " " + clock(p.compare.syncedAt) + " 同步"}</p>
        </section> : p && <div className="answer">
          {p.heard && <p className="heard">{p.heard}</p>}
          {p.ask && <p>{p.ask}</p>}
          {p.choices && <div className="chips">{p.choices.map((c) => <button key={c.label} className="btn sm" disabled={busy} onClick={() => ask(c.say)}>{c.label}</button>)}</div>}
          {p.groups.map((g, i) => <div className={`group${done.has(i) ? " done" : ""}`} key={i}>
            {g.title && <h3>{g.title}</h3>}
            {done.has(i) ? <p className="ok"><Check size={16} />{verbOf(g.options[pick[i]]).done}</p> : !g.options.length ? <p className="quiet">没有合适的时间</p> : <>
              <div role="radiogroup" aria-label={g.title || "方案"}>{g.options.map((o, k) => <button key={k} role="radio" aria-checked={pick[i] === k} className="option" onClick={() => choose(i, k)}><b>{o.title}</b>{o.detail && <span>{o.detail}</span>}{o.warnings.length > 0 && <span className="warnline"><ConflictMark label="请留意" />{conflictText(o.warnings[0], name)}{o.warnings.length > 1 && `，还有 ${o.warnings.length - 1} 处`}</span>}</button>)}</div>
              {isSchedule(p) ? <button className="btn sm" disabled={pick[i] === undefined} onClick={() => { review(p, pick); setChecking(matchMedia("(max-width: 900px)").matches); }}>在课表中核对 <ArrowRight size={14} /></button> : <button className="btn primary sm" disabled={busy || pick[i] === undefined || (!p.plan && me.phase < 3)} onClick={() => go([i])} hidden={p.groups.length > 1}>{p.plan ? `放进 ${Number(p.plan.month.slice(5))} 月草稿` : me.phase < 3 ? "现在只能看方案" : ((n) => (n ? `排上，其中 ${n} 节放草稿` : verbOf(g.options[pick[i] ?? 0]).go))(splitAhead(g.options[pick[i]]?.changes ?? [], now).later)}</button>}</>}
          </div>)}
          {!isSchedule(p) && p.groups.length > 1 && left.length > 0 && <button className="btn primary sm" disabled={busy || me.phase < 3} onClick={() => go(left)}>{busy ? "正在写入" : me.phase < 3 ? "现在只能看方案" : `按选好的改这 ${left.length} 个`}</button>}
          {p.inPlan && <button className="btn sm" onClick={() => goPlans(p.inPlan!.month, p.inPlan!.student)}>去 {Number(p.inPlan.month.slice(5))} 月草稿<ArrowRight size={14} /></button>}
          {p.draft && <button className="btn primary sm" disabled={busy} onClick={plan}>{busy ? "正在起草" : "开始起草"}</button>}
          {after && <button className="after" onClick={() => open(after)}><span>接着处理</span><b>{after.text}</b><ArrowRight size={16} /></button>}
          {p.next && <button className="after" disabled={busy} onClick={() => ask(p.next!)}><span>还有一件没做</span><b>{p.next}</b><ArrowRight size={16} /></button>}
          {p.who && <ul className="free">{p.who.list.map((t) => <li key={t.id}><b>{t.id}</b><span>{t.note || t.subjects.slice(0, 2).join("、")}</span><button className="btn sm" onClick={() => create({ startsAt: p.who!.from, endsAt: p.who!.to, teachers: [t.id] })}>排课</button></li>)}</ul>}
          {p.free && <ul className="free">{p.free.days.map((d) => <li key={d.day}><b>{dayLabel(d.day)} {WEEKDAYS[weekday(d.day)]}</b><span>{d.spans.length ? d.spans.map(([a, b]) => `${fmt(a, d.day)}–${fmt(b, d.day)}`).join("，") : "排满了"}</span></li>)}</ul>}
        </div>}
      </div>
      <form onSubmit={(e) => { e.preventDefault(); void ask(text); }}><textarea ref={box} rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void ask(text); } }} placeholder="说说要怎么排" aria-label="说说要怎么排" /><button className="send" disabled={!text.trim() || busy} aria-label="发送"><ArrowUp size={16} /></button></form>
    </aside>
  );
}
const fmt = (t: number, day: number) => fromMinutes(Math.round((t - day) / 60000));
