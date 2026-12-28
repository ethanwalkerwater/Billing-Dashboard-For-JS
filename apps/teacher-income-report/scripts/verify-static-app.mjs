import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const f = (rel) => path.resolve(APP_ROOT, rel);

for (const file of [
  "web/index.html",
  "web/assets/app.js",
  "web/assets/styles.css",
  "web/assets/income-calculations.js",
  "web/assets/lesson-adjust.js",
  "web/assets/income-workbook.js",
  "web/assets/payroll-helpers.js",
  "web/assets/local-files.js",
  "web/assets/cloudbase-client.js",
  "web/assets/runtime-config.js",
  "web/assets/report-core.js",
  "web/assets/payroll-core.js",
  "web/assets/payroll/defaults.json",
  "web/assets/vendor/write-excel-file.min.js",
  "web/assets/vendor/cloudbase-sdk.mjs",
  "migrations/202612280001_payroll.sql",
  "functions/payroll-api/index.ts",
  "functions/payroll-api/feishu-sheets.ts",
  "cloudbaserc.json",
]) {
  assert.ok(fs.existsSync(f(file)), `${file} is missing`);
}

const html = fs.readFileSync(f("web/index.html"), "utf8");
assert.match(html, /\.\/assets\/styles\.css/, "must use relative asset paths for /payroll/ subpath hosting");
assert.match(html, /authGate/, "must include Feishu login gate");
assert.match(html, /feishuLoginButton/, "must expose Feishu login trigger");
assert.match(html, /lessonFeeInput/, "must upload downstream lesson fee CSV");
assert.match(html, /taxSocialInput/, "must upload tax and social insurance CSV");
assert.match(html, /reimbursementInput/, "must upload reimbursement CSV");
assert.match(html, /teacherScoresInput/, "must upload monthly teacher scores CSV");
assert.match(html, /masterCards/, "must expose editable master data cards");
assert.match(html, /monthSelect/, "must expose selectable payroll month");
assert.match(html, /teacherSelect/, "must expose selectable payroll teacher");
assert.match(html, /data-sort-mode="name"/, "must support sorting teachers by name");
assert.match(html, /data-sort-mode="amount"/, "must support sorting teachers by amount");
assert.match(html, /hideCurrentTeacherButton/, "must expose quick hide teacher button");
assert.match(html, /manageHiddenButton/, "must expose hidden teachers manager");
assert.match(html, /hiddenDrawer/, "must include hidden teachers drawer");
assert.match(html, /exportFeishuButton/, "must expose Feishu spreadsheet export button");
assert.match(html, /feishuExportBar/, "must show Feishu spreadsheet export status bar");
assert.match(html, /exportSelectedButton/, "must expose selected teacher fallback export");
assert.match(html, /exportAllButton/, "must expose monthly summary fallback export");
assert.match(html, /data-template/, "must expose CSV template downloads");
assert.match(html, /addMasterRowButton/, "must support adding master data rows");
assert.match(html, /uploadMasterButton/, "must support master data CSV uploads");
assert.match(html, /write-excel-file\.min\.js/, "must load browser XLSX writer");
assert.match(html, /ledgerPanel/, "must render income ledger panel");
assert.match(html, /实发工资/, "summary must show 实发工资");

const app = fs.readFileSync(f("web/assets/app.js"), "utf8");
assert.match(app, /buildPayrollReport/, "must calculate payroll through billing-core");
assert.match(app, /nameAliases: state\.master\.nameAliases/, "local defaults must pass custom name aliases to payroll core");
assert.match(app, /openMasterEditor/, "master data must be editable");
assert.match(app, /\["transportReimbursement", "交通报销", "number"\]/, "base salary editor must expose transport reimbursement");
assert.equal((app.match(/ledgerItem\("plus", "补贴报销"[^\n]+\n\s*\$\{ledgerItem\("plus", "交通报销", row\.transportReimbursement/g) || []).length, 2, "net pay and company cost must list transport below reimbursement");
assert.match(app, /row\.reimbursement,\s+row\.transportReimbursement,/, "summary export must include transport reimbursement");
assert.match(app, /"补贴报销",\s+"交通报销",/, "summary export must label transport reimbursement");
assert.match(app, /\["加项", "交通报销", "老师基础薪水表", "", row\.transportReimbursement\]/, "teacher export must include transport reimbursement");
assert.match(app, /addMasterRow/, "master data editor must support new rows");
assert.match(app, /renderLedger/, "must render add/subtotal ledger");
assert.match(app, /renderMonthSelect/, "must render month selector");
assert.match(app, /renderTeacherSelect/, "must render teacher selector");
assert.match(app, /setupCombobox/, "month/teacher selectors must be searchable comboboxes");
assert.match(app, /renderLessonDetails/, "must render lesson fee details");
assert.match(app, /data-lesson-unit-price/, "lesson fee details must support editable unit prices");
assert.doesNotMatch(app, /data-lesson-discount/, "lesson fee details must not expose discounts");
assert.match(app, /data-lesson-multiplier/, "lesson fee details must support numeric multipliers");
assert.match(app, /LESSON_ADJ_STORAGE_KEY/, "lesson multipliers and unit prices must persist");
assert.doesNotMatch(app, /state\.adjustments\s*=\s*\{\}/, "uploading a new CSV must never wipe saved lesson multipliers");
assert.match(app, /data-adjust-add/, "income details must support adding extra income and penalties");
assert.match(app, /netPayAdjustments/, "net pay must accept manual adjustments");
assert.match(app, /companyCostAdjustments/, "company cost must accept manual adjustments");
assert.match(app, /ADJUSTMENT_STORAGE_KEY/, "manual adjustments must persist");
assert.match(app, /HIDDEN_TEACHERS_STORAGE_KEY/, "hidden teachers list must persist");
assert.match(app, /SORT_MODE_STORAGE_KEY/, "teacher sort preference must persist");
assert.match(app, /exportToFeishu/, "must support exporting to Feishu spreadsheet");
assert.doesNotMatch(app, /个人总收入/, "personal income is labelled 实发工资");
assert.match(app, /调整金额（元）/, "extra adjustments must use a clear amount label");
assert.match(app, /MASTER_STORAGE_KEY/, "master data edits must persist");
assert.match(app, /teacherScoresByMonth/, "teacher scores must be isolated by payroll month");
assert.match(app, /buildFeedbackRanking/, "monthly score editor must display feedback rankings");
assert.match(app, /appliedBonusSalary/, "negative bonus must contribute zero to paid income");
assert.match(app, /data-delete-row/, "editable master rows must support deletion");
assert.doesNotMatch(app, /历史累计/, "teacher income must not describe scores as historical cumulative data");
assert.match(app, /parseTaxSocialCsv/, "must parse tax/social table");
assert.match(app, /downloadTemplate/, "must download CSV templates");
assert.match(app, /exportSelectedTeacher/, "must export selected teacher detail");
assert.match(app, /exportAllTeachers/, "must export monthly teacher summary");
assert.match(app, /buildIncomeWorkbook/, "must export multi-sheet XLSX workbooks");

const css = fs.readFileSync(f("web/assets/styles.css"), "utf8");
assert.match(css, /\.ledger/, "ledger must be styled");
assert.match(css, /\.lesson-table/, "lesson detail table must be styled");
assert.match(css, /\.extra-adjustment-row/, "extra adjustment editor must be styled");
assert.match(css, /\.master-card/, "master data cards must be styled");
assert.match(css, /\.combo-list/, "searchable combobox must be styled");
assert.match(css, /\.template-grid/, "template download buttons must be styled");
assert.match(css, /\.control-actions/, "output action controls must be styled");
assert.match(css, /\.score-top50/, "top-half monthly scores must be highlighted");
assert.match(css, /\.ledger-row\.warning/, "missing monthly score reason must be highlighted");
assert.match(css, /\.file-name-full/, "full file names must have dedicated wrapping style");
assert.match(css, /\.feishu-export-bar/, "Feishu export status bar must be styled");
assert.match(css, /\.sort-segmented/, "sort mode toggle must be styled");
assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/, "hidden attribute must override display flex on buttons");
assert.match(html, /id="workspaceShell"[^>]*hidden/, "workspace must stay hidden until Feishu admin check passes");
assert.match(app, /!group\.isGift\s*&&\s*!group\.evening/, "gift and evening lessons must not inflate student commission base");
assert.match(app, /blockingFileIssuesForCurrentMonth/, "export must be blocked when saved CSV files fail to load");
assert.match(app, /expectedVersion:\s*state\.stateVersion/, "cloud state save must send optimistic lock version");

const feishuCode = fs.readFileSync(f("functions/payroll-api/feishu-sheets.ts"), "utf8");
assert.match(feishuCode, /dimensionProperties:\s*\{\s*fixedSize:/, "Feishu dimension_range must use dimensionProperties.fixedSize");
assert.doesNotMatch(feishuCode, /pixelSize/, "must not use invalid pixelSize property for Feishu dimension_range");
assert.match(feishuCode, /SPREADSHEET_FORBIDDEN/, "must distinguish Feishu 1310213 permission error from not found");

const apiCode = fs.readFileSync(f("functions/payroll-api/index.ts"), "utf8");
assert.match(apiCode, /case "sign-download":/, "must sign monthly CSV files on demand instead of all history on bootstrap");
assert.match(apiCode, /STATE_CONFLICT/, "must guard concurrent admin edits with version check");
assert.match(apiCode, /payroll_acquire_export_lock/, "must acquire atomic DB export lock before calling Feishu");
assert.match(apiCode, /payroll_commit_score_file/, "must commit score CSV and state atomically with version guard");
assert.match(apiCode, /validateCsvContentForSlot/, "server must validate uploaded CSV content before replacing metadata");
assert.match(app, /previousCloudFile/, "failed cloud replacement must allow restoring original cloud file");

const migrationSql = fs.readFileSync(f("migrations/202612280001_payroll.sql"), "utf8");
assert.match(migrationSql, /p_expected_version is null or v_state\.version <> p_expected_version/, "score RPCs must require non-null expectedVersion");
assert.match(migrationSql, /grant execute on function public\.payroll_acquire_export_lock[\s\S]*to service_role;/, "RPCs must explicitly grant execute to service_role");

console.log("teacher income app verification ok");
