// 打开速度和本机快照：本机 Chrome + 假接口，不用真实账号。先 npm run build:report，再 node tests/speed-web.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright-core";

const dist = new URL("../dist-report/", import.meta.url);
const DELAY = 900;
const now = Date.now();
const month = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 7);
const NOW = month(now), PREV = month(Date.parse(`${NOW}-01T00:00:00+08:00`) - 86400e3), OLDER = month(Date.parse(`${PREV}-01T00:00:00+08:00`) - 86400e3);
const at = Date.parse(`${NOW}-01T10:00:00+08:00`);
const enc = (rows) => ({ dict: ["recS1", "recS2", "数学", "示例老师", "A1", "面授课", "", "英语"], rows });
const row = (id, ms, stu = 0, course = 2) => [id, Math.round(ms / 60e3), 60, [stu], course, 3, 4, 5, 6, 0, ""];
const student = (id, name, stage = "在读") => ({ id, name, school: "", grade: "", stage, persona: {}, goals: { aim: "", rows: [] }, handover: {} });
let version = "", htmlDelay = 0, calls = [], delay = DELAY, reply401 = false, fail = false;
const cloud = {
  marks: {}, todos: [], lessons: [row("recL1", at), row("recL2", at, 1, 7)], names: { recS1: "甲同学", recS2: "乙同学" },
  detail: { _id: "recA1", student: "甲同学", course: "数学", kind: "lesson", teacherName: "示例老师", startAt: at, endAt: at + 3600e3, stage: "done", attempts: 0, promptVersion: 1, stats: null, transcript: "老师：你好\n学生：好", summary: "第一版总结", mins: 60, fileName: "x", reportUrl: null, recStart: at },
};
const boot = (viewing) => ({
  me: viewing ? { name: "示例管理员", role: "teacher", scheduleName: viewing, viewing } : { name: "示例管理员", role: "admin", scheduleName: "", viewing: null },
  now: Date.now(), months: [PREV, NOW], syncedAt: now, stale: false, fields: [{ id: "mark", name: "标记", type: "select", options: [["重点关注", "bad"], ["正常", "good"]] }],
  lessons: enc(cloud.lessons), students: Object.fromEntries(Object.entries(cloud.names).map(([id, n]) => [id, student(id, n)])), list: viewing ? ["recS1"] : Object.keys(cloud.names),
  vals: structuredClone(cloud.marks), todos: [], grades: [], staff: [], teachers: ["示例老师"],
});
const lessonRow = () => { const { transcript, summary, ...r } = cloud.detail; return r; };
async function api(method, path, query, headers, body) {
  if (reply401) return [401, { message: "登录已失效" }];
  if (fail) return [500, { message: "云端开小差" }];
  if (path === "/wb/boot") return [200, boot(decodeURIComponent(headers["x-view-as-teacher"] ?? ""))];
  if (path === "/wb/lessons") return [200, { lessons: enc([row("recOld", Date.parse(`${query.get("month")}-15T10:00:00+08:00`))]), students: {} }];
  if (path === "/wb/marks") { for (const i of body.items) ((cloud.marks[body.month] ||= {})[`${i.student}~${i.course}`] ||= {})[i.field] = i.value; return [200, {}]; }
  if (path === "/wb/monthly") return [200, { rep: { sum: "月报", good: [], weak: [], adv: "" }, basis: "", updatedAt: now }];
  if (path.startsWith("/wb/students/")) return [200, { reps: {}, monthly: [], miles: [], sugg: [], marks: [], lessons: enc(cloud.lessons.filter((r) => r[3][0] === (path.endsWith("recS1") ? 0 : 1))), students: {} }];
  if (path === "/admin/boot") return [200, { me: { name: "示例管理员", role: "admin", openId: "ou_admin000" }, people: [{ teacherName: "示例老师", student: "甲同学", teacherOpenId: "ou_teacher0" }], lessons: query.get("lessons") ? [lessonRow()] : null }];
  if (path === "/admin/lessons") return [200, { lessons: [lessonRow()] }];
  if (path === "/admin/lessons/recA1") return [200, { ...cloud.detail, audioUrl: `/audio?sign=${Math.random()}` }];
  if (path.endsWith("/summary")) { cloud.detail.editedSummary = body.text; return [200, {}]; }
  return [404, { message: path }];
}
const TYPES = { html: "text/html; charset=utf-8", js: "text/javascript", css: "text/css", png: "image/png" };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body = ""; for await (const c of req) body += c;
  if (url.pathname.startsWith("/classroom-api")) {
    const path = url.pathname.slice("/classroom-api".length);
    calls.push(`${req.method} ${path}`);
    const wait = delay;
    const [status, out] = await api(req.method, decodeURIComponent(path), url.searchParams, req.headers, body && JSON.parse(body));
    await new Promise((r) => setTimeout(r, wait));
    return res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
  }
  let path = url.pathname.replace(/\/$|^\/work$/, "/index.html").replace(/^\/index.html$/, "/work/index.html"), work = path === "/work/index.html";
  path = work ? "workbench/index.html" : path === "/work/sw.js" ? "sw.js" : path.replace("/classroom/", "");
  try {
    let file = await readFile(new URL(path, dist));
    if (path.endsWith(".html")) await new Promise((r) => setTimeout(r, htmlDelay));
    if (path.endsWith(".html")) file = String(file).replaceAll(work ? "../assets/" : "\0", "/classroom/assets/").replace("</head>", `${version}</head>`);
    res.writeHead(200, { "content-type": TYPES[path.split(".").pop()] ?? "application/octet-stream" }).end(file);
  } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const root = `http://localhost:${server.address().port}`;
const browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" });
const errors = [];
const idle = (page) => page.waitForFunction(() => !document.documentElement.hasAttribute("data-updating"));
const apiCalls = () => calls.splice(0).filter((c) => !c.includes("/wb/monthly"));
async function fresh() {
  const context = await browser.newContext({ timezoneId: "Asia/Shanghai" });
  await context.addInitScript(() => { if (!sessionStorage.seeded) { sessionStorage.seeded = 1; localStorage.setItem("classroom-admin-token", "tok"); } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.stack));
  return page;
}
const caches = (page) => page.evaluate(async () => (await window.caches.keys()).filter((k) => k.startsWith("classroom-data-")));
const timed = async (label, run) => { const t = performance.now(); await run(); const ms = Math.round(performance.now() - t); console.log(`${label}：${ms} ms`); return ms; };
try {
  // ---------- 工作台 ----------
  let page = await fresh();
  const s1 = page.locator("tr", { hasText: "甲同学" });
  await timed("工作台第一次打开", async () => { await page.goto(`${root}/work`); await page.waitForURL("**/work/"); await s1.waitFor(); });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async () => Boolean(await (await caches.open("classroom-pages")).match("/work/")));
  assert.deepEqual([...new Set(apiCalls())], ["GET /wb/boot"]);

  const again = await timed("工作台再次打开", async () => { await page.reload(); await s1.waitFor(); });
  assert.ok(again < DELAY, "再次打开应该不等接口");
  // 新数据到之前：搜索框打的字和光标留着；翻到更早的月份，换上新数据后不会变空
  cloud.names.recS1 = "甲同学新";
  await page.reload(); await s1.waitFor();
  await page.fill("#q", "甲同");
  await page.locator("b", { hasText: "甲同学新" }).waitFor();
  assert.deepEqual(await page.evaluate(() => [document.activeElement.id, document.activeElement.value, document.activeElement.selectionStart]), ["q", "甲同", 2]);
  assert.deepEqual(apiCalls(), ["GET /wb/boot", "GET /wb/boot"]);

  // 旧内容上翻月份
  cloud.names.recS1 = "甲同学";
  await page.reload(); await s1.waitFor();
  await page.click('[data-go="schedule"]');
  await page.click('[data-cmonth="-1"]'); await page.click('[data-cmonth="-1"]');
  await idle(page);
  await page.locator('[data-lid="recOld"]').waitFor();
  await page.waitForTimeout(DELAY + 200);
  assert.equal(await page.locator('[data-lid="recOld"]').count(), 1, `${OLDER} 的课换上新数据后还在`);

  // 取新数据的路上改了标记：不被改之前读的那份盖回去；下次打开第一眼就是改过的
  await page.reload(); await s1.waitFor(); calls = [];
  const mark = s1.locator("select[data-fv]");
  await mark.selectOption("重点关注");
  await idle(page);
  assert.equal(await mark.inputValue(), "重点关注");
  await page.waitForTimeout(500);
  await page.reload(); await s1.waitFor();
  assert.equal(await mark.inputValue(), "重点关注");
  assert.ok(await page.evaluate(() => document.documentElement.hasAttribute("data-updating")), "这时还没等到云端");
  await idle(page);

  // 学生档案：第二次打开先看上次的；课表上删掉的课换上新数据后消失
  await s1.locator("a.who").click(); await page.locator(".ptabs").waitFor();
  await page.click('[data-ptab="lessons"]'); await page.locator("#main", { hasText: "10:00" }).waitFor();
  await page.waitForTimeout(100); apiCalls();
  cloud.lessons = [row("recL3", at + 3600e3), cloud.lessons[1]];
  await page.reload(); await s1.locator("a.who").click(); await page.click('[data-ptab="lessons"]');
  await page.locator("#main", { hasText: "11:00" }).waitFor();
  await page.waitForTimeout(DELAY + 200);
  assert.equal(await page.locator("#main", { hasText: "10:00" }).count(), 0);
  assert.deepEqual(apiCalls().sort(), ["GET /wb/boot", "GET /wb/students/recS1"]); // 和以前一样多，不多问

  // 切到老师视角：先切走的那份晚到也不会盖上来
  await page.reload(); await s1.waitFor();
  delay = 300;
  await page.click("[data-acct]"); await page.click("[data-pickview]"); await page.click('[data-viewas="示例老师"]');
  await page.locator("#acct", { hasText: "以老师身份查看" }).waitFor();
  await page.waitForTimeout(DELAY + 300);
  assert.equal(await page.locator("#acct", { hasText: "以老师身份查看" }).count(), 1);
  await page.click("[data-acct]"); await page.click('#acctMenu [data-viewas=""]');
  await page.locator("#acct", { hasText: "管理员" }).waitFor();
  delay = DELAY;

  // 云端没连上：留着上次的内容并说明
  await idle(page); fail = true;
  await page.reload(); await s1.waitFor(); await page.locator(".toast", { hasText: "显示的是上次的内容" }).waitFor(); fail = false;

  // 退出就清
  assert.equal((await caches(page)).length, 1);
  await page.click("[data-acct]"); await page.click("[data-logout]");
  await page.waitForFunction(async () => !(await window.caches.keys()).some((k) => k.startsWith("classroom-data-")));

  // ---------- 录课后台 ----------
  page = await fresh(); calls = [];
  const line = page.locator("#rows tr", { hasText: "甲同学" });
  await timed("后台第一次打开", async () => { await page.goto(`${root}/classroom/`); await line.waitFor(); }); // 顺带验 /classroom/ 跳转
  assert.deepEqual(apiCalls(), ["GET /admin/boot"]);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async () => Boolean(await (await caches.open("classroom-pages")).match("/classroom/admin/")));
  assert.ok(await timed("后台再次打开", async () => { await page.reload(); await line.waitFor(); }) < DELAY);
  await idle(page);
  await timed("课程第一次点开", async () => { await line.click(); await page.locator("#audio[src]").waitFor(); });
  await page.click(".crumb a"); await line.waitFor(); await idle(page);
  assert.ok(await timed("课程再次点开", async () => { await line.click(); await page.locator("#tabbody").waitFor(); }) < DELAY);
  assert.equal(await page.locator("#audio[src]").count(), 0); // 过期的录音链接不存本机
  await page.locator("#audio[src]").waitFor();
  const stored = await page.evaluate(async () => { const c = await window.caches.open((await window.caches.keys()).find((k) => k.startsWith("classroom-data-"))); return (await Promise.all((await c.keys()).map(async (k) => (await c.match(k)).text()))).join(); });
  assert.ok(stored.includes("第一版总结") && !stored.includes("sign="));

  // 刚打开就改总结：云端的新内容到了也不盖掉正在打的字
  await page.click('[data-tab="summary"]');
  const box = page.locator("#tabbody textarea, #tabbody [contenteditable]").first();
  await page.click(".crumb a"); await line.waitFor(); await idle(page);
  cloud.detail.gapMinutes = 3;
  await line.click(); await box.fill("我改的总结");
  await page.locator("#audio[src]").waitFor();
  assert.match(await box.evaluate((e) => e.value ?? e.textContent), /我改的总结/);
  await page.waitForTimeout(DELAY + 1300);
  assert.equal(cloud.detail.editedSummary, "我改的总结");

  // 发了新版：没动过页面就自动换上，动过就给按钮
  version = "<!-- v2 -->";
  await page.reload();
  await page.waitForFunction(() => document.documentElement.outerHTML.includes("v2"));
  version = "<!-- v3 -->";
  await page.evaluate(() => sessionStorage.removeItem("classroom-reloaded-at"));
  htmlDelay = 700; await page.reload(); await page.mouse.click(5, 5);
  await page.locator(".new-version").click();
  await page.waitForFunction(() => document.documentElement.outerHTML.includes("v3"));
  htmlDelay = 0; await idle(page);

  // 登录失效也清
  reply401 = true; await page.reload();
  await page.waitForFunction(async () => !(await window.caches.keys()).some((k) => k.startsWith("classroom-data-")));
  assert.deepEqual(errors, []);
  console.log("通过");
} finally { await browser.close(); server.close(); }
