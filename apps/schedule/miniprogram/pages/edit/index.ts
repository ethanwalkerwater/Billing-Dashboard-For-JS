import type { Conflict } from "../../../src/domain/conflict";
import { findConflicts } from "../../../src/domain/conflict";
import { buildEntry, conflictText, formOf, lastPrice, missingIn } from "../../../src/domain/staff";
import type { EntryForm } from "../../../src/domain/staff";
import { DAY, HOUR, WEEKDAYS, at, clock, dateKey, dayLabel, toMinutes, fromMinutes, weekday } from "../../../src/domain/time";
import { CANCEL_TIERS, FAMILIES, KINDS, PLACES, familyOf } from "../../../src/domain/types";
import type { Change, Entry, EntryInput, Family, Kind, Person } from "../../../src/domain/types";
import { app, bar, call, held, months, now, people, requestId, tap } from "../../lib";

const FAMS = Object.keys(FAMILIES) as Family[];
const FIRST: Record<Family, Kind> = { lesson: "one", meeting: "team", block: "block" };
const REPEAT = [1, 2, 4, 8, 12], NORMAL = "正常上课";

Page({
  data: { bar: { safe: 0 }, still: "", isNew: true, locked: false, past: false, busy: false, sure: false, f: {}, fam: "lesson", famAt: 0, families: FAMS.map((id) => ({ id, t: FAMILIES[id] })), kinds: [], subjects: [], who: {}, hasKids: true, day: "", dayText: "", a: "", b: "", len: "", places: PLACES, repeats: REPEAT.map((n) => (n === 1 ? "只这一次" : `每周一次，共 ${n} 次`)), rep: 0, seats: [], tiers: [NORMAL, ...CANCEL_TIERS], bad: [], stop: false, missing: "" },
  async onLoad() {
    const { entry, seed = {} } = app().hand ?? {}, t = now();
    app().hand = null;
    this.entry = entry as Entry | undefined;
    const start = seed.startsAt ?? t;
    this.f = (entry ? formOf(entry) : { kind: "one", title: "", teachers: seed.teachers ?? [], students: seed.students ?? [], startsAt: start, endsAt: seed.endsAt ?? start + 2 * HOUR, place: PLACES[0], info: "", prices: {}, cancels: {} }) as EntryForm;
    this.first = JSON.stringify(this.f);
    this.setData({ bar: bar(), still: app().motion ? "" : "still", isNew: !entry, locked: app().me.phase < 3, past: !!entry && entry.startsAt < t });
    this.people = await people();
    this.draw();
    await this.near();
  },
  /** 查撞课要用前后的课，改了日期就补读那个月 */
  async near() { const f = this.f as EntryForm; try { await months<Entry>(f.startsAt - 35 * DAY, f.endsAt + DAY, false); this.draw(); } catch (e: any) { this.say(e.message, true); } },
  say(text: string, bad = false) { this.selectComponent("#snack").show({ text, bad }); },
  set(p: Partial<EntryForm>) { this.f = { ...this.f, ...p }; this.setData({ sure: false }); this.draw(); },

  /** 新加的学生带上他上次同一科的单价；手动改过的不动 */
  priced(): EntryForm { const f = this.f as EntryForm; return { ...f, prices: Object.fromEntries(f.students.map((s) => [s, f.prices[s] ?? lastPrice(held<Entry>(), s, f.title, f.startsAt)])) }; },
  draw() {
    const f = this.priced() as EntryForm, all = this.people as Person[], name = (id: string) => all.find((p) => p.id === id)?.name ?? id, fam = familyOf(f.kind);
    const missing = missingIn(f);
    const list: EntryInput[] = this.list();
    const bad: Conflict[] = missing ? [] : list.flatMap((x) => findConflicts({ ...x, id: this.entry?.id }, held<Entry>()));
    const min = Math.round((f.endsAt - f.startsAt) / 60000);
    const free = !missing && (f.kind === "one" || f.kind === "group") ? f.students.filter((s) => !f.prices[s] && !f.cancels[s]) : [];
    const notes = [...bad.map((c) => conflictText(c, name)), ...(free.length ? [`${free.map(name).join("、")}没有单价`] : [])];
    this.bad = notes;
    this.setData({
      f, fam, famAt: FAMS.indexOf(fam), kinds: (Object.keys(KINDS) as Kind[]).filter((k) => KINDS[k].family === fam).map((id) => ({ id, t: KINDS[id].label })),
      subjects: fam === "lesson" ? [...new Set(all.filter((p) => p.role === "teacher" && f.teachers.includes(p.id)).flatMap((p) => p.subjects ?? []))].slice(0, 8) : [],
      who: { t: f.teachers.map(name).join("、"), s: f.students.map(name).join("、") }, hasKids: fam !== "meeting" || f.kind === "parent" || f.kind === "consult",
      day: dateKey(f.startsAt), dayText: `${dayLabel(f.startsAt)} ${WEEKDAYS[weekday(f.startsAt)]}`, a: clock(f.startsAt), b: clock(f.endsAt), len: min > 0 ? (min % 60 ? `${min} 分钟` : `${min / 60} 小时`) : "",
      seats: fam === "lesson" ? f.students.map((id) => ({ id, name: name(id), price: f.prices[id] ?? "", cancel: f.cancels[id] ?? "", at: (CANCEL_TIERS as readonly string[]).indexOf(f.cancels[id] ?? "") + 1 })) : [],
      bad: notes.slice(0, 3).concat(notes.length > 3 ? [`还有 ${notes.length - 3} 处`] : []), stop: bad.some((c) => c.level === "stop"), missing,
    });
  },
  list(): EntryInput[] {
    const one = buildEntry(this.priced(), this.entry, this.people), n = this.entry ? 1 : REPEAT[this.data.rep];
    return Array.from({ length: n }, (_, i) => ({ ...one, startsAt: one.startsAt + i * 7 * DAY, endsAt: one.endsAt + i * 7 * DAY, seats: i ? one.seats.map((s) => ({ ...s, rid: null })) : one.seats }));
  },
  family(e: any) { tap(); this.set({ kind: FIRST[e.currentTarget.dataset.f as Family] }); },
  kind(e: any) { tap(); this.set({ kind: e.currentTarget.dataset.k }); },
  title(e: any) { this.set({ title: e.detail.value }); },
  subject(e: any) { tap(); this.set({ title: e.currentTarget.dataset.t }); },
  place(e: any) { tap(); this.set({ place: e.currentTarget.dataset.p }); },
  info(e: any) { this.f = { ...this.f, info: e.detail.value }; },
  pick(e: any) {
    if (this.data.locked) return;
    const role = e.currentTarget.dataset.r, key = role === "teacher" ? "teachers" : "students";
    app().hand = { mode: "many", role, value: this.f[key], back: (v: string[]) => this.set({ [key]: v }) };
    wx.navigateTo({ url: "/pages/pick/index" });
  },
  date(e: any) { const f = this.f as EntryForm, s = at(e.detail.value, clock(f.startsAt)); this.set({ startsAt: s, endsAt: s + f.endsAt - f.startsAt }); void this.near(); },
  time(e: any) {
    const f = this.f as EntryForm, day = dateKey(f.startsAt), m = Math.round(toMinutes(e.detail.value) / 5) * 5, t = at(day, fromMinutes(Math.min(m, 1435)));
    if (e.currentTarget.dataset.k === "a") this.set({ startsAt: t, endsAt: Math.min(t + f.endsAt - f.startsAt, at(day, "23:45")) }); else this.set({ endsAt: t });
  },
  async repeat(e: any) {
    this.setData({ rep: Number(e.detail.value), sure: false });
    try { for (let i = 0; i < REPEAT[this.data.rep]; i += 4) await months<Entry>(this.f.startsAt + i * 7 * DAY, this.f.startsAt + (i + 4) * 7 * DAY, false); } catch (x: any) { this.say(x.message, true); }
    this.draw();
  },
  price(e: any) { this.f = { ...this.f, prices: { ...this.f.prices, [e.currentTarget.dataset.id]: String(e.detail.value).replace(/[^\d.]/g, "") } }; this.draw(); },
  cancel(e: any) { const v = Number(e.detail.value); this.set({ cancels: { ...this.f.cancels, [e.currentTarget.dataset.id]: v ? CANCEL_TIERS[v - 1] : "" } }); },

  async write(changes: Change[], done: string) {
    this.setData({ busy: true });
    try {
      const r = await call<{ logs: string[]; closed?: string[] }>("POST", "/changes", { changes, via: "manual", requestId: requestId(), allowWarn: true });
      tap("medium"); app().hand = { done: r.closed?.length ? `${done}，对应的申请也办结了` : done, logs: r.logs, undo: { requests: r.closed ?? [] } }; wx.navigateBack();
    } catch (e: any) { this.say(e.message, true); if (e.stale) { await months<Entry>(this.f.startsAt - DAY, this.f.endsAt + DAY); this.draw(); } }
    this.setData({ busy: false });
  },
  save() {
    if (this.bad.length && !this.data.sure) { this.setData({ sure: true }); return; }
    const e = this.entry as Entry | undefined, list = this.list();
    void this.write(e ? [{ op: "update", id: e.id, rev: e.rev, entry: { ...list[0], id: e.id } }] : list.map((entry: EntryInput) => ({ op: "create", entry })), e ? "已保存" : list.length > 1 ? `已新建 ${list.length} 节` : "已新建");
  },
  remove() { const e = this.entry as Entry; wx.showModal({ title: "删除这个日程？", content: "删掉的可以马上撤回，关掉提示后要到网页「飞书同步」里找", confirmText: "删除", confirmColor: "#c2410c", success: (r: any) => { if (r.confirm) void this.write([{ op: "remove", id: e.id, rev: e.rev }], "已删除"); } }); },
  leave() {
    if (JSON.stringify(this.f) === this.first || this.data.locked) { wx.navigateBack(); return; }
    wx.showModal({ title: "改动还没保存", confirmText: "不要了", cancelText: "接着改", success: (r: any) => { if (r.confirm) wx.navigateBack(); } });
  },
});
