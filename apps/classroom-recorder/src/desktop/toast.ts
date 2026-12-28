import './styles.css';
import { call, isMeeting, subscribe, type AppState } from './bridge';
import { MIC_SVG } from './format';

const el = document.querySelector<HTMLDivElement>('#toast')!;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => el.querySelector<T>(s)!;
$('#toastTopIcon').innerHTML = MIC_SVG;
$('#toastHeadIcon').innerHTML = MIC_SVG;

const topBar = $('#toastTop');
const topTitle = $<HTMLButtonElement>('#toastTopTitle');
const topWho = $('#toastWho');
const topSuffix = $('#toastSuffix');
const headBar = $('#toastHead');
const titleEl = $('#toastTitle');
const bodyEl = $('#toastBody');
const actionsEl = $('#toastActions');
const copyBtn = $<HTMLButtonElement>('#toastCopy');
const viewBtn = $<HTMLButtonElement>('#toastView');
const noteEl = $('#toastNote');

let S: AppState | null = null;
let shown = '';
let closeTimer = 0;
let hideTimer = 0;
let hoverCountdown = false;
let hovering = false;

function clearTimers() {
  if (closeTimer) { window.clearTimeout(closeTimer); closeTimer = 0; }
  if (hideTimer) { window.clearTimeout(hideTimer); hideTimer = 0; }
}

function close(delay: number, key = shown) {
  clearTimers();
  hoverCountdown = false;
  closeTimer = window.setTimeout(() => {
    if (shown !== key) return;
    el.classList.add('hidden');
    hideTimer = window.setTimeout(() => {
      if (shown !== key) return;
      void call('hide_toast');
    }, 450); // 等滑出动画结束再隐藏窗口
  }, delay);
}

/** 有 AI 提醒点完「复制总结」后：12 秒自动收起，鼠标悬停暂停、移出后重置 3 秒收起 */
function armRiskAutoClose(ms: number, key = shown) {
  clearTimers();
  hoverCountdown = true;
  if (hovering) return;
  closeTimer = window.setTimeout(() => {
    if (shown !== key || hovering) return;
    close(0, key);
  }, ms);
}

el.addEventListener('mouseenter', () => {
  hovering = true;
  if (hoverCountdown && closeTimer) {
    window.clearTimeout(closeTimer);
    closeTimer = 0;
  }
});

el.addEventListener('mouseleave', () => {
  hovering = false;
  if (hoverCountdown && shown) {
    armRiskAutoClose(3000, shown);
  }
});

subscribe(s => {
  S = s;
  const t = s.toast;
  if (!t) {
    clearTimers();
    hoverCountdown = false;
    shown = '';
    el.classList.add('hidden');
    return;
  }
  const kind = t.kind ?? 'summary';
  const riskCount = kind === 'summary' && !t.meeting ? Math.max(0, Number(t.riskCount ?? 0)) : 0;
  const who = t.who ?? t.title ?? '';
  const suffix = t.suffix ?? t.body ?? '';
  const key = `${t.lessonId}\n${kind}\n${who}\n${suffix}\n${riskCount}`;
  if (key === shown) return;
  clearTimers();
  hoverCountdown = false;
  shown = key;
  noteEl.hidden = true;
  noteEl.textContent = '';

  const isSummary = kind === 'summary';
  const isPause = kind === 'pause';
  const isUpdated = kind === 'updated';
  const meeting = Boolean(t.meeting) || isMeeting(s.lessons.find(l => l.id === t.lessonId));

  el.classList.toggle('compact', isSummary);
  topBar.hidden = !isSummary;
  headBar.hidden = isSummary;
  titleEl.hidden = isSummary;
  bodyEl.hidden = isSummary;

  if (isSummary) {
    topWho.textContent = t.who ?? t.title;
    topSuffix.textContent = t.suffix ?? '';
    topTitle.title = meeting ? '打开主窗口查看会议纪要' : '打开主窗口查看总结';
    const hasRisk = !meeting && riskCount > 0;
    copyBtn.textContent = meeting ? '复制纪要' : '复制总结';
    copyBtn.className = hasRisk ? '' : 'primary';
    viewBtn.textContent = hasRisk ? `查看 ${riskCount} 条 AI 提醒` : meeting ? '查看纪要' : '查看总结';
    viewBtn.className = hasRisk ? 'primary' : '';
    actionsEl.style.display = '';
  } else {
    titleEl.textContent = t.title;
    bodyEl.textContent = t.body;
    copyBtn.textContent = isPause ? '继续录' : '复制总结';
    copyBtn.className = 'primary';
    viewBtn.textContent = '查看';
    viewBtn.className = '';
    actionsEl.style.display = isUpdated ? 'none' : '';
  }

  // 先隐藏态排版量高 → Rust fit_toast 精准定位并显示 → 再滑入动画，零闪跳
  el.classList.add('hidden');
  requestAnimationFrame(async () => {
    if (shown !== key) return;
    const height = Math.ceil(el.getBoundingClientRect().height) + 24;
    await call('fit_toast', { height }).catch(() => {});
    if (shown !== key) return;
    requestAnimationFrame(() => {
      if (shown !== key) return;
      el.classList.remove('hidden');
      if (isUpdated) close(8000, key);
    });
  });
});

copyBtn.addEventListener('click', async () => {
  const t = S?.toast;
  if (!t) return;
  const key = shown;
  if (t.kind === 'pause') return void call('resume_recording'); // Rust 继续录时会收起这条通知
  const text = (S!.lessons.find(l => l.id === t.lessonId)?.summary ?? '').trim();
  if (!text) {
    void call('open_main', { lessonId: t.lessonId });
    close(0, key);
    return;
  }
  const hasRisk = (t.kind ?? 'summary') === 'summary' && !t.meeting && (t.riskCount ?? 0) > 0;
  try {
    await call('copy_summary', { lessonId: t.lessonId, text });
    if (shown !== key) return;
    copyBtn.textContent = '已复制 ✓';
    noteEl.hidden = true;
  } catch {
    if (shown !== key) return;
    copyBtn.textContent = '已复制 ✓';
    noteEl.textContent = '已复制（云端同步稍后重试）';
    noteEl.hidden = false;
  }
  if (hasRisk) armRiskAutoClose(12_000, key);
  else close(900, key);
});

const onDismiss = () => close(0, shown);
$('#toastClose').addEventListener('click', onDismiss);
$('#toastTopClose').addEventListener('click', onDismiss);

topTitle.addEventListener('click', () => {
  const t = S?.toast;
  if (!t || (t.kind ?? 'summary') !== 'summary') return;
  void call('open_main', { lessonId: t.lessonId });
  close(0, shown);
});

viewBtn.addEventListener('click', () => {
  const t = S?.toast;
  if (!t) return;
  const hasRisk = (t.kind ?? 'summary') === 'summary' && !t.meeting && (t.riskCount ?? 0) > 0;
  if (hasRisk) {
    void call('open_risks', { lessonId: t.lessonId });
  } else {
    void call('open_main', { lessonId: t.lessonId });
  }
  close(0, shown);
});
