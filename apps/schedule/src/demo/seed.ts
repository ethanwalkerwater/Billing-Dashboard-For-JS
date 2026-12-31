import { DAY, MINUTE, addMonths, at, dateKey, monthKey, monthRange, parseDate, weekday } from "../domain/time";
import { draftItems, patternsOf } from "../domain/plan";
import type { ChangeRequest, Person, Plan } from "../domain/types";
import { createApi } from "../server/api";
import { FakeFeishu, MemorySnap, MemoryStore } from "../server/memory";
import type { Account, Deps } from "../server/ports";
import type { Session } from "../server/token";

/** 演示数据全是编的。先造飞书的行，再走真实的同步，演示和线上是同一套代码 */
export const DEMO_NOW = at("2026-12-23", "14:20");

const TEACHERS: [string, string[]][] = [
  ["沈知远", ["IG数学", "A-Level数学"]], ["顾明澈", ["A-Level物理", "IG物理"]], ["Emma Zhou", ["雅思写作", "雅思口语"]], ["陆青禾", ["IG化学", "A-Level化学"]],
  ["韩书言", ["IB经济", "A-Level经济"]], ["Daniel Xu", ["AP微积分", "A-Level数学"]], ["许清如", ["雅思阅读", "IG英语"]], ["方一舟", ["A-Level经济", "IG商务"]],
  ["Grace Lin", ["雅思口语", "IG英语"]], ["叶知秋", ["IG生物", "A-Level生物"]], ["程亦航", ["IG数学", "IG物理"]], ["苏晚晴", ["IB中文", "IG中文"]],
];
const STUDENTS = ["林听澜 Ann", "江予安", "宋时雨 Mia", "裴南星", "温以宁", "季怀瑾 Leo", "唐若溪", "谢云舒", "傅清越 Ryan", "盛夏里", "纪晚舟", "楚天阔 Tim", "姜雪初", "秦望舒", "白予墨 Ivy", "乔安歌", "霍思远", "梁见微 Nora", "祁连山", "郁金朝", "樊知行 Max", "虞子衿", "邵星河", "柏舟行", "尹春山 Zoe", "关山月", "杭一苇", "鹿鸣野 Eric"];

/** 下面这些只为凑到真实规模（31 位老师、一百多位在上课的学生、一个月约 1700 行），名字是两组字随机拼的 */
const MORE: [string, string[]][] = [
  ["裴书屿", ["IG数学", "A-Level数学"]], ["Olivia Hart", ["IG英语", "雅思写作"]], ["岑若谷", ["A-Level化学", "IG化学"]], ["闻人川", ["IG物理", "A-Level物理"]], ["Marcus Reed", ["AP历史", "IG英语"]],
  ["荀以南", ["IG数学", "AP统计"]], ["樊听雨", ["雅思听力", "雅思阅读"]], ["祝云帆", ["A-Level会计", "IG会计"]], ["Hannah Cole", ["IG英语", "IB英语"]], ["柳见山", ["A-Level经济", "AP经济"]],
  ["简宁溪", ["IG生物", "IB生物"]], ["贺兰舟", ["A-Level数学", "进阶数学"]], ["Victor Shen", ["IB物理", "AP物理"]], ["楼上月", ["IG中文", "IB中文"]], ["易南枝", ["IG化学", "IB化学"]],
  ["Sophie Lane", ["雅思口语", "托福口语"]], ["桑知夏", ["IG计算机", "A-Level计算机"]], ["钟离昧", ["IG地理", "IG历史"]], ["应如是", ["IG数学", "小学数学"]],
];
const FAMILY = "柯邬闵牧隗郗苌甄蔺晏靳阙鄢逄扈佘";
const GIVEN = ["予怀", "棠溪", "照野", "星阑", "砚秋", "溯洄", "枕书", "拾光", "若拙", "望津", "疏桐", "霁明", "归鹤", "听泉", "漱石", "栖迟", "长庚", "扶摇", "既白", "未央", "青梧", "渡川", "景行", "攸宁", "令仪", "怀瑜", "清晏"];
const CROWD = Array.from({ length: 214 }, (_, i) => FAMILY[i % FAMILY.length] + GIVEN[i % GIVEN.length]);
/** 前这么多位有课，后面的只在名单里 */
const ACTIVE = 88;

function dice(seed: number) {
  return () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
}
type Fields = Record<string, unknown>;

export function buildDemo(more: Partial<Deps> = {}) {
  const rnd = dice(20261223);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const store = new MemoryStore(), feishu = new FakeFeishu(), snap = new MemorySnap();
  let n = 0;
  const started = Date.now();
  const now = () => DEMO_NOW + (Date.now() - started);
  const newId = () => `d${(++n).toString(36)}${Math.floor(rnd() * 1e6).toString(36)}`;

  const people: Person[] = [
    ...TEACHERS.map(([name, subjects], i): Person => ({ id: name, role: "teacher", name, subjects, openId: `ou_${i}`, active: true })),
    ...STUDENTS.map((name, i): Person => ({ id: `stu${i}`, role: "student", name, code: String(1007 + i * 311).slice(-4), active: true })),
    ...MORE.map(([name, subjects], i): Person => ({ id: name, role: "teacher", name, subjects, openId: `ou_m${i}`, active: true })),
    ...CROWD.map((name, i): Person => ({ id: `c${i}`, role: "student", name, code: String(2011 + i * 37).slice(-4), active: true })),
  ];
  store.persons = people;
  feishu.roster = people;

  let r = 0;
  const add = (f: Fields) => feishu.rows.set(`recD${String(++r).padStart(5, "0")}`, { "老师-日历": null, "课程单价": null, "授课类型": null, "临时取消": null, "价格优惠": null, "会议信息": null, "时差": null, "上课地点": "文定", "学生": [], "老师": [], ...f });

  // 每周固定的课：老师和学生都不重
  const used = new Set<string>();
  const weekdaySlots = [["15:00", "17:00"], ["17:00", "19:00"], ["19:00", "21:00"]], weekendSlots = [["10:00", "12:00"], ["13:00", "15:00"], ["15:00", "17:00"], ["17:00", "19:00"]];
  const lessons: { wd: number; a: string; b: string; f: Fields }[] = [];
  const homes: Record<string, string> = Object.fromEntries(TEACHERS.map(([t], i) => [t, i % 5 === 3 ? "滨江" : "文定"]));
  for (const [t, wd] of [["程亦航", 0], ["叶知秋", 1], ["苏晚晴", 2], ["许清如", 3]]) for (const a of ["15:00", "17:00", "19:00"]) used.add(`${t}|${wd}|${a}`);
  for (const [t, wd] of [["方一舟", 0], ["Grace Lin", 1], ["苏晚晴", 3]]) used.add(`${t}|${wd}|19:00`);
  const place = (teachers: string[], students: string[], size = 1) => {
    for (let k = 0; k < 60; k++) {
      const wd = pick([0, 1, 2, 3, 4, 5, 5, 6, 6]);
      const [a, b] = pick(wd > 4 ? weekendSlots : weekdaySlots);
      const keys = [...teachers, ...students].map((x) => `${x}|${wd}|${a}`);
      if (keys.some((x) => used.has(x))) continue;
      keys.forEach((x) => used.add(x));
      return { wd, a, b: size > 1 || rnd() > 0.25 ? b : a.replace(/^(\d+):00/, (_, h) => `${Number(h) + 1}:30`) };
    }
    return null;
  };
  const cal = (t: string) => [{ id: `ou_${TEACHERS.findIndex(([x]) => x === t)}` }];
  for (const [title, teacher, kids, method] of [["AP微积分", "Daniel Xu", [0, 5, 11], "1v3班课"], ["雅思写作", "Emma Zhou", [2, 8, 14, 20], "班课"], ["A-Level化学", "陆青禾", [3, 17], "1v2班课"], ["IB经济", "韩书言", [7, 24], "1v2班课"]] as const) {
    const s = place([teacher], kids.map((k) => `stu${k}`), kids.length);
    if (s) for (const k of kids) lessons.push({ ...s, f: { "课程类型": [title], "老师": [teacher], "老师-日历": cal(teacher), "学生": [`stu${k}`], "授课类型": method, "课程单价": String(400 + (k % 3) * 50), "上课地点": homes[teacher] } });
  }
  STUDENTS.forEach((_, i) => {
    for (let k = 0; k < (i % 3 === 0 ? 3 : 2); k++) {
      const [teacher, subjects] = TEACHERS[(i * 5 + k * 7) % TEACHERS.length];
      const s = place([teacher], [`stu${i}`]);
      const online = i % 9 === 4;
      if (s) lessons.push({ ...s, f: { "课程类型": [subjects[(i + k) % 2]], "老师": [teacher], "老师-日历": cal(teacher), "学生": [`stu${i}`], "授课类型": "1v1", "课程单价": String(700 + ((i + k) % 5) * 100), "上课地点": online ? "网课" : homes[teacher], "时差": online ? -8 : null } });
    }
  });

  // 真实规模的其余部分：另掷一副骰子，上面那些课一节都不变
  const rnd2 = dice(20261228), any = <T>(xs: T[]): T => xs[Math.floor(rnd2() * xs.length)], busy = new Map<string, [number, number][]>();
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)), hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const clear = (who: string[], wd: number, a: number, b: number) => who.every((x) => (busy.get(`${x}|${wd}`) ?? []).every(([c, d]) => b <= c || d <= a)), take = (who: string[], wd: number, a: number, b: number) => who.forEach((x) => busy.set(`${x}|${wd}`, [...(busy.get(`${x}|${wd}`) ?? []), [a, b]]));
  for (const l of lessons) take([...(l.f["老师"] as string[]), ...(l.f["学生"] as string[])], l.wd, mins(l.a), mins(l.b));
  for (const [t] of TEACHERS) for (let wd = 0; wd < 5; wd++) take([t], wd, 540, 900); // 例会、前台、晚托前的空
  for (const k of used) { const [t, wd, a] = k.split("|"); if (TEACHERS.some(([x]) => x === t)) take([t], Number(wd), mins(a), mins(a) + 120); }
  const all = [...TEACHERS, ...MORE], calOf = (t: string) => [{ id: `ou_${TEACHERS.some(([x]) => x === t) ? TEACHERS.findIndex(([x]) => x === t) : `m${MORE.findIndex(([x]) => x === t)}`}` }];
  const load = new Map<string, number>();
  const fit = (t: string, kids: string[], len: number) => {
    for (let k = 0; k < 40; k++) {
      const wd = any([0, 1, 1, 2, 2, 3, 3, 4, 5, 5, 5, 6, 6]), a = wd > 4 ? any([540, 600, 600, 630, 780, 780, 840, 900, 930, 1020, 1080]) : any([900, 930, 960, 1020, 1020, 1080, 1140, 1140, 1170]), b = a + len;
      if (b > 1290 || !clear([t, ...kids], wd, a, b)) continue;
      take([t, ...kids], wd, a, b); load.set(t, (load.get(t) ?? 0) + 1); return { wd, a: hm(a), b: hm(b) };
    }
    return null;
  };
  for (let i = 0; i < ACTIVE; i++) for (let k = 0; k < [1, 1, 2, 2, 2, 3, 3, 5][i % 8]; k++) {
    // 少数老师排得很满，和真实分布一样
    const [t, subjects] = rnd2() < 0.5 ? all[(i * 3 + k) % 9 + 12] : any(all); if ((load.get(t) ?? 0) > 17) continue;
    const s = fit(t, [`c${i}`], any([120, 120, 120, 120, 90, 60])), online = i % 8 === 3;
    if (s) lessons.push({ ...s, f: { "课程类型": [any(subjects)], "老师": [t], "老师-日历": calOf(t), "学生": [`c${i}`], "授课类型": "1v1", "课程单价": String(600 + Math.floor(rnd2() * 6) * 100), "上课地点": online ? "网课" : i % 13 === 5 ? "滨江" : "文定", "时差": online ? any([-8, -7, 0]) : null } });
  }
  // 刷题班是真实课表里第二大类：一位老师看着几位学生，各来各的
  for (let g = 0; g < 16; g++) {
    const t = all[(g * 7 + 3) % all.length][0], kids = [...new Set([0, 1, 2].map((k) => `c${(g * 11 + k * 5) % ACTIVE}`))].slice(0, 1 + (g % 3)), s = fit(t, kids, 120);
    if (s) for (const k of kids) lessons.push({ ...s, f: { "课程类型": [["作业刷题", "会计刷题班", "雅思刷题", "数学刷题班"][g % 4]], "老师": [t], "老师-日历": calOf(t), "学生": [k], "授课类型": "刷题班", "课程单价": "200" } });
  }
  const blocks: { wd: number; k: string }[] = Array.from({ length: 16 }, (_, i) => ({ wd: (i * 3) % 7, k: `c${(i * 5 + 2) % ACTIVE}` })).filter((x) => clear([x.k], x.wd, 0, 1440));

  const from = parseDate("2026-11-01"), to = parseDate("2027-02-01");
  const done = new Set(["stu1", "stu9", ...CROWD.slice(0, 14).map((_, i) => `c${i * 6 + 5}`)]); // 一月已经排进正式课表的
  for (let d = from; d < to; d += DAY) {
    const key = dateKey(d), wd = weekday(d), jan = monthKey(d) === "2027-01";
    if (key === "2027-01-01") continue;
    for (const l of lessons.filter((x) => x.wd === wd)) {
      if (jan && !done.has((l.f["学生"] as string[])[0])) continue;
      const cancel = rnd() < 0.025 ? pick(["提前取消-0%", "学生病假-0%", "2h-50%"]) : null;
      add({ ...l.f, "上课时间": at(key, l.a), "下课时间": at(key, l.b), "临时取消": cancel });
    }
    if (jan) continue;
    for (const x of blocks) if (x.wd === wd) add({ "课程类型": ["空出"], "学生": [x.k], "上课时间": at(key, "00:00"), "下课时间": at(key, "23:30") });
    // 老师之间的会：一对一谈教学、几个人碰教研
    if (wd > 0 && wd < 5) { const w = Math.floor((d - from) / (7 * DAY)), a = MORE[(wd * 4 + w) % 19][0], b = MORE[(wd * 4 + w + 7) % 19][0]; for (const t of [a, b]) add({ "课程类型": ["一对一会议"], "老师": [t], "授课类型": "其他会议", "上课时间": at(key, "11:00"), "下课时间": at(key, "11:30"), "会议信息": `${a}、${b}：学生进度` }); }
    if (wd === 3) for (const [t] of MORE.slice(0, 5)) add({ "课程类型": ["教研会议"], "老师": [t], "授课类型": "其他会议", "上课时间": at(key, "13:30"), "下课时间": at(key, "14:30"), "会议信息": "理科教研" });
    if (wd === 0) for (const [t] of all) add({ "课程类型": ["例会"], "老师": [t], "老师-日历": calOf(t), "授课类型": "其他会议", "上课时间": at(key, "13:30"), "下课时间": at(key, "14:30"), "会议信息": "本周课程反馈，下月排课安排" });
    if (wd < 5) {
      const t = ["程亦航", "叶知秋", "苏晚晴", "许清如", "Grace Lin"][wd];
      // 晚托：学生一行一个时段、不写老师；老师值班各写各的，有人只值一小时
      if (wd < 4) {
        for (const [k, a, b] of [[15, "16:30", "20:30"], [18, "17:00", "20:00"], [21, "17:00", "20:00"], [26, "17:00", "21:00"]] as const) if (k !== 26 || wd !== 1) add({ "课程类型": ["晚托班"], "学生": [`stu${k}`], "授课类型": "晚托班", "上课时间": at(key, a), "下课时间": at(key, b) });
        const last = ["方一舟", "Grace Lin", "韩书言", "苏晚晴"][wd];
        add({ "课程类型": ["晚托班"], "老师": [t], "授课类型": "晚托班", "课程单价": "100", "上课时间": at(key, "16:30"), "下课时间": at(key, "19:30") });
        if (wd !== 2) add({ "课程类型": ["晚托班"], "老师": [last], "授课类型": "晚托班", "课程单价": "100", "上课时间": at(key, "19:30"), "下课时间": at(key, wd === 1 ? "20:30" : "21:00") });
      }
      add({ "课程类型": ["前台"], "老师": [["苏晚晴", "方一舟", "许清如", "程亦航", "叶知秋"][wd]], "上课时间": at(key, "09:30"), "下课时间": at(key, "12:30") });
    }
    if (wd === 5) for (const [k, a, b] of [[4, "09:00", "11:00"], [10, "09:00", "12:00"], [16, "10:00", "12:00"]] as const) add({ "课程类型": ["自习刷题（雅思）"], "老师": ["许清如"], "学生": [`stu${k}`], "授课类型": "刷题班", "课程单价": "200", "上课时间": at(key, a), "下课时间": at(key, b) });
    if (wd === 5) for (const k of [2, 8]) add({ "课程类型": ["自习"], "学生": [`stu${k}`], "授课类型": "自习", "上课时间": at(key, "13:00"), "下课时间": at(key, "17:00") });
  }
  // 这一周里特意放进去的情形
  const one = (day: string, a: string, b: string, f: Fields) => add({ ...f, "上课时间": at(day, a), "下课时间": at(day, b) });
  one("2026-12-23", "11:00", "11:40", { "课程类型": ["其他会议"], "老师": ["沈知远"], "授课类型": "其他会议", "会议信息": "沈知远、韩书言：一月 IB 经济开班" });
  one("2026-12-23", "11:00", "11:40", { "课程类型": ["其他会议"], "老师": ["韩书言"], "授课类型": "其他会议", "会议信息": "沈知远、韩书言：一月 IB 经济开班" });
  one("2026-12-24", "12:00", "13:00", { "课程类型": ["家长会议"], "老师": ["Emma Zhou"], "学生": ["stu2"], "会议信息": "期末复盘，一月课时安排" });
  one("2026-12-25", "10:30", "11:30", { "课程类型": ["申请咨询"], "老师": ["韩书言"], "会议信息": "新生家长到访" });
  one("2026-12-26", "00:00", "23:30", { "课程类型": ["空出"], "学生": ["stu6"] });
  one("2026-12-27", "00:00", "23:30", { "课程类型": ["空出"], "学生": ["stu13"] });
  one("2026-12-27", "09:00", "12:00", { "课程类型": ["模拟考试"], "老师": ["顾明澈"], "学生": ["stu3"], "授课类型": "模考" });

  for (const k of [9, 12]) one("2026-12-22", "09:00", "12:00", { "课程类型": ["IG数学模考"], "学生": [`stu${k}`], "授课类型": "模考" });

  const secrets = new Map<string, Session>();
  const deps: Deps = {
    store, feishu, snap, now, newId,
    token: { sign: (s) => { const t = `demo-${s.a}`; secrets.set(t, s); return t; }, verify: (t) => secrets.get(t) ?? null, hash: (s) => `h:${s}` }, ...more,
  };
  const api = createApi(deps);
  const accounts: Account[] = (["staff", "teacher", "family"] as const).map((role) => ({ id: role, role, name: { staff: "周教务", teacher: "Emma Zhou", family: "林听澜妈妈" }[role], people: { staff: [], teacher: ["Emma Zhou"], family: ["stu0", "stu14"] }[role], ver: 1, active: true, inviteHash: null, inviteUntil: 0, wx: role === "family" ? ["w1", "w2"] : [], feishuUid: null, }));
  for (const a of accounts) { store.accs.set(a.id, a); deps.token.sign({ a: a.id, v: 1, exp: Infinity }); }
  store.accs.set("p1", { ...accounts[2], id: "p1", name: "宋时雨", people: [], active: false, inviteHash: "h:DEMO2026", inviteUntil: now() + DAY, wx: ["w_p1"], pending: true });
  store.set.phase = 1;

  const call = (role: string, method: string, path: string, body?: unknown) => {
    const [p, q] = path.split("?");
    return api.handle({ method, path: p, query: Object.fromEntries(new URLSearchParams(q)), body, token: `demo-${role}` });
  };

  const ready = (async () => {
    for (const m of ["2026-11", "2026-12", "2027-01"]) await call("staff", "POST", "/sync/pull", { month: m });
    await call("staff", "POST", "/sync/check", { month: "2026-12" });
    store.set.phase = 3;
    store.set.moved = [];
    const all = [...store.entries.values()];
    const month = addMonths(monthKey(DEMO_NOW), 1);
    const jan = all.filter((e) => monthKey(e.startsAt) === month);
    const status: Plan["status"][] = ["sent", "confirmed", "changes", "draft", "confirmed", "sent", "draft", "changes", "confirmed", "sent"];
    [0, 2, 3, 5, 7, 8, 11, 14, 17, 20].forEach((k, i) => {
      const id = `stu${k}`, items = draftItems(patternsOf(id, all, monthRange(month)[0]), month, id, jan, newId);
      const s = status[i];
      if (s === "changes" && items[2]) items[2].reply = { ok: false, note: ["这天学校期末考，能往后挪一天吗", "想换到周末上午"][i % 2] };
      if (s === "changes" || s === "confirmed") for (const x of items) x.reply ??= { ok: true, note: "" };
      store.planRows.set(`plan${k}`, { id: `plan${k}`, studentId: id, month, status: s, items, message: s === "changes" ? "一月中旬有学校活动，辛苦老师调一下" : "", note: "", sentAt: s === "draft" ? null : DEMO_NOW - (i + 2) * 5 * 60 * MINUTE, repliedAt: s === "changes" || s === "confirmed" ? DEMO_NOW - (i + 1) * 70 * MINUTE : null, rev: 1 });
    });
    // 其余学生：有的起草了、有的发了、有的回了，还有三十来位没动
    CROWD.slice(0, ACTIVE).forEach((_, i) => {
      if (i % 6 === 5 || i % 3 === 1 && i > 20) return;
      const id = `c${i}`, items = draftItems(patternsOf(id, all, monthRange(month)[0]), month, id, jan, newId), s = (["sent", "draft", "confirmed", "sent", "draft", "confirmed", "sent"] as const)[i % 7], st: Plan["status"] = i % 23 === 4 ? "changes" : s;
      if (!items.length) return;
      if (st === "changes") items[0].reply = { ok: false, note: "这周要回老家，能补在月底吗" };
      if (st === "changes" || st === "confirmed") for (const x of items) x.reply ??= { ok: true, note: "" };
      store.planRows.set(`plan_c${i}`, { id: `plan_c${i}`, studentId: id, month, status: st, items, message: "", note: "", sentAt: st === "draft" ? null : DEMO_NOW - (8 + (i * 7) % 90) * 60 * MINUTE, repliedAt: st === "changes" || st === "confirmed" ? DEMO_NOW - (2 + (i * 5) % 7) * 60 * MINUTE : null, rev: 1 });
    });
    const soon = all.filter((e) => !/^c\d/.test(e.seats[0]?.students[0] ?? "")).filter((e) => e.startsAt > DEMO_NOW + 60 * MINUTE && e.kind === "one" && !e.seats[0].cancel).sort((a, b) => a.startsAt - b.startsAt);
    const ann = soon.find((e) => e.seats[0].students[0] === "stu14") ?? soon[3];
    const emma = soon.find((e) => e.seats[0].teachers[0] === "Emma Zhou" && e !== ann) ?? soon[5];
    const mk = (e: typeof ann, o: Partial<ChangeRequest>): ChangeRequest => ({ id: newId(), entryId: e.id, personId: e.seats[0].students[0], role: "student", kind: "leave", reason: "sick", note: "", tier: "学生病假-0%", createdAt: DEMO_NOW - 40 * MINUTE, status: "open", reply: "", ...o });
    store.reqs.push(
      mk(soon[8], { reason: "personal", tier: "提前取消-0%", note: "学校圣诞活动", createdAt: DEMO_NOW - 26 * 60 * MINUTE, status: "done", reply: "已取消，不收费" }),
      mk(emma, { role: "teacher", personId: "Emma Zhou", kind: "move", reason: "personal", tier: "", note: "要去考场陪考，想挪到晚一点", createdAt: DEMO_NOW - 95 * MINUTE }),
      mk(ann, { note: "发烧 38.5，今天去医院" }),
      mk(soon.find((e, i) => i > 11 && ![ann, emma].includes(e))!, { kind: "move", reason: "personal", tier: "", note: "想改到周日下午", createdAt: DEMO_NOW - 12 * MINUTE }),
    );
    // 飞书里有人手工改了一节，事件带过来，操作记录里能看到
    const hand = soon[20];
    const rid = hand.seats[0].rid!;
    feishu.rows.get(rid)!["上课时间"] = hand.startsAt - 30 * MINUTE; feishu.rows.get(rid)!["下课时间"] = hand.endsAt - 30 * MINUTE;
    await api.onFeishuChange([rid]);
    for (const k of [...snap.data.keys()]) snap.data.delete(k);
  })();
  return { call, ready, api, store, feishu, now };
}
