import { invoke } from '@tauri-apps/api/core';
import { call, isTauri, type Lesson } from './bridge';
import { esc } from './format';
import {
  RATE,
  buildExportFileName,
  buildTimeTicks,
  concatPeaks,
  decodeTrack,
  detectQuietBreak,
  duration,
  formatDuration,
  insertCut,
  lessonRanges,
  maxCutSecond,
  migrateCutsBySource,
  parseStamp,
  resolveSegmentIdentities,
  samples,
  shortStamp,
  suggestions,
  trackSeams,
  updateCut,
  validCuts,
  wavFromTracks,
  type Cut,
  type SegmentIdentity,
  type SourceSpan,
  type Track,
} from './review-audio';

const SPEEDS = [1, 1.5, 2] as const;

const ICON = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>',
  scissors: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  breakGap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="6" y1="4" x2="6" y2="20"/><line x1="18" y1="4" x2="18" y2="20"/><path d="M10 12h4"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>',
  sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v3m0 12v3M3 12h3m12 0h3m-3.6-6.4-2.1 2.1m-6.6 6.6-2.1 2.1m0-10.8 2.1 2.1m6.6 6.6 2.1 2.1"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
};

type TrackSourceMeta = {
  sourceKey: string;
  lessonId?: string;
  title: string;
  startClock?: string;
  date: string;
  durationSec: number;
};

type FailedSource = {
  lessonId?: string;
  title: string;
  reason: string;
};

type BatchExportRecord = {
  overwritten?: boolean;
  dirId: string;
  from: number;
  to: number;
  expectedName: string;
  actualFileName: string;
  targetKey: string;
};

type SingleExportRecord = {
  actualFileName: string;
  from: number;
  to: number;
  expectedName: string;
  targetKey: string;
};

type ExportReply = { fileName: string; targetKey: string } | string;

const eqSec = (a: number, b: number) => Math.abs(a - b) < 0.5 / RATE;

function normalizeExportReply(reply: ExportReply, fallbackKeyPrefix: string): { fileName: string; targetKey: string } {
  if (typeof reply === 'string') return { fileName: reply, targetKey: `${fallbackKeyPrefix}/${reply}` };
  return { fileName: reply.fileName, targetKey: reply.targetKey };
}

type PlaySlice = { from: number; to: number };

type FocusTarget =
  | { kind: 'id'; id: string }
  | { kind: 'hint'; at: number; role: 'main' | 'cut' }
  | { kind: 'cut-tune'; cutIndex: number }
  | { kind: 'handle'; key: string };

const cloneCuts = (list: Cut[]): Cut[] => list.map(c => ({ end: c.end, start: c.start }));

export function closeReview() {
  document.querySelector<HTMLDialogElement>('dialog.split-review')?.close();
}

export function openReview(lesson: Lesson, lessons: Lesson[]) {
  closeReview();

  const dialog = document.createElement('dialog');
  dialog.className = 'split-review';
  dialog.setAttribute('aria-labelledby', 'split-title');
  dialog.innerHTML = `
    <div class="sp-shell">
      <header class="sp-head">
        <div class="sp-title-group">
          <h2 id="split-title">手动分课</h2>
          <span class="sp-sub" id="head-sub">${esc(lesson.title)} · ${esc(lesson.date)}</span>
          <button type="button" class="sp-link-btn" id="src-toggle" aria-expanded="false">更换来源</button>
        </div>
        <button type="button" class="iconbtn sp-close" id="dismiss" aria-label="关闭">${ICON.close}</button>
      </header>

      <div class="sp-source-drawer" id="src-drawer" hidden>
        <div class="sp-source-body">
          <div class="sp-source-col" id="course-section">
            <div class="sp-source-label">当天课程原录音</div>
            <div class="sp-course-list" id="course-list"></div>
          </div>
          <div class="sp-source-col" id="local-section" hidden>
            <div class="sp-source-label">已导入的本机音频（按播放顺序）</div>
            <div class="sp-track-order" id="track-order"></div>
          </div>
          <div class="sp-source-actions">
            <button type="button" class="primary sm" id="reload">载入所选课程</button>
            <label class="ghost sm sp-file-btn">
              ${ICON.folder}
              <span>导入本机音频</span>
              <input type="file" multiple accept="audio/*,.mp3,.wav,.m4a" aria-label="导入本机音频">
            </label>
          </div>
        </div>
      </div>

      <div class="sp-body">
        <div class="sp-state" id="loading-state" hidden>
          <span class="spin dark"></span>
          <span id="loading-text">正在读取原录音…</span>
        </div>

        <div class="sp-error-card" id="error-state" hidden>
          <div class="sp-error-icon">${ICON.warn}</div>
          <div class="sp-error-content">
            <div class="sp-error-title">未能自动读取原录音</div>
            <p id="error-text"></p>
            <div class="sp-error-acts">
              <button type="button" class="ghost sm" id="retry-load">重试读取</button>
              <button type="button" class="primary sm" id="pick-local-fallback">导入本机音频</button>
            </div>
          </div>
        </div>

        <div class="sp-workspace" id="work" hidden>
          <div class="sp-partial-warn" id="partial-warn" hidden></div>

          <section class="sp-player-card" aria-label="原录音时间轴">
            <div class="sp-wave-stage">
              <div class="sp-wave-wrap" id="wave-wrap" role="slider" tabindex="0" aria-label="录音时间轴" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">
                <canvas id="wave-canvas"></canvas>
                <div class="sp-handles-layer" id="handles-layer"></div>
                <div class="sp-hover-tip num" id="hover-tip" hidden></div>
              </div>
              <div class="sp-ruler num" id="wave-ruler" aria-hidden="true"></div>
            </div>

            <div class="sp-transport">
              <div class="sp-transport-left">
                <button type="button" class="pl-play sp-play-btn" id="play" aria-label="播放">${ICON.play}</button>
                <span class="sp-clock num"><b id="clock-now">00:00</b><span class="sp-clock-sep">/</span><span id="clock-total">00:00</span></span>
                <button type="button" class="pl-rate num" id="rate" aria-label="播放速度 1 倍">1x</button>
                <span class="sp-play-tag" id="play-tag" hidden></span>
              </div>
              <div class="sp-transport-right">
                <button type="button" class="ghost sm sp-cut-btn" id="explore-btn" hidden>${ICON.search}<span>局部找换课</span></button>
                <button type="button" class="primary sm sp-cut-btn" id="cut-now">${ICON.scissors}<span>在此切开</span></button>
                <span class="sp-transport-hint" id="cut-hint" hidden>点波形定位换课处</span>
              </div>
            </div>

            <div class="sp-hints-bar" id="hints-bar" hidden>
              <span class="sp-hints-label" id="hints-label">推荐先听</span>
              <div class="sp-hints-list" id="hints"></div>
            </div>
          </section>

          <section class="sp-zoom-card" id="zoom-card" hidden aria-label="局部 60 秒精调"></section>

          <section class="sp-results-section" aria-label="分课结果">
            <div class="sp-results-head">
              <div class="sp-results-title">
                <h3>分课结果</h3>
                <span class="sp-count-badge" id="lesson-count"></span>
                <span class="sp-auto-note" id="auto-note" hidden></span>
              </div>
              <div class="sp-results-tools">
                <button type="button" class="ghost xs sp-undo-btn" id="undo-btn" hidden title="撤销上一步 (⌘Z)">${ICON.undo}<span>撤销</span></button>
              </div>
            </div>
            <div class="sp-segments" id="segments"></div>
            <details id="old-exports" class="sp-old-exports" hidden>
              <summary></summary>
              <ul></ul>
            </details>
          </section>
        </div>
      </div>

      <footer class="sp-foot" id="sp-foot" hidden>
        <div class="sp-foot-left" id="foot-status"></div>
        <div class="sp-foot-right" id="foot-normal-acts">
          <button type="button" class="ghost sm" id="open-dir-btn" hidden>${ICON.folder}<span>打开文件夹</span></button>
          <button type="button" class="sp-link-btn" id="change-dir-btn" hidden>换位置</button>
          <button type="button" class="sp-link-btn" id="resave-all-btn" hidden>再次保存</button>
          <button type="button" class="primary sm sp-save-all" id="save-all-btn">${ICON.download}<span id="save-all-label">保存全部</span></button>
        </div>
        <div class="sp-foot-right sp-close-confirm" id="foot-close-confirm" hidden>
          <span class="sp-confirm-msg">草稿已自动保存，尚有未保存音频，确认关闭？</span>
          <button type="button" class="ghost sm" id="confirm-stay">留在此页</button>
          <button type="button" class="primary sm" id="confirm-leave">确认关闭</button>
        </div>
      </footer>

      <div class="sp-toast" id="sp-toast" role="status" aria-live="polite" hidden></div>
    </div>
  `;

  document.body.append(dialog);
  dialog.showModal();

  const el = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#' + id)!;
  const fileInput = dialog.querySelector<HTMLInputElement>('[type=file]')!;
  const waveWrap = el('wave-wrap');
  const canvas = el<HTMLCanvasElement>('wave-canvas');
  const handlesLayer = el('handles-layer');
  const hoverTip = el('hover-tip');

  // 当天可选课程列表
  const sourceIds = lesson.kind === 'merged' ? [...new Set(lesson.sources ?? [])] : [lesson.id];
  const dayCourses = lessons
    .filter(l => l.date === lesson.date && l.kind !== 'meeting' && l.kind !== 'merged' && ['done', 'failed', 'processing'].includes(l.status))
    .sort((a, b) => a.startAt - b.startAt);
  const optionIds = [...new Set([...sourceIds, ...dayCourses.map(l => l.id)])].sort(
    (a, b) => (lessons.find(l => l.id === a)?.startAt ?? 0) - (lessons.find(l => l.id === b)?.startAt ?? 0),
  );

  const courseList = el('course-list');
  for (const id of optionIds) {
    const original = lessons.find(l => l.id === id);
    const label = document.createElement('label');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.value = id;
    check.checked = sourceIds.includes(id);
    const text = document.createElement('span');
    text.textContent = original ? `${original.start} · ${original.title}` : `原课程 ${sourceIds.indexOf(id) + 1}`;
    label.append(check, text);
    courseList.append(label);
  }
  el('course-section').hidden = optionIds.length === 0;

  // ---------- 核心状态 ----------
  let tracks: Track[] = [];
  let trackMetas: TrackSourceMeta[] = [];
  let failedSources: FailedSource[] = [];
  let lastRequestedCourseIds: string[] = [...sourceIds];
  const decodedSourceCache = new Map<string | File, { track: Track; meta: TrackSourceMeta }>();
  let allPeaks: Float32Array = new Float32Array(0);
  let localFiles: File[] | null = null;
  let lastLoadWasLocal = false;
  let total = 0;

  // 已确认分界 vs 精调中临时分界（事务边界：点「完成」才写草稿与历史！）
  let cuts: Cut[] = [];
  let pendingCuts: Cut[] | null = null;
  const activeCuts = () => pendingCuts ?? cuts;

  let history: Cut[][] = [];
  let redoStack: Cut[][] = [];
  let hints: ReturnType<typeof suggestions> = [];
  let scheduledAnchor: number | null = null;
  let autoProposed = false;
  let draftKey = '';
  let draftSavedText = '';
  let activeOwner = '';
  let loadId = 0;
  let playbackId = 0;
  let playhead = 0;
  let playQueue: PlaySlice[] = [];
  let activeSliceIdx = 0;
  let rate: (typeof SPEEDS)[number] = 1;
  let playing = false;
  let playingSegment: number | null = null;
  let activeHintAt: number | null = null;
  let playTagText = '';

  // 局部 60 秒精调 & 切前探索工作台状态
  let zoomCutIndex: number | null = null;
  let zoomSplitMode = false; // false = 单点移动模式（无课间时端同动）；true = 双边课间模式
  let zoomEdge: 'end' | 'start' = 'end';
  let zoomPanOffset = 0;
  let zoomInputError = '';
  let zoomInputDirty = false;
  let zoomReturnTarget: FocusTarget | null = null;
  let dragZoomState: { winStart: number; winEnd: number; grabOffsetSec: number; origin: Cut[] } | null = null;

  // 切前 60 秒探索模式（针对 2 小时无静音持续人声连堂）
  let explorer: { center: number; markEnd: number | null; markStart: number | null } | null = null;

  // 批存与单存严格独立记账：批存绑定目录 + 范围 + 当前期望文件名 + 规范落盘路径；单存覆盖同目标时自动失效旧记录
  let batchExportRecords: BatchExportRecord[] = [];
  let singleExportRecords: SingleExportRecord[] = [];
  let activeDirId = '';
  const filesWritten = new Map<string, { dirId: string; name: string; singleAudio?: string }>();
  let everExported = false;
  let savedDirName = '';
  let batchExporting = false;
  let singleExporting = false;
  let singleExportingIndex: number | null = null;
  let retryingPartial = false;
  let confirmCloseOpen = false;

  // 统一互斥条件：精调、探索、补读、批量/单节导出共用同一套锁，入口/事件/禁用态一致
  const isInLocalMode = () => pendingCuts !== null || explorer !== null;
  const isBusy = () => batchExporting || singleExporting || retryingPartial;
  const canMutateCuts = () => !isInLocalMode() && !isBusy();
  const canRunRetry = () => !isInLocalMode() && !isBusy();
  const canStartExport = () => !isInLocalMode() && !isBusy() && cuts.length > 0;

  function restoreFocus(target: FocusTarget | null) {
    if (!target || !dialog.open) return;
    let nodeEl: HTMLElement | null = null;
    if (target.kind === 'id') {
      nodeEl = dialog.querySelector<HTMLElement>(`#${target.id}`);
    } else if (target.kind === 'hint') {
      nodeEl = dialog.querySelector<HTMLElement>(`[data-hint-at="${target.at}"][data-hint-role="${target.role}"]`);
    } else if (target.kind === 'cut-tune') {
      nodeEl = dialog.querySelector<HTMLElement>(`[data-cut-tune="${target.cutIndex}"]`);
    } else if (target.kind === 'handle') {
      nodeEl = dialog.querySelector<HTMLElement>(`.sp-handle[data-hkey="${target.key}"]`);
    }
    if (nodeEl && !nodeEl.hidden && !(nodeEl as HTMLButtonElement).disabled) {
      nodeEl.focus();
      return;
    }
    const fallback = !el('explore-btn').hidden ? el('explore-btn') : waveWrap;
    fallback.focus();
  }

  // 离屏静态波形缓存
  const offscreen = document.createElement('canvas');
  let offscreenKey = '';

  // 全景交互状态
  let hoverSec: number | null = null;
  let scrubbing = false;
  let draggingHandle: {
    cutIndex: number;
    edge: 'both' | 'end' | 'start';
    originCuts: Cut[];
    moved: boolean;
  } | null = null;
  let sourceOpen = false;
  let toastTimer = 0;
  let context: AudioContext | undefined;
  let node: AudioBufferSourceNode | undefined;
  let anim = 0;

  const isDarkTheme = () => {
    const t = document.documentElement.dataset.theme;
    return t === 'dark' || (t !== 'light' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  };

  function palette() {
    const cs = getComputedStyle(dialog);
    const get = (k: string, fb: string) => cs.getPropertyValue(k).trim() || fb;
    return {
      ink: get('--text', '#16181d'),
      line: get('--line', '#e3e6eb'),
      muted: get('--muted', '#525a66'),
      accent: get('--accent', '#2f6bff'),
      breakBg: get('--sp-break-bg', '#fbf3e2'),
      breakBar: get('--sp-break-bar', '#b7791f'),
      breakFg: get('--sp-break-fg', '#8a520c'),
      breakHatch: get('--sp-break-hatch', 'rgba(183, 121, 31, 0.30)'),
      cutLine: get('--sp-cut', '#1d4ed8'),
      segs: [
        {
          bar: get('--sp-seg0-bar', '#2f6bff'),
          fill: get('--sp-seg0-fill', 'rgba(47, 107, 255, 0.07)'),
          fg: get('--sp-seg0-fg', '#1d4ed8'),
          bg: get('--sp-seg0-bg', '#e8efff'),
        },
        {
          bar: get('--sp-seg1-bar', '#6d4ed8'),
          fill: get('--sp-seg1-fill', 'rgba(109, 78, 216, 0.07)'),
          fg: get('--sp-seg1-fg', '#5b21b6'),
          bg: get('--sp-seg1-bg', '#f1ecfe'),
        },
        {
          bar: get('--sp-seg2-bar', '#0284c7'),
          fill: get('--sp-seg2-fill', 'rgba(2, 132, 199, 0.07)'),
          fg: get('--sp-seg2-fg', '#0369a1'),
          bg: get('--sp-seg2-bg', '#e0f2fe'),
        },
      ],
    };
  }

  // ---------- 精准课程归属与批存/单存独立记账 ----------
  function currentIdentities(segs: Array<{ from: number; to: number }>): SegmentIdentity[] {
    return resolveSegmentIdentities(segs, {
      trackMetas,
      isLocal: Boolean(localFiles),
      total,
      fallbackDate: lesson.date,
      allLessons: lessons,
      dayCourses,
    });
  }

  function expectedFileNameFor(segIndex: number, meta: SegmentIdentity) {
    return buildExportFileName(meta.date, segIndex, meta.shortTitle, meta.startClock);
  }

  function isSavedInBatchDir(from: number, to: number, expectedName: string, dirId = activeDirId): boolean {
    if (!dirId) return false;
    return batchExportRecords.some(
      r => !r.overwritten && r.dirId === dirId && eqSec(r.from, from) && eqSec(r.to, to) && r.expectedName === expectedName,
    );
  }

  function savedSingle(from: number, to: number, expectedName: string) {
    return singleExportRecords.find(
      r => eqSec(r.from, from) && eqSec(r.to, to) && r.expectedName === expectedName,
    );
  }

  function hasBatchOverlap(from: number, to: number, dirId = activeDirId): boolean {
    if (!dirId) return false;
    return batchExportRecords.some(r => r.dirId === dirId && Math.max(r.from, from) < Math.min(r.to, to) - 0.5 / RATE);
  }

  function segmentRowStatus(
    from: number,
    to: number,
    expectedName: string,
  ): 'none' | 'saved' | 'saved-single' | 'dirty' | 'dirty-rename' | 'dirty-overwritten' {
    if (isSavedInBatchDir(from, to, expectedName)) return 'saved';
    if (savedSingle(from, to, expectedName)) return 'saved-single';
    if (!everExported) return 'none';
    if (activeDirId && batchExportRecords.some(r => r.overwritten && r.dirId === activeDirId && eqSec(r.from, from) && eqSec(r.to, to))) {
      return 'dirty-overwritten';
    }
    const pool = activeDirId
      ? batchExportRecords.filter(r => r.dirId === activeDirId)
      : singleExportRecords;
    if (pool.some(r => eqSec(r.from, from) && eqSec(r.to, to))) return 'dirty-rename';
    if (pool.some(r => Math.max(r.from, from) < Math.min(r.to, to) - 0.5 / RATE)) return 'dirty';
    if (singleExportRecords.some(r => eqSec(r.from, from) && eqSec(r.to, to))) return 'dirty-rename';
    if (singleExportRecords.some(r => Math.max(r.from, from) < Math.min(r.to, to) - 0.5 / RATE)) return 'dirty';
    return 'none';
  }

  function invalidateTargetKey(targetKey: string) {
    for (const record of batchExportRecords) {
      if (record.targetKey === targetKey) record.overwritten = true;
    }
    singleExportRecords = singleExportRecords.filter(r => r.targetKey !== targetKey);
  }

  function recordBatchExport(
    from: number,
    to: number,
    expectedName: string,
    actualFileName: string,
    dirId: string,
    targetKey: string,
  ) {
    everExported = true;
    invalidateTargetKey(targetKey);
    batchExportRecords = batchExportRecords.filter(
      r => !(r.dirId === dirId && r.actualFileName === actualFileName) && !(r.dirId === dirId && eqSec(r.from, from) && eqSec(r.to, to) && r.expectedName === expectedName),
    );
    batchExportRecords.push({ dirId, from, to, expectedName, actualFileName, targetKey });
    filesWritten.set(targetKey, { dirId, name: actualFileName });
  }

  // 本机单存允许自选文件名。用源音轨与样本范围识别内容，补读导致时间轴平移时仍能辨认同一节。
  function audioKey(from: number, to: number): string {
    const first = Math.round(from * RATE), last = Math.round(to * RATE);
    const parts: string[] = [];
    let offset = 0;
    for (const track of tracks) {
      const end = offset + track.pcm.length;
      if (first < end && last > offset) {
        parts.push(`${track.hash}:${Math.max(first - offset, 0)}:${Math.min(last, end) - offset}`);
      }
      offset = end;
      if (offset >= last) break;
    }
    return parts.join('/');
  }

  function recordSingleExport(from: number, to: number, expectedName: string, actualFileName: string, targetKey: string) {
    everExported = true;
    invalidateTargetKey(targetKey);
    singleExportRecords.unshift({ from, to, expectedName, actualFileName, targetKey });
    const knownFile = filesWritten.get(targetKey);
    if (knownFile) {
      knownFile.name = actualFileName;
      knownFile.singleAudio = audioKey(from, to);
    }
  }

  function existingBatchActualName(expectedName: string, dirId: string): string | null {
    const found = batchExportRecords.find(r => r.dirId === dirId && r.expectedName === expectedName);
    return found ? found.actualFileName : null;
  }

  function hideToast() {
    clearTimeout(toastTimer);
    el('sp-toast').hidden = true;
  }

  // ---------- 浮动 Toast（仅用于可撤销操作与异常提醒；保存结果直接落在底栏状态区，绝不遮挡任何内容） ----------
  function showToast(
    text: string,
    opts?: { tone?: 'info' | 'warn'; actionLabel?: string; onAction?: () => void; ms?: number },
  ) {
    clearTimeout(toastTimer);
    const toast = el('sp-toast');
    toast.replaceChildren();
    toast.className = `sp-toast ${opts?.tone ?? 'info'}`;

    const iconWrap = document.createElement('span');
    iconWrap.className = 'sp-toast-icon';
    iconWrap.innerHTML = opts?.tone === 'warn' ? ICON.warn : ICON.check;

    const msgSpan = document.createElement('span');
    msgSpan.textContent = text;
    toast.append(iconWrap, msgSpan);

    if (opts?.actionLabel && opts.onAction) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sp-toast-act';
      btn.textContent = opts.actionLabel;
      btn.onclick = () => {
        toast.hidden = true;
        opts.onAction!();
      };
      toast.append(btn);
    }

    toast.hidden = false;
    const ms = opts?.ms ?? 4500;
    if (ms > 0) {
      toastTimer = window.setTimeout(() => {
        if (dialog.open) toast.hidden = true;
      }, ms);
    }
  }

  // ---------- 撤销栈与草稿（只在确认后写入！） ----------
  function pushHistory(snapshot: Cut[]) {
    history.push(cloneCuts(snapshot));
    if (history.length > 30) history.shift();
    redoStack = [];
    updateUndoUI();
  }

  function updateUndoUI() {
    el('undo-btn').hidden = history.length === 0 || !canMutateCuts();
  }

  function persistDraft(customNote?: string) {
    if (!draftKey) return;
    try {
      if (cuts.length === 0) {
        localStorage.removeItem(draftKey);
        draftSavedText = '';
      } else if (validCuts(cuts, total)) {
        localStorage.setItem(draftKey, JSON.stringify(cuts));
        draftSavedText = customNote ?? '已自动保存草稿';
      }
    } catch {
      draftSavedText = '草稿写入失败';
      showToast('本机草稿写入失败，请检查磁盘空间后重试。', { tone: 'warn', ms: 6000 });
    }
    updateFooter();
  }

  function performUndo() {
    if (!history.length || !canMutateCuts()) return;
    stop();
    redoStack.push(cloneCuts(cuts));
    cuts = history.pop()!;
    autoProposed = false;
    offscreenKey = '';
    persistDraft();
    updateUndoUI();
    renderAll();
    showToast('已撤销上一步操作', { ms: 2600 });
  }

  function performRedo() {
    if (!redoStack.length || !canMutateCuts()) return;
    stop();
    history.push(cloneCuts(cuts));
    cuts = redoStack.pop()!;
    autoProposed = false;
    offscreenKey = '';
    persistDraft();
    updateUndoUI();
    renderAll();
  }

  // ---------- 来源抽屉 & 增量重试 ----------
  function setSourceDrawer(open: boolean) {
    if (isBusy() || (open && isInLocalMode())) return;
    sourceOpen = open;
    el('src-drawer').hidden = !open;
    el('src-toggle').setAttribute('aria-expanded', String(open));
    el('src-toggle').textContent = open ? '收起来源' : '更换来源';
  }

  function updateHeaderAndSource() {
    const sub = el('head-sub');
    if (!tracks.length) {
      sub.textContent = `${lesson.title} · ${lesson.date}`;
    } else if (localFiles) {
      sub.textContent = tracks.length === 1
        ? `本机音频 · ${formatDuration(total)}`
        : `本机音频 · ${tracks.length} 段 · 共 ${formatDuration(total)}`;
    } else if (tracks.length === 1) {
      sub.textContent = `${trackMetas[0]?.title ?? lesson.title} · ${formatDuration(total)}`;
    } else {
      sub.textContent = `${lesson.date} · ${tracks.length} 段录音 · 共 ${formatDuration(total)}`;
    }

    const sourceLocked = isBusy() || isInLocalMode();
    el<HTMLButtonElement>('src-toggle').disabled = sourceLocked;
    el<HTMLButtonElement>('reload').disabled = sourceLocked;
    fileInput.disabled = sourceLocked;
    if (sourceLocked && sourceOpen) {
      sourceOpen = false;
      el('src-drawer').hidden = true;
      el('src-toggle').setAttribute('aria-expanded', 'false');
      el('src-toggle').textContent = '更换来源';
    }

    const localSection = el('local-section');
    const orderEl = el('track-order');
    orderEl.replaceChildren();
    if (localFiles && tracks.length > 0) {
      localSection.hidden = false;
      tracks.forEach((t, i) => {
        const chip = document.createElement('div');
        chip.className = 'sp-track-item';
        const name = document.createElement('span');
        name.className = 'sp-track-name';
        name.textContent = `${i + 1}. ${t.name}`;
        const dur = document.createElement('span');
        dur.className = 'sp-track-dur num';
        dur.textContent = formatDuration(duration(t));
        chip.append(name, dur);
        if (tracks.length > 1) {
          const btns = document.createElement('span');
          btns.className = 'sp-track-moves';
          if (i > 0) {
            const up = document.createElement('button');
            up.type = 'button';
            up.className = 'ghost xs';
            up.textContent = '上移';
            up.disabled = sourceLocked;
            up.onclick = () => {
              if (!canRunRetry()) return;
              const next = [...localFiles!];
              [next[i - 1], next[i]] = [next[i], next[i - 1]];
              void load(next);
            };
            btns.append(up);
          }
          if (i < tracks.length - 1) {
            const down = document.createElement('button');
            down.type = 'button';
            down.className = 'ghost xs';
            down.textContent = '下移';
            down.disabled = sourceLocked;
            down.onclick = () => {
              if (!canRunRetry()) return;
              const next = [...localFiles!];
              [next[i], next[i + 1]] = [next[i + 1], next[i]];
              void load(next);
            };
            btns.append(down);
          }
          chip.append(btns);
        }
        orderEl.append(chip);
      });
    } else {
      localSection.hidden = true;
    }

    // 局部来源失败条：与精调/探索/导出严格互斥，杜绝事务覆盖
    const partialEl = el('partial-warn');
    partialEl.replaceChildren();
    if (failedSources.length > 0) {
      partialEl.hidden = false;
      const names = failedSources.map(f => f.title).join('、');
      const left = document.createElement('div');
      left.className = 'sp-partial-left';
      left.innerHTML = `${ICON.warn}<span>「${esc(names)}」未能读取，已先载入其余录音。</span>`;
      const acts = document.createElement('div');
      acts.className = 'sp-partial-acts';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'ghost xs';
      retryBtn.textContent = retryingPartial ? '补读中…' : '补读失败项';
      retryBtn.disabled = !canRunRetry();
      retryBtn.onclick = () => {
        if (!canRunRetry()) return;
        void load(localFiles ?? undefined, lastRequestedCourseIds, true);
      };
      const localBtn = document.createElement('button');
      localBtn.type = 'button';
      localBtn.className = 'ghost xs';
      localBtn.textContent = '选本机文件';
      localBtn.disabled = !canRunRetry();
      localBtn.onclick = () => {
        if (!canRunRetry()) return;
        fileInput.click();
      };
      acts.append(retryBtn, localBtn);
      partialEl.append(left, acts);
    } else {
      partialEl.hidden = true;
    }
  }

  // ---------- 播放引擎（变速完整保留多片段跳过队列！） ----------
  function stop(clearPreview = true) {
    playbackId++;
    playing = false;
    playQueue = [];
    activeSliceIdx = 0;
    if (node) {
      node.onended = null;
      try { node.stop(); } catch {}
      node.disconnect();
      node = undefined;
    }
    cancelAnimationFrame(anim);
    const prevSeg = playingSegment;
    playingSegment = null;
    playTagText = '';
    if (clearPreview) activeHintAt = null;
    updateTransportUI();
    if (prevSeg !== null) renderSegments();
    if (clearPreview) renderHints();
    drawOverview();
    if (zoomCutIndex !== null || explorer !== null) drawZoomCanvas();
  }

  async function playSlices(
    slices: PlaySlice[],
    opts?: { segment?: number; hintAt?: number; label?: string },
  ) {
    stop(false);
    const clean = slices
      .map(s => ({ from: Math.max(0, Math.min(total, s.from)), to: Math.max(0, Math.min(total, s.to)) }))
      .filter(s => s.to > s.from + 0.02);
    if (!clean.length) return;

    const playback = playbackId;
    context ??= new AudioContext();
    await context.resume();
    if (!dialog.open || playback !== playbackId) return;

    playing = true;
    playQueue = clean;
    activeSliceIdx = 0;
    playingSegment = opts?.segment ?? null;
    activeHintAt = opts?.hintAt ?? null;
    playTagText = opts?.label ?? '';
    setPosition(clean[0].from, false);
    renderHints();
    renderSegments();

    function runSlice(sliceIdx: number, at: number) {
      if (!playing || !context || playback !== playbackId) return;
      const slice = clean[sliceIdx];
      if (!slice) {
        stop();
        return;
      }
      activeSliceIdx = sliceIdx;
      const next = Math.min(at + 15, slice.to);
      const pcm = samples(tracks, at, next);
      if (!pcm.length) {
        runSlice(sliceIdx + 1, clean[sliceIdx + 1]?.from ?? total);
        return;
      }
      const buffer = context.createBuffer(1, pcm.length, RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
      node = context.createBufferSource();
      node.buffer = buffer;
      node.playbackRate.value = rate;
      node.connect(context.destination);
      const began = context.currentTime;
      const update = () => {
        if (!playing || !context || playback !== playbackId) return;
        setPosition(Math.min(next, at + (context.currentTime - began) * rate), true);
        anim = requestAnimationFrame(update);
      };
      node.onended = () => {
        cancelAnimationFrame(anim);
        node?.disconnect();
        node = undefined;
        if (playback !== playbackId) return;
        if (next < slice.to - 0.01) {
          setPosition(next, true);
          runSlice(sliceIdx, next);
        } else if (sliceIdx + 1 < clean.length) {
          setPosition(clean[sliceIdx + 1].from, true);
          runSlice(sliceIdx + 1, clean[sliceIdx + 1].from);
        } else {
          setPosition(slice.to, true);
          stop();
        }
      };
      node.start();
      update();
    }
    runSlice(0, clean[0].from);
  }

  const safelyPlay = (from: number, until = total, opts?: { segment?: number; hintAt?: number; label?: string }) => {
    void playSlices([{ from, to: until }], opts).catch(e => {
      stop();
      showToast('无法播放音频：' + String(e), { tone: 'warn' });
    });
  };

  function previewSkipBreak(cut: Cut) {
    if (cut.start > cut.end) {
      const before = { from: Math.max(0, cut.end - 4), to: cut.end };
      const after = { from: cut.start, to: Math.min(total, cut.start + 4) };
      void playSlices([before, after], { label: '试听跳过课间' }).catch(e => {
        stop();
        showToast('无法播放音频：' + String(e), { tone: 'warn' });
      });
    } else {
      safelyPlay(Math.max(0, cut.end - 3), Math.min(total, cut.start + 3), {
        label: `核对 ${shortStamp(cut.end, total)} 分界`,
      });
    }
  }

  function updateTransportUI() {
    const playBtn = el('play');
    playBtn.innerHTML = playing ? ICON.pause : ICON.play;
    playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
    el('clock-now').textContent = shortStamp(playhead, total);
    el('clock-total').textContent = shortStamp(total, total);
    const rateBtn = el('rate');
    rateBtn.textContent = `${rate}x`;
    rateBtn.setAttribute('aria-label', `播放速度 ${rate} 倍`);

    const tag = el('play-tag');
    if (playing && playTagText) {
      tag.textContent = playTagText;
      tag.hidden = false;
    } else {
      tag.hidden = true;
    }

    const curCuts = activeCuts();
    const sec = Math.floor(playhead);
    const maxSec = maxCutSecond(total);
    const hitCutIdx = curCuts.findIndex(
      c => (playhead >= c.end && playhead <= c.start) || Math.abs(playhead - c.end) < 0.5 || Math.abs(playhead - c.start) < 0.5,
    );
    const cutBtn = el<HTMLButtonElement>('cut-now');
    const exploreBtn = el<HTMLButtonElement>('explore-btn');
    const cutHint = el('cut-hint');

    // 未切分且是长录音（> 2 分钟）时，提供「局部找换课」入口，无需先盲切
    const showExplore = curCuts.length === 0 && total > 120 && explorer === null && zoomCutIndex === null;
    exploreBtn.hidden = !showExplore;
    exploreBtn.disabled = !canMutateCuts();

    if (zoomCutIndex !== null || explorer !== null || (playing && playTagText.startsWith('核对 '))) {
      // 精调或探索期间播放条右侧留空，不与其他区域重复同一状态
      cutBtn.hidden = true;
      cutHint.hidden = true;
    } else if (!total || sec < 1 || sec > maxSec) {
      cutBtn.hidden = true;
      if (autoProposed && curCuts.length > 0) {
        cutHint.hidden = true;
      } else {
        cutHint.hidden = false;
        cutHint.textContent = curCuts.length === 0 ? '点波形定位换课处' : '拖波形或点分界可精调';
      }
    } else if (hitCutIdx >= 0) {
      cutBtn.hidden = false;
      cutHint.hidden = true;
      cutBtn.className = 'ghost sm sp-cut-btn';
      cutBtn.disabled = !canMutateCuts();
      cutBtn.innerHTML = `${ICON.sliders}<span>精调此处分界</span>`;
      cutBtn.onclick = () => openZoomForCut(hitCutIdx, 'end', { kind: 'id', id: 'cut-now' });
    } else {
      cutBtn.hidden = false;
      cutHint.hidden = true;
      cutBtn.className = `${curCuts.length === 0 ? 'primary' : 'ghost'} sm sp-cut-btn`;
      cutBtn.disabled = !canMutateCuts();
      cutBtn.innerHTML = `${ICON.scissors}<span>在 ${shortStamp(sec, total)} 切开</span>`;
      cutBtn.onclick = () => applyInsertCut(sec);
    }

    // 同步探索模式局部波形滑块的可读时间与范围
    const zoomSlider = dialog.querySelector<HTMLElement>('#zoom-wave-wrap[role="slider"]');
    if (zoomSlider && explorer) {
      const { winStart, winEnd } = zoomWindowRange();
      const clampedNow = Math.max(winStart, Math.min(winEnd, playhead));
      zoomSlider.setAttribute('aria-valuemin', String(Math.floor(winStart)));
      zoomSlider.setAttribute('aria-valuemax', String(Math.floor(winEnd)));
      zoomSlider.setAttribute('aria-valuenow', String(Math.floor(clampedNow)));
      zoomSlider.setAttribute('aria-valuetext', `当前位置 ${shortStamp(clampedNow, total)}，范围 ${shortStamp(winStart, total)} 至 ${shortStamp(winEnd, total)}`);
    }

    // 原位同步精调区里「设为播放处」按钮显隐与时间（仅在播放头与当前边界不同时出现，减少拥挤）
    const setNowBtn = dialog.querySelector<HTMLButtonElement>('#z-set-now');
    if (setNowBtn && zoomCutIndex !== null && curCuts[zoomCutIndex]) {
      const targetSec = zoomSplitMode && zoomEdge === 'start' ? curCuts[zoomCutIndex].start : curCuts[zoomCutIndex].end;
      const playSec = Math.floor(playhead);
      setNowBtn.hidden = playSec === targetSec || playSec < 1 || playSec > maxSec;
      const clk = setNowBtn.querySelector<HTMLElement>('[data-zoom-now]');
      if (clk) clk.textContent = shortStamp(playSec, total);
    }
    // 原位同步探索模式的播放/暂停按钮状态
    const expPlayBtn = dialog.querySelector<HTMLButtonElement>('#exp-play-win');
    if (expPlayBtn) {
      expPlayBtn.innerHTML = `${playing ? ICON.pause : ICON.play}<span>${playing ? '暂停' : '播放本段'}</span>`;
    }

    waveWrap.setAttribute('aria-valuemax', String(Math.round(total)));
    waveWrap.setAttribute('aria-valuenow', String(Math.floor(playhead)));
    waveWrap.setAttribute('aria-valuetext', `${shortStamp(playhead, total)} / ${shortStamp(total, total)}`);
  }

  function setPosition(at: number, redrawZoom = true) {
    playhead = Math.max(0, Math.min(total, at));
    updateTransportUI();
    drawOverview();
    if (redrawZoom && (zoomCutIndex !== null || explorer !== null)) drawZoomCanvas();
  }

  // ---------- 全景时间轴绘制（离屏缓存静态波形 + 60fps 叠画播放头） ----------
  const HEADER_H = 22;

  function ensureOverviewCache(w: number, h: number, dpr: number) {
    const pal = palette();
    const curCuts = activeCuts();
    const key = [
      w,
      h,
      dpr,
      total,
      isDarkTheme() ? 'd' : 'l',
      curCuts.map(c => `${c.end}-${c.start}`).join(','),
      hints.map(x => x.at).join(','),
      scheduledAnchor ?? '',
      explorer ? `${explorer.markEnd ?? ''}:${explorer.markStart ?? ''}` : '',
    ].join('|');
    if (offscreenKey === key) return;
    offscreenKey = key;

    offscreen.width = Math.round(w * dpr);
    offscreen.height = Math.round(h * dpr);
    const c = offscreen.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);

    const xOf = (sec: number) => (sec / total) * w;
    const segs = lessonRanges(curCuts, total);
    const metas = currentIdentities(segs);

    segs.forEach((seg, idx) => {
      const meta = metas[idx];
      const style = pal.segs[meta.colorSlot % pal.segs.length];
      const x1 = xOf(seg.from);
      const x2 = xOf(seg.to);
      const sw = Math.max(0, x2 - x1);

      c.fillStyle = style.fill;
      c.fillRect(x1, 0, sw, h);

      c.fillStyle = style.bar;
      c.fillRect(x1, 0, sw, 3);

      // 隔节顶部虚线点缀（色弱灰度下也可清晰分辨两节）
      if (idx % 2 === 1 && sw > 12) {
        c.fillStyle = isDarkTheme() ? 'rgba(15,17,21,0.55)' : 'rgba(255,255,255,0.55)';
        for (let dx = x1 + 4; dx < x2 - 4; dx += 10) c.fillRect(dx, 0, 4, 3);
      }

      if (sw >= 54) {
        c.fillStyle = style.fg;
        c.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        c.textAlign = 'left';
        c.textBaseline = 'middle';
        c.save();
        c.beginPath();
        c.rect(x1 + 8, 0, Math.max(0, sw - 16), HEADER_H);
        c.clip();
        c.fillText(meta.shortTitle, x1 + 8, HEADER_H / 2 + 1);
        c.restore();
      }

      if (seg.breakAfter) {
        const bx1 = xOf(seg.breakAfter.from);
        const bx2 = xOf(seg.breakAfter.to);
        const bw = Math.max(2, bx2 - bx1);
        c.save();
        c.beginPath();
        c.rect(bx1, 0, bw, h);
        c.clip();
        c.fillStyle = pal.breakBg;
        c.fillRect(bx1, 0, bw, h);
        c.strokeStyle = pal.breakHatch;
        c.lineWidth = 1;
        for (let sx = bx1 - h; sx < bx2 + h; sx += 8) {
          c.beginPath();
          c.moveTo(sx, h);
          c.lineTo(sx + h, 0);
          c.stroke();
        }
        c.restore();

        c.fillStyle = pal.breakBar;
        c.fillRect(bx1, 0, bw, 3);
        if (bw >= 34) {
          c.fillStyle = pal.breakFg;
          c.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
          c.textAlign = 'center';
          c.textBaseline = 'middle';
          c.fillText('课间', bx1 + bw / 2, HEADER_H / 2 + 1);
        }
      }
    });

    c.fillStyle = pal.line;
    c.fillRect(0, HEADER_H, w, 1);

    // 切前探索模式中已标记的待确认课间预览
    if (explorer && explorer.markEnd !== null && explorer.markStart !== null && explorer.markStart > explorer.markEnd) {
      const bx1 = xOf(explorer.markEnd);
      const bx2 = xOf(explorer.markStart);
      c.save();
      c.fillStyle = pal.breakBg;
      c.fillRect(bx1, HEADER_H + 1, Math.max(2, bx2 - bx1), h - HEADER_H - 1);
      c.strokeStyle = pal.breakBar;
      c.setLineDash([4, 3]);
      c.strokeRect(bx1, HEADER_H + 1, Math.max(2, bx2 - bx1), h - HEADER_H - 2);
      c.restore();
    }

    if (curCuts.length === 0 && scheduledAnchor !== null && scheduledAnchor > 0 && scheduledAnchor < total) {
      const ax = xOf(scheduledAnchor);
      c.save();
      c.strokeStyle = pal.accent;
      c.setLineDash([4, 4]);
      c.lineWidth = 1.5;
      c.beginPath();
      c.moveTo(ax, HEADER_H + 1);
      c.lineTo(ax, h);
      c.stroke();
      c.restore();
    }

    // 分段着色波形柱
    const waveTop = HEADER_H + 8;
    const waveH = h - waveTop - 12;
    const step = 3;
    const barW = 2;
    const count = Math.max(1, Math.floor(w / step));

    const segOf = (sec: number): number => {
      for (let i = 0; i < segs.length; i++) {
        if (sec >= segs[i].from && sec <= segs[i].to) return i;
      }
      return -1;
    };

    for (let i = 0; i < count; i++) {
      const tMid = ((i + 0.5) / count) * total;
      const a = Math.floor((i / count) * allPeaks.length);
      const b = Math.max(a + 1, Math.floor(((i + 1) / count) * allPeaks.length));
      let sum = 0;
      for (let k = a; k < b; k++) sum += allPeaks[k] ?? 0;
      const rms = sum / (b - a);
      const bh = Math.max(2, Math.min(waveH, Math.sqrt(rms) * waveH * 1.48));
      const si = segOf(tMid);
      c.fillStyle = si < 0 ? pal.breakHatch : pal.segs[metas[si].colorSlot % pal.segs.length].bar;
      c.fillRect(i * step, waveTop + (waveH - bh) / 2, barW, bh);
    }

    // 未切过的建议点三角标记
    for (const hItem of hints) {
      const used = curCuts.some(cut => Math.abs(cut.end - hItem.at) <= 1 || Math.abs(cut.start - hItem.at) <= 1);
      if (used) continue;
      const hx = xOf(hItem.at);
      c.fillStyle = pal.accent;
      c.beginPath();
      c.moveTo(hx, h - 9);
      c.lineTo(hx - 5, h - 1);
      c.lineTo(hx + 5, h - 1);
      c.closePath();
      c.fill();
    }

    // 分界垂直线 + 紧邻课间把手的指向引导细线
    curCuts.forEach(cut => {
      if (cut.end === cut.start) {
        c.fillStyle = pal.cutLine;
        c.fillRect(Math.round(xOf(cut.end)) - 1, 0, 2, h);
      } else {
        const x1 = xOf(cut.end);
        const x2 = xOf(cut.start);
        c.fillStyle = pal.breakBar;
        c.fillRect(Math.round(x1) - 1, 0, 2, h);
        c.fillRect(Math.round(x2) - 1, 0, 2, h);
        if (x2 - x1 < 22) {
          c.fillRect(Math.round(x1) - 8, 32, 8, 1.5);
          c.fillRect(Math.round(x2), 32, 8, 1.5);
        }
      }
    });
  }

  function drawOverview() {
    const w = waveWrap.clientWidth;
    const h = waveWrap.clientHeight;
    if (!w || !h || !total) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ensureOverviewCache(w, h, dpr);
    const c = canvas.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    c.drawImage(offscreen, 0, 0, w, h);

    const pal = palette();
    const px = (playhead / total) * w;

    if (px < w) {
      c.fillStyle = isDarkTheme() ? 'rgba(15, 17, 21, 0.36)' : 'rgba(255, 255, 255, 0.38)';
      c.fillRect(px, HEADER_H + 1, w - px, h - HEADER_H - 1);
    }

    if (hoverSec !== null && !draggingHandle) {
      const hx = (hoverSec / total) * w;
      c.save();
      c.strokeStyle = pal.muted;
      c.globalAlpha = 0.45;
      c.setLineDash([3, 3]);
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(hx, HEADER_H + 1);
      c.lineTo(hx, h);
      c.stroke();
      c.restore();
    }

    c.fillStyle = pal.ink;
    c.fillRect(Math.round(px) - 1, 0, 2, h);
    c.beginPath();
    c.moveTo(px - 5, 0);
    c.lineTo(px + 5, 0);
    c.lineTo(px, 6.5);
    c.closePath();
    c.fill();
  }

  function renderRuler() {
    const ruler = el('wave-ruler');
    ruler.replaceChildren();
    if (!total) return;
    const ticks = buildTimeTicks(total);
    for (const t of ticks) {
      const span = document.createElement('span');
      span.className = 'sp-tick';
      span.style.left = `${(t / total) * 100}%`;
      span.textContent = shortStamp(t, total);
      if (t === 0) span.classList.add('first');
      else if (t >= Math.floor(total) - 1) span.classList.add('last');
      ruler.append(span);
    }
  }

  // ---------- 真 DOM 可聚焦把手（支持原位更新，连续按方向键绝不丢焦点！） ----------
  type HandleSpec = { key: string; cutIndex: number; edge: 'both' | 'end' | 'start'; sec: number; label: string; shiftPx: number };

  function computeHandleSpecs(): HandleSpec[] {
    const curCuts = activeCuts();
    if (!total || !curCuts.length) return [];
    const segs = lessonRanges(curCuts, total);
    const metas = currentIdentities(segs);
    const specs: HandleSpec[] = [];
    const w = waveWrap.clientWidth || 760;
    curCuts.forEach((cut, idx) => {
      const prevMeta = metas[idx];
      const nextMeta = metas[idx + 1];
      if (cut.end === cut.start) {
        specs.push({
          key: `${idx}:both`,
          cutIndex: idx,
          edge: 'both',
          sec: cut.end,
          label: `${prevMeta.shortTitle}与${nextMeta.shortTitle}换课点`,
          shiftPx: 0,
        });
      } else {
        const pxGap = ((cut.start - cut.end) / total) * w;
        const nudge = pxGap < 22 ? 8 : 0;
        specs.push({
          key: `${idx}:end`,
          cutIndex: idx,
          edge: 'end',
          sec: cut.end,
          label: `${prevMeta.shortTitle}结束`,
          shiftPx: -nudge,
        });
        specs.push({
          key: `${idx}:start`,
          cutIndex: idx,
          edge: 'start',
          sec: cut.start,
          label: `${nextMeta.shortTitle}开始`,
          shiftPx: nudge,
        });
      }
    });
    return specs;
  }

  function applyHandleProps(btn: HTMLButtonElement, spec: HandleSpec) {
    const focused = zoomCutIndex === spec.cutIndex && (spec.edge === 'both' || zoomEdge === spec.edge);
    const locked = !canMutateCuts();
    btn.className = `sp-handle${spec.edge === 'both' ? ' tight' : ' break-edge'}${focused ? ' focused' : ''}`;
    btn.disabled = locked;
    btn.setAttribute('aria-disabled', String(locked));
    btn.tabIndex = locked ? -1 : 0;
    btn.setAttribute('aria-label', spec.label);
    btn.setAttribute('aria-valuemax', String(maxCutSecond(total)));
    btn.setAttribute('aria-valuenow', String(spec.sec));
    btn.setAttribute('aria-valuetext', `${spec.label} ${shortStamp(spec.sec, total)}`);
    btn.title = locked
      ? `${spec.label} ${shortStamp(spec.sec, total)}（当前操作期间暂不可拖动）`
      : `${spec.label} ${shortStamp(spec.sec, total)}（拖动或按方向键微调，点击精调）`;
    btn.style.left = `calc(${(spec.sec / total) * 100}% + ${spec.shiftPx}px)`;
  }

  function syncHandles() {
    const specs = computeHandleSpecs();
    const existing = Array.from(handlesLayer.querySelectorAll<HTMLButtonElement>('.sp-handle'));
    const sameShape = existing.length === specs.length && existing.every((b, i) => b.dataset.hkey === specs[i].key);

    if (sameShape) {
      specs.forEach((spec, i) => applyHandleProps(existing[i], spec));
      return;
    }

    handlesLayer.replaceChildren();
    for (const spec of specs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.hkey = spec.key;
      btn.setAttribute('role', 'slider');
      btn.setAttribute('aria-valuemin', '1');
      btn.innerHTML = '<span class="sp-handle-pill"></span>';
      applyHandleProps(btn, spec);

      btn.addEventListener('pointerdown', e => {
        if (e.button !== 0 || !canMutateCuts()) return;
        e.stopPropagation();
        btn.setPointerCapture(e.pointerId);
        stop();
        draggingHandle = { cutIndex: spec.cutIndex, edge: spec.edge, originCuts: cloneCuts(cuts), moved: false };
        btn.classList.add('dragging');
      });

      btn.addEventListener('pointermove', e => {
        if (!draggingHandle || !canMutateCuts() || draggingHandle.cutIndex !== spec.cutIndex || draggingHandle.edge !== spec.edge) return;
        e.stopPropagation();
        const rect = waveWrap.getBoundingClientRect();
        const rawSec = Math.floor(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * total);
        const cur = cuts[spec.cutIndex];
        if (!cur) return;
        const prevBound = spec.cutIndex > 0 ? cuts[spec.cutIndex - 1].start + 1 : 1;
        const nextBound = spec.cutIndex < cuts.length - 1 ? cuts[spec.cutIndex + 1].end - 1 : maxCutSecond(total);
        let nextCut: Cut;
        if (spec.edge === 'both') {
          const clamped = Math.max(prevBound, Math.min(nextBound, rawSec));
          nextCut = { end: clamped, start: clamped };
        } else if (spec.edge === 'end') {
          const clamped = Math.max(prevBound, Math.min(cur.start, rawSec));
          nextCut = { end: clamped, start: cur.start };
        } else {
          const clamped = Math.max(cur.end, Math.min(nextBound, rawSec));
          nextCut = { end: cur.end, start: clamped };
        }
        if (nextCut.end !== cur.end || nextCut.start !== cur.start) {
          draggingHandle.moved = true;
          cuts = cuts.map((c, idx) => (idx === spec.cutIndex ? nextCut : c));
          const activeSec = spec.edge === 'start' ? nextCut.start : nextCut.end;
          btn.style.left = `calc(${(activeSec / total) * 100}% + ${spec.shiftPx}px)`;
          btn.setAttribute('aria-valuenow', String(activeSec));
          hoverTip.textContent = shortStamp(activeSec, total);
          hoverTip.style.left = `${(activeSec / total) * 100}%`;
          hoverTip.hidden = false;
          offscreenKey = '';
          setPosition(activeSec, false);
        }
      });

      btn.addEventListener('pointerup', e => {
        if (!draggingHandle || draggingHandle.cutIndex !== spec.cutIndex || draggingHandle.edge !== spec.edge) return;
        e.stopPropagation();
        const done = draggingHandle;
        draggingHandle = null;
        btn.classList.remove('dragging');
        hoverTip.hidden = true;
        if (done.moved) {
          pushHistory(done.originCuts);
          autoProposed = false;
          persistDraft();
          renderAll();
          const c = cuts[spec.cutIndex];
          if (c) previewSkipBreak(c);
        } else {
          openZoomForCut(spec.cutIndex, spec.edge === 'start' ? 'start' : 'end', { kind: 'handle', key: spec.key });
        }
      });

      btn.addEventListener('pointercancel', e => {
        if (!draggingHandle || draggingHandle.cutIndex !== spec.cutIndex || draggingHandle.edge !== spec.edge) return;
        e.stopPropagation();
        cuts = cloneCuts(draggingHandle.originCuts);
        draggingHandle = null;
        btn.classList.remove('dragging');
        hoverTip.hidden = true;
        offscreenKey = '';
        renderAll();
      });

      btn.addEventListener('keydown', e => {
        if (!canMutateCuts()) return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          const stepSec = (e.shiftKey ? 10 : 1) * (e.key === 'ArrowRight' ? 1 : -1);
          nudgeCommittedHandle(spec.cutIndex, spec.edge, stepSec);
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openZoomForCut(spec.cutIndex, spec.edge === 'start' ? 'start' : 'end', { kind: 'handle', key: spec.key });
        } else if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          removeCutAt(spec.cutIndex);
        }
      });

      handlesLayer.append(btn);
    }
  }

  function nudgeCommittedHandle(cutIndex: number, edge: 'both' | 'end' | 'start', deltaSec: number) {
    if (!canMutateCuts()) return;
    const cur = cuts[cutIndex];
    if (!cur) return;
    const prevBound = cutIndex > 0 ? Math.ceil(cuts[cutIndex - 1].start + 0.001) : 1;
    const nextBound = cutIndex < cuts.length - 1 ? Math.floor(cuts[cutIndex + 1].end - 0.001) : maxCutSecond(total);
    if (prevBound > nextBound) return;
    let next: Cut;
    if (edge === 'both') {
      const val = Math.max(prevBound, Math.min(nextBound, cur.end + deltaSec));
      next = { end: val, start: val };
    } else if (edge === 'end') {
      const val = Math.max(prevBound, Math.min(cur.start, cur.end + deltaSec));
      next = { end: val, start: cur.start };
    } else {
      const val = Math.max(cur.end, Math.min(nextBound, cur.start + deltaSec));
      next = { end: cur.end, start: val };
    }
    if (next.end === cur.end && next.start === cur.start) return;
    pushHistory(cuts);
    cuts = cuts.map((c, idx) => (idx === cutIndex ? next : c));
    autoProposed = false;
    offscreenKey = '';
    setPosition(edge === 'start' ? next.start : next.end, false);
    persistDraft();
    syncHandles(); // 原位更新，键盘焦点 100% 保持！
    renderSegments();
    drawOverview();
  }

  // ---------- 60 秒局部工作台：支持「精调已有分界」+「切前探索（2 小时持续人声无盲切）」 ----------
  function zoomWindowRange(): { winStart: number; winEnd: number; focusSec: number } {
    if (dragZoomState) {
      return { winStart: dragZoomState.winStart, winEnd: dragZoomState.winEnd, focusSec: playhead };
    }
    const curCuts = activeCuts();
    let center: number;
    if (explorer) {
      center = explorer.center;
    } else if (zoomCutIndex !== null && curCuts[zoomCutIndex]) {
      const c = curCuts[zoomCutIndex];
      center = (zoomSplitMode && zoomEdge === 'start' ? c.start : c.end) + zoomPanOffset;
    } else {
      center = playhead;
    }
    const span = Math.min(total, 60);
    let winStart = Math.max(0, center - span / 2);
    let winEnd = winStart + span;
    if (winEnd > total) {
      winEnd = total;
      winStart = Math.max(0, total - span);
    }
    return { winStart, winEnd, focusSec: center };
  }

  function openExplorer(centerSec: number, returnTarget?: FocusTarget | null) {
    if (!canMutateCuts()) return;
    stop();
    zoomCutIndex = null;
    pendingCuts = null;
    zoomReturnTarget = returnTarget ?? null;
    const clamped = Math.max(1, Math.min(maxCutSecond(total), Math.floor(centerSec)));
    explorer = { center: clamped, markEnd: null, markStart: null };
    setPosition(clamped, false);
    offscreenKey = '';
    updateHeaderAndSource();
    syncHandles();
    renderHints();
    renderZoomCard(true);
    renderSegments();
    updateTransportUI();
    updateUndoUI();
    updateFooter();
    drawOverview();
    const { winEnd } = zoomWindowRange();
    safelyPlay(clamped, Math.min(winEnd, clamped + 6));
  }

  function closeExplorer() {
    const back = zoomReturnTarget;
    explorer = null;
    zoomReturnTarget = null;
    offscreenKey = '';
    updateHeaderAndSource();
    renderAll();
    restoreFocus(back);
  }

  function openZoomForCut(cutIndex: number, edge: 'end' | 'start' = 'end', returnTarget?: FocusTarget | null) {
    if (isBusy() || explorer !== null) return;
    // 精调期间拦截其他分界入口，杜绝隐式丢弃当前精调改动
    if (pendingCuts !== null && zoomCutIndex !== cutIndex) return;
    const base = cuts[cutIndex];
    if (!base) return;
    stop();
    if (zoomCutIndex !== cutIndex) {
      pendingCuts = cloneCuts(cuts);
      zoomReturnTarget = returnTarget ?? null;
    }
    zoomCutIndex = cutIndex;
    zoomSplitMode = base.start > base.end;
    zoomEdge = zoomSplitMode ? edge : 'end';
    zoomPanOffset = 0;
    zoomInputError = '';
    zoomInputDirty = false;
    const activeSec = zoomSplitMode && zoomEdge === 'start' ? base.start : base.end;
    setPosition(activeSec, false);
    updateHeaderAndSource();
    syncHandles();
    renderHints();
    renderZoomCard(true);
    renderSegments();
    updateTransportUI();
    updateUndoUI();
    updateFooter();
  }

  function cancelZoom() {
    if (explorer) {
      closeExplorer();
      return;
    }
    const back = zoomReturnTarget;
    pendingCuts = null;
    zoomCutIndex = null;
    zoomSplitMode = false;
    zoomPanOffset = 0;
    zoomInputError = '';
    zoomInputDirty = false;
    zoomReturnTarget = null;
    dragZoomState = null;
    offscreenKey = '';
    updateHeaderAndSource();
    renderAll();
    restoreFocus(back);
  }

  function finishZoom() {
    if (!pendingCuts || zoomCutIndex === null || isBusy()) return;
    // 仅在用户实际改过输入框（或上次输入有错）时才解析输入框，避免未改时间时把小数秒接缝四舍五入丢精度
    const inp = dialog.querySelector<HTMLInputElement>('#z-time-input');
    if (inp && (zoomInputDirty || zoomInputError)) {
      const parsed = parseStamp(inp.value);
      if (Number.isNaN(parsed)) {
        zoomInputError = '请输入有效时间，如 00:45:00 或 45:00。';
        syncZoomInPlace();
        inp.focus();
        return;
      }
      const cur = pendingCuts[zoomCutIndex];
      const next: Cut = !zoomSplitMode
        ? { end: parsed, start: parsed }
        : zoomEdge === 'end'
          ? { end: parsed, start: cur.start }
          : { end: cur.end, start: parsed };
      if (!eqSec(next.end, cur.end) || !eqSec(next.start, cur.start)) {
        if (!mutatePendingCut(zoomCutIndex, next)) {
          inp.focus();
          return;
        }
      }
    }
    if (zoomInputError) {
      inp?.focus();
      return;
    }
    const back = zoomReturnTarget;
    const changed = JSON.stringify(pendingCuts) !== JSON.stringify(cuts);
    if (changed) {
      pushHistory(cuts);
      cuts = cloneCuts(pendingCuts);
      autoProposed = false;
      persistDraft();
    }
    pendingCuts = null;
    zoomCutIndex = null;
    zoomSplitMode = false;
    zoomPanOffset = 0;
    zoomInputError = '';
    zoomInputDirty = false;
    zoomReturnTarget = null;
    dragZoomState = null;
    offscreenKey = '';
    updateHeaderAndSource();
    renderAll();
    restoreFocus(back);
  }

  function mutatePendingCut(cutIndex: number, next: Cut): boolean {
    if (!pendingCuts) return false;
    const res = updateCut(pendingCuts, cutIndex, next, total);
    if ('error' in res) {
      zoomInputError = res.error;
      syncZoomInPlace();
      return false;
    }
    pendingCuts = res.cuts;
    zoomInputError = '';
    zoomInputDirty = false;
    zoomPanOffset = 0;
    offscreenKey = '';
    const focusSec = zoomSplitMode && zoomEdge === 'start' ? next.start : next.end;
    setPosition(focusSec, false);
    syncHandles();
    syncZoomInPlace();
    renderSegments();
    drawOverview();
    drawZoomCanvas();
    return true;
  }

  function nudgePendingZoom(deltaSec: number) {
    if (!pendingCuts || zoomCutIndex === null) return;
    const cur = pendingCuts[zoomCutIndex];
    if (!cur) return;
    const prevBound = zoomCutIndex > 0 ? Math.ceil(pendingCuts[zoomCutIndex - 1].start + 0.001) : 1;
    const nextBound = zoomCutIndex < pendingCuts.length - 1 ? Math.floor(pendingCuts[zoomCutIndex + 1].end - 0.001) : maxCutSecond(total);
    if (prevBound > nextBound) return;
    let next: Cut;
    if (!zoomSplitMode) {
      // 无课间单点模式：结束与开始同动，绝不凭空生出 1 秒课间！
      const val = Math.max(prevBound, Math.min(nextBound, cur.end + deltaSec));
      next = { end: val, start: val };
    } else if (zoomEdge === 'end') {
      const val = Math.max(prevBound, Math.min(cur.start, cur.end + deltaSec));
      next = { end: val, start: cur.start };
    } else {
      const val = Math.max(cur.end, Math.min(nextBound, cur.start + deltaSec));
      next = { end: cur.end, start: val };
    }
    mutatePendingCut(zoomCutIndex, next);
  }

  // 原位更新精调卡片内的时间、输入框和错误提示，绝不重建 DOM 丢焦点！
  function syncZoomInPlace() {
    const card = el('zoom-card');
    if (!pendingCuts || zoomCutIndex === null || !pendingCuts[zoomCutIndex]) return;
    const cut = pendingCuts[zoomCutIndex];
    const hasBreak = cut.start > cut.end;
    const activeSec = zoomSplitMode && zoomEdge === 'start' ? cut.start : cut.end;

    const singleClock = card.querySelector<HTMLElement>('[data-zsingle-clock]');
    if (singleClock) singleClock.textContent = shortStamp(cut.end, total);
    const endClock = card.querySelector<HTMLElement>('[data-zend-clock]');
    if (endClock) endClock.textContent = shortStamp(cut.end, total);
    const startClock = card.querySelector<HTMLElement>('[data-zstart-clock]');
    if (startClock) startClock.textContent = shortStamp(cut.start, total);

    const badge = card.querySelector<HTMLElement>('#z-break-badge');
    if (badge) {
      badge.hidden = !hasBreak;
      if (hasBreak) badge.innerHTML = `${ICON.breakGap}已去课间 ${esc(formatDuration(cut.start - cut.end))}`;
    }

    const skipLabel = card.querySelector<HTMLElement>('#z-skip-label');
    if (skipLabel) skipLabel.textContent = hasBreak ? '听跳过效果' : '听分界前后';

    const inp = card.querySelector<HTMLInputElement>('#z-time-input');
    if (inp) {
      if (document.activeElement !== inp) inp.value = shortStamp(activeSec, total);
      inp.setAttribute('aria-invalid', zoomInputError ? 'true' : 'false');
      if (zoomInputError) inp.setAttribute('aria-describedby', 'z-err');
      else inp.removeAttribute('aria-describedby');
    }

    const errBox = card.querySelector<HTMLElement>('#z-err');
    if (errBox) {
      errBox.hidden = !zoomInputError;
      errBox.textContent = zoomInputError;
    }
    updateTransportUI();
  }

  // 原位更新探索模式的所有按钮文案、跳过试听和窗口外标记跳转，绝不重建 DOM 丢焦点！
  function syncExplorerInPlace() {
    const card = el('zoom-card');
    if (!explorer) return;
    const eState = explorer;
    const { winStart, winEnd } = zoomWindowRange();
    const hasBoth = eState.markEnd !== null && eState.markStart !== null;
    const canConfirm = (eState.markEnd !== null || eState.markStart !== null) && (!hasBoth || eState.markEnd! <= eState.markStart!);
    const validPair = hasBoth && eState.markEnd! <= eState.markStart!;
    const breakSec = validPair ? eState.markStart! - eState.markEnd! : 0;

    const endBtn = card.querySelector<HTMLButtonElement>('#exp-mark-end');
    if (endBtn) {
      endBtn.classList.toggle('marked', eState.markEnd !== null);
      endBtn.title = eState.markEnd !== null ? '点击将上节结束改为当前播放位置' : '将当前播放位置标为上节结束';
      endBtn.innerHTML = `${ICON.scissors}<span>${eState.markEnd !== null ? `上节结束 ${shortStamp(eState.markEnd, total)}` : '标上节结束'}</span>`;
    }
    const startBtn = card.querySelector<HTMLButtonElement>('#exp-mark-start');
    if (startBtn) {
      startBtn.classList.toggle('marked', eState.markStart !== null);
      startBtn.title = eState.markStart !== null ? '点击将下节开始改为当前播放位置' : '将当前播放位置标为下节开始';
      startBtn.innerHTML = `${ICON.scissors}<span>${eState.markStart !== null ? `下节开始 ${shortStamp(eState.markStart, total)}` : '标下节开始'}</span>`;
    }
    const skipBtn = card.querySelector<HTMLButtonElement>('#exp-listen-skip');
    if (skipBtn) {
      skipBtn.hidden = !(validPair && breakSec > 0);
      if (validPair && breakSec > 0) {
        skipBtn.innerHTML = `${ICON.play}<span>听跳过效果（去 ${esc(formatDuration(breakSec))}）</span>`;
      }
    }
    const confirmBtn = card.querySelector<HTMLButtonElement>('#exp-confirm');
    if (confirmBtn) {
      confirmBtn.disabled = !canConfirm;
      confirmBtn.textContent = '确认分课';
      confirmBtn.title = canConfirm ? '按当前标记切分课程' : '请先标出上节结束或下节开始';
    }
    const soundNote = card.querySelector<HTMLElement>('#exp-sound-note');
    if (soundNote) {
      soundNote.hidden = !(breakSec >= 60 && allPeaks.subarray(Math.floor(eState.markEnd! * 4), Math.ceil(eState.markStart! * 4)).some(p => p >= .025));
    }
    const errEl = card.querySelector<HTMLElement>('#exp-err');
    if (errEl) errEl.hidden = !(hasBoth && !validPair);

    // 窗口外已标边界跳转胶囊（文字不重复时间戳，完整时间放进无障碍标题）
    const jumpEnd = card.querySelector<HTMLButtonElement>('#exp-jump-end');
    if (jumpEnd) {
      const offLeft = eState.markEnd !== null && eState.markEnd < winStart;
      const offRight = eState.markEnd !== null && eState.markEnd > winEnd;
      jumpEnd.hidden = !(offLeft || offRight);
      if (eState.markEnd !== null) {
        const ts = shortStamp(eState.markEnd, total);
        jumpEnd.textContent = offLeft ? '← 回到上节结束' : '回到上节结束 →';
        jumpEnd.title = `跳回上节结束 ${ts}`;
        jumpEnd.setAttribute('aria-label', `跳回上节结束 ${ts}`);
      }
    }
    const jumpStart = card.querySelector<HTMLButtonElement>('#exp-jump-start');
    if (jumpStart) {
      const offLeft = eState.markStart !== null && eState.markStart < winStart;
      const offRight = eState.markStart !== null && eState.markStart > winEnd;
      jumpStart.hidden = !(offLeft || offRight);
      if (eState.markStart !== null) {
        const ts = shortStamp(eState.markStart, total);
        jumpStart.textContent = offLeft ? '← 回到下节开始' : '回到下节开始 →';
        jumpStart.title = `跳回下节开始 ${ts}`;
        jumpStart.setAttribute('aria-label', `跳回下节开始 ${ts}`);
      }
    }
    updateTransportUI();
    drawOverview();
    drawZoomCanvas();
  }

  function renderZoomCard(focusInitial = false) {
    const card = el('zoom-card');

    // 分支 A：切前 60 秒探索工作台（支持持续播放、键盘逐秒校准、原位更新保焦点、窗口外标记跳转！）
    if (explorer) {
      card.hidden = false;
      card.innerHTML = `
        <div class="sp-zoom-head">
          <div class="sp-zoom-title-row">
            <span class="sp-zoom-mode-badge">局部 60 秒找换课</span>
            <span class="sp-zoom-pan-group">
              <button type="button" class="ghost xs num" id="exp-pan-l">← 30s</button>
              <button type="button" class="ghost xs num" id="exp-pan-r">30s →</button>
            </span>
            <button type="button" class="sp-link-btn num" id="exp-jump-end" hidden></button>
            <button type="button" class="sp-link-btn num" id="exp-jump-start" hidden></button>
          </div>
          <div class="sp-zoom-head-acts">
            <button type="button" class="ghost xs" id="exp-cancel">取消</button>
            <button type="button" class="primary xs" id="exp-confirm" disabled>确认分课</button>
          </div>
        </div>

        <div class="sp-zoom-wave-wrap" id="zoom-wave-wrap" tabindex="0" role="slider" aria-label="局部 60 秒波形（左右方向键逐秒校准）">
          <canvas id="zoom-canvas"></canvas>
        </div>

        <div class="sp-zoom-controls">
          <div class="sp-zoom-ear">
            <button type="button" class="ghost xs" id="exp-play-win">${ICON.play}<span>播放本段</span></button>
            <button type="button" class="ghost xs" id="exp-mark-end">${ICON.scissors}<span>标上节结束</span></button>
            <button type="button" class="ghost xs" id="exp-mark-start">${ICON.scissors}<span>标下节开始</span></button>
            <button type="button" class="ghost xs sp-skip-btn" id="exp-listen-skip" hidden></button>
          </div>
        </div>
        <div class="sp-zoom-err" id="exp-sound-note" role="status" hidden>要去掉的课间里有声音，请核对上节结束和下节开始的位置。</div>
        <div class="sp-zoom-err" id="exp-err" role="alert" hidden>下节开始不能早于上节结束，请重新标记。</div>
      `;

      card.querySelector<HTMLButtonElement>('#exp-play-win')!.onclick = () => {
        if (playing) {
          stop();
          return;
        }
        const { winStart, winEnd } = zoomWindowRange();
        const from = playhead >= winStart && playhead < winEnd - 0.1 ? playhead : winStart;
        safelyPlay(from, winEnd);
      };
      card.querySelector<HTMLButtonElement>('#exp-pan-l')!.onclick = () => {
        explorer!.center = Math.max(0, explorer!.center - 30);
        setPosition(explorer!.center, false);
        syncExplorerInPlace();
        const { winEnd } = zoomWindowRange();
        safelyPlay(explorer!.center, Math.min(winEnd, explorer!.center + 6));
      };
      card.querySelector<HTMLButtonElement>('#exp-pan-r')!.onclick = () => {
        explorer!.center = Math.min(total, explorer!.center + 30);
        setPosition(explorer!.center, false);
        syncExplorerInPlace();
        const { winEnd } = zoomWindowRange();
        safelyPlay(explorer!.center, Math.min(winEnd, explorer!.center + 6));
      };
      card.querySelector<HTMLButtonElement>('#exp-jump-end')!.onclick = () => {
        if (explorer?.markEnd == null) return;
        explorer.center = explorer.markEnd;
        setPosition(explorer.markEnd, false);
        syncExplorerInPlace();
        // 按钮跳回后自动隐藏，立即将焦点交给局部波形，防止键盘焦点落空
        card.querySelector<HTMLElement>('#zoom-wave-wrap')?.focus();
      };
      card.querySelector<HTMLButtonElement>('#exp-jump-start')!.onclick = () => {
        if (explorer?.markStart == null) return;
        explorer.center = explorer.markStart;
        setPosition(explorer.markStart, false);
        syncExplorerInPlace();
        card.querySelector<HTMLElement>('#zoom-wave-wrap')?.focus();
      };
      card.querySelector<HTMLButtonElement>('#exp-cancel')!.onclick = closeExplorer;
      card.querySelector<HTMLButtonElement>('#exp-mark-end')!.onclick = () => {
        const sec = Math.max(1, Math.min(maxCutSecond(total), Math.floor(playhead)));
        explorer!.markEnd = sec;
        explorer!.center = sec;
        offscreenKey = '';
        syncExplorerInPlace(); // 原位更新，按钮焦点完全保留！
      };
      card.querySelector<HTMLButtonElement>('#exp-mark-start')!.onclick = () => {
        const sec = Math.max(1, Math.min(maxCutSecond(total), Math.floor(playhead)));
        explorer!.markStart = sec;
        explorer!.center = sec;
        offscreenKey = '';
        syncExplorerInPlace(); // 原位更新，按钮焦点完全保留！
      };
      card.querySelector<HTMLButtonElement>('#exp-listen-skip')!.onclick = () => {
        if (explorer?.markEnd != null && explorer?.markStart != null && explorer.markEnd <= explorer.markStart) {
          previewSkipBreak({ end: explorer.markEnd, start: explorer.markStart });
        }
      };
      card.querySelector<HTMLButtonElement>('#exp-confirm')!.onclick = () => {
        if (isBusy() || !explorer) return;
        const end = explorer.markEnd ?? explorer.markStart!;
        const start = explorer.markStart ?? explorer.markEnd!;
        if (!validCuts([{ end, start }], total)) {
          showToast('标记位置超出有效范围，请调整后再确认。', { tone: 'warn' });
          return;
        }
        pushHistory(cuts);
        cuts = [{ end, start }];
        autoProposed = false;
        explorer = null;
        zoomReturnTarget = null;
        offscreenKey = '';
        persistDraft();
        updateHeaderAndSource();
        renderAll();
        previewSkipBreak(cuts[0]);
        // 探索确认后把键盘焦点交给新生成的总览分界把手，顺滑衔接到试听或保存
        dialog.querySelector<HTMLElement>('.sp-handle')?.focus();
      };

      const zWrap = card.querySelector<HTMLElement>('#zoom-wave-wrap')!;
      zWrap.addEventListener('pointerdown', e => {
        if (e.button !== 0 || !explorer) return;
        zWrap.focus();
        const rect = zWrap.getBoundingClientRect();
        const { winStart, winEnd } = zoomWindowRange();
        const targetSec = winStart + Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * (winEnd - winStart);
        stop();
        setPosition(targetSec);
      });
      zWrap.addEventListener('keydown', e => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          const { winStart, winEnd } = zoomWindowRange();
          const delta = (e.shiftKey ? 5 : 1) * (e.key === 'ArrowRight' ? 1 : -1);
          stop();
          const clamped = Math.max(winStart, Math.min(winEnd, playhead + delta));
          setPosition(clamped);
        }
      });

      syncExplorerInPlace();
      if (focusInitial) card.querySelector<HTMLButtonElement>('#exp-mark-end')?.focus();
      return;
    }

    // 分支 B：已有分界的 60 秒局部精调工作台（单点模式 vs 双边课间模式彻底分开！）
    if (zoomCutIndex === null || !pendingCuts || !pendingCuts[zoomCutIndex]) {
      card.hidden = true;
      card.replaceChildren();
      return;
    }
    const idx = zoomCutIndex;
    const cut = pendingCuts[idx];
    const segs = lessonRanges(pendingCuts, total);
    const metas = currentIdentities(segs);
    const prevMeta = metas[idx];
    const nextMeta = metas[idx + 1];
    const hasBreak = cut.start > cut.end;
    const activeSec = zoomSplitMode && zoomEdge === 'start' ? cut.start : cut.end;

    card.hidden = false;
    card.innerHTML = `
      <div class="sp-zoom-head">
        <div class="sp-zoom-head-left">
          ${zoomSplitMode ? `
            <div class="sp-zoom-tabs" role="tablist" aria-label="选择精调边界">
              <button type="button" class="sp-zoom-tab${zoomEdge === 'end' ? ' active' : ''}" data-ztab="end" role="tab" aria-selected="${zoomEdge === 'end'}">
                <span>${esc(prevMeta.shortTitle)} 结束</span>
                <b class="num" data-zend-clock>${shortStamp(cut.end, total)}</b>
              </button>
              <button type="button" class="sp-zoom-tab${zoomEdge === 'start' ? ' active' : ''}" data-ztab="start" role="tab" aria-selected="${zoomEdge === 'start'}">
                <span>${esc(nextMeta.shortTitle)} 开始</span>
                <b class="num" data-zstart-clock>${shortStamp(cut.start, total)}</b>
              </button>
            </div>
          ` : `
            <span class="sp-zoom-single-pill">
              ${ICON.scissors}
              <span>换课点</span>
            </span>
            <button type="button" class="ghost xs" id="z-enter-break">拆分课间</button>
          `}
          ${total > 60 ? `
          <span class="sp-zoom-pan-group">
            <button type="button" class="ghost xs num" id="z-pan-l" title="视野左移 30 秒">← 30s</button>
            <button type="button" class="ghost xs num" id="z-pan-r" title="视野右移 30 秒">30s →</button>
          </span>` : ''}
        </div>
        <div class="sp-zoom-head-acts">
          <span class="sp-zoom-break-badge" id="z-break-badge"${hasBreak ? '' : ' hidden'}>${hasBreak ? `${ICON.breakGap}已去课间 ${esc(formatDuration(cut.start - cut.end))}` : ''}</span>
          <button type="button" class="ghost xs" id="zoom-cancel">取消</button>
          <button type="button" class="primary xs" id="zoom-done">确认精调</button>
        </div>
      </div>

      <div class="sp-zoom-wave-wrap" id="zoom-wave-wrap">
        <canvas id="zoom-canvas"></canvas>
      </div>

      <div class="sp-zoom-controls">
        <div class="sp-zoom-ear">
          <button type="button" class="ghost xs" id="z-listen-end">${ICON.play}<span>上节末尾</span></button>
          <button type="button" class="ghost xs" id="z-listen-start">${ICON.play}<span>下节开头</span></button>
          <button type="button" class="ghost xs sp-skip-btn" id="z-listen-skip">${ICON.play}<span id="z-skip-label">${hasBreak ? '听跳过效果' : '听分界前后'}</span></button>
        </div>
        <div class="sp-zoom-tune">
          <div class="sp-stepper" role="group" aria-label="逐秒微调">
            <button type="button" class="sp-step-btn num" id="z-minus1" title="提前 1 秒">-1s</button>
            <input type="text" class="sp-zoom-input num" id="z-time-input" value="${shortStamp(activeSec, total)}" aria-label="${!zoomSplitMode ? '换课点时间' : zoomEdge === 'end' ? '上节结束时间' : '下节开始时间'}" placeholder="${total >= 3600 ? '00:00:00' : '00:00'}">
            <button type="button" class="sp-step-btn num" id="z-plus1" title="延后 1 秒">+1s</button>
          </div>
          <button type="button" class="ghost xs" id="z-set-now" hidden>设为播放处 (<span class="num" data-zoom-now>${shortStamp(playhead, total)}</span>)</button>
          ${hasBreak
            ? '<button type="button" class="ghost xs" id="z-clear-break" title="取消课间排除，中间时段并入下一节">并入下节</button>'
            : `<button type="button" class="ghost xs sp-auto-break-btn" id="z-auto-break">${ICON.spark}<span>跳过安静课间</span></button>`
          }
        </div>
      </div>
      <div class="sp-zoom-err" id="z-err" role="alert"${zoomInputError ? '' : ' hidden'}>${esc(zoomInputError)}</div>
    `;

    const enterBreakBtn = card.querySelector<HTMLButtonElement>('#z-enter-break');
    if (enterBreakBtn) {
      enterBreakBtn.onclick = () => {
        zoomSplitMode = true;
        zoomEdge = 'end';
        zoomInputError = '';
        renderZoomCard(true);
      };
    }

    card.querySelectorAll<HTMLButtonElement>('[data-ztab]').forEach(btn => {
      btn.onclick = () => {
        zoomEdge = btn.dataset.ztab as 'end' | 'start';
        zoomPanOffset = 0;
        zoomInputError = '';
        zoomInputDirty = false;
        const targetSec = zoomEdge === 'start' ? pendingCuts![idx].start : pendingCuts![idx].end;
        setPosition(targetSec, false);
        syncHandles();
        renderZoomCard(true);
      };
    });

    const panL = card.querySelector<HTMLButtonElement>('#z-pan-l');
    if (panL) panL.onclick = () => { zoomPanOffset -= 30; drawZoomCanvas(); };
    const panR = card.querySelector<HTMLButtonElement>('#z-pan-r');
    if (panR) panR.onclick = () => { zoomPanOffset += 30; drawZoomCanvas(); };

    card.querySelector<HTMLButtonElement>('#zoom-cancel')!.onclick = cancelZoom;
    card.querySelector<HTMLButtonElement>('#zoom-done')!.onclick = finishZoom;

    card.querySelector<HTMLButtonElement>('#z-listen-end')!.onclick = () => {
      const c = pendingCuts![idx];
      safelyPlay(Math.max(0, c.end - 4), c.end, { label: `听「${prevMeta.shortTitle}」末尾` });
    };
    card.querySelector<HTMLButtonElement>('#z-listen-start')!.onclick = () => {
      const c = pendingCuts![idx];
      safelyPlay(c.start, Math.min(total, c.start + 4), { label: `听「${nextMeta.shortTitle}」开头` });
    };
    card.querySelector<HTMLButtonElement>('#z-listen-skip')!.onclick = () => previewSkipBreak(pendingCuts![idx]);

    card.querySelector<HTMLButtonElement>('#z-minus1')!.onclick = () => nudgePendingZoom(-1);
    card.querySelector<HTMLButtonElement>('#z-plus1')!.onclick = () => nudgePendingZoom(1);

    const applyEdgeSec = (sec: number) => {
      const cur = pendingCuts![idx];
      const next: Cut = !zoomSplitMode
        ? { end: sec, start: sec }
        : zoomEdge === 'end'
          ? { end: sec, start: cur.start }
          : { end: cur.end, start: sec };
      mutatePendingCut(idx, next);
    };

    card.querySelector<HTMLButtonElement>('#z-set-now')!.onclick = () => {
      applyEdgeSec(Math.floor(playhead));
    };

    const timeInput = card.querySelector<HTMLInputElement>('#z-time-input')!;
    const commitTyped = () => {
      if (!zoomInputDirty) return;
      const parsed = parseStamp(timeInput.value);
      if (Number.isNaN(parsed)) {
        zoomInputError = '请输入有效时间，如 00:45:00 或 45:00。';
        syncZoomInPlace();
        return;
      }
      applyEdgeSec(parsed);
    };
    timeInput.oninput = () => {
      zoomInputDirty = true;
    };
    timeInput.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); commitTyped(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelZoom(); }
    };
    timeInput.onchange = commitTyped;

    const autoBreakBtn = card.querySelector<HTMLButtonElement>('#z-auto-break');
    if (autoBreakBtn) {
      autoBreakBtn.onclick = () => {
        const cur = pendingCuts![idx];
        const minEdge = idx > 0 ? pendingCuts![idx - 1].start + 1 : 1;
        const maxEdge = idx < pendingCuts!.length - 1 ? pendingCuts![idx + 1].end - 1 : maxCutSecond(total);
        const found = detectQuietBreak(allPeaks, cur.end, minEdge, maxEdge);
        if (!found) {
          showToast('附近未检测到明显安静区，可点「拆分课间」分别标出两端。', { tone: 'warn' });
          return;
        }
        zoomSplitMode = true;
        zoomEdge = 'end';
        if (mutatePendingCut(idx, found)) {
          renderZoomCard();
          card.querySelector<HTMLButtonElement>('#z-listen-skip')?.focus();
          previewSkipBreak(pendingCuts![idx]);
        }
      };
    }

    const clearBreakBtn = card.querySelector<HTMLButtonElement>('#z-clear-break');
    if (clearBreakBtn) {
      clearBreakBtn.onclick = () => {
        const cur = pendingCuts![idx];
        zoomSplitMode = false;
        zoomEdge = 'end';
        if (mutatePendingCut(idx, { end: cur.end, start: cur.end })) {
          renderZoomCard(true);
        }
      };
    }

    // 局部 60 秒波形拖拽：按下时冻结窗口与抓取偏移，绝不漂移！
    const zWrap = card.querySelector<HTMLElement>('#zoom-wave-wrap')!;
    const secFromFrozen = (clientX: number, winStart: number, winEnd: number) => {
      const rect = zWrap.getBoundingClientRect();
      return winStart + Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * (winEnd - winStart);
    };

    zWrap.addEventListener('pointerdown', e => {
      if (e.button !== 0 || zoomCutIndex === null || !pendingCuts) return;
      zWrap.setPointerCapture(e.pointerId);
      stop();
      const { winStart, winEnd } = zoomWindowRange();
      const targetSec = secFromFrozen(e.clientX, winStart, winEnd);
      const cur = pendingCuts[zoomCutIndex];
      const activePos = zoomSplitMode && zoomEdge === 'start' ? cur.start : cur.end;
      const pxPerSec = zWrap.clientWidth / Math.max(1, winEnd - winStart);
      if (Math.abs(targetSec - activePos) * pxPerSec <= 16) {
        dragZoomState = {
          winStart,
          winEnd,
          grabOffsetSec: targetSec - activePos,
          origin: cloneCuts(pendingCuts),
        };
      } else {
        setPosition(targetSec);
      }
    });

    zWrap.addEventListener('pointermove', e => {
      if (!dragZoomState || zoomCutIndex === null || !pendingCuts) return;
      const rawSec = Math.floor(secFromFrozen(e.clientX, dragZoomState.winStart, dragZoomState.winEnd) - dragZoomState.grabOffsetSec);
      const cur = pendingCuts[zoomCutIndex];
      const prevBound = zoomCutIndex > 0 ? pendingCuts[zoomCutIndex - 1].start + 1 : 1;
      const nextBound = zoomCutIndex < pendingCuts.length - 1 ? pendingCuts[zoomCutIndex + 1].end - 1 : maxCutSecond(total);
      let next: Cut;
      if (!zoomSplitMode) {
        const clamped = Math.max(prevBound, Math.min(nextBound, rawSec));
        next = { end: clamped, start: clamped };
      } else if (zoomEdge === 'end') {
        const clamped = Math.max(prevBound, Math.min(cur.start, rawSec));
        next = { end: clamped, start: cur.start };
      } else {
        const clamped = Math.max(cur.end, Math.min(nextBound, rawSec));
        next = { end: cur.end, start: clamped };
      }
      if (next.end !== cur.end || next.start !== cur.start) {
        pendingCuts = pendingCuts.map((c, i) => (i === zoomCutIndex ? next : c));
        offscreenKey = '';
        setPosition(zoomSplitMode && zoomEdge === 'start' ? next.start : next.end, false);
        syncHandles();
        syncZoomInPlace();
        drawOverview();
        drawZoomCanvas();
      }
    });

    zWrap.addEventListener('pointerup', () => {
      if (!dragZoomState) return;
      dragZoomState = null;
      zoomPanOffset = 0;
      renderSegments();
      syncZoomInPlace();
      drawZoomCanvas();
    });

    zWrap.addEventListener('pointercancel', () => {
      if (!dragZoomState) return;
      pendingCuts = cloneCuts(dragZoomState.origin);
      dragZoomState = null;
      offscreenKey = '';
      syncHandles();
      syncZoomInPlace();
      renderSegments();
      drawOverview();
      drawZoomCanvas();
    });

    updateTransportUI();
    requestAnimationFrame(() => drawZoomCanvas());
    if (focusInitial) {
      if (zoomSplitMode) card.querySelector<HTMLButtonElement>('[data-ztab].active')?.focus();
      else timeInput.focus();
    }
  }

  function drawZoomCanvas() {
    if (zoomCutIndex === null && !explorer) return;
    const zWrap = dialog.querySelector<HTMLElement>('#zoom-wave-wrap');
    const zCanvas = dialog.querySelector<HTMLCanvasElement>('#zoom-canvas');
    if (!zWrap || !zCanvas) return;
    const w = zWrap.clientWidth;
    const h = zWrap.clientHeight;
    if (!w || !h || !total) return;
    const dpr = window.devicePixelRatio || 1;
    if (zCanvas.width !== Math.round(w * dpr) || zCanvas.height !== Math.round(h * dpr)) {
      zCanvas.width = Math.round(w * dpr);
      zCanvas.height = Math.round(h * dpr);
    }
    const c = zCanvas.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);

    const pal = palette();
    const { winStart, winEnd } = zoomWindowRange();
    const span = Math.max(1, winEnd - winStart);
    const xOf = (sec: number) => ((sec - winStart) / span) * w;
    const curCuts = activeCuts();
    const segs = lessonRanges(curCuts, total);
    const metas = currentIdentities(segs);

    // 段落与课间底色
    segs.forEach((seg, idx) => {
      const a = Math.max(winStart, seg.from);
      const b = Math.min(winEnd, seg.to);
      if (b > a) {
        c.fillStyle = pal.segs[metas[idx].colorSlot % pal.segs.length].fill;
        c.fillRect(xOf(a), 0, xOf(b) - xOf(a), h);
      }
      if (seg.breakAfter) {
        const ba = Math.max(winStart, seg.breakAfter.from);
        const bb = Math.min(winEnd, seg.breakAfter.to);
        if (bb > ba) {
          const bx1 = xOf(ba);
          const bw = xOf(bb) - bx1;
          c.save();
          c.beginPath();
          c.rect(bx1, 0, bw, h);
          c.clip();
          c.fillStyle = pal.breakBg;
          c.fillRect(bx1, 0, bw, h);
          c.strokeStyle = pal.breakHatch;
          c.lineWidth = 1;
          for (let sx = bx1 - h; sx < bx1 + bw + h; sx += 8) {
            c.beginPath();
            c.moveTo(sx, h);
            c.lineTo(sx + h, 0);
            c.stroke();
          }
          c.restore();
        }
      }
    });

    // 探索模式已标课间高亮
    if (explorer && explorer.markEnd !== null && explorer.markStart !== null && explorer.markStart > explorer.markEnd) {
      const ba = Math.max(winStart, explorer.markEnd);
      const bb = Math.min(winEnd, explorer.markStart);
      if (bb > ba) {
        c.fillStyle = pal.breakBg;
        c.fillRect(xOf(ba), 0, xOf(bb) - xOf(ba), h);
      }
    }

    // 高分辨率 60 秒波形
    const waveH = h - 18;
    const firstIdx = Math.max(0, Math.floor(winStart * 4));
    const lastIdx = Math.min(allPeaks.length - 1, Math.ceil(winEnd * 4));
    const segOf = (sec: number) => segs.findIndex(s => sec >= s.from && sec <= s.to);

    for (let pi = firstIdx; pi <= lastIdx; pi++) {
      const sec = pi / 4;
      const x = xOf(sec);
      const bh = Math.max(2, Math.min(waveH, Math.sqrt(allPeaks[pi] ?? 0) * waveH * 1.48));
      const si = segOf(sec);
      c.fillStyle = si < 0 ? pal.breakHatch : pal.segs[metas[si].colorSlot % pal.segs.length].bar;
      c.fillRect(x, (waveH - bh) / 2 + 2, Math.max(1.5, w / (span * 4) - 1), bh);
    }

    // 底部 10 秒刻度（留足边距不裁字，并避开播放头与聚焦边界竖线，避免竖线压字）
    const firstTick = Math.ceil(winStart / 10) * 10;
    const playX = playhead >= winStart && playhead <= winEnd ? xOf(playhead) : -999;
    const curEdgeX = (() => {
      if (explorer) return explorer.markStart != null ? xOf(explorer.markStart) : explorer.markEnd != null ? xOf(explorer.markEnd) : -999;
      if (zoomCutIndex !== null && curCuts[zoomCutIndex]) {
        const sec = zoomSplitMode && zoomEdge === 'start' ? curCuts[zoomCutIndex].start : curCuts[zoomCutIndex].end;
        return sec >= winStart && sec <= winEnd ? xOf(sec) : -999;
      }
      return -999;
    })();
    c.font = '10px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    c.textBaseline = 'bottom';
    c.textAlign = 'center';
    for (let t = firstTick; t <= winEnd; t += 10) {
      const tx = xOf(t);
      c.fillStyle = pal.line;
      c.fillRect(tx, h - 14, 1, 4);
      const labelX = Math.max(28, Math.min(w - 28, tx));
      if (Math.abs(labelX - playX) < 24 || Math.abs(labelX - curEdgeX) < 24) continue;
      c.fillStyle = pal.muted;
      c.fillText(shortStamp(t, total), labelX, h - 1);
    }

    const drawEdge = (sec: number, active: boolean, color: string) => {
      if (sec < winStart || sec > winEnd) return;
      const ex = xOf(sec);
      c.fillStyle = color;
      c.fillRect(Math.round(ex) - 1, 0, active ? 2.5 : 1.5, h);
      if (active) {
        c.fillRect(Math.round(ex) - 6, 4, 12, 16);
        c.fillStyle = '#fff';
        c.fillRect(Math.round(ex) - 1, 8, 2, 8);
      }
    };

    if (explorer) {
      if (explorer.markEnd !== null) drawEdge(explorer.markEnd, true, pal.cutLine);
      if (explorer.markStart !== null) drawEdge(explorer.markStart, true, pal.breakBar);
    } else if (zoomCutIndex !== null && curCuts[zoomCutIndex]) {
      const cut = curCuts[zoomCutIndex];
      drawEdge(cut.end, !zoomSplitMode || zoomEdge === 'end', cut.start > cut.end ? pal.breakBar : pal.cutLine);
      if (zoomSplitMode && cut.start > cut.end) drawEdge(cut.start, zoomEdge === 'start', pal.breakBar);
    }

    if (playhead >= winStart && playhead <= winEnd) {
      const px = xOf(playhead);
      c.fillStyle = pal.ink;
      c.fillRect(Math.round(px) - 1, 0, 2, h);
    }
  }

  // ---------- 推荐先听条（点击参考点直接进入局部试听，不必先盲切！） ----------
  function renderHints() {
    const bar = el('hints-bar');
    const list = el('hints');
    list.replaceChildren();

    if (explorer !== null) {
      bar.hidden = true;
      return;
    }

    const curCuts = activeCuts();
    const items: Array<{ at: number; why: string; kind: 'schedule' | 'seam' | 'pause' }> = [];
    if (curCuts.length === 0 && scheduledAnchor !== null && scheduledAnchor > 0 && scheduledAnchor < total) {
      items.push({
        at: scheduledAnchor,
        why: localFiles || (total >= 4500 && dayCourses.length < 2) ? '约 1 小时处找换课' : '按课表估计换课',
        kind: 'schedule',
      });
    }
    for (const h of hints) {
      const alreadyCut = curCuts.some(c => Math.abs(c.end - h.at) <= 1 || Math.abs(c.start - h.at) <= 1);
      if (!alreadyCut) items.push(h);
    }

    const visible = items.slice(0, 3);
    if (!visible.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    el('hints-label').textContent = curCuts.length === 0 ? '推荐先听' : '其他安静处';

    for (const h of visible) {
      const isActive = activeHintAt === h.at;
      const wrap = document.createElement('div');
      wrap.className = `sp-hint-chip${isActive ? ' active' : ''}${h.kind === 'schedule' ? ' primary-hint' : ''}`;

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'sp-hint-main';
      previewBtn.dataset.hintAt = String(h.at);
      previewBtn.dataset.hintRole = 'main';
      previewBtn.disabled = !canMutateCuts() && curCuts.length === 0 && h.kind === 'schedule';
      previewBtn.setAttribute('aria-label', `试听 ${shortStamp(h.at, total)} 前后`);
      previewBtn.innerHTML = `<span class="sp-hint-icon">${ICON.play}</span><b class="num">${shortStamp(h.at, total)}</b><span class="sp-hint-why">${esc(h.why)}</span>`;
      previewBtn.onclick = () => {
        if (curCuts.length === 0 && h.kind === 'schedule') {
          // 课表/1 小时参考点：直接打开可平移 60 秒局部试听，无需先盲切！
          openExplorer(h.at, { kind: 'hint', at: h.at, role: 'main' });
          return;
        }
        const from = Math.max(0, h.at - 4);
        const until = Math.min(total, h.at + 4);
        safelyPlay(from, until, { hintAt: h.at, label: `试听 ${shortStamp(h.at, total)} 前后` });
      };
      wrap.append(previewBtn);

      const cutBtn = document.createElement('button');
      cutBtn.type = 'button';
      cutBtn.className = 'sp-hint-cut';
      cutBtn.dataset.hintAt = String(h.at);
      cutBtn.dataset.hintRole = 'cut';
      cutBtn.disabled = !canMutateCuts();
      cutBtn.textContent = h.kind === 'schedule' && curCuts.length === 0 ? '去这里找' : '切开';
      cutBtn.setAttribute('aria-label', h.kind === 'schedule' && curCuts.length === 0 ? `在 ${shortStamp(h.at, total)} 附近找换课` : `在 ${shortStamp(h.at, total)} 切开`);
      cutBtn.onclick = () => {
        if (h.kind === 'schedule' && curCuts.length === 0) openExplorer(h.at, { kind: 'hint', at: h.at, role: 'cut' });
        else applyInsertCut(h.at);
      };
      wrap.append(cutBtn);

      list.append(wrap);
    }
  }

  // ---------- 切分动作 ----------
  function applyInsertCut(at: number) {
    if (!canMutateCuts()) return;
    const res = insertCut(cuts, at, total);
    if ('error' in res) {
      showToast(res.error, { tone: 'warn' });
      return;
    }
    stop();
    hoverSec = null;
    hoverTip.hidden = true;
    pushHistory(cuts);
    cuts = res.cuts;
    explorer = null;
    autoProposed = false;
    offscreenKey = '';
    setPosition(res.cuts[res.index].end, false);
    persistDraft();
    renderAll();
    previewSkipBreak(cuts[res.index]);
  }

  function removeCutAt(index: number) {
    if (!canMutateCuts() || !cuts[index]) return;
    stop();
    pushHistory(cuts);
    cuts = cuts.filter((_, i) => i !== index);
    autoProposed = false;
    offscreenKey = '';
    persistDraft();
    renderAll();
    showToast('已合并为一节', { actionLabel: '撤销', onAction: performUndo, ms: 6000 });
  }

  // ---------- 渲染分课结果 + 分界条 ----------
  function renderSegments() {
    const container = el('segments');
    const countBadge = el('lesson-count');
    const autoNote = el('auto-note');
    container.replaceChildren();

    const curCuts = activeCuts();
    const segs = lessonRanges(curCuts, total);
    countBadge.textContent = curCuts.length === 0 ? '未切分' : `共 ${segs.length} 节`;
    countBadge.className = `sp-count-badge${curCuts.length > 0 ? ' active' : ''}`;

    if (autoProposed && curCuts.length > 0 && pendingCuts === null) {
      autoNote.hidden = false;
      autoNote.textContent = '已按录音接头自动分好，点分界可听一下确认';
    } else {
      autoNote.hidden = true;
    }

    if (curCuts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'sp-empty-guide';
      empty.textContent = explorer !== null
        ? '在上方局部波形试听并标出「上节结束」和「下节开始」，再点「确认分课」。'
        : hints.length || scheduledAnchor !== null
          ? '点上方「推荐先听」进入局部试听并标出换课处，或在波形上点击后切开。'
          : '点击或拖动上方波形找到换课处，即可切分成多节课。';
      container.append(empty);
      updateFooter();
      return;
    }

    const pal = palette();
    const metas = currentIdentities(segs);

    segs.forEach((seg, i) => {
      const meta = metas[i];
      const style = pal.segs[meta.colorSlot % pal.segs.length];
      const expectedName = expectedFileNameFor(i, meta);
      const isPlayingThis = playing && playingSegment === i;
      const expState = segmentRowStatus(seg.from, seg.to, expectedName);

      const card = document.createElement('div');
      card.className = `sp-lesson-row${isPlayingThis ? ' playing' : ''}`;
      card.style.setProperty('--seg-bar', style.bar);
      card.style.setProperty('--seg-bg', style.bg);
      card.style.setProperty('--seg-fg', style.fg);

      const info = document.createElement('div');
      info.className = 'sp-lesson-info';

      const badge = document.createElement('span');
      badge.className = 'sp-lesson-badge';
      const defaultBadgeText = `第 ${i + 1} 节`;
      badge.textContent = defaultBadgeText;

      const titleBlock = document.createElement('div');
      titleBlock.className = 'sp-lesson-titles';

      if (meta.label !== defaultBadgeText) {
        const nameEl = document.createElement('span');
        nameEl.className = 'sp-lesson-name';
        nameEl.textContent = meta.label;
        titleBlock.append(nameEl);
      }

      const metaSub = document.createElement('span');
      metaSub.className = 'sp-lesson-meta';
      metaSub.innerHTML = `<b class="sp-lesson-dur">${esc(formatDuration(seg.to - seg.from))}</b><span class="sp-lesson-range num">${shortStamp(seg.from, total)} – ${shortStamp(seg.to, total)}</span>`;

      titleBlock.append(metaSub);
      info.append(badge, titleBlock);

      if (expState === 'saved' || expState === 'saved-single') {
        const chip = document.createElement('span');
        const single = expState === 'saved-single';
        chip.className = `sp-exp-pill ${single ? 'saved-single' : 'saved'}`;
        chip.innerHTML = `${ICON.check}<span>${single ? '已单存' : '已保存'}</span>`;
        const actual = single
          ? savedSingle(seg.from, seg.to, expectedName)?.actualFileName
          : existingBatchActualName(expectedName, activeDirId);
        info.append(chip);
        if (actual && actual !== expectedName) {
          const savedName = document.createElement('small');
          savedName.className = 'sp-actual-name';
          savedName.textContent = actual;
          info.append(savedName);
        }
      } else if (expState === 'dirty-overwritten') {
        const chip = document.createElement('span');
        chip.className = 'sp-exp-pill dirty';
        chip.innerHTML = `${ICON.warn}<span>文件被覆盖需重存</span>`;
        info.append(chip);
      } else if (expState === 'dirty-rename') {
        const chip = document.createElement('span');
        chip.className = 'sp-exp-pill dirty';
        chip.innerHTML = `${ICON.warn}<span>编号已变需重存</span>`;
        info.append(chip);
      } else if (expState === 'dirty') {
        const chip = document.createElement('span');
        chip.className = 'sp-exp-pill dirty';
        chip.innerHTML = `${ICON.warn}<span>已改需重存</span>`;
        info.append(chip);
      }

      const acts = document.createElement('div');
      acts.className = 'sp-lesson-acts';

      const listenBtn = document.createElement('button');
      listenBtn.type = 'button';
      listenBtn.className = `ghost sm sp-seg-btn${isPlayingThis ? ' active' : ''}`;
      listenBtn.innerHTML = `${isPlayingThis ? ICON.pause : ICON.play}<span>${isPlayingThis ? '停止' : '试听'}</span>`;
      listenBtn.disabled = isBusy();
      listenBtn.onclick = () => {
        if (isPlayingThis) stop();
        else safelyPlay(seg.from, seg.to, { segment: i, label: `试听「${meta.shortTitle}」` });
      };

      const singleBtn = document.createElement('button');
      singleBtn.type = 'button';
      singleBtn.className = 'ghost sm sp-single-btn';
      singleBtn.title = `单独保存为 ${expectedName}`;
      singleBtn.innerHTML = singleExporting && singleExportingIndex === i
        ? '<span class="spin dark"></span><span>保存中</span>'
        : `${ICON.download}<span>单存</span>`;
      singleBtn.disabled = !canMutateCuts();
      singleBtn.onclick = () => void exportSingle(i, seg.from, seg.to, expectedName);

      acts.append(listenBtn, singleBtn);
      card.append(info, acts);
      container.append(card);

      const cut = curCuts[i];
      if (cut) {
        const hasBreak = cut.start > cut.end;
        const isFocused = zoomCutIndex === i;
        const divider = document.createElement('div');
        divider.className = `sp-cut-divider${hasBreak ? ' has-break' : ''}${isFocused ? ' active-zoom' : ''}`;

        const left = document.createElement('button');
        left.type = 'button';
        left.className = 'sp-cut-summary';
        left.disabled = isBusy();
        left.title = hasBreak ? '试听上节末尾与下节开头（自动跳过课间）' : '试听分界前后 3 秒';
        if (hasBreak) {
          left.innerHTML = `<span class="sp-break-pill">${ICON.breakGap}<span>已去课间 · ${esc(formatDuration(cut.start - cut.end))}</span></span><span class="sp-cut-listen-hint">${ICON.play}听跳过效果</span>`;
        } else {
          left.innerHTML = `<span class="sp-cut-pill">${ICON.scissors}<span>换课分界</span></span><span class="sp-cut-listen-hint">${ICON.play}听分界</span>`;
        }
        left.onclick = () => previewSkipBreak(cut);

        const right = document.createElement('div');
        right.className = 'sp-cut-acts';

        if (!isFocused) {
          const tuneBtn = document.createElement('button');
          tuneBtn.type = 'button';
          tuneBtn.className = 'sp-text-btn primary-text';
          tuneBtn.dataset.cutTune = String(i);
          tuneBtn.textContent = hasBreak ? '精调课间' : '精调';
          tuneBtn.disabled = !canMutateCuts();
          tuneBtn.onclick = () => openZoomForCut(i, 'end', { kind: 'cut-tune', cutIndex: i });
          right.append(tuneBtn);

          const mergeBtn = document.createElement('button');
          mergeBtn.type = 'button';
          mergeBtn.className = 'sp-text-btn';
          mergeBtn.textContent = '合并';
          mergeBtn.disabled = !canMutateCuts();
          mergeBtn.title = '撤销此处切分，合并回一节';
          mergeBtn.onclick = () => removeCutAt(i);
          right.append(mergeBtn);
        }

        divider.append(left, right);
        container.append(divider);
      }
    });

    updateFooter();
  }

  // ---------- 导出：单存 & 固定底栏一键批量保存（复用文件夹 + 防同名误覆盖 + 落盘路径失效追踪） ----------
  async function exportSingle(
    index: number,
    from: number,
    to: number,
    fileName: string,
  ) {
    if (!canMutateCuts()) return;
    if (playTagText) stop();
    singleExporting = true;
    singleExportingIndex = index;
    confirmCloseOpen = false;
    updateHeaderAndSource();
    syncHandles();
    renderHints();
    renderSegments();
    updateTransportUI();
    updateUndoUI();
    updateFooter();
    try {
      const bytes = wavFromTracks(tracks, from, to);
      if (isTauri) {
        const reply = await invoke<ExportReply | null>('export_slice', bytes, {
          headers: {
            'x-review-owner': activeOwner,
            'x-review-part': String(index + 1),
            'x-review-filename': encodeURIComponent(fileName),
          },
        });
        if (reply && dialog.open) {
          const { fileName: savedName, targetKey } = normalizeExportReply(reply, 'single');
          recordSingleExport(from, to, fileName, savedName, targetKey);
          draftSavedText = `已单存 ${savedName}`;
        }
      } else {
        const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        recordSingleExport(from, to, fileName, fileName, `browser-single/${fileName}`);
        draftSavedText = `已开始下载 ${fileName}`;
      }
    } catch (e) {
      showToast('保存失败：' + String(e), { tone: 'warn', ms: 6000 });
    } finally {
      singleExporting = false;
      singleExportingIndex = null;
      if (dialog.open) {
        updateHeaderAndSource();
        syncHandles();
        renderHints();
        renderSegments();
        updateTransportUI();
        updateUndoUI();
      }
    }
  }

  async function exportAll(forcePickDir = false) {
    if (!canStartExport()) return;
    if (playTagText) stop();
    hideToast();
    const snapshotTracks = tracks;
    const snapshotSegs = lessonRanges(cuts, total);
    const snapshotMetas = currentIdentities(snapshotSegs);
    const snapshotExpected = snapshotSegs.map((s, idx) => expectedFileNameFor(s.index, snapshotMetas[idx]));

    batchExporting = true;
    confirmCloseOpen = false;
    updateHeaderAndSource();
    syncHandles();
    renderHints();
    renderSegments();
    updateTransportUI();
    updateUndoUI();
    updateFooter();

    const saveBtn = el<HTMLButtonElement>('save-all-btn');
    const saveLabel = el('save-all-label');
    saveBtn.disabled = true;

    try {
      if (isTauri) {
        const switchingDir = !savedDirName || forcePickDir;
        if (switchingDir) {
          const picked = await invoke<{ name: string; key: string } | string | null>('pick_export_dir');
          if (!picked) return;
          savedDirName = typeof picked === 'string' ? picked : picked.name;
          activeDirId = typeof picked === 'string' ? crypto.randomUUID() : picked.key;
        }

        // 批量保存只认当前目录的批量记录：单存在别处的分段绝不跳过，换目录时整组作为首次保存写入
        const indexed = snapshotSegs.map((seg, idx) => ({ seg, expectedName: snapshotExpected[idx] }));
        const targets = switchingDir
          ? indexed
          : (() => {
              const pending = indexed.filter(item => !isSavedInBatchDir(item.seg.from, item.seg.to, item.expectedName, activeDirId));
              return pending.length > 0 ? pending : indexed;
            })();

        let okCount = 0;
        for (const { seg, expectedName } of targets) {
          if (!dialog.open) return;
          const prevActual = switchingDir ? null : existingBatchActualName(expectedName, activeDirId);
          const targetName = prevActual ?? expectedName;
          const overwrite = prevActual ? '1' : '0';
          saveLabel.textContent = `正在保存 ${okCount + 1}/${targets.length}…`;
          const bytes = wavFromTracks(snapshotTracks, seg.from, seg.to);
          const reply = await invoke<ExportReply>('export_slice_to_dir', bytes, {
            headers: {
              'x-review-owner': activeOwner,
              'x-review-part': String(seg.index + 1),
              'x-review-filename': encodeURIComponent(targetName),
              'x-review-overwrite': overwrite,
            },
          });
          const { fileName: finalName, targetKey } = normalizeExportReply(reply, `dir:${activeDirId}`);
          recordBatchExport(seg.from, seg.to, expectedName, finalName, activeDirId, targetKey);
          okCount++;
        }
        if (dialog.open) {
          draftSavedText = `已保存 ${okCount} 节至「${savedDirName}」`;
        }
      } else {
        if (!activeDirId) activeDirId = 'downloads';
        const indexed = snapshotSegs.map((seg, idx) => ({ seg, expectedName: snapshotExpected[idx] }));
        const pending = indexed.filter(item => !isSavedInBatchDir(item.seg.from, item.seg.to, item.expectedName, activeDirId));
        const targets = pending.length > 0 ? pending : indexed;
        for (let k = 0; k < targets.length; k++) {
          const { seg, expectedName } = targets[k];
          saveLabel.textContent = `正在保存 ${k + 1}/${targets.length}…`;
          const bytes = wavFromTracks(snapshotTracks, seg.from, seg.to);
          const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
          const a = document.createElement('a');
          a.href = url;
          a.download = expectedName;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
          recordBatchExport(seg.from, seg.to, expectedName, expectedName, activeDirId, `browser-dir:${activeDirId}/${expectedName}`);
        }
        draftSavedText = `已开始下载 ${targets.length} 节课音频`;
      }
    } catch (e) {
      showToast('批量保存中断：' + String(e), { tone: 'warn', ms: 6000 });
    } finally {
      batchExporting = false;
      if (dialog.open) {
        updateHeaderAndSource();
        syncHandles();
        renderHints();
        renderSegments();
        updateTransportUI();
        updateUndoUI();
      }
    }
  }

  function updateFooter() {
    const foot = el('sp-foot');
    if (!total) {
      foot.hidden = true;
      return;
    }
    foot.hidden = false;

    const normalActs = el('foot-normal-acts');
    const confirmActs = el('foot-close-confirm');
    normalActs.hidden = confirmCloseOpen;
    confirmActs.hidden = !confirmCloseOpen;

    const curCuts = activeCuts();
    const segs = lessonRanges(curCuts, total);
    const metas = currentIdentities(segs);
    const totalBreak = curCuts.reduce((sum, c) => sum + Math.max(0, c.start - c.end), 0);
    const statusParts: string[] = [];

    if (isInLocalMode()) {
      // 精调/探索时底栏左侧保持留白，避免同屏多处重复状态
    } else if (curCuts.length === 0) {
      statusParts.push('尚未切分');
    } else {
      if (totalBreak > 0) statusParts.push(`已去课间 ${formatDuration(totalBreak)}`);
      if (draftSavedText.startsWith('已保存 ') || draftSavedText.startsWith('已单存 ') || draftSavedText.startsWith('已开始下载 ')) {
        statusParts.push(draftSavedText);
      } else if (savedDirName) {
        statusParts.push(`保存位置：「${savedDirName}」`);
      } else if (draftSavedText && !autoProposed) {
        statusParts.push(draftSavedText);
      }
    }
    el('foot-status').textContent = statusParts.join(' · ');
    const currentNames = new Set(segs.map((seg, index) => expectedFileNameFor(seg.index, metas[index])));
    const currentTargets = new Set(batchExportRecords
      .filter(record => record.dirId === activeDirId && currentNames.has(record.expectedName))
      .map(record => record.targetKey));
    const singleCopies = [...filesWritten.values()].some(file => file.dirId === activeDirId && file.singleAudio);
    const currentAudio = new Set(singleCopies ? segs.map(seg => audioKey(seg.from, seg.to)) : []);
    const oldFiles = [...filesWritten]
      .filter(([key, file]) => file.dirId === activeDirId && !currentTargets.has(key) && !(file.singleAudio && currentAudio.has(file.singleAudio)))
      .map(([, file]) => file.name);
    const oldExports = el<HTMLDetailsElement>('old-exports');
    oldExports.hidden = !isTauri || !savedDirName || isInLocalMode() || !oldFiles.length;
    if (!oldExports.hidden) {
      oldExports.querySelector('summary')!.textContent = `当前文件夹另有 ${oldFiles.length} 个旧版录音`;
      oldExports.querySelector('ul')!.replaceChildren(...oldFiles.map(name => {
        const item = document.createElement('li');
        item.textContent = name;
        return item;
      }));
    }


    // 精调与探索共用同一套目录控件显隐条件
    const showDirControls = isTauri && Boolean(savedDirName) && curCuts.length > 0 && !isInLocalMode();
    el('open-dir-btn').hidden = !showDirControls;
    el('change-dir-btn').hidden = !showDirControls || isBusy();

    const saveBtn = el<HTMLButtonElement>('save-all-btn');
    const saveLabel = el('save-all-label');
    const resaveBtn = el<HTMLButtonElement>('resave-all-btn');
    resaveBtn.hidden = true;

    if (pendingCuts !== null) {
      saveBtn.disabled = true;
      saveBtn.dataset.mode = 'save';
      saveBtn.innerHTML = `${ICON.download}<span id="save-all-label">请先确认精调</span>`;
    } else if (curCuts.length === 0) {
      saveBtn.disabled = true;
      saveBtn.dataset.mode = 'save';
      saveBtn.innerHTML = `${ICON.download}<span id="save-all-label">先切分再保存</span>`;
    } else {
      const hasBatchDir = isTauri ? Boolean(savedDirName) : Boolean(activeDirId);
      const missingBatch = segs.filter((s, idx) => !hasBatchDir || !isSavedInBatchDir(s.from, s.to, expectedFileNameFor(s.index, metas[idx]), activeDirId));
      const toWriteCount = missingBatch.length;
      saveBtn.disabled = isBusy();
      if (toWriteCount === 0) {
        // 当前目录内全部分段均已批量保存：主出口变为清晰的「完成」，「再次保存」降为轻文字链接
        saveBtn.dataset.mode = 'done';
        saveBtn.innerHTML = `${ICON.check}<span id="save-all-label">完成</span>`;
        resaveBtn.hidden = false;
        resaveBtn.disabled = isBusy();
      } else {
        saveBtn.dataset.mode = 'save';
        const dirtyBatchCount = hasBatchDir
          ? missingBatch.filter(s => hasBatchOverlap(s.from, s.to, activeDirId)).length
          : 0;
        const labelText = toWriteCount === segs.length
          ? `保存全部 ${segs.length} 节`
          : dirtyBatchCount === toWriteCount
            ? `重存已改的 ${toWriteCount} 节`
            : `保存待存的 ${toWriteCount} 节`;
        saveBtn.innerHTML = `${ICON.download}<span id="save-all-label">${esc(labelText)}</span>`;
      }
    }
    void saveLabel;
  }

  function requestClose(fromDismissButton = false) {
    if (isBusy()) return;
    if (!fromDismissButton && (zoomCutIndex !== null || explorer !== null)) {
      cancelZoom();
      return;
    }
    const segs = lessonRanges(cuts, total);
    const metas = currentIdentities(segs);
    const hasPendingWork =
      pendingCuts !== null ||
      explorer !== null ||
      (cuts.length > 0 && segs.some((s, idx) => {
        const exp = expectedFileNameFor(s.index, metas[idx]);
        return !isSavedInBatchDir(s.from, s.to, exp) && !savedSingle(s.from, s.to, exp);
      }));
    if (hasPendingWork && !confirmCloseOpen) {
      confirmCloseOpen = true;
      updateFooter();
      el<HTMLButtonElement>('confirm-stay').focus();
      return;
    }
    dialog.close();
  }

  function renderAll() {
    renderRuler();
    syncHandles();
    renderHints();
    renderZoomCard();
    renderSegments();
    updateTransportUI();
    updateUndoUI();
    requestAnimationFrame(() => {
      drawOverview();
      if (zoomCutIndex !== null || explorer !== null) drawZoomCanvas();
    });
  }

  // ---------- 读取音频（增量复用缓存 + 局部容错 + 自动预分） ----------
  async function load(files?: File[], ids = sourceIds, incrementalRetry = false) {
    if (incrementalRetry) {
      if (!canRunRetry()) return;
    } else if (isBusy()) {
      return;
    }
    const generation = ++loadId;
    stop();
    hideToast();
    const buildSpans = (tracksList: Track[], metasList: TrackSourceMeta[]): SourceSpan[] => {
      let accSamples = 0;
      return metasList.map((m, i) => {
        const lenSamples = tracksList[i]?.pcm.length ?? Math.round(m.durationSec * RATE);
        const span = { id: m.sourceKey, start: accSamples / RATE, end: (accSamples + lenSamples) / RATE };
        accSamples += lenSamples;
        return span;
      });
    };
    const oldSpans = incrementalRetry ? buildSpans(tracks, trackMetas) : [];
    const prevCutsSnapshot = incrementalRetry ? cloneCuts(cuts) : [];
    const prevHistorySnapshot = incrementalRetry ? history.map(cloneCuts) : [];
    if (incrementalRetry) {
      retryingPartial = true;
      updateHeaderAndSource();
      syncHandles();
      renderHints();
      renderSegments();
      updateTransportUI();
      updateUndoUI();
      updateFooter();
    }
    if (!incrementalRetry) {
      decodedSourceCache.clear();
      hints = [];
      tracks = [];
      trackMetas = [];
      failedSources = [];
      allPeaks = new Float32Array(0);
      localFiles = files ? [...files] : null;
      lastLoadWasLocal = Boolean(files);
      if (!files) lastRequestedCourseIds = [...ids];
      total = 0;
      cuts = [];
      pendingCuts = null;
      history = [];
      redoStack = [];
      scheduledAnchor = null;
      autoProposed = false;
      zoomCutIndex = null;
      explorer = null;
      batchExportRecords = [];
      singleExportRecords = [];
      everExported = false;
      confirmCloseOpen = false;
      draftKey = '';
      draftSavedText = '';
      offscreenKey = '';

      el('work').hidden = true;
      el('sp-foot').hidden = true;
      el('error-state').hidden = true;
      el('loading-state').hidden = false;
      el('loading-text').textContent = '正在读取原录音…';
      updateHeaderAndSource();
    } else {
      showToast('正在补读失败的课程录音…', { ms: 2500 });
    }

    try {
      const who = isTauri ? await call<string>('review_identity') : 'browser-local';
      if (incrementalRetry && who !== activeOwner) throw new Error('登录已切换，请重新打开原录音');
      const items = files ?? ids;
      if (!items.length) throw new Error('请至少勾选一节课程或导入本机音频。');

      const decoded: Track[] = [];
      const metas: TrackSourceMeta[] = [];
      const failures: FailedSource[] = [];

      for (const [sourceIndex, item] of items.entries()) {
        if (!dialog.open || generation !== loadId) return;
        const isCourseId = typeof item === 'string';
        if (incrementalRetry && decodedSourceCache.has(item)) {
          const cached = decodedSourceCache.get(item)!;
          decoded.push(cached.track);
          metas.push(cached.meta);
          continue;
        }
        const lessonObj = isCourseId ? lessons.find(l => l.id === item) : undefined;
        const name = isCourseId
          ? lessonObj?.title ?? `原课程 ${decoded.length + 1}`
          : item.name.replace(/\.[^.]+$/, '');
        if (!incrementalRetry) {
          el('loading-text').textContent = items.length > 1
            ? `正在读取第 ${decoded.length + failures.length + 1}/${items.length} 段 · ${name}`
            : `正在读取音频 · ${name}`;
        }
        try {
          if (isCourseId && !isTauri) throw new Error('浏览器预览模式请直接导入本机音频文件。');
          const bytes = isCourseId
            ? await call<ArrayBuffer>('review_audio', { lessonId: item })
            : await item.arrayBuffer();
          const tr = await decodeTrack(name, bytes);
          if (!dialog.open || generation !== loadId) return;
          const meta: TrackSourceMeta = {
            sourceKey: isCourseId ? item : `local:${sourceIndex}`,
            lessonId: isCourseId ? item : undefined,
            title: name,
            startClock: lessonObj?.start,
            date: lessonObj?.date ?? lesson.date,
            durationSec: duration(tr),
          };
          decodedSourceCache.set(item, { track: tr, meta });
          decoded.push(tr);
          metas.push(meta);
        } catch (err) {
          failures.push({
            lessonId: isCourseId ? item : undefined,
            title: name,
            reason: String(err instanceof Error ? err.message : err),
          });
        }
      }

      if (!dialog.open || generation !== loadId) return;
      if (!decoded.length) throw new Error(failures[0]?.reason || '无法读取原录音。');

      if (incrementalRetry) {
        retryingPartial = false;
        const newSpans = buildSpans(decoded, metas);
        const sameSources =
          oldSpans.length === newSpans.length &&
          oldSpans.every((s, i) => s.id === newSpans[i].id);
        if (sameSources) {
          // 补读未恢复任何新来源：原样保留分界、历史、重做栈和全部保存记录！
          failedSources = failures;
          updateHeaderAndSource();
          renderAll();
          showToast('仍未能读取失败的课程录音，原有分界和保存记录已保留', { tone: 'warn' });
          return;
        }
      }

      if (activeOwner && activeOwner !== who) {
        filesWritten.clear();
        activeDirId = '';
        savedDirName = '';
      }
      activeOwner = who;
      tracks = decoded;
      trackMetas = metas;
      failedSources = failures;
      allPeaks = concatPeaks(decoded);
      total = tracks.reduce((n, t) => n + t.pcm.length, 0) / RATE;
      draftKey = ['classroom-split-v1', who, ...tracks.map(t => t.hash)].join('/');
      hints = suggestions(tracks);
      offscreenKey = '';

      if (tracks.length === 1) {
        const schedDur = !localFiles && lesson.endAt > lesson.startAt
          ? Math.round((lesson.endAt - lesson.startAt) / 1000)
          : 0;
        if (schedDur >= 300 && total > schedDur + 180) {
          scheduledAnchor = schedDur;
        } else if (total >= 4500) {
          scheduledAnchor = 3600;
        }
      } else {
        scheduledAnchor = null;
      }

      if (incrementalRetry) {
        const newSpans = buildSpans(decoded, metas);
        const migrated = migrateCutsBySource(prevCutsSnapshot, oldSpans, newSpans, total);
        if (migrated.length > 0) {
          cuts = migrated;
          history = prevHistorySnapshot
            .map(h => migrateCutsBySource(h, oldSpans, newSpans, total))
            .filter(h => h.length > 0);
          redoStack = [];
          batchExportRecords = [];
          singleExportRecords = [];
          everExported = false;
          persistDraft('已补齐录音，请复核分界');
        } else if (tracks.length > 1) {
          const seams = trackSeams(tracks);
          const proposed = seams.map(at => ({ end: at, start: at }));
          cuts = validCuts(proposed, total) ? proposed : [];
          redoStack = [];
          batchExportRecords = [];
          singleExportRecords = [];
          everExported = false;
          persistDraft('已补齐全部录音');
        }
        showToast(failures.length === 0 ? '已补齐全部录音，原有分界已自动对齐' : '已补回部分录音，仍有课程未读取成功', {
          tone: failures.length === 0 ? 'info' : 'warn',
        });
      } else {
        let restored = false;
        try {
          const saved = JSON.parse(localStorage.getItem(draftKey) ?? 'null');
          if (Array.isArray(saved) && validCuts(saved, total)) {
            cuts = saved;
            restored = true;
            draftSavedText = '已恢复上次草稿';
          }
        } catch {}

        if (!restored && tracks.length > 1) {
          const seams = trackSeams(tracks);
          if (seams.length > 0) {
            const proposed = seams.map(at => ({ end: at, start: at }));
            if (validCuts(proposed, total)) {
              cuts = proposed;
              autoProposed = true;
              draftSavedText = '已按录音接头预分';
            }
          }
        }
      }

      el('loading-state').hidden = true;
      el('work').hidden = false;
      setSourceDrawer(false);
      updateHeaderAndSource();

      playhead = 0;
      renderAll();
    } catch (e) {
      retryingPartial = false;
      if (!dialog.open || generation !== loadId) return;
      if (incrementalRetry) {
        // 增量补读在鉴权/网络等阶段抛错：保留当前工作区、分界和保存记录，并立即解除全部控件锁！
        updateHeaderAndSource();
        syncHandles();
        renderHints();
        renderSegments();
        updateTransportUI();
        updateUndoUI();
        updateFooter();
        showToast('补读失败：' + String(e instanceof Error ? e.message : e) + '，原有分界和保存记录已保留', {
          tone: 'warn',
          ms: 6000,
        });
        return;
      }
      el('loading-state').hidden = true;
      el('error-state').hidden = false;
      el('error-text').textContent = String(e instanceof Error ? e.message : e);
      el('retry-load').textContent = lastLoadWasLocal ? '重新选择本机音频' : '重试读取';
      updateHeaderAndSource();
    }
  }

  // ---------- 顶层事件绑定 ----------
  el('src-toggle').onclick = () => setSourceDrawer(!sourceOpen);

  el('reload').onclick = () => {
    const checked = Array.from(courseList.querySelectorAll<HTMLInputElement>('input:checked'), i => i.value);
    void load(undefined, checked);
  };

  el('retry-load').onclick = () => {
    if (lastLoadWasLocal) {
      fileInput.click();
      return;
    }
    const checked = Array.from(courseList.querySelectorAll<HTMLInputElement>('input:checked'), i => i.value);
    void load(undefined, checked.length ? checked : sourceIds);
  };

  el('pick-local-fallback').onclick = () => fileInput.click();

  fileInput.onchange = () => {
    const selected = Array.from(fileInput.files ?? []);
    if (selected.length) void load(selected);
    fileInput.value = '';
  };

  el('play').onclick = () => {
    if (playing) stop();
    else safelyPlay(playhead >= total - 0.05 ? 0 : playhead, total);
  };

  el('explore-btn').onclick = () => {
    const target = playhead > 1 && playhead < total - 1 ? playhead : scheduledAnchor ?? Math.floor(total / 2);
    openExplorer(target, { kind: 'id', id: 'explore-btn' });
  };

  // 变速时精确延续当前未播完的片段队列（绝不把已跳过的课间重新播回来！）
  el('rate').onclick = () => {
    rate = SPEEDS[(SPEEDS.indexOf(rate) + 1) % SPEEDS.length];
    if (playing && playQueue.length) {
      const curSlice = playQueue[activeSliceIdx];
      const remaining: PlaySlice[] = [];
      if (curSlice && curSlice.to > playhead + 0.02) {
        remaining.push({ from: playhead, to: curSlice.to });
      }
      remaining.push(...playQueue.slice(activeSliceIdx + 1));
      if (remaining.length) {
        void playSlices(remaining, {
          segment: playingSegment ?? undefined,
          hintAt: activeHintAt ?? undefined,
          label: playTagText || undefined,
        });
      }
    } else {
      updateTransportUI();
    }
  };

  el('undo-btn').onclick = performUndo;
  el('save-all-btn').onclick = () => {
    if (el('save-all-btn').dataset.mode === 'done') dialog.close();
    else void exportAll(false);
  };
  el('resave-all-btn').onclick = () => void exportAll(false);
  el('change-dir-btn').onclick = () => void exportAll(true);
  el('open-dir-btn').onclick = () => void invoke('open_export_dir').catch(e => showToast('无法打开文件夹：' + String(e), { tone: 'warn' }));

  el('confirm-stay').onclick = () => {
    confirmCloseOpen = false;
    updateFooter();
  };
  el('confirm-leave').onclick = () => dialog.close();

  const timeFromOverview = (clientX: number) => {
    const rect = waveWrap.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * total;
  };

  waveWrap.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !total || draggingHandle) return;
    if ((e.target as HTMLElement).closest('.sp-handle')) return;
    waveWrap.setPointerCapture(e.pointerId);
    stop();
    scrubbing = true;
    const sec = timeFromOverview(e.clientX);
    if (explorer) {
      explorer.center = sec;
      setPosition(sec, false);
      syncExplorerInPlace();
    } else {
      setPosition(sec);
    }
  });

  waveWrap.addEventListener('pointermove', e => {
    if (!total || draggingHandle) return;
    const sec = timeFromOverview(e.clientX);
    if (scrubbing) {
      if (explorer) {
        explorer.center = sec;
        setPosition(sec, false);
        syncExplorerInPlace();
      } else {
        setPosition(sec);
      }
    }
    hoverSec = sec;
    hoverTip.textContent = shortStamp(sec, total);
    hoverTip.style.left = `${(sec / total) * 100}%`;
    hoverTip.hidden = false;
    drawOverview();
  });

  waveWrap.addEventListener('pointerleave', () => {
    if (!draggingHandle) {
      hoverSec = null;
      hoverTip.hidden = true;
      drawOverview();
    }
  });

  const endScrub = () => { scrubbing = false; };
  waveWrap.addEventListener('pointerup', endScrub);
  waveWrap.addEventListener('pointercancel', endScrub);

  waveWrap.addEventListener('dblclick', e => {
    if ((e.target as HTMLElement).closest('.sp-handle') || !total || !canMutateCuts()) return;
    const sec = Math.floor(timeFromOverview(e.clientX));
    if (sec >= 1 && sec <= maxCutSecond(total)) applyInsertCut(sec);
  });

  // 键盘快捷键与 Esc 保护（Esc 先退一层精调/探索，右上角 × 直接走带确认的关闭流程）
  dialog.addEventListener('cancel', e => {
    e.preventDefault();
    requestClose(false);
  });

  dialog.addEventListener('keydown', e => {
    const t = e.target as HTMLElement;
    const isField = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA';
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !isField) {
      e.preventDefault();
      if (e.shiftKey) performRedo();
      else performUndo();
      return;
    }
    if (isField) return;
    if (e.key === ' ' && t.tagName !== 'BUTTON') {
      e.preventDefault();
      if (playing) stop();
      else safelyPlay(playhead >= total - 0.05 ? 0 : playhead, total);
    } else if (t === waveWrap && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const delta = (e.shiftKey ? 1 : 5) * (e.key === 'ArrowRight' ? 1 : -1);
      if (explorer) {
        const nextSec = Math.max(0, Math.min(total, playhead + delta));
        explorer.center = nextSec;
        setPosition(nextSec, false);
        syncExplorerInPlace();
      } else {
        setPosition(playhead + delta);
      }
    } else if (t === waveWrap && (e.key === 'c' || e.key === 'C') && canMutateCuts()) {
      e.preventDefault();
      const sec = Math.floor(playhead);
      if (sec >= 1 && sec <= maxCutSecond(total)) applyInsertCut(sec);
    }
  });

  const onResize = () => {
    offscreenKey = '';
    drawOverview();
    syncHandles();
    if (zoomCutIndex !== null || explorer !== null) drawZoomCanvas();
  };
  window.addEventListener('resize', onResize);

  el('dismiss').onclick = () => requestClose(true);

  dialog.onclose = () => {
    ++loadId;
    clearTimeout(toastTimer);
    window.removeEventListener('resize', onResize);
    stop();
    void context?.close();
    tracks = [];
    allPeaks = new Float32Array(0);
    decodedSourceCache.clear();
    localFiles = null;
    dialog.remove();
  };

  void load();
}
