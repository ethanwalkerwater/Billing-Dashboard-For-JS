import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import type { DirectoryTeacher } from "../functions/planning-api";
import { callApi } from "./cloudbase";
import { CATS, TEMPLATES, dateOf, guessCat, md, seasonYear, today, tplRows, ymd } from "./lib";
import { go, openTask, viewAs } from "./nav";
import { AddRow, NF_LABELS, TaskRow, openModal, toggleDone } from "./pages";
import { Ava, DateBtn, Empty, FTile, Ic, OwnerOpts, OwnerSel, Picker, Ring, SAva } from "./ui";
import {
  addFeishuTeacher, addRecord, addTask, addTasks, canViewAs, data, deleteFile, fileUrl, htmlPageUrl, isExt, isProj, isSuper, kids, logText, markFresh, memberOf, noun, nudge, ownerName,
  pendingOf, prog, projs, render, roleName, self, st, staff, stu, task, toast, updateFile, updateStudent, updateTask, uploadFiles, addLog,
} from "./store";
import type { Pending, Task } from "./store";

export function close() {
  go({});
}

export function Overlay() {
  const t = st.detail ? task(st.detail) : undefined;
  const anim = st.anim;
  useEffect(() => { st.anim = false; });
  if (t) return <><div className="backdrop" onClick={close} /><aside className={`sheet ${anim ? "enter" : ""}`} role="dialog" aria-modal="true"><div className="drawer-bar" /><Detail key={t.id} t={t} /></aside></>;
  if (!st.modal) return null;
  const wide = ["score", "tpl", "file", "student"].includes(st.modal.type);
  return <><div className="backdrop" onClick={close} /><div className={`dialog ${wide ? "wide" : ""} ${anim ? "enter" : ""}`} role="dialog" aria-modal="true" aria-labelledby="planning-dialog-title"><div className="drawer-bar" /><Modal key={st.modal._k} /></div></>;
}

// ---------- 任务详情（Sheet） ----------
function apply(t: Task, f: string, v: string) {
  if (f === "title") { v = v.trim(); if (v && v !== t.title) void updateTask(t.id, { title: v }); return; }
  if (f === "note") { if (v !== t.note) void updateTask(t.id, { note: v }); return; }
  if (f === "owner") { if ((t.owner || "") !== v) void updateTask(t.id, { owner: v || null }); return; }
  if (f === "due") { if ((t.due || "") !== v) void updateTask(t.id, { due: v || null }); return; }
  if (f === "parent") { void updateTask(t.id, { parent_id: v || null }); return; }
  if (f === "student") { if (t.student_id !== v) void updateTask(t.id, { student_id: v, parent_id: null }); }
}

const chaseText = (t: Task) => {
  const s = stu(t.student_id)!;
  const who = t.owner === "par" ? (s.parent || "家长") : s.name;
  return `${who}您好，提醒一下：${t.title}${t.due ? `，${md(t.due)}前完成` : ""}。有问题随时找我～`;
};

function Detail({ t }: { t: Task }) {
  const s = stu(t.student_id)!;
  const par = t.parent_id ? task(t.parent_id) : undefined;
  const ch = kids(t.id), [d, n] = prog(t);
  const fs = data.files.filter((f) => f.task_id === t.id);
  const lg = data.logs.filter((l) => l.task_id === t.id);
  const urge = t.owner && !isExt(t.owner) && t.owner !== self && !t.done_at;
  const chase = isExt(t.owner) && !t.done_at;
  const cmt = useRef<HTMLTextAreaElement>(null);
  const why = useRef<HTMLTextAreaElement>(null);
  const histText: Record<string, string> = { done: "标记完成", undo: "改回未完成", urge: "督促了负责人", restore: "恢复了", create: `创建了这个${noun(t)}` };
  const feed = lg.map((l) => ({
    key: l.id, at: l.created_at, by: l.actor, c: l.kind === "comment",
    text: l.kind === "comment" ? String(l.data?.text ?? "") : l.kind === "push" ? `改期 ${logText(l)}` : l.kind === "edit" ? `修改 ${logText(l)}` : l.kind === "cancel" ? `取消 ${logText(l)}` : l.kind === "file" ? `上传了 ${logText(l)}` : histText[l.kind] ?? logText(l),
  }));
  if (!lg.some((l) => l.kind === "create")) feed.unshift({ key: -1, at: t.created_at, by: t.created_by, c: false, text: `创建了这个${noun(t)}` });
  const send = () => {
    const v = cmt.current?.value.trim();
    if (!v) return cmt.current?.focus();
    void addLog("comment", t.student_id, t.id, { text: v });
    cmt.current!.value = "";
  };
  return (
    <>
      <div className="sh-h">
        <div className="sh-d"><SAva s={s} cls="xs" /><button type="button" onClick={() => go({ page: "student", sid: s.id, stab: "tasks" })}>{s.name}</button>{par ? <><Ic n="chev" s={14} /><button type="button" onClick={() => openTask(par.id)}>{par.title}</button></> : null}</div>
        <div className="sh-x row" style={{ gap: 4 }}>
          <div className="sh-tools">
            {urge ? <button type="button" className="btn outline sm" onClick={() => void nudge(t.id)}><Ic n="bell" />督促</button> : null}
            {chase ? <button type="button" className="btn outline sm" onClick={() => { void navigator.clipboard?.writeText(chaseText(t)).then(() => toast("催办消息已复制，去微信粘贴")); }}><Ic n="copy" />催办</button> : null}
            <button type="button" className="btn ghost icon sm" data-menu="" aria-label="更多" onClick={() => { st.menu = st.menu === "task" ? null : "task"; render(); }}><Ic n="more" /></button>
            {st.menu === "task" ? <div className="popover dd"><button type="button" className="dd-item danger" onClick={() => { st.menu = null; st.cancelAsk = !st.cancelAsk; render(); }}><Ic n="x" />取消{noun(t)}</button></div> : null}
          </div>
          <button type="button" className="btn ghost icon sm" aria-label="关闭" onClick={close}><Ic n="x" /></button>
        </div>
      </div>
      <div className="sh-b">
        {st.cancelAsk ? (
          <div className="card" style={{ padding: 16, marginBottom: 20, boxShadow: "none" }}>
            <div className="field"><label className="label" htmlFor="cxWhy">取消原因</label><textarea ref={why} autoFocus className="input" id="cxWhy" placeholder="所有老师都能看到" /></div>
            <div className="row" style={{ marginTop: 12, justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn outline sm" onClick={() => { st.cancelAsk = false; render(); }}>保留</button>
              <button type="button" className="btn destructive sm" onClick={() => {
                const reason = why.current?.value.trim();
                if (!reason) return why.current?.focus();
                void updateTask(t.id, { cancelled_at: new Date().toISOString(), cancel_reason: reason });
                close();
                toast(`${noun(t)}已取消`, ["撤销", () => void updateTask(t.id, { cancelled_at: null, cancel_reason: null })]);
              }}>取消{noun(t)}</button>
            </div>
          </div>
        ) : null}
        <div className="ttl">
          {n ? <Ring d={d} n={n} sz={20} /> : <button type="button" className={`check ${t.done_at ? "on" : ""}`} aria-label="完成" onClick={() => toggleDone(t)} />}
          <textarea className="ttl-in" rows={1} aria-label={`${noun(t)}名称`} defaultValue={t.title} key={t.title}
            onBlur={(e) => apply(t, "title", e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } }} />
        </div>
        <div className="props">
          <span>学生</span><div>{t.parent_id ? <span className="row" style={{ gap: 8, padding: "0 10px" }}><SAva s={s} cls="xs" />{s.name}</span> : <Picker k="det" sid={t.student_id} onPick={(v) => apply(t, "student", v)} />}</div>
          {!isProj(t) ? <><span>所属项目</span><div>
            <select className={`select ${t.parent_id ? "" : "is-ph"}`} aria-label="所属项目" value={t.parent_id ?? ""} onChange={(e) => apply(t, "parent", e.target.value)}>
              <option value="">不归入项目</option>{projs(t.student_id).filter((x) => x.id !== t.id && (!x.done_at || x.id === t.parent_id)).map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
            </select></div></> : null}
          <span>负责人</span><div><OwnerSel o={t.owner} sid={t.student_id} onChange={(v) => apply(t, "owner", v)} /></div>
          <span>截止</span><div>
            <DateBtn v={t.due} onChange={(v) => apply(t, "due", v)} label="没有日期" />
            {t.due ? <button type="button" className="btn ghost icon sm" aria-label="清除日期" onClick={() => apply(t, "due", "")}><Ic n="x" /></button> : null}
            {t.est ? <span className="badge outline">预估</span> : null}
            {t.pushed ? <span className={`badge ${t.pushed >= 2 ? "amber" : "secondary"}`}>改期 {t.pushed} 次</span> : null}
          </div>
          {t.done_at ? <><span>完成于</span><div style={{ padding: "0 10px" }}>{md(dateOf(t.done_at))}</div></> : null}
        </div>
        <div className="field"><label className="label" htmlFor="tNote">{t.done_at ? "结果" : "说明"}</label>
          <textarea className="input" id="tNote" placeholder={t.done_at ? "写一下结果" : "补充说明"} defaultValue={t.note} key={`n${t.note}`} onBlur={(e) => apply(t, "note", e.target.value)} /></div>
        {isProj(t) ? (
          <div className="sec"><div className="sec-h">任务<span className="n">{n ? `${d}/${n}` : ""}</span></div>
            <div className="list subl">{ch.map((c) => <TaskRow key={c.id} t={c} />)}<AddRow pid={t.id} /></div></div>
        ) : null}
        <div className="sec"><div className="sec-h">附件<span className="n">{fs.length || ""}</span><span className="grow" />
          <label className="btn outline sm upl"><Ic n="upload" />上传<input type="file" multiple onChange={(e) => {
            const list = [...(e.target.files ?? [])].map((f) => pendingOf(f, guessCat(f.name)));
            e.target.value = "";
            if (list.length) void uploadFiles(t.student_id, t.id, list).then((ids) => { if (ids.length) toast(`已上传 ${ids.length} 个附件`); });
          }} /></label></div>
          {fs.length ? <div className="atts">{fs.map((f) => <div key={f.id} className="att"><FTile name={f.name} mime={f.mime} preview={f.preview} /><span>{f.name}</span><span className="badge secondary">{f.category}</span><button type="button" className="btn ghost sm" onClick={() => openModal("file", { fid: f.id })}>查看</button></div>)}</div> : null}
        </div>
        <div className="sec"><div className="sec-h">动态</div>
          {feed.map((h) => (
            <div key={h.key} className="af-i"><Ava o={h.by} sid={t.student_id} cls="xs" /><div><b>{ownerName(h.by, t.student_id)}</b> <span className="m">{h.c ? "" : `${h.text} · `}{md(dateOf(h.at))}</span>{h.c ? <div className="bubble">{h.text}</div> : null}</div></div>
          ))}
          <div className="cbox"><textarea ref={cmt} className="input" placeholder="写评论" aria-label="评论" /><button type="button" className="btn sm" onClick={send}>发送</button></div>
        </div>
      </div>
    </>
  );
}

// ---------- 弹窗（Dialog） ----------
const Dlg = ({ title, desc, children, foot }: { title: string; desc?: string; children: ReactNode; foot?: ReactNode }) => (
  <>
    <div className="dlg-h"><h2 className="dlg-t" id="planning-dialog-title">{title}</h2>{desc ? <p className="dlg-d">{desc}</p> : null}</div>
    <button type="button" className="btn ghost icon sm dlg-x" aria-label="关闭" onClick={close}><Ic n="x" /></button>
    <div className="dlg-b">{children}</div>
    {foot ? <div className="dlg-f">{foot}</div> : null}
  </>
);
const Foot = ({ ok, disabled, onOk, busy }: { ok: string; disabled?: boolean; onOk: () => void; busy?: boolean }) => (
  <><button type="button" className="btn outline" onClick={close}>取消</button><button type="button" className="btn" disabled={disabled || busy} onClick={onOk}>{busy ? "正在保存…" : ok}</button></>
);

function FeishuTeacherDialog() {
  const modal = st.modal;
  const [teachers, setTeachers] = useState<DirectoryTeacher[]>();
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const requested = useRef(false);

  function load() {
    setError("");
    void callApi<{ teachers: DirectoryTeacher[] }>({ action: "feishu-teachers" })
      .then((result) => setTeachers(result.teachers))
      .catch((cause: Error) => setError(cause.message));
  }
  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    load();
  }, []);

  const search = query.trim().toLowerCase();
  const available = teachers?.filter((teacher) => {
    const existing = memberOf(teacher.userId);
    return !existing?.active && !existing?.role
      && [teacher.name, ...teacher.departments].some((label) => label.toLowerCase().includes(search));
  });

  async function save() {
    if (saving || !available?.some((teacher) => teacher.openId === openId)) return;
    setSaving(true);
    setError("");
    try {
      const member = await addFeishuTeacher(openId);
      if (st.modal === modal) close();
      toast(`已添加 ${member.name}，可在规划师下拉中选择`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "添加失败，请重试");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dlg title="添加飞书老师" desc="添加后即可分配学生。后台权限在「老师和权限」开通。"
      foot={<Foot ok="添加老师" disabled={!openId} busy={saving} onOk={() => void save()} />}>
      <div className="form">
        {error ? <p className="muted" role="alert">{error}</p> : null}
        {available ? (
          <>
            <div className="field"><label className="label" htmlFor="teacher-search">搜索姓名或部门</label>
              <input className="input" id="teacher-search" autoFocus disabled={saving} value={query} onChange={(e) => { setQuery(e.target.value); setOpenId(""); }} />
            </div>
            <div className="field"><label className="label" htmlFor="feishu-teacher">飞书老师</label>
              <select className="input" id="feishu-teacher" value={openId} disabled={!available.length || saving} onChange={(e) => setOpenId(e.target.value)}>
                <option value="">{available.length ? "请选择老师" : "没有符合条件的老师"}</option>
                {available.map((teacher) => <option key={teacher.openId} value={teacher.openId}>{[teacher.name, ...teacher.departments].join(" · ")}</option>)}
              </select>
            </div>
          </>
        ) : error ? <button type="button" className="btn outline sm" onClick={load}>重试</button> : <p className="muted" role="status">正在读取飞书通讯录…</p>}
      </div>
    </Dlg>
  );
}

function Files({ m, label = "附件", cat }: { m: Record<string, any>; label?: string; cat?: string }) {
  const files = m.files as Pending[];
  return (
    <div className="field"><span className="label">{label}</span>
      <label className="btn outline upl" style={{ justifySelf: "start" }}><Ic n="upload" />选择文件<input type="file" multiple onChange={(e) => {
        files.push(...[...(e.target.files ?? [])].map((f) => pendingOf(f, cat ?? guessCat(f.name))));
        e.target.value = "";
        render();
      }} /></label>
      {files.length ? <div className="atts" style={{ marginTop: 8 }}>{files.map((f, i) => (
        <div key={i} className="att"><FTile name={f.name} preview={f.preview} /><span>{f.name}</span><button type="button" className="btn ghost icon sm" aria-label="移除" onClick={() => { files.splice(i, 1); render(); }}><Ic n="x" /></button></div>
      ))}</div> : null}
    </div>
  );
}

const NewMenu = () => (
  <>
    {([["task", "route", "项目", { p: "new" }], ["task", "list", "任务", { p: "" }], ["upload", "upload", "资料", {}], ["score", "trophy", "成绩或奖项", {}]] as const).map(([k, i, l, extra]) => (
      <button type="button" key={l} className="dd-item" onClick={() => openModal(k, extra)}><Ic n={i} />{l}</button>
    ))}
    <div className="dd-sep" />
    <button type="button" className="dd-item" onClick={() => go({ page: "new" })}><Ic n="user" />学生</button>
  </>
);
export { NewMenu };

/** 身份菜单：超级管理员能管老师、以别人的身份看；所有人都能退出 */
export function RoleList({ onSignOut }: { onSignOut: () => void }) {
  const me = memberOf(self);
  return (
    <>
      <div className="dd-label">{me?.name}<span className="muted" style={{ fontWeight: 400, marginLeft: 8, fontSize: 12 }}>{roleName(me)}{me?.is_super ? " · 超级管理员" : ""}</span></div>
      <div className="dd-sep" />
      {isSuper() ? <button type="button" className="dd-item" onClick={() => go({ page: "members" })}><Ic n="shield" />老师和权限</button> : null}
      {canViewAs() ? (
        <>
          <div className="dd-label muted" style={{ fontSize: 12, fontWeight: 500 }}>以谁的身份看</div>
          {staff().map((p) => (
            <button type="button" key={p.user_id} className={`dd-item ${st.me === p.user_id ? "on" : ""}`}
              onClick={() => viewAs(p.user_id)}>
              <Ava o={p.user_id} cls="xs" />{p.name}<span className="sc">{roleName(p)}</span>
            </button>
          ))}
          <div className="dd-sep" />
        </>
      ) : null}
      <button type="button" className="dd-item" onClick={onSignOut}><Ic n="logout" />退出登录</button>
    </>
  );
}

let onSignOutRef: () => void = () => undefined;
export const setSignOut = (fn: () => void) => { onSignOutRef = fn; };

function Modal() {
  const m = st.modal!;
  const s = stu(m.sid);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: unknown) => { m[k] = v; render(); };
  const needStudent = () => { if (m.sid) return false; st.pop = "m"; render(); toast("先选学生"); return true; };

  if (m.type === "actions") return <Dlg title="新建"><div className="dd" style={{ padding: 0, margin: "-8px -8px 0" }}><NewMenu /></div></Dlg>;
  if (m.type === "role") return <Dlg title="我"><div className="dd" style={{ padding: 0, margin: "-8px -8px 0" }}><RoleList onSignOut={onSignOutRef} /></div></Dlg>;
  if (m.type === "feishu-teacher") return <FeishuTeacherDialog />;

  if (m.type === "task") {
    const isNew = m.p === "new";
    const submit = async () => {
      if (needStudent()) return;
      const title = String(m.t).trim();
      if (!title) { document.getElementById("mT")?.focus(); return toast(`写一下${isNew ? "项目" : "任务"}名称`); }
      setBusy(true);
      const id = addTask({ student_id: m.sid, parent_id: isNew ? null : m.p || null, is_project: isNew, title, owner: m.owner || null, due: m.due || null, note: m.note });
      const files = m.files as Pending[];
      markFresh([id]);
      if (st.page === "student" && st.sid === m.sid) st.stab = "tasks";
      close();
      toast(isNew ? "项目已创建" : "任务已创建", ["打开", () => openTask(id)]);
      if (files.length) await uploadFiles(m.sid, id, files);
    };
    return (
      <Dlg title={isNew ? "新建项目" : "新建任务"} foot={<Foot ok="创建" onOk={() => void submit()} busy={busy} />}>
        <div className="form">
          <div className="field"><label className="label" htmlFor="mT">名称</label><input className="input" id="mT" autoFocus value={m.t} placeholder={isNew ? "比如：ED 申请 · 卡内基梅隆" : "比如：主文书终稿"}
            onChange={(e) => set("t", e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }} /></div>
          <div className="form-2">
            <div className="field"><label className="label">学生</label><Picker k="m" sid={m.sid} variant="outline" full onPick={(sid) => { Object.assign(m, { sid, p: m.p === "new" ? "new" : "" }); render(); }} /></div>
            <div className="field"><label className="label" htmlFor="mP">所属项目</label><select className="input" id="mP" value={m.p} onChange={(e) => set("p", e.target.value)}>
              <option value="new">新建项目</option><option value="">不归入项目</option>{s ? projs(m.sid).filter((t) => !t.done_at).map((t) => <option key={t.id} value={t.id}>{t.title}</option>) : null}</select></div>
            <div className="field"><label className="label" htmlFor="mO">负责人</label><select className="input" id="mO" value={m.owner} onChange={(e) => set("owner", e.target.value)}><option value="">未指定</option><OwnerOpts sid={m.sid} /></select></div>
            <div className="field"><span className="label">截止（选填）</span><DateBtn v={m.due} onChange={(v) => set("due", v)} variant="outline" label="选择日期" full /></div>
          </div>
          <div className="field"><label className="label" htmlFor="mNote">说明（选填）</label><textarea className="input" id="mNote" value={m.note} onChange={(e) => set("note", e.target.value)} /></div>
          <Files m={m} />
        </div>
      </Dlg>
    );
  }

  if (m.type === "upload") {
    const submit = async () => {
      if (needStudent()) return;
      const files = m.files as Pending[];
      if (!files.length) return toast("选一个文件");
      setBusy(true);
      files.forEach((f) => { f.category = m.cat; });
      const ids = await uploadFiles(m.sid, null, files, m.note);
      setBusy(false);
      if (!ids.length) return;
      markFresh(ids);
      if (st.page === "student") st.stab = "files";
      close();
      toast(`已上传 ${ids.length} 个文件`);
    };
    return (
      <Dlg title="上传资料" foot={<Foot ok="上传" onOk={() => void submit()} busy={busy} />}>
        <div className="form">
          <div className="form-2">
            <div className="field"><label className="label">学生</label><Picker k="m" sid={m.sid} variant="outline" full onPick={(sid) => set("sid", sid)} /></div>
            <div className="field"><label className="label" htmlFor="mC">类别</label><select className="input" id="mC" value={m.cat} onChange={(e) => set("cat", e.target.value)}>{CATS.map((c) => <option key={c}>{c}</option>)}</select></div>
          </div>
          <Files m={m} label="文件" cat={m.cat} />
          <div className="field"><label className="label" htmlFor="mNote">备注（选填）</label><textarea className="input" id="mNote" value={m.note} onChange={(e) => set("note", e.target.value)} /></div>
        </div>
      </Dlg>
    );
  }

  if (m.type === "score") {
    const ty = m.stype as "标化" | "校内" | "奖项" | "活动";
    const submit = async () => {
      if (needStudent()) return;
      if (!String(m.name).trim()) { document.getElementById("mN")?.focus(); return toast("写一下名称"); }
      setBusy(true);
      const cat = ty === "奖项" ? "证书" : ty === "标化" ? "标化成绩" : ty === "校内" ? "成绩单" : "其他";
      const files = (m.files as Pending[]).map((f) => ({ ...f, category: cat }));
      const fids = files.length ? await uploadFiles(m.sid, null, files) : [];
      if (files.length && !fids.length) return setBusy(false);
      const id = addRecord({ student_id: m.sid, type: ty, name: String(m.name).trim(), date: m.date || today(), total: ty === "标化" ? m.total.trim() : "", level: ["奖项", "活动"].includes(ty) ? m.level.trim() : "", rows: ["标化", "校内"].includes(ty) ? (m.rows as [string, string][]).filter((r) => r[0] || r[1]) : [], file_id: fids[0] ?? null });
      markFresh([id]);
      if (st.page === "student") st.stab = "score";
      close();
      toast("已添加");
    };
    return (
      <Dlg title="添加成绩或奖项" foot={<Foot ok="保存" onOk={() => void submit()} busy={busy} />}>
        <div className="form">
          <div className="tabs" style={{ width: "100%" }}>{(["标化", "校内", "奖项", "活动"] as const).map((c) => (
            <button type="button" key={c} className={`tab ${ty === c ? "on" : ""}`} style={{ flex: 1 }} onClick={() => set("stype", c)}>{({ 标化: "标化成绩", 校内: "校内成绩", 奖项: "奖项", 活动: "活动" })[c]}</button>
          ))}</div>
          <div className="form-2">
            <div className="field"><label className="label">学生</label><Picker k="m" sid={m.sid} variant="outline" full onPick={(sid) => set("sid", sid)} /></div>
            <div className="field"><span className="label">日期</span><DateBtn v={m.date} onChange={(v) => set("date", v)} variant="outline" label="选择日期" full /></div>
            <div className="field"><label className="label" htmlFor="mN">{ty === "奖项" ? "奖项名称" : ty === "活动" ? "活动" : "考试"}</label>
              <input className="input" id="mN" autoFocus value={m.name} placeholder={({ 标化: "雅思", 校内: "10 月月考", 奖项: "物理碗 银奖", 活动: "机器人社社长" })[ty]} onChange={(e) => set("name", e.target.value)} /></div>
            {ty === "标化" ? <div className="field"><label className="label" htmlFor="mTot">总分</label><input className="input" id="mTot" value={m.total} placeholder="7.0" onChange={(e) => set("total", e.target.value)} /></div> : null}
            {ty === "奖项" || ty === "活动" ? <div className="field"><label className="label" htmlFor="mLv">{ty === "奖项" ? "级别" : "说明"}</label><input className="input" id="mLv" value={m.level} placeholder={ty === "奖项" ? "全国" : ""} onChange={(e) => set("level", e.target.value)} /></div> : null}
          </div>
          {ty === "标化" || ty === "校内" ? (
            <div className="field"><label className="label">{ty === "标化" ? "分项" : "科目和成绩"}</label>
              {(m.rows as [string, string][]).map((r, i) => (
                <div key={i} className="form-2" style={{ gap: 8 }}>
                  <input className="input" value={r[0]} placeholder={ty === "标化" ? "听力" : "数学"} aria-label="科目" onChange={(e) => { r[0] = e.target.value; render(); }} />
                  <input className="input" value={r[1]} placeholder={ty === "标化" ? "7.0" : "A*"} aria-label="分数" onChange={(e) => { r[1] = e.target.value; render(); }} />
                </div>
              ))}
              <button type="button" className="btn ghost sm" style={{ justifySelf: "start" }} onClick={() => { m.rows.push(["", ""]); render(); }}><Ic n="plus" />加一行</button>
            </div>
          ) : null}
          <Files m={m} label="原件" />
        </div>
      </Dlg>
    );
  }

  if (m.type === "tpl") {
    const rows = tplRows(m.key, m.A), off = m.off as Set<number>;
    const nn = rows.filter((r) => !r.past && !off.has(r.i)).length, a0 = seasonYear(s!.grade);
    const submit = () => {
      const { ids } = addTasks(rows.filter((r) => !r.past && !off.has(r.i)).map((r) => ({ student_id: m.sid, is_project: true, title: r.t, due: r.d, est: r.est, owner: s!.planner_id })));
      if (!s!.season) void updateStudent(s!.id, { season: `${m.A} 秋申请` });
      markFresh(ids);
      st.stab = "tasks";
      close();
      toast(`已添加 ${ids.length} 个项目`);
    };
    return (
      <Dlg title="从模板添加项目" desc={s!.name} foot={<Foot ok={`添加 ${nn} 个项目`} disabled={!nn} onOk={submit} />}>
        <div className="form">
          <div className="form-2">
            <div className="field"><label className="label" htmlFor="mK">路线模板</label><select className="input" id="mK" value={m.key} onChange={(e) => { m.off = new Set(); set("key", e.target.value); }}>{Object.entries(TEMPLATES).map(([k, v]) => <option key={k} value={k}>{v.name}</option>)}</select></div>
            <div className="field"><label className="label" htmlFor="mA">申请季</label><select className="input" id="mA" value={m.A} onChange={(e) => { m.off = new Set(); set("A", +e.target.value); }}>{[...new Set([a0 - 1, a0, a0 + 1, m.A])].sort().map((y) => <option key={y} value={y}>{y} 秋</option>)}</select></div>
          </div>
          <div className="list">{rows.map((r) => (
            <div key={r.i} className={`tpl-row ${r.past ? "past" : ""} ${off.has(r.i) ? "off" : ""}`}>
              <button type="button" className={`check ${!r.past && !off.has(r.i) ? "on" : ""}`} disabled={r.past} aria-label={r.t} onClick={() => { off.has(r.i) ? off.delete(r.i) : off.add(r.i); render(); }} />
              <span className="grow">{r.t}</span>{r.est && !r.past ? <span className="badge outline">预估</span> : null}
              <span className="due">{r.past ? "已过" : r.est ? `约 ${r.d.slice(0, 4)}年${+r.d.slice(5, 7)}月` : ymd(r.d)}</span>
            </div>
          ))}</div>
        </div>
      </Dlg>
    );
  }

  if (m.type === "file") return <FileView fid={m.fid} />;
  if (m.type === "student") return <StudentEdit sid={m.sid} />;
  return null;
}

function FileView({ fid }: { fid: string }) {
  const f = data.files.find((x) => x.id === fid);
  const [url, setUrl] = useState(f?.preview ?? "");
  const [err, setErr] = useState("");
  const [ask, setAsk] = useState(false);
  useEffect(() => { if (f && !f.preview) (/\.html?$/i.test(f.name) ? htmlPageUrl(f) : fileUrl(f)).then(setUrl, (e) => setErr(e instanceof Error ? e.message : String(e))); }, [fid]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!f) return <Dlg title="文件不存在"><Empty icon="file" t="这个文件已经删除了" /></Dlg>;
  const fs = stu(f.student_id)!;
  const img = /^image\//.test(f.mime);
  const t = f.task_id ? task(f.task_id) : undefined;
  return (
    <Dlg title={f.name} desc={`${ownerName(f.created_by)} · ${ymd(dateOf(f.created_at))}${t ? ` · ${t.title}` : ""}`} foot={
      <>
        {ask ? <button type="button" className="btn destructive" onClick={() => { void deleteFile(f.id); close(); toast("已删除"); }}>确认删除</button>
          : <button type="button" className="btn ghost" style={{ marginRight: "auto" }} onClick={() => setAsk(true)}><Ic n="trash" />删除</button>}
        {t ? <button type="button" className="btn outline" onClick={() => openTask(t.id)}>打开任务</button> : null}
        {url ? <a className="btn outline" href={url} target="_blank" rel="noreferrer">{img ? "原图" : "打开"}</a> : null}
        <button type="button" className="btn" onClick={close}>完成</button>
      </>
    }>
      {img && url ? <img src={url} alt="" style={{ maxWidth: "100%", borderRadius: 8 }} />
        : <div style={{ background: "var(--muted)", borderRadius: "var(--r-md)", height: 200, display: "grid", placeItems: "center", color: "var(--muted-fg)" }}>{err ? <span>{err}</span> : <Ic n={img ? "image" : "file"} s={28} />}</div>}
      {f.note ? <p style={{ margin: "16px 0 0" }}>{f.note}</p> : null}
      <div className="form-2" style={{ marginTop: 20 }}>
        <div className="field"><label className="label">学生</label><div className="row" style={{ gap: 8, height: 36 }}><SAva s={fs} cls="xs" />{fs.name}</div></div>
        <div className="field"><label className="label" htmlFor="fCat">类别</label><select className="input" id="fCat" value={f.category} onChange={(e) => void updateFile(f.id, { category: e.target.value })}>{CATS.map((c) => <option key={c}>{c}</option>)}</select></div>
      </div>
    </Dlg>
  );
}

/** 学生资料：基本信息、规划师、目标分；建档时的访谈记录只读 */
function StudentEdit({ sid }: { sid: string }) {
  const s = stu(sid)!;
  const [f, setF] = useState(() => ({ ...s, tg: Object.entries(s.targets || {}).concat([["", ""]]) as [string, string][] }));
  const set = (k: string, v: unknown) => setF({ ...f, [k]: v });
  const save = () => {
    if (!f.name.trim()) return toast("写一下姓名");
    const targets = Object.fromEntries(f.tg.filter(([k, v]) => k.trim() && v.trim()).map(([k, v]) => [k.trim(), v.trim()]));
    const { tg: _tg, id: _id, created_at: _a, created_by: _b, intake: _i, ...rest } = f;
    void updateStudent(sid, { ...rest, name: f.name.trim(), targets });
    close();
    toast("已保存");
  };
  const fld = (k: keyof typeof f, lab: string, ph = "") => (
    <div className="field"><label className="label" htmlFor={`se-${k}`}>{lab}</label><input className="input" id={`se-${k}`} value={String(f[k] ?? "")} placeholder={ph} onChange={(e) => set(k, e.target.value)} /></div>
  );
  const intake = Object.entries(s.intake || {}).filter(([k, v]) => NF_LABELS[k] && (Array.isArray(v) ? v.length : String(v ?? "").trim()));
  return (
    <Dlg title="学生资料" desc={`${memberOf(s.created_by) ? `${ownerName(s.created_by)} · ` : ""}${ymd(dateOf(s.created_at))} 建档`} foot={<Foot ok="保存" onOk={save} />}>
      <div className="form">
        <div className="form-2">
          {fld("name", "姓名")}{fld("grade", "年级", "G10")}{fld("school", "学校")}{fld("sys", "课程体系", "A-Level")}{fld("target", "目标", "英国本科 · 经济")}{fld("season", "申请季", "2027 秋申请")}{fld("parent", "家长称呼")}{fld("phone", "联系方式")}
          <div className="field"><label className="label" htmlFor="se-planner">规划师</label><select className="input" id="se-planner" value={f.planner_id ?? ""} onChange={(e) => set("planner_id", e.target.value || null)}>
            <option value="">未指定</option>{staff().concat(f.planner_id && !staff().some((p) => p.user_id === f.planner_id) ? [memberOf(f.planner_id)!].filter(Boolean) : []).map((p) => <option key={p.user_id} value={p.user_id}>{p.name}</option>)}</select></div>
        </div>
        <div className="field"><span className="label">目标分</span>
          {f.tg.map((r, i) => (
            <div key={i} className="form-2" style={{ gap: 8 }}>
              <input className="input" value={r[0]} placeholder="雅思" aria-label="考试" onChange={(e) => { const tg = f.tg.map((x) => [...x] as [string, string]); tg[i][0] = e.target.value; set("tg", tg); }} />
              <input className="input" value={r[1]} placeholder="7.0" aria-label="目标" onChange={(e) => { const tg = f.tg.map((x) => [...x] as [string, string]); tg[i][1] = e.target.value; set("tg", tg); }} />
            </div>
          ))}
          <button type="button" className="btn ghost sm" style={{ justifySelf: "start" }} onClick={() => set("tg", [...f.tg, ["", ""]])}><Ic n="plus" />加一行</button>
        </div>
        {intake.length ? (
          <div className="field"><span className="label">建档记录</span>
            <div className="list" style={{ padding: "8px 16px", fontSize: 14 }}>{intake.map(([k, v]) => (
              <div key={k} className="row" style={{ alignItems: "flex-start", padding: "4px 0" }}><span className="muted" style={{ width: 112, flex: "none" }}>{NF_LABELS[k]}</span><span style={{ whiteSpace: "pre-wrap" }}>{Array.isArray(v) ? v.join("、") : k === "meet" ? md(String(v)) : String(v)}</span></div>
            ))}</div>
          </div>
        ) : null}
      </div>
    </Dlg>
  );
}
