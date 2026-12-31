import { KINDS, familyOf, teachersOf } from "./types";
import type { Entry, EntryInput, Kind, Seat } from "./types";

/** 飞书课表里我们会读、也能写的列；其余是公式、按钮或自动化的结果，不碰 */
export const FIELDS = ["课程类型", "老师", "老师-日历", "学生", "上课时间", "下课时间", "上课地点", "课程单价", "授课类型", "临时取消", "价格优惠", "会议信息", "时差"];

export interface FeishuRow { record_id: string; fields: Record<string, unknown> }

/** 飞书一行，字段已读成普通值 */
export interface Row extends Seat { rid: string; startsAt: number; endsAt: number; place: string }

const text = (v: unknown): string => {
  if (v == null) return "";
  if (Array.isArray(v)) return v.map(text).join("");
  if (typeof v === "object") return text((v as { text?: unknown }).text ?? (v as { name?: unknown }).name);
  return String(v).trim();
};
const list = (v: unknown): string[] => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]).map(text).filter(Boolean);
/** 关联字段三种形状：search 接口 {link_record_ids}，list 接口 [{record_ids}]，写入时是 id 数组 */
const links = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.flatMap((x) => (typeof x === "string" ? [x] : (x as { record_ids?: string[] })?.record_ids ?? []));
  return (v as { link_record_ids?: string[] } | null)?.link_record_ids ?? [];
};
const num = (v: unknown): number | null => (text(v) === "" || Number.isNaN(Number(text(v))) ? null : Number(text(v)));

/** 没有上下课时间、或下课早于上课的行进不了课表，返回 null，由对账页列出来 */
export function readRow(r: FeishuRow): Row | null {
  const f = r.fields;
  const startsAt = num(f["上课时间"]);
  const endsAt = num(f["下课时间"]);
  if (startsAt === null || endsAt === null || endsAt <= startsAt) return null;
  const person = (Array.isArray(f["老师-日历"]) ? f["老师-日历"][0] : f["老师-日历"]) as { id?: string } | undefined;
  return {
    rid: r.record_id, startsAt, endsAt, place: text(f["上课地点"]),
    teachers: list(f["老师"]), students: links(f["学生"]), types: list(f["课程类型"]), method: text(f["授课类型"]),
    price: text(f["课程单价"]), cancel: text(f["临时取消"]), promo: text(f["价格优惠"]), info: text(f["会议信息"]),
    tz: num(f["时差"]), calendar: person?.id ?? "",
  };
}

/** 一个席位写回飞书的字段。空值写 null，才能把原来的内容清掉 */
export function writeRow(e: Pick<Entry, "startsAt" | "endsAt" | "place">, s: Seat): Record<string, unknown> {
  return {
    "课程类型": s.types, "老师": s.teachers, "老师-日历": s.calendar ? [{ id: s.calendar }] : null, "学生": s.students,
    "上课时间": e.startsAt, "下课时间": e.endsAt, "上课地点": e.place || null, "课程单价": s.price || null, "授课类型": s.method || null,
    "临时取消": s.cancel || null, "价格优惠": s.promo || null, "会议信息": s.info || null, "时差": s.tz,
  };
}

/**
 * 课表 → 飞书查询接口的行，给还在读飞书的 9 个下游用：列名、形状和飞书 search 返回的一样，它们的解析代码不用改。
 * 两列是照公式算的：「课程时长」和「老师课程ID」（15:30-16:30｜张浩然｜IG数学｜1v1）。
 * 「课程总价格」不给：算钱只认 packages/billing-core。
 */
export function feedRows(entries: Entry[], name: (student: string) => string): FeishuRow[] {
  const rich = (t: string) => [{ text: t, type: "text" }], hm = (ms: number) => new Date(ms + 8 * 3600e3).toISOString().slice(11, 16);
  return entries.flatMap((e) => e.seats.map((s, i): FeishuRow => {
    const all: Record<string, unknown> = {
      "课程类型": s.types.length ? s.types : null, "老师": s.teachers.length ? s.teachers : null, "老师-日历": s.calendar ? [{ id: s.calendar }] : null, "学生": { link_record_ids: s.students },
      "上课时间": e.startsAt, "下课时间": e.endsAt, "上课地点": e.place || null, "课程单价": s.price ? rich(s.price) : null, "授课类型": s.method || null,
      "临时取消": s.cancel || null, "价格优惠": s.promo || null, "会议信息": s.info ? rich(s.info) : null, "时差": s.tz, "课程时长": (e.endsAt - e.startsAt) / 3600e3,
      "老师课程ID": [`${hm(e.startsAt)}-${hm(e.endsAt)}`, s.students.map(name).join("、"), s.types.join("、"), s.method].filter((x, k) => x || k === 1).join("｜"),
    };
    // 飞书空着的列不返回
    return { record_id: s.rid ?? `${e.id}_${i}`, fields: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null)) };
  }));
}

const METHOD_KIND: Record<string, Kind> = {
  晚托班: "evening", 班课: "group", "1v2班课": "group", "1v3班课": "group", JCCO化学竞赛班: "group",
  刷题班: "drill", 作业: "drill", 自习: "drill", 助教: "drill", 模考: "exam", 学生模测: "exam", 入职测试: "exam", 学生规划: "consult",
};

/** 516 个「课程类型」归成十类。原文留在 types 里，这里只决定怎么显示和怎么查冲突 */
export function classify(r: Pick<Seat, "types" | "method" | "students">): Kind {
  const t = r.types.join(" ");
  if (t.includes("晚托班")) return "evening";
  if (r.students.length === 0) {
    if (/空出|请假|休息|假期/.test(t)) return "block";
    if (/家长|妈妈|爸爸/.test(t)) return "parent";
    if (/例会|培训|教研|会议|申导会|对接会/.test(t) || r.method === "其他会议") return "team";
    if (/咨询|到访|面试|规划|入职/.test(t)) return "consult";
    if (/考试|模考|测试/.test(t)) return "exam";
    if (METHOD_KIND[r.method]) return METHOD_KIND[r.method];
    return "block";
  }
  if (/家长会|家长到访/.test(t)) return "parent";
  if (/请假|空出|休息|假期/.test(t)) return "block";
  if (/咨询|到访|申请|规划/.test(t)) return "consult";
  if (/会议/.test(t)) return "parent";
  if (METHOD_KIND[r.method]) return METHOD_KIND[r.method];
  if (/刷题|自习|作业/.test(t)) return "drill";
  if (/模考|模拟考|考试|测试/.test(t)) return "exam";
  return "one";
}

/** 哪些行是同一件事。班课、刷题、晚托：同老师同时间同地点；没写老师的看同名；例会：同名同时间；其余一行一件 */
function groupKey(r: Row, kind: Kind): string {
  const when = `${r.startsAt}|${r.endsAt}|${r.place}`;
  if (kind === "group" || kind === "drill" || kind === "evening" || kind === "exam") {
    return !r.students.length ? r.rid : `${kind}|${when}|${r.teachers.length ? [...r.teachers].sort().join("/") : `无老师|${r.types.join("/")}`}`;
  }
  if (kind === "team") return `team|${when}|${r.types.join("/")}|${r.info}`;
  if (kind === "parent" || kind === "consult") return `${kind}|${when}|${r.types.join("/")}|${[...r.students].sort().join("/")}|${r.info}`;
  return r.rid;
}

const seatOf = ({ startsAt: _s, endsAt: _e, place: _p, ...seat }: Row): Seat => seat;

/**
 * 把飞书的行拼成日程。existing：已有日程，行还在原来那件事里就沿用它的 id 和 rev，
 * 这样飞书里改了时间，日程还是同一件，请假单和操作记录不断。
 */
export function assemble(rows: Row[], existing: Entry[] = []): Entry[] {
  const ownerOf = new Map<string, Entry>();
  for (const e of existing) for (const s of e.seats) if (s.rid) ownerOf.set(s.rid, e);
  const groups = new Map<string, { kind: Kind; rows: Row[] }>();
  for (const r of [...rows].sort((a, b) => a.startsAt - b.startsAt || a.rid.localeCompare(b.rid))) {
    const kind = classify(r);
    const key = groupKey(r, kind);
    const g = groups.get(key);
    if (g) g.rows.push(r); else groups.set(key, { kind, rows: [r] });
  }
  const used = new Set<string>();
  const out: Entry[] = [];
  for (const { kind, rows: rs } of groups.values()) {
    const owner = rs.map((r) => ownerOf.get(r.rid)).find((e) => e && !used.has(e.id));
    let id = owner?.id ?? `e_${rs[0].rid}`;
    // 原来一件事拆成两件时，另一件要换新编号，不能和被沿用的撞上
    while (used.has(id) || (!owner && existing.some((e) => e.id === id))) id += "x";
    used.add(id);
    const seats = rs.map(seatOf);
    const k: Kind = kind === "team" && teachersOf({ seats }).length === 2 ? "duo" : kind;
    const next = { id, kind: k, title: titleOf(k, seats), startsAt: rs[0].startsAt, endsAt: rs[0].endsAt, place: rs[0].place, seats, seriesId: owner?.seriesId ?? null };
    out.push({ ...next, rev: owner ? owner.rev + (sameEntry(owner, next) ? 0 : 1) : 1 });
  }
  return out;
}

export function titleOf(kind: Kind, seats: Seat[]): string {
  const types = [...new Set(seats.flatMap((s) => s.types))];
  return types.join("、") || KINDS[kind].label;
}

const seatKey = (s: Seat) => JSON.stringify([s.rid, s.teachers, s.students, s.types, s.method, s.price, s.cancel, s.promo, s.info, s.tz, s.calendar]);
/** 内容是否一样（不看 id 和 rev） */
export function sameEntry(a: Omit<EntryInput, "id">, b: Omit<EntryInput, "id">): boolean {
  return a.kind === b.kind && a.title === b.title && a.startsAt === b.startsAt && a.endsAt === b.endsAt && a.place === b.place
    && a.seats.length === b.seats.length && [...a.seats].map(seatKey).sort().join() === [...b.seats].map(seatKey).sort().join();
}

/**
 * 新建日程时排好席位：课程一个学生一行（几位老师合上写在同一行），会议一位老师一行（老师日历才各自收得到）。
 */
export function makeSeats(kind: Kind, input: { teachers: string[]; students: string[]; types: string[]; method: string; price?: string; info?: string; calendarOf?: (t: string) => string }): Seat[] {
  const base = { rid: null, types: input.types, method: input.method, price: input.price ?? "", cancel: "", promo: "", info: input.info ?? "", tz: null };
  const cal = (t?: string) => (t && input.calendarOf?.(t)) || "";
  if (familyOf(kind) === "lesson" && input.students.length) {
    return input.students.map((s) => ({ ...base, teachers: input.teachers, students: [s], calendar: cal(input.teachers[0]) }));
  }
  if (input.teachers.length) return input.teachers.map((t) => ({ ...base, teachers: [t], students: input.students, calendar: cal(t) }));
  return [{ ...base, teachers: [], students: input.students, calendar: "" }];
}
/** 改人时沿用原来的飞书行：同一个学生（会议是同一位老师）还是那一行，单价、优惠、时差都留着；换人就把空出来的行让给新的人 */
export function reseat(was: Seat[], fresh: Seat[], byStudent: boolean): Seat[] {
  const key = (s: Seat) => (byStudent ? s.students : s.teachers).join();
  const left = [...was];
  const take = (f: (s: Seat) => boolean) => { const i = left.findIndex(f); return i < 0 ? undefined : left.splice(i, 1)[0]; };
  const same = fresh.map((s) => take((o) => key(o) === key(s)));
  return fresh.map((s, i): Seat => {
    const o = same[i];
    if (!o) return { ...s, rid: left.shift()?.rid ?? null };
    const teachers = new Set(byStudent ? was.flatMap((x) => x.teachers) : o.teachers);
    const kept = teachers.size === s.teachers.length && s.teachers.every((t) => teachers.has(t));
    return { ...o, types: s.types, method: s.method, info: s.info, students: s.students, ...(kept ? {} : { teachers: s.teachers, calendar: s.calendar }) };
  });
}
/** 新建时「授课类型」写什么，沿用飞书已有的选项 */
export function methodFor(kind: Kind, studentCount: number): string {
  if (kind === "one") return "1v1";
  if (kind === "group") return studentCount === 2 ? "1v2班课" : studentCount === 3 ? "1v3班课" : "班课";
  return { drill: "刷题班", evening: "晚托班", exam: "模考", team: "其他会议", duo: "其他会议", parent: "", consult: "", block: "" }[kind];
}

export type RowDiff = { rid: string; kind: "missing" | "extra" | "different"; fields: string[]; startsAt: number };
/** 并行期逐行对账：飞书每一行，和新库该席位写出来的样子比 */
export function reconcile(rows: Row[], entries: Entry[]): RowDiff[] {
  const ours = new Map<string, { e: Entry; s: Seat }>();
  for (const e of entries) for (const s of e.seats) if (s.rid) ours.set(s.rid, { e, s });
  const out: RowDiff[] = [];
  for (const r of rows) {
    const mine = ours.get(r.rid);
    ours.delete(r.rid);
    if (!mine) { out.push({ rid: r.rid, kind: "missing", fields: [], startsAt: r.startsAt }); continue; }
    const a = writeRow(r, r), b = writeRow(mine.e, mine.s);
    const fields = Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    if (fields.length) out.push({ rid: r.rid, kind: "different", fields, startsAt: r.startsAt });
  }
  for (const [rid, { e }] of ours) out.push({ rid, kind: "extra", fields: [], startsAt: e.startsAt });
  return out;
}

/** 席位还原成飞书行，局部同步时和新读到的行一起重新拼 */
export const rowsOf = (e: Entry): Row[] => e.seats.filter((s) => s.rid).map((s) => ({ ...s, rid: s.rid!, startsAt: e.startsAt, endsAt: e.endsAt, place: e.place }));
