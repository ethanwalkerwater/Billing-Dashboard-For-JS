import { ArrowLeft, CalendarCheck2, CalendarPlus, Check, ChevronDown, ChevronLeft, ChevronRight, CircleDashed, Ellipsis, MapPin, Video } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useLayoutEffect } from "react";
import { byDay, dayWord, feeHint, groupPlan, icsOf, localTime, untilText } from "@/domain/agenda";
import type { Lesson, PlanLesson } from "@/domain/agenda";
import { DAY, WEEKDAYS, addMonths, clock, dateKey, dayLabel, dayStart, monthKey, monthRange, span, weekStart, weekday } from "@/domain/time";
import { KINDS, familyOf } from "@/domain/types";
import type { ChangeRequest, Kind } from "@/domain/types";
import { call, invalidate, useGet } from "../client";
import type { Me } from "../client";
import { applyMotion, motionOn } from "../motion";
import { Failed, Glyph, MonthCal, Pop, Segmented, Sheet, Skeleton, SureButton, Switch, useToast } from "../ui";

interface FamilyPlan { /** 确认后因放假少了几节 */ cut?: number; id: string; studentId: string; month: string; status: string; message: string; note: string; rev: number; items: PlanLesson[] }
const zh = (s: string) => (/^[\u4e00-\u9fa5]/.test(s) ? s.split(" ")[0] : s);
const weekRangeLabel = (w: number) => { const a = dayLabel(w), b = dayLabel(w + 6 * DAY); return `${a}–${a.split("月")[0] === b.split("月")[0] ? b.split("月")[1] : b}`; };

/** 开着页面时「还有几分钟」跟着走，只在本机算，不请求服务器 */
function useNow(start: number) {
  const [now, set] = useState(start);
  useEffect(() => { const from = Date.now(), t = setInterval(() => set(start + Date.now() - from), 30e3); return () => clearInterval(t); }, [start]);
  return now;
}

/** 老师和家长：手机优先，一条往下看的日程 */
export function MeApp({ me, logout }: { me: Me; logout: () => void }) {
  const family = me.role === "family", now = useNow(me.now);
  const [child, setChild] = useState(me.people[0]?.id ?? "");
  const [week, setWeek] = useState(weekStart(now));
  const [open, setOpen] = useState<Lesson | null>(null);
  const [review, setReview] = useState(false);
  const [view, setView] = useState<"week" | "month">(() => (localStorage.getItem("schedule-me-view") === "month" ? "month" : "week"));
  const [month, setMonth] = useState(monthKey(now)), [day, setDay] = useState(dayStart(now)), [turn, setTurn] = useState("");
  const see = (v: "week" | "month") => { localStorage.setItem("schedule-me-view", v); setTurn(""); setView(v); if (v === "month") { const d = weekStart(day) === week ? day : week === weekStart(now) ? dayStart(now) : week; setDay(d); setMonth(monthKey(d)); } else setWeek(weekStart(day)); };
  // 只有翻页、换孩子才整块换；周和月互换时课程卡留在原地
  const [leaf, setLeaf] = useState(0);
  // 服务端给家长、老师看前后三个月
  const far = (m: string) => m < addMonths(monthKey(now), -3) || m > addMonths(monthKey(now), 3);
  const flip = (n: number) => { setLeaf((x) => x + 1); if (view === "week") { if (far(monthKey(week + n * 7 * DAY)) || far(monthKey(week + n * 7 * DAY + 13 * DAY))) return; setTurn(n > 0 ? "next" : "prev"); setWeek(week + n * 7 * DAY); return; } const m = addMonths(month, n); if (far(m)) return; setTurn(n > 0 ? "next" : "prev"); setMonth(m); setDay(m === monthKey(now) ? dayStart(now) : monthRange(m)[0]); };
  const months = view === "month" ? [month] : [...new Set([monthKey(week), monthKey(week + 13 * DAY)])];
  const a = useGet<{ entries: Lesson[] }>(`/entries?month=${months[0]}`), b = useGet<{ entries: Lesson[] }>(months[1] ? `/entries?month=${months[1]}` : null);
  const reqs = useGet<{ requests: ChangeRequest[] }>("/requests");
  const nextMonth = addMonths(monthKey(now), 1);
  const plans = useGet<{ plans: FamilyPlan[] }>(family ? `/plans?month=${nextMonth}` : null);
  const plan = plans.data?.plans.find((p) => p.studentId === child);
  const mine = useMemo(() => [...(a.data?.entries ?? []), ...(b.data?.entries ?? [])].filter((l) => !family || l.child === child), [a.data, b.data, child, family]);
  // 本周上过的课收着，点那天的日期或这一行就展开
  const [past, setPast] = useState(false), [sel, setSel] = useState(0);
  const cut = view === "week" && week === weekStart(now) && !past;
  const from = view === "month" ? day : cut ? dayStart(now) : week, to = view === "month" ? day + DAY : week + 7 * DAY;
  const perDay = useMemo(() => { const m = new Map<number, number>(); for (const l of mine) if (!l.cancelled) m.set(dayStart(l.startsAt), (m.get(dayStart(l.startsAt)) ?? 0) + 1); return m; }, [mine]);
  // 还没进课表的下月排课（没确认、确认了等教务放）：日历上画空心点，不说成「没有课」
  const waiting = (view === "month" ? month === nextMonth : monthKey(week + 6 * DAY) === nextMonth || monthKey(week) === nextMonth) && plan && ["sent", "confirmed", "changes"].includes(plan.status) ? plan : null;
  const stateOf = (x: PlanLesson) => (plan?.status === "sent" ? "等你确认" : x.reply && !x.reply.ok ? "等教务改" : "已确认");
  const soft = useMemo(() => { const m = new Map<number, number>(); for (const l of waiting?.items ?? []) m.set(dayStart(l.startsAt), (m.get(dayStart(l.startsAt)) ?? 0) + 1); return m; }, [waiting]);
  const inMonth = view === "month" ? mine.filter((l) => monthKey(l.startsAt) === month && !l.cancelled) : [];
  const ahead = inMonth.filter((l) => l.endsAt > now);
  const kidBtn = useRef<HTMLButtonElement>(null), [kidOpen, setKidOpen] = useState(false);
  const moreBtn = useRef<HTMLButtonElement>(null), [moreOpen, setMoreOpen] = useState(false);
  const [motion, setMotion] = useState(motionOn);
  const toggleMotion = (v: boolean) => { localStorage.setItem("schedule-motion", v ? "on" : "off"); applyMotion(); setMotion(v); };
  const days = byDay<Lesson & { ask?: string }>([...mine, ...(waiting?.items ?? []).map((x) => ({ ...x, kind: "one", cancelled: false, ask: stateOf(x) }))].filter((l) => l.startsAt >= from && l.startsAt < to));
  const gone = cut ? mine.filter((l) => !l.cancelled && l.startsAt >= week && l.startsAt < dayStart(now)).length : 0;
  const next = mine.filter((l) => !l.cancelled && l.endsAt > now).sort((x, y) => x.startsAt - y.startsAt)[0];
  const list = useRef<HTMLDivElement>(null);
  const jump = (d: number) => { setSel(d); if (d < from) setPast(true); else show(d); };
  useEffect(() => { if (past && sel) show(sel); }, [past]); // eslint-disable-line react-hooks/exhaustive-deps
  const show = (d: number) => { list.current?.querySelector(`[data-day="${d}"]`)?.scrollIntoView({ behavior: document.documentElement.dataset.motion === "on" ? "smooth" : "auto", block: "start" }); };
  const touch = useRef<[number, number]>([0, 0]);
  const swipe = { onTouchStart: (e: React.TouchEvent) => { touch.current = [e.touches[0].clientX, e.touches[0].clientY]; }, onTouchEnd: (e: React.TouchEvent) => { const dx = e.changedTouches[0].clientX - touch.current[0], dy = e.changedTouches[0].clientY - touch.current[1]; if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 2) flip(dx < 0 ? 1 : -1); } };
  // 周和月互换：选中的那一周原地不动，其余几周从它上下展开
  const cal = useRef<HTMLDivElement>(null), tallness = useRef({ view, h: 0 });
  useLayoutEffect(() => {
    const el = cal.current!, h = el.offsetHeight, was = tallness.current;
    tallness.current = { view, h };
    if (was.view === view || !was.h || document.documentElement.dataset.motion !== "on") return;
    const o = { duration: 280, easing: "cubic-bezier(.2,.8,.2,1)" };
    el.animate([{ height: `${was.h}px`, overflow: "hidden" }, { height: `${h}px`, overflow: "hidden" }], o);
    const grid = el.querySelector<HTMLElement>(".mc-d"), row = grid?.querySelector<HTMLElement>(`[data-d="${day}"]`);
    if (view === "month" && grid && row) grid.animate([{ transform: `translateY(${-row.offsetTop + grid.offsetTop}px)` }, { transform: "none" }], o);
  });
  // 这天没课：直接说下一节是什么时候
  const after = view === "month" && !days.length ? mine.filter((l) => !l.cancelled && l.startsAt >= Math.max(day, now)).sort((x, y) => x.startsAt - y.startsAt)[0] : undefined;

  const curKidName = zh(me.people.find((p) => p.id === child)?.name ?? me.people[0]?.name ?? "");
  return (
    <div className="me">
      <div className={`me-chrome${view === "week" ? " sticky" : ""}`}>
        <header className="me-top">
          {family && me.people.length > 1 ? <>
            <button ref={kidBtn} className="kid-pick" aria-haspopup="dialog" aria-expanded={kidOpen} onClick={() => setKidOpen(!kidOpen)}><span>{curKidName}</span><ChevronDown size={15} strokeWidth={2.4} /></button>
            {kidOpen && <Pop at={kidBtn} focus label="切换孩子" onClose={() => setKidOpen(false)} className="kid-menu">
              {me.people.map((p) => <button key={p.id} aria-pressed={p.id === child} onClick={() => { setChild(p.id); setKidOpen(false); setSel(0); setPast(false); }}>
                {zh(p.name)}{p.id === child && <Check size={15} />}
              </button>)}
            </Pop>}
          </> : <h1>{zh(family ? me.people[0]?.name ?? "" : me.name)}</h1>}
          <div className="me-top-r">
            <Segmented label="看多长" value={view} onChange={see} options={[{ id: "week", label: "周" }, { id: "month", label: "月" }]} />
            <button ref={moreBtn} className="icon" aria-label="更多设置" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}><Ellipsis size={18} /></button>
            {moreOpen && <Pop at={moreBtn} onClose={() => setMoreOpen(false)} label="设置" className="acct-menu">
              <label><span>动效</span><Switch label="动效" on={motion} onChange={toggleMotion} /></label>
              {view === "month" && ahead.length > 0 && <a className="menu-a" href={`data:text/calendar;charset=utf-8,${encodeURIComponent(icsOf(...ahead))}`} download={`${Number(month.slice(5))}月课表.ics`} onClick={() => setMoreOpen(false)}><span>把本月剩下 {ahead.length} 节加到日历</span><CalendarPlus size={15} /></a>}
              <SureButton className="menu-out" sure="确定退出登录" onSure={() => { setMoreOpen(false); logout(); }}>退出登录</SureButton>
            </Pop>}
          </div>
        </header>
        <div className="me-bar"><h2>{view === "month" ? `${Number(month.slice(5))} 月` : weekRangeLabel(week)}</h2>
          {(view === "month" ? month !== monthKey(now) || day !== dayStart(now) : week !== weekStart(now)) && <button className="btn sm quietly" onClick={() => { setLeaf(leaf + 1); setTurn(""); setWeek(weekStart(now)); setMonth(monthKey(now)); setDay(dayStart(now)); setSel(0); }}>今天</button>}
          <button className="icon" aria-label={view === "month" ? "上个月" : "上一周"} onClick={() => flip(-1)}><ChevronLeft size={18} /></button><button className="icon" aria-label={view === "month" ? "下个月" : "下一周"} onClick={() => flip(1)}><ChevronRight size={18} /></button></div>
        <div className={`me-cal ${turn}`} key={view === "month" ? month : week} ref={cal} {...swipe}>
          {view === "month" ? <MonthCal big plain month={month} now={now} value={day} marks={(d) => ({ dots: monthKey(d) === month ? (perDay.get(d) ?? soft.get(d) ?? 0) : 0, soft: !perDay.get(d), label: perDay.get(d) ? `${perDay.get(d)} 个日程` : soft.get(d) ? "还没进课表的课" : "没有课" })} onPick={(d) => { if (monthKey(d) !== month) { if (far(monthKey(d))) return; setTurn(d > day ? "next" : "prev"); setMonth(monthKey(d)); } setDay(d); }} />
            : <div className="mc big week">{WEEKDAYS.map((w, i) => { const d = week + i * DAY, n = perDay.get(d) ?? soft.get(d) ?? 0, ask = !perDay.get(d) && !!n; return <button key={w} disabled={!n} className={`${d === dayStart(now) ? "today " : ""}${d === sel ? "sel" : ""}`} aria-current={d === sel ? "date" : undefined} onClick={() => jump(d)} aria-label={`${dayLabel(d)} ${n} 个${ask ? "还没进课表的课" : "日程"}`}><span>{w.slice(1)}</span><b>{Number(dateKey(d).slice(8))}</b><i className={ask ? "soft" : ""}>{Array.from({ length: Math.min(3, n) }, (_, k) => <u key={k} />)}</i></button>; })}</div>}
        </div>
      </div>
      <div className="me-body">
        {family && plan && plan.status === "sent" && <button className="plan-call" onClick={() => setReview(true)}><CalendarCheck2 size={17} /><b>{Number(nextMonth.slice(5))} 月的课排好了，请看一下</b><ChevronRight size={16} /></button>}
        {family && plan && (plan.status === "changes" || plan.status === "confirmed") && <p className="plan-state">{plan.status === "confirmed" ? <><Check size={15} />{Number(nextMonth.slice(5))} 月的课已确认{plan.cut ? `，因放假少了 ${plan.cut} 节` : ""}，等教务放进课表</> : `${Number(nextMonth.slice(5))} 月的课已经告诉教务，等回复`}<button onClick={() => setReview(true)}>再看看</button></p>}
        {family && plan?.status === "adjusting" && <p className="plan-state">{Number(nextMonth.slice(5))} 月的课教务在调整，好了会再请你看</p>}
        <div className="agenda" {...swipe} key={`${leaf}|${child}`} ref={list}>
          {cut && gone > 0 && <button className="gone" onClick={() => setPast(true)}><ChevronDown size={15} />显示本周上过的 {gone} 节</button>}
          {!a.data ? a.error ? <Failed text={a.error} retry={a.reload} /> : <Skeleton /> : !days.length ? <div className="empty"><p>{view === "month" ? (month > monthKey(now) && !inMonth.length && !waiting ? `${Number(month.slice(5))} 月还没排课` : `${dayLabel(day)}没有课`) : week === weekStart(now) ? "这周剩下的几天没有课" : monthKey(week) > monthKey(now) && !mine.some((l) => monthKey(l.startsAt) === monthKey(week)) ? `${Number(monthKey(week).slice(5))} 月还没排课` : "这一周没有课"}</p>{after && <button className="btn" onClick={() => setDay(dayStart(after.startsAt))}>下一节：{dayLabel(after.startsAt)} {WEEKDAYS[weekday(after.startsAt)]} {clock(after.startsAt)}</button>}{view === "week" && week <= weekStart(now) && <button className="btn" onClick={() => setWeek(week + 7 * DAY)}>看下一周</button>}</div> : days.map(({ day, list: ls }) => { const liveCount = ls.filter((x) => !x.cancelled).length; return (
            <section key={day} data-day={day}>
              <h2><b className={day === dayStart(now) ? "is-today" : ""}>{dayWord(day, now) || WEEKDAYS[weekday(day)]}</b><span>{dayLabel(day)}{dayWord(day, now) && ` ${WEEKDAYS[weekday(day)]}`}</span>{liveCount > 0 && <small>{liveCount} 节</small>}</h2>
              <div className="day-card">
                {ls.map((l) => {
                  if (l.ask) return (
                    <button key={l.id} className="ls ask-card" onClick={() => setReview(true)}>
                      <time><b>{clock(l.startsAt)}</b><span>{clock(l.endsAt)}</span></time>
                      <i className="rail" aria-hidden />
                      <div className="ls-main">
                        <div className="ls-row1"><b>{l.title}</b><em className="ls-tag ask">{l.ask === "已确认" ? <Check size={11} strokeWidth={2.6} /> : <CircleDashed size={11} strokeWidth={2.4} />}{l.ask}</em></div>
                        <div className="ls-row2"><span className="ls-who">{l.teachers.join("、")}</span></div>
                      </div>
                    </button>
                  );
                  const asked = reqs.data?.requests.find((r) => r.entryId === l.id && r.status === "open" && (!l.child || r.personId === l.child));
                  const isNext = l === next;
                  const who = family ? l.teachers.join("、") || KINDS[l.kind as Kind].label : l.students?.length ? l.students.map((s) => zh(s.name)).join("、") : l.info;
                  return (
                    <button key={l.id} className={`ls k-${l.kind}${isNext ? " next" : ""}${l.cancelled ? " off" : ""}${l.endsAt <= now ? " over" : ""}`} onClick={() => setOpen(l)}>
                      <time><b>{clock(l.startsAt)}</b><span>{clock(l.endsAt)}</span></time>
                      <i className="rail" aria-hidden />
                      <div className="ls-main">
                        <div className="ls-row1">
                          {l.kind !== "one" && <span className="ls-glyph"><Glyph kind={l.kind as Kind} size={13} /></span>}
                          <b>{l.title}</b>
                          {l.cancelled ? <em className="ls-tag off">已取消</em> : asked ? <em className="ls-tag wait">{asked.kind === "move" ? "在商量换时间" : "请假处理中"}</em> : isNext && untilText(l, now) ? <em className="ls-tag soon">{untilText(l, now)}</em> : null}
                        </div>
                        <div className="ls-row2">
                          {who && <span className="ls-who">{who}</span>}
                          {who && <span className="ls-dot" aria-hidden>·</span>}
                          <span className="ls-where">{l.place === "网课" ? <Video size={12} /> : <MapPin size={12} />}{l.place === "网课" ? "线上" : `${l.place}校区`}</span>
                        </div>
                        {localTime(l) && <div className="ls-tz">{localTime(l)}</div>}
                      </div>
                      {isNext && l.startsAt <= now && <i className="bar-on" style={{ width: `${((now - l.startsAt) / (l.endsAt - l.startsAt)) * 100}%` }} />}
                    </button>
                  );
                })}
              </div>
            </section>
          ); })}
        </div>
      </div>
      {open && <LessonSheet l={open} me={me} asked={reqs.data?.requests.find((r) => r.entryId === open.id && r.status !== "withdrawn" && (!open.child || r.personId === open.child))} onClose={() => setOpen(null)} />}
      {review && plan && <Review plan={plan} child={zh(me.people.find((p) => p.id === child)?.name ?? "")} onClose={() => { setReview(false); invalidate("/plans"); }} />}
    </div>
  );
}

function LessonSheet({ l, me, asked, onClose }: { l: Lesson; me: Me; asked?: ChangeRequest; onClose: () => void }) {
  const toast = useToast();
  const [kind, setKind] = useState<"leave" | "move" | null>(null);
  const [reason, setReason] = useState<"sick" | "personal">("personal");
  const [note, setNote] = useState("");
  // 师生都空的几个时间，点几个都行，省得来回问
  const [want, setWant] = useState<number[]>([]);
  const slots = useGet<{ slots: number[] }>(kind === "move" ? `/slots?entryId=${l.id}&month=${monthKey(l.startsAt)}` : null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const hint = kind === "leave" && me.role === "family" ? feeHint(l, me.now, reason) : "";
  // 面板变高时从原来的高度升上来，不一下跳上去
  const body = useRef<HTMLDListElement>(null), tall = useRef(0);
  useLayoutEffect(() => { const el = body.current?.closest<HTMLElement>(".sheet"); if (!el) return; const h = el.offsetHeight, by = h - tall.current; if (tall.current && by && innerWidth <= 900 && document.documentElement.dataset.motion === "on") el.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: 280, easing: "cubic-bezier(.2,.8,.2,1)" }); tall.current = h; });
  const withdraw = async () => { setBusy(true); try { await call("POST", "/requests/withdraw", { id: asked!.id }); invalidate("/requests"); toast({ text: "已撤回" }); onClose(); } catch (e) { invalidate("/requests"); toast({ text: (e as Error).message, bad: true }); } setBusy(false); };
  const can = !l.cancelled && l.endsAt > me.now && !asked && !["team", "duo"].includes(l.kind) && !(asked as ChangeRequest | undefined);
  // 班课是大家一起上，一位家长不能换整节的时间，只能请假
  const fixed = me.role === "family" && ["group", "evening"].includes(l.kind);
  const send = async () => { setBusy(true); setErr(""); try { await call("POST", "/requests", { entryId: l.id, child: l.child, kind, reason, note, ...(kind === "move" ? { want } : {}) }); invalidate("/requests"); toast({ text: "已告诉教务，处理好会显示在这里" }); onClose(); } catch (e) { setErr(`没交上：${(e as Error).message}`); } setBusy(false); };
  return (
    <Sheet title={l.title} onClose={onClose} dirty={!!note.trim() || want.length > 0} footer={kind ? <>{err && <p className="why" role="alert">{err}</p>}<button className="btn primary big" disabled={busy || (kind === "move" && !note.trim() && !want.length)} onClick={send}>{busy ? "正在提交" : "交给教务"}</button></> : !l.cancelled && l.endsAt > me.now ? <a className="btn big" href={`data:text/calendar;charset=utf-8,${encodeURIComponent(icsOf(l))}`} download={`${l.title}.ics`}><CalendarPlus size={18} />加到手机日历</a> : undefined}>
      <dl className="facts" ref={body}><dt>时间</dt><dd>{dayLabel(l.startsAt)} {WEEKDAYS[weekday(l.startsAt)]} {span(l.startsAt, l.endsAt)}{localTime(l) && <span className="quiet">{localTime(l)}</span>}</dd>{l.teachers.length > (me.role === "teacher" ? 1 : 0) && <><dt>老师</dt><dd>{l.teachers.join("、")}</dd></>}{l.students && l.students.length > 0 && <><dt>学生</dt><dd>{l.students.map((s) => `${s.name}${s.cancelled ? "（取消）" : ""}`).join("、")}</dd></>}<dt>地点</dt><dd>{l.place === "网课" ? "线上" : `${l.place}校区`}</dd>{l.info && <><dt>内容</dt><dd>{l.info}</dd></>}<dt>类型</dt><dd className="with-glyph"><Glyph kind={l.kind as Kind} size={14} />{KINDS[l.kind as Kind].label}</dd></dl>
      {asked && <p className="plan-state">{asked.status === "open" ? <>{asked.kind === "move" ? "换时间的申请，教务正在看" : "请假申请，教务正在处理"}<button disabled={busy} onClick={withdraw}>撤回</button></> : `${asked.status === "done" ? "教务已处理" : asked.kind === "move" ? "没能改" : "请假没同意"}${asked.reply ? `：${asked.reply}` : ""}`}</p>}
      {can && <div className="ask"><div className={`ask-kind${fixed ? " one" : ""}`}><button aria-pressed={kind === "leave"} onClick={() => setKind("leave")}>{familyOf(l.kind as Kind) === "meeting" ? "来不了" : "请假"}</button>{!fixed && <button aria-pressed={kind === "move"} onClick={() => setKind("move")}>换个时间</button>}</div>
        {kind === "leave" && <div className="chips" role="radiogroup" aria-label="原因">{([["personal", "有事"], ["sick", "生病"]] as const).map(([v, t]) => <button key={v} role="radio" aria-checked={reason === v} onClick={() => setReason(v)}>{t}</button>)}</div>}
        {kind === "move" && (slots.data?.slots.length ? <div className="slots" role="group" aria-label="可以换到的时间，能选几个">{slots.data.slots.map((t) => <button key={t} aria-pressed={want.includes(t)} onClick={() => setWant(want.includes(t) ? want.filter((x) => x !== t) : [...want, t])}><b>{WEEKDAYS[weekday(t)]} {clock(t)}</b><span>{dayLabel(t)}</span></button>)}</div> : !slots.data && !slots.error && <Skeleton rows={2} />)}
        {hint && <p className={`fee${/不收/.test(hint) ? " free" : ""}`}>{hint}</p>}
        {kind && <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} aria-label="说明" placeholder={kind === "move" ? slots.data?.slots.length ? "都不合适就写想换到什么时候" : "想换到什么时候，比如周末下午" : "可以不写"} />}</div>}
    </Sheet>
  );
}

/** 一屏一条固定安排，说行或者点出哪几天不行 */
function Review({ plan, child, onClose }: { plan: FamilyPlan; child: string; onClose: () => void }) {
  const groups = useMemo(() => groupPlan(plan.items), [plan.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 点到一半退出去接电话，回来接着点
  const key = `schedule-review-${plan.id}-${plan.rev}`;
  const [saved] = useState(() => { try { return JSON.parse(localStorage.getItem(key) ?? "null") as { i: number; no: Record<string, string>; message: string } | null; } catch { return null; } });
  const [i, setI] = useState(Math.min(saved?.i ?? 0, groups.length));
  const [back, setBack] = useState(false);
  const [no, setNo] = useState<Record<string, string>>(() => saved?.no ?? Object.fromEntries(plan.items.filter((x) => x.reply && !x.reply.ok).map((x) => [x.id, x.reply!.note])));
  const [asking, setAsking] = useState(false);
  const [message, setMessage] = useState(saved?.message ?? plan.message);
  const [state, setState] = useState<"" | "busy" | "done">("");
  const [err, setErr] = useState("");
  const g = groups[i], m = Number(plan.month.slice(5));
  const picked = g?.items.filter((x) => x.id in no) ?? [];
  useEffect(() => { setAsking(!!g && g.items.some((x) => x.id in no)); }, [i]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const old = document.body.style.overflow; document.body.style.overflow = "hidden"; return () => { document.body.style.overflow = old; }; }, []);
  useEffect(() => { if (state !== "done") localStorage.setItem(key, JSON.stringify({ i, no, message })); else localStorage.removeItem(key); }, [key, i, no, message, state]);
  // 旧的一题先退场，再换下一题
  const [out, setOut] = useState(false);
  const leave = (go: () => void) => { if (document.documentElement.dataset.motion !== "on") { go(); return; } if (out) return; setOut(true); setTimeout(() => { setOut(false); go(); }, 130); };
  const step = (n: number) => { setBack(n < 0); leave(() => setI(i + n)); };
  const fine = () => { const x = { ...no }; g.items.forEach((k) => delete x[k.id]); setNo(x); setAsking(false); step(1); };
  const send = async () => { setState("busy"); setErr(""); try { await call("POST", "/plans/reply", { id: plan.id, rev: plan.rev, notes: no, message }); setBack(false); leave(() => setState("done")); } catch (e) { setErr((e as Error).message); setState(""); } };
  const n = Object.keys(no).length;
  return (
    <div className="review" role="dialog" aria-modal="true" aria-label={`${m} 月排课`}>
      <header><button className="icon" aria-label={i ? "上一条" : "关闭"} onClick={() => (i && state !== "done" ? step(-1) : onClose())}><ArrowLeft size={20} /></button><div className="prog" aria-hidden>{[...groups, 0].map((_, k) => <i key={k} className={k < i || state === "done" ? "full" : k === i ? "on" : ""} />)}</div></header>
      {state === "done" ? <div className="q finish"><svg viewBox="0 0 56 56" width="56" height="56" aria-hidden><circle cx="28" cy="28" r="26" /><path d="M17 29l8 8 15-17" /></svg><h2>{n || message.trim() ? "已经告诉教务" : `${child} ${m} 月的课确认好了`}</h2><p>{n ? `想改的 ${n} 节，教务调好后会再请你看` : message.trim() ? "看过会回复你" : "教务放进课表后，这里就能看到"}</p><button className="btn primary big" onClick={onClose}>回到课表</button></div>
        : g ? <div className={`q${back ? " back" : ""}${out ? " out" : ""}`} key={i}>{i === 0 && plan.note && <p className="from-staff">{plan.note}</p>}<h2>{g.items.length > 1 ? g.when.split(" ")[0].replace("周", "每周") : dayLabel(g.items[0].startsAt)}<br />{g.when.split(" ")[1]}</h2><p className="q-sub">{g.title}，{g.teachers.join("、")}<br />{g.place === "网课" ? "线上" : `${g.place}校区`}</p>
          <div className="dates" hidden={g.items.length < 2 && !asking} role="group" aria-label="上课日期">{g.items.map((x) => <button key={x.id} disabled={!asking} aria-pressed={asking ? x.id in no : undefined} onClick={() => setNo((o) => { const c = { ...o }; if (x.id in c) delete c[x.id]; else c[x.id] = picked[0] ? no[picked[0].id] : ""; return c; })}>{dayLabel(x.startsAt)}</button>)}</div>
          {asking && <div className="q-ask">{g.items.length > 1 && <p>点一下不行的日期</p>}{picked.length > 0 && <textarea rows={2} autoFocus value={no[picked[0].id]} onChange={(e) => setNo((o) => ({ ...o, ...Object.fromEntries(picked.map((x) => [x.id, e.target.value])) }))} placeholder="想换到什么时候，可以不写" aria-label="说明" />}</div>}
          <div className="q-act">{asking ? <><button className="btn primary big" onClick={() => step(1)}>{picked.length ? `这 ${picked.length} 天不行，下一条` : "下一条"}</button><button className="btn ghost big" onClick={fine}>其实都行</button></> : <><button className="btn primary big" onClick={fine}><Check size={18} />可以</button><button className="btn big" onClick={() => { setAsking(true); if (g.items.length < 2) setNo((o) => ({ ...o, [g.items[0].id]: "" })); }}>{g.items.length > 1 ? "有几天不行" : "这天不行"}</button></>}</div></div>
          : <div className={`q${back ? " back" : ""}${out ? " out" : ""}`} key="end"><h2>{n ? `有 ${n} 节想改` : "都没问题"}</h2>{n > 0 && <ul className="changes">{plan.items.filter((x) => x.id in no).map((x) => <li key={x.id}><button onClick={() => { setBack(true); leave(() => setI(groups.findIndex((q) => q.items.some((y) => y.id === x.id)))); }}><b>{dayLabel(x.startsAt)} {WEEKDAYS[weekday(x.startsAt)]} {clock(x.startsAt)}</b><span>{x.title}{no[x.id] && `，${no[x.id]}`}</span><ChevronRight size={16} /></button></li>)}</ul>}<textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="还有什么要告诉教务，可以不写" aria-label="留言" />{err && <p className="why">{err}</p>}<div className="q-act"><button className="btn primary big" disabled={state === "busy"} onClick={send}>{state === "busy" ? "正在提交" : n || message.trim() ? "交给教务" : "确认"}</button></div></div>}
    </div>
  );
}
