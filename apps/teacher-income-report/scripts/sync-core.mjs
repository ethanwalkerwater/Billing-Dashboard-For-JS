import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..", "..");

for (const file of ["report-core.js", "payroll-core.js"]) {
  const source = path.resolve(REPO_ROOT, "packages/billing-core/src", file);
  const dest = path.resolve(APP_ROOT, "web/assets", file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(source, dest);
  console.log(`synced billing-core -> ${path.relative(REPO_ROOT, dest)}`);
}

const xlsxWriterSource = path.resolve(
  REPO_ROOT,
  "node_modules/write-excel-file/bundle/write-excel-file.min.js",
);
const xlsxWriterDest = path.resolve(APP_ROOT, "web/assets/vendor/write-excel-file.min.js");
fs.mkdirSync(path.dirname(xlsxWriterDest), { recursive: true });
fs.copyFileSync(xlsxWriterSource, xlsxWriterDest);
console.log(`synced XLSX writer -> ${path.relative(REPO_ROOT, xlsxWriterDest)}`);

// 打包 @cloudbase/js-sdk 为浏览器 ESM，供原生 ES Module 页面在 /payroll/ 下直接使用
const cloudbaseSdkDest = path.resolve(APP_ROOT, "web/assets/vendor/cloudbase-sdk.mjs");
await build({
  entryPoints: ["@cloudbase/js-sdk"],
  outfile: cloudbaseSdkDest,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  logLevel: "warning",
});
console.log(`bundled cloudbase sdk -> ${path.relative(REPO_ROOT, cloudbaseSdkDest)}`);

// 从 .env（不存在则回退 .env.example 公开配置）生成前端运行时配置
function loadDotEnv(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (value) vars[key] = value;
  }
  return vars;
}

const envDefaults = loadDotEnv(path.resolve(APP_ROOT, ".env.example"));
const envLocal = loadDotEnv(path.resolve(APP_ROOT, ".env"));
const mergedEnv = { ...envDefaults, ...envLocal };
const runtimeConfig = {
  envId: process.env.VITE_CLOUDBASE_ENV_ID || mergedEnv.VITE_CLOUDBASE_ENV_ID || "",
  region: process.env.VITE_CLOUDBASE_REGION || mergedEnv.VITE_CLOUDBASE_REGION || "ap-shanghai",
  feishuLoginUrl: process.env.VITE_FEISHU_LOGIN_URL || mergedEnv.VITE_FEISHU_LOGIN_URL || "https://app.jsjy.asia/auth",
};
const runtimeConfigDest = path.resolve(APP_ROOT, "web/assets/runtime-config.js");
fs.writeFileSync(
  runtimeConfigDest,
  `// 自动生成，请勿手动提交（来源：.env / .env.example 非敏感公开配置）\nexport const RUNTIME_CONFIG = ${JSON.stringify(runtimeConfig, null, 2)};\n`,
  "utf8",
);
console.log(`generated runtime config -> ${path.relative(REPO_ROOT, runtimeConfigDest)}`);

const payrollDefaultsDest = path.resolve(APP_ROOT, "web/assets/payroll/defaults.json");
const configuredPayrollDefaults = process.env.JINGSHI_PAYROLL_DEFAULTS_PATH
  ? (path.isAbsolute(process.env.JINGSHI_PAYROLL_DEFAULTS_PATH)
    ? process.env.JINGSHI_PAYROLL_DEFAULTS_PATH
    : path.resolve(REPO_ROOT, process.env.JINGSHI_PAYROLL_DEFAULTS_PATH))
  : "";
const localPayrollDefaults = path.resolve(REPO_ROOT, "data/local/teacher-income/defaults.json");
const payrollDefaults = configuredPayrollDefaults
  || (!fs.existsSync(payrollDefaultsDest) ? localPayrollDefaults : "");
if (payrollDefaults && fs.existsSync(payrollDefaults)) {
  fs.mkdirSync(path.dirname(payrollDefaultsDest), { recursive: true });
  const defaults = JSON.parse(fs.readFileSync(payrollDefaults, "utf8"));
  delete defaults.teacherScores;
  fs.writeFileSync(payrollDefaultsDest, `${JSON.stringify(defaults, null, 2)}\n`, "utf8");
  console.log(`synced payroll defaults -> ${path.relative(REPO_ROOT, payrollDefaultsDest)}`);
} else {
  console.log(`using bundled payroll defaults at ${path.relative(REPO_ROOT, payrollDefaultsDest)}`);
}
