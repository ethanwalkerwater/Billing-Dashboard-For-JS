import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderFacultyByRole } from "./render-faculty.mjs";
import { discountText, reportBlockers, roundYuan } from "./student-billing-batch-data.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "../../..");
const DEFAULT_PHOTO_DIR = path.resolve(PROJECT_ROOT, "apps/parent-report/assets/teacher");

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char]));

function formatMoney(value) {
  const integerValue = roundYuan(value);
  return `¥${integerValue.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`;
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

function billingDescription(line) {
  const special = (line.isLeave || line.promoLabel) && line.billingNote && line.billingNote !== "—";
  const label = special ? line.billingNote : line.discountRate != null && line.discountRate !== 100
    ? (line.discountRate === 0 ? "免收课时费" : discountText(line.discountRate))
    : "—";
  const reasonText = line.discountReason || "";
  if (label === "—") return esc(reasonText || label);
  const normalizedReason = reasonText.replace(/\s+/g, "").replace(
    /^([一二三四五六七八九])折$/u,
    (_, digit) => `${"一二三四五六七八九".indexOf(digit) + 1}折`,
  );
  const labelParts = label.split(" · ").map((part) => part.replace(/\s+/g, ""));
  const reason = normalizedReason && !labelParts.includes(normalizedReason)
    ? `<span class="bill-note">${esc(line.discountReason)}</span>`
    : "";
  return esc(label) + reason;
}

function rowClass(line) {
  const classes = [line.isLeave && "is-leave", line.promoLabel && "is-promo"].filter(Boolean);
  return classes.length ? ` class="${classes.join(" ")}"` : "";
}

function renderCourseRows(report) {
  return report.courseLines.map((line) => `
    <tr${rowClass(line)}>
      <td>
        <strong>${esc(line.courseType)}</strong>
        ${report.months?.length > 1 && line.month ? `<span>${esc(line.month)}</span>` : ""}
        ${[line.teacher, line.teachingType].some(Boolean) ? `<span>${[line.teacher, line.teachingType].filter(Boolean).map(esc).join(" / ")}</span>` : ""}
      </td>
      <td>${line.duration == null ? "—" : `${formatNumber(line.duration)}h`}</td>
      <td>${line.eveningDays ? esc(line.unitPriceLabel) : !line.unitPriceLabel || line.unitPriceLabel === "缺失" || line.unitPriceLabel === "—" ? "—" : `¥${esc(line.unitPriceLabel)}`}</td>
      <td>${line.grossUnverified ? "—" : formatMoney(line.grossAmount)}</td>
      <td>${billingDescription(line)}</td>
      <td>${formatMoney(line.payableAmount)}</td>
    </tr>
  `).join("");
}

function renderTotalRow(report) {
  const prepay = report.prepay;
  if (!prepay?.enabled || prepay.balanceBefore == null) {
    return `
      <div class="total-row">
        <div>
          <span class="section-label">本期应付合计</span>
          <strong>${formatMoney(report.totals.payableAmount)}</strong>
        </div>
      </div>`;
  }
  // 报告金额统一四舍五入到元；剩余用取整后的两数相减，保证三行金额能对上
  const balance = roundYuan(prepay.balanceBefore);
  const fee = roundYuan(report.totals.payableAmount);
  const remaining = balance - fee;
  const owed = remaining < 0;
  return `
    <div class="total-row prepay-total">
      ${owed ? "<p>预付余额抵扣后，需补缴以下差额。</p>" : ""}
      <dl class="prepay-summary">
        <div><dt>预付余额（扣费前）</dt><dd>${formatMoney(balance)}</dd></div>
        <div><dt>本期课时费</dt><dd>− ${formatMoney(fee)}</dd></div>
        <div class="is-final${owed ? " is-owed" : ""}">
          <dt><span class="section-label">${owed ? "Amount Due" : "Prepaid Balance"}</span>${owed ? "需补缴" : "预付剩余"}</dt>
          <dd>${formatMoney(Math.abs(remaining))}</dd>
        </div>
      </dl>
    </div>`;
}

function renderCalendar(calendar) {
  return `
    <div class="calendar-wrap">
      <div class="calendar">
        ${calendar.weekdays.map((day) => `<div class="weekday">${esc(day)}</div>`).join("")}
        ${calendar.cells.map((cell) => `
          <div class="day ${cell.inMonth ? "" : "muted"} ${cell.lessons?.some((lesson) => lesson.isLeave) ? "has-leave" : ""}">
            <div class="day-num">${esc(cell.day)}</div>
            <div class="day-lessons">
              ${(cell.lessons || []).map((lesson) => `
                <div class="lesson-pill ${lesson.isLeave ? "leave" : ""}${lesson.isPromo ? " promo" : ""}">
                  <span>${esc(lesson.startTime)}-${esc(lesson.endTime)}</span>
                  <b>${esc(lesson.courseType)}</b>
                  <em>${lesson.teacher ? `${esc(lesson.teacher)} · ` : ""}${formatNumber(lesson.duration)}h</em>
                  ${lesson.isLeave ? `<mark>${esc(lesson.leaveLabel)}</mark>` : ""}
                  ${lesson.isPromo ? `<mark class="promo">${esc(lesson.promoText || lesson.promoLabel)}</mark>` : ""}
                </div>
              `).join("")}
            </div>
          </div>
        `).join("")}
      </div>
    </div>`;
}

function facultyOptions(options) {
  if (options.embedTeacherPhotos === false) {
    return { photoBase: options.photoBase || "../../apps/parent-report/assets/teacher/" };
  }
  return {
    embed: true,
    photoDir: options.photoDir || DEFAULT_PHOTO_DIR,
    optimizeEmbeddedPhotos: options.optimizeEmbeddedPhotos ?? true,
  };
}

function embeddedCjkFontCss(source, format = "truetype") {
  if (!source) return "";
  return `
    @font-face {
      font-family: "Noto Serif SC";
      src: url("${source}") format("${format}");
      font-style: normal;
      font-weight: 400;
      font-display: block;
    }`;
}

export function renderStudentBillingReportHtml(report, teachers, options = {}) {
  // 家长永远看不到未配置的取消 / 优惠、说明和金额对不上的行：网页上已报错拦住，这里再兜一次 API / 命令行入口
  const blockers = reportBlockers(report);
  if (blockers.length) {
    const error = new Error(`${report.studentName}：${blockers.map((item) => `${item.row ? `第 ${item.row} 行：` : ""}${item.message}`).join("；")}`);
    error.statusCode = 422;
    throw error;
  }
  const facultySections = renderFacultyByRole(
    teachers,
    report.activeTeacherNames,
    facultyOptions(options),
  );

  const calendars = report.calendars || [{ ...report.calendar, monthLabel: report.monthLabel }];
  const sectionCount = calendars.length + 3;
  const displayedLineTotal = report.courseLines.reduce((total, line) => total + roundYuan(line.payableAmount), 0);

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(report.studentName)} ${esc(report.monthLabel)}课时费明细</title>
  <style>
    ${embeddedCjkFontCss(options.cjkFontDataUri, options.cjkFontFormat)}
    :root {
      --paper: #eef1f6;
      --ivory: #fffdf8;
      --ink: #141821;
      --muted: #6f7684;
      --hairline: #d9dde7;
      --indigo: #24149a;
      --indigo-deep: #100b4f;
      --indigo-soft: #efedff;
      --champagne: #b9905e;
      --champagne-soft: #f7efe4;
      --platinum: #f5f6f8;
      --leave: #a4523f;
      --promo: #1f5fbf;
      --radius: 10px;
      --report-serif: "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", SimSun, Georgia, "Times New Roman", serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      color: var(--ink);
      background:
        linear-gradient(90deg, rgba(20,24,33,.045) 1px, transparent 1px),
        linear-gradient(180deg, rgba(20,24,33,.035) 1px, transparent 1px),
        var(--paper);
      background-size: 30px 30px;
      font-family: var(--report-serif);
      font-size: 14px;
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    .document { width: min(1120px, 100%); margin: 0 auto; padding: 28px 18px 42px; }
    .page {
      position: relative;
      width: min(920px, 100%);
      min-height: 980px;
      padding: 58px 58px;
      margin: 0 auto 28px;
      background: var(--ivory);
      overflow: visible;
      box-shadow: 0 28px 90px rgba(20,24,33,.16);
    }
    .page::before {
      content: "";
      position: absolute;
      inset: 28px;
      border: 1px solid var(--hairline);
      pointer-events: none;
    }
    .page > * { position: relative; z-index: 1; }
    .cover {
      display: grid;
      grid-template-rows: auto 1fr auto;
      min-height: 1080px;
      background:
        linear-gradient(180deg, rgba(255,255,255,.94), rgba(255,253,248,.98)),
        var(--ivory);
    }
    .cover-lines {
      position: absolute;
      inset: 0;
      background: repeating-linear-gradient(120deg, rgba(20,24,33,.02) 0 2px, transparent 2px 30px);
      z-index: 0;
    }
    .cover-brandline, .closing-brandline { display: flex; align-items: baseline; gap: 10px; }
    .brand-mark { font-family: var(--report-serif); font-size: 30px; font-weight: 600; }
    .brand-en { font-size: 11px; letter-spacing: .22em; color: var(--muted); text-transform: uppercase; }
    .cover-main { display: flex; flex-direction: column; justify-content: center; max-width: 620px; padding-top: 120px; }
    .cover-student-name {
      margin: 260px 0 0;
      font-family: var(--report-serif);
      font-size: 112px;
      line-height: .92;
      font-weight: 500;
    }
    .cover-ref-divider { width: 100%; height: 1px; margin: 34px 0 54px; background: rgba(20,24,33,.72); }
    .cover-report-title { font-size: 44px; font-weight: 300; letter-spacing: .02em; }
    .cover-month-block { margin-top: 132px; }
    .cover-month-block strong { display: block; font-family: var(--report-serif); font-size: 28px; font-weight: 500; }
    .cover-footer, .closing-footer {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 24px;
      align-items: end;
      padding-top: 28px;
      border-top: 1px solid rgba(20,24,33,.25);
    }
    .cover-footer-meta { color: var(--muted); font-size: 11px; letter-spacing: .16em; text-transform: uppercase; }
    .cover-footer-date { margin-top: 5px; color: var(--muted); font-size: 12px; letter-spacing: .12em; }
    .cover-footer-amount strong, .closing-footer-amount { font-size: 42px; font-weight: 500; letter-spacing: 0; }
    .page-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 32px; margin-bottom: 32px; }
    .kicker { color: var(--champagne); font-size: 12px; font-weight: 800; letter-spacing: .18em; text-transform: uppercase; }
    h2 { margin: 6px 0 0; font-family: var(--report-serif); font-size: 36px; line-height: 1.2; font-weight: 600; }
    .page-num { color: var(--indigo); font-size: 12px; letter-spacing: .12em; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; background: white; border: 1px solid var(--hairline); }
    th, td { padding: 14px 12px; border-bottom: 1px solid var(--hairline); text-align: left; vertical-align: top; }
    th { background: var(--platinum); color: var(--muted); font-size: 12px; font-weight: 700; }
    td strong { display: block; font-size: 15px; }
    td span { display: block; color: var(--muted); font-size: 12px; }
    tr.is-leave { background: var(--champagne-soft); }
    tr.is-promo td:first-child { box-shadow: inset 3px 0 0 var(--promo); }
    tr.is-promo td:nth-child(5) { color: var(--promo); font-weight: 700; }
    .billing-notes { margin: 14px 0 0; color: var(--muted); font-size: 12px; }
    .bill-note { margin-top: 5px; color: var(--leave); }
    .total-row { margin-top: 24px; padding-top: 18px; border-top: 2px solid var(--ink); }
    .total-row p { margin: 0 0 14px; color: var(--muted); font-size: 12px; }
    .section-label { display: block; margin-bottom: 5px; color: var(--muted); font-size: 11px; letter-spacing: .08em; text-transform: uppercase; }
    .total-row strong { font-size: 36px; font-weight: 600; }
    .prepay-total { display: flex; justify-content: space-between; align-items: flex-end; gap: 40px; }
    .prepay-total p { margin: 0; line-height: 1.8; }
    .prepay-summary { flex: 0 0 360px; margin: 0; }
    .prepay-summary:only-child { margin-left: auto; }
    .prepay-summary div { display: flex; justify-content: space-between; align-items: baseline; gap: 24px; padding: 7px 0; }
    .prepay-summary dt { color: var(--muted); font-size: 13px; }
    .prepay-summary dd { margin: 0; font-size: 17px; font-variant-numeric: tabular-nums; }
    .prepay-summary .is-final { margin-top: 8px; padding-top: 16px; border-top: 1px solid var(--hairline); align-items: flex-end; }
    .prepay-summary .is-final dt { color: var(--ink); font-size: 14px; font-weight: 600; }
    .prepay-summary .is-final .section-label { margin-bottom: 4px; font-weight: 400; }
    .prepay-summary .is-final dd { color: var(--indigo); font-size: 36px; font-weight: 600; line-height: 1.1; }
    .prepay-summary .is-owed dd { color: var(--leave); }
    .calendar-wrap { overflow: visible; }
    .calendar {
      display: grid;
      grid-template-columns: repeat(7, minmax(0, 1fr));
      gap: 5px;
    }
    .weekday { padding: 5px 4px; color: var(--muted); font-size: 10px; font-weight: 700; text-align: center; }
    .day { min-height: 98px; padding: 5px; border: 1px solid var(--hairline); background: white; overflow: hidden; }
    .day.muted { background: var(--platinum); opacity: .45; }
    .day.has-leave { border-color: rgba(164,82,63,.45); background: #fffaf5; }
    .day-num { color: var(--indigo-deep); font-size: 11px; font-weight: 800; line-height: 1.1; }
    .day-lessons { display: flex; flex-direction: column; gap: 3px; margin-top: 4px; }
    .lesson-pill {
      padding: 4px 5px;
      border-left: 2px solid var(--indigo);
      background: var(--indigo-soft);
      font-size: 9px;
      line-height: 1.25;
      overflow: hidden;
    }
    .lesson-pill.leave { border-left-color: var(--leave); background: var(--champagne-soft); }
    .lesson-pill.promo { border-left: 2px dashed var(--promo); }
    .lesson-pill span, .lesson-pill b, .lesson-pill em { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lesson-pill span { color: var(--indigo-deep); font-weight: 700; }
    .lesson-pill b { margin-top: 1px; }
    .lesson-pill em { color: var(--muted); font-style: normal; }
    mark {
      display: inline-block;
      max-width: 100%;
      margin-top: 2px;
      border: 1px solid var(--hairline);
      border-radius: 999px;
      padding: 1px 4px;
      background: rgba(164,82,63,.12);
      color: var(--leave);
      font-size: 8px;
      font-weight: 700;
      white-space: normal;
    }
    mark.promo { background: rgba(31,95,191,.1); color: var(--promo); }
    .legend { display: flex; gap: 18px; margin-top: 22px; color: var(--muted); font-size: 12px; }
    .legend span { display: inline-flex; align-items: center; gap: 6px; }
    .legend i { width: 10px; height: 10px; border-radius: 50%; background: var(--indigo); }
    .legend .leave i { background: var(--leave); }
    .legend .promo i { border-radius: 2px; background: var(--promo); }
    .faculty-section { margin-top: 22px; }
    .faculty-section:first-of-type { margin-top: 0; }
    .faculty-section h3 { margin: 0 0 14px; font-family: var(--report-serif); font-size: 22px; font-weight: 600; }
    .faculty-grid { display: grid; grid-template-columns: 1fr; gap: 14px; }
    .faculty-card { display: flex; gap: 14px; min-height: 156px; border: 1px solid var(--hairline); border-radius: var(--radius); background: white; overflow: hidden; }
    .faculty-photo { flex: 0 0 152px; background: #edf0f5; }
    .faculty-photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .faculty-panel { display: flex; flex: 1; min-width: 0; flex-direction: column; padding: 16px 18px 14px; }
    .faculty-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
    .faculty-head h3 { margin: 0; font-size: 21px; line-height: 1.1; }
    .faculty-tag { color: var(--champagne); font-size: 12px; font-weight: 600; }
    .faculty-desc { margin: 0; color: var(--ink); opacity: .82; font-size: 13px; line-height: 1.72; }
    .faculty-metrics { display: flex; gap: 24px; margin-top: auto; padding-top: 12px; border-top: 1px solid var(--hairline); }
    .faculty-metric-label { display: block; color: var(--muted); font-size: 11px; }
    .faculty-metric-value { display: block; margin-top: 2px; color: #596273; font-size: 16px; font-weight: 600; white-space: nowrap; }
    .closing { display: flex; flex-direction: column; justify-content: space-between; min-height: 680px; }
    .closing-main { text-align: center; margin: auto 0; padding: 40px 0; }
    .closing-main h2 { margin: 0 0 24px; font-family: var(--report-serif); font-size: 48px; font-weight: 500; letter-spacing: .06em; }
    .closing-divider { width: 40px; height: 1px; background: var(--champagne); margin: 0 auto 20px; }
    .closing-thanks { margin-bottom: 12px; font-size: 12px; letter-spacing: .22em; text-transform: uppercase; }
    .closing-note { margin: 0; color: var(--muted); font-size: 14px; }
    .closing-footer-left { color: var(--muted); font-size: 13px; line-height: 1.7; }
    @media (max-width: 780px) {
      .document { padding: 0; }
      .page { min-height: auto; padding: 38px 24px; margin-bottom: 0; }
      .page::before { inset: 14px; }
      .cover-student-name { font-size: 64px; }
      .cover-footer, .closing-footer { grid-template-columns: 1fr; }
      .faculty-grid { grid-template-columns: 1fr; }
      .faculty-card { flex-direction: row; }
    }
  </style>
</head>
<body>
  <main class="document">
    <section class="page cover">
      <div class="cover-lines"></div>
      <div class="brand">
        <div class="cover-brandline">
          <div class="brand-mark">${esc(report.brandName)}</div>
          <div class="brand-en">${esc(report.brandEnglish)}</div>
        </div>
      </div>
      <div class="cover-main">
        <h1 class="cover-student-name">${esc(report.studentName)}</h1>
        <div class="cover-ref-divider"></div>
        <div class="cover-report-title">课时费明细</div>
        <div class="cover-month-block">
          <strong>${esc(report.monthLabel)}</strong>
        </div>
      </div>
      <div class="cover-footer">
        <div>
          <div class="cover-footer-meta">Tuition Detail</div>
          <div class="cover-footer-date">${esc(report.monthEnglish)}</div>
        </div>
        <div class="cover-footer-amount">
          <span class="section-label">本期课时费</span>
          <strong>${formatMoney(report.totals.payableAmount)}</strong>
        </div>
      </div>
    </section>

    <section class="page">
      <header class="page-head">
        <div>
          <div class="kicker">Billing Detail</div>
          <h2>课程明细</h2>
        </div>
        <div class="page-num">01 / ${String(sectionCount).padStart(2, "0")}</div>
      </header>
      <table>
        <thead>
          <tr>
            <th>课程</th>
            <th>课时</th>
            <th>课时单价</th>
            <th>原课时费</th>
            <th>计费说明</th>
            <th>应付课时费</th>
          </tr>
        </thead>
        <tbody>${renderCourseRows(report)}</tbody>
      </table>
      ${report.courseLines.some((line) => line.isLeave && line.payableAmount > 0) ? '<p class="billing-notes">临时请假时，老师已为本节课预留授课时间，因此会按请假时间收取部分课时费。</p>' : ""}
      ${displayedLineTotal !== roundYuan(report.totals.payableAmount) ? '<p class="billing-notes">明细金额四舍五入到元，应付合计按取整前的金额加总后计算。</p>' : ""}
      ${renderTotalRow(report)}
    </section>

    ${calendars.map((calendar, index) => `
    <section class="page">
      <header class="page-head">
        <div>
          <div class="kicker">Course Schedule</div>
          <h2>${esc(calendar.monthLabel)}课表</h2>
        </div>
        <div class="page-num">${String(index + 2).padStart(2, "0")} / ${String(sectionCount).padStart(2, "0")}</div>
      </header>
      ${renderCalendar(calendar)}
      <div class="legend">
        <span><i></i>正常课程</span>
        ${calendar.cells.some((cell) => cell.lessons?.some((lesson) => lesson.isLeave)) ? '<span class="leave"><i></i>临时请假、病假或取消</span>' : ""}
        ${calendar.cells.some((cell) => cell.lessons?.some((lesson) => lesson.isPromo)) ? '<span class="promo"><i></i>试听、赠课、模拟考试</span>' : ""}
      </div>
    </section>
    `).join("")}

    <section class="page">
      <header class="page-head">
        <div>
          <div class="kicker">Faculty Team</div>
          <h2>师资团队</h2>
        </div>
        <div class="page-num">${String(sectionCount - 1).padStart(2, "0")} / ${String(sectionCount).padStart(2, "0")}</div>
      </header>
${facultySections}
    </section>

    <section class="page closing">
      <div class="closing-brandline">
        <div class="brand-mark">${esc(report.brandName)}</div>
        <div class="brand-en">${esc(report.brandEnglish)}</div>
      </div>
      <div class="closing-main">
        <h2>感谢信任</h2>
        <div class="closing-divider"></div>
        <div class="closing-thanks">THANK YOU</div>
        <p class="closing-note">教育是一场长期主义的同行</p>
      </div>
      <div class="closing-footer">
        <div class="closing-footer-left">
          <div>${esc(report.monthLabel)}</div>
          <div>课时费明细</div>
        </div>
        <div class="closing-footer-amount"><span class="section-label">本期课时费</span>${formatMoney(report.totals.payableAmount)}</div>
      </div>
    </section>
  </main>
</body>
</html>`;
}
