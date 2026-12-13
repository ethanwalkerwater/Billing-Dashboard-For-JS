/**
 * planning-api —— 学业规划的云函数，没有定时器。
 * 日常读写走浏览器 rdb() + RLS，这里处理需要服务端凭证的操作：
 *   join            第一次登录：写一行待开通，并飞书通知超级管理员
 *   feishu-teachers / add-feishu-teacher   查通讯录、添加可分配的老师
 *   sign-upload     给要上传的文件签名（浏览器直接 PUT 到 Storage，不经过函数）
 *   sign-download   查看资料时签一个 10 分钟的链接
 *   nudge           督促：飞书私信任务负责人，并留痕
 */
import { randomUUID } from "node:crypto";

import cloudbase from "@cloudbase/node-sdk";

import { customUserId } from "../../../course-feedback-tracker/src/server/feishu-login";

const app = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV });

interface Event {
  action?: string;
  files?: { name: string }[];
  studentId?: string;
  path?: string;
  taskId?: string;
  openId?: string;
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少服务端配置 ${name}`);
  return value;
}

const gateway = () => `https://${env("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1`;
const auth = () => ({ authorization: `Bearer ${env("CLOUDBASE_API_KEY")}`, "content-type": "application/json" });

/** service_role 直连 PostgREST；云函数里 app.rdb() 只有 anon 权限。 */
async function rest<T>(path: string, init: RequestInit = {}): Promise<T[]> {
  const response = await fetch(`${gateway()}/rdb/rest/${path}`, {
    ...init,
    headers: { ...auth(), accept: "application/json", "accept-profile": "public", "content-profile": "public", prefer: "return=representation", ...init.headers },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`数据库请求失败：${response.status} ${text.slice(0, 200)}`);
  return text ? (JSON.parse(text) as T[]) : [];
}
const q = (value: string) => `eq.${encodeURIComponent(value)}`;

interface Member { user_id: string; name: string; role: string | null; is_super: boolean; active: boolean }

function currentUid(): string {
  let uid: string | undefined;
  try {
    const user = app.auth().getUserInfo();
    uid = user?.isAnonymous ? undefined : user?.uid;
  } catch {
    uid = undefined;
  }
  if (!uid) throw new Error("请先登录");
  return uid;
}

async function member(uid: string): Promise<Member | undefined> {
  return (await rest<Member>(`planning_members?user_id=${q(uid)}`))[0];
}

async function assertMember(uid: string): Promise<Member> {
  const me = await member(uid);
  if (!me?.active || !me.role) throw new Error("还没开通学业规划");
  return me;
}

async function openIdOf(uid: string): Promise<string | undefined> {
  return (await rest<{ feishu_open_id: string | null }>(`feedback_admins?select=feishu_open_id&user_id=${q(uid)}`))[0]?.feishu_open_id ?? undefined;
}

let token: { value: string; expiresAt: number } | undefined;
async function feishuAuthorization() {
  if (!token || token.expiresAt < Date.now() + 60_000) {
    const response = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: env("FEISHU_APP_ID"), app_secret: env("FEISHU_APP_SECRET") }),
    });
    const body = (await response.json()) as { code: number; msg: string; tenant_access_token?: string; expire?: number };
    if (body.code !== 0 || !body.tenant_access_token) throw new Error(`飞书鉴权失败：${body.msg}`);
    token = { value: body.tenant_access_token, expiresAt: Date.now() + (body.expire ?? 7200) * 1000 };
  }
  return `Bearer ${token.value}`;
}

async function feishuText(openId: string, text: string) {
  const response = await fetch("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: await feishuAuthorization() },
    body: JSON.stringify({ receive_id: openId, msg_type: "text", content: JSON.stringify({ text }) }),
  });
  const body = (await response.json()) as { code: number; msg: string };
  if (body.code !== 0) throw new Error(`飞书消息没发出去：${body.msg}`);
}

export interface DirectoryTeacher { openId: string; userId: string; name: string; departments: string[] }
interface ContactUser {
  open_id?: string;
  name?: string;
  status?: { is_resigned?: boolean; is_frozen?: boolean; is_exited?: boolean };
}

const isFeishuOpenId = (id: unknown): id is string => typeof id === "string" && /^ou_[0-9a-f]{32}$/i.test(id);

function availableTeacher(user: ContactUser): user is ContactUser & { open_id: string; name: string } {
  return isFeishuOpenId(user.open_id) && !!user.name?.trim()
    && !user.status?.is_resigned && !user.status?.is_frozen && !user.status?.is_exited;
}

async function contact<T>(path: string, params: URLSearchParams) {
  const response = await fetch(`https://open.feishu.cn/open-apis/contact/v3/${path}?${params}`, {
    headers: { authorization: await feishuAuthorization() },
  });
  const body = await response.json() as { code: number; data?: T };
  if (!response.ok || body.code !== 0 || !body.data) {
    throw new Error(`读取飞书通讯录失败（${body.code ?? response.status}），请检查应用的通讯录权限和可见范围`);
  }
  return body.data;
}

async function contactList<T>(path: string, query: Record<string, string>): Promise<T[]> {
  const items: T[] = [];
  const params = new URLSearchParams({ ...query, page_size: "50" });
  for (;;) {
    const page = await contact<{ items?: T[]; has_more?: boolean; page_token?: string }>(path, params);
    items.push(...(page.items ?? []));
    if (!page.has_more) return items;
    if (!page.page_token || page.page_token === params.get("page_token")) throw new Error("飞书通讯录分页失败，请重试");
    params.set("page_token", page.page_token);
  }
}

async function feishuTeachers() {
  const department_id_type = "open_department_id";
  const departments = await contactList<{ open_department_id: string; name: string }>("departments/0/children", { department_id_type, fetch_child: "true" });
  const teachers = new Map<string, DirectoryTeacher>();
  for (const department of [{ open_department_id: "0", name: "" }, ...departments]) {
    const users = await contactList<ContactUser>("users/find_by_department", {
      department_id: department.open_department_id, department_id_type, user_id_type: "open_id",
    });
    for (const user of users) {
      if (!availableTeacher(user)) continue;
      const openId = user.open_id;
      const teacher = teachers.get(openId) ?? { openId, userId: customUserId(openId), name: user.name.trim(), departments: [] };
      if (department.name && !teacher.departments.includes(department.name)) teacher.departments.push(department.name);
      teachers.set(openId, teacher);
    }
  }
  return [...teachers.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
}

async function addFeishuTeacher(openId: string | undefined) {
  if (!isFeishuOpenId(openId)) throw new Error("请从飞书通讯录选择老师");
  const { user } = await contact<{ user?: ContactUser }>(`users/${openId}`, new URLSearchParams({ user_id_type: "open_id" }));
  if (!user || user.open_id !== openId || !availableTeacher(user)) throw new Error("飞书通讯录中没有找到可添加的老师");
  const user_id = customUserId(openId);
  const name = user.name.trim();
  const [created] = await rest<Member>("planning_members", {
    method: "POST",
    headers: { prefer: "return=representation,resolution=ignore-duplicates" },
    body: JSON.stringify([{ user_id, name, active: true }]),
  });
  if (created) return created;
  const [updated] = await rest<Member>(`planning_members?user_id=${q(user_id)}&role=is.null&active=eq.false&is_super=eq.false`, {
    method: "PATCH",
    body: JSON.stringify({ name, active: true }),
  });
  const existing = updated ?? await member(user_id);
  if (!existing?.active) throw new Error("这位老师已停用，请到「老师和权限」检查");
  return existing;
}

async function join(uid: string) {
  const existing = await member(uid);
  if (existing) return existing;
  const profile = (await rest<{ display_name: string | null }>(`feedback_admins?select=display_name&user_id=${q(uid)}`))[0];
  const name = profile?.display_name?.trim() || "未命名";
  const [row] = await rest<Member>("planning_members", {
    method: "POST",
    headers: { prefer: "return=representation,resolution=ignore-duplicates" },
    body: JSON.stringify([{ user_id: uid, name }]),
  });
  // 通知超级管理员去开通；发不出去不影响申请本身
  const supers = await rest<Member>("planning_members?is_super=eq.true&active=eq.true");
  await Promise.all(supers.map(async (s) => {
    const openId = await openIdOf(s.user_id);
    if (openId) await feishuText(openId, `${name} 申请使用学业规划，去「老师」里开通：\n${env("APP_URL")}#/members`).catch((error) => console.error(error));
  }));
  return row ?? (await member(uid));
}

const STORAGE = () => `${gateway()}/storages`;
const BUCKET = "planning";

async function signUpload(studentId: string | undefined, files: { name: string }[] | undefined) {
  if (!studentId || !/^[0-9a-f-]{36}$/.test(studentId)) throw new Error("缺少学生");
  if (!files?.length || files.length > 20) throw new Error("一次最多 20 个文件");
  return Promise.all(files.map(async ({ name }) => {
    const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase();
    // 对象名只用 ASCII，原文件名存在 planning_files.name
    const path = `${studentId}/${randomUUID()}${ext ? `.${ext}` : ""}`;
    const response = await fetch(`${STORAGE()}/object/upload/sign/${BUCKET}/${path}`, { method: "POST", headers: auth(), body: "{}" });
    const body = (await response.json().catch(() => ({}))) as { fullUrl?: string };
    if (!response.ok || !body.fullUrl) throw new Error(`上传签名失败：${response.status}`);
    return { path, url: body.fullUrl };
  }));
}

async function signDownload(path: string | undefined) {
  if (!path || !/^[0-9a-f-]{36}\/[0-9a-f-]{36}(\.[a-z0-9]{1,8})?$/.test(path)) throw new Error("文件路径不对");
  const response = await fetch(`${STORAGE()}/object/sign/${BUCKET}/${path}`, { method: "POST", headers: auth(), body: JSON.stringify({ expiresIn: 600 }) });
  const body = (await response.json().catch(() => ({}))) as { fullSignedURL?: string };
  if (!response.ok || !body.fullSignedURL) throw new Error(`文件打不开：${response.status}`);
  return body.fullSignedURL;
}

interface TaskRow { id: string; student_id: string; title: string; owner: string | null; due: string | null; done_at: string | null }

async function nudge(me: Member, taskId: string | undefined) {
  if (!taskId) throw new Error("缺少任务");
  const task = (await rest<TaskRow>(`planning_tasks?id=${q(taskId)}`))[0];
  if (!task) throw new Error("任务不存在");
  if (!task.owner || task.owner === "stu" || task.owner === "par") throw new Error("学生和家长的任务请复制消息到微信");
  if (task.owner === me.user_id) throw new Error("这是你自己的任务");
  const openId = await openIdOf(task.owner);
  if (!openId) throw new Error("这位老师还没用飞书登录过，发不了消息");
  const student = (await rest<{ name: string }>(`planning_students?select=name&id=${q(task.student_id)}`))[0];
  const due = task.due ? `（截止 ${+task.due.slice(5, 7)}月${+task.due.slice(8, 10)}日）` : "";
  await feishuText(openId, `${me.name} 提醒你：${student?.name ?? ""} · ${task.title}${due}\n${env("APP_URL")}#/t/${task.id}`);
  await rest("planning_logs", { method: "POST", body: JSON.stringify([{ student_id: task.student_id, task_id: task.id, actor: me.user_id, kind: "urge" }]) });
  return { ok: true };
}

export async function main(event: Event) {
  try {
    const uid = currentUid();
    if (event.action === "join") return { ok: true, member: await join(uid) };
    const me = await assertMember(uid);
    switch (event.action) {
      case "feishu-teachers":
      case "add-feishu-teacher":
        if (!me.is_super) throw new Error("只有超级管理员可以添加飞书老师");
        return event.action === "feishu-teachers"
          ? { ok: true, teachers: await feishuTeachers() }
          : { ok: true, member: await addFeishuTeacher(event.openId) };
      case "sign-upload":
        return { ok: true, uploads: await signUpload(event.studentId, event.files) };
      case "sign-download":
        return { ok: true, url: await signDownload(event.path) };
      case "nudge":
        return await nudge(me, event.taskId);
      default:
        throw new Error(`未知操作 ${event.action}`);
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
