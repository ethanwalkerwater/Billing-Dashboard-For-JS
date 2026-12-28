import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const scope = "2026-06";
const scores = "老师,学习提升效果,责任心与服务态度,个人魅力\n甲,4,5,5";
const lesson = "上课时间,老师,课程单价,课程时长\n2026/06/01,甲,350,2";

// 保留真实上传、重试和云函数入口，只替换 SDK、网络和页面渲染。
function loadModule(stdin, sdk, fetch) {
  const { outputFiles } = buildSync({
    stdin: { resolveDir: root, ...stdin },
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["@cloudbase/node-sdk", "./vendor/cloudbase-sdk.mjs"],
  });
  const module = { exports: {} };
  vm.runInNewContext(outputFiles[0].text, {
    module, Blob, TextEncoder, TextDecoder, fetch, process: { env: { CLOUDBASE_ENV_ID: "test", CLOUDBASE_API_KEY: "test" } },
    require: id => id.startsWith("node:") ? require(id) : { init: () => sdk },
    document: { getElementById: () => null, addEventListener() {} },
    window: { alert() {}, location: { hostname: "localhost" } },
  });
  return module.exports;
}

function loadApp(callFunction, fetch) {
  const source = fs.readFileSync(root + "web/assets/app.js", "utf8").split("// ---------- 事件绑定")[0];
  const app = loadModule({
    contents: source + "\nrender = () => {}; export { state, handleSlotFileUpload, retrySyncPendingFile, hydrateSavedFilesAndRender };",
    resolveDir: root + "web/assets",
  }, { callFunction }, fetch);
  Object.assign(app.state, { cloudEnabled: true, month: scope });
  return app;
}

test("评分上传失败后重试发出新请求，读取期间拒绝重复上传", async () => {
  const actions = [];
  const app = loadApp(async ({ data }) => {
    actions.push(data.action);
    if (actions.length === 1) throw new Error("offline");
    return { result: { ok: true, storagePath: "new", file: { storagePath: "new" }, stateVersion: 2 } };
  }, async () => new Response());
  const file = { name: "scores.csv", text: async () => scores };
  await Promise.all([app.handleSlotFileUpload("teacherScores", file), app.handleSlotFileUpload("teacherScores", file)]);
  assert.equal(app.state.syncStatus, "error");
  await app.retrySyncPendingFile("teacherScores", scope);
  assert.deepEqual(actions, ["sign-upload", "sign-upload", "commit-file"]);
  assert.equal(app.state.savedFiles["teacherScores::" + scope].syncPending, false);
  assert.equal(app.state.stateVersion, 2);
});

test("首次课表下载晚于用户替换完成时不能覆盖新文件", async () => {
  let finish;
  const app = loadApp(async () => ({ result: { file: { storagePath: "new", fileName: "new.csv" } } }),
    async url => url === "old" ? new Promise(resolve => { finish = resolve; }) : new Response());
  app.state.savedFiles["lessonFee::global"] = { storagePath: "old", downloadUrl: "old", fileName: "old.csv" };
  const loading = app.hydrateSavedFilesAndRender();
  await app.handleSlotFileUpload("lessonFee", { name: "new.csv", text: async () => lesson });
  finish(new Response(lesson.replace("350", "100")));
  await loading;
  assert.equal(app.state.sources.lessonFee, "new.csv");
  assert.equal(app.state.lessonReport.entityOptions.teacher[scope][0].amount, 700);
});

test("普通和评分文件提交后无需下载签名，旧对象清理失败也不撤销成功", async () => {
  for (const slot of ["teacherScores", "taxSocial"]) {
    const storagePath = `payroll/${slot}/${scope}/00000000-0000-0000-0000-000000000001.csv`;
    const requests = [];
    const api = loadModule({ contents: 'export { main } from "./functions/payroll-api/index.ts";' },
      { auth: () => ({ getUserInfo: () => ({ uid: "test" }) }) }, async (url, init) => {
        requests.push(url);
        if (url.includes("feedback_admins")) return Response.json([{ role: "admin" }]);
        if (init.method === "HEAD") return new Response(null, { headers: { "content-length": "100" } });
        if (init.method === "DELETE") throw new Error("offline");
        if (url.includes("/sign/")) return new Response(null, { status: 503 });
        if (url.includes("/authenticated/")) return new Response(slot === "teacherScores" ? scores : "姓名,个税\n甲,12");
        if (url.includes("/rpc/")) return Response.json([{ current_version: 2, old_storage_path: "old" }]);
        return Response.json(init.method === "POST" ? JSON.parse(init.body) : [{ storage_path: "old" }]);
      });
    const result = await api.main({ action: "commit-file", slot, scope, storagePath, fileName: "test.csv",
      expectedVersion: 1, parsedTeacherScores: [{ teacher: "甲" }] });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.file.storagePath, storagePath);
    assert.ok(requests.some(url => url.endsWith("/old")));
    assert.ok(!requests.some(url => url.includes("/sign/")));
  }
});

test("离线刷新保留网页修改的评分，旧 CSV 不覆盖手填数据", async () => {
  const app = loadApp();
  app.state.cloudEnabled = false;
  app.state.savedFiles["teacherScores::" + scope] = { slot: "teacherScores", scope, text: scores };
  app.state.monthly.teacherScoresByMonth[scope] = [{ teacher: "甲", metrics: { learning: 4.25 } }];
  app.state.monthly.teacherScoreSourcesByMonth[scope] = "网页端修改";
  await app.hydrateSavedFilesAndRender();
  assert.equal(app.state.monthly.teacherScoresByMonth[scope][0].metrics.learning, 4.25);
  assert.equal(app.state.fileLoadStates["teacherScores::" + scope].status, "loaded");
});
