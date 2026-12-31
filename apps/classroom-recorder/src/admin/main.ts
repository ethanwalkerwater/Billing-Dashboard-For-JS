/**
 * 菁仕课堂后台（/classroom/admin/）：
 * - 课程：录音、转写、家长总结、学情报告（报告直接嵌线上 report.html）
 * - 总结风格：每位老师自己的家长总结写法（老师改自己的，超级管理员改任何人的），用这位老师的课试写后保存
 * - 提示词：草稿只存在本机浏览器，试生成时草稿和线上各跑一次对比；「应用到全部老师」才写入新版本
 * 接口：classroom-api 的 /admin/*，飞书登录后 token 放 localStorage。
 */
import './styles.css';
import { coverage } from '../transcript-coverage';
import { keepPages } from '../web/offline';
import * as snapshot from '../web/snapshot';
import { createRisksController, type RiskDetail, type RiskListRow, type RisksBootPrefetch } from './risks';
import {
  buildAudioSignPayload,
  DEFAULT_CAPS,
  IOS_HELP_HTML,
  MANUAL_ICON,
  displayState,
  downloadAudioHref,
  effectiveNeedsUploadCount,
  formatEta,
  formatMB,
  formatPlanHours,
  friendlyApiError,
  inspectAudioFile,
  isIosUa,
  openConfirmUploadDialog,
  openDangerConfirmDialog,
  openReselectResumeDialog,
  openRollbackDialog,
  originalLabel,
  renderBadge,
  renderEmptyCard,
  renderListAction,
  renderPlayerCard,
  renderPreviewReportCard,
  renderProgressCard,
  renderSrcTag,
  renderSyncFoot,
  renderTopAlert,
  renderUnrecordedBox,
  renderWaitingCard,
  renderWebviewBanner,
  shanghaiTimeRange,
  truncateFileNameKeepExt,
  UploadTrayController,
  waitingForUpload,
  type ActiveManualUpload,
  type Archive,
  type AudioSignRes,
  type Detail,
  type LessonsPage,
  type Row,
  type Stage,
  type Stats,
  type VersionPreview,
} from './manual';
import {
  computeHead64Hash,
  IncrementalSha256,
  isCheckpointCommitReady,
  isOtherTabUploading,
  ManualUploadEngine,
  matchesCheckpoint,
  readCheckpoint,
  removeCheckpoint,
  type ApiErrorLike,
  type LocalUploadJob,
  type UploadCheckpoint,
} from './upload';

interface Prompts { rules: string; parent: string; report: string; meeting: string }
interface Version extends Prompts { version: number; createdAt: number; createdBy: string }
interface Result { parentSummary: string; reportData: unknown }
interface Out { busy?: string; error?: string; label?: string; at?: number; meeting?: boolean; draft?: Result | string; live?: Result | string }

const API = '/classroom-api';
const TOKEN_KEY = 'classroom-admin-token';
const DRAFT_KEY = 'classroom-admin-draft';
const KEYS = ['parent', 'report', 'rules', 'meeting'] as const;
const KEY_NAMES: Record<keyof Prompts, string> = { parent: '家长总结', report: '学情报告', rules: '通用规则', meeting: '会议纪要' };
const UPLOAD_CHUNK = 1_000_000;

const ICON = {
  lessons: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/></svg>',
  risks: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="m10 8.5 5 3.5-5 3.5z"/></svg>',
  prompts: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  dl: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>',
  copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  search: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  hist: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>',
  open: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  chev: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m7 10 5 5 5-5"/></svg>',
  people: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/></svg>',
  edit: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  style: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>',
  spark: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/></svg>',
};

const app = document.getElementById('app')!;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector(selector) as T;
const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const store = {
  get: (key: string) => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* 隐私模式：草稿不保留 */ } },
  del: (key: string) => { try { localStorage.removeItem(key); } catch { /* 同上 */ } },
};
const dateFmt = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const when = (ms: number) => {
  const p = Object.fromEntries(dateFmt.formatToParts(ms).map((part) => [part.type, part.value]));
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const vname = (v: Version) => (v.version ? `v${v.version}` : '默认');

/** 右下角提示；带 action 时多一个按钮（如「撤销」），停留久一点 */
function toast(message: string, action?: { label: string; run: () => void }) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = message;
  if (action) {
    const btn = document.createElement('button');
    btn.textContent = action.label;
    btn.onclick = () => { el.remove(); action.run(); };
    el.append(btn);
  }
  document.body.append(el);
  setTimeout(() => el.remove(), action ? 8000 : 2600);
}
async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制${what}`);
  } catch {
    toast('复制失败，请手动选择文本');
  }
}

// ---------- 登录与接口 ----------

const RISK_NEXT_RE = /^\/risks(?:\/(?:rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16}))?$/;
const validRiskNext = (raw: string | null | undefined) => (raw && RISK_NEXT_RE.test(raw) ? raw : '');

const tokenMatch = location.hash.match(/^#token=([\w-]+)(?:&next=([^&]+))?$/);
const hashToken = tokenMatch?.[1];
if (hashToken) {
  store.set(TOKEN_KEY, hashToken);
  let nextPath = '';
  if (tokenMatch?.[2]) {
    try { nextPath = validRiskNext(decodeURIComponent(tokenMatch[2])); } catch { /* 忽略畸形编码 */ }
  }
  history.replaceState(null, '', location.pathname + (nextPath ? `#${nextPath}` : '')); // 在 /admin/boot 前同步还原回跳 hash
}
let token = store.get(TOKEN_KEY) ?? hashToken ?? '';

function showLogin() {
  const curNext = validRiskNext(location.hash.replace(/^#/, ''));
  const loginHref = `${API}/admin/login${curNext ? `?next=${encodeURIComponent(curNext)}` : ''}`;
  app.innerHTML = `<div class="login"><div class="card">
    <div class="brand" style="padding:0"><div class="logo">菁</div>菁仕课堂后台</div>
    <p class="muted" style="margin:0">老师登录后看自己的课程和会议，可以改转写和报告</p>
    <a class="btn pri" href="${loginHref}">用飞书登录</a></div></div>`;
}
function logout(clearHash = true) {
  uploads.onLogout();
  risks.reset();
  keepView(null);
  if (store.get(TOKEN_KEY) === token) store.del(TOKEN_KEY); // 别的标签页可能已经换人登录，不动他的
  token = '';
  void snapshot.clear();
  if (clearHash && location.hash) history.replaceState(null, '', location.pathname);
  showLogin();
}

async function apiRaw<T = any>(path: string, init: RequestInit = {}): Promise<{ body: T; etag: string; unchanged: boolean }> {
  const extraHeaders = (init.headers as Record<string, string>) || {};
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...extraHeaders };
  if (Object.prototype.hasOwnProperty.call(extraHeaders, 'x-view-as')) {
    if (!extraHeaders['x-view-as']) delete headers['x-view-as'];
  } else if (viewAs) {
    headers['x-view-as'] = viewAs.openId;
  }
  if (typeof init.body === 'string') headers['content-type'] = 'application/json';
  const response = await fetch(API + path, { ...init, headers });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401) {
    if (token) logout(false); // 登录失效保留当前合规 hash，重新登录后回到原课程
    throw new Error('登录已失效，请重新登录');
  }
  if (!response.ok) throw Object.assign(new Error(body.message || `请求失败（${response.status}）`), { code: body.error as string | undefined, status: response.status, body });
  return { body: body as T, etag: response.headers.get('etag') ?? '', unchanged: response.headers.get('x-unchanged') === '1' };
}
async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  return (await apiRaw<T>(path, init)).body;
}
/**
 * 先画本机存的上一份，云端的到了再画一次（old = 画的是旧的）；paint 返回 false = 这份已经过时，不存。
 * 本机快照带 etag 时用 x-etag 校验：云端没变化只回几十字节，不再重画也不重写缓存。
 * 云端没连上就留着旧的并一直说明；云端说没有、不给看，旧的也撤掉。
 * keep = 存之前去掉不能留的内容（几小时就过期的录音链接）；onUnchanged = 内容未变但有附加字段（如新录音链接）时补上
 */
async function show<T>(path: string, paint: (body: T, old: boolean) => boolean | void, keep: (body: T) => T = (body) => body, onUnchanged?: (extra: Record<string, any>) => void): Promise<void> {
  const key = keyOf(path);
  const here = () => Boolean(token) && key === keyOf(path); // 路上退出或换了视角，这份就不画也不存
  snapshot.stale(false);
  const entry = await snapshot.readEntry<T>(key);
  if (!here()) return;
  let old = entry?.data;
  try { if (old) paint(old, true); } catch (error) { console.error(error); old = undefined; } // 旧版页面存的、登录过期的：等云端
  const asking = apiRaw<T>(path, old && entry?.etag ? { headers: { 'x-etag': entry.etag } } : {});
  asking.catch(() => { /* 下面会等它 */ });
  let res: { body: T; etag: string; unchanged: boolean };
  try {
    res = await (old ? snapshot.whileUpdating(asking) : asking);
  } catch (error) {
    if (!here()) return;
    if (snapshot.refused(error)) void snapshot.drop(key);
    else if (old) return void snapshot.stale(true);
    throw error;
  }
  if (!here()) return;
  if (res.unchanged) return void onUnchanged?.(res.body as Record<string, any>);
  if (paint(res.body, false) !== false) void snapshot.write(key, keep(res.body), res.etag);
}
const keyOf = (path: string) => `${viewAs?.openId ?? ''} ${path}`;
const post = <T = any>(path: string, data: unknown) => api<T>(path, { method: 'POST', body: JSON.stringify(data) });

let main: HTMLElement;
/** 超级管理员看全部、管提示词和管理员；老师只看自己的。超级管理员可以切到某位老师的视角，这时界面和权限都按老师来 */
let isAdmin = false;
let realAdmin = false;
let myName = '';
let myOpenId = '';
let viewAs: { openId: string; name: string } | null = (() => {
  try { return JSON.parse(sessionStorage.getItem('classroom-admin-view') ?? 'null'); } catch { return null; }
})();
let teacherList: { openId: string; name: string }[] = [];
interface LessonPerson { teacherName: string; teacherOpenId: string; student: string }
let allPeople: LessonPerson[] = [];
let teacherListFailed = false;
let needPeople = true;

function keepView(next: typeof viewAs) {
  viewAs = next;
  try { if (next) sessionStorage.setItem('classroom-admin-view', JSON.stringify(next)); else sessionStorage.removeItem('classroom-admin-view'); } catch { /* 隐私模式：只在这一页有效 */ }
}
function setView(next: typeof viewAs) {
  if (uploads.hasLive() && !confirm('还有录音在上传，切换视角不会中断上传，继续？')) {
    const sel = $<HTMLSelectElement>('#viewAs');
    if (sel) sel.value = viewAs?.openId ?? '';
    const rsel = $<HTMLSelectElement>('#riskViewAs');
    if (rsel) rsel.value = viewAs?.openId ?? '';
    return;
  }
  risks.reset();
  keepView(next);
  isAdmin = realAdmin && !viewAs;
  Object.assign(list, { rows: [], page: null, q: '', stage: '', kind: '', teacher: '', student: '' });
  shell(myName);
  if (location.hash.startsWith('#/risks')) {
    if (location.hash !== '#/risks') history.replaceState(null, '', `${location.pathname}#/risks`);
  } else if (location.hash.replace(/^#\/?/, '') && location.hash !== '#/lessons') {
    history.replaceState(null, '', location.pathname);
  }
  route();
}

const viewOptions = () => `<option value="">全部老师（超级管理员）</option>
  ${teacherList.map((t) => `<option value="${esc(t.openId)}" ${viewAs?.openId === t.openId ? 'selected' : ''}>${esc(t.name)} 的视角</option>`).join('')}`;
function shell(name: string) {
  app.innerHTML = `<div class="app">
    <aside>
      <div class="brand"><div class="logo">菁</div><span>菁仕课堂后台</span></div>
      <a class="nav" href="#/lessons" data-nav="lessons">${ICON.lessons}课程<span class="cnt" id="navCnt" title="待上传录音的课程数"></span></a>
      <a class="nav" href="#/risks" data-nav="risks">${ICON.risks}课堂回看</a>
      <a class="nav" href="#/styles" data-nav="styles">${ICON.style}总结风格</a>
      ${isAdmin ? `<a class="nav" href="#/prompts" data-nav="prompts">${ICON.prompts}提示词</a>
      <a class="nav" href="#/admins" data-nav="admins">${ICON.people}管理员</a>` : ''}
      ${realAdmin ? `<label class="view">查看视角<select id="viewAs">${viewOptions()}</select></label>` : ''}
      <div class="me"><span>${esc(name)}<small>${realAdmin ? '超级管理员' : '老师'}</small></span><button id="logout">退出</button></div>
    </aside>
    <main id="main"></main></div>`;
  main = $('#main');
  updateNavCounts();
}

const risks = createRisksController({
  main: () => main,
  api,
  esc,
  when,
  mmss,
  myOpenId: () => myOpenId,
  myName: () => myName,
  realAdmin: () => realAdmin,
  viewAs: () => viewAs,
  viewOptions,
  logout,
  isCurrentRoute: (seq) => Boolean(token) && seq === routeSeq,
});

// ---------- 手动上传引擎、全局文件选择器与托盘 ----------

const manualPicker = document.createElement('input');
manualPicker.type = 'file';
manualPicker.id = 'manualPicker';
manualPicker.hidden = true;
document.body.append(manualPicker);

interface PickContext {
  lessonId: string;
  isReplace: boolean;
  staysOnList: boolean;
  resumeCheckpoint?: UploadCheckpoint | null;
  abandonOldUid?: string;
}
let pickCtx: PickContext | null = null;
let currentRouteDetailId: string | null = null;

const uploads = new ManualUploadEngine({
  api,
  getToken: () => token,
  getViewAs: () => viewAs?.openId ?? '',
  baseTitle: '菁仕课堂后台',
  onCommitted: (lessonId, upload) => {
    toast('录音已上传 ✓ 现在可以关掉页面，好了飞书会通知你');
    void snapshot.drop(keyOf(`/admin/lessons/${lessonId}`));
    void snapshot.drop(keyOf('/admin/lessons?'));
    void snapshot.drop(keyOf('/admin/boot?lessons=1'));
    if (detail && detail._id === lessonId && currentRouteDetailId === lessonId) {
      detail.activeManualUpload = upload;
      if (!dirty()) paintLesson(detail);
      else refreshDetailProgressSlot();
    } else if ($('#rows')) {
      void loadLessons().catch(() => { /* 忽略列表静默刷新失败 */ });
    }
  },
  onServerRejected: (lessonId, err) => {
    toast(friendlyApiError(err));
    if (currentRouteDetailId === lessonId) {
      void reopen(lessonId, { expectedRouteSeq: routeSeq }).catch(() => { /* 忽略 */ });
    } else {
      void snapshot.drop(keyOf(`/admin/lessons/${lessonId}`));
      if ($('#rows')) void loadLessons().catch(() => { /* 忽略 */ });
    }
  },
  onToast: (msg) => toast(msg),
});

const tray = new UploadTrayController({
  onResume: (lessonId) => void handleResumeAction(lessonId),
});

function patchListRowProgress(job: LocalUploadJob): boolean {
  const tr = document.querySelector<HTMLElement>(`#rows tr[data-id="${CSS.escape(job.lessonId)}"]`);
  const card = document.querySelector<HTMLElement>(`#mList .m-card[data-id="${CSS.escape(job.lessonId)}"]`);
  const expectedKey = job.status === 'committing' ? 'local-committing' : 'local-uploading';
  if (tr && tr.dataset.stateKey !== expectedKey) return false;
  if (card && card.dataset.stateKey !== expectedKey) return false;
  if (!tr && !card) return true;
  const text = job.status === 'committing' ? '正在确认…' : `上传中 ${job.pct}%`;
  if (tr) {
    const btxt = tr.querySelector<HTMLElement>('.badge-text');
    if (btxt) btxt.textContent = text;
    const bar = tr.querySelector<HTMLElement>('.inline-bar i');
    if (bar) bar.style.width = `${job.pct}%`;
    const prog = tr.querySelector<HTMLElement>('.inline-prog');
    if (prog) prog.title = text;
  }
  if (card) {
    const btxt = card.querySelector<HTMLElement>('.badge-text');
    if (btxt) btxt.textContent = text;
    const bar = card.querySelector<HTMLElement>('.m-prog-bar');
    if (bar) bar.style.width = `${job.pct}%`;
  }
  return true;
}

function patchDetailProgressCard(job: LocalUploadJob): boolean {
  const card = document.querySelector<HTMLElement>('#manualProgressSlot .proc-card');
  if (!card || card.dataset.progState !== job.status) return false;
  const badgeText = document.querySelector<HTMLElement>('#detailBadgeSlot .badge-text');
  if (badgeText) badgeText.textContent = job.status === 'committing' ? '正在确认…' : `上传中 ${job.pct}%`;
  const pctEl = card.querySelector<HTMLElement>('.prog-pct');
  if (pctEl) pctEl.textContent = `${job.pct}%`;
  const bar = card.querySelector<HTMLElement>('.bar-fg');
  if (bar) bar.style.width = `${job.pct}%`;
  const meta = card.querySelector<HTMLElement>('.prog-meta');
  if (meta) {
    if (job.status === 'uploading') {
      meta.textContent = `已传 ${formatMB(job.displayedBytes ?? job.offset)} / ${formatMB(job.sizeBytes)} · ${formatEta(job.etaSec)}`;
    } else if (job.status === 'retrying') {
      meta.textContent = `网络不稳，${job.retryInSec} 秒后自动重试（第 ${job.retryCount}/3 次）`;
    }
  }
  return true;
}

function listRowStateKey(r: Row, owner: string, ownerReady: boolean): string {
  const job = uploads.getJob(r._id);
  const other = isOtherTabUploading(r._id, owner, Boolean(job));
  const cp = !job && r.activeManualUpload?.status === 'signing' ? readCheckpoint(r._id, owner) : null;
  const st = displayState(r, job, { otherTabUploading: other, ownerReady, checkpoint: cp });
  const sub = st.key === 'interrupted'
    ? (job?.file ? 'mem' : cp ? 'cp' : 'other')
    : '';
  return `${st.key}:${sub}`;
}

uploads.onProgress((job) => {
  tray.patchProgress(uploads.getAllJobs(), currentRouteDetailId);
  if ($('#rows')) {
    if (!patchListRowProgress(job)) paintRows(list.rows, list.more, list.page);
  } else if (detail && currentRouteDetailId === detail._id && detail._id === job.lessonId) {
    if (!patchDetailProgressCard(job)) refreshDetailProgressSlot();
  }
});

uploads.onChange(() => {
  updateNavCounts();
  tray.render(uploads.getAllJobs(), currentRouteDetailId);
  if ($('#rows')) {
    const owner = uploads.getOwnerSync();
    const ownerReady = uploads.isOwnerReady();
    let changed = false;
    for (const r of list.rows) {
      const tr = document.querySelector<HTMLElement>(`#rows tr[data-id="${CSS.escape(r._id)}"]`);
      if (!tr || tr.dataset.stateSig !== listRowStateKey(r, owner, ownerReady)) {
        changed = true;
        break;
      }
    }
    if (changed) paintRows(list.rows, list.more, list.page);
  } else if (detail && currentRouteDetailId === detail._id) {
    refreshDetailProgressSlot();
  }
});

let routeSeq = 0;
function route(first?: { rows: Row[]; more: boolean; page?: LessonsPage | null }, riskPrefetch?: RisksBootPrefetch) {
  const mySeq = ++routeSeq;
  risks.teardownAudio();
  document.querySelector('.toast')?.remove(); // 撤销只对当前页面有效
  snapshot.stale(false);
  let [, page = 'lessons', id] = location.hash.match(/^#\/(lessons|risks|styles|prompts|admins)(?:\/(rec\w+|adhoc-[0-9a-f]{16}|merged-[0-9a-f]{16}))?/) ?? [];
  const riskId = page === 'risks' && id && /^(?:rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16})$/.test(id) ? id : undefined;
  if (!isAdmin && page !== 'lessons' && page !== 'risks' && page !== 'styles') page = 'lessons';
  currentRouteDetailId = page === 'lessons' && id ? id : null;
  if (!currentRouteDetailId) {
    previewSlot = null;
    previewDoc = null;
    previewLoading = false;
    versionStale = false;
    lastDetailProgressSig = '';
  }
  document.querySelectorAll('[data-nav]').forEach((a) => a.toggleAttribute('aria-current', false));
  document.querySelector(`[data-nav="${page}"]`)?.setAttribute('aria-current', 'page');
  tray.render(uploads.getAllJobs(), currentRouteDetailId);
  const run = page === 'risks'
    ? risks.open(riskId, mySeq, riskPrefetch)
    : (page === 'styles' ? showStyles() : page === 'prompts' ? showPrompts() : page === 'admins' ? showAdmins() : id ? showLesson(id) : showLessons(first))
        .then(viewBanner);
  run.catch((error: Error) => { if (token && mySeq === routeSeq) main.innerHTML = `<div class="card empty err">${esc(error.message)}</div>`; });
}

/** 切视角横幅：每次整页重绘后补上 */
function viewBanner() {
  if (viewAs && !main.querySelector('.viewas[data-viewas]')) {
    main.insertAdjacentHTML('afterbegin', `<div class="viewas" data-viewas="1">正在以 <b>${esc(viewAs.name)}</b> 的视角查看，看到和能改的都和这位老师一样；上传的录音归属这位老师，并记录你为代传人<button class="btn sm" id="viewExit">回到超级管理员</button></div>`);
  }
}

// ---------- 课程列表 ----------

/** 表头筛选：空字符串 = 全部 */
const list = {
  rows: [] as Row[],
  page: null as LessonsPage | null,
  q: '',
  stage: '',
  kind: '',
  teacher: '',
  student: '',
  more: false,
  seq: 0,
};
type FilterKey = 'stage' | 'kind' | 'teacher' | 'student';
const FILTER_KEYS: FilterKey[] = ['teacher', 'student', 'kind', 'stage'];
const STAGES: [string, string][] = [
  ['needs-upload', '待上传'],
  ['unrecorded', '未录音'],
  ['waiting', '等待上传'],
  ['processing', '处理中'],
  ['done', '已完成'],
  ['recording', '录制中'],
  ['empty', '未计入'],
  ['failed', '失败'],
];
const KINDS: [string, string][] = [['lesson', '课程'], ['meeting', '会议'], ['merged', '合并反馈']];

let autoSyncedSession = false;
let scheduleSyncing = false;
let scheduleCooldownUntil = 0;
let scheduleCooldownTimer = 0;

function scheduleCooldownSec(): number {
  return Math.max(0, Math.ceil((scheduleCooldownUntil - Date.now()) / 1000));
}

function startScheduleCooldown(sec: number) {
  scheduleCooldownUntil = Date.now() + sec * 1000;
  clearInterval(scheduleCooldownTimer);
  scheduleCooldownTimer = window.setInterval(() => {
    const left = scheduleCooldownSec();
    renderSyncFootSlot();
    if (left <= 0) {
      clearInterval(scheduleCooldownTimer);
      scheduleCooldownTimer = 0;
    }
  }, 1000);
  renderSyncFootSlot();
}

function renderSyncFootSlot() {
  const el = $('#syncFoot');
  if (!el) return;
  el.innerHTML = renderSyncFoot(list.page, {
    isAllAdmin: isAdmin,
    syncing: scheduleSyncing,
    cooldownSec: scheduleCooldownSec(),
  });
}

async function triggerScheduleSync(force: boolean) {
  if (scheduleSyncing) return;
  scheduleSyncing = true;
  renderSyncFootSlot();
  try {
    const res = await post<{ changed: boolean; syncedAt: number }>('/admin/schedule-sync', { force });
    if (list.page) {
      list.page = { ...list.page, syncedAt: res.syncedAt, stale: false };
    }
    if (force) toast(res.changed ? '已从飞书课表同步最新排课' : '课表没有变化');
    if (res.changed) {
      void snapshot.drop(keyOf('/admin/boot?lessons=1'));
      void snapshot.drop(keyOf(lessonsQueryPath()));
      if ($('#rows')) await loadLessons();
    }
  } catch (err) {
    const apiErr = err as ApiErrorLike;
    if (apiErr.code === 'RATE_LIMITED' || apiErr.status === 429) {
      const retryAfter = Number(apiErr.body?.retryAfterSec) || 60;
      if (list.page) {
        const fallbackSyncedAt = Math.max(0, Date.now() - Math.max(0, 60 - retryAfter) * 1000);
        const bodySyncedAt = Number(apiErr.body?.syncedAt);
        const effectiveSyncedAt = Number.isFinite(bodySyncedAt) && Date.now() - bodySyncedAt < 3_600_000
          ? bodySyncedAt
          : fallbackSyncedAt;
        list.page = { ...list.page, syncedAt: effectiveSyncedAt, stale: false };
      }
      toast(apiErr.message || '课表刚刚更新过，已是最新');
      startScheduleCooldown(retryAfter);
    } else if (force) {
      toast(friendlyApiError(apiErr));
    }
  } finally {
    scheduleSyncing = false;
    renderSyncFootSlot();
  }
}

function currentNeedsUploadCount(): number {
  const base = list.page?.counts?.needsUpload ?? 0;
  return effectiveNeedsUploadCount(base, uploads.getAllJobs(), list.rows);
}

function updateNavCounts() {
  const n = currentNeedsUploadCount();
  const navCnt = $('#navCnt');
  if (navCnt) navCnt.textContent = n > 0 ? String(n) : '';
  for (const id of ['#todoToggle', '#todoToggleM']) {
    const btn = $<HTMLButtonElement>(id);
    if (!btn) continue;
    const on = list.stage === 'needs-upload';
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('toggle-on', on);
    btn.textContent = n > 0 ? `待上传 ${n}` : '待上传';
  }
}

const badge = (row: Row) => {
  const job = uploads.getJob(row._id);
  const owner = uploads.getOwnerSync();
  const other = isOtherTabUploading(row._id, owner, Boolean(job));
  const cp = !job && row.activeManualUpload?.status === 'signing' ? readCheckpoint(row._id, owner) : null;
  return renderBadge(row, job, { otherTabUploading: other, ownerReady: uploads.isOwnerReady(), checkpoint: cp });
};

/** 有课堂时间档案：实际上课（第一句到最后一句）；否则实际录到的时长，未录音/等待上传显示排课小时 */
const duration = (r: Row) => (
  r.stats
    ? `${Math.round((r.kind === 'merged' ? r.stats.learn + r.stats.brk + r.stats.chat : r.stats.last - r.stats.first) / 60)} 分钟`
    : r.audioSec != null
      ? (r.audioSec < 60 ? `${r.audioSec || '&lt;1'} 秒` : `${Math.round(r.audioSec / 60)} 分钟`)
      : (r.stage === 'unrecorded' || waitingForUpload(r))
        ? `<span class="muted">${formatPlanHours(r.startAt, r.endAt)}</span>`
        : '—'
);
/** 学习时间占上课时间（不含课间）；不到 70% 用琥珀黄 + ▼ 图标（色弱友好） */
const LEARN_SHARE = 0.7;
const share = (r: Row) => (
  r.stats
    ? (r.stats.share < LEARN_SHARE
      ? `<span class="badge b-warn" title="学习时间偏少（低于 70%）">▼ ${Math.round(r.stats.share * 100)}%</span>`
      : `<span>${Math.round(r.stats.share * 100)}%</span>`)
    : '<span class="muted">—</span>'
);

function lessonsQueryPath() {
  const params = new URLSearchParams();
  if (list.q) params.set('q', list.q);
  for (const key of FILTER_KEYS) if (list[key]) params.set(key, list[key]);
  return `/admin/lessons?${params}`;
}

async function loadLessons(append = false) {
  const seq = ++list.seq;
  const params = new URLSearchParams();
  if (list.q) params.set('q', list.q);
  for (const key of FILTER_KEYS) if (list[key]) params.set(key, list[key]);
  if (append && list.rows.length) {
    if (list.page?.nextCursor) params.set('cursor', list.page.nextCursor);
    else params.set('before', String(list.rows.at(-1)!.startAt));
    const { lessons, page } = await api<{ lessons: Row[]; page?: LessonsPage }>(`/admin/lessons?${params}`);
    if (seq === list.seq) {
      const nextPage = page ?? list.page;
      const more = page ? Boolean(page.nextCursor) : lessons.length === 50;
      paintRows(list.rows.concat(lessons), more, nextPage);
    }
    return;
  }
  await show<{ lessons: Row[]; page?: LessonsPage }>(`/admin/lessons?${params}`, ({ lessons, page }, old) => {
    if (seq === list.seq) {
      const more = !old && (page ? Boolean(page.nextCursor) : lessons.length === 50);
      paintRows(lessons, more, page ?? null);
      if (!old && page?.stale && !autoSyncedSession) {
        autoSyncedSession = true;
        void triggerScheduleSync(false);
      }
    }
  }, (b) => b, () => {
    if (seq === list.seq) {
      list.more = list.page ? Boolean(list.page.nextCursor) : list.rows.length === 50;
      if ($('#more')) $('#more').hidden = !list.more;
    }
  });
}

function paintRows(all: Row[], more: boolean, page: LessonsPage | null = list.page) {
  list.rows = all;
  list.more = more;
  list.page = page;
  updateNavCounts();
  renderSyncFootSlot();

  const owner = uploads.getOwnerSync();
  const ownerReady = uploads.isOwnerReady();
  const rows = $('#rows');
  const colSpan = isAdmin ? 9 : 8;
  const filtered = Boolean(list.q || FILTER_KEYS.some((key) => list[key]));
  const onlyNeedsUpload = list.stage === 'needs-upload' && !list.q && !list.kind && !list.teacher && !list.student;
  const emptyMsg = onlyNeedsUpload
    ? '最近 30 天的录音都齐了 ✓'
    : filtered
      ? '没有符合条件的课程'
      : (list.page ? '最近 30 天没有需要处理的课' : '还没有录过课');

  if (rows) {
    rows.innerHTML = list.rows.map((r) => {
      const job = uploads.getJob(r._id);
      const other = isOtherTabUploading(r._id, owner, Boolean(job));
      const cp = !job && r.activeManualUpload?.status === 'signing' ? readCheckpoint(r._id, owner) : null;
      const st = displayState(r, job, { otherTabUploading: other, ownerReady, checkpoint: cp });
      const sig = listRowStateKey(r, owner, ownerReady);
      return `<tr data-id="${esc(r._id)}" data-state-key="${st.key}" data-state-sig="${sig}">
        <td class="mono">${when(r.startAt)}</td>
        <td class="who"><span class="wname" title="${esc(r.student || '—')}">${esc(r.student || '—')}</span></td>
        <td class="course-cell"><span class="cname" title="${esc(r.course)}">${esc(r.course)}</span>${kindTag(r)}${renderSrcTag(r)}</td>
        <td class="col-kind">${r.kind === 'meeting' ? '会议' : r.kind === 'merged' ? '合并反馈' : '课程'}</td>
        ${isAdmin ? `<td class="col-teacher">${esc(r.teacherName)}</td>` : ''}
        <td class="dur-cell muted">${duration(r)}</td>
        <td class="mono col-share">${share(r)}</td>
        <td>${renderBadge(r, job, { otherTabUploading: other, ownerReady, checkpoint: cp })}</td>
        <td class="act-cell">${renderListAction(r, job, { otherTabUploading: other, ownerReady, checkpoint: cp })}</td>
      </tr>`;
    }).join('') || `<tr><td colspan="${colSpan}" class="empty">${emptyMsg}</td></tr>`;
  }

  const mList = $('#mList');
  if (mList) {
    mList.innerHTML = list.rows.map((r) => {
      const job = uploads.getJob(r._id);
      const other = isOtherTabUploading(r._id, owner, Boolean(job));
      const cp = !job && r.activeManualUpload?.status === 'signing' ? readCheckpoint(r._id, owner) : null;
      const st = displayState(r, job, { otherTabUploading: other, ownerReady, checkpoint: cp });
      const isUnrecCard = st.key === 'unrecorded';
      const srcMeta = r.audioSource === 'manual' ? (r.uploadedByProxy ? ' · 管理员代传' : ' · 手动上传') : '';
      const durMeta = r.stats
        ? `${Math.round((r.kind === 'merged' ? r.stats.learn + r.stats.brk + r.stats.chat : r.stats.last - r.stats.first) / 60)} 分钟`
        : r.audioSec != null
          ? (r.audioSec < 60 ? `${r.audioSec || '<1'} 秒` : `${Math.round(r.audioSec / 60)} 分钟`)
          : formatPlanHours(r.startAt, r.endAt);
      const actHtml = renderListAction(r, job, { otherTabUploading: other, ownerReady, checkpoint: cp });
      const footHtml = (st.key === 'local-uploading' || st.key === 'local-committing') && job
        ? `<div class="m-card-foot"><div style="flex:1"><div class="small muted">${st.key === 'local-committing' ? '文件已传完，正在确认…' : '保持屏幕亮着'}</div><div class="bar-bg" style="margin:6px 0 0"><div class="bar-fg m-prog-bar" style="width:${st.key === 'local-committing' ? 100 : job.pct}%"></div></div></div></div>`
        : actHtml
          ? `<div class="m-card-foot"><span class="small muted">${esc(durMeta)}</span><div>${actHtml}</div></div>`
          : '';
      const metaDur = footHtml ? '' : ` · ${durMeta}`;
      return `<div class="m-card${isUnrecCard ? ' is-none' : ''}" data-id="${esc(r._id)}" data-state-key="${st.key}">
        <div class="m-card-top">
          <div style="min-width:0">
            <div class="m-card-title">${esc([r.student, r.course].filter(Boolean).join(' · '))}</div>
            <div class="m-card-meta">${when(r.startAt)}（${shanghaiTimeRange(r.startAt, r.endAt)}）${esc(metaDur)}${esc(srcMeta)}${isAdmin && r.teacherName ? ` · ${esc(r.teacherName)}` : ''}</div>
          </div>
          ${renderBadge(r, job, { otherTabUploading: other, ownerReady, checkpoint: cp })}
        </div>
        ${footHtml}
      </div>`;
    }).join('') || `<div class="card empty">${emptyMsg}</div>`;
  }

  const mSel = $<HTMLSelectElement>('#mStageSel');
  if (mSel) mSel.value = list.stage;
  if ($('#more')) $('#more').hidden = !list.more;
}

/** 表头里的筛选：原生下拉盖在列名上，选中后列名换成选中的值 */
function filterTh(key: FilterKey, label: string, options: string[][], cls = '') {
  const value = list[key];
  const shown = options.find(([v]) => v === value)?.[1] ?? value;
  return `<th${cls ? ` class="${cls}"` : ''}><label class="thf${value ? ' on' : ''}"><span>${esc(value ? shown : label)}</span>${ICON.chev}
    <select data-filter="${key}" aria-label="筛选${label}"><option value="">全部${label}</option>
    ${options.map(([v, t]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label></th>`;
}

const zhSort = new Intl.Collator('zh-CN').compare;
function renderHead() {
  const people = viewAs ? allPeople.filter((p) => p.teacherOpenId === viewAs!.openId) : allPeople;
  const uniq = (values: string[]) => [...new Set(values.filter(Boolean))].sort(zhSort).map((v) => [v, v]);
  const teachers = uniq(people.map((p) => p.teacherName).concat(list.teacher));
  const students = uniq(people.filter((p) => !list.teacher || p.teacherName === list.teacher).map((p) => p.student).concat(list.student));
  $('#thead').innerHTML = `<tr><th>上课时间</th>${filterTh('student', '学生', students)}<th>课程</th>${filterTh('kind', '类型', KINDS, 'col-kind')}
    ${isAdmin ? filterTh('teacher', '老师', teachers, 'col-teacher') : ''}<th>时长</th><th class="col-share" title="学习时间占上课时间（不含课间）">学习占比</th>${filterTh('stage', '状态', STAGES)}<th class="col-act"></th></tr>`;
}

async function showLessons(first?: { rows: Row[]; more: boolean; page?: LessonsPage | null }) {
  const initTodoN = first?.page
    ? effectiveNeedsUploadCount(first.page.counts.needsUpload, uploads.getAllJobs(), first.rows)
    : currentNeedsUploadCount();
  const todoLabel = initTodoN > 0 ? `待上传 ${initTodoN}` : '待上传';
  main.innerHTML = `
    ${renderWebviewBanner()}
    <div class="head"><h1>课程</h1>
      <div class="row">
        <button type="button" class="btn sm desk-only${list.stage === 'needs-upload' ? ' toggle-on' : ''}" id="todoToggle" aria-pressed="${list.stage === 'needs-upload'}">${todoLabel}</button>
        <label class="input search" for="q">${ICON.search}<input id="q" placeholder="${isAdmin ? '学生、课程或老师' : '学生或课程'}" value="${esc(list.q)}" autocomplete="off"></label>
      </div>
    </div>
    <div class="m-filter">
      <select id="mStageSel" class="input" aria-label="筛选状态" style="flex:1">
        <option value="">全部状态</option>
        ${STAGES.map(([v, t]) => `<option value="${esc(v)}" ${list.stage === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}
      </select>
      <button type="button" class="btn sm${list.stage === 'needs-upload' ? ' toggle-on' : ''}" id="todoToggleM" aria-pressed="${list.stage === 'needs-upload'}">${todoLabel}</button>
    </div>
    ${isIosUa() ? `<div class="ios-list-help" style="margin-bottom:10px">${IOS_HELP_HTML}</div>` : ''}
    <div class="card tablewrap${isAdmin ? ' is-admin-tbl' : ''}"><table>
      <thead id="thead"></thead>
      <tbody id="rows"><tr><td colspan="${isAdmin ? 9 : 8}" class="empty"><span class="spin"></span></td></tr></tbody></table></div>
    <div class="m-list" id="mList"></div>
    <div class="more" id="more" hidden><button class="btn" id="loadMore">加载更多</button></div>
    <div id="syncFoot"></div>`;
  renderHead();
  if (first) {
    paintRows(first.rows, first.more, first.page ?? null);
    if (first.page?.stale && !autoSyncedSession) {
      autoSyncedSession = true;
      void triggerScheduleSync(false);
    }
    return;
  }
  if (needPeople) api<{ people: LessonPerson[] }>('/admin/people').then(({ people }) => { allPeople = people; needPeople = false; if ($('#thead')) renderHead(); }).catch(() => { /* 同上 */ });
  await loadLessons();
}

/** 随时录制的标记；课表里的课不标 */
const kindTag = (r: Row) => (r.kind === 'meeting' ? ' <span class="badge b-plain">会议</span>' : r.kind === 'adhoc' ? ' <span class="badge b-plain">随时录制</span>' : r.kind === 'merged' ? ' <span class="badge b-plain">合并反馈</span>' : '');

// ---------- 课程详情 ----------

let detail: Detail | null = null;
let detailTab = 'transcript';
let previewSlot: 'original' | 'previous' | null = null;
let previewDoc: VersionPreview | null = null;
let previewLoading = false;
let versionStale = false;
let lastDetailFetchedAt = 0;
let checkingUploadId = '';
const isCheckingProgress = (uploadId: string) => Boolean(uploadId && checkingUploadId === uploadId);
const checkCooldownUntil = new Map<string, number>();
let checkCooldownTimer = 0;

function checkCooldownSec(uploadId: string): number {
  const until = checkCooldownUntil.get(uploadId) ?? 0;
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

function patchCheckProgressButton(): boolean {
  const btn = $<HTMLButtonElement>('#checkProgressBtn');
  if (!btn || !detail || currentRouteDetailId !== detail._id) return false;
  const uid = btn.dataset.uid || detail.activeManualUpload?.uploadId || '';
  const cooldown = uid ? checkCooldownSec(uid) : 0;
  const checking = isCheckingProgress(uid);
  btn.disabled = checking || cooldown > 0;
  btn.textContent = checking
    ? '检查中…'
    : cooldown > 0
      ? `${cooldown} 秒后可再查`
      : '检查进度';
  return true;
}

function startCheckCooldown(uploadId: string, sec: number) {
  checkCooldownUntil.set(uploadId, Date.now() + sec * 1000);
  if (!checkCooldownTimer) {
    checkCooldownTimer = window.setInterval(() => {
      let any = false;
      const now = Date.now();
      for (const [k, until] of checkCooldownUntil) {
        if (until > now) any = true;
        else checkCooldownUntil.delete(k);
      }
      if (detail && currentRouteDetailId === detail._id) patchCheckProgressButton();
      if (!any) {
        clearInterval(checkCooldownTimer);
        checkCooldownTimer = 0;
      }
    }, 1000);
  }
  if (detail && currentRouteDetailId === detail._id) {
    if (!patchCheckProgressButton()) refreshDetailProgressSlot();
  }
}

function enterVersionStale() {
  versionStale = true;
  if (!main.querySelector('#versionConflictAlert')) {
    const alertHtml = `<div class="viewas" role="alert" id="versionConflictAlert">${MANUAL_ICON.warn}<span>这节课的录音刚被替换或撤回，你正在改的是旧版本，已经存不上了。</span><div class="row" style="margin-left:auto"><button type="button" class="btn sm" id="copyStaleDraft">${MANUAL_ICON.copy}复制我改的内容</button><button type="button" class="btn sm pri" id="loadNewVersion">载入新版本</button></div></div>`;
    const head = main.querySelector('.head');
    if (head) head.insertAdjacentHTML('afterend', alertHtml);
    else main.insertAdjacentHTML('afterbegin', alertHtml);
    toast('录音刚被替换或撤回，你改的是旧版本，存不上了');
  }
  const edSaveBtn = $<HTMLButtonElement>('#edSave');
  if (edSaveBtn) {
    edSaveBtn.disabled = true;
    edSaveBtn.title = '旧版本不能保存';
  }
  const sumState = $('#sumState');
  if (sumState) sumState.textContent = '旧版本，不能保存';
  main
    .querySelectorAll<HTMLButtonElement>('#replaceAudioBtn,#openRollbackBtn,#rollbackPreviewBtn,#removeManualBtn,[data-vpreview],#uploadAudioBtn')
    .forEach((b) => {
      b.disabled = true;
      b.title = '请先点「载入新版本」';
    });
}

function showSameVersionEditConflict() {
  if (main.querySelector('#editConflictAlert')) return;
  const html = `<div class="viewas" role="alert" id="editConflictAlert">${MANUAL_ICON.warn}<span>这节课刚在别处改过，你现在改的存不上。请先复制你改的内容，再刷新页面。</span><button type="button" class="btn sm" id="copyStaleDraft" style="margin-left:auto">${MANUAL_ICON.copy}复制我改的内容</button></div>`;
  const head = main.querySelector('.head');
  if (head) head.insertAdjacentHTML('afterend', html);
  else main.insertAdjacentHTML('afterbegin', html);
}

/** 「[说话人 mm:ss-mm:ss] 文本」；说话人在后台可以改成任意名字（不含空格和方括号） */
const LINE = /^\[(.+?) ((\d+):(\d{2})-\d+:\d{2})\] (.*)$/;
const speakerClass = (who: string, names: string[]) =>
  who === '老师' ? 's1' : who === '学生' ? 's2' : /^说话人\d+$/.test(who) ? `s${who.slice(3)}` : `s${(names.indexOf(who) % 3) + 1}`;
const sha256Sync = (text: string) => new IncrementalSha256().update(new TextEncoder().encode(text)).digestHex();

/** 转写编辑：创建时永久绑定 { instanceId, id, audioVersion, baseHash }，保存一律用此基线 */
interface TLine { who: string; time: string; at: number; text: string }
let editorInstanceSeq = 0;
let ed: { instanceId: number; id: string; audioVersion: number; baseHash: string; lines: TLine[]; undo: TLine[][]; dirty: boolean; rev: number } | null = null;
/** 家长总结 / 会议纪要编辑：创建时永久绑定 { instanceId, id, audioVersion, baseHash } */
let sed: { instanceId: number; id: string; audioVersion: number; baseHash: string; text: string; undo: string[]; dirty: boolean; rev: number } | null = null;
const parseLines = (t: string): TLine[] => t.split('\n').map((line) => {
  const m = line.match(LINE);
  return m ? { who: m[1], time: m[2], at: Number(m[3]) * 60 + Number(m[4]), text: m[5] } : { who: '', time: '', at: 0, text: line };
});
const joinLines = (lines: TLine[]) => lines.map((l) => (l.who ? `[${l.who} ${l.time}] ${l.text}` : l.text)).join('\n');
const speakerNames = (lines: TLine[]) => [...new Set(lines.map((l) => l.who).filter(Boolean))];

function clearEditorState(id?: string) {
  if (!id || ed?.id === id) ed = null;
  if (!id || sed?.id === id) {
    clearTimeout(sumTimer);
    sed = null;
  }
  versionStale = false;
}

async function showLesson(id: string) {
  const keepExistingDom = detail?._id === id && Boolean(main.querySelector('.head')) && (Boolean(ed) || Boolean(sed?.dirty) || Boolean(sumSaving));
  if (!keepExistingDom) {
    main.innerHTML = `<div class="crumb"><a href="#/lessons">课程</a></div><div class="empty"><span class="spin"></span></div>`;
  }
  if (ed?.id !== id) ed = null;
  if (sed?.id !== id) { clearTimeout(sumTimer); sed = null; }
  if (detail?._id !== id) {
    previewSlot = null;
    previewDoc = null;
    previewLoading = false;
    versionStale = false;
  }
  const seq = routeSeq;
  await sumSaving; // 离开时在存的总结先存完，免得读到改之前的
  if (seq !== routeSeq || currentRouteDetailId !== id) return;
  const before = saves;
  let drawn = keepExistingDom && detail ? JSON.stringify(withoutLink(detail)) : '';
  await show<Detail>(`/admin/lessons/${id}`, (d, old) => {
    const latest = saves === before; // 读的路上存过：这份可能是存之前的
    if (seq !== routeSeq || currentRouteDetailId !== id) return latest; // 已经点到别处
    if (!old) lastDetailFetchedAt = Date.now();
    const same = JSON.stringify(withoutLink(d));

    // 首帧、快照、前台刷新、reopen 一律先与当前编辑器版本基线比对（Opus P0-2 / Astra P0-2）
    const activeEd = ed?.id === id ? ed : null;
    const activeSed = sed?.id === id ? sed : null;
    const nextVer = d.audioVersion ?? 0;
    const edMismatch = activeEd != null && nextVer !== activeEd.audioVersion;
    const sedMismatch = activeSed != null && nextVer !== activeSed.audioVersion;
    if (edMismatch || sedMismatch) {
      if (dirty() || Boolean(sumSaving)) {
        // 脏稿 + 版本变化：绝不覆盖旧 DOM、绝不换录音、禁存并给复制按钮
        enterVersionStale();
        return latest;
      }
      // 无未保存修改：直接清空编辑器并载入新版本
      clearEditorState(id);
      drawn = same;
      paintLesson(d);
      viewBanner();
      toast('录音刚更新，已为你载入新版本');
      return latest;
    }

    if (drawn && detail) {
      const versionChanged = nextVer !== (detail.audioVersion ?? 0);
      if (versionChanged && (dirty() || Boolean(sumSaving))) {
        enterVersionStale();
        return latest;
      }
      const script = d.transcript !== detail.transcript, words = summaryOf(d) !== summaryOf(detail);
      if (!latest || same === drawn || dirty() || (ed && !script)) { // 没变，或已经在改、刚存过：不动画面与编辑器
        linkAudio(d);
        if (latest && !versionChanged) {
          detail.activeManualUpload = d.activeManualUpload;
          detail.studentIds = d.studentIds;
          detail.lessonGeneration = d.lessonGeneration;
          refreshDetailProgressSlot();
        }
        if (latest && ((ed?.dirty && script) || (sed?.dirty && words))) showSameVersionEditConflict();
        return latest;
      }
      clearEditorState(id);
    }
    drawn = same;
    paintLesson(d);
    viewBanner();
    return latest;
  }, withoutLink, (extra) => {
    lastDetailFetchedAt = Date.now();
    if (seq === routeSeq && currentRouteDetailId === id && detail && extra.audioUrl && !versionStale && !previewSlot) linkAudio({ ...detail, audioUrl: extra.audioUrl });
  });
}
/** 录音链接 6 小时过期，不存本机：空字符串 = 有录音、链接还没到 */
const withoutLink = (d: Detail): Detail => ({ ...d, audioUrl: d.audioUrl && '' });
/** 保存成功后同步本机那份，下次打开不会先闪一下改之前的内容 */
const keepDetail = (d: Detail) => void snapshot.write(keyOf(`/admin/lessons/${d._id}`), withoutLink(d));
const summaryOf = (d: Detail) => d.editedSummary || d.summary || '';
/** 重新处理 / 撤回 / 移除之后：默认保留编辑态；严格校验 currentRouteDetailId && routeSeq 才重绘，切课后只清旧课快照绝不动新课 DOM 与编辑器（Astra R3 P1-1） */
const reopen = (id: string, opts: { clearEditor?: boolean; expectedRouteSeq?: number } = {}) => {
  const capturedSeq = opts.expectedRouteSeq ?? routeSeq;
  const stillOnSameDetail = () => currentRouteDetailId === id && routeSeq === capturedSeq;
  if (opts.clearEditor === true && stillOnSameDetail()) clearEditorState(id);
  return snapshot.drop(keyOf(`/admin/lessons/${id}`)).then(() => {
    if (!stillOnSameDetail()) return;
    if (opts.clearEditor === true) clearEditorState(id);
    return showLesson(id);
  });
};
const mp3Of = (d: Detail) => downloadAudioHref(d.audioUrl!, d.fileName, d.audioExt || 'mp3');
function linkAudio(d: Detail) {
  if (!detail) return;
  detail.audioUrl = d.audioUrl;
  const audio = $<HTMLAudioElement>('#audio');
  if (!audio || !d.audioUrl || audio.hasAttribute('src')) return;
  audio.src = d.audioUrl;
  const dl = $<HTMLAnchorElement>('#mp3');
  if (dl) dl.href = mp3Of(d);
}

function isLockStatus(status: string | undefined): boolean {
  return status === 'signing' || status === 'uploaded' || status === 'submitting' || status === 'transcribing' || status === 'summarizing';
}

let lastDetailProgressSig = '';

function computeDetailProgressSig(
  d: Detail,
  job: LocalUploadJob | undefined,
  cp: UploadCheckpoint | null,
  other: boolean,
  ownerReady: boolean,
): string {
  const active = d.activeManualUpload ?? null;
  const cpMatched = cp && (!active || cp.uploadId === active.uploadId) ? cp : null;
  const cpKey = cpMatched
    ? `${cpMatched.uploadId}:${cpMatched.phase ?? ''}:${isCheckpointCommitReady(cpMatched) ? 1 : 0}:${cpMatched.offset}:${cpMatched.sizeBytes}:${cpMatched.uploadMode}`
    : '';
  const jobKey = job
    ? `${job.uploadId}:${job.status}:${job.uploadMode}:${job.errorMessage}:${job.wakeLockActive ? 1 : 0}:${job.status === 'queued' ? uploads.activeTransferCount() : 0}`
    : '';
  const activeKey = active
    ? `${active.uploadId}:${active.status}:${active.unsure ? 1 : 0}:${active.canResubmit ? 1 : 0}:${active.error}:${active.uploadMode}:${active.isReplace ? 1 : 0}`
    : '';
  return `${d._id}|${jobKey}|${activeKey}|${cpKey}|${other ? 1 : 0}|${ownerReady ? 1 : 0}`;
}

function refreshDetailProgressSlot() {
  if (!detail || currentRouteDetailId !== detail._id) return;
  const job = uploads.getJob(detail._id);
  const owner = uploads.getOwnerSync();
  const ownerReady = uploads.isOwnerReady();
  const other = isOtherTabUploading(detail._id, owner, Boolean(job));
  const cp = readCheckpoint(detail._id, owner);
  const uid = job?.uploadId ?? detail.activeManualUpload?.uploadId ?? '';
  const cooldown = uid ? checkCooldownSec(uid) : 0;
  const sig = computeDetailProgressSig(detail, job, cp, other, ownerReady);
  if (sig === lastDetailProgressSig) {
    patchCheckProgressButton();
    return;
  }
  lastDetailProgressSig = sig;
  const badgeEl = $('#detailBadgeSlot');
  if (badgeEl) badgeEl.innerHTML = renderBadge(detail, job, { otherTabUploading: other, ownerReady, checkpoint: cp });
  const progEl = $('#manualProgressSlot');
  if (progEl) {
    progEl.innerHTML = renderProgressCard(detail, job, {
      checkpoint: cp,
      otherTabUploading: other,
      ownerReady,
      checkCooldownSec: cooldown,
      checkingProgress: isCheckingProgress(uid),
      activeUploadCount: uploads.activeTransferCount(),
    });
  }
  const mediaSlot = $('#manualMediaSlot');
  if (mediaSlot && (detail.stage === 'unrecorded' || waitingForUpload(detail))) {
    const hasCard = Boolean(progEl?.innerHTML.trim());
    mediaSlot.hidden = hasCard;
  }
}

function paintLesson(d: Detail) {
  detail = d;
  const job = uploads.getJob(d._id);
  const owner = uploads.getOwnerSync();
  const ownerReady = uploads.isOwnerReady();
  const other = isOtherTabUploading(d._id, owner, Boolean(job));
  const cp = readCheckpoint(d._id, owner);
  const active = d.activeManualUpload ?? null;
  const hasLockTask = Boolean((job && job.status !== 'done') || isLockStatus(active?.status));
  const hasFailedTask = Boolean(active?.status === 'failed' && !job);

  const isPreview = Boolean(previewSlot && previewDoc);
  const viewStage = isPreview ? previewDoc!.stage : d.stage;
  const viewTranscript = isPreview ? previewDoc!.transcript : d.transcript;
  const viewArchive = isPreview ? previewDoc!.archive : d.archive;
  const done = viewStage === 'done';

  if (!viewTranscript && detailTab === 'transcript' && done) detailTab = 'summary';
  if (!done && detailTab !== 'transcript') detailTab = 'transcript';

  // 腾讯兜底提交结果不明（旧版主表流程）
  const legacyUnsure = !active?.unsure && d.diar?.tencentSubmit === 'started' && !d.asrTaskId && (d.stage === 'failed' || (d.stage === 'transcribing' && Date.now() - (d.updatedAt ?? 0) > 120_000));
  const uid = job?.uploadId ?? active?.uploadId ?? '';
  const progressHtml = !isPreview
    ? renderProgressCard(d, job, {
        checkpoint: cp,
        otherTabUploading: other,
        ownerReady,
        checkCooldownSec: uid ? checkCooldownSec(uid) : 0,
        checkingProgress: isCheckingProgress(uid),
        activeUploadCount: uploads.activeTransferCount(),
      })
    : '';
  const hasProgressCard = Boolean(progressHtml);

  const topAlertHtml = renderTopAlert(d, {
    previewSlot,
    previewDoc,
    hasLockTask,
    localJob: job,
  });

  // 主媒体区：未录音 / 等待上传 / 播放器（含一体化底部信息条）
  let mediaHtml = '';
  let emptyBoxHtml = '';
  if (!isPreview && d.stage === 'unrecorded') {
    mediaHtml = `<div id="manualMediaSlot"${hasProgressCard ? ' hidden' : ''}>${renderUnrecordedBox(d)}</div>`;
  } else if (!isPreview && waitingForUpload(d)) {
    mediaHtml = `<div id="manualMediaSlot"${hasProgressCard ? ' hidden' : ''}>${renderWaitingCard(d, { isAdminView: isAdmin })}</div>`;
  } else {
    if (!isPreview && d.stage === 'empty' && !hasProgressCard && !hasFailedTask) {
      emptyBoxHtml = renderEmptyCard(d);
    }
    mediaHtml = renderPlayerCard(d, {
      previewSlot,
      previewDoc,
      previewLoading,
      hasLockTask,
      hasFailedTask,
      hideReplaceBtn: Boolean(emptyBoxHtml),
    });
  }

  const pending = isPreview ? '' : (
    legacyUnsure ? `<div class="card panel" style="margin-bottom:16px">
        <div class="alert-box warn" style="margin-bottom:${isAdmin ? '10px' : '0'}">${MANUAL_ICON.warn}<span>${isAdmin ? '转写提交结果不明，可能已进入腾讯云识别队列。请到腾讯云录音识别控制台按时间核对：' : '转写提交卡住了，正在等管理员核对，你不用重新上传，处理好后会飞书通知你。'}</span></div>
        ${isAdmin ? `<div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn sm" id="tencentResubmit">未查到任务，重新提交</button>
          <input class="input" id="tencentTask" inputmode="numeric" placeholder="已查到任务：填任务号" style="width:170px">
          <button class="btn sm" id="tencentLink">接回原任务</button></div>` : ''}</div>`
    : d.stage === 'failed' && !active ? `<div class="card panel" style="margin-bottom:16px"><div class="row" style="justify-content:space-between;gap:10px">
        <div class="alert-box warn" style="flex:1;min-width:200px">${MANUAL_ICON.warn}<span>${esc(d.error || '处理失败')}</span></div><div class="row">${d.capabilities?.canUpload ? `<button class="btn sm pri" id="uploadAudioBtn">${MANUAL_ICON.up}上传音频</button>` : ''}<button class="btn sm" id="retry">重新处理</button></div></div></div>`
    : d.stage === 'recording' && !waitingForUpload(d) ? '<div class="card empty">正在上课录制，下课后自动转写</div>'
    : !done && d.kind === 'merged' ? '<div class="card empty">正在生成合并反馈，通常 15 秒左右</div>'
    : !done && !d.transcript && d.stage !== 'unrecorded' && !waitingForUpload(d) && d.stage !== 'empty' && !hasProgressCard && !active ? '<div class="card empty">正在转写，通常下课后几分钟内完成</div>'
    : ''
  );

  const hasReport = isPreview ? Boolean(previewDoc?.report) : Boolean(d.reportUrl);
  const tabs = [
    ['transcript', '转写', Boolean(viewTranscript)],
    ['summary', d.kind === 'meeting' ? '会议纪要' : '家长总结', done],
    ['report', d.kind === 'meeting' ? '纪要网页' : '学情报告', done && hasReport],
    ['archive', '时间档案', done && Boolean(viewArchive)],
  ].filter(([, , show]) => show);

  const rawSec = isPreview ? previewDoc?.audioSec : d.audioSec;
  const durLabel = rawSec != null
    ? `·\u00a0${Math.round(rawSec / 60) || '<1'} 分钟`
    : (d.stage === 'unrecorded' || waitingForUpload(d))
      ? `·\u00a0${formatPlanHours(d.startAt, d.endAt)}`
      : '';
  const mergedLinks = d.mergedInto && d.mergedInto.length
    ? ` · 已参与合并反馈（${d.mergedInto.map((m) => `<a href="#/lessons/${esc(m._id)}">${when(m.startAt)}</a>`).join('、')}）`
    : '';

  main.innerHTML = `
    ${renderWebviewBanner()}
    <div class="crumb"><a href="#/lessons">课程</a><span>/</span><span>${esc(d.student || d.course)}</span></div>
    <div class="head"><div><h1>${esc([d.student, d.course].filter(Boolean).join(' · '))}${kindTag(d)}</h1>
      <div class="muted" style="margin-top:4px">${esc(d.teacherName)} · ${when(d.startAt)}（${shanghaiTimeRange(d.startAt, d.endAt)}）${durLabel}${d.promptVersion != null && done && !isPreview ? ` · 提示词 ${d.promptVersion ? `v${d.promptVersion}` : '默认'}` : ''}${d.gapMinutes && !isPreview ? ` · 录音缺失约 ${d.gapMinutes} 分钟` : ''}${mergedLinks}</div>
      ${d.sourceLessons ? `<div class="muted" style="margin-top:4px">由 ${d.sourceLessons.length} 节合并：${d.sourceLessons.map((l) => `<a href="#/lessons/${esc(l._id)}">${when(l.startAt)}</a>`).join('、')}，单节课的总结和报告都保留</div>` : ''}</div>
      <span id="detailBadgeSlot">${renderBadge(d, job, { otherTabUploading: other, ownerReady, checkpoint: cp })}</span></div>
    ${topAlertHtml}
    <div id="manualProgressSlot">${progressHtml}</div>
    ${mediaHtml}
    ${emptyBoxHtml}
    ${!isPreview && d.missingFinish && d.audioSec ? `<div class="card panel" style="margin-bottom:16px"><span class="badge b-warn">录音待核对</span> 未收到老师电脑的结束清单。云端处理了 ${Math.round(d.audioSec / 60)} 分钟，排课 ${Math.round((d.endAt - d.startAt) / 60_000)} 分钟。请先核对录音，再使用总结。</div>` : ''}
    ${pending}
    ${tabs.length ? `<div class="row" style="justify-content:space-between;margin-bottom:12px">
      <div class="tabs" role="tablist">${tabs.map(([k, t]) => `<button class="tab" role="tab" data-tab="${k}" aria-selected="${detailTab === k}">${t}</button>`).join('')}</div>
      <div class="row" id="tabact"></div></div><div id="tabbody"></div>` : ''}`;
  lastDetailProgressSig = isPreview
    ? ''
    : computeDetailProgressSig(d, job, cp, other, ownerReady);
  $('#audio')?.addEventListener('timeupdate', highlight);
  if (tabs.length) renderTab();
  if (versionStale) enterVersionStale();
}

function renderTab() {
  const d = detail!;
  document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String((b as HTMLElement).dataset.tab === detailTab)));

  if (previewSlot && previewLoading) {
    $('#tabact').innerHTML = '<span class="muted edhint">只读预览加载中…</span>';
    $('#tabbody').innerHTML = '<div class="card empty"><span class="spin" aria-hidden="true"></span></div>';
    return;
  }

  const isPreview = Boolean(previewSlot && previewDoc);
  if (isPreview) {
    const pv = previewDoc!;
    if (detailTab === 'transcript') {
      $('#tabact').innerHTML = `<span class="muted edhint">只读预览</span><button class="btn sm" id="dltxt">${ICON.dl}下载转写</button>`;
      const lines = parseLines(pv.transcript ?? '');
      const names = speakerNames(lines);
      const cls = new Map(names.map((n, i) => [n, n === '老师' ? 's1' : n === '学生' ? 's2' : /^说话人\d+$/.test(n) ? `s${n.slice(3)}` : `s${(i % 3) + 1}`]));
      $('#tabbody').innerHTML = `<div class="card panel"><div class="lines">${lines.map((l) => l.who
        ? `<button class="line" data-at="${l.at}"><span class="t mono">${mmss(l.at)}</span><span class="s ${cls.get(l.who) ?? 's1'}">${esc(l.who)}</span><span>${esc(l.text)}</span></button>`
        : `<div class="line" style="cursor:default"><span></span><span></span><span>${esc(l.text)}</span></div>`).join('')}</div></div>`;
      indexHighlight();
      highlight();
    } else if (detailTab === 'summary') {
      const txt = pv.editedSummary || pv.summary || '';
      $('#tabact').innerHTML = `<span class="muted edhint">只读预览</span><button class="btn sm" id="copySummary">${ICON.copy}复制</button>`;
      $('#tabbody').innerHTML = `<div class="card panel"><div class="summary">${esc(txt)}</div></div>`;
    } else if (detailTab === 'archive') {
      $('#tabact').innerHTML = '<span class="muted edhint">只读预览 · 历史版本时间档案</span>';
      $('#tabbody').innerHTML = archiveView({ ...d, archive: pv.archive, transcript: pv.transcript });
    } else {
      $('#tabact').innerHTML = '<span class="muted edhint">只读预览</span>';
      $('#tabbody').innerHTML = renderPreviewReportCard(pv.report, pv);
    }
    return;
  }

  if (detailTab === 'transcript' && ed) {
    $('#tabact').innerHTML = `<span class="muted edhint">选中文字可全部替换，点说话人可改名</span>
      ${ed.undo.length ? '<button class="btn sm ghost" id="edUndo">撤销</button>' : ''}<button class="btn sm" id="edCancel">取消</button>
      <button class="btn sm pri" id="edSave" ${ed.dirty && !versionStale ? '' : 'disabled'}${versionStale ? ' title="旧版本不能保存"' : ''}>保存</button>`;
    const names = speakerNames(ed.lines);
    const box = document.querySelector('#tabbody .lines');
    const top = box?.scrollTop ?? 0;
    $('#tabbody').innerHTML = `<div class="card panel"><div class="lines editing">${ed.lines.map((l, i) => `<div class="line" data-i="${i}">${l.who
      ? `<button class="t mono" data-at="${l.at}" title="从这里播放">${mmss(l.at)}</button><button class="s ${speakerClass(l.who, names)}" data-who="${i}" title="改名">${esc(l.who)}</button>`
      : '<span></span><span></span>'}<span class="tx" contenteditable="plaintext-only" spellcheck="false">${esc(l.text)}</span></div>`).join('')}</div></div>`;
    document.querySelector('#tabbody .lines')!.scrollTop = top;
    indexHighlight();
    highlight();
  } else if (detailTab === 'transcript') {
    $('#tabact').innerHTML = `${d.transcriptEdited ? '<span class="badge b-plain">改过</span>' : ''}<button class="btn sm" id="edStart">编辑</button><button class="btn sm" id="dltxt">${ICON.dl}下载转写</button>`;
    const lines = parseLines(d.transcript ?? '');
    const names = speakerNames(lines);
    const cls = new Map(names.map((n, i) => [n, n === '老师' ? 's1' : n === '学生' ? 's2' : /^说话人\d+$/.test(n) ? `s${n.slice(3)}` : `s${(i % 3) + 1}`]));
    $('#tabbody').innerHTML = `<div class="card panel"><div class="lines">${lines.map((l) => l.who
      ? `<button class="line" data-at="${l.at}"><span class="t mono">${mmss(l.at)}</span><span class="s ${cls.get(l.who) ?? 's1'}">${esc(l.who)}</span><span>${esc(l.text)}</span></button>`
      : `<div class="line" style="cursor:default"><span></span><span></span><span>${esc(l.text)}</span></div>`).join('')}</div></div>`;
    indexHighlight();
    highlight();
  } else if (detailTab === 'summary') {
    if (sed?.id !== d._id) {
      const initSummary = d.editedSummary || d.summary || '';
      sed = {
        instanceId: ++editorInstanceSeq,
        id: d._id,
        audioVersion: d.audioVersion ?? 0,
        baseHash: sha256Sync(initSummary),
        text: initSummary,
        undo: [],
        dirty: false,
        rev: 0,
      };
    }
    $('#tabact').innerHTML = `<span class="muted edhint" id="sumState">${versionStale ? '旧版本，不能保存' : `${d.editedSummary ? '老师改过 · ' : ''}直接修改，选中文字可全部替换`}</span>
      ${sed.undo.length ? '<button class="btn sm ghost" id="sumUndo">撤销替换</button>' : ''}<button class="btn sm" id="copySummary">${ICON.copy}复制</button>`;
    $('#tabbody').innerHTML = `<div class="card panel"><div class="summary sumed" contenteditable="plaintext-only" spellcheck="false" aria-label="${d.kind === 'meeting' ? '会议纪要' : '家长总结'}">${esc(sed.text)}</div></div>`;
  } else if (detailTab === 'archive') {
    $('#tabact').innerHTML = '<span class="muted edhint">只在后台：老师本人和超级管理员可见</span>';
    $('#tabbody').innerHTML = archiveView(d);
  } else {
    $('#tabact').innerHTML = `<a class="btn sm" id="editReport" href="${esc(d.reportUrl)}&edit=1" target="_blank" rel="noopener">${ICON.edit}编辑</a>
      <button class="btn sm" data-copy="${esc(d.reportUrl)}">${ICON.copy}复制链接</button>`;
    $('#tabbody').innerHTML = web(d.reportUrl!, '');
  }
}

// ---------- 课堂时间档案（后台）：真实时钟、全部环节（含闲聊）、晚开始、学习占比 ----------

const LEARN_KINDS = ['讲解', '讲题', '练习', '答疑', '复习总结', '学习规划'];
const KIND_CLASS: Record<string, string> = { 讲解: 'z1', 讲题: 'z1', 练习: 'z2', 答疑: 'z3', 复习总结: 'z4', 学习规划: 'z5', 课堂交流: 'z6', 课间休息: 'zr', 课前: 'zr', 课后: 'zr' };
const KIND_ORDER = ['讲解', '讲题', '练习', '答疑', '复习总结', '学习规划', '课堂交流', '课间休息', '课前', '课后'];
const clockOf = (ms: number) => when(ms).slice(6);
const mins = (s: number) => `${Math.max(Math.round(s / 60), s > 0 ? 1 : 0)} 分钟`;

function archiveView(d: Detail) {
  const a = d.archive!;
  const st = a.stats;
  const segs = a.segments;
  // 合并反馈：秒数落在哪一节就按哪一节的真实时刻显示；时长按各节相加
  const part = (s: number) => a.parts?.filter((p) => p.start <= s).at(-1);
  const at = (s: number) => clockOf((part(s)?.clock0 ?? d.recStart) + s * 1000);
  const end = segs.at(-1)!.end;
  const span = a.parts ? a.parts.reduce((sum, p) => sum + p.end - p.start, 0) : st.last - st.first;
  const plan = a.parts ? a.parts.reduce((sum, p) => sum + p.plan, 0) : (d.endAt - d.startAt) / 1000;
  const planned = d.kind === 'lesson' || d.kind === 'merged';
  const late = Math.round((d.recStart + st.first * 1000 - d.startAt) / 60_000);
  const low = st.share < LEARN_SHARE;
  const counts = coverage(d.transcript ?? '', segs);
  const by = KIND_ORDER.map((k) => [k, segs.filter((s) => s.kind === k).reduce((sum, s) => sum + s.end - s.start, 0)] as const).filter(([, v]) => v);
  const kv = [
    ['计划', a.parts ? `${a.parts.length} 节共 ${mins(plan)}` : d.kind === 'lesson' ? `${clockOf(d.startAt)}–${clockOf(d.endAt)}` : '随时录制'],
    ['实际（第一句–最后一句）', `${at(st.first)}–${at(st.last)}`],
    ['实际上课', `${mins(span)}${planned ? `（${span >= plan ? '+' : '−'}${mins(Math.abs(span - plan))}）` : ''}`],
    ['开始', d.kind !== 'lesson' ? '—' : late > 2 ? `晚 ${late} 分钟` : late < -2 ? `早 ${-late} 分钟` : '准时'],
    ['学习时间', `${mins(st.learn)} · ${Math.round(st.share * 100)}%`],
    ['课堂交流', mins(st.chat)],
    ['课间', st.brk ? mins(st.brk) : '无'],
    ...(counts.total ? [['档案覆盖的转写', `${counts.covered} / ${counts.total} 条`]] : []),
    ['环节 / 课堂瞬间', `${segs.length} / ${a.moments.length}`],
  ];
  return `<div class="card panel arch">
    ${counts.issue ? `<div class="note warn">请核对报告和转写。${esc(counts.issue)}。</div>` : ''}
    <div class="note ${low ? 'warn' : 'ok'}">${low
      ? `课堂交流 ${mins(st.chat)}，学习时间只占上课时间（不含课间）的 ${Math.round(st.share * 100)}%。家长报告不显示「比计划多」，时长只算学习时间；闲聊的内容不会出现在家长报告里。`
      : `学习时间占上课时间（不含课间）的 ${Math.round(st.share * 100)}%。家长报告的时长按整节课算${span - plan >= 180 && planned ? `，并显示「比计划多 ${Math.round((span - plan) / 60)} 分钟」` : ''}。`}</div>
    <div class="kv">${kv.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>
    <div class="rtl" role="img" aria-label="${esc(by.map(([k, v]) => `${k}${mins(v)}`).join('，'))}">${segs.map((s) => `<i class="${KIND_CLASS[s.kind] ?? 'z6'}" style="left:${(s.start / end) * 100}%;width:${((s.end - s.start) / end) * 100}%" title="${esc(`${at(s.start)}–${at(s.end)} ${s.kind} · ${s.title}`)}"></i>`).join('')}</div>
    <div class="axis mono"><span>${at(0)} 开始录音</span><span>${at(end / 2)}</span><span>${at(end)}</span></div>
    <ul class="lg">${by.map(([k, v]) => `<li><i class="${KIND_CLASS[k]}"></i>${k}<b>${mins(v)}</b></li>`).join('')}</ul>
    <table class="segs"><tbody>${segs.map((s) => `<tr class="${LEARN_KINDS.includes(s.kind) ? '' : 'off'}"><td class="mono">${at(s.start)}–${at(s.end)}</td><td><i class="${KIND_CLASS[s.kind] ?? 'z6'}"></i>${esc(s.kind)}</td><td><b>${esc(s.title)}</b>　${esc(s.detail)}</td></tr>`).join('')}</tbody></table>
  </div>`;
}

let hlLines: Array<{ at: number; row: HTMLElement }> = [];
let hlActive: HTMLElement | null = null;
function indexHighlight() {
  hlActive = null;
  hlLines = [...document.querySelectorAll<HTMLElement>('.lines [data-at]')].map((el) => ({ at: Number(el.dataset.at), row: el.closest('.line') as HTMLElement }));
}
function highlight() {
  const audio = $<HTMLAudioElement>('#audio');
  if (!audio || !hlLines.length) return;
  let next: HTMLElement | null = null;
  const t = audio.currentTime;
  if (t > 0) {
    let lo = 0, hi = hlLines.length - 1, hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (hlLines[mid].at <= t) { hit = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (hit >= 0) next = hlLines[hit].row;
  }
  if (next === hlActive) return;
  hlActive?.classList.remove('on');
  next?.classList.add('on');
  hlActive = next;
}

function web(url: string, label: string) {
  const full = new URL(url, location.href).href;
  return `<div class="web"><div class="web-bar">${label ? `<span class="lbl">${label}</span>` : ''}<span class="url mono">${esc(full.replace(/^https?:\/\//, '').replace(/#.*$/, ''))}</span>
    <a class="btn sm" href="${esc(url)}" target="_blank" rel="noopener">${ICON.open}打开</a></div>
    <iframe src="${esc(url)}" title="${esc(label || '学情报告')}" loading="lazy"></iframe></div>`;
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// ---------- 总结风格 ----------

interface Style { teacherOpenId: string; teacherName: string; parent: string; updatedAt: number; updatedBy: string }
interface Draft { text: string; base: number; baseVersion: number }
/**
 * 本机草稿：正文 + 起草时看到的版本（个人风格的 updatedAt；从通用版起草时 base = 0、baseVersion = 通用版版本号）。
 * 保存时带上，别人中途改过或通用版更新过就 409，草稿不丢。
 */
const STYLE_DRAFT = (openId: string) => `classroom-style-draft:${openId}`;
const STYLE_MAX = 20_000;
const sty = {
  styles: [] as Style[],
  base: '',
  baseVersion: 0,
  who: { openId: '', name: '' },
  draft: '',
  draftBase: 0,
  draftBaseVersion: 0,
  lessons: [] as Row[],
  lessonId: '',
  out: null as null | { busy?: boolean; error?: string; draft?: string; sent?: string; label?: string },
  /** 哪份正文试写成功过：只有当前正文试写过才能保存 */
  tried: null as null | { who: string; text: string },
  /** 换老师 / 重新加载就 +1：迟到的响应对不上就丢掉 */
  seq: 0,
  /** 每次输入 +1：请求回来时正文又改过，就不拿响应覆盖编辑器 */
  edits: 0,
  /** 试写、保存、恢复进行中：整页锁住（换老师、换课、改正文、其它按钮、撤销都不能点）；lock 是当前这把锁的编号，只有拿锁的请求能解锁 */
  busy: false,
  lock: 0,
};
const styleOfWho = () => sty.styles.find((s) => s.teacherOpenId === sty.who.openId);
/** 编辑器里的起点：自己的风格，没有就是线上通用版 */
const styleSaved = () => styleOfWho()?.parent ?? sty.base;
const norm = (t: string) => t.replace(/\r\n?/g, '\n').trim();
const styleText = () => norm(sty.draft);
const styleDirty = () => styleText() !== norm(styleSaved());
const styleValid = () => styleText().length > 0 && styleText().length <= STYLE_MAX;
const styleTried = () => sty.tried?.who === sty.who.openId && sty.tried.text === styleText();
const isSelf = () => sty.who.openId === (viewAs?.openId ?? myOpenId);
/** 请求发出时的页面：老师、加载序号、输入次数都没变，响应才能回填 */
const snap = () => ({ who: sty.who.openId, seq: sty.seq, edits: sty.edits });
const onStylesPage = () => location.hash.startsWith('#/styles');
const onPage = (s: { who: string; seq: number }) => s.who === sty.who.openId && s.seq === sty.seq && onStylesPage();
/** 锁住整页跑一个请求，跑完（成功失败都）解锁 */
async function locked<T>(fn: () => Promise<T>): Promise<T> {
  const mine = ++sty.lock;
  sty.busy = true;
  renderStyleOut();
  try { return await fn(); } finally { if (sty.lock === mine) { sty.busy = false; renderStyleOut(); } }
}
/** 撤销提示条：只在还停在原页面时出现；点的时候页面没锁、原老师没换、之后也没再改过才执行 */
function undoToast(message: string, at: ReturnType<typeof snap>, run: () => Promise<unknown>) {
  if (!onPage(at)) return;
  const mark = sty.edits;
  toast(message, { label: '撤销', run: () => {
    if (sty.busy || !onPage(at) || sty.edits !== mark) return toast('这一步已经撤销不了了（页面有新的改动）');
    run().catch((e: Error) => toast(e.message));
  } });
}
/** 超级管理员能选的老师：上过课的 + 已经有风格的 */
const styleTeachers = () => [...new Map([...teacherList.map((t) => [t.openId, t.name] as const), ...sty.styles.map((x) => [x.teacherOpenId, x.teacherName] as const)]).entries()]
  .map(([openId, name]) => ({ openId, name })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

function readDraft(openId: string): Draft | null {
  try {
    const d = JSON.parse(store.get(STYLE_DRAFT(openId)) ?? 'null');
    return typeof d?.text === 'string' && Number.isFinite(d.base) && Number.isFinite(d.baseVersion) ? d : null;
  } catch { return null; }
}
const writeDraft = (openId: string, d: Draft) => store.set(STYLE_DRAFT(openId), JSON.stringify(d));
/** 编辑器从「线上现在的样子」重新开始：草稿基于当前版本 */
function fromSaved() {
  sty.draft = styleSaved();
  sty.draftBase = styleOfWho()?.updatedAt ?? 0;
  sty.draftBaseVersion = sty.baseVersion;
}

async function showStyles() {
  main.innerHTML = '<div class="empty"><span class="spin"></span></div>';
  const seq = ++sty.seq;
  const { styles, base, baseVersion } = await api<{ styles: Style[]; base: string; baseVersion: number }>('/admin/styles');
  if (seq !== sty.seq || !onStylesPage()) return; // 加载途中离开了这一页
  Object.assign(sty, { styles, base, baseVersion, busy: false, lock: sty.lock + 1 }); // 重进页面：之前没回来的请求不能再解这一页的锁
  const list = styleTeachers();
  if (isAdmin && !list.length) {
    main.innerHTML = `<div class="head"><h1>总结风格</h1></div><div class="card empty">${teacherListFailed
      ? '老师名单没有加载出来 <button class="btn sm" id="styleRetry">重新加载</button>' : '老师录过课以后会出现在这里'}</div>`;
    return;
  }
  // 超级管理员：默认第一位有自己风格的老师；老师（含切视角）：就是自己
  const keep = isAdmin && list.find((t) => t.openId === sty.who.openId);
  sty.who = isAdmin ? keep || list.find((t) => styles.some((x) => x.teacherOpenId === t.openId)) || list[0] : viewAs ?? { openId: myOpenId, name: myName };
  await pickWho();
}

async function pickWho() {
  if (!onStylesPage()) return;
  document.querySelector('.toast')?.remove(); // 上一位老师的撤销不能带到这一位
  const seq = ++sty.seq;
  const who = sty.who.openId;
  const d = readDraft(who);
  if (d) Object.assign(sty, { draft: d.text, draftBase: d.base, draftBaseVersion: d.baseVersion });
  else fromSaved();
  Object.assign(sty, { out: null, tried: null, lessons: [], edits: sty.edits + 1 });
  main.innerHTML = '<div class="empty"><span class="spin"></span></div>'; // 先撤掉上一位老师的编辑框，免得输入记到别人名下
  const params = new URLSearchParams({ stage: 'done', tryable: '1' });
  if (isAdmin) params.set('teacherOpenId', who);
  const { lessons } = await api<{ lessons: Row[] }>(`/admin/lessons?${params}`);
  if (!onPage({ who, seq })) return; // 连续切老师、或已经离开这一页
  sty.lessons = lessons;
  sty.lessonId = lessons[0]?._id ?? '';
  renderStyles();
}

function styleBadge() {
  const s = styleOfWho();
  return s ? `<span class="badge b-info"><i></i>自己的风格 · ${when(s.updatedAt)} 保存</span>` : '<span class="badge"><i></i>通用版</span>';
}
const dirtyNote = () => (styleDirty()
  ? `<span class="dot"></span>${styleTried() ? '未保存' : '未保存 · 试写后可保存'}<button class="btn ghost sm" id="styleDiscard">放弃</button>`
  : '');
const saveLabel = () => (isSelf() ? '保存为我的风格' : `保存为${esc(sty.who.name)}的风格`);

function renderStyles() {
  const s = styleOfWho();
  const picker = isAdmin
    ? `<select id="styleWho" class="input" aria-label="选择老师" style="width:auto">${styleTeachers().map((t) => `<option value="${esc(t.openId)}" ${t.openId === sty.who.openId ? 'selected' : ''}>${esc(t.name)}${sty.styles.some((x) => x.teacherOpenId === t.openId) ? ' ●' : ''}</option>`).join('')}</select>`
    : '';
  const partial = isAdmin && teacherListFailed ? '<div class="card steps">老师名单没有加载完整，有的老师可能不在下拉里 <button class="btn sm" id="styleRetry">重新加载</button></div>' : '';
  main.innerHTML = `${partial}
    <div class="head"><div class="row" style="gap:12px"><h1>${isAdmin ? '总结风格' : '我的总结风格'}</h1>${picker}${styleBadge()}<span class="saved" id="styleDirty">${dirtyNote()}</span></div>
      <div class="row">${s ? '<button class="btn ghost" id="styleReset">恢复通用版</button>' : ''}<button class="btn pri" id="styleSave">${saveLabel()}</button></div></div>
    <div class="split">
      <div class="card editor">
        <textarea class="code prose" id="styleEd" spellcheck="false" maxlength="${STYLE_MAX}" aria-label="家长总结写法">${esc(sty.draft)}</textarea>
        <div class="hint">保存后只影响之后生成的总结 · {学生} {课程} {日期} {时间} {老师} 自动换成本课信息 · 「只写有依据的内容」等底线由系统自动加上</div>
      </div>
      <div class="card test">
        <h2>试写</h2>
        ${sty.lessons.length
          ? `<select id="styleLesson" class="input" aria-label="选择一节课">${sty.lessons.map((l) => `<option value="${esc(l._id)}" ${l._id === sty.lessonId ? 'selected' : ''}>${when(l.startAt)} ${esc([l.student, l.course].filter(Boolean).join(' · '))}</option>`).join('')}</select>
            <button class="btn pri" id="styleTry">${ICON.spark}用这份写法试写</button>`
          : '<div class="muted small">还没有可以试写的课</div>'}
      </div>
    </div>
    <span class="sr" aria-live="polite" id="styleSr"></span>
    <div id="styleOut" class="out"></div>`;
  viewBanner();
  renderStyleOut();
}

/** 按钮、未保存提示、试写结果都跟着当前正文走；请求进行中整页锁住 */
function renderStyleOut() {
  const note = $('#styleDirty');
  if (note) note.innerHTML = dirtyNote();
  const save = $<HTMLButtonElement>('#styleSave');
  if (save) save.disabled = sty.busy || !(styleDirty() && styleValid() && styleTried());
  const btn = $<HTMLButtonElement>('#styleTry');
  if (btn) btn.disabled = sty.busy || !sty.lessonId || !styleValid();
  for (const sel of ['#styleWho', '#styleLesson', '#styleReset', '#styleDiscard']) {
    const el = $<HTMLButtonElement>(sel);
    if (el) el.disabled = sty.busy;
  }
  const ed = $<HTMLTextAreaElement>('#styleEd');
  if (ed) ed.readOnly = sty.busy;
  const el = $('#styleOut');
  const o = sty.out;
  if (!el) return;
  if (!o) return void (el.innerHTML = '');
  if (o.busy) return void (el.innerHTML = '<div class="card steps"><div><span class="spin"></span> 正在按这份写法重写，约 15 秒</div></div>');
  if (o.error) return void (el.innerHTML = `<div class="card steps err">${esc(o.error)}</div>`);
  const stale = !styleTried();
  el.innerHTML = `<div class="row" style="gap:12px"><h2>试写结果</h2><span class="muted small">${esc(o.label)}</span></div>
    <div class="cmp two">
      <div><div class="card"><div class="tag${stale ? ' stale' : ''}">${stale ? '写法改过了，重新试写看效果' : '这份写法'}</div><pre class="summary${stale ? ' stale' : ''}">${esc(o.draft)}</pre></div></div>
      <div><div class="card"><div class="tag">这节课当时的总结</div><pre class="summary">${esc(o.sent || '这节课还没有总结')}</pre></div></div>
    </div>`;
}
const say = (text: string) => { const sr = $('#styleSr'); if (sr) sr.textContent = text; };

function styleEdited() {
  sty.edits++;
  if (styleDirty()) writeDraft(sty.who.openId, { text: sty.draft, base: sty.draftBase, baseVersion: sty.draftBaseVersion });
  else store.del(STYLE_DRAFT(sty.who.openId));
  renderStyleOut();
}

async function tryStyle() {
  const lesson = sty.lessons.find((l) => l._id === sty.lessonId);
  if (!lesson || sty.busy) return;
  const at = snap();
  const text = styleText();
  sty.out = { busy: true };
  await locked(async () => {
    try {
      const r = await post<{ parentSummary: string; sent: string }>('/admin/styles/preview', { parent: text, lessonId: lesson._id, openId: at.who });
      if (!onPage(at)) return;
      sty.out = { draft: r.parentSummary, sent: r.sent, label: `${when(lesson.startAt)} ${[lesson.student, lesson.course].filter(Boolean).join(' · ')}` };
      sty.tried = { who: at.who, text };
      say('试写完成');
    } catch (error) {
      if (onPage(at)) sty.out = { error: (error as Error).message };
    }
  });
}

/**
 * 写库成功后：数据总是更新；本机草稿只在内容就是刚提交的那份时才清；
 * 还停在这位老师、而且提交后没再输入，编辑器才回到线上版本，否则留着新输入（改为基于新版本）。
 */
function afterWrite(at: ReturnType<typeof snap>, sentText: string | null, styles: Style[]) {
  sty.styles = styles;
  const d = readDraft(at.who);
  if (d && sentText !== null && norm(d.text) === sentText) store.del(STYLE_DRAFT(at.who));
  if (!onPage(at)) return;
  if (sty.edits === at.edits) fromSaved();
  else {
    sty.draftBase = styleOfWho()?.updatedAt ?? 0;
    sty.draftBaseVersion = sty.baseVersion;
    if (styleDirty()) writeDraft(at.who, { text: sty.draft, base: sty.draftBase, baseVersion: sty.draftBaseVersion });
  }
  renderStyles();
}

/**
 * 写库（保存、恢复通用版、撤销）都走这里：整个过程锁住页面；撞上冲突在锁里重新拉线上版本（之前的试写随之作废），
 * 锁放开时页面已经是新版。at = 点按钮那一刻的页面快照，之后的回填、提示条、撤销都认它。
 */
function styleWrite(at: ReturnType<typeof snap>, op: () => Promise<void>) {
  return locked(async () => {
    try {
      await op();
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'STALE' || code === 'STALE_BASE') return rebaseStyle(at, code);
      throw error;
    }
  }).catch((e: Error) => toast(e.message));
}

async function saveStyle(text: string, base: number, baseVersion: number, at: ReturnType<typeof snap>, name: string) {
  const prev = sty.styles.find((x) => x.teacherOpenId === at.who);
  const { style } = await api<{ style: Style }>(`/admin/styles/${at.who}`, { method: 'PUT', body: JSON.stringify({ parent: text, base, baseVersion, teacherName: name }) });
  afterWrite(at, text, [...sty.styles.filter((x) => x.teacherOpenId !== at.who), style]);
  undoToast('已保存，之后下课的家长总结按这份写法', at, () => styleWrite(at, () => (prev
    ? saveStyle(prev.parent, style.updatedAt, sty.baseVersion, at, name)
    : resetStyle(style, at, name))));
}

/** 恢复通用版：删掉这位老师的个人风格；点按钮时的本机草稿一起清掉（之后新输入的保留），撤销时连这份草稿一起放回 */
async function resetStyle(cur: Style, at: ReturnType<typeof snap>, name: string, undoable = false) {
  const atClick = readDraft(at.who);
  await api(`/admin/styles/${at.who}?base=${cur.updatedAt}`, { method: 'DELETE' });
  const now = readDraft(at.who);
  if (now && atClick && now.text === atClick.text && now.base === atClick.base) store.del(STYLE_DRAFT(at.who));
  afterWrite(at, null, sty.styles.filter((x) => x.teacherOpenId !== at.who));
  if (undoable) undoToast('已恢复通用版', at, () => styleWrite(at, async () => {
    if (!atClick) {
      await saveStyle(cur.parent, 0, sty.baseVersion, at, name); // 恢复前没有未保存的草稿：普通保存
      const back = sty.styles.find((x) => x.teacherOpenId === at.who);
      // 撤销途中重进过这位老师：页面上的徽标和草稿基线也同步成恢复出来的版本（正文保留新输入的）
      if (!back || onPage(at) || sty.who.openId !== at.who || !onStylesPage()) return;
      const d = readDraft(at.who);
      if (d) writeDraft(at.who, { ...d, base: back.updatedAt, baseVersion: sty.baseVersion });
      Object.assign(sty, { draftBase: back.updatedAt, draftBaseVersion: sty.baseVersion, tried: null });
      return renderStyles();
    }
    // 先把恢复前没保存的草稿按原老师放回本机和编辑器：中途离开页面、撞上冲突、请求失败都不丢（冲突重载会把它改为基于新版）
    writeDraft(at.who, { ...atClick, base: cur.updatedAt });
    if (onPage(at)) {
      Object.assign(sty, { draft: atClick.text, draftBase: cur.updatedAt, draftBaseVersion: atClick.baseVersion, tried: null });
      renderStyles();
    }
    const mark = sty.edits;
    await saveStyle(cur.parent, 0, sty.baseVersion, { ...at, edits: -1 }, name); // edits=-1：回来时不拿线上版本覆盖编辑器
    const back = sty.styles.find((x) => x.teacherOpenId === at.who);
    if (!back) return;
    // 本机现在的草稿（可能是撤销途中又写的新稿）改为基于刚恢复出来的版本；和恢复出来的正文一样就不必留
    const d = readDraft(at.who);
    if (d && norm(d.text) === norm(back.parent)) store.del(STYLE_DRAFT(at.who));
    else if (d) writeDraft(at.who, { ...d, base: back.updatedAt, baseVersion: sty.baseVersion });
    // 还是这位老师的页面（哪怕中途重进过）就同步基线；正文只在原页面、没再输入时换成本机草稿
    if (sty.who.openId !== at.who || !onStylesPage()) return;
    if (onPage(at) && sty.edits === mark && d) sty.draft = d.text;
    Object.assign(sty, { draftBase: back.updatedAt, draftBaseVersion: sty.baseVersion, tried: null });
    renderStyles();
  }));
}

/** 保存撞上别人刚存的新版（或通用版刚更新）：草稿留着、改为基于新版；点「放弃」看到的就是新版，再保存才覆盖 */
async function rebaseStyle(at: ReturnType<typeof snap>, code?: string) {
  const { styles, base, baseVersion } = await api<{ styles: Style[]; base: string; baseVersion: number }>('/admin/styles');
  if (!onPage(at)) return; // 已经换了老师：那位老师的草稿保持原来的版本，下次保存再提醒
  Object.assign(sty, { styles, base, baseVersion, tried: null }); // 线上变了，之前的试写不算数，要按新版再试
  sty.draftBase = styleOfWho()?.updatedAt ?? 0;
  sty.draftBaseVersion = baseVersion;
  if (styleDirty()) writeDraft(at.who, { text: sty.draft, base: sty.draftBase, baseVersion: sty.draftBaseVersion });
  renderStyles();
  toast(`${code === 'STALE_BASE' ? '通用版刚更新过' : '这份风格刚被别人保存过'}。你的草稿还在：点「放弃」看最新版本，再点保存会覆盖它`);
}

function discardStyle() {
  const at = snap();
  const before = readDraft(at.who);
  store.del(STYLE_DRAFT(at.who));
  fromSaved();
  sty.edits++;
  renderStyles();
  if (before) undoToast('已放弃改动', { ...at, edits: sty.edits }, async () => {
    writeDraft(at.who, before);
    Object.assign(sty, { draft: before.text, draftBase: before.base, draftBaseVersion: before.baseVersion });
    renderStyles();
  });
}

// ---------- 提示词 ----------

const pr = {
  versions: [] as Version[],
  draft: null as Prompts | null,
  tab: 'parent' as keyof Prompts,
  src: 'lesson' as 'lesson' | 'upload' | 'paste',
  lessonId: '',
  done: [] as Row[],
  file: null as File | null,
  fileTranscript: '',
  paste: '',
  out: null as Out | null,
  kind: 'summary' as 'summary' | 'report',
  compare: true,
  busy: false,
};
const live = () => pr.versions[0];
const pick = (p: Prompts): Prompts => ({ rules: p.rules, parent: p.parent, report: p.report, meeting: p.meeting });
/** 选中「会议纪要」栏时，测试用会议、生成会议纪要；其余三栏测试课程 */
const meetingMode = () => pr.tab === 'meeting';
const doneFor = () => pr.done.filter((l) => l.kind !== 'merged' && (l.kind === 'meeting') === meetingMode()); // 合并反馈没有转写，试不了提示词
const changed = () => KEYS.filter((k) => pr.draft![k] !== live()[k]);

async function showPrompts() {
  main.innerHTML = '<div class="empty"><span class="spin"></span></div>';
  const [{ versions }, { lessons }] = await Promise.all([
    api<{ versions: Version[] }>('/admin/prompts'),
    api<{ lessons: Row[] }>('/admin/lessons?stage=done'),
  ]);
  pr.versions = versions;
  pr.done = lessons;
  try {
    const saved = JSON.parse(store.get(DRAFT_KEY) ?? 'null') as Prompts | null;
    pr.draft = saved && KEYS.every((k) => typeof saved[k] === 'string') ? pick(saved) : pick(live());
  } catch {
    pr.draft = pick(live());
  }
  renderPrompts();
}

function renderPrompts() {
  const dirty = changed().length > 0;
  main.innerHTML = `
    <div class="head"><div class="row" style="gap:12px"><h1>提示词</h1><span class="badge b-ok"><i></i>线上 ${vname(live())}</span></div>
      <div class="row"><button class="btn" id="hist">${ICON.hist}历史版本</button><button class="btn pri" id="apply" ${dirty ? '' : 'disabled'}>应用到全部老师</button></div></div>
    <div class="split">
      <div class="card editor">
        <div class="bar2"><div class="tabs" role="tablist">${KEYS.map((k) => `<button class="tab" role="tab" data-ptab="${k}" aria-selected="${pr.tab === k}">${tabName(k)}</button>`).join('')}</div>
          <span class="saved" id="saved">${savedState()}</span></div>
        <textarea class="code" id="ed" spellcheck="false" aria-label="${KEY_NAMES[pr.tab]}提示词">${esc(pr.draft![pr.tab])}</textarea>
        <div class="hint">${meetingMode() ? '会议主题和日期会自动带上；输出的 JSON 结构写在代码里，这里只改文字要求。「通用规则」不用于会议' : '{学生} {课程} {日期} {老师} 会换成每节课的信息'}</div>
      </div>
      <div class="card test">
        <div class="row" style="justify-content:space-between"><h2>测试</h2>
          <div class="tabs">${([['lesson', '已有课程'], ['upload', '上传音频'], ['paste', '粘贴转写']] as const)
            .map(([k, t]) => `<button class="tab" data-src="${k}" aria-selected="${pr.src === k}">${t}</button>`).join('')}</div></div>
        ${sourceInput()}
        <button class="btn pri" id="gen">${ICON.spark}用草稿生成</button>
      </div>
    </div>
    <div id="out" class="out"></div>`;
  updateGen();
  renderOut();
}

const tabName = (k: keyof Prompts) => `${KEY_NAMES[k]}${pr.draft![k] !== live()[k] ? ' •' : ''}`;
const savedState = () => (changed().length ? '<span class="dot"></span>草稿，未生效<button class="btn ghost sm" id="discard">放弃</button>' : '与线上一致');

function sourceInput() {
  if (pr.src === 'lesson') {
    const done = doneFor();
    if (!done.some((l) => l._id === pr.lessonId)) pr.lessonId = done[0]?._id ?? '';
    return done.length
      ? `<select id="srcLesson" class="input" aria-label="选择${meetingMode() ? '会议' : '课程'}">${done.map((l) => `<option value="${esc(l._id)}" ${pr.lessonId === l._id ? 'selected' : ''}>${when(l.startAt)} ${esc([l.student, l.course].filter(Boolean).join(' · '))}</option>`).join('')}</select>`
      : `<div class="muted small">还没有已完成的${meetingMode() ? '会议' : '课程'}，可以上传音频或粘贴转写</div>`;
  }
  if (pr.src === 'upload') {
    return `<label class="drop" for="file">${pr.file ? `<b>${esc(pr.file.name)}</b>${pr.fileTranscript ? ' · 已转写' : ''}` : '选择 MP3 / M4A / WAV'}</label>
      <input type="file" id="file" accept="audio/*" hidden>`;
  }
  return `<textarea class="paste" id="paste" placeholder="把${meetingMode() ? '会议' : '课堂'}转写粘贴到这里">${esc(pr.paste)}</textarea>`;
}

function updateGen() {
  const ready = pr.src === 'lesson' ? Boolean(pr.lessonId) : pr.src === 'upload' ? Boolean(pr.file) : Boolean(pr.paste.trim());
  const gen = $<HTMLButtonElement>('#gen');
  if (gen) gen.disabled = pr.busy || !ready;
}

function editorChanged() {
  const dirty = changed().length > 0;
  $('#saved').innerHTML = savedState();
  $<HTMLButtonElement>('#apply').disabled = !dirty;
  document.querySelector(`[data-ptab="${pr.tab}"]`)!.textContent = tabName(pr.tab);
  if (dirty) store.set(DRAFT_KEY, JSON.stringify(pr.draft));
  else store.del(DRAFT_KEY);
}

function renderOut() {
  const el = $('#out');
  const o = pr.out;
  if (!el) return;
  if (!o) return void (el.innerHTML = '');
  if (o.busy) return void (el.innerHTML = `<div class="card steps"><div><span class="spin"></span> ${esc(o.busy)}</div></div>`);
  if (o.error) return void (el.innerHTML = `<div class="card steps err">${esc(o.error)}</div>`);
  const col = (which: 'draft' | 'live') => {
    const result = o[which];
    const label = which === 'draft' ? '草稿' : `线上 ${vname(live())}`;
    if (typeof result === 'string' || !result) return `<div class="card"><div class="tag">${label}</div><div class="err">${esc(result || '没有结果')}</div></div>`;
    if (pr.kind === 'summary') return `<div class="card"><div class="tag">${label}</div><pre class="summary">${esc(result.parentSummary)}</pre></div>`;
    return web(`report.html?p=${o.at}#preview=${which}`, label);
  };
  el.innerHTML = `
    <div class="row" style="justify-content:space-between">
      <div class="row" style="gap:12px"><h2>测试结果</h2><span class="muted small">${esc(o.label)}</span></div>
      <div class="row" style="gap:16px">
        <div class="tabs">${(o.meeting ? [['summary', '纪要文字'], ['report', '纪要网页']] as const : [['summary', '家长总结'], ['report', '学情报告']] as const).map(([k, t]) => `<button class="tab" data-kind="${k}" aria-selected="${pr.kind === k}">${t}</button>`).join('')}</div>
        <label class="sw"><input type="checkbox" id="cmp" ${pr.compare ? 'checked' : ''}>对比线上</label></div></div>
    <div class="cmp ${pr.compare ? 'two' : ''}"><div>${col('draft')}</div>${pr.compare ? `<div>${col('live')}</div>` : ''}</div>`;
}

const setBusy = (text: string) => {
  pr.out = { busy: text };
  renderOut();
};

/** 测试音频：分块传到云端拼回原文件 → 腾讯云识别 → 轮询拿转写 */
async function transcribe(file: File): Promise<string> {
  const uid = crypto.randomUUID().replaceAll('-', '');
  const parts = Math.ceil(file.size / UPLOAD_CHUNK);
  if (!parts || parts > 100) throw new Error('音频为空或超过 100 MB');
  for (let i = 0; i < parts; i++) {
    setBusy(`上传音频 ${i + 1}/${parts}`);
    await api(`/admin/uploads/${uid}/${i}`, { method: 'POST', body: file.slice(i * UPLOAD_CHUNK, (i + 1) * UPLOAD_CHUNK), headers: { 'content-type': 'audio/mpeg' } });
  }
  setBusy('提交转写');
  const { taskId } = await post<{ taskId: number }>(`/admin/uploads/${uid}/finish`, { parts });
  const started = Date.now();
  for (;;) {
    setBusy(`腾讯云转写中，已等 ${Math.round((Date.now() - started) / 1000)} 秒（1 小时的录音约需几分钟）`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    while (document.hidden) {
      await new Promise<void>((resolve) => document.addEventListener('visibilitychange', () => resolve(), { once: true }));
    }
    const s = await api<{ status: string; transcript?: string; message?: string }>(`/admin/asr/${taskId}`);
    if (s.status === 'failed') throw new Error(s.message);
    if (s.status === 'done') {
      if (!s.transcript?.trim()) throw new Error('录音里没有识别到语音');
      return s.transcript;
    }
  }
}

async function generate() {
  pr.busy = true;
  updateGen();
  try {
    let source: Record<string, string>;
    let label: string;
    const meeting = meetingMode();
    if (pr.src === 'lesson') {
      const lesson = pr.done.find((l) => l._id === pr.lessonId)!;
      source = { lessonId: lesson._id };
      label = `${when(lesson.startAt)} ${[lesson.student, lesson.course].filter(Boolean).join(' · ')}`;
    } else if (pr.src === 'upload') {
      if (!pr.fileTranscript) pr.fileTranscript = await transcribe(pr.file!);
      source = { transcript: pr.fileTranscript };
      label = pr.file!.name;
    } else {
      source = { transcript: pr.paste };
      label = '粘贴的转写';
    }
    setBusy('草稿和线上提示词各生成一次，约 1 分钟');
    const [draft, current] = await Promise.allSettled([
      post<Result>('/admin/preview', { prompts: pr.draft, kind: meeting ? 'meeting' : 'lesson', ...source }),
      post<Result>('/admin/preview', { prompts: pick(live()), kind: meeting ? 'meeting' : 'lesson', ...source }),
    ]);
    const value = (r: PromiseSettledResult<Result>) => (r.status === 'fulfilled' ? r.value : (r.reason as Error).message);
    pr.out = { label, at: Date.now(), meeting, draft: value(draft), live: value(current) };
    // 学情报告预览用线上 report.html 渲染：同域，数据经 localStorage 交过去
    for (const which of ['draft', 'live'] as const) {
      const r = pr.out[which];
      if (r && typeof r !== 'string') store.set(`classroom-preview:${which}`, JSON.stringify(r.reportData));
    }
  } catch (error) {
    pr.out = { error: (error as Error).message };
  } finally {
    pr.busy = false;
    renderOut();
    updateGen();
  }
}

function applyDialog() {
  const next = live().version + 1;
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form method="dialog" class="body">
    <h2>应用 v${next} 到全部老师？</h2>
    <div class="row">${changed().map((k) => `<span class="badge">${KEY_NAMES[k]}</span>`).join('')}</div>
    <div class="muted">之后下课生成的报告都会用新版本，已生成的不变。</div>
    <div class="row" style="justify-content:flex-end"><button class="btn" value="cancel">取消</button><button class="btn pri" value="ok" autofocus>应用</button></div></form>`;
  document.body.append(dialog);
  dialog.addEventListener('close', async () => {
    dialog.remove();
    if (dialog.returnValue !== 'ok') return;
    try {
      const { version } = await post<{ version: number }>('/admin/prompts', { prompts: pr.draft, base: live().version });
      pr.versions = (await api<{ versions: Version[] }>('/admin/prompts')).versions;
      pr.draft = pick(live());
      store.del(DRAFT_KEY);
      renderPrompts();
      toast(`已应用 v${version}，之后下课的报告都用新版本`);
    } catch (error) {
      toast((error as Error).message);
    }
  });
  dialog.showModal();
}

function historySheet() {
  const dialog = document.createElement('dialog');
  dialog.className = 'sheet';
  dialog.innerHTML = `<div class="body">
    <div class="row" style="justify-content:space-between"><h2>历史版本</h2><form method="dialog"><button class="btn ghost sm">关闭</button></form></div>
    <div>${pr.versions.map((v, i) => `<div class="ver"><div>
        <div class="row"><span class="who">${vname(v)}</span>${i === 0 ? '<span class="badge b-ok">线上</span>' : ''}</div>
        <div class="muted mono small">${v.createdAt ? `${when(v.createdAt)} · ` : ''}${esc(v.createdBy)}</div></div>
      ${i === 0 ? '' : `<button class="btn sm" data-load="${v.version}">载入为草稿</button>`}</div>`).join('')}</div></div>`;
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) return dialog.close(); // 点遮罩关闭
    const load = (event.target as HTMLElement).closest<HTMLElement>('[data-load]');
    if (!load) return;
    const version = pr.versions.find((v) => v.version === Number(load.dataset.load))!;
    pr.draft = pick(version);
    store.set(DRAFT_KEY, JSON.stringify(pr.draft));
    dialog.close();
    renderPrompts();
    toast(`${vname(version)} 已载入草稿`);
  });
  dialog.showModal();
}

// ---------- 管理员名单（只有超级管理员能进） ----------

interface Person { openId: string; name: string }
async function showAdmins() {
  const { owners, admins, people } = await api<{ owners: Person[]; admins: Array<Person & { addedBy: string }>; people: Person[] }>('/admin/admins');
  const ownerIds = new Set(owners.map((p) => p.openId));
  const adminIds = new Set(admins.map((p) => p.openId));
  const others = people.filter((p) => !ownerIds.has(p.openId) && !adminIds.has(p.openId));
  const row = (p: Person, role: string, action: string) =>
    `<tr style="cursor:default"><td class="who">${esc(p.name || '（还没登录过）')}</td><td class="muted">${role}</td><td style="text-align:right">${action}</td></tr>`;
  main.innerHTML = `
    <div class="head"><h1>管理员</h1></div>
    <p class="muted" style="margin:-8px 0 16px">超级管理员能看到所有老师的录音和报告，能改提示词和这份名单；老师用飞书登录后只看自己的课程和会议。老师要先登录过一次 App 或后台，才会出现在下面。</p>
    <div class="card tablewrap"><table><thead><tr><th>姓名</th><th>身份</th><th></th></tr></thead><tbody>
      ${owners.map((p) => row(p, '超级管理员 · 创建者', '<span class="muted">不能移除</span>')).join('')}
      ${admins.map((p) => row(p, `超级管理员 · ${esc(p.addedBy)} 添加`, `<button class="btn sm" data-unadmin="${esc(p.openId)}">取消管理员</button>`)).join('')}
      ${others.map((p) => row(p, '老师', `<button class="btn sm" data-admin="${esc(p.openId)}" data-name="${esc(p.name)}">设为超级管理员</button>`)).join('')}
    </tbody></table></div>`;
}

// ---------- 转写编辑：改错字、划词全部替换、说话人改名 ----------

const pop = document.body.appendChild(document.createElement('div'));
pop.className = 'pop';
pop.hidden = true;
let picked = '';
const hidePop = () => { picked = ''; pop.hidden = true; };
const short = (t: string) => (t.length > 12 ? `${t.slice(0, 12)}…` : t);
const countIn = (lines: TLine[], text: string) => lines.reduce((n, l) => n + l.text.split(text).length - 1, 0);

function place(x: number, y: number) {
  pop.style.left = `${Math.max(8, Math.min(x, innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(y, innerHeight - pop.offsetHeight - 8))}px`;
}
function edited() {
  ed!.dirty = true;
  ed!.rev++;
  if (!versionStale) $<HTMLButtonElement>('#edSave')?.removeAttribute('disabled');
}
/** 批量操作前先存一份，供「撤销」 */
function bulk(apply: () => void) {
  const before = ed!.lines.map((l) => ({ ...l }));
  apply();
  ed!.undo.push(before);
  ed!.dirty = true;
  ed!.rev++;
  renderTab();
}

/** 只要在一句话里选中了字就弹出（拖选、双击、Shift+方向键都算） */
/** 选中的字在哪份文字里出现几次：转写编辑时数整份转写，总结编辑时数整段总结 */
const countPicked = (text: string) => (pickIn === 'sum' ? sed!.text.split(text).length - 1 : countIn(ed!.lines, text));
let pickIn: 'tx' | 'sum' = 'tx';

function checkPick() {
  if (!(ed || sed) || !pop.hidden && pop.querySelector('form')) return;
  const sel = getSelection();
  const box = sel?.anchorNode?.parentElement?.closest('.tx, .sumed');
  const text = sel?.toString() ?? '';
  if (!sel || !box || !text.trim() || box !== sel.focusNode?.parentElement?.closest('.tx, .sumed')) return hidePop();
  pickIn = box.classList.contains('sumed') ? 'sum' : 'tx';
  if (pickIn === 'tx' && text.includes('\n')) return hidePop(); // 转写一句一行，跨句的选择不算
  if (text === picked && !pop.hidden) return;
  picked = text;
  pop.innerHTML = `<button class="link" data-p="open">全部替换 · ${countPicked(text)} 处</button>`;
  pop.hidden = false;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  place(r.right - 20, r.bottom + 6);
}
document.addEventListener('mouseup', () => setTimeout(checkPick));
document.addEventListener('keyup', (e) => { if ((e.target as HTMLElement).closest?.('.tx, .sumed')) checkPick(); });
document.addEventListener('mousedown', (e) => {
  if (pop.contains(e.target as Node)) { if ((e.target as HTMLElement).tagName === 'BUTTON') e.preventDefault(); } // 不让句子丢掉选区
  else if (pop.querySelector('form')) hidePop();
});

function renameForm(i: number, at: HTMLElement) {
  const who = ed!.lines[i].who;
  const n = ed!.lines.filter((l) => l.who === who).length;
  pop.innerHTML = `<form data-rename="${i}"><label>把「${esc(short(who))}」改成</label>
    <input value="${esc(who)}" list="whoList" aria-label="新名字" maxlength="20"><datalist id="whoList">${speakerNames(ed!.lines).map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
    ${n > 1 ? '<button type="button" class="btn sm" data-p="one">只改这句</button>' : ''}<button class="btn sm pri" data-p="all">${n > 1 ? `全部 ${n} 句` : '改名'}</button></form>`;
  pop.hidden = false;
  const r = at.getBoundingClientRect();
  place(r.left, r.bottom + 6);
  const input = pop.querySelector('input')!;
  input.focus();
  input.select();
}

pop.addEventListener('click', (e) => {
  const p = (e.target as HTMLElement).closest<HTMLElement>('[data-p]')?.dataset.p;
  if (p === 'open' && (ed || sed) && picked) {
    pop.innerHTML = `<form data-replace><label>把 ${countPicked(picked)} 处「${esc(short(picked))}」改成</label>
      <input value="${esc(picked)}" aria-label="替换成"><button class="btn sm pri">全部替换</button></form>`;
    place(pop.offsetLeft, pop.offsetTop);
    pop.querySelector('input')!.focus();
    pop.querySelector('input')!.select();
  }
  if (p === 'one') submitRename(true);
});
pop.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = pop.querySelector('form')!;
  if (form.dataset.rename) return submitRename(false);
  const to = pop.querySelector('input')!.value;
  const from = picked;
  hidePop();
  if (!from || to === from) return;
  if (pickIn === 'sum' && sed) {
    sed.undo.push(sed.text);
    sed.text = sed.text.split(from).join(to);
    sed.dirty = true;
    sed.rev++;
    renderTab();
    return queueSummarySave(0);
  }
  if (ed) bulk(() => ed!.lines.forEach((l) => { l.text = l.text.split(from).join(to); }));
});
function submitRename(one: boolean) {
  const i = Number(pop.querySelector<HTMLElement>('form')!.dataset.rename);
  const to = pop.querySelector('input')!.value.replace(/[\s[\]]/g, '').slice(0, 20); // 名字里不能有空格和方括号，否则行格式会乱
  const from = ed!.lines[i].who;
  hidePop();
  if (!to || to === from) return;
  bulk(() => (one ? [ed!.lines[i]] : ed!.lines.filter((l) => l.who === from)).forEach((l) => { l.who = to; }));
}

async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let saves = 0; // 开始存、存完各加一：和这中间重叠的读取可能是存之前的，不能盖回去
async function saveTranscript() {
  if (versionStale || !ed) return;
  const activeEd = ed;
  const snapInstanceId = activeEd.instanceId;
  const snapId = activeEd.id;
  const snapVersion = activeEd.audioVersion;
  const snapBase = activeEd.baseHash;
  const snapRev = activeEd.rev;
  const transcript = joinLines(activeEd.lines);
  const savedHash = sha256Sync(transcript);
  saves++;
  try {
    await api(`/admin/lessons/${snapId}/transcript`, {
      method: 'PUT',
      body: JSON.stringify({ transcript, base: snapBase, audioVersion: snapVersion }),
    });
  } catch (err) {
    if ((err as ApiErrorLike).code === 'STALE') {
      if (ed === activeEd && ed.instanceId === snapInstanceId && currentRouteDetailId === snapId) {
        enterVersionStale();
      }
    }
    throw err;
  }
  saves++;
  if (detail && detail._id === snapId && (detail.audioVersion ?? 0) === snapVersion) {
    Object.assign(detail, { transcript, transcriptEdited: true });
    keepDetail(detail);
  }
  // Astra P1-1: 回包严格核对同一编辑器实例与同一草稿
  if (ed !== activeEd || ed.instanceId !== snapInstanceId || currentRouteDetailId !== snapId) {
    return;
  }
  if (activeEd.rev !== snapRev || joinLines(activeEd.lines) !== transcript) {
    activeEd.baseHash = savedHash;
    activeEd.dirty = true;
    const saveBtn = $<HTMLButtonElement>('#edSave');
    if (saveBtn && !versionStale) saveBtn.disabled = false;
    toast('刚才的修改已保存，你新输入的内容仍保留');
    return;
  }
  ed = null;
  toast('转写已保存');
  renderTab();
}
let sumTimer = 0;
let sumSaving: Promise<void> | null = null;
function queueSummarySave(delay = 1000) {
  if (versionStale) return;
  clearTimeout(sumTimer);
  sumTimer = window.setTimeout(() => void saveSummary(), delay);
}
async function saveSummary() {
  if (versionStale) return;
  if (sumSaving) await sumSaving; // 一次只存一份，前一份存完再比较
  if (!sed?.dirty || versionStale) return;
  const activeSed = sed;
  const snapInstanceId = activeSed.instanceId;
  const snapId = activeSed.id;
  const snapVersion = activeSed.audioVersion;
  const snapBase = activeSed.baseHash;
  const snapRev = activeSed.rev;
  const isSameActive = () =>
    sed === activeSed && sed.instanceId === snapInstanceId && currentRouteDetailId === snapId;
  const state = (t: string) => {
    if (!isSameActive()) return;
    const el = $('#sumState');
    if (el) el.textContent = t;
  };
  const text = activeSed.text.replace(/\r/g, '').trim();
  if (!text) return state('总结不能为空，内容没有保存');
  activeSed.dirty = false;
  saves++;
  state('保存中…');
  sumSaving = (async () => {
    try {
      await api(`/admin/lessons/${snapId}/summary`, {
        method: 'PUT',
        body: JSON.stringify({ text, base: snapBase, audioVersion: snapVersion }),
      });
      saves++;
      activeSed.baseHash = sha256Sync(text);
      if (detail && detail._id === snapId && (detail.audioVersion ?? 0) === snapVersion) {
        detail.editedSummary = text;
        keepDetail(detail);
      }
      if (!isSameActive()) return;
      if (activeSed.rev !== snapRev || activeSed.text.replace(/\r/g, '').trim() !== text) {
        // 保存期间用户又输入了新字：仅推进已保存基线，绝不丢弃新输入，排期续存
        activeSed.dirty = true;
        state('有新修改，正在保存…');
        queueSummarySave(500);
        return;
      }
      state(detail?.kind === 'meeting' ? '已保存' : '已保存 · 老师在 App 里看到的也是这一版');
    } catch (e) {
      if (isSameActive()) {
        activeSed.dirty = true;
        if ((e as ApiErrorLike).code === 'STALE') enterVersionStale();
        else state((e as Error).message);
      }
    }
  })();
  await sumSaving;
  sumSaving = null;
}
const dirty = () => Boolean(ed?.dirty || sed?.dirty);
const leaveEditor = () => {
  if (sed?.dirty && !versionStale) { clearTimeout(sumTimer); void saveSummary(); } // 总结是自动保存的，离开前把最后几个字存掉
  return !ed?.dirty || confirm('转写还没保存，确定放弃这些修改？');
};
window.addEventListener('beforeunload', (e) => { if (dirty() || uploads.hasLive()) e.preventDefault(); });

// ---------- 手动上传交互流程 ----------

function openPickerFor(ctx: PickContext) {
  pickCtx = ctx;
  manualPicker.value = '';
  manualPicker.click(); // 必须在同一用户手势同步触发（iOS Safari）
}

async function handleResumeAction(lessonId: string) {
  const local = uploads.getJob(lessonId);
  if (local && local.status === 'commit-failed') {
    await uploads.retryCommit(lessonId);
    return;
  }
  if (local && local.status === 'interrupted' && local.file) {
    const isPut = local.uploadMode === 'put';
    const pct = local.pct;
    uploads.resume(lessonId);
    toast(isPut ? '已开始重新上传' : `已从 ${pct}% 接着传`);
    return;
  }
  const owner = uploads.isOwnerReady() ? uploads.getOwnerSync() : await uploads.ensureOwner();
  const cp = readCheckpoint(lessonId, owner);
  const rowMeta = list.rows.find((r) => r._id === lessonId) ?? (detail?._id === lessonId ? detail : null);
  if (cp && isCheckpointCommitReady(cp)) {
    await uploads.retryCommit(lessonId, { student: rowMeta?.student, course: rowMeta?.course });
    return;
  }
  if (cp) {
    // Opus P1-3：先弹说明 dialog，主按钮同步 click 手势内打开文件选择器
    openReselectResumeDialog({
      cp,
      onPickFile: () =>
        openPickerFor({
          lessonId,
          isReplace: Boolean(cp.isReplace),
          staysOnList: !currentRouteDetailId,
          resumeCheckpoint: cp,
        }),
    });
    return;
  }
  // 本机无断点记录（换了设备），跳转详情页或打开「放弃旧进度并重传」确认
  if (currentRouteDetailId !== lessonId) {
    location.hash = `#/lessons/${lessonId}`;
  } else if (detail?.activeManualUpload?.uploadId) {
    promptAbandonAndReupload(lessonId, detail.activeManualUpload.uploadId, Boolean(detail.activeManualUpload.isReplace));
  } else {
    openPickerFor({ lessonId, isReplace: Boolean(detail?.activeManualUpload?.isReplace), staysOnList: false });
  }
}

function promptAbandonAndReupload(lessonId: string, oldUploadId: string, isReplace: boolean) {
  const dlg = document.createElement('dialog');
  dlg.className = 'manual-dialog';
  dlg.innerHTML = `<div class="body">
    <div class="modal-head">
      <h2>放弃旧进度并重新上传？</h2>
      <button type="button" class="btn sm ghost" data-close aria-label="关闭">${MANUAL_ICON.x}</button>
    </div>
    <div class="modal-desc">将先取消之前未完成的上传任务，再重新选择文件并创建新的上传。</div>
    <div class="modal-foot">
      <button type="button" class="btn sm" data-close>先不放弃</button>
      <button type="button" class="btn sm pri" id="abandonPickBtn" autofocus>放弃并选文件</button>
    </div>
  </div>`;
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close('cancel'); });
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close('cancel')));
  dlg.querySelector('#abandonPickBtn')?.addEventListener('click', () => {
    dlg.close('pick');
    openPickerFor({ lessonId, isReplace, staysOnList: false, abandonOldUid: oldUploadId });
  });
  dlg.showModal();
}

function mountLoadingDialog(message: string): HTMLDialogElement {
  const loadingDlg = document.createElement('dialog');
  loadingDlg.className = 'manual-dialog';
  loadingDlg.innerHTML = `<div class="empty" style="padding:28px"><span class="spin" aria-hidden="true"></span><div class="small muted" style="margin-top:8px">${esc(message)}</div></div>`;
  document.body.append(loadingDlg);
  loadingDlg.showModal();
  return loadingDlg;
}

async function ensureLessonForConfirm(lessonId: string): Promise<Detail> {
  if (detail && detail._id === lessonId) return detail;
  return api<Detail>(`/admin/lessons/${lessonId}`);
}

async function submitAudioSign(
  lesson: Detail,
  inspected: Awaited<ReturnType<typeof inspectAudioFile>>,
  isReplace: boolean,
  takeoverApp: boolean,
  staysOnList: boolean,
) {
  const lockedViewAs = viewAs?.openId ?? '';
  const capturedSeq = routeSeq;
  try {
    const signPayload = buildAudioSignPayload({ lesson, inspected, isReplace, takeoverApp });
    const sign = await api<AudioSignRes>(`/admin/lessons/${lesson._id}/audio-sign`, {
      method: 'POST',
      headers: { 'x-view-as': lockedViewAs },
      body: JSON.stringify(signPayload),
    });
    const job = await uploads.start({
      lessonId: lesson._id,
      student: lesson.student,
      course: lesson.course,
      file: inspected.file,
      ext: inspected.ext,
      head64Hash: inspected.head64Hash,
      isReplace,
      sign,
      viewAs: lockedViewAs,
    });
    if (detail && detail._id === lesson._id && currentRouteDetailId === lesson._id && routeSeq === capturedSeq) {
      detail.activeManualUpload = sign.upload;
      if (!staysOnList) paintLesson(detail);
    }
    if (job.status === 'queued') {
      const ahead = Math.max(1, uploads.activeSigningCount() - 1);
      toast(`已加入队列，前面还有 ${ahead} 个`);
    } else {
      toast(inspected.sizeBytes > 20 * 1024 * 1024 ? '已开始上传（大文件：可以先处理别的课，进度在右下角）' : '已开始上传');
    }
    void snapshot.drop(keyOf(`/admin/lessons/${lesson._id}`));
    void snapshot.drop(keyOf('/admin/boot?lessons=1'));
  } catch (err) {
    const apiErr = err as ApiErrorLike;
    if (apiErr.code === 'TAKEOVER_REQUIRED') {
      openConfirmUploadForLesson(lesson, inspected, isReplace, true, staysOnList);
      return;
    }
    if (apiErr.code === 'UPLOAD_BUSY' && apiErr.body?.mine && apiErr.body?.upload?.uploadId) {
      const busyUid = String(apiErr.body.upload.uploadId);
      openDangerConfirmDialog({
        title: '你上次的上传还没完成',
        body: '要放弃上次未完成的上传，改为上传这个新文件吗？',
        confirmLabel: '放弃上次，改传这个',
        cancelLabel: '继续上次',
        onCancel: () => void handleResumeAction(lesson._id),
        onConfirm: async () => {
          await uploads.cancel(lesson._id, busyUid);
          await submitAudioSign(lesson, inspected, isReplace, takeoverApp, staysOnList);
        },
      });
      return;
    }
    toast(friendlyApiError(apiErr));
    if (apiErr.code === 'STALE' || apiErr.code === 'UPLOAD_BUSY' || apiErr.code === 'STUDENT_CHANGED') {
      if (currentRouteDetailId === lesson._id && routeSeq === capturedSeq) {
        void reopen(lesson._id, { expectedRouteSeq: capturedSeq });
      } else {
        void snapshot.drop(keyOf(`/admin/lessons/${lesson._id}`));
        if ($('#rows')) void loadLessons();
      }
    }
  }
}

function openConfirmUploadForLesson(
  lesson: Detail,
  inspected: Awaited<ReturnType<typeof inspectAudioFile>>,
  isReplace: boolean,
  forceWaiting: boolean,
  staysOnList: boolean,
  oldUid?: string,
) {
  const isWaiting = forceWaiting || waitingForUpload(lesson);
  const caps = lesson.capabilities ?? DEFAULT_CAPS;
  const otherStudentNames = [...new Set(allPeople.map((p) => p.student).filter((s) => s && s !== lesson.student))];
  openConfirmUploadDialog({
    lesson: {
      _id: lesson._id,
      student: lesson.student,
      course: lesson.course,
      teacherName: lesson.teacherName,
      startAt: lesson.startAt,
      endAt: lesson.endAt,
      planMins: lesson.planMins ?? Math.max(1, Math.round((lesson.endAt - lesson.startAt) / 60_000)),
      stage: lesson.stage,
      isWaiting,
      share: lesson.stats?.share ?? null,
      hasEditedSummary: Boolean(lesson.editedSummary),
      mergedIntoCount: lesson.mergedInto?.length ?? 0,
      capabilities: caps,
    },
    inspected,
    isReplace,
    myName,
    otherStudentNames,
    onRepick: () => openPickerFor({ lessonId: lesson._id, isReplace, staysOnList, abandonOldUid: oldUid }),
    onConfirm: async () => {
      if (oldUid) {
        try {
          await uploads.cancel(lesson._id, oldUid);
        } catch (err) {
          toast(friendlyApiError(err));
          return;
        }
      }
      await submitAudioSign(lesson, inspected, isReplace, isWaiting, staysOnList);
    },
  });
}

async function resumeMatchedFile(file: File, head64: string, cp: UploadCheckpoint, ctx: PickContext) {
  const row = list.rows.find((r) => r._id === ctx.lessonId) ?? detail;
  const pct = cp.sizeBytes > 0 ? Math.min(99, Math.round((cp.offset / cp.sizeBytes) * 100)) : 0;
  const safeName = truncateFileNameKeepExt(file.name, 120);
  await uploads.resumeFromCheckpoint({
    lessonId: ctx.lessonId,
    student: row?.student ?? '',
    course: row?.course ?? '',
    file,
    ext: safeName.includes('.') ? safeName.split('.').pop()!.toLowerCase() : 'm4a',
    head64Hash: head64,
    checkpoint: cp,
    isReplace: Boolean(cp.isReplace ?? ctx.isReplace),
  });
  toast(cp.uploadMode === 'put' ? '已开始重新上传' : `已从 ${pct}% 接着传`);
}

function promptDifferentFileThanCheckpoint(file: File, cp: UploadCheckpoint, ctx: PickContext) {
  const pct = cp.sizeBytes > 0 ? Math.min(99, Math.round((cp.offset / cp.sizeBytes) * 100)) : 0;
  openDangerConfirmDialog({
    title: '这不是刚才那个文件',
    body: `刚才是「${cp.fileName}」（已传 ${pct}%），这次选的是「${file.name}」。要放弃原来的进度、改传这个吗？`,
    confirmLabel: '放弃原进度，改传这个',
    cancelLabel: '重选刚才的文件',
    onCancel: () => openPickerFor({ ...ctx }),
    onConfirm: async () => {
      const [inspected, lesson] = await Promise.all([
        inspectAudioFile(file),
        ensureLessonForConfirm(ctx.lessonId),
      ]);
      // 不在这里 cancel 旧任务，延后到核对弹窗主按钮才取消，避免核对弹窗点取消丢断点
      queueMicrotask(() => {
        openConfirmUploadForLesson(lesson, inspected, ctx.isReplace, false, ctx.staysOnList, cp.uploadId);
      });
    },
  });
}

manualPicker.addEventListener('change', async () => {
  const file = manualPicker.files?.[0];
  manualPicker.value = '';
  const ctx = pickCtx;
  pickCtx = null;
  if (!file || !ctx) return;

  const loadingDlg = mountLoadingDialog('正在读取文件…');
  const closeLoading = () => {
    if (loadingDlg.isConnected) {
      loadingDlg.close();
      loadingDlg.remove();
    }
  };
  try {
    const owner = await uploads.ensureOwner();
    const existingLocal = uploads.getJob(ctx.lessonId);
    const localCp = ctx.resumeCheckpoint ?? readCheckpoint(ctx.lessonId, owner);
    const knownRow = list.rows.find((r) => r._id === ctx.lessonId) ?? (detail?._id === ctx.lessonId ? detail : null);
    const knownSigningUid =
      existingLocal?.status === 'interrupted'
        ? existingLocal.uploadId
        : knownRow?.activeManualUpload?.status === 'signing'
          ? knownRow.activeManualUpload.uploadId
          : '';

    // 1. 显式续传（点「继续上传/重选文件续传」）或本地已有匹配的断点 + 已知 signing/interrupted 任务
    if (!ctx.abandonOldUid && localCp && (ctx.resumeCheckpoint || (knownSigningUid && localCp.uploadId === knownSigningUid))) {
      const head64 = await computeHead64Hash(file);
      closeLoading();
      if (matchesCheckpoint(localCp, file, head64)) {
        await resumeMatchedFile(file, head64, localCp, ctx);
        return;
      }
      promptDifferentFileThanCheckpoint(file, localCp, ctx);
      return;
    }

    const [inspected, lesson] = await Promise.all([
      inspectAudioFile(file),
      ensureLessonForConfirm(ctx.lessonId),
    ]);
    closeLoading();
    const activeSigning = lesson.activeManualUpload?.status === 'signing' ? lesson.activeManualUpload.uploadId : '';
    const oldUid = ctx.abandonOldUid || (existingLocal?.status === 'interrupted' ? existingLocal.uploadId : activeSigning);

    // 2. 从「上传音频」进入、拉取详情后才发现服务端有本人 signing 断点：先比对是否同一文件
    if (!ctx.abandonOldUid && oldUid && localCp && localCp.uploadId === oldUid) {
      if (matchesCheckpoint(localCp, file, inspected.head64Hash)) {
        await resumeMatchedFile(file, inspected.head64Hash, localCp, ctx);
        return;
      }
      promptDifferentFileThanCheckpoint(file, localCp, { ...ctx, resumeCheckpoint: localCp });
      return;
    }

    openConfirmUploadForLesson(lesson, inspected, ctx.isReplace, false, ctx.staysOnList, oldUid || undefined);
  } catch (err) {
    closeLoading();
    toast(friendlyApiError(err));
  }
});

async function openVersionPreview(slot: 'original' | 'previous') {
  if (!detail) return;
  if (!leaveEditor()) return;
  const capturedSeq = routeSeq;
  ed = null;
  sed = null;
  previewSlot = slot;
  previewDoc = null;
  previewLoading = true;
  paintLesson(detail);
  const id = detail._id;
  try {
    const pv = await api<VersionPreview>(`/admin/lessons/${id}/version-preview?slot=${slot}`);
    if (currentRouteDetailId !== id || routeSeq !== capturedSeq || previewSlot !== slot) return;
    previewDoc = pv;
    previewLoading = false;
    paintLesson(detail);
  } catch (err) {
    toast(friendlyApiError(err));
    if (detail && currentRouteDetailId === id && routeSeq === capturedSeq) {
      previewSlot = null;
      previewDoc = null;
      previewLoading = false;
      paintLesson(detail);
    }
  }
}

async function handleCheckProgress(uploadId: string) {
  if (!detail || isCheckingProgress(uploadId)) return;
  const id = detail._id;
  const capturedSeq = routeSeq;
  checkingUploadId = uploadId;
  if (!patchCheckProgressButton()) refreshDetailProgressSlot();
  try {
    const res = await post<{ upload: ActiveManualUpload }>(`/admin/lessons/${id}/audio-check`, { uploadId });
    startCheckCooldown(uploadId, 30);
    if (res.upload.status === 'published') {
      toast('已经生成好了');
      await reopen(id, { clearEditor: false, expectedRouteSeq: capturedSeq });
      return;
    }
    if (res.upload.status === 'failed' || res.upload.status === 'cancelled') {
      await reopen(id, { clearEditor: false, expectedRouteSeq: capturedSeq });
      return;
    }
    if (detail && detail._id === id && currentRouteDetailId === id && routeSeq === capturedSeq) {
      detail.activeManualUpload = res.upload;
      refreshDetailProgressSlot();
    } else {
      void snapshot.drop(keyOf(`/admin/lessons/${id}`));
    }
    toast(res.upload.status === 'summarizing' ? '还在生成总结，好了会飞书通知你' : '还在转文字，好了会飞书通知你');
  } catch (err) {
    const apiErr = err as ApiErrorLike;
    if (apiErr.code === 'RATE_LIMITED' || apiErr.status === 429) {
      const sec = Number(apiErr.body?.retryAfterSec) || 30;
      startCheckCooldown(uploadId, sec);
      toast(`刚检查过，${sec} 秒后再试`);
    } else {
      toast(friendlyApiError(apiErr));
    }
  } finally {
    if (checkingUploadId === uploadId) checkingUploadId = '';
    if (detail && detail._id === id && currentRouteDetailId === id && routeSeq === capturedSeq) {
      patchCheckProgressButton();
    }
  }
}

// 零轮询（§0.4）：切回前台 ≥ 60s 且详情有处理中的在途任务时，刷新一次详情
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !token || !detail || currentRouteDetailId !== detail._id) return;
  const st = detail.activeManualUpload?.status;
  if (!st || !['uploaded', 'submitting', 'transcribing', 'summarizing'].includes(st)) return;
  if (Date.now() - lastDetailFetchedAt < 60_000) return;
  lastDetailFetchedAt = Date.now();
  void showLesson(detail._id).catch(() => { /* 忽略 */ });
});

// ---------- 事件 ----------

let searchTimer = 0;
document.addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  // 先于 tr[data-id] / .m-card[data-id] 命中列表操作按钮，防止触发行跳转
  const listUpBtn = target.closest<HTMLElement>('[data-up]');
  if (listUpBtn) {
    event.stopPropagation();
    openPickerFor({
      lessonId: listUpBtn.dataset.up!,
      isReplace: listUpBtn.dataset.replace === '1',
      staysOnList: true,
    });
    return;
  }
  const listResumeBtn = target.closest<HTMLElement>('[data-resume]');
  if (listResumeBtn) {
    event.stopPropagation();
    void handleResumeAction(listResumeBtn.dataset.resume!);
    return;
  }
  const listProgBtn = target.closest<HTMLElement>('[data-progress]');
  if (listProgBtn) {
    event.stopPropagation();
    location.hash = `#/lessons/${listProgBtn.dataset.progress!}`;
    return;
  }

  const el = target.closest<HTMLElement>('button,tr[data-id],.m-card[data-id]');
  if (!el) return;
  const { dataset: ds, id } = el;
  if (id === 'logout') {
    const unfinished = uploads.unfinishedCount();
    if (unfinished > 0) {
      return openDangerConfirmDialog({
        title: '确定退出登录？',
        body: `还有 ${unfinished} 个录音没传完，退出会中断上传。断点会保留，重新登录后可以接着传。`,
        confirmLabel: '退出登录',
        cancelLabel: '留下继续传',
        onConfirm: () => logout(true),
      });
    }
    return logout(true);
  }
  if (id === 'viewExit') return setView(null);
  if (id === 'copyPageLink') return void copy(location.href, '链接，请粘贴到 Safari / 系统浏览器打开');
  if (id === 'reloginSchedule') return logout(false);
  if (id === 'syncScheduleBtn') return void triggerScheduleSync(true);
  if (id === 'reloadListBtn') return void loadLessons().catch((e: Error) => toast(e.message));
  if (id === 'todoToggle' || id === 'todoToggleM') {
    list.stage = list.stage === 'needs-upload' ? '' : 'needs-upload';
    renderHead();
    updateNavCounts();
    return void loadLessons().catch((e: Error) => toast(e.message));
  }
  // 详情页手动上传与版本操作
  if (id === 'uploadAudioBtn' && detail) {
    if (!leaveEditor()) return;
    return openPickerFor({ lessonId: detail._id, isReplace: false, staysOnList: false });
  }
  if (id === 'replaceAudioBtn' && detail) {
    if (!leaveEditor()) return;
    return openPickerFor({ lessonId: detail._id, isReplace: true, staysOnList: false });
  }
  if (id === 'resumeLocalBtn' && detail) {
    return void handleResumeAction(detail._id);
  }
  if (id === 'resumeCheckpointBtn' && detail) {
    return void handleResumeAction(detail._id);
  }
  if (id === 'abandonAndReuploadBtn' && detail) {
    const boundUid = ds.uid || detail.activeManualUpload?.uploadId || '';
    const isRep = Boolean(detail.activeManualUpload?.isReplace);
    return promptAbandonAndReupload(detail._id, boundUid, isRep);
  }
  if (id === 'repickInterruptedBtn' && detail) {
    const isRep = Boolean(uploads.getJob(detail._id)?.isReplace ?? detail.activeManualUpload?.isReplace);
    return openPickerFor({ lessonId: detail._id, isReplace: isRep, staysOnList: false });
  }
  if (id === 'retryCommitBtn' && detail) {
    return void uploads.retryCommit(detail._id, { student: detail.student, course: detail.course });
  }
  if (id === 'cancelUploadBtn' && detail) {
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    const boundUid = ds.uid || uploads.getJob(boundId)?.uploadId || '';
    const job = uploads.getJob(boundId);
    const pct = job?.pct ?? 0;
    const sentSize = job ? formatMB(job.displayedBytes ?? job.offset) : '0 KB';
    const totalSize = job ? formatMB(job.sizeBytes) : '0 KB';
    return openDangerConfirmDialog({
      title: '取消上传？',
      body: `已传 ${pct}%（${sentSize} / ${totalSize}），取消后这次上传进度会清除。`,
      confirmLabel: '取消上传',
      cancelLabel: '继续上传',
      onConfirm: async () => {
        const cur = uploads.getJob(boundId);
        if (cur && boundUid && cur.uploadId !== boundUid) {
          toast('任务状态已变化，无需取消');
          return;
        }
        await uploads.cancel(boundId, boundUid);
        toast('已取消上传');
        void reopen(boundId, { expectedRouteSeq: capturedSeq });
      },
    });
  }
  if (id === 'discardInterruptedBtn' && detail) {
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    const boundUid = ds.uid || uploads.getJob(boundId)?.uploadId || detail.activeManualUpload?.uploadId || '';
    const pct = ds.pct || '0';
    return openDangerConfirmDialog({
      title: '放弃没传完的上传？',
      body: `已保存的 ${pct}% 断点会清除，之后需要重新选文件上传。`,
      confirmLabel: '放弃',
      cancelLabel: '保留断点',
      onConfirm: async () => {
        await uploads.cancel(boundId, boundUid);
        toast('已取消上传');
        void reopen(boundId, { expectedRouteSeq: capturedSeq });
      },
    });
  }
  if (id === 'abortReplaceBtn' && detail) {
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    const boundUid = ds.uid || detail.activeManualUpload?.uploadId || '';
    return openDangerConfirmDialog({
      title: '放弃这次替换？',
      body: '放弃后会停止处理新上传的录音，原版本录音、总结和家长链接保持不变。',
      confirmLabel: '放弃替换',
      cancelLabel: '继续等待',
      onConfirm: async () => {
        try {
          await post(`/admin/lessons/${boundId}/audio-cancel`, { uploadId: boundUid });
          removeCheckpoint(boundId, boundUid);
          toast('已放弃替换，原版本保持不变');
          void reopen(boundId, { expectedRouteSeq: capturedSeq });
        } catch (err) {
          const apiErr = err as ApiErrorLike;
          if (apiErr.code === 'ALREADY_PUBLISHED') {
            toast('新版已生成并发布，可以用「撤回」恢复原来的版本');
            void reopen(boundId, { clearEditor: false, expectedRouteSeq: capturedSeq });
            return;
          }
          throw err;
        }
      },
    });
  }
  if (id === 'keepOriginalBtn' && detail) {
    const btn = el as HTMLButtonElement;
    if (btn.disabled) return;
    const origText = btn.textContent || '保留原版本';
    btn.disabled = true;
    btn.textContent = '处理中…';
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    const boundUid = ds.uid || detail.activeManualUpload?.uploadId || '';
    return void post(`/admin/lessons/${boundId}/audio-cancel`, { uploadId: boundUid })
      .then(() => { toast('已保留原版本，家长链接没有受影响'); return reopen(boundId, { expectedRouteSeq: capturedSeq }); })
      .catch((e: Error) => {
        btn.disabled = false;
        btn.textContent = origText;
        toast(friendlyApiError(e));
      });
  }
  if (id === 'dismissFailedUploadBtn' && detail) {
    const btn = el as HTMLButtonElement;
    if (btn.disabled) return;
    const origText = btn.textContent || '放弃这次上传';
    btn.disabled = true;
    btn.textContent = '处理中…';
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    const boundUid = ds.uid || detail.activeManualUpload?.uploadId || '';
    const wasUnrecorded = detail.hasRow === false;
    return void post(`/admin/lessons/${boundId}/audio-cancel`, { uploadId: boundUid })
      .then(() => { toast(wasUnrecorded ? '已移除，恢复为未录音' : '已放弃这次上传'); return reopen(boundId, { expectedRouteSeq: capturedSeq }); })
      .catch((e: Error) => {
        btn.disabled = false;
        btn.textContent = origText;
        toast(friendlyApiError(e));
      });
  }
  if (id === 'checkProgressBtn' && detail) {
    const boundUid = ds.uid || detail.activeManualUpload?.uploadId || '';
    if (boundUid) return void handleCheckProgress(boundUid);
    return;
  }
  if ((id === 'manualResubmitBtn' || id === 'manualAttachTaskBtn') && detail) {
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    const boundUid = ds.uid || detail.activeManualUpload?.uploadId || '';
    if (id === 'manualResubmitBtn') {
      if (!confirm('确认腾讯云里没有这节课的任务？已有任务再提交会重复扣费。')) return;
      return void post(`/admin/lessons/${boundId}/audio-check`, { uploadId: boundUid, action: 'resubmit' })
        .then(() => { toast('已重新提交腾讯识别'); return reopen(boundId, { expectedRouteSeq: capturedSeq }); })
        .catch((e: Error) => toast(friendlyApiError(e)));
    }
    const raw = (document.querySelector<HTMLInputElement>('#manualAttachTaskInput')?.value ?? '').trim();
    if (!/^\d+$/.test(raw)) return void toast('请填腾讯云录音识别的任务号（数字）');
    return void post(`/admin/lessons/${boundId}/audio-check`, { uploadId: boundUid, action: 'attachTask', taskId: Number(raw) })
      .then(() => { toast('已接回原任务，几分钟内出结果'); return reopen(boundId, { expectedRouteSeq: capturedSeq }); })
      .catch((e: Error) => toast(friendlyApiError(e)));
  }
  if (ds.vpreview && detail) {
    return void openVersionPreview(ds.vpreview as 'original' | 'previous');
  }
  if (id === 'exitVersionPreview' && detail) {
    previewSlot = null;
    previewDoc = null;
    previewLoading = false;
    return void paintLesson(detail);
  }
  if ((id === 'openRollbackBtn' || id === 'rollbackPreviewBtn') && detail) {
    if (!leaveEditor()) return;
    const d = detail;
    const capturedSeq = routeSeq;
    return openRollbackDialog({
      detail: d,
      initialSlot: previewSlot,
      onRollback: async (slot, expectedEditHash, expectedAudioVersion, expectedTargetVersion) => {
        await post(`/admin/lessons/${d._id}/audio-rollback`, {
          slot,
          expectedEditHash,
          expectedAudioVersion,
          expectedTargetVersion,
        });
        const label = slot === 'original' ? originalLabel(d.versions?.original) : '上一版';
        if (currentRouteDetailId === d._id && routeSeq === capturedSeq) {
          previewSlot = null;
          previewDoc = null;
        }
        toast(`已切换为「${label}」（刚退出的版本仍可随时恢复）`);
        await reopen(d._id, { clearEditor: true, expectedRouteSeq: capturedSeq });
      },
      onRefresh: () => void reopen(d._id, { clearEditor: true, expectedRouteSeq: capturedSeq }),
    });
  }
  if (id === 'removeManualBtn' && detail) {
    if (!leaveEditor()) return;
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    const boundHash = detail.editHash ?? '';
    const boundAudioVersion = detail.audioVersion ?? 0;
    return openDangerConfirmDialog({
      title: '移除这次手动上传？',
      body: '移除后这节课恢复为「未录音」，对应的转写、家长总结和学情报告会删除，家长链接失效；已发给老师的飞书消息不会撤回。',
      confirmLabel: '确认移除',
      cancelLabel: '保留',
      onConfirm: async () => {
        await post(`/admin/lessons/${boundId}/audio-remove`, {
          expectedEditHash: boundHash,
          expectedAudioVersion: boundAudioVersion,
        });
        toast('已移除手动上传，恢复为未录音');
        await reopen(boundId, { clearEditor: true, expectedRouteSeq: capturedSeq });
      },
    });
  }
  if (id === 'copyStaleDraft') {
    const parts: string[] = [];
    if (ed?.dirty) parts.push(`【转写】\n${joinLines(ed.lines)}`);
    if (sed?.dirty) parts.push(`【${detail?.kind === 'meeting' ? '会议纪要' : '家长总结'}】\n${sed.text}`);
    const txt = parts.length > 1
      ? parts.join('\n\n---\n\n')
      : ed?.dirty
        ? joinLines(ed.lines)
        : sed?.dirty
          ? sed.text
          : ed
            ? joinLines(ed.lines)
            : (sed?.text ?? '');
    return void copy(txt, '你改的内容');
  }
  if (id === 'loadNewVersion' && detail) {
    const boundId = detail._id;
    const capturedSeq = routeSeq;
    if (dirty() && !confirm('放弃你在旧版本上的修改，载入新版本？')) return;
    return void reopen(boundId, { clearEditor: true, expectedRouteSeq: capturedSeq });
  }
  // 课程
  if (ds.id) return void (location.hash = `#/lessons/${ds.id}`);
  if (id === 'loadMore') return void loadLessons(true).catch((e: Error) => toast(e.message));
  if (ds.tab) return (detailTab = ds.tab), renderTab();
  if (ds.at) {
    const audio = $<HTMLAudioElement>('#audio');
    if (audio) {
      audio.currentTime = Number(ds.at);
      void audio.play();
    }
    return;
  }
  if (id === 'edStart' && !previewSlot) {
    const initTx = detail!.transcript ?? '';
    ed = {
      instanceId: ++editorInstanceSeq,
      id: detail!._id,
      audioVersion: detail!.audioVersion ?? 0,
      baseHash: sha256Sync(initTx),
      lines: parseLines(initTx),
      undo: [],
      dirty: false,
      rev: 0,
    };
    return renderTab();
  }
  if (id === 'edCancel') return void (leaveEditor() && ((ed = null), hidePop(), renderTab()));
  if (id === 'edUndo' && ed?.undo.length) return (ed.lines = ed.undo.pop()!), (ed.dirty = true), (ed.rev++), renderTab();
  if (id === 'edSave') {
    if (versionStale || !ed) return;
    const saveBtn = el as HTMLButtonElement;
    const snapEd = ed;
    saveBtn.disabled = true;
    return void saveTranscript().catch((e: Error) => {
      toast(friendlyApiError(e));
      if (ed === snapEd && !versionStale) saveBtn.disabled = false;
    });
  }
  if (ds.who && ed) return renameForm(Number(ds.who), el);
  if (id === 'sumUndo' && sed?.undo.length) return (sed.text = sed.undo.pop()!), (sed.dirty = true), (sed.rev++), renderTab(), queueSummarySave(0);
  if (id === 'dltxt') {
    const text = previewSlot && previewDoc ? (previewDoc.transcript ?? '') : (detail!.transcript ?? '');
    return download(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${detail!.fileName}_转写.txt`);
  }
  if (id === 'copySummary') {
    const text = previewSlot && previewDoc
      ? (previewDoc.editedSummary || previewDoc.summary || '')
      : (sed?.text || detail!.editedSummary || detail!.summary || '');
    return void copy(text, detail!.kind === 'meeting' ? '会议纪要' : '家长总结');
  }
  if (ds.copy) return void copy(ds.copy, '报告链接');
  if (ds.admin) {
    if (!confirm(`把 ${ds.name} 设为超级管理员？他将能看到所有老师的录音和报告，并能修改提示词。`)) return;
    return void api(`/admin/admins/${ds.admin}`, { method: 'PUT', body: JSON.stringify({ name: ds.name }) }).then(showAdmins).catch((e: Error) => toast(e.message));
  }
  if (ds.unadmin) return void api(`/admin/admins/${ds.unadmin}`, { method: 'DELETE' }).then(showAdmins).catch((e: Error) => toast(e.message));
  if (id === 'tencentResubmit' || id === 'tencentLink') {
    const boundId = detail!._id;
    const capturedSeq = routeSeq;
    const tencent = id === 'tencentResubmit' ? 'resubmit' : (document.querySelector<HTMLInputElement>('#tencentTask')?.value ?? '').trim();
    if (id === 'tencentLink' && !/^\d+$/.test(tencent)) return void toast('请填腾讯云录音识别的任务号（数字）');
    if (id === 'tencentResubmit' && !confirm('确认腾讯云里没有这节课的任务？已有任务再提交会重复扣费。')) return;
    return void post(`/admin/lessons/${boundId}/retry`, { tencent })
      .then(() => { toast(id === 'tencentResubmit' ? '已重新提交腾讯识别' : '已接回原任务，几分钟内出结果'); return reopen(boundId, { expectedRouteSeq: capturedSeq }); })
      .catch((e: Error) => toast(e.message));
  }
  if (id === 'retry') {
    const boundId = detail!._id;
    const capturedSeq = routeSeq;
    return void post(`/admin/lessons/${boundId}/retry`, {})
      .then(() => { toast('已重新开始处理，几分钟内出结果'); return reopen(boundId, { expectedRouteSeq: capturedSeq }); })
      .catch((e: Error) => toast(e.message));
  }
  // 总结风格
  if (id === 'styleTry') return void tryStyle();
  if (id === 'styleSave') {
    const at = snap();
    return void styleWrite(at, () => saveStyle(styleText(), sty.draftBase, sty.draftBaseVersion, at, sty.who.name));
  }
  if (id === 'styleRetry') return location.reload();
  if (id === 'styleDiscard') return discardStyle();
  if (id === 'styleReset') {
    const cur = styleOfWho();
    if (!cur || !confirm(`${isSelf() ? '你' : sty.who.name}之后的家长总结改回通用版？`)) return;
    const at = snap();
    return void styleWrite(at, () => resetStyle(cur, at, sty.who.name, true));
  }
  // 提示词
  if (ds.ptab) return (pr.tab = ds.ptab as keyof Prompts), renderPrompts();
  if (ds.src) return (pr.src = ds.src as typeof pr.src), renderPrompts();
  if (ds.kind) return (pr.kind = ds.kind as typeof pr.kind), renderOut();
  if (id === 'discard') return (pr.draft = pick(live())), store.del(DRAFT_KEY), renderPrompts();
  if (id === 'gen') return void generate();
  if (id === 'apply') return applyDialog();
  if (id === 'hist') return historySheet();
});

document.addEventListener('input', (event) => {
  const target = event.target as HTMLInputElement;
  if (target.id === 'q') {
    list.q = target.value.trim();
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => loadLessons().catch((e: Error) => toast(e.message)), 300);
  }
  if (target.classList.contains('sumed') && sed) {
    sed.text = target.textContent ?? '';
    sed.dirty = true;
    sed.rev++;
    queueSummarySave();
  }
  if (target.classList.contains('tx') && ed) {
    const i = Number(target.closest<HTMLElement>('.line')!.dataset.i);
    ed.lines[i].text = (target.textContent ?? '').replace(/\s*\n\s*/g, ' ');
    edited();
  }
  if (target.id === 'ed') {
    pr.draft![pr.tab] = target.value;
    editorChanged();
  }
  if (target.id === 'paste') {
    pr.paste = target.value;
    updateGen();
  }
  if (target.id === 'styleEd') {
    sty.draft = target.value;
    styleEdited();
  }
});
document.addEventListener('change', (event) => {
  const target = event.target as HTMLInputElement;
  if (target.id === 'viewAs' || target.id === 'riskViewAs') {
    const t = teacherList.find((x) => x.openId === target.value);
    return setView(t ?? null);
  }
  if (target.id === 'mStageSel') {
    list.stage = target.value;
    renderHead();
    updateNavCounts();
    loadLessons().catch((e: Error) => toast(e.message));
  }
  const filter = target.dataset.filter as FilterKey | undefined;
  if (filter) {
    list[filter] = target.value;
    renderHead();
    updateNavCounts();
    loadLessons().catch((e: Error) => toast(e.message));
  }
  if (target.id === 'srcLesson') pr.lessonId = target.value;
  if (target.id === 'styleLesson') (sty.lessonId = target.value), (sty.out = null), renderStyleOut(); // 换了课，旧结果不再对应
  if (target.id === 'styleWho') {
    sty.who = styleTeachers().find((t) => t.openId === target.value) ?? sty.who;
    const seq = sty.seq + 1; // pickWho 里会 +1，失败时对上了才写错误
    pickWho().catch((e: Error) => { if (sty.seq === seq && onStylesPage()) main.innerHTML = `<div class="card empty err">${esc(e.message)}</div>`; });
  }
  if (target.id === 'file' && target.files?.[0]) {
    pr.file = target.files[0];
    pr.fileTranscript = '';
    renderPrompts();
  }
  if (target.id === 'cmp') {
    pr.compare = target.checked;
    renderOut();
  }
});
// 在新标签页改完报告回来，把内嵌的报告刷新一下
let reportEdited = false;
document.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('#editReport')) reportEdited = true; });
window.addEventListener('focus', () => {
  const frame = document.querySelector<HTMLIFrameElement>('.web iframe');
  if (reportEdited && frame) frame.src = frame.src;
  reportEdited = false;
});
let lastHash = location.hash;
window.addEventListener('hashchange', () => {
  if (!leaveEditor()) return history.replaceState(null, '', lastHash); // 留在编辑页，不触发路由
  if (ed && !location.hash.includes(ed.id)) ed = null;
  if (sed && !location.hash.includes(sed.id)) sed = null;
  lastHash = location.hash;
  if (token) route();
});
// 离开总结输入框立刻存，不等 1 秒
document.addEventListener('focusout', (e) => { if ((e.target as HTMLElement).classList?.contains('sumed') && sed?.dirty) queueSummarySave(0); });
// 句子里回车不换行（一句一行是转写的格式）
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hidePop();
  if (e.key === 'Enter' && (e.target as HTMLElement).classList?.contains('tx')) e.preventDefault();
});

// ---------- 启动 ----------

interface Boot {
  me: { name: string; role: 'admin' | 'teacher'; openId: string; expiresAt: number };
  people: LessonPerson[] | null;
  lessons: Row[] | null;
  page?: LessonsPage | null;
  risks?: RiskListRow[] | null;
  riskDetail?: { id: string; status: number; data?: RiskDetail } | null;
}

/** 打开时一次拿齐：是谁、老师和学生名单、课程列表第一页或课堂回看首屏数据（直接打开某节课时不要列表） */
function useBoot({ me, people: named, lessons, page: bootPage, risks: bootRisks, riskDetail }: Boot, old: boolean) {
  if (old && !(me.expiresAt > Date.now())) throw new Error('这次登录已经过期，上次的内容不能再看');
  void uploads.ensureOwner().then(() => {
    if ($('#rows')) paintRows(list.rows, list.more, list.page);
    else if (detail && currentRouteDetailId === detail._id) refreshDetailProgressSlot();
  });
  teacherListFailed = !named;
  if (named) needPeople = false;
  const people = named ?? allPeople; // 名单没取到：先用本机那份
  const more = !old && (bootPage ? Boolean(bootPage.nextCursor) : (lessons?.length ?? 0) === 50);
  const rows = lessons && { rows: lessons, more, page: bootPage ?? null };
  const teachers = [...new Map(people.filter((p) => p.teacherOpenId).map((p) => [p.teacherOpenId, p.teacherName])).entries()]
    .map(([openId, name]) => ({ openId, name })).sort((a, b) => zhSort(a.name, b.name));
  const who = JSON.stringify(me);
  const names = JSON.stringify(people) !== JSON.stringify(allPeople);
  allPeople = people;
  teacherList = me.role === 'admin' ? teachers : [];
  if (who !== shown) { // 第一次画，或者换了权限：外壳重画
    shown = who;
    ({ name: myName, openId: myOpenId } = me);
    realAdmin = me.role === 'admin';
    if (!realAdmin) keepView(null);
    isAdmin = realAdmin && !viewAs;
    if (dirty()) return; // 正在改字：外壳下次打开再换
    shell(myName);
    if (location.hash && !/^#\/(lessons|risks|styles|prompts|admins)/.test(location.hash)) history.replaceState(null, '', location.pathname); // 没有 # = 课程列表
    const riskPrefetch = !old && Array.isArray(bootRisks) ? { lessons: bootRisks, detail: riskDetail ?? null } : undefined;
    return route(list.seq === 0 && rows || undefined, riskPrefetch); // 已经搜过、筛过就按条件重取
  }
  if (names && $('#viewAs')) $('#viewAs').innerHTML = viewOptions();
  if (names && $('#riskViewAs')) $('#riskViewAs').innerHTML = viewOptions();
  if (!$('#rows')) return;
  if (names) renderHead();
  if (rows && list.seq === 0) {
    paintRows(rows.rows, rows.more, rows.page);
    if (!old && rows.page?.stale && !autoSyncedSession) {
      autoSyncedSession = true;
      void triggerScheduleSync(false);
    }
  }
}

let shown = '';
if (!/\/(index\.html)?$/.test(location.pathname)) { /* 少了末尾斜杠的正在跳转（admin/index.html），别白问一次 */ }
else if (!token) showLogin();
else {
  snapshot.use(token, () => dirty() || uploads.hasLive());
  keepPages();
  const riskBootMatch = location.hash.match(/^#\/risks(?:\/(rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16}))?$/);
  if (riskBootMatch) {
    // 课堂回看不读旧快照（防 410 / 已排除闪现）；合并进单次 /admin/boot，把首屏 3 次请求压成 1 次
    const qs = new URLSearchParams({ risks: '1' });
    if (riskBootMatch[1]) qs.set('risk', riskBootMatch[1]);
    else if (window.innerWidth > 860) qs.set('first', '1');
    api<Boot>(`/admin/boot?${qs.toString()}`).then((b) => useBoot(b, false)).catch((error: Error) => {
      if (token) app.innerHTML = `<div class="login"><div class="card err">${esc(error.message)}</div></div>`;
    });
  } else {
    const onList = !/^#\/(lessons\/.|risks|styles|prompts|admins)/.test(location.hash);
    show<Boot>(`/admin/boot${onList ? '?lessons=1' : ''}`, useBoot, (b) => ({ me: b.me, people: b.people, lessons: b.lessons, page: b.page ?? null }), () => {
      if (list.seq === 0 && $('#more')) {
        list.more = list.page ? Boolean(list.page.nextCursor) : list.rows.length === 50;
        $('#more').hidden = !list.more;
      }
    }).catch((error: Error) => {
      if (token) app.innerHTML = `<div class="login"><div class="card err">${esc(error.message)}</div></div>`;
    });
  }
}
