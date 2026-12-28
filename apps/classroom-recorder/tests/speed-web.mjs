// 打开速度和本机快照：本机 Chrome + 假接口，不用真实账号。先 npm run build:report，再 node tests/speed-web.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
let version = "", htmlDelay = 0, calls = [], unchangedHits = 0, delay = DELAY, reply401 = false, fail = false, badAsset = false, stale = false;
const slow = {}, who = { tok: "示例管理员", tok2: "另一位老师" }, DAY = 86400e3;
let expiresAt = now + DAY;
const cloud = {
  marks: {}, todos: [], lessons: [row("recL1", at), row("recL2", at, 1, 7)], names: { recS1: "甲同学", recS2: "乙同学" },
  detail: { _id: "recA1", student: "甲同学", course: "数学", kind: "lesson", teacherName: "示例老师", startAt: at, endAt: at + 3600e3, stage: "done", attempts: 0, promptVersion: 1, stats: null, transcript: "老师：你好\n学生：好", summary: "第一版总结", mins: 60, fileName: "x", reportUrl: null, recStart: at },
};
const boot = (viewing) => ({
  me: viewing ? { name: "示例管理员", role: "teacher", scheduleName: viewing, viewing, expiresAt } : { name: "示例管理员", role: "admin", scheduleName: "", viewing: null, expiresAt },
  now: Date.now(), months: [PREV, NOW], syncedAt: now, stale, fields: [{ id: "mark", name: "标记", type: "select", options: [["重点关注", "bad"], ["正常", "good"]] }],
  lessons: enc(cloud.lessons), students: Object.fromEntries(Object.entries(cloud.names).map(([id, n]) => [id, student(id, n)])), list: viewing ? ["recS1"] : Object.keys(cloud.names),
  vals: structuredClone(cloud.marks), todos: [], grades: [], staff: [], teachers: ["示例老师"],
});
const lessonRow = () => { const { transcript, summary, ...r } = cloud.detail; return r; };
async function api(method, path, query, headers, body) {
  if (reply401) return [401, { message: "登录已失效" }];
  if (fail) return [500, { message: "云端开小差" }];
  if (path === "/wb/boot") return [200, boot(decodeURIComponent(headers["x-view-as-teacher"] ?? ""))];
  if (path === "/wb/sync") { stale = false; return [200, { changed: true }]; }
  if (path === "/wb/lessons") return [200, { lessons: enc([row("recOld", Date.parse(`${query.get("month")}-15T10:00:00+08:00`))]), students: {} }];
  if (path === "/wb/marks") { for (const i of body.items) ((cloud.marks[body.month] ||= {})[`${i.student}~${i.course}`] ||= {})[i.field] = i.value; return [200, {}]; }
  if (path === "/wb/monthly") return [200, { rep: { sum: "月报", good: [], weak: [], adv: "" }, basis: "", updatedAt: now }];
  if (path.startsWith("/wb/students/")) return [200, { reps: {}, monthly: [], miles: [], sugg: [], marks: [], lessons: enc(cloud.lessons.filter((r) => r[3][0] === (path.endsWith("recS1") ? 0 : 1))), students: {} }];
  if (path === "/admin/boot") return [200, { me: { name: who[headers.authorization.slice(7)], role: "admin", openId: "ou_admin000", expiresAt }, people: [{ teacherName: "示例老师", student: "甲同学", teacherOpenId: "ou_teacher0" }], lessons: query.get("lessons") ? [lessonRow()] : null }];
  if (path === "/admin/lessons") return [200, { lessons: [lessonRow()] }];
  if (path.endsWith("/retry")) { cloud.detail.stage = "transcribing"; return [200, {}]; }
  if (path === "/admin/lessons/recA1" && (cloud.gone || headers.authorization === "Bearer tok2")) return [404, { message: "没有找到这节课" }];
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
    const wait = slow[path] ?? delay;
    const [status, out] = await api(req.method, decodeURIComponent(path), url.searchParams, req.headers, body && JSON.parse(body));
    await new Promise((r) => setTimeout(r, wait));
    if (status === 200 && req.method === "GET") {
      const keyObj = path === "/wb/boot" ? { ...out, now: 0 } : path.startsWith("/admin/lessons/") ? { ...out, audioUrl: out.audioUrl ? "" : out.audioUrl } : out;
      const etag = createHash("sha256").update(JSON.stringify(keyObj)).digest("hex").slice(0, 24);
      if (req.headers["x-etag"] === etag) {
        unchangedHits++;
        const extra = path === "/wb/boot" ? { now: out.now } : path.startsWith("/admin/lessons/") ? { audioUrl: out.audioUrl } : {};
        return res.writeHead(200, { "content-type": "application/json", etag, "x-unchanged": "1" }).end(JSON.stringify({ unchanged: true, ...extra }));
      }
      return res.writeHead(200, { "content-type": "application/json", etag }).end(JSON.stringify(out));
    }
    return res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
  }
  if (badAsset && url.pathname.includes("next-")) return res.writeHead(200, { "content-type": "text/html" }).end("<p>托管出错页</p>");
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
  assert.deepEqual(calls.splice(0), ["GET /wb/boot"]); // 没有末尾斜杠的地址也只问一次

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

  // 同步课表的路上点开一节课：换上新数据后抽屉照常打开，不停在「正在加载」
  await idle(page); stale = true; cloud.lessons = [row("recL3", at + 3600e3), row("recL2", at, 1, 7)]; cloud.names.recS1 = "甲同学同步后";
  slow["/wb/sync"] = 100; slow["/wb/students/recS2"] = 1600;
  await page.click('[data-go="schedule"]'); await page.evaluate(async () => { for (const k of await caches.keys()) if (k.startsWith("classroom-data-")) await caches.delete(k); });
  calls = []; await page.reload(); await page.click('[data-go="schedule"]'); await page.click('[data-lid="recL2"]');
  await page.locator("#sheet", { hasText: "正在加载" }).waitFor();
  await page.locator("#sheet", { hasText: "没录课" }).waitFor();
  delete slow["/wb/students/recS2"]; cloud.names.recS1 = "甲同学"; await page.click("[data-close]");
  assert.deepEqual(calls.splice(0).filter((c) => c === "GET /wb/boot").length, 2);

  // 云端没连上：留着上次的内容并一直说明
  await page.reload(); await page.click('[data-go="students"]'); await s1.waitFor(); await idle(page); fail = true;
  await page.reload(); await page.click('[data-go="students"]'); await s1.waitFor(); await page.waitForFunction(() => document.documentElement.hasAttribute("data-stale"));
  // 又过了登录期限：断网也看不到上次的内容
  fail = false; expiresAt = now - 1; await page.reload(); await idle(page); await page.waitForTimeout(DELAY + 300);
  fail = true; await page.reload(); await page.waitForTimeout(DELAY + 300);
  assert.equal(await page.getByText("甲同学").count(), 0);
  fail = false; expiresAt = now + DAY; await page.reload(); await page.click('[data-go="students"]'); await s1.waitFor(); await idle(page);

  // 退出就清
  assert.equal((await caches(page)).length, 1);
  await page.click("[data-acct]"); await page.click("[data-logout]");
  await page.waitForFunction(async () => !(await window.caches.keys()).some((k) => k.startsWith("classroom-data-")));

  // ---------- 录课后台 ----------
  page = await fresh(); calls = [];
  const lineOf = () => page.locator("#rows tr", { hasText: "甲同学" });
  let line = lineOf();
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

  // 改完存好了，打开时那次读取才回来：本机那份仍是改过的
  const kept = () => page.evaluate(async () => { const c = await window.caches.open((await window.caches.keys()).find((k) => k.startsWith("classroom-data-"))); return (await Promise.all((await c.keys()).filter((k) => k.url.includes("recA1")).map(async (k) => (await c.match(k)).text()))).join(); });
  await page.click(".crumb a"); await line.waitFor(); await idle(page);
  slow["/admin/lessons/recA1"] = 3000; slow["/admin/lessons/recA1/summary"] = 50;
  await line.click(); await box.fill("后来又改的总结"); await page.locator("#sumState", { hasText: "已保存" }).waitFor();
  await page.locator("#audio[src]").waitFor(); await page.waitForTimeout(200);
  assert.ok((await kept()).includes("后来又改的总结") && !(await kept()).includes("我改的总结"));

  // 正在改的时候发现别处已经改过：马上说明
  await page.click(".crumb a"); await line.waitFor(); await idle(page);
  cloud.detail.editedSummary = "别处改的"; slow["/admin/lessons/recA1"] = 700;
  await line.click(); await box.fill("我也在改"); await page.locator("[role=alert]", { hasText: "刚在别处改过" }).waitFor();
  slow["/admin/lessons/recA1/summary"] = 0; await page.waitForTimeout(1500); delete slow["/admin/lessons/recA1"];

  // 失败的课重新处理：不再画出上次的「失败」
  cloud.detail.stage = "failed"; await page.click(".crumb a"); await line.waitFor(); await idle(page);
  await line.click(); await idle(page); await page.click("#retry"); await page.locator(".toast", { hasText: "已重新开始处理" }).waitFor();
  assert.equal(await page.locator("#retry").count(), 0);
  await page.locator(".badge", { hasText: "转写中" }).first().waitFor(); cloud.detail.stage = "done";

  // 这节课没了，或者不给看了：旧内容也撤掉
  cloud.gone = true; await page.click(".crumb a"); await line.waitFor(); await idle(page);
  await line.click(); await page.locator(".empty.err", { hasText: "没有找到这节课" }).waitFor();
  assert.ok(!(await kept()).includes("学生：好")); cloud.gone = false;
  await page.click('[data-nav="lessons"]'); await line.waitFor(); await idle(page);

  // 刚打开就点退出：那次打开的结果晚到（名字还变了），不会画回来
  who.tok = "改过的名字"; await page.reload(); await line.waitFor();
  await page.click("#logout"); await page.waitForTimeout(DELAY + 300);
  assert.equal(await page.locator("#rows, aside").count(), 0);

  // 两个标签页：一页退出后换人登录，另一页路上的请求不会存进新账号，也不再显示上一位的内容
  page = await fresh(); line = lineOf(); await page.goto(`${root}/classroom/admin/`); await line.waitFor(); await idle(page);
  const other = await page.context().newPage(); await other.goto(`${root}/classroom/admin/`); await other.locator("#logout").waitFor();
  slow["/admin/lessons/recA1"] = 1500; await line.click(); await page.locator(".crumb").waitFor();
  await other.click("#logout"); await other.evaluate(() => { location.hash = "#token=tok2"; location.reload(); });
  await other.locator(".me", { hasText: "另一位老师" }).waitFor(); await other.waitForTimeout(2000);
  assert.equal(await page.locator("#tabbody").count(), 0);
  assert.equal((await caches(other)).length, 1); page = other; line = lineOf(); assert.ok(!(await kept()).includes("学生：好"));
  delete slow["/admin/lessons/recA1"]; await idle(page);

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
  // 新页面要的文件取回来是网页（托管出错）：不存，继续用上一版
  badAsset = true; version = '<!-- v4 --><link rel="prefetch" href="/classroom/assets/next-abcdefgh.js">';
  await page.reload(); await line.waitFor(); await idle(page); await page.reload(); await line.waitFor(); await idle(page);
  assert.ok(await page.evaluate(async () => document.documentElement.outerHTML.includes("v3") && !(await (await caches.open("classroom-assets")).match("/classroom/assets/next-abcdefgh.js"))));

  // 登录失效也清
  assert.ok(unchangedHits >= 3, `未变化时应该走 x-etag 命中短包（实际 ${unchangedHits} 次）`);
  reply401 = true; await page.reload();
  await page.waitForFunction(async () => !(await window.caches.keys()).some((k) => k.startsWith("classroom-data-")));
  assert.deepEqual(errors, []);
  console.log(`通过（x-etag 短包命中 ${unchangedHits} 次）`);
} finally { await browser.close(); server.close(); server.closeAllConnections(); }
