import { randomBytes } from "node:crypto";

import { DAY, HOUR, addMonths, dayLabel, dayStart, isMonth, monthKey, monthRange } from "../domain/time";
import { cancellationTier } from "../../../course-feedback-tracker/src/cancellation/rules";
import { checkPlan, draftItems, patternsOf, planEntries, publishChanges } from "../domain/plan";
import { itemGap, moveSlots, settledBy, slotText } from "../domain/staff";
import { feedRows } from "../domain/feishu";
import { CANCEL_TIERS, KINDS, familyOf, isCancelled, planState, studentsOf, teachersOf } from "../domain/types";
import type { Change, ChangeRequest, Entry, EntryInput, Person, Plan, PlanItem, Seat } from "../domain/types";
import { assist } from "./assistant";
import { ideasOf } from "./ideas";
import { Fail, fail } from "./ports";
import type { Account, Deps, Phase, Settings } from "./ports";
import { absorb, apply, checkMonth, loadMonth, pullMonth, syncPeople } from "./write";

export interface Req { method: string; path: string; query: Record<string, string>; body: unknown; token: string }
export interface Res { status: number; body: unknown }
interface Core { people: Person[]; accounts: Account[]; settings: Settings }
interface Me { account: Account; core: Core }

const SESSION = 30 * DAY, STAFF_SESSION = 12 * HOUR, INVITE = 7 * DAY;
/** 去掉容易看错的 0 O 1 I L，口头报也不会错 */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const inviteCode = () => [...randomBytes(8)].map((b) => ALPHABET[b % ALPHABET.length]).join("");

const rec = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const strs = (v: unknown, max = 60) => (Array.isArray(v) ? v : []).map((x) => str(x)).filter(Boolean).slice(0, max);
const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 1.6e12 && v < 4e12 ? v : fail(400, "时间不对"));

export function readEntry(v: unknown): EntryInput {
  const e = rec(v);
  if (!(str(e.kind) in KINDS)) fail(400, "请选择类型");
  const seats = (Array.isArray(e.seats) ? e.seats : []).slice(0, 40).map((x): Seat => {
    const s = rec(x);
    const cancel = str(s.cancel);
    if (cancel && !(CANCEL_TIERS as readonly string[]).includes(cancel)) fail(400, "取消档位不对");
    const price = str(s.price, 12);
    if (price && !/^\d+(\.\d+)?$/.test(price)) fail(400, "单价只能填数字");
    return { rid: str(s.rid) || null, teachers: strs(s.teachers), students: strs(s.students), types: strs(s.types), method: str(s.method, 30), price, cancel, promo: str(s.promo, 30), info: str(s.info, 1000), tz: typeof s.tz === "number" ? s.tz : null, calendar: str(s.calendar) };
  });
  return { kind: str(e.kind) as Entry["kind"], title: str(e.title, 80), startsAt: time(e.startsAt), endsAt: time(e.endsAt), place: str(e.place, 20), seats, seriesId: str(e.seriesId) || null };
}
function readChanges(v: unknown): Change[] {
  return (Array.isArray(v) ? v : []).map((x): Change => {
    const c = rec(x);
    if (c.op === "create") return { op: "create", entry: readEntry(c.entry) };
    const id = str(c.id), rev = Number(c.rev);
    if (!id || !Number.isInteger(rev)) fail(400, "改动不完整");
    if (c.op === "update") return { op: "update", id, rev, entry: readEntry(c.entry) };
    return c.op === "remove" ? { op: "remove", id, rev } : fail(400, "改动不完整");
  });
}
function readItem(v: unknown, newId: () => string): PlanItem {
  const i = rec(v);
  if (!(str(i.kind) in KINDS)) fail(400, "请选择类型");
  const item: PlanItem = { id: str(i.id, 40) || newId(), kind: str(i.kind) as PlanItem["kind"], title: str(i.title, 80), startsAt: time(i.startsAt), endsAt: time(i.endsAt), place: str(i.place, 20), teachers: strs(i.teachers), types: strs(i.types), method: str(i.method, 30), price: str(i.price, 12), reply: null, entryId: null };
  if (item.endsAt <= item.startsAt || itemGap(item)) fail(400, `${dayLabel(item.startsAt)}${itemGap(item)}`);
  return item;
}

const monthsIn = (from: number, to: number) => { const out: string[] = []; for (let m = monthKey(from); m <= monthKey(to); m = addMonths(m, 1)) out.push(m); return out; };

export function createApi(deps: Deps) {
  const { store, snap, now, newId } = deps;

  async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = (await snap.get(key).catch(() => null)) as T | null;
    if (hit !== null) return hit;
    const value = await load();
    await snap.put(key, value).catch((e) => console.error("[schedule] 快照没写成", key, e));
    return value;
  }
  const core = () => cached<Core>("core", async () => ({ people: await store.people(), accounts: await store.accounts(), settings: await store.settings() }));
  const month = (m: string) => cached<Entry[]>(`m:${m}`, () => loadMonth(deps, m));
  /** 跨月读，走快照 */
  async function range(from: number, to: number): Promise<Entry[]> {
    return (await Promise.all(monthsIn(from, to).map(month))).flat().filter((e) => e.startsAt < to && e.endsAt > from);
  }
  const drop = (key: string) => snap.put(key, null);

  const issue = (a: Account) => deps.token.sign({ a: a.id, v: a.ver, exp: now() + (a.role === "staff" ? STAFF_SESSION : SESSION) });
  const gate = (role: Account["role"]) => { if (deps.staffOnly && role !== "staff") fail(403, "菁仕课表还在教务内部试用，开放后会通知你"); };
  async function login(a: Account): Promise<Res> { gate(a.role); return ok({ token: issue(a), me: whoami(a, await core()) }); }
  const whoami = (a: Account, c: Core) => ({
    role: a.role, name: a.name, people: a.people.map((id) => ({ id, name: c.people.find((p) => p.id === id)?.name ?? id })), phase: c.settings.phase, now: now(),
  });
  async function session(req: Req): Promise<Me> {
    const s = deps.token.verify(req.token);
    if (!s) return fail(401, "请先登录");
    const c = await core();
    const account = c.accounts.find((a) => a.id === s.a);
    if (!account?.active || account.ver !== s.v) return fail(401, "登录已失效，请重新登录");
    gate(account.role);
    return { account, core: c };
  }
  const staff = (me: Me) => { if (me.account.role !== "staff") fail(403, "只有教务可以操作"); };
  const need = (me: Me, phase: Phase, what: string) => { if (me.core.settings.phase < phase) fail(409, `现在还不能${what}，请先在「飞书同步」里切到下一步`); };

  // ---------- 看：按身份裁剪。老师和家长的接口里没有单价、取消档位和别的学生 ----------
  const nameOf = (c: Core) => { const m = new Map(c.people.map((p) => [p.id, p.name])); return (id: string) => m.get(id) ?? id; };
  function forTeacher(e: Entry, teacher: string, name: (id: string) => string) {
    const seats = e.seats.filter((s) => s.teachers.includes(teacher));
    return { id: e.id, kind: e.kind, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, place: e.place, cancelled: seats.every((s) => s.cancel !== ""), teachers: teachersOf(e), info: seats[0]?.info ?? "",
      students: [...new Set(seats.flatMap((s) => s.students))].map((id) => ({ name: name(id), cancelled: seats.filter((s) => s.students.includes(id)).every((s) => s.cancel !== "") })) };
  }
  function forFamily(e: Entry, child: string) {
    const seats = e.seats.filter((s) => s.students.includes(child));
    return { id: e.id, kind: e.kind, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, place: e.place, cancelled: seats.every((s) => s.cancel !== ""), teachers: [...new Set(seats.flatMap((s) => s.teachers))], tz: seats[0]?.tz ?? null, child };
  }
  async function entriesFor(me: Me, m: string) {
    const all = await month(m);
    const name = nameOf(me.core);
    const { role, people } = me.account;
    if (role === "staff") return all;
    if (role === "teacher") return all.filter((e) => people.some((t) => teachersOf(e).includes(t))).map((e) => forTeacher(e, people.find((t) => teachersOf(e).includes(t))!, name));
    // 家长不看占用段；会议只看家长会和咨询
    return people.flatMap((child) => all.filter((e) => studentsOf(e).includes(child) && familyOf(e.kind) !== "block").map((e) => forFamily(e, child)));
  }

  // ---------- 下月草稿 ----------
  async function ownPlan(id: unknown): Promise<Plan> { return (await store.plan(str(id))) ?? fail(404, "这份草稿已经不在了"); }
  const savePlan = async (p: Plan) => { if (!(await store.savePlan(p))) fail(409, "这份草稿刚被别人改过，请刷新", { stale: true }); await drop(`p:${p.month}`); return p; };
  /** 一批一批并着存，最后只刷新一次快照；被别人改过的跳过，不挡住其余几位 */
  async function saveMany(plans: Plan[]): Promise<Plan[]> {
    const ok: Plan[] = [];
    for (let i = 0; i < plans.length; i += 20) ok.push(...(await Promise.all(plans.slice(i, i + 20).map(async (p) => ((await store.savePlan(p)) ? p : null)))).filter((p) => p !== null));
    for (const m of new Set(ok.map((p) => p.month))) await drop(`p:${m}`);
    return ok;
  }
  const sentPlan = (plan: Plan, note = plan.note): Plan => ({ ...plan, cut: undefined, note, status: "sent", sentAt: now(), message: "", items: plan.items.map((i) => ({ ...i, reply: null })), rev: plan.rev + 1, before: { status: plan.status, items: plan.items, message: plan.message, note: plan.note, sentAt: plan.sentAt, repliedAt: plan.repliedAt } });
  const recalled = ({ before, ...rest }: Plan): Plan => ({ ...rest, ...before!, rev: rest.rev + 1 });
  /** 要办的那几份，版本对得上的才算 */
  async function picked(m: string, v: unknown): Promise<Plan[]> {
    const want = new Map((Array.isArray(v) ? v : []).slice(0, 1500).map((x) => [str(x?.id), Number(x?.rev)]));
    return (await store.plans(m)).filter((p) => want.get(p.id) === p.rev);
  }
  const plansOf = (m: string) => cached<Plan[]>(`p:${m}`, () => store.plans(m));
  async function planView(m: string) {
    const [plans, entries] = [await plansOf(m), await month(m)];
    return plans.map((p) => ({ ...p, conflicts: Object.fromEntries(checkPlan(p, entries, plans)) }));
  }
  const familyPlan = (p: Plan) => ({ id: p.id, studentId: p.studentId, month: p.month, status: p.status, message: p.message, note: p.note, rev: p.rev, ...(p.cut ? { cut: p.cut } : {}), items: p.items.map(({ price: _p, method: _m, types: _t, entryId: _e, ...i }) => i) });

  async function draft(body: Record<string, unknown>): Promise<Res> {
    const m = isMonth(body.month) ? body.month : fail(400, "请选择月份");
    const [start] = monthRange(m);
    const before = Math.min(start, dayStart(now()) + 7 * DAY);
    const rests = (await store.settings()).rests, off = (i: PlanItem) => rests.some(([a, b]) => i.startsAt >= a && i.startsAt < b);
    const [recent, target, existing] = [await range(before - 28 * DAY, before), await month(m), await plansOf(m)];
    const made: { id: string; rev: number }[] = [], skipped: string[] = [], settled: string[] = [];
    const todo: Plan[] = [], wanted = Array.isArray(body.students) ? body.students.length : 0;
    // 在读两百多位；真超过上限要说，不能悄悄漏人
    if (wanted > 1500) fail(400, "一次最多起草 1500 位");
    for (const studentId of strs(body.students, 1500)) {
      if (existing.some((p) => p.studentId === studentId)) { skipped.push(studentId); continue; }
      // 这个月已经有正式课的时段不重复起草
      const own = target.filter((e) => studentsOf(e).includes(studentId));
      const usual = draftItems(patternsOf(studentId, recent, before), m, studentId, target, newId).filter((i) => i.startsAt > now() && !off(i));
      const items = usual.filter((i) => !own.some((e) => e.startsAt < i.endsAt && e.endsAt > i.startsAt));
      if (!items.length && !body.empty) { skipped.push(studentId); if (usual.length) settled.push(studentId); continue; }
      todo.push({ id: newId(), studentId, month: m, status: "draft", items, message: "", note: "", sentAt: null, repliedAt: null, rev: 1 });
    }
    // 一批一批并着存，两百多份一份一份排队会超时
    for (let i = 0; i < todo.length; i += 20) await Promise.all(todo.slice(i, i + 20).map(async (p) => { if (await store.savePlan(p)) made.push({ id: p.id, rev: 1 }); else skipped.push(p.studentId); }));
    await drop(`p:${m}`);
    return ok({ made: made.length, plans: made, skipped, settled });
  }

  async function publish(me: Me, body: Record<string, unknown>): Promise<Res> {
    need(me, 2, "发布草稿");
    const plan = await ownPlan(body.id);
    if (plan.status === "published") return ok({ plan });
    if (plan.rev !== Number(body.rev)) fail(409, "这份草稿刚被改过，请看过再发布", { stale: true });
    const [from, to] = monthRange(plan.month);
    const entries = await store.between(from, to);
    const list = publishChanges(plan, entries, (t) => me.core.people.find((p) => p.id === t)?.openId ?? "");
    if (!list.length) fail(400, "这份草稿是空的");
    const publishedPlan = (made: Entry[]): Plan => ({ ...plan, status: "published", publishedFrom: plan.status, rev: plan.rev + 1, items: plan.items.map((i) => { const at = list.findIndex((x) => x.itemId === i.id); return at < 0 ? i : { ...i, entryId: made[at].id }; }) });
    const { logs } = await apply(deps, me.account.name, list.map((x) => x.change), { requestId: str(body.requestId, 64), via: "plan", allowWarn: body.allowWarn === true, plan: publishedPlan });
    await drop(`p:${plan.month}`);
    return ok({ made: list.length, logs });
  }

  /** 往下个月的草稿里加几节，一起上的每人一份；没有草稿就新建。已经进课表的不收 */
  async function addToPlan(me: Me, body: Record<string, unknown>): Promise<Res> {
    const m = isMonth(body.month) ? body.month : fail(400, "请选择月份");
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 400).map((x) => ({ student: str(x?.student), item: { ...readItem(x, newId), id: newId() } })), students = [...new Set(items.map((x) => x.student))];
    if (!items.length || items.some((x) => monthKey(x.item.startsAt) !== m)) fail(400, "只能加这个月的课");
    if (students.some((id) => !me.core.people.some((p) => p.id === id && p.role === "student"))) fail(400, "请选择学生");
    const saved = await store.plans(m), next = students.map((studentId): Plan => {
      const old = saved.find((p) => p.studentId === studentId);
      if (old?.status === "published") fail(409, "这个月的课已经进课表了，请直接改课表");
      const all = [...(old?.items ?? []), ...items.filter((x) => x.student === studentId).map((x) => x.item)].sort((a, b) => a.startsAt - b.startsAt);
      if (all.length > 80) fail(400, "一份草稿最多 80 节");
      const added = { ids: items.filter((x) => x.student === studentId).map((x) => x.item.id), status: old?.status ?? null };
      return old ? { ...old, items: all, status: "draft", rev: old.rev + 1, added } : { id: newId(), studentId, month: m, status: "draft", items: all, message: "", note: "", sentAt: null, repliedAt: null, rev: 1, added };
    });
    const plans: Plan[] = [];
    for (const p of next) plans.push(await savePlan(p));
    return ok({ plans });
  }

  // ---------- 请假、调课 ----------
  const requestsNow = () => cached<ChangeRequest[]>("requests", async () => (await store.requests()).slice(0, 300));
  async function ask(me: Me, body: Record<string, unknown>): Promise<Res> {
    const { role, people } = me.account;
    if (role === "staff") return fail(400, "教务可以直接改课表");
    const [entry] = await store.byIds([str(body.entryId)]);
    const mine = entry && people.find((p) => (role === "teacher" ? teachersOf(entry) : studentsOf(entry)).includes(p) && (!body.child || p === body.child));
    if (!entry || !mine) return fail(404, "没有找到这节课");
    if (entry.endsAt <= now()) fail(400, "已经下课，不能再申请");
    if (isCancelled(entry)) fail(400, "这节课已经取消了");
    const reason = body.reason === "sick" ? "sick" : "personal", kind = body.kind === "move" ? "move" : "leave";
    if ((await requestsNow()).some((r) => r.entryId === entry.id && r.personId === mine && r.status === "open")) fail(409, "这节课已经提交过，教务正在处理");
    // 晚托班按月计费，没有按节的档位；老师请假也不按学生档位收费
    const tier = role === "family" && entry.kind !== "evening" ? cancellationTier({ startMs: entry.startsAt }, now(), reason).tier : "";
    const row: ChangeRequest = { id: newId(), entryId: entry.id, personId: mine, role: role === "teacher" ? "teacher" : "student", kind, reason, note: str(body.note, 500), ...(kind === "move" && Array.isArray(body.want) ? { want: body.want.map(Number).filter((t) => t > now() && t < now() + 90 * DAY).slice(0, 6) } : {}), about: `${slotText(entry)} ${entry.title}`, tier: kind === "leave" ? tier : "", createdAt: now(), status: "open", reply: "" };
    await store.addRequest(row);
    await drop("requests");
    return ok({ request: row });
  }
  async function resolve(me: Me, body: Record<string, unknown>): Promise<Res> {
    const id = str(body.id);
    const request = (await store.requests()).find((r) => r.id === id);
    if (request?.status !== "open") return fail(409, "这条申请已经处理过了", { stale: true });
    const status = body.status === "rejected" ? "rejected" : "done";
    if (status === "rejected" && !str(body.reply)) return fail(400, "不同意要写一句原因，对方会看到");
    let logs: string[] = [], result = "", also: { id: string; result: string }[] = [];
    // 先改课表再关申请：课表没改成，申请还在待处理里
    if (status === "done" && body.changes) {
      need(me, 3, "直接改课表");
      const [was] = await store.byIds([request.entryId]);
      const done = await apply(deps, me.account.name, readChanges(body.changes), { requestId: str(body.requestId, 64), via: "manual", allowWarn: body.allowWarn === true });
      logs = done.logs;
      const is = was && done.entries.find((e) => e.id === was.id);
      result = (was && settledBy(request, was, is, true)) ?? "";
      // 同一节课别人也提了申请：课一改，那条要么办好了，要么已经没有意义，不留着让教务再批一次
      if (was) also = (await store.requests()).filter((r) => r.id !== id && r.entryId === was.id && r.status === "open").flatMap((r) => { const t = is && isCancelled(is) ? "这节课已取消" : settledBy(r, was, is, !!is && dayStart(is.startsAt) !== dayStart(was.startsAt)); return t === null ? [] : [{ id: r.id, result: t }]; });
    }
    if (!(await store.closeRequest(id, { status, reply: str(body.reply, 500), result, logs, closedAt: now() }))) fail(409, "这条申请刚被别人处理了", { stale: true });
    const closed = [id];
    for (const r of also) if (await store.closeRequest(r.id, { status: "done", reply: "", result: r.result, logs, closedAt: now() }).catch(() => false)) closed.push(r.id);
    await drop("requests");
    return ok({ logs, closed });
  }

  /** 课表直接改好了（AI 或手动），对应的申请跟着办结，免得回头又处理一遍 */
  async function settle(changes: Change[], ai: boolean, write: () => ReturnType<typeof apply>) {
    const ids = new Set(changes.flatMap((c) => (c.op === "create" ? [] : [c.id])));
    const open = (await requestsNow()).filter((r) => r.status === "open" && ids.has(r.entryId));
    const was = open.length ? await store.byIds([...new Set(open.map((r) => r.entryId))]) : [];
    const done = await write(), closed: string[] = [];
    for (const r of open) {
      const old = was.find((e) => e.id === r.entryId), is = done.entries.find((e) => e.id === r.entryId);
      // AI 给请假老师挪课总是挪到别的天；同一天里动一下不算
      const result = old ? settledBy(r, old, is, ai && !!is && dayStart(is.startsAt) !== dayStart(old.startsAt)) : null;
      if (result !== null && (await store.closeRequest(r.id, { status: "done", reply: "", result, logs: done.logs, closedAt: now() }).catch(() => false))) closed.push(r.id);
    }
    if (closed.length) await drop("requests");
    return { ...done, closed };
  }

  async function invite(body: Record<string, unknown>): Promise<Res> {
    const role = body.role === "teacher" ? "teacher" : body.role === "staff" ? "staff" : "family";
    gate(role);
    const people = strs(body.people, 6), c = await core();
    if (role !== "staff" && !Array.isArray(body.each) && (!people.length || people.some((p) => !c.people.some((x) => x.id === p && x.role === (role === "teacher" ? "teacher" : "student"))))) fail(400, "请选择人");
    // 一批发：每人一个码，各发各的家长
    if (Array.isArray(body.each)) {
      const ids = strs(body.each, 500).filter((id) => c.people.some((x) => x.id === id && x.role === (role === "teacher" ? "teacher" : "student") && x.active) && !c.accounts.some((a) => a.active && a.role === role && a.people.includes(id)));
      if (role === "staff" || !ids.length) fail(400, "没有要邀请的人");
      const made = ids.map((id) => ({ id, code: inviteCode() }));
      for (let i = 0; i < made.length; i += 20) await Promise.all(made.slice(i, i + 20).map(({ id, code }) => store.saveAccount({ id: newId(), role, ver: 1, active: true, wx: [], feishuUid: null, name: nameOf(c)(id), people: [id], inviteHash: deps.token.hash(code), inviteUntil: now() + INVITE })));
      await drop("core");
      return ok({ made, until: now() + INVITE });
    }
    const code = inviteCode();
    const same = c.accounts.find((a) => a.role === role && role !== "staff" && a.people.join() === people.join());
    const name = str(body.name, 40) || people.map(nameOf(c)).join("、");
    if (!name) fail(400, "请填写姓名");
    const a: Account = { ...(same ?? { id: newId(), role, ver: 1, active: true, wx: [], feishuUid: null }), name, people, inviteHash: deps.token.hash(code), inviteUntil: now() + INVITE } as Account;
    await store.saveAccount(a); await drop("core");
    return ok({ code, until: a.inviteUntil });
  }
  async function useInvite(body: Record<string, unknown>): Promise<Res> {
    const code = str(body.code, 20).toUpperCase().replace(/[\s-]/g, "");
    const h = deps.token.hash(code);
    const a = (await store.accounts()).find((x) => x.active && x.inviteHash === h && x.inviteUntil > now());
    if (!a) return fail(400, "邀请码不对或已过期，请向教务老师要新的");
    gate(a.role);
    // 家长端：爸爸妈妈各自的微信都能用同一个码绑，七天内有效；教务和老师的码用一次就作废
    const wx = body.wxCode && deps.wx ? await deps.wx(str(body.wxCode)) : null;
    const next: Account = { ...a, wx: wx && !a.wx.includes(wx) ? [...a.wx, wx] : a.wx, ...(a.role === "family" ? {} : { inviteHash: null }) };
    await store.saveAccount(next); await drop("core");
    return login(next);
  }

  async function route(req: Req): Promise<Res> {
    const { method, path, query } = req;
    const body = rec(req.body);
    if (path === "/login/invite" && method === "POST") return useInvite(body);
    if (path === "/login/wx" && method === "POST") {
      const openid = deps.wx ? await deps.wx(str(body.wxCode)) : fail(400, "小程序登录还没配置");
      const a = (await core()).accounts.find((x) => x.active && x.wx.includes(openid));
      return a ? login(a) : fail(404, "这个微信还没有绑定", { bind: true });
    }
    const me = await session(req);
    const name = nameOf(me.core);
    const { role, people } = me.account;

    if (path === "/me") return ok(whoami(me.account, me.core));
    if (path === "/entries") {
      const m = isMonth(query.month) ? query.month : fail(400, "请选择月份");
      if (role !== "staff" && (m < addMonths(monthKey(now()), -3) || m > addMonths(monthKey(now()), 3))) fail(400, "只能看前后三个月");
      const syncedAt = me.core.settings.syncedAt[m] ?? null, stamp = `${me.account.id.slice(-6)}-${syncedAt ? 1 : 0}-${stampOf(await month(m))}`;
      // 整月课表有几百 KB，没变就不重发
      return ok(query.have === stamp ? { same: true, stamp, syncedAt } : { entries: await entriesFor(me, m), stamp, syncedAt });
    }
    if (path === "/plans" && method === "GET") {
      const m = isMonth(query.month) ? query.month : fail(400, "请选择月份");
      if (role === "staff") return ok({ plans: await planView(m), rests: me.core.settings.rests.filter(([a, b]) => a < monthRange(m)[1] && b > monthRange(m)[0]) });
      if (role === "teacher") return ok({ plans: [] });
      return ok({ plans: (await plansOf(m)).filter((p) => people.includes(p.studentId) && planState(p) !== "draft")
        // 教务正在改：旧的那版不算数了，只告诉家长在调整
        .map((p) => (planState(p) === "stale" ? { ...familyPlan(p), status: "adjusting", items: [], message: "", note: "" } : familyPlan(p))) });
    }
    if (path === "/plans/reply" && method === "POST") {
      const plan = await ownPlan(body.id);
      if (role !== "family" || !people.includes(plan.studentId) || plan.status === "draft") fail(404, "没有找到这份排课");
      if (plan.status === "published") fail(409, "这份排课已经进课表了，要改请在那节课上提交申请");
      if (plan.rev !== Number(body.rev)) fail(409, "教务刚更新了这份排课，请看最新的", { stale: true });
      const notes = rec(body.notes);
      const items = plan.items.map((i) => ({ ...i, reply: i.id in notes ? { ok: false, note: str(notes[i.id], 200) } : { ok: true, note: "" } }));
      const message = str(body.message, 500);
      const changes = items.some((i) => !i.reply.ok) || message !== "";
      return ok({ plan: familyPlan(await savePlan({ ...plan, items, message, status: changes ? "changes" : "confirmed", repliedAt: now(), rev: plan.rev + 1 })) });
    }
    if (path === "/requests" && method === "GET") {
      const list = await requestsNow();
      if (role !== "staff") return ok({ requests: list.filter((r) => people.includes(r.personId)).map(({ tier: _t, result: _r, logs: _l, ...r }) => r) });
      const ids = new Map((await store.byIds([...new Set(list.map((r) => r.entryId))].slice(0, 200))).map((e) => [e.id, e]));
      return ok({ requests: list.map((r) => ({ ...r, who: name(r.personId), entry: ids.get(r.entryId) ?? null })) });
    }
    if (path === "/requests" && method === "POST") return ask(me, body);
    // 想换时间：直接给几个师生都空的，不用自己猜。只回开始时间，不带别人的课
    if (path === "/slots" && method === "GET") {
      const m = isMonth(query.month) ? query.month : fail(400, "请选择月份");
      const e = (await month(m)).find((x) => x.id === str(query.entryId) && people.some((p) => (role === "teacher" ? teachersOf(x) : studentsOf(x)).includes(p))) ?? fail(404, "没有找到这节课");
      return ok({ slots: moveSlots(e, await range(dayStart(now()), dayStart(now()) + 22 * DAY), now(), "").map((x) => x.startsAt) });
    }
    if (path === "/requests/withdraw" && method === "POST") {
      const r = (await store.requests()).find((x) => x.id === str(body.id) && people.includes(x.personId)) ?? fail(404, "没有找到这条申请");
      if (!(await store.closeRequest(r.id, { status: "withdrawn", reply: "" }))) fail(409, "教务已经处理了，不能撤回", { stale: true });
      await drop("requests");
      return ok({});
    }

    // ---------- 下面都是教务 ----------
    staff(me);
    if (path === "/people") return ok({ people: me.core.people, accounts: me.core.accounts.map(({ inviteHash, wx, feishuUid: _f, ...a }) => ({ ...a, bound: wx.length, invited: !!inviteHash && a.inviteUntil > now() })) });
    if (path === "/changes" && method === "POST") {
      need(me, 3, "直接改课表");
      const changes = readChanges(body.changes);
      return ok(await settle(changes, body.via === "ai", () => apply(deps, me.account.name, changes, { requestId: str(body.requestId, 64), via: body.via === "ai" ? "ai" : "manual", allowWarn: body.allowWarn === true })));
    }
    if (path === "/undo" && method === "POST") {
      need(me, 3, "直接改课表");
      // 一次保存改了几个，就一起撤回，不留一半
      const ids = Array.isArray(body.ids) ? strs(body.ids) : [str(body.id)];
      const logs = await Promise.all(ids.map(async (id) => (await store.logById(id)) ?? fail(404, "没有这条记录")));
      const now = new Map((await store.byIds(logs.map((l) => l.entryId))).map((e) => [e.id, e]));
      const changes = logs.map((log): Change => {
      const cur = now.get(log.entryId)!;
      if ((cur?.rev ?? 0) !== (log.after?.rev ?? 0)) fail(409, logs.length > 1 ? "其中有日程后来又改过，请到「飞书同步」里逐条撤回" : "这个日程后来又改过，不能直接撤回");
      return !log.before ? { op: "remove", id: cur.id, rev: cur.rev } : !log.after ? { op: "create", entry: { ...log.before, seats: log.before.seats.map((s) => ({ ...s, rid: null })) } } : { op: "update", id: cur.id, rev: cur.rev, entry: restore(log.before, cur) };
      });
      // 撤回的是一次发布：课撤掉，草稿回到发布之前
      const plan = body.plan ? await ownPlan(body.plan) : null;
      if (plan && (plan.status !== "published" || plan.items.some((i) => i.entryId && !logs.some((l) => l.entryId === i.entryId)))) fail(409, "这份排课对不上，不能撤回", { stale: true });
      const done = await apply(deps, me.account.name, changes, { requestId: `undo-${logs[0].id}`.slice(0, 64), via: "undo", allowWarn: true, ...(plan ? { plan: () => ({ ...plan, status: plan.publishedFrom ?? "confirmed", rev: plan.rev + 1, items: plan.items.map((i) => ({ ...i, entryId: null })) }) } : {}) });
      if (plan) await drop(`p:${plan.month}`);
      // 撤回的是处理申请：申请回到待处理
      let back = 0;
      for (const id of strs(body.requests)) if (await store.reopenRequest(id)) back++;
      if (back) await drop("requests");
      return ok(done);
    }
    if (path === "/plans/draft" && method === "POST") return draft(body);
    if (path === "/plans/add" && method === "POST") return addToPlan(me, body);
    // 撤回刚加的几节：之后又改过的不动，免得把别人的修改一起退掉
    if (path === "/plans/unadd" && method === "POST") {
      const plan = await ownPlan(body.id);
      if (!plan.added || plan.rev !== Number(body.rev)) fail(409, "这份草稿后来又改过，请到「下月排课」里去掉", { stale: true });
      const { added, ...rest } = plan;
      if (added!.status === null) { if (!(await store.dropPlan(plan.id, plan.rev))) fail(409, "这份草稿刚被改过，请刷新", { stale: true }); await drop(`p:${plan.month}`); return ok({}); }
      return ok({ plan: await savePlan({ ...rest, status: added!.status, items: plan.items.filter((i) => !added!.ids.includes(i.id)), rev: plan.rev + 1 }) });
    }
    if (path === "/plans" && method === "PUT") {
      const plan = await ownPlan(body.id);
      if (plan.status === "published") fail(409, "已经进课表了，请直接改课表");
      if (plan.rev !== Number(body.rev)) fail(409, "这份草稿刚被改过，请刷新", { stale: true });
      const old = new Map(plan.items.map((i) => [i.id, i]));
      const items = (Array.isArray(body.items) ? body.items : []).slice(0, 80).map((x) => readItem(x, newId)).sort((a, b) => a.startsAt - b.startsAt)
        // 教务没动的那几节保留家长的回复，动过的要重新问
        .map((i) => { const was = old.get(i.id); return was && was.startsAt === i.startsAt && was.endsAt === i.endsAt && was.place === i.place && was.teachers.join() === i.teachers.join() ? { ...i, reply: was.reply } : i; });
      return ok({ plan: await savePlan({ ...plan, items, note: str(body.note, 500), status: "draft", rev: plan.rev + 1 }) });
    }
    // 两百多位一起发：撞课的、没填完的不发，回来说清楚发了几份
    if (path === "/plans/send-all" && method === "POST") {
      const m = isMonth(body.month) ? body.month : fail(400, "请选择月份"), list = await picked(m, body.list), [from, to] = monthRange(m), entries = await range(from, to), all = await store.plans(m);
      const fine = list.filter((p) => p.status !== "published" && p.status !== "sent" && p.items.length > 0 && !p.items.some(itemGap) && ![...checkPlan(p, entries, all).values()].flat().some((c) => c.level === "stop"));
      const sent = await saveMany(fine.map((p) => sentPlan(p)));
      return ok({ sent: sent.map((p) => ({ id: p.id, rev: p.rev })), left: (Array.isArray(body.list) ? body.list.length : 0) - sent.length });
    }
    // 放假：几天里的草稿课一起拿掉。只少不多，家长看过、同意过的状态不变；back 是撤回，把拿掉的放回去
    if (path === "/plans/holiday" && method === "POST") {
      const m = isMonth(body.month) ? body.month : fail(400, "请选择月份"), a = Number(body.from), b = Number(body.to), back = new Map((Array.isArray(body.list) ? body.list : []).slice(0, 1500).map((x) => [str(x?.id), Array.isArray(x?.items) ? x.items.slice(0, 80).map((i: unknown) => readItem(i, newId)) : null]));
      if (!(b > a) || b - a > 31 * DAY) fail(400, "请选好从哪天到哪天");
      const off = (i: PlanItem) => i.startsAt >= a && i.startsAt < b;
      // 记住这几天，之后起草自动避开；撤回和「不放假了」就忘掉
      const clear = body.clear === true, set = await store.settings(), rest = set.rests.filter(([x, y]) => x !== a || y !== b), undo = [...back.values()].some(Boolean) || clear;
      await store.saveSettings({ ...set, rests: undo ? rest : [...rest, [a, b]].sort((x, y) => x[0] - y[0]) as [number, number][] }); await drop("core");
      const todo = (clear && !back.size ? await plansOf(m) : await picked(m, body.list)).flatMap((p): Plan[] => {
        const add = back.get(p.id) ?? (clear ? (p.rested ?? []).filter((i) => off(i) && i.startsAt > now()) : null); if (clear && !add?.length) return []; if (p.status === "published" || (!add && !p.items.some(off))) return [];
        const items = add ? [...p.items, ...add.filter((x: PlanItem) => off(x) && !p.items.some((i) => i.id === x.id))].sort((x, y) => x.startsAt - y.startsAt) : p.items.filter((i) => !off(i));
        const cut = p.status === "confirmed" ? (p.cut ?? 0) + p.items.length - items.length : 0;
        const rested = [...(p.rested ?? []).filter((i) => !off(i)), ...(add ? [] : p.items.filter(off))];
        return [{ ...p, items, cut: cut > 0 ? cut : undefined, rested: rested.length ? rested : undefined, ...(p.before && !add ? { before: { ...p.before, items: p.before.items.filter((i) => !off(i)) } } : {}), rev: p.rev + 1 }];
      });
      const was = new Map((await store.plans(m)).map((p) => [p.id, p.items]));
      const done = await saveMany(todo);
      return ok({ plans: done.map((p) => ({ id: p.id, rev: p.rev, items: (was.get(p.id) ?? []).filter(off) })), left: todo.length - done.length });
    }
    if (path === "/plans/recall-all" && method === "POST") {
      const m = isMonth(body.month) ? body.month : fail(400, "请选择月份"), back = await saveMany((await picked(m, body.list)).filter((p) => p.status === "sent" && p.before).map(recalled));
      return ok({ back: back.length, left: (Array.isArray(body.list) ? body.list.length : 0) - back.length });
    }
    if (path === "/plans/send" && method === "POST") {
      const plan = await ownPlan(body.id);
      if (plan.status === "published" || !plan.items.length) fail(400, "这份草稿不能发");
      const [from, to] = monthRange(plan.month);
      if ([...checkPlan(plan, await range(from, to), await plansOf(plan.month)).values()].flat().some((c) => c.level === "stop")) fail(409, "草稿里有撞课，改好再发给家长");
      const note = body.note === undefined ? plan.note : str(body.note, 500);
      return ok({ plan: await savePlan(sentPlan(plan, note)) });
    }
    // 发错了：家长还没回之前可以收回，家长原来的话和标记一起回来
    if (path === "/plans/recall" && method === "POST") {
      const plan = await ownPlan(body.id);
      if (plan.status !== "sent" || !plan.before) fail(409, "家长已经回复了，不能收回", { stale: true });
      if (plan.rev !== Number(body.rev)) fail(409, "这份草稿刚被改过，请刷新", { stale: true });
      return ok({ plan: await savePlan(recalled(plan)) });
    }
    if (path === "/plans/publish" && method === "POST") return publish(me, body);
    if (path === "/plans/drop" && method === "POST") {
      const plan = await ownPlan(body.id);
      if (plan.status === "published") fail(409, "已经进课表了，不能删");
      if (!(await store.dropPlan(plan.id, Number(body.rev)))) fail(409, "这份草稿刚被改过，请刷新", { stale: true });
      await drop(`p:${plan.month}`);
      return ok({});
    }
    if (path === "/requests/resolve" && method === "POST") return resolve(me, body);
    // 「不同意」点错了：没改过课表，只把申请放回来
    if (path === "/requests/reopen" && method === "POST") {
      if ((await store.requests()).find((r) => r.id === str(body.id))?.status !== "rejected" || !(await store.reopenRequest(str(body.id)))) fail(409, "这条不能撤回了，对方可能已经重新提交", { stale: true });
      await drop("requests");
      return ok({});
    }
    // 打开 AI 面板时算一次，没有定时器
    if (path === "/ai/ideas" && method === "GET") {
      const t = now();
      return ok({ ideas: ideasOf({ people: me.core.people, now: t, all: await range(t - 28 * DAY, t + 21 * DAY), plans: await plansOf(addMonths(monthKey(t), 1)), requests: await requestsNow() }) });
    }
    if (path === "/ai" && method === "POST") {
      const text = str(body.text, 300);
      if (!text) fail(400, "请说一句要做什么");
      const drafts = async (a: number, b: number) => (await Promise.all(monthsIn(a, b).map(plansOf))).flat().flatMap(planEntries).filter((e) => e.startsAt < b && e.endsAt > a);
      const proposal = await assist(text, { people: me.core.people, now: now(), load: range, drafts, llm: deps.llm }, (Array.isArray(body.before) ? body.before : [body.before]).map((x) => str(x, 300)).filter(Boolean).slice(-4), body.done === true);
      // 那个月的课已经发布过，就没有草稿可放，直接进课表
      if (proposal.plan && (await plansOf(proposal.plan.month)).some((p) => proposal.plan!.students.includes(p.studentId) && p.status === "published")) delete proposal.plan;
      // 自动执行只放行最稳的：一组、一个方案、没有任何提醒
      const only = proposal.groups.length === 1 && proposal.groups[0].options.length === 1 ? proposal.groups[0].options[0] : null;
      if (me.core.settings.aiAuto && proposal.by === "rules" && me.core.settings.phase >= 3 && !proposal.plan && only && !proposal.groups[0].hold && !only.warnings.length && !proposal.ask && !proposal.next && !proposal.inPlan && !proposal.careful && only.changes.every((c) => c.op !== "remove")) {
        const done = await settle(only.changes, true, () => apply(deps, me.account.name, only.changes, { requestId: `ai-direct-${newId()}`, via: "ai" }));
        return ok({ proposal, applied: true, logs: done.logs, closed: done.closed });
      }
      return ok({ proposal, applied: false });
    }
    if (path === "/logs") return ok({ logs: await store.logs(100) });
    if (path === "/invites" && method === "POST") return invite(body);
    if (path === "/accounts/revoke" && method === "POST") {
      const a = (await store.accounts()).find((x) => x.id === str(body.id)) ?? fail(404, "没有这个账号");
      if (a.id === me.account.id) fail(400, "不能停用自己");
      await store.saveAccount({ ...a, ver: a.ver + 1, wx: [], inviteHash: null }); await drop("core");
      return ok({});
    }
    if (path === "/settings" && method === "POST") {
      const s = await store.settings();
      const phase = Number(body.phase ?? s.phase) as Phase;
      if (![1, 2, 3, 4].includes(phase)) fail(400, "没有这一步");
      if (phase > s.phase && phase > (deps.maxPhase ?? 4)) fail(409, "这一步还没开放，要先和管理员确认");
      if (phase === 4 && s.moved.length < CONSUMERS.length) fail(409, "还有服务在读飞书课表，全部迁走才能停用飞书");
      if (phase > s.phase && (!s.checked || s.checked.diffs > 0 || now() - s.checked.at > DAY)) fail(409, "往下一步切之前，24 小时内要对过账，而且没有差异");
      const moved = body.moved === undefined ? s.moved : strs(body.moved).filter((x) => CONSUMERS.some((k) => k.id === x));
      await store.saveSettings({ ...s, phase, moved, aiAuto: typeof body.aiAuto === "boolean" ? body.aiAuto : s.aiAuto }); await drop("core");
      return ok({ settings: await store.settings() });
    }
    if (path === "/sync") return ok({ settings: me.core.settings, consumers: CONSUMERS });
    if (path === "/sync/pull" && method === "POST") {
      const m = isMonth(body.month) ? body.month : fail(400, "请选择月份");
      if (me.core.settings.phase === 4) fail(409, "飞书已经停用");
      return ok({ changed: await pullMonth(deps, m) });
    }
    if (path === "/sync/check" && method === "POST") return ok(await checkMonth(deps, isMonth(body.month) ? body.month : fail(400, "请选择月份")));
    if (path === "/sync/people" && method === "POST") return ok({ count: await syncPeople(deps) });
    return fail(404, "没有这个接口");
  }

  return {
    /** 飞书登录后（云函数已核对身份）换本系统的登录。教务名单在账号表里 */
    async feishuLogin(uid: string, name: string, role: "staff" | "teacher", people: string[]): Promise<Res> {
      gate(role);
      const all = await store.accounts();
      const old = all.find((a) => a.feishuUid === uid);
      if (old && !old.active) return { status: 403, body: { error: "账号已停用，请联系管理员" } };
      const a: Account = old ? { ...old, role, name, people } : { id: newId(), role, name, people, ver: 1, active: true, inviteHash: null, inviteUntil: 0, wx: [], feishuUid: uid };
      if (JSON.stringify(old) !== JSON.stringify(a)) { await store.saveAccount(a); await drop("core"); }
      return login(a);
    },
    /** 飞书课表事件：feedback-api 验签后转来，只带 record_id，内容回读 */
    onFeishuChange: (rids: string[]) => absorb(deps, [...new Set(rids)].slice(0, 200)),
    /** 下游读课表：[from, to) 里开始的课，形状和飞书一样。读快照，不查库 */
    async feed(from: number, to: number) {
      if (!(to > from) || to - from > 200 * DAY) fail(400, "一次最多读 200 天");
      const people = new Map((await core()).people.map((p) => [p.id, p.name]));
      return feedRows((await range(from, to)).filter((e) => e.startsAt >= from && e.startsAt < to), (id) => people.get(id) ?? "");
    },
    async handle(req: Req): Promise<Res> {
      try { return await route(req); } catch (e) {
        if (e instanceof Fail) return { status: e.status, body: { error: e.message, ...e.extra } };
        console.error("[schedule]", req.method, req.path, e);
        return { status: 500, body: { error: "没有成功，请再试一次" } };
      }
    },
  };
}
/** 这个月课表的指纹：哪个日程改过、多了、少了都会变 */
function stampOf(entries: Entry[]): string {
  let a = 5381, b = 52711;
  for (const c of entries.map((e) => `${e.id}:${e.rev}`).join()) { const n = c.charCodeAt(0); a = ((a * 33) ^ n) >>> 0; b = ((b * 31) ^ n) >>> 0; }
  return `${entries.length}-${a.toString(36)}${b.toString(36)}`;
}
const ok = (body: unknown): Res => ({ status: 200, body });
/** 撤回：时间、人、价格回到从前，但席位用现在的飞书行；后来新加的行去掉 */
function restore(before: Entry, cur: Entry): EntryInput {
  const have = new Set(cur.seats.map((s) => s.rid));
  return { ...before, seats: before.seats.map((s) => (have.has(s.rid) ? s : { ...s, rid: null })) };
}

/** 现在读飞书课表的服务，按建议的迁移顺序：先只读、好回退的，最后是钱 */
export const CONSUMERS = [
  { id: "birthday", name: "老师生日", reads: "本月课时" },
  { id: "ielts", name: "雅思正向率", reads: "课程类型、临时取消" },
  { id: "blacklist", name: "排课黑名单", reads: "课表改动的提醒" },
  { id: "workbench", name: "菁仕工作台", reads: "前后五个月的课" },
  { id: "classroom", name: "菁仕课堂录课", reads: "老师近几天的课，录音跟着课走" },
  { id: "feedback", name: "月度课程反馈", reads: "整月课表" },
  { id: "cancel", name: "学生取消课程", reads: "读课表并写「临时取消」" },
  { id: "income", name: "薪资预警", reads: "课程总价格" },
  { id: "billing", name: "课时账单、老师收入、家长报告", reads: "每月导出的表格" },
];
