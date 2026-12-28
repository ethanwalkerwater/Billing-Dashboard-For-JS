import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// main.js 一加载就连接口，这里取月报那一段真实代码，只把接口和重画换成桩
const src = readFileSync(new URL("../src/workbench/main.js", import.meta.url), "utf8");
const from = src.indexOf("const monthlyOf ="), to = src.indexOf("function months()");
assert.ok(from > 0 && to > from, "月报代码段挪位置了，改这里的切法");

async function open(monthly: object[], reply: () => object) {
  let calls = 0;
  const DETAIL = { s1: { monthly } };
  const st = { page: "profile", sid: "s1", tab: "months" };
  const d = { xs: [{ id: "recA" }, { id: "recB" }] };
  const send = async () => { if (++calls >= 50) st.tab = "stop"; return reply(); };
  let m: any;
  const render = () => { if (m.needMonthly("s1", "数学", "2026-11", d) && !m.monthlyOf("s1", "数学", "2026-11")?.error) m.genMonthly("s1", "数学", "2026-11"); };
  m = new Function("DETAIL", "NOW", "hasRep", "st", "send", "toast", "render", `${src.slice(from, to)}; return { monthlyOf, needMonthly, genMonthly };`)(DETAIL, "2026-12", () => true, st, send, () => {}, render);
  render();
  await new Promise((r) => setTimeout(r, 30));
  const auto = calls;
  m.genMonthly("s1", "数学", "2026-11", true); // 老师点「按最新报告重新生成」不受限制
  await new Promise((r) => setTimeout(r, 30));
  return { auto, forced: calls - auto, row: m.monthlyOf("s1", "数学", "2026-11") };
}
const old = { basis: "recA", editedBy: null, rep: { sum: "旧" }, updatedAt: 1 };

test("月报依据对不上时只自动请求一次，不会无限循环", async () => {
  const r = await open([{ ...old, course: "数学", month: "2026-11" }], () => old);
  assert.deepEqual([r.auto, r.forced], [1, 1]);
  assert.equal(r.row.rep.sum, "旧"); // 换上的行还认得出是哪门课哪个月
});
test("云端已有、页面还不知道的月报，请求一次就显示", async () => {
  const r = await open([], () => old);
  assert.equal(r.auto, 1);
  assert.equal(r.row.rep.sum, "旧");
});
test("已有月报、重新生成失败时也只请求一次", async () => {
  const r = await open([{ ...old, course: "数学", month: "2026-11" }], () => { throw new Error("模型超时"); });
  assert.equal(r.auto, 1);
});
