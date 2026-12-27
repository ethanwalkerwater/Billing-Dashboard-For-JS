import { matches } from "../../../src/domain/pinyin";
import type { Person } from "../../../src/domain/types";
import { app, bar, people, tap } from "../../lib";

/** 选人：找一个人看课表（选了就回），或给日程选几位老师、学生 */
Page({
  data: { bar: {}, still: "", title: "找人", q: "", list: [], chosen: [], multi: false, all: false },
  async onLoad() {
    const h = app().hand ?? {};
    app().hand = null;
    this.back = h.back; this.value = [...(h.value ?? [])];
    this.setData({ bar: bar(), still: app().motion ? "" : "still", multi: h.mode === "many", all: h.mode === "many" && h.role === "teacher", title: h.role === "teacher" ? "选老师" : h.role === "student" ? "选学生" : "找人" });
    this.all = (await people()).filter((p) => p.active && (!h.role || p.role === h.role));
    this.draw();
  },
  draw() {
    const k = this.data.q.trim().toLowerCase(), all = this.all as Person[], sub = (p: Person) => (p.role === "teacher" ? p.subjects?.slice(0, 2).join("、") : p.code) ?? "";
    this.setData({ list: all.filter((p) => matches(`${p.name}${p.code ?? ""}${p.subjects?.join("") ?? ""}`, k)).slice(0, 80).map((p) => ({ id: p.id, name: p.name, sub: sub(p), on: this.value.includes(p.id) })), chosen: this.value.map((id: string) => ({ id, name: all.find((p) => p.id === id)?.name ?? id })) });
  },
  type(e: any) { this.setData({ q: e.detail.value }); this.draw(); },
  clear() { this.setData({ q: "" }); this.draw(); },
  toggle(e: any) {
    const id = e.currentTarget.dataset.id;
    tap();
    if (this.back && !this.data.multi) { this.back([id]); wx.navigateBack(); return; }
    if (!this.data.multi) { app().hand = { person: this.all.find((p: Person) => p.id === id) }; wx.navigateBack(); return; }
    this.value = this.value.includes(id) ? this.value.filter((x: string) => x !== id) : [...this.value, id];
    if (this.data.q) this.setData({ q: "" });
    this.draw();
  },
  everyone() { tap(); const all = (this.all as Person[]).map((p) => p.id); this.value = this.value.length === all.length ? [] : all; this.draw(); },
  ok() { this.back?.(this.value); wx.navigateBack(); },
  leave() { wx.navigateBack(); },
});
