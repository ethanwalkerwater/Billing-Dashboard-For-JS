import { useState } from "react";

import { CATS, TEMPLATES, WK, byDue, dateOf, days, dueGroups, dueText, md, seasonYear, today, ymd } from "./lib";
import { go, openTask, viewAs } from "./nav";
import { Ava, DateBtn, Due, Empty, FTile, Ic, OwnerSel, Picker, Ring, SAva } from "./ui";
import {
  addLog, addStudent, canViewAs, logText as logLine, addTask, addTasks, data, deleteRecord, isAdmin, isExt, isPlanner, isProj, isSuper, kids, live, markFresh, memberOf, mySids,
  noun, openLeaves, overdue, ownerName, prog, projs, render, roleName, self, st, staff, stu, task, thisWeek, toast, tops, updateMember, updateStudent, updateTask,
} from "./store";
import type { Rec, Student, Task } from "./store";

export function openModal(type: string, extra: Record<string, unknown> = {}) {
  const sid = st.page === "student" ? st.sid : "";
  st.menu = null;
  st.pop = null;
  if (st.detail) {
    // 从任务详情里点开文件：详情收起，地址回到页面
    st.detail = null;
    history.replaceState(null, "", st.page === "student" ? `#/s/${st.sid}` : `#/${st.page}`);
  }
  st.modal = {
    type, sid, _k: Date.now(),
    ...({
      task: { t: "", p: "new", owner: "", due: "", note: "", files: [] },
      upload: { cat: "会议纪要", note: "", files: [] },
      score: { stype: "标化", name: "", date: "", total: "", level: "", rows: [["", ""], ["", ""]], files: [] },
      tpl: { key: "uk", A: 0, off: new Set<number>() },
    } as Record<string, Record<string, unknown>>)[type],
    ...extra,
  };
  if (type === "tpl") {
    const s = stu(sid)!;
    st.modal.key = /美/.test(s.target) ? "us" : "uk";
    st.modal.A = Number(s.season.match(/\d{4}/)?.[0]) || seasonYear(s.grade);
  }
  st.anim = true;
  render();
}

export function toggleDone(t: Task) {
  if (t.done_at) return void updateTask(t.id, { done_at: null });
  void updateTask(t.id, { done_at: new Date().toISOString() });
  markFresh([t.id]);
  toast("已完成", ["撤销", () => void updateTask(t.id, { done_at: null })]);
}

function addSub(pid: string, title: string) {
  const p = task(pid)!;
  const id = addTask({ student_id: p.student_id, parent_id: pid, title, owner: p.owner });
  markFresh([id]);
  st.coll.delete(pid);
  render();
}

export const AddRow = ({ pid }: { pid: string }) => (
  <div className="addrow"><Ic n="plus" />
    <input placeholder="添加任务" aria-label="添加任务" onKeyDown={(e) => {
      const v = e.currentTarget.value.trim();
      if (e.key !== "Enter" || e.nativeEvent.isComposing || !v) return;
      addSub(pid, v);
      e.currentTarget.value = "";
    }} />
  </div>
);

// ---------- 任务行 ----------
export function TaskRow({ t, stuBadge, par, noOwner, sub }: { t: Task; stuBadge?: boolean; par?: boolean; noOwner?: boolean; sub?: boolean }) {
  const s = stu(t.student_id);
  const fc = data.files.filter((f) => f.task_id === t.id).length;
  const cc = data.logs.filter((l) => l.task_id === t.id && l.kind === "comment").length;
  const parent = t.parent_id ? task(t.parent_id) : undefined;
  return (
    <div className={`row-t ${t.done_at ? "done" : ""} ${sub ? "sub" : ""} ${st.fresh.has(t.id) ? "fresh" : ""}`}>
      <button type="button" className={`check ${t.done_at ? "on" : ""}`} aria-label={t.done_at ? "改回未完成" : "完成"} onClick={() => toggleDone(t)} />
      <button type="button" className="rt-title" onClick={() => openTask(t.id)}>{t.title}</button>
      <span className="rt-meta">
        {stuBadge && s ? <button type="button" className="badge outline" onClick={() => go({ page: "student", sid: s.id, stab: "tasks", owner: "" })}>{s.name}</button> : null}
        {par && parent ? <span className="trunc">{parent.title}</span> : null}
        {t.pushed >= 2 && !t.done_at ? <span className="badge amber">改期 {t.pushed} 次</span> : null}
        {fc ? <span className="ico"><Ic n="clip" s={14} />{fc}</span> : null}
        {cc ? <span className="ico"><Ic n="msg" s={14} />{cc}</span> : null}
        <Due t={t} />
        {noOwner ? null : <Ava o={t.owner} sid={t.student_id} cls="sm" />}
      </span>
    </div>
  );
}

function Grouped({ list, ...opt }: { list: Task[]; stuBadge?: boolean; par?: boolean; noOwner?: boolean }) {
  const groups = dueGroups(list);
  if (!groups.length) return null;
  return <>{groups.map(([h, ts, c]) => (
    <div key={h}><div className={`lh ${c ?? ""}`}>{h}<span className="n">{ts.length}</span></div>{ts.map((t) => <TaskRow key={t.id} t={t} {...opt} />)}</div>
  ))}</>;
}

// ---------- 我的待办 ----------
function quickAdd() {
  const q = st.qa, t = q.t.trim();
  if (!t) return;
  if (!q.sid) { st.pop = "qa"; return render(); }
  const id = addTask({ student_id: q.sid, parent_id: q.p || null, title: t, owner: q.owner || st.me, due: q.due || null });
  st.qa = { ...q, t: "", due: "" };
  markFresh([id]);
  toast(`已添加到${stu(q.sid)?.name}`);
}

export function Todo() {
  if (st.scope === "stu" && !isPlanner()) st.scope = "me";
  const mine = mySids();
  const F: Record<string, (t: Task) => boolean> = {
    me: (t) => t.owner === st.me,
    stu: (t) => mine.includes(t.student_id),
    ext: (t) => isExt(t.owner) && (!isPlanner() || mine.includes(t.student_id)),
  };
  const open = openLeaves();
  const list = open.filter(F[st.scope]).sort(byDue);
  const q = st.qa;
  const now = today();
  return (
    <>
      <div className="pgh"><div><h2>我的待办</h2><p>{md(now)} 周{WK[new Date(`${now}T00:00:00`).getDay()]}</p></div></div>
      <div className="qa">
        <input className="t" value={q.t} placeholder="添加待办，回车保存" aria-label="待办内容" onChange={(e) => { q.t = e.target.value; render(); }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); quickAdd(); } }} />
        <Picker k="qa" sid={q.sid} onPick={(sid) => { Object.assign(q, { sid, p: "" }); render(); }} />
        {q.sid ? (
          <select className={`select ${q.p ? "" : "is-ph"}`} aria-label="所属项目" value={q.p} onChange={(e) => { q.p = e.target.value; render(); }}>
            <option value="">不归入项目</option>
            {projs(q.sid).filter((t) => !t.done_at).map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        ) : null}
        <OwnerSel o={q.owner || st.me} sid={q.sid} onChange={(v) => { q.owner = v; render(); }} />
        <DateBtn v={q.due} onChange={(v) => { q.due = v; render(); }} />
        <button type="button" className="btn sm" onClick={quickAdd}>添加</button>
      </div>
      <div className="tb"><div className="tabs" role="tablist">
        {([["me", "我负责的"], ...(isPlanner() ? [["stu", "我的学生"]] : []), ["ext", "等学生和家长"]] as [string, string][]).map(([k, l]) => (
          <button type="button" key={k} role="tab" className={`tab ${st.scope === k ? "on" : ""}`} onClick={() => go({ scope: k as typeof st.scope })}>{l}<span className="n">{open.filter(F[k]).length}</span></button>
        ))}
      </div></div>
      <div className="list">
        {list.length ? <Grouped list={list} stuBadge par noOwner={st.scope === "me"} /> : <Empty icon="inbox" t="没有待办" d="在上面输入一句话就能添加" />}
      </div>
    </>
  );
}

// ---------- 团队待办（管理员） ----------
export function Team() {
  const open = openLeaves();
  const owners = [...staff().map((m) => m.user_id), "stu", "par", ""];
  const rows = owners.map((o) => {
    const ts = open.filter((t) => (t.owner || "") === o);
    return { o, n: ts.length, over: ts.filter(overdue).length, week: ts.filter(thisWeek).length, push: ts.filter((t) => t.pushed >= 2).length };
  }).filter((r) => r.n);
  const sel = st.tf;
  let list = open.filter((t) => sel === "" || (t.owner || "-") === sel);
  if (st.tstat === "over") list = list.filter(overdue);
  if (st.tstat === "push") list = list.filter((t) => t.pushed >= 2);
  list.sort(byDue);
  const nm = (o: string) => (o === "" || o === "-" ? "未指定" : o === "stu" ? "学生" : o === "par" ? "家长" : ownerName(o));
  const Stat = ({ l, v, c = "" }: { l: string; v: number; c?: string }) => <div className="card stat2"><small>{l}</small><b className={v && c ? c : ""}>{v}</b></div>;
  return (
    <>
      <div className="pgh"><div><h2>团队待办</h2><p>{open.length} 件进行中</p></div></div>
      <div className="stats">
        <Stat l="已逾期" v={open.filter(overdue).length} c="red" />
        <Stat l="本周到期" v={open.filter(thisWeek).length} />
        <Stat l="反复改期" v={open.filter((t) => t.pushed >= 2).length} c="amber" />
        <Stat l="没有负责人" v={open.filter((t) => !t.owner).length} />
      </div>
      <div className="team-cols"><aside className="team-side"><div className="tbl"><table>
        <thead><tr><th>负责人</th><th>进行中</th><th>逾期</th><th>本周</th><th>反复改期</th>{canViewAs() ? <th /> : null}</tr></thead>
        <tbody>{rows.map((r) => {
          const key = r.o || "-";
          return (
            <tr key={key} className={sel === key ? "sel" : ""} data-tf="" onClick={() => go({ tf: sel === key ? "" : key })}>
              <td><div className="row" style={{ gap: 10 }}><Ava o={r.o} cls="sm" /><span>{nm(r.o)}</span>{r.o && !isExt(r.o) ? <span className="muted">{roleName(memberOf(r.o))}</span> : null}</div></td>
              <td className="tnum">{r.n}</td><td className={`tnum ${r.over ? "num-red" : "muted"}`}>{r.over}</td><td className="tnum">{r.week}</td><td className={`tnum ${r.push ? "num-amber" : "muted"}`}>{r.push}</td>
              {canViewAs() ? <td style={{ textAlign: "right" }}>{r.o && !isExt(r.o) && r.o !== st.me ? <button type="button" className="btn ghost icon sm" aria-label={`以${nm(r.o)}的身份看`} title={`以${nm(r.o)}的身份看`} onClick={(e) => { e.stopPropagation(); viewAs(r.o); }}><Ic n="eye" /></button> : null}</td> : null}
            </tr>
          );
        })}</tbody>
      </table></div></aside>
      <div className="team-main"><div className="tb">
        <div className="tabs">{([["open", "全部"], ["over", "逾期"], ["push", "反复改期"]] as const).map(([k, l]) => (
          <button type="button" key={k} className={`tab ${st.tstat === k ? "on" : ""}`} onClick={() => go({ tstat: k })}>{l}</button>
        ))}</div>
        {sel ? <button type="button" className="btn outline sm" onClick={() => go({ tf: "" })}>{nm(sel)}<Ic n="x" /></button> : null}
      </div>
      <div className="list">{list.length ? <Grouped list={list} stuBadge par /> : <Empty icon="team" t="没有符合条件的待办" />}</div></div></div>
    </>
  );
}

// ---------- 学生列表 ----------
const AddTeacherButton = () => <button type="button" className="btn outline sm" onClick={() => openModal("feishu-teacher")}><Ic n="plus" />添加飞书老师</button>;

// 列表里直接改规划师：原生下拉，单选
function PlannerSel({ s }: { s: Student }) {
  const cur = s.planner_id && !staff().some((p) => p.user_id === s.planner_id) ? [memberOf(s.planner_id)].filter(Boolean) : [];
  return (
    <span className="ownsel">
      <Ava o={s.planner_id} cls="xs" />
      <select className={`select ${s.planner_id ? "" : "is-ph"}`} aria-label={`${s.name}的规划师`} value={s.planner_id ?? ""}
        onChange={(e) => { void updateStudent(s.id, { planner_id: e.target.value || null }); toast(`${s.name}的规划师改为${e.target.value ? ownerName(e.target.value) : "未指定"}`); }}>
        <option value="">未指定</option>
        {[...staff(), ...cur].map((p) => <option key={p!.user_id} value={p!.user_id}>{p!.name}</option>)}
      </select>
    </span>
  );
}

const nextProj = (sid: string) => projs(sid).filter((t) => !t.done_at && t.due && days(t.due) >= 0).sort(byDue)[0];

export function Students() {
  const canMine = isPlanner();
  const list = data.students.filter((s) => !canMine || st.sscope === "all" || s.planner_id === st.me);
  const open = openLeaves();
  const rows = list.map((s) => {
    const ts = open.filter((t) => t.student_id === s.id);
    return { s, n: ts.length, over: ts.filter(overdue).length, nx: nextProj(s.id) };
  }).sort((a, b) => b.over - a.over || a.s.name.localeCompare(b.s.name, "zh"));
  return (
    <>
      <div className="pgh"><div><h2>学生</h2><p>{list.length} 个学生</p></div><span className="grow" />
        {canMine ? <div className="tabs"><button type="button" className={`tab ${st.sscope === "mine" ? "on" : ""}`} onClick={() => go({ sscope: "mine" })}>我负责的</button><button type="button" className={`tab ${st.sscope === "all" ? "on" : ""}`} onClick={() => go({ sscope: "all" })}>全部</button></div> : null}
        {isSuper() ? <AddTeacherButton /> : null}
        <button type="button" className="btn sm" onClick={() => go({ page: "new" })}><Ic n="plus" />新建学生</button>
      </div>
      {rows.length ? (
        <div className="tbl"><table>
          <thead><tr><th>学生</th><th className="hide-m">目标</th><th>下一个项目</th><th>待办</th><th>逾期</th><th className="hide-m">规划师</th></tr></thead>
          <tbody>{rows.map(({ s, n, over, nx }) => (
            <tr key={s.id} data-sid="" onClick={() => go({ page: "student", sid: s.id, stab: "tasks", owner: "" })}>
              <td><div className="row" style={{ gap: 12 }}><SAva s={s} /><div><div style={{ fontWeight: 500 }}>{s.name}</div><div className="muted" style={{ fontSize: 13 }}>{[s.grade, s.sys].filter(Boolean).join(" · ")}</div></div></div></td>
              <td className="hide-m">{s.target || "—"}<div className="muted" style={{ fontSize: 13 }}>{s.season || "申请季未定"}</div></td>
              <td>{nx ? <>{nx.title}<div className="muted" style={{ fontSize: 13 }}>{dueText(nx.due, nx.est)}</div></> : <span className="muted">—</span>}</td>
              <td className="tnum">{n}</td><td className={`tnum ${over ? "num-red" : "muted"}`}>{over}</td>
              <td className="hide-m" onClick={(e) => e.stopPropagation()}><PlannerSel s={s} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      ) : <div className="list"><Empty icon="users" t={canMine && st.sscope === "mine" ? "你还没有负责的学生" : "还没有学生"} d="和家长聊的时候打开「新建学生」，边聊边填"><button type="button" className="btn outline sm" style={{ marginTop: 8 }} onClick={() => go({ page: "new" })}><Ic n="plus" />新建学生</button></Empty></div>}
    </>
  );
}

// ---------- 学生页 ----------
export const bestOf = (sid: string, name: string) => data.records.filter((x) => x.student_id === sid && x.name === name && x.total && !isNaN(+x.total)).sort((a, b) => +b.total - +a.total)[0];

export function StudentPage() {
  const s = stu(st.sid);
  if (!s) return <Empty icon="users" t="找不到这个学生" />;
  const open = openLeaves().filter((t) => t.student_id === s.id), over = open.filter(overdue);
  const nx = nextProj(s.id);
  const tg = Object.entries(s.targets || {})[0], best = tg && bestOf(s.id, tg[0]);
  const nsc = data.records.filter((x) => x.student_id === s.id).length, nf = data.files.filter((f) => f.student_id === s.id).length;
  const tabs: [typeof st.stab, string, number?][] = [["tasks", "任务", open.length], ["feed", "动态"], ["score", "成绩与成就", nsc], ["files", "资料", nf]];
  const Kpi = ({ l, children, cls = "" }: { l: string; children: React.ReactNode; cls?: string }) => <div className="card kpi"><small>{l}</small><b className={cls}>{children}</b></div>;
  return (
    <>
      <div className="stu-h"><SAva s={s} cls="xl" /><div style={{ minWidth: 0, flex: 1 }}><h2>{s.name}</h2><p>{[s.grade, s.sys, s.target, s.season].filter(Boolean).join(" · ") || "资料还没填"}</p></div>
        <button type="button" className="btn outline sm" onClick={() => openModal("student", { sid: s.id })}><Ic n="pencil" />资料</button></div>
      <div className="kpis">
        <Kpi l="规划师" cls="t"><Ava o={s.planner_id} cls="xs" />{s.planner_id ? ownerName(s.planner_id) : "未指定"}</Kpi>
        <Kpi l="待办">{open.length}{over.length ? <span className="badge red">逾期 {over.length}</span> : null}</Kpi>
        <Kpi l="下一个项目" cls="t">{nx ? <><span className="trunc">{nx.title}</span><span className="due" style={{ fontWeight: 400 }}>{dueText(nx.due, nx.est)}</span></> : "—"}</Kpi>
        {tg ? (
          <Kpi l={`${tg[0]} · 目标 ${tg[1]}`}>{best ? <>{best.total}{+best.total >= +tg[1] ? <span className="badge green">达标</span> : <span className="badge amber">差 {+(+tg[1] - +best.total).toFixed(1)}</span>}</> : "还没考"}</Kpi>
        ) : <Kpi l="成绩与成就">{nsc}</Kpi>}
      </div>
      <div className="tb"><div className="tabs" role="tablist">{tabs.map(([k, l, n]) => (
        <button type="button" key={k} role="tab" className={`tab ${st.stab === k ? "on" : ""}`} onClick={() => go({ stab: k })}>{l}{n !== undefined ? <span className="n">{n}</span> : null}</button>
      ))}</div></div>
      {st.stab === "tasks" ? <div className="stu-cols"><div className="stu-main"><TasksTab s={s} /></div><aside className="stu-side"><div className="fcat">动态</div><FeedTab s={s} /></aside></div> : st.stab === "feed" ? <FeedTab s={s} /> : st.stab === "score" ? <ScoreTab s={s} /> : <FilesTab s={s} />}
    </>
  );
}

function Group({ t }: { t: Task }) {
  const ch = kids(t.id), [d, n] = prog(t), coll = st.coll.has(t.id);
  const vis = ch.filter((c) => (st.showDone || !c.done_at) && (!st.owner || c.owner === st.owner));
  const hidden = ch.filter((c) => c.done_at).length, fc = data.files.filter((f) => f.task_id === t.id).length;
  return (
    <div className={`grp ${st.fresh.has(t.id) ? "fresh" : ""}`}>
      <div className="grp-h">
        <button type="button" className={`tw ${coll ? "" : "open"}`} aria-label={coll ? "展开" : "收起"} aria-expanded={!coll} onClick={() => { coll ? st.coll.delete(t.id) : st.coll.add(t.id); render(); }}><Ic n="chev" /></button>
        {n ? <Ring d={d} n={n} /> : <button type="button" className={`check ${t.done_at ? "on" : ""}`} aria-label="完成" onClick={() => toggleDone(t)} />}
        <button type="button" className="grp-t" onClick={() => openTask(t.id)}>{t.title}</button>
        {n ? <span className="due">{d}/{n}</span> : null}
        <span className="grow" />
        <span className="rt-meta">{fc ? <span className="ico"><Ic n="clip" s={14} />{fc}</span> : null}{t.est ? <span className="badge outline">预估</span> : null}{t.due || t.done_at ? <Due t={t} /> : <span className="due">无日期</span>}<Ava o={t.owner} sid={t.student_id} cls="sm" /></span>
      </div>
      {coll ? null : (
        <div className="grp-b">
          {vis.map((c) => <TaskRow key={c.id} t={c} sub />)}
          {!st.showDone && hidden && !st.owner ? <button type="button" className="linkrow" onClick={() => { st.showDone = true; render(); }}><Ic n="chev" s={14} />已完成 {hidden}</button> : null}
          <AddRow pid={t.id} />
        </div>
      )}
    </div>
  );
}

function TasksTab({ s }: { s: Student }) {
  const all = projs(s.id);
  const owners = [...new Set(data.tasks.filter((t) => t.student_id === s.id && live(t) && !t.done_at).map((t) => t.owner).filter(Boolean))] as string[];
  const finished = (t: Task) => !!t.done_at || (kids(t.id).length > 0 && kids(t.id).every((k) => k.done_at));
  const active = all.filter((t) => !finished(t) && (!st.owner || t.owner === st.owner || kids(t.id).some((k) => k.owner === st.owner && !k.done_at))).sort(byDue);
  const fin = all.filter(finished);
  const loose = tops(s.id).filter((t) => !isProj(t) && (st.showDone || !t.done_at) && (!st.owner || t.owner === st.owner)).sort(byDue);
  return (
    <>
      <div className="tb">
        <select className="input" style={{ height: 32, width: "auto" }} aria-label="负责人" value={st.owner} onChange={(e) => { st.owner = e.target.value; render(); }}>
          <option value="">所有人</option>{owners.map((o) => <option key={o} value={o}>{ownerName(o, s.id)}</option>)}
        </select>
        <button type="button" className="btn ghost sm" aria-pressed={st.showDone} onClick={() => { st.showDone = !st.showDone; render(); }}><span className={`check ${st.showDone ? "on" : ""}`} style={{ pointerEvents: "none" }} />显示已完成</button>
        <span className="grow" />
        <button type="button" className="btn outline sm" onClick={() => openModal("tpl")}><Ic n="route" />从模板添加</button>
        <button type="button" className="btn sm" onClick={() => openModal("task")}><Ic n="plus" />新建</button>
      </div>
      <div className="list">
        {active.length ? active.map((t) => <Group key={t.id} t={t} />) : (
          <Empty icon="list" t="还没有项目" d="新建一个项目，或者从路线模板添加"><button type="button" className="btn outline sm" style={{ marginTop: 8 }} onClick={() => openModal("tpl")}><Ic n="route" />从模板添加</button></Empty>
        )}
        {fin.length ? <><button type="button" className="linkrow top" onClick={() => { st.showFin = !st.showFin; render(); }}><Ic n={st.showFin ? "chevd" : "chev"} s={14} />已完成的项目 {fin.length}</button>{st.showFin ? fin.map((t) => <Group key={t.id} t={t} />) : null}</> : null}
      </div>
      {loose.length ? <div className="list" style={{ marginTop: 16 }}><div className="lh">不归入项目<span className="n">{loose.length}</span></div>{loose.map((t) => <TaskRow key={t.id} t={t} />)}</div> : null}
    </>
  );
}

// 动态：任务、资料、成绩的变化，最新的在最上面
const L = ({ t }: { t?: Task }) => (t ? <button type="button" className="lnk" onClick={() => openTask(t.id)}>{t.title}</button> : null);
function FeedTab({ s }: { s: Student }) {
  const ev: { at: string; by: string; h: React.ReactNode; k: string }[] = [];
  data.files.filter((f) => f.student_id === s.id && !f.task_id).forEach((f) => ev.push({ k: `f${f.id}`, at: f.created_at, by: f.created_by, h: <>上传了{f.category} <button type="button" className="lnk" onClick={() => openModal("file", { fid: f.id })}>{f.name}</button></> }));
  data.records.filter((x) => x.student_id === s.id).forEach((x) => ev.push({ k: `r${x.id}`, at: x.created_at, by: x.created_by, h: <>添加了{x.type === "奖项" ? "奖项" : x.type === "活动" ? "活动" : "成绩"} <b>{x.name}{x.total ? ` ${x.total}` : ""}</b></> }));
  data.logs.filter((l) => l.student_id === s.id).forEach((l) => {
    const t = l.task_id ? task(l.task_id) : undefined;
    const text = (l.data?.text ?? "") as string;
    const h = ({
      create: t ? <>创建了{noun(t)} <L t={t} /></> : null,
      done: <>完成了 <L t={t} />{l.data?.note ? <div className="m">{l.data.note}</div> : null}</>,
      undo: <>把 <L t={t} /> 改回未完成</>,
      push: <>改期 <L t={t} /> <span className="m">{md(l.data.from)} → {md(l.data.to)}</span></>,
      edit: <>修改了 <L t={t} /> <span className="m">{logLine(l)}</span></>,
      comment: <>评论了 <L t={t} /><div className="bubble">{text}</div></>,
      urge: <>督促了 <L t={t} /></>,
      cancel: <>取消了 <L t={t} /> <span className="m">{l.data?.reason}</span></>,
      restore: <>恢复了 <L t={t} /></>,
      file: <>给 <L t={t} /> 上传了 {text}</>,
      plain: <>{text}</>,
    } as Record<string, React.ReactNode>)[l.kind];
    if (h) ev.push({ k: `l${l.id}`, at: l.created_at, by: l.actor, h });
  });
  ev.sort((a, b) => b.at.localeCompare(a.at));
  let last = "";
  return (
    <div className="card"><div className="card-c">
      {ev.length ? ev.map((e) => {
        const d = dateOf(e.at), head = d !== last ? <div className="af-d">{ymd(d)}</div> : null;
        last = d;
        return <div key={e.k}>{head}<div className="af-i"><Ava o={e.by} sid={s.id} cls="sm" /><div><b>{ownerName(e.by, s.id)}</b> {e.h}</div></div></div>;
      }) : <Empty icon="clock" t="还没有动态" />}
    </div></div>
  );
}

// 成绩与成就
function ScoreTab({ s }: { s: Student }) {
  const sc = data.records.filter((x) => x.student_id === s.id).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const Parts = ({ x }: { x: Rec }) => <span className="parts">{(x.rows || []).map(([a, b], i) => <span key={i} className="badge secondary"><span className="muted" style={{ fontWeight: 400 }}>{a}</span>{b}</span>)}</span>;
  const Sec = ({ title, type, row }: { title: string; type: Rec["type"]; row: (x: Rec) => React.ReactNode }) => {
    const list = sc.filter((x) => x.type === type);
    return (
      <div className="card scard"><div className="card-h"><h3 className="card-t">{title}</h3><button type="button" className="btn outline sm card-a" onClick={() => openModal("score", { stype: type })}><Ic n="plus" />添加</button></div>
        {list.length ? list.map((x) => <div key={x.id} className={`srow ${st.fresh.has(x.id) ? "fresh" : ""}`}>
          <div className="nm"><b>{x.name}</b><small>{x.date ? `${ymd(x.date)}${type === "活动" ? " 起" : ""}` : ""}</small></div>{row(x)}<RowTools x={x} />
        </div>) : <div className="none">还没有</div>}
      </div>
    );
  };
  return (
    <>
      <Sec title="标化成绩" type="标化" row={(x) => { const tg = (s.targets || {})[x.name]; return <div className="row wrap" style={{ gap: 12, flexWrap: "wrap" }}><span className="total">{x.total}</span><Parts x={x} />{tg ? (+x.total >= +tg ? <span className="badge green">达到目标 {tg}</span> : <span className="badge amber">目标 {tg}</span>) : null}</div>; }} />
      <Sec title="校内成绩" type="校内" row={(x) => <Parts x={x} />} />
      <Sec title="竞赛与奖项" type="奖项" row={(x) => <span>{x.level ? <span className="badge outline">{x.level}</span> : null}</span>} />
      <Sec title="活动经历" type="活动" row={(x) => <span className="muted">{x.level}</span>} />
    </>
  );
}
function RowTools({ x }: { x: Rec }) {
  const [ask, setAsk] = useState(false);
  const f = x.file_id ? data.files.find((y) => y.id === x.file_id) : undefined;
  return (
    <span className="row" style={{ gap: 4 }}>
      {f ? <button type="button" className="btn ghost sm" onClick={() => openModal("file", { fid: f.id })}><Ic n="file" />原件</button> : null}
      {ask ? <button type="button" className="btn destructive sm" onClick={() => void deleteRecord(x.id)} onBlur={() => setAsk(false)} autoFocus>确认删除</button>
        : <button type="button" className="btn ghost icon sm" aria-label="删除" onClick={() => setAsk(true)}><Ic n="trash" /></button>}
    </span>
  );
}

function FilesTab({ s }: { s: Student }) {
  const fs = data.files.filter((f) => f.student_id === s.id).sort((a, b) => b.created_at.localeCompare(a.created_at));
  return (
    <>
      <div className="tb"><span className="grow" /><button type="button" className="btn sm" onClick={() => openModal("upload")}><Ic n="upload" />上传资料</button></div>
      {fs.length ? CATS.filter((c) => fs.some((f) => f.category === c)).map((c) => (
        <div key={c}>
          <div className="fcat">{c}<span className="badge secondary">{fs.filter((f) => f.category === c).length}</span></div>
          <div className="fgrid">{fs.filter((f) => f.category === c).map((f) => (
            <button type="button" key={f.id} className={`fcard ${st.fresh.has(f.id) ? "fresh" : ""}`} onClick={() => openModal("file", { fid: f.id })}>
              <FTile name={f.name} mime={f.mime} preview={f.preview} /><span><b>{f.name}</b><small>{f.task_id ? task(f.task_id)?.title : ownerName(f.created_by)} · {ymd(dateOf(f.created_at))}</small></span>
            </button>
          ))}</div>
        </div>
      )) : <div className="list"><Empty icon="folder" t="还没有资料" d="会议纪要、成绩单、证书都可以传上来"><button type="button" className="btn outline sm" style={{ marginTop: 8 }} onClick={() => openModal("upload")}><Ic n="upload" />上传资料</button></Empty></div>}
    </>
  );
}

// ---------- 新建学生（建档访谈） ----------
const NF = [
  { k: "who", t: "学生是谁", ask: "在哪所学校、几年级、什么课程体系？", fields: ["name", "grade", "school", "sys", "parent", "phone"] },
  { k: "goal", t: "想去哪", ask: "想去哪个国家、学什么？孩子和家长想的一样吗？", fields: ["countries", "major", "dream"] },
  { k: "now", t: "现在在哪", ask: "最近的校内成绩和标化成绩？", fields: ["scores", "tests"] },
  { k: "did", t: "做过什么", ask: "活动、比赛、夏校、奖项？", fields: ["acts"] },
  { k: "care", t: "家长最关心什么", ask: "最担心什么？预算大概多少？", fields: ["concerns", "budget", "worry"] },
  { k: "time", t: "时间上的硬约束", ask: "有没有已经报名的考试，或学校的截止？", fields: ["hard"] },
  { k: "hand", t: "交给谁", ask: "选规划师，可以直接按路线模板生成项目。", fields: ["planner"] },
];
export const NF_LABELS: Record<string, string> = {
  school: "学校", sys: "课程体系", phone: "联系方式", countries: "目标国家", major: "意向专业", dream: "梦校或目标层次", scores: "校内成绩", tests: "标化成绩",
  acts: "活动和奖项", concerns: "最关心", budget: "每年预算", worry: "其他顾虑", hard: "已知的考试和截止", meet: "首次规划会",
};
const FOLLOW: Record<string, string> = { goal: "补问家长：想去哪个国家、学什么", now: "补问家长：要一份最近的成绩单", care: "补问家长：最担心什么、预算范围", time: "补问家长：有没有已报名的考试或截止" };
const blankNF = () => ({ name: "", grade: "", school: "", sys: "", parent: "", phone: "", countries: [] as string[], major: "", dream: "", scores: "", tests: "", acts: "", concerns: [] as string[], budget: "", worry: "", hard: "", planner: isPlanner() ? st.me : "", tpl: "", meet: "" });
const nfVal = (k: string) => { const v = st.nf![k]; return Array.isArray(v) ? v.length : String(v || "").trim(); };
const nfDone = (sec: (typeof NF)[number]) => sec.fields.some(nfVal);

let creating = false;
async function createStudent() {
  if (creating) return;
  creating = true;
  const f = st.nf!, A = seasonYear(`G${f.grade}`), c = (f.countries as string[]).find((x) => x !== "还没定");
  const planner = f.planner as string;
  const id = await addStudent({
    name: f.name.trim(), grade: `G${f.grade}`, sys: f.sys, school: f.school.trim(), parent: f.parent.trim(), phone: f.phone.trim(), planner_id: planner, targets: {}, intake: f,
    target: `${c ? c + (["英国", "美国"].includes(c) ? "本科" : "") : "方向待定"} · ${f.major.trim() || "专业待定"}`, season: f.tpl ? `${A} 秋申请` : "",
  });
  const rows: Parameters<typeof addTasks>[0] = [];
  if (f.tpl) TEMPLATES[f.tpl].items.forEach(([yo, mo, dd, t, est]) => {
    const d = `${A + yo}-${String(mo).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    if (days(d) >= 0) rows.push({ student_id: id, is_project: true, title: t, due: d, est, owner: planner });
  });
  rows.push({ student_id: id, title: "开首次规划会", owner: planner, due: f.meet || null });
  Object.keys(FOLLOW).filter((k) => !nfDone(NF.find((x) => x.k === k)!)).forEach((k) => rows.push({ student_id: id, title: FOLLOW[k], owner: isAdmin() ? planner : self }));
  addTasks(rows);
  void addLog("plain", id, null, { text: "建档" });
  st.nf = null;
  creating = false;
  go({ page: "student", sid: id, stab: "tasks" });
  toast(`已建档，交给${ownerName(planner)}`);
}

export function NewStudent() {
  st.nf ||= blankNF();
  const f = st.nf;
  const set = (k: string, v: unknown) => { f[k] = v; render(); };
  const Fld = ({ k, lab, ph = "", full }: { k: string; lab: string; ph?: string; full?: boolean }) => (
    <div className="field" style={full ? { gridColumn: "1/-1" } : undefined}><label className="label" htmlFor={`nf-${k}`}>{lab}</label><input className="input" id={`nf-${k}`} value={f[k]} placeholder={ph} onChange={(e) => set(k, e.target.value)} /></div>
  );
  const Sel = ({ k, lab, opts }: { k: string; lab: string; opts: [string, string][] }) => (
    <div className="field"><label className="label" htmlFor={`nf-${k}`}>{lab}</label><select className="input" id={`nf-${k}`} value={f[k]} onChange={(e) => set(k, e.target.value)}><option value="">请选择</option>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
  );
  const Tog = ({ k, lab, opts }: { k: string; lab: string; opts: string[] }) => (
    <div className="field" style={{ gridColumn: "1/-1" }}><span className="label">{lab}</span><div className="toggles">{opts.map((o) => {
      const on = (f[k] as string[]).includes(o);
      return <button type="button" key={o} className={`toggle ${on ? "on" : ""}`} aria-pressed={on} onClick={() => set(k, on ? f[k].filter((x: string) => x !== o) : [...f[k], o])}>{o}</button>;
    })}</div></div>
  );
  const Area = ({ k, lab, ph }: { k: string; lab: string; ph: string }) => (
    <div className="field" style={{ gridColumn: "1/-1" }}><label className="label" htmlFor={`nf-${k}`}>{lab}</label><textarea className="input" id={`nf-${k}`} placeholder={ph} value={f[k]} onChange={(e) => set(k, e.target.value)} /></div>
  );
  // 注意：上面几个是渲染函数，直接调用而不是当组件用，免得每次输入都重建 input 丢焦点
  const body: Record<string, React.ReactNode> = {
    who: <>{Fld({ k: "name", lab: "姓名" })}{Sel({ k: "grade", lab: "年级", opts: [6, 7, 8, 9, 10, 11, 12].map((g) => [String(g), `G${g}`]) })}{Fld({ k: "school", lab: "学校" })}{Sel({ k: "sys", lab: "课程体系", opts: ["IGCSE", "A-Level", "IB", "AP", "普高"].map((x) => [x, x]) })}{Fld({ k: "parent", lab: "家长称呼", ph: "一诺妈妈" })}{Fld({ k: "phone", lab: "联系方式" })}</>,
    goal: <>{Tog({ k: "countries", lab: "目标国家", opts: ["英国", "美国", "港新", "加澳", "还没定"] })}{Fld({ k: "major", lab: "意向专业" })}{Fld({ k: "dream", lab: "梦校或目标层次" })}</>,
    now: <>{Fld({ k: "scores", lab: "校内成绩", full: true })}{Fld({ k: "tests", lab: "标化成绩", ph: "雅思 6.0（2026 年 9 月）", full: true })}</>,
    did: Area({ k: "acts", lab: "活动和奖项", ph: "一行一条" }),
    care: <>{Tog({ k: "concerns", lab: "最关心", opts: ["学校排名", "专业和就业", "安全", "费用", "时间来不及", "孩子的意愿"] })}{Sel({ k: "budget", lab: "每年预算", opts: ["30 万以内", "30–50 万", "50–80 万", "80 万以上", "不方便说"].map((x) => [x, x]) })}{Area({ k: "worry", lab: "其他顾虑", ph: "" })}</>,
    time: Area({ k: "hard", lab: "已知的考试和截止", ph: "12 月雅思已报名" }),
    hand: <>{Sel({ k: "planner", lab: "规划师", opts: staff().map((p) => [p.user_id, p.name]) })}{Sel({ k: "tpl", lab: "路线模板", opts: Object.entries(TEMPLATES).map(([k, v]) => [k, v.name]) })}
      <div className="field"><span className="label">首次规划会</span><DateBtn v={f.meet} onChange={(v) => set("meet", v)} variant="outline" label="选择日期" full /></div></>,
  };
  const miss = ["name", "grade", "parent", "planner"].filter((k) => !nfVal(k));
  return (
    <>
      <div className="pgh"><div><h2>新建学生</h2><p>和家长聊的时候边聊边填，没聊到的会变成补问待办。</p></div></div>
      <div className="nf">
        <div className="nfmain">{NF.map((sec) => (
          <section className="card" id={`nf-${sec.k}`} key={sec.k}><div className="card-h"><h3 className="card-t">{sec.t}</h3><p className="card-d">{sec.ask}</p></div><div className="card-c"><div className="form-2">{body[sec.k]}</div></div></section>
        ))}</div>
        <aside className="card nfside"><div className="card-h"><h3 className="card-t">沟通清单</h3></div><div className="card-c">
          {NF.map((sec) => (
            <button type="button" key={sec.k} className={`ckl ${nfDone(sec) ? "ok" : ""}`} onClick={() => document.getElementById(`nf-${sec.k}`)?.scrollIntoView({ behavior: "smooth", block: "start" })}>
              <span className={`dot-ok ${nfDone(sec) ? "on" : ""}`}>{nfDone(sec) ? <Ic n="check" s={11} /> : null}</span>{sec.t}
            </button>
          ))}
          <button type="button" className="btn" style={{ width: "100%", marginTop: 16 }} disabled={miss.length > 0} onClick={() => void createStudent()}>建档</button>
          {miss.length ? <p className="muted" style={{ fontSize: 13, margin: "8px 0 0" }}>还差：{miss.map((k) => ({ name: "姓名", grade: "年级", parent: "家长称呼", planner: "规划师" })[k]).join("、")}</p> : null}
          {!staff().length ? <p className="muted" style={{ fontSize: 13, margin: "8px 0 0" }}>还没有开通规划师</p> : null}
        </div></aside>
      </div>
    </>
  );
}

// ---------- 老师和权限（超级管理员） ----------
export function Members() {
  const list = [...data.members].sort((a, b) => Number(!!a.role && a.active) - Number(!!b.role && b.active) || a.created_at.localeCompare(b.created_at));
  const pending = list.filter((m) => !m.role);
  const rest = list.filter((m) => m.role);
  const count = (uid: string) => openLeaves().filter((t) => t.owner === uid).length;
  return (
    <>
      <div className="pgh"><div><h2>老师和权限</h2><p>{rest.filter((m) => m.active).length} 位已开通</p></div><span className="grow" /><AddTeacherButton /></div>
      <div className="card" style={{ marginBottom: 24 }}><div className="card-h"><h3 className="card-t">待开通</h3>{pending.length ? null : <p className="card-d" style={{ paddingBottom: 24 }}>暂无待开通的老师</p>}</div>{pending.length ? <div className="card-c" style={{ display: "grid", gap: 12 }}>
        {pending.map((m) => (
          <div key={m.user_id} className="row" style={{ gap: 12, flexWrap: "wrap" }}>
            <Ava o={m.user_id} cls="sm" /><b style={{ fontWeight: 500 }}>{m.name}</b>{m.active ? <span className="badge secondary">仅分配</span> : <span className="muted" style={{ fontSize: 13 }}>{ymd(dateOf(m.created_at))} 申请</span>}<span className="grow" />
            <button type="button" className="btn outline sm" onClick={() => void updateMember(m.user_id, { role: "admin", active: true })}>开通为管理员</button>
            <button type="button" className="btn sm" onClick={() => void updateMember(m.user_id, { role: "planner", active: true })}>开通为规划师</button>
          </div>
        ))}
      </div> : null}</div>
      <div className="tbl"><table>
        <thead><tr><th>老师</th><th>身份</th><th className="hide-m">超级管理员</th><th className="hide-m">进行中</th><th>状态</th><th /></tr></thead>
        <tbody>{rest.map((m) => {
          const me = m.user_id === self;
          return (
            <tr key={m.user_id}>
              <td><div className="row" style={{ gap: 10 }}><Ava o={m.user_id} cls="sm" /><span>{m.name}</span>{me ? <span className="badge secondary">我</span> : null}</div></td>
              <td><select className="select" value={m.role ?? ""} disabled={me} aria-label="身份" onChange={(e) => void updateMember(m.user_id, { role: e.target.value as "planner" | "admin" })}>
                <option value="planner">规划师</option><option value="admin">管理员</option></select></td>
              <td className="hide-m"><button type="button" className={`check ${m.is_super ? "on" : ""}`} disabled={me} aria-label="超级管理员" onClick={() => void updateMember(m.user_id, { is_super: !m.is_super })} /></td>
              <td className="hide-m tnum">{count(m.user_id)}</td>
              <td>{m.active ? <span className="badge green">在用</span> : <span className="badge secondary">已停用</span>}</td>
              <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                {m.active && !me ? <button type="button" className="btn ghost sm" onClick={() => viewAs(m.user_id)}><Ic n="eye" />以 TA 的身份看</button> : null}
                {me ? null : <button type="button" className="btn ghost sm" onClick={() => void updateMember(m.user_id, { active: !m.active })}>{m.active ? "停用" : "启用"}</button>}
              </td>
            </tr>
          );
        })}</tbody>
      </table></div>
    </>
  );
}
