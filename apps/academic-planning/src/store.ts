// 全部数据一次读进内存（几十个学生、几百条任务），页面都是同一份数据换个角度看。
// 改动先改本地、立刻重画，再写库；写失败就提示并整份重读。没有轮询：切回这个标签页且超过 5 分钟才重读。
import { callApi, db } from "./cloudbase";
import { dateOf, days, isImage, md, today, weekLeft } from "./lib";

export type Role = "planner" | "admin";
export interface Member { user_id: string; name: string; role: Role | null; is_super: boolean; active: boolean; created_at: string }
export interface Student {
  id: string; name: string; grade: string; sys: string; school: string; target: string; season: string; parent: string; phone: string;
  planner_id: string | null; targets: Record<string, string>; intake: Record<string, unknown>; created_by: string; created_at: string;
}
export interface Task {
  id: string; student_id: string; parent_id: string | null; is_project: boolean; title: string; owner: string | null; due: string | null; est: boolean;
  note: string; pushed: number; done_at: string | null; cancelled_at: string | null; cancel_reason: string | null; created_by: string; created_at: string;
}
export interface Log { id: number; student_id: string; task_id: string | null; actor: string; kind: string; data: Record<string, any>; created_at: string }
export interface FileRow { id: string; student_id: string; task_id: string | null; category: string; name: string; path: string; size: number; mime: string; note: string; created_by: string; created_at: string; preview?: string }
export interface Rec { id: string; student_id: string; type: "标化" | "校内" | "奖项" | "活动"; name: string; date: string | null; total: string; level: string; rows: [string, string][]; file_id: string | null; created_by: string; created_at: string }

export const data = { members: [] as Member[], students: [] as Student[], tasks: [] as Task[], logs: [] as Log[], files: [] as FileRow[], records: [] as Rec[] };

// ---------- 界面状态 ----------
export interface UiState {
  page: "todo" | "team" | "students" | "student" | "new" | "members";
  sid: string; stab: "tasks" | "feed" | "score" | "files";
  me: string; // 正在看谁的视角（超级管理员可以切成别的老师）
  scope: "me" | "stu" | "ext"; sscope: "mine" | "all"; tf: string; tstat: "open" | "over" | "push";
  detail: string | null; modal: Record<string, any> | null; anim: boolean; pop: string | null; menu: string | null;
  coll: Set<string>; showDone: boolean; showFin: boolean; owner: string; fresh: Set<string>; cancelAsk: boolean;
  qa: { t: string; sid: string; p: string; owner: string; due: string };
  nf: Record<string, any> | null;
}
export const st: UiState = {
  page: "todo", sid: "", stab: "tasks", me: "", scope: "me", sscope: "mine", tf: "", tstat: "open",
  detail: null, modal: null, anim: false, pop: null, menu: null, coll: new Set(), showDone: false, showFin: false, owner: "", fresh: new Set(), cancelAsk: false,
  qa: { t: "", sid: "", p: "", owner: "", due: "" }, nf: null,
};
export let self = ""; // 真正登录的人；写库的留痕永远记在他名下
export const setSelf = (uid: string) => { self = uid; st.me ||= uid; };

let version = 0;
const listeners = new Set<() => void>();
export const subscribe = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); };
export const getVersion = () => version;
export function render() { version++; listeners.forEach((fn) => fn()); }

let freshTimer: ReturnType<typeof setTimeout> | undefined;
export function markFresh(ids: string[]) {
  st.fresh = new Set(ids);
  clearTimeout(freshTimer);
  freshTimer = setTimeout(() => st.fresh.clear(), 2500);
}

// ---------- 提示（Sonner） ----------
export const toastState: { msg: string; act?: [string, () => void]; on: boolean; n: number } = { msg: "", on: false, n: 0 };
let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(msg: string, act?: [string, () => void]) {
  Object.assign(toastState, { msg, act, on: true, n: toastState.n + 1 });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastState.on = false; render(); }, act ? 5000 : 3500);
  render();
}

// ---------- 查询 ----------
export const memberOf = (id: string | null | undefined) => data.members.find((m) => m.user_id === id);
export const stu = (id: string | null | undefined) => data.students.find((s) => s.id === id);
export const task = (id: string | null | undefined) => data.tasks.find((t) => t.id === id);
/** 取消了的任务，以及取消了的项目下面的任务，都不再出现 */
export const live = (t: Task): boolean => !t.cancelled_at && !(t.parent_id && task(t.parent_id)?.cancelled_at);
export const kids = (id: string) => data.tasks.filter((t) => t.parent_id === id && live(t));
export const tops = (sid: string) => data.tasks.filter((t) => t.student_id === sid && !t.parent_id && live(t));
export const prog = (t: Task): [number, number] => { const k = kids(t.id); return [k.filter((x) => x.done_at).length, k.length]; };
export const isProj = (t: Task) => !t.parent_id && (t.is_project || kids(t.id).length > 0);
export const projs = (sid: string) => tops(sid).filter(isProj);
export const noun = (t: Task) => (isProj(t) ? "项目" : "任务");
export const openLeaves = () => data.tasks.filter((t) => live(t) && !t.done_at && !isProj(t));
export const isExt = (o: string | null) => o === "stu" || o === "par";
export const doneDate = (t: Task) => (t.done_at ? dateOf(t.done_at) : "");
export const overdue = (t: Task) => !!t.due && days(t.due) < 0;
export const thisWeek = (t: Task) => !!t.due && days(t.due) >= 0 && days(t.due) <= weekLeft();

export const staff = () => data.members.filter((m) => m.active).sort((a, b) => Number(a.role === "admin") - Number(b.role === "admin") || a.name.localeCompare(b.name, "zh"));
export const planners = () => staff().filter((m) => m.role === "planner");
export const viewer = () => memberOf(st.me);
export const isAdmin = () => viewer()?.role === "admin";
export const isPlanner = () => viewer()?.role === "planner";
export const isSuper = () => !!memberOf(self)?.is_super;
/** 管理员（按登录的人算，不按正在看的视角）都能切到别的老师的视角看 */
export const canViewAs = () => isSuper() || memberOf(self)?.role === "admin";
export const mySids = () => data.students.filter((s) => s.planner_id === st.me).map((s) => s.id);
export const roleName = (m?: Member) => (!m ? "" : !m.active ? "已停用" : m.role === "admin" ? "管理员" : m.role === "planner" ? "规划师" : "待开通");

export function ownerName(o: string | null, sid?: string | null) {
  if (!o) return "未指定";
  const s = stu(sid);
  if (o === "stu") return s?.name ?? "学生";
  if (o === "par") return s?.parent || "家长";
  return memberOf(o)?.name ?? "已移除的老师";
}

/** 留痕的一句话（详情动态和学生动态共用） */
export function logText(l: Log): string {
  const d = l.data ?? {};
  if (l.kind === "edit") {
    if (d.field === "title") return `改名为「${d.to}」`;
    if (d.field === "owner") return `负责人 ${ownerName(d.from, l.student_id)} → ${ownerName(d.to, l.student_id)}`;
    if (d.field === "parent") return `归入「${d.to ? task(d.to)?.title ?? "项目" : "无"}」`;
    if (d.field === "student") return `学生 ${stu(d.from)?.name ?? ""} → ${stu(d.to)?.name ?? ""}`;
    if (d.field === "due") return d.to ? `截止 ${d.from ? `${md(d.from)} → ` : ""}${md(d.to)}` : "清除了截止日期";
  }
  if (l.kind === "push") return `${md(d.from)} → ${md(d.to)}`;
  if (l.kind === "cancel") return d.reason ?? "";
  return d.text ?? d.note ?? "";
}

// ---------- 读 ----------
async function selectAll<T>(table: string, order: string): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data: page, error } = await db.from(table).select("*").order(order).range(from, from + 999);
    if (error) throw new Error(`读取失败：${error.message}`);
    rows.push(...(page ?? []));
    if (!page || page.length < 1000) return rows;
  }
}

let loadedAt = 0;
export async function loadAll() {
  const [members, students, tasks, logs, files, records] = await Promise.all([
    selectAll<Member>("planning_members", "created_at"),
    selectAll<Student>("planning_students", "created_at"),
    selectAll<Task>("planning_tasks", "created_at"),
    selectAll<Log>("planning_logs", "id"),
    selectAll<FileRow>("planning_files", "created_at"),
    selectAll<Rec>("planning_records", "created_at"),
  ]);
  Object.assign(data, { members, students, tasks, logs, files, records });
  loadedAt = Date.now();
}

/** 切回标签页时，超过 5 分钟没读过才重读（不轮询） */
export async function refreshIfStale() {
  if (Date.now() - loadedAt < 5 * 60_000 || st.modal || st.page === "new") return;
  await loadAll();
  render();
}

async function syncLogs() {
  const last = data.logs.at(-1)?.id ?? 0;
  const { data: rows, error } = await db.from("planning_logs").select("*").gt("id", last).order("id");
  if (!error && rows) data.logs.push(...rows);
}

/** 写库按顺序排队（先建后改不会乱序）；失败就提示并整份重读，免得本地和库里对不上 */
let queue: Promise<void> = Promise.resolve();
function write(fn: () => PromiseLike<{ error?: { message: string } | null } | void>, after = syncLogs): Promise<void> {
  queue = queue.then(async () => {
    try {
      const result = await fn();
      if (result && result.error) throw new Error(result.error.message);
      await after();
    } catch (error) {
      toast(`没保存上：${error instanceof Error ? error.message : error}`);
      await loadAll().catch(() => undefined);
    }
    render();
  });
  return queue;
}

// ---------- 任务 ----------
export function addTask(row: Partial<Task> & Pick<Task, "student_id" | "title">): string {
  const t: Task = {
    id: crypto.randomUUID(), parent_id: null, is_project: false, owner: null, due: null, est: false, note: "", pushed: 0, done_at: null,
    cancelled_at: null, cancel_reason: null, created_by: self, created_at: new Date().toISOString(), ...row,
  };
  data.tasks.push(t);
  void write(() => db.from("planning_tasks").insert(dbTask(t)));
  return t.id;
}
export function addTasks(rows: (Partial<Task> & Pick<Task, "student_id" | "title">)[]) {
  const ts = rows.map((row) => ({
    id: crypto.randomUUID(), parent_id: null, is_project: false, owner: null, due: null, est: false, note: "", pushed: 0, done_at: null,
    cancelled_at: null, cancel_reason: null, created_by: self, created_at: new Date().toISOString(), ...row,
  }) as Task);
  data.tasks.push(...ts);
  return { ids: ts.map((t) => t.id), saved: write(() => db.from("planning_tasks").insert(ts.map(dbTask))) };
}
const dbTask = (t: Task) => ({ id: t.id, student_id: t.student_id, parent_id: t.parent_id, is_project: t.is_project, title: t.title, owner: t.owner, due: t.due, est: t.est, note: t.note });

export function updateTask(id: string, patch: Partial<Task>) {
  const t = task(id);
  if (!t) return;
  if ("due" in patch && t.due && patch.due && patch.due > t.due) patch = { ...patch, pushed: t.pushed + 1 };
  if ("due" in patch) patch = { ...patch, est: false };
  Object.assign(t, patch);
  if (patch.student_id) kids(id).forEach((k) => { k.student_id = patch.student_id!; });
  const { pushed: _p, ...body } = patch;
  render();
  return write(async () => {
    const result = await db.from("planning_tasks").update(body).eq("id", id).select();
    if (!result.error && result.data?.[0]) Object.assign(t, result.data[0]);
    return result;
  });
}

// ---------- 留痕（评论、附件、建档）、督促 ----------
export function addLog(kind: "comment" | "file" | "plain", studentId: string, taskId: string | null, payload: Record<string, unknown>) {
  return write(() => db.from("planning_logs").insert({ student_id: studentId, task_id: taskId, actor: self, kind, data: payload }));
}
export async function nudge(taskId: string) {
  try {
    await callApi({ action: "nudge", taskId });
    toast(`已在飞书提醒${ownerName(task(taskId)?.owner ?? null)}`);
    await syncLogs();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  }
  render();
}

// ---------- 学生 ----------
export function addStudent(s: Omit<Student, "id" | "created_by" | "created_at">): Promise<string> {
  const row: Student = { ...s, id: crypto.randomUUID(), created_by: self, created_at: new Date().toISOString() };
  data.students.push(row);
  const { created_by: _c, created_at: _a, ...body } = row;
  return write(() => db.from("planning_students").insert(body), async () => undefined).then(() => row.id);
}
export function updateStudent(id: string, patch: Partial<Student>) {
  const s = stu(id);
  if (!s) return;
  Object.assign(s, patch);
  render();
  return write(() => db.from("planning_students").update(patch).eq("id", id), async () => undefined);
}

// ---------- 文件：云函数签名，浏览器直接传到 Storage ----------
export interface Pending { file: File; name: string; category: string; preview?: string }
export const pendingOf = (file: File, category: string): Pending => ({ file, name: file.name, category, preview: isImage(file.type) ? URL.createObjectURL(file) : undefined });

export async function uploadFiles(studentId: string, taskId: string | null, list: Pending[], note = ""): Promise<string[]> {
  if (!list.length) return [];
  try {
    const { uploads } = await callApi<{ uploads: { path: string; url: string }[] }>({ action: "sign-upload", studentId, files: list.map((p) => ({ name: p.name })) });
    await Promise.all(uploads.map(async ({ url }, i) => {
      const response = await fetch(url, { method: "PUT", headers: { "content-type": list[i].file.type || "application/octet-stream" }, body: list[i].file });
      if (!response.ok) throw new Error(`${list[i].name} 上传失败（${response.status}）`);
    }));
    const rows: FileRow[] = uploads.map(({ path }, i) => ({
      id: crypto.randomUUID(), student_id: studentId, task_id: taskId, category: list[i].category, name: list[i].name, path, size: list[i].file.size,
      mime: list[i].file.type, note, created_by: self, created_at: new Date().toISOString(), preview: list[i].preview,
    }));
    await queue; // 附件挂的任务可能还在排队写入
    const { error } = await db.from("planning_files").insert(rows.map(({ preview: _p, created_by: _c, created_at: _a, ...r }) => r));
    if (error) throw new Error(error.message);
    data.files.push(...rows);
    if (taskId) await addLog("file", studentId, taskId, { text: rows.length === 1 ? rows[0].name : `${rows.length} 个附件` });
    render();
    return rows.map((r) => r.id);
  } catch (error) {
    toast(`上传失败：${error instanceof Error ? error.message : error}`);
    return [];
  }
}

const urls = new Map<string, { url: string; at: number }>();
export async function fileUrl(f: FileRow): Promise<string> {
  const hit = urls.get(f.path);
  if (hit && Date.now() - hit.at < 8 * 60_000) return hit.url;
  const { url } = await callApi<{ url: string }>({ action: "sign-download", path: f.path });
  urls.set(f.path, { url, at: Date.now() });
  return url;
}
/** Storage 把 HTML 当纯文本下发，打开只能看到源码；套一层沙箱 iframe 再打开，报告里的脚本碰不到本站的登录态 */
export async function htmlPageUrl(f: FileRow): Promise<string> {
  const text = await (await fetch(await fileUrl(f))).text();
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const page = `<!doctype html><meta charset="utf-8"><title>${esc(f.name)}</title><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}</style><iframe sandbox="allow-scripts allow-popups allow-modals" srcdoc="${esc(text)}"></iframe>`;
  return URL.createObjectURL(new Blob([page], { type: "text/html" }));
}
export function updateFile(id: string, patch: Partial<FileRow>) {
  const f = data.files.find((x) => x.id === id);
  if (!f) return;
  Object.assign(f, patch);
  render();
  return write(() => db.from("planning_files").update(patch).eq("id", id), async () => undefined);
}
export function deleteFile(id: string) {
  data.files = data.files.filter((f) => f.id !== id);
  data.records.forEach((r) => { if (r.file_id === id) r.file_id = null; });
  render();
  // ponytail: Storage 里的对象不删，只是多占一点空间；要清理时按 planning_files 没引用的路径批量删
  return write(() => db.from("planning_files").delete().eq("id", id), async () => undefined);
}

// ---------- 成绩与成就 ----------
export function addRecord(r: Omit<Rec, "id" | "created_by" | "created_at">) {
  const row: Rec = { ...r, id: crypto.randomUUID(), created_by: self, created_at: new Date().toISOString() };
  data.records.push(row);
  const { created_by: _c, created_at: _a, ...body } = row;
  void write(() => db.from("planning_records").insert(body), async () => undefined);
  return row.id;
}
export function deleteRecord(id: string) {
  data.records = data.records.filter((r) => r.id !== id);
  render();
  return write(() => db.from("planning_records").delete().eq("id", id), async () => undefined);
}

// ---------- 老师（超级管理员） ----------
export async function addFeishuTeacher(openId: string) {
  const { member } = await callApi<{ member: Member }>({ action: "add-feishu-teacher", openId });
  const existing = memberOf(member.user_id);
  if (existing) Object.assign(existing, member);
  else data.members.push(member);
  render();
  return member;
}

export function updateMember(userId: string, patch: Partial<Member>) {
  const m = memberOf(userId);
  if (!m) return;
  Object.assign(m, patch);
  render();
  return write(() => db.from("planning_members").update(patch).eq("user_id", userId), async () => undefined);
}

export { today };
