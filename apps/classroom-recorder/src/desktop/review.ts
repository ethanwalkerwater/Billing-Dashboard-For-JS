import { invoke } from '@tauri-apps/api/core';
import { call, isTauri, type Lesson } from './bridge';
import { esc } from './format';
import {
  RATE,
  decodeTrack,
  duration,
  formatDuration,
  insertCut,
  lessonRanges,
  maxCutSecond,
  parseStamp,
  samples,
  stamp,
  suggestions,
  updateCut,
  validCuts,
  wav,
  type Cut,
  type Track,
} from './review-audio';

const SPEEDS = [1, 1.5, 2] as const;

const ICON = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>',
  scissors: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  breakGap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="6" y1="4" x2="6" y2="20"/><line x1="18" y1="4" x2="18" y2="20"/><path d="M10 12h4"/></svg>',
  merge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>',
};

// 色弱友好段落色板（蓝 / 靛青 / 蓝灰交替，不用红绿；自动适配浅色/深色）
const SEG_STYLES_LIGHT = [
  { fill: 'rgba(47, 107, 255, 0.08)', bar: '#2f6bff', text: '#1d4ed8', badgeBg: '#e8efff', badgeFg: '#1d4ed8' },
  { fill: 'rgba(71, 85, 105, 0.08)', bar: '#475569', text: '#334155', badgeBg: '#eef2f6', badgeFg: '#334155' },
  { fill: 'rgba(3, 105, 161, 0.08)', bar: '#0284c7', text: '#0369a1', badgeBg: '#e0f2fe', badgeFg: '#0369a1' },
];
const SEG_STYLES_DARK = [
  { fill: 'rgba(107, 149, 255, 0.14)', bar: '#6b95ff', text: '#93b4ff', badgeBg: '#1b2540', badgeFg: '#93b4ff' },
  { fill: 'rgba(148, 163, 184, 0.12)', bar: '#94a3b8', text: '#cbd5e1', badgeBg: '#232934', badgeFg: '#cbd5e1' },
  { fill: 'rgba(56, 189, 248, 0.14)', bar: '#38bdf8', text: '#7dd3fc', badgeBg: '#132a3a', badgeFg: '#7dd3fc' },
];
function segStyle(idx: number) {
  const theme = document.documentElement.dataset.theme;
  const dark = theme === 'dark' || (theme !== 'light' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const palette = dark ? SEG_STYLES_DARK : SEG_STYLES_LIGHT;
  return palette[idx % palette.length];
}

type DragHandle = { cutIndex: number; edge: 'both' | 'end' | 'start'; moved: boolean };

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
          <span class="sp-sub">${esc(lesson.title)} · ${esc(lesson.date)}</span>
        </div>
        <div class="sp-head-acts">
          <button type="button" class="ghost sm sp-src-btn" id="src-toggle" aria-expanded="false">
            <span id="src-btn-label">音频来源</span>
            <span class="sp-chev">${ICON.chevron}</span>
          </button>
          <button type="button" class="iconbtn sp-close" id="dismiss" aria-label="关闭">${ICON.close}</button>
        </div>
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
          <section class="sp-player-card" aria-label="原录音时间轴">
            <div class="sp-wave-wrap" id="wave-wrap" role="slider" tabindex="0" aria-label="录音时间轴" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">
              <canvas id="wave-canvas"></canvas>
            </div>

            <div class="sp-transport">
              <div class="sp-transport-left">
                <button type="button" class="pl-play sp-play-btn" id="play" aria-label="播放">${ICON.play}</button>
                <div class="sp-nudges">
                  <button type="button" class="ghost xs num" id="back5" title="后退 5 秒">-5s</button>
                  <button type="button" class="ghost xs num" id="fwd5" title="前进 5 秒">+5s</button>
                </div>
                <span class="sp-clock num"><b id="clock-now">00:00:00</b><span class="sp-clock-sep">/</span><span id="clock-total">00:00:00</span></span>
                <button type="button" class="pl-rate num" id="rate" aria-label="播放速度 1 倍">1x</button>
                <span class="sp-play-tag" id="play-tag" hidden></span>
              </div>
              <button type="button" class="primary sm sp-cut-btn" id="cut-now">${ICON.scissors}<span>在此切开</span></button>
            </div>

            <div class="sp-hints-bar" id="hints-bar" hidden>
              <span class="sp-hints-label">疑似换课</span>
              <div class="sp-hints-list" id="hints"></div>
            </div>
          </section>

          <div class="sp-notice" id="notice" role="status" hidden></div>

          <section class="sp-results-section" aria-label="分课结果">
            <div class="sp-results-head">
              <div class="sp-results-title">
                <h3>分课结果</h3>
                <span class="sp-count-badge" id="lesson-count"></span>
              </div>
              <span class="sp-draft-status" id="draft-status" role="status"></span>
            </div>
            <div class="sp-segments" id="segments"></div>
          </section>
        </div>
      </div>
    </div>
  `;

  document.body.append(dialog);
  dialog.showModal();

  const el = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#' + id)!;
  const fileInput = dialog.querySelector<HTMLInputElement>('[type=file]')!;
  const waveWrap = el('wave-wrap');
  const canvas = el<HTMLCanvasElement>('wave-canvas');

  // 组装当天可选课程
  const sourceIds = lesson.kind === 'merged' ? [...new Set(lesson.sources ?? [])] : [lesson.id];
  const optionIds = new Set([
    ...sourceIds,
    ...lessons
      .filter(l => l.date === lesson.date && l.kind !== 'meeting' && l.kind !== 'merged' && ['done', 'failed', 'processing'].includes(l.status))
      .map(l => l.id),
  ]);
  const sortedOptionIds = [...optionIds].sort(
    (a, b) => (lessons.find(l => l.id === a)?.startAt ?? 0) - (lessons.find(l => l.id === b)?.startAt ?? 0),
  );
  const courseList = el('course-list');
  for (const id of sortedOptionIds) {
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
  el('course-section').hidden = sortedOptionIds.length === 0;

  // 状态
  let tracks: Track[] = [];
  let localFiles: File[] | null = null;
  let total = 0;
  let cuts: Cut[] = [];
  let hints: ReturnType<typeof suggestions> = [];
  let draftKey = '';
  let activeOwner = '';
  let loadId = 0;
  let playbackId = 0;
  let playhead = 0;
  let playUntil = 0;
  let rate: (typeof SPEEDS)[number] = 1;
  let playing = false;
  let playingSegment: number | null = null;
  let activeHintAt: number | null = null;
  let playTagText = '';
  let editingCut: number | null = null;
  let editingDraft: { index: number; endText: string; startText: string; error: string } | null = null;
  let exportedParts = new Set<number>();
  let noticeTimer = 0;
  let sourceOpen = false;
  let dragHandle: DragHandle | null = null;
  let scrubbing = false;
  let context: AudioContext | undefined;
  let node: AudioBufferSourceNode | undefined;
  let anim = 0;

  // 辅助 UI 更新
  function setSourceDrawer(open: boolean) {
    sourceOpen = open;
    el('src-drawer').hidden = !open;
    el('src-toggle').setAttribute('aria-expanded', String(open));
    el('src-toggle').classList.toggle('open', open);
  }

  function setDraftStatus(tone: 'neutral' | 'ok' | 'warn', text: string) {
    const node = el('draft-status');
    node.className = `sp-draft-status ${tone}`;
    node.innerHTML = text ? `${tone === 'ok' ? ICON.check : tone === 'warn' ? ICON.warn : ''}<span>${esc(text)}</span>` : '';
  }

  function showNotice(text: string, tone: 'info' | 'warn' = 'warn', autoHideMs = 4000) {
    clearTimeout(noticeTimer);
    const box = el('notice');
    if (!text) {
      box.hidden = true;
      return;
    }
    box.className = `sp-notice ${tone}`;
    box.innerHTML = `${tone === 'warn' ? ICON.warn : ICON.check}<span>${esc(text)}</span>`;
    box.hidden = false;
    if (autoHideMs > 0) {
      noticeTimer = window.setTimeout(() => {
        if (dialog.open) box.hidden = true;
      }, autoHideMs);
    }
  }

  function persistDraft(customText?: string) {
    if (!draftKey) return;
    try {
      if (cuts.length === 0) {
        localStorage.removeItem(draftKey);
        setDraftStatus('neutral', '');
      } else if (validCuts(cuts, total)) {
        localStorage.setItem(draftKey, JSON.stringify(cuts));
        setDraftStatus('ok', customText ?? '已自动保存草稿');
      }
    } catch {
      setDraftStatus('warn', '草稿保存失败');
      showNotice('本机草稿写入失败，请检查磁盘空间后重试。', 'warn', 6000);
    }
  }

  function updateSourceSummary() {
    const btnLabel = el('src-btn-label');
    if (!tracks.length) {
      btnLabel.textContent = '音频来源';
    } else if (tracks.length === 1) {
      btnLabel.textContent = localFiles ? '本机音频' : '音频来源';
    } else {
      btnLabel.textContent = `${localFiles ? '本机音频' : '音频来源'} · ${tracks.length} 段`;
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
            up.onclick = () => {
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
            down.onclick = () => {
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
  }

  function updateTransportUI() {
    const playBtn = el('play');
    playBtn.innerHTML = playing ? ICON.pause : ICON.play;
    playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
    el('clock-now').textContent = stamp(playhead);
    el('clock-total').textContent = stamp(total);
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

    const sec = Math.round(playhead);
    const maxSec = maxCutSecond(total);
    const inExisting = cuts.some(c => sec >= c.end && sec <= c.start);
    const cutBtn = el<HTMLButtonElement>('cut-now');
    cutBtn.disabled = !total || sec < 1 || sec > maxSec || inExisting;
    cutBtn.title = !total
      ? ''
      : sec < 1 || sec > maxSec
        ? '先拖动时间轴到换课位置，再点击切开'
        : inExisting
          ? '当前位置已有分界或课间'
          : `在 ${stamp(sec)} 处切开`;

    waveWrap.setAttribute('aria-valuemax', String(Math.round(total)));
    waveWrap.setAttribute('aria-valuenow', String(Math.round(playhead)));
    waveWrap.setAttribute('aria-valuetext', `${stamp(playhead)} / ${stamp(total)}`);
  }

  function setPosition(at: number) {
    playhead = Math.max(0, Math.min(total, at));
    updateTransportUI();
    drawTimeline();
  }

  function stop(clearPreview = true) {
    playbackId++;
    playing = false;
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
    drawTimeline();
  }

  async function play(from: number, until = total, opts?: { segment?: number; hintAt?: number; label?: string }) {
    stop(false);
    const startAt = Math.max(0, Math.min(total, from));
    const endAt = Math.max(startAt, Math.min(total, until));
    if (endAt <= startAt) return;
    const playback = playbackId;
    context ??= new AudioContext();
    await context.resume();
    if (!dialog.open || playback !== playbackId) return;

    playing = true;
    playUntil = endAt;
    playingSegment = opts?.segment ?? null;
    activeHintAt = opts?.hintAt ?? null;
    playTagText = opts?.label ?? '';
    setPosition(startAt);
    renderHints();
    renderSegments();

    function chunk(at: number) {
      if (!playing || !context || playback !== playbackId) return;
      const next = Math.min(at + 15, endAt);
      const pcm = samples(tracks, at, next);
      if (!pcm.length) {
        stop();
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
        setPosition(Math.min(next, at + (context.currentTime - began) * rate));
        anim = requestAnimationFrame(update);
      };
      node.onended = () => {
        cancelAnimationFrame(anim);
        node?.disconnect();
        node = undefined;
        if (playback !== playbackId) return;
        setPosition(next);
        if (next < endAt) chunk(next);
        else stop();
      };
      node.start();
      update();
    }
    chunk(startAt);
  }

  const safelyPlay = (from: number, until = total, opts?: { segment?: number; hintAt?: number; label?: string }) => {
    void play(from, until, opts).catch(e => {
      stop();
      showNotice('无法播放音频：' + String(e), 'warn');
    });
  };

  // ---------- 时间轴绘制 ----------
  const HEADER_H = 24;

  function drawTimeline() {
    const w = waveWrap.clientWidth;
    const h = waveWrap.clientHeight;
    if (!w || !h || !total) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const c = canvas.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);

    const cs = getComputedStyle(dialog);
    const accent = cs.getPropertyValue('--accent').trim() || '#2f6bff';
    const ink = cs.getPropertyValue('--text').trim() || '#16181d';
    const lineColor = cs.getPropertyValue('--line').trim() || '#e3e6eb';
    const warnColor = cs.getPropertyValue('--warn').trim() || '#b7791f';
    const waveOff = cs.getPropertyValue('--sp-wave-off').trim() || '#cbd5e1';
    const xOf = (sec: number) => (sec / total) * w;

    const segs = lessonRanges(cuts, total);

    // 1. 段落背景 + 顶部标签带
    segs.forEach((seg, idx) => {
      const style = segStyle(idx);
      const x1 = xOf(seg.from);
      const x2 = xOf(seg.to);
      const sw = Math.max(0, x2 - x1);

      // 段落背景
      c.fillStyle = style.fill;
      c.fillRect(x1, 0, sw, h);

      // 顶部色条
      c.fillStyle = style.bar;
      c.fillRect(x1, 0, sw, 2.5);

      // 顶部标签
      if (sw >= 38) {
        c.fillStyle = style.text;
        c.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        c.textAlign = 'left';
        c.textBaseline = 'middle';
        const label = cuts.length === 0 ? '整段录音' : `第 ${idx + 1} 节`;
        c.fillText(label, x1 + 8, HEADER_H / 2 + 1);
      }

      // 课间排除区（斜纹 + 琥珀底，色弱可读）
      if (seg.breakAfter) {
        const bx1 = xOf(seg.breakAfter.from);
        const bx2 = xOf(seg.breakAfter.to);
        const bw = Math.max(1, bx2 - bx1);
        c.save();
        c.beginPath();
        c.rect(bx1, 0, bw, h);
        c.clip();
        c.fillStyle = 'rgba(183, 121, 31, 0.13)';
        c.fillRect(bx1, 0, bw, h);
        c.strokeStyle = 'rgba(183, 121, 31, 0.28)';
        c.lineWidth = 1;
        for (let sx = bx1 - h; sx < bx2 + h; sx += 8) {
          c.beginPath();
          c.moveTo(sx, h);
          c.lineTo(sx + h, 0);
          c.stroke();
        }
        c.restore();

        c.fillStyle = warnColor;
        c.fillRect(bx1, 0, bw, 2.5);
        if (bw >= 30) {
          c.fillStyle = warnColor;
          c.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
          c.textAlign = 'center';
          c.textBaseline = 'middle';
          c.fillText('课间', bx1 + bw / 2, HEADER_H / 2 + 1);
        }
      }
    });

    // 顶部分割细线
    c.fillStyle = lineColor;
    c.fillRect(0, HEADER_H, w, 1);

    // 2. 波形柱（高密度平均电平，类似 player.ts）
    const allPeaks: number[] = [];
    for (const t of tracks) {
      for (let i = 0; i < t.peaks.length; i++) allPeaks.push(t.peaks[i]);
    }
    const waveTop = HEADER_H + 6;
    const waveH = h - waveTop - 10;
    const step = 3;
    const barW = 2;
    const count = Math.max(1, Math.floor(w / step));
    const isExcluded = (sec: number) => cuts.some(cut => cut.start > cut.end && sec >= cut.end && sec <= cut.start);

    for (let i = 0; i < count; i++) {
      const tMid = ((i + 0.5) / count) * total;
      const a = Math.floor((i / count) * allPeaks.length);
      const b = Math.max(a + 1, Math.floor(((i + 1) / count) * allPeaks.length));
      let sum = 0;
      for (let k = a; k < b; k++) sum += allPeaks[k] ?? 0;
      const rms = sum / (b - a);
      const bh = Math.max(2, Math.min(waveH, Math.sqrt(rms) * waveH * 1.45));
      const excluded = isExcluded(tMid);
      if (excluded) {
        c.fillStyle = 'rgba(183, 121, 31, 0.35)';
      } else if (tMid <= playhead) {
        c.fillStyle = accent;
      } else {
        c.fillStyle = waveOff;
      }
      c.fillRect(i * step, waveTop + (waveH - bh) / 2, barW, bh);
    }

    // 3. 疑似换课底部小三角标记
    for (const hint of hints) {
      const hx = xOf(hint.at);
      const active = activeHintAt === hint.at;
      c.fillStyle = active ? accent : warnColor;
      c.beginPath();
      c.moveTo(hx, h - 8);
      c.lineTo(hx - 4, h - 1);
      c.lineTo(hx + 4, h - 1);
      c.closePath();
      c.fill();
    }

    // 4. 切分线与可拖拽手柄
    const drawHandle = (x: number, color: string, isBreakEdge: boolean) => {
      c.fillStyle = color;
      c.fillRect(Math.round(x) - 1, 0, 2, h);
      // 顶部抓手胶囊
      const pw = isBreakEdge ? 8 : 10;
      const ph = 14;
      const py = 5;
      c.fillStyle = color;
      c.fillRect(Math.round(x - pw / 2), py, pw, ph);
      // 抓手细纹
      c.fillStyle = '#fff';
      c.fillRect(Math.round(x) - 1, py + 3, 2, ph - 6);
    };

    cuts.forEach(cut => {
      if (cut.end === cut.start) {
        drawHandle(xOf(cut.end), '#1d4ed8', false);
      } else {
        drawHandle(xOf(cut.end), warnColor, true);
        drawHandle(xOf(cut.start), warnColor, true);
      }
    });

    // 5. 播放指针
    const px = xOf(playhead);
    c.fillStyle = ink;
    c.fillRect(Math.round(px) - 1, 0, 2, h);
    c.beginPath();
    c.moveTo(px - 4.5, 0);
    c.lineTo(px + 4.5, 0);
    c.lineTo(px, 6);
    c.closePath();
    c.fill();
  }

  function hitTestHandle(clientX: number): DragHandle | null {
    if (!total || !cuts.length) return null;
    const rect = waveWrap.getBoundingClientRect();
    const x = clientX - rect.left;
    const w = rect.width;
    let best: { dist: number; handle: DragHandle } | null = null;
    cuts.forEach((cut, idx) => {
      const check = (sec: number, edge: 'both' | 'end' | 'start') => {
        const dist = Math.abs((sec / total) * w - x);
        if (dist <= 9 && (!best || dist < best.dist)) {
          best = { dist, handle: { cutIndex: idx, edge, moved: false } };
        }
      };
      if (cut.end === cut.start) {
        check(cut.end, 'both');
      } else {
        check(cut.end, 'end');
        check(cut.start, 'start');
      }
    });
    return best ? (best as { handle: DragHandle }).handle : null;
  }

  function timeFromPointer(clientX: number) {
    const rect = waveWrap.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * total;
  }

  // ---------- 渲染疑似换课 ----------
  function renderHints() {
    const bar = el('hints-bar');
    const list = el('hints');
    list.replaceChildren();
    if (!hints.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    for (const h of hints) {
      const alreadyCut = cuts.some(c => Math.abs(c.end - h.at) <= 1 || Math.abs(c.start - h.at) <= 1);
      const isActive = activeHintAt === h.at;

      const wrap = document.createElement('div');
      wrap.className = `sp-hint-chip${isActive ? ' active' : ''}${alreadyCut ? ' done' : ''}`;

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'sp-hint-main';
      previewBtn.setAttribute('aria-label', `试听 ${stamp(h.at)} 前后`);
      previewBtn.innerHTML = `<span class="sp-hint-icon">${alreadyCut ? ICON.check : ICON.play}</span><b class="num">${stamp(h.at)}</b><span class="sp-hint-why">${esc(h.why)}</span>`;
      previewBtn.onclick = () => {
        const from = Math.max(0, h.at - 5);
        const until = Math.min(total, h.at + 5);
        safelyPlay(from, until, { hintAt: h.at, label: `试听 ${stamp(h.at)} 前后` });
      };
      wrap.append(previewBtn);

      if (!alreadyCut) {
        const cutBtn = document.createElement('button');
        cutBtn.type = 'button';
        cutBtn.className = 'sp-hint-cut';
        cutBtn.textContent = '切开';
        cutBtn.setAttribute('aria-label', `在 ${stamp(h.at)} 切开`);
        cutBtn.onclick = () => {
          applyInsertCut(h.at);
        };
        wrap.append(cutBtn);
      }
      list.append(wrap);
    }
  }

  // ---------- 切分操作 ----------
  function applyInsertCut(at: number) {
    const res = insertCut(cuts, at, total);
    if ('error' in res) {
      showNotice(res.error, 'warn');
      return;
    }
    stop();
    cuts = res.cuts;
    editingCut = null;
    editingDraft = null;
    exportedParts.clear();
    setPosition(res.cuts[res.index].end);
    persistDraft();
    showNotice('', 'info');
    renderHints();
    renderSegments();
    drawTimeline();
  }

  function openCutEditor(index: number) {
    const cut = cuts[index];
    if (!cut) return;
    editingCut = index;
    editingDraft = {
      index,
      endText: stamp(cut.end),
      startText: stamp(cut.start),
      error: '',
    };
    renderSegments();
  }

  function closeCutEditor() {
    editingCut = null;
    editingDraft = null;
    renderSegments();
  }

  function commitCutEdit(index: number, endText: string, startText: string, collapseOnSuccess = false) {
    const end = parseStamp(endText);
    const start = parseStamp(startText);
    if (Number.isNaN(end) || Number.isNaN(start)) {
      editingDraft = { index, endText, startText, error: '请按 00:00:00 格式填写时间（如 00:45:00）。' };
      renderSegments();
      return false;
    }
    const res = updateCut(cuts, index, { end, start }, total);
    if ('error' in res) {
      editingDraft = { index, endText, startText, error: res.error };
      renderSegments();
      return false;
    }
    cuts = res.cuts;
    exportedParts.clear();
    if (collapseOnSuccess) {
      editingCut = null;
      editingDraft = null;
    } else {
      editingDraft = { index, endText: stamp(end), startText: stamp(start), error: '' };
    }
    persistDraft();
    renderHints();
    renderSegments();
    drawTimeline();
    return true;
  }

  function removeCutAt(index: number) {
    stop();
    cuts = cuts.filter((_, i) => i !== index);
    if (editingCut === index) {
      editingCut = null;
      editingDraft = null;
    } else if (editingCut !== null && editingCut > index) {
      editingCut--;
      if (editingDraft) editingDraft.index = editingCut;
    }
    exportedParts.clear();
    persistDraft();
    renderHints();
    renderSegments();
    drawTimeline();
  }

  function clearBreakAt(index: number) {
    const cut = cuts[index];
    if (!cut) return;
    const mid = cut.end;
    const res = updateCut(cuts, index, { end: mid, start: mid }, total);
    if ('error' in res) {
      showNotice(res.error, 'warn');
      return;
    }
    cuts = res.cuts;
    exportedParts.clear();
    if (editingCut === index) {
      editingCut = null;
      editingDraft = null;
    }
    persistDraft();
    renderHints();
    renderSegments();
    drawTimeline();
  }

  // ---------- 渲染分课结果 + 分界条 ----------
  function renderSegments() {
    const container = el('segments');
    const countBadge = el('lesson-count');
    container.replaceChildren();

    const segs = lessonRanges(cuts, total);
    countBadge.textContent = cuts.length === 0 ? '未切分' : `共 ${segs.length} 节`;
    countBadge.className = `sp-count-badge${cuts.length > 0 ? ' active' : ''}`;

    segs.forEach((seg, i) => {
      const style = segStyle(i);
      const isPlayingThis = playing && playingSegment === i;
      const isExported = exportedParts.has(i);

      // 课程卡片行
      const card = document.createElement('div');
      card.className = `sp-lesson-row${isPlayingThis ? ' playing' : ''}`;
      card.style.setProperty('--seg-bar', style.bar);
      card.style.setProperty('--seg-bg', style.badgeBg);
      card.style.setProperty('--seg-fg', style.badgeFg);

      const info = document.createElement('div');
      info.className = 'sp-lesson-info';

      const badge = document.createElement('span');
      badge.className = 'sp-lesson-badge';
      badge.textContent = cuts.length === 0 ? '整段录音' : `第 ${i + 1} 节`;

      const time = document.createElement('span');
      time.className = 'sp-lesson-time num';
      time.textContent = `${stamp(seg.from)} – ${stamp(seg.to)}`;

      const dur = document.createElement('span');
      dur.className = 'sp-lesson-dur';
      dur.textContent = formatDuration(seg.to - seg.from);

      info.append(badge, time, dur);

      const acts = document.createElement('div');
      acts.className = 'sp-lesson-acts';

      const listenBtn = document.createElement('button');
      listenBtn.type = 'button';
      listenBtn.className = `ghost sm sp-seg-btn${isPlayingThis ? ' active' : ''}`;
      listenBtn.innerHTML = `${isPlayingThis ? ICON.pause : ICON.play}<span>${isPlayingThis ? '停止' : '试听'}</span>`;
      listenBtn.onclick = () => {
        if (isPlayingThis) stop();
        else safelyPlay(seg.from, seg.to, { segment: i, label: cuts.length === 0 ? '回听整段录音' : `试听第 ${i + 1} 节` });
      };
      acts.append(listenBtn);

      if (cuts.length > 0) {
        const exportBtn = document.createElement('button');
        exportBtn.type = 'button';
        exportBtn.className = `ghost sm sp-export-btn${isExported ? ' exported' : ''}`;
        exportBtn.disabled = Boolean(editingDraft?.error);
        exportBtn.innerHTML = `${isExported ? ICON.check : ICON.download}<span>${isExported ? '已导出' : '导出 WAV'}</span>`;
        exportBtn.onclick = async () => {
          exportBtn.disabled = true;
          exportBtn.innerHTML = '<span class="spin dark"></span><span>导出中…</span>';
          try {
            const bytes = wav(samples(tracks, seg.from, seg.to));
            if (isTauri) {
              const saved = await invoke<boolean>('export_slice', bytes, {
                headers: { 'x-review-owner': activeOwner, 'x-review-part': String(i + 1) },
              });
              if (saved && dialog.open) {
                exportedParts.add(i);
                showNotice(`已导出第 ${i + 1} 节的 WAV 音频。`, 'info');
              }
            } else {
              const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
              const a = document.createElement('a');
              a.href = url;
              a.download = `第${i + 1}节.wav`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 30000);
              exportedParts.add(i);
              showNotice(`已开始下载第 ${i + 1} 节的 WAV 音频。`, 'info');
            }
          } catch (e) {
            showNotice('导出失败：' + String(e), 'warn', 6000);
          } finally {
            if (dialog.open) renderSegments();
          }
        };
        acts.append(exportBtn);
      }

      card.append(info, acts);
      container.append(card);

      // 分界条（在第 i 节和第 i+1 节之间）
      const cut = cuts[i];
      if (cut) {
        const hasBreak = cut.start > cut.end;
        const isEditing = editingCut === i;
        const divider = document.createElement('div');
        divider.className = `sp-cut-divider${hasBreak ? ' has-break' : ''}${isEditing ? ' editing' : ''}`;

        if (!isEditing) {
          const left = document.createElement('button');
          left.type = 'button';
          left.className = 'sp-cut-summary';
          left.title = '点击跳转到此处试听前后声音';
          if (hasBreak) {
            left.innerHTML = `<span class="sp-break-pill">${ICON.breakGap}<span>课间已排除 · ${esc(formatDuration(cut.start - cut.end))}</span></span><span class="sp-cut-range num">${stamp(cut.end)} – ${stamp(cut.start)}</span>`;
          } else {
            left.innerHTML = `<span class="sp-cut-pill">${ICON.scissors}<span>换课点</span></span><b class="num">${stamp(cut.end)}</b>`;
          }
          left.onclick = () => {
            const center = hasBreak ? cut.end : cut.end;
            safelyPlay(Math.max(0, center - 3), Math.min(total, cut.start + 3), { label: `核对 ${stamp(center)} 附近` });
          };

          const right = document.createElement('div');
          right.className = 'sp-cut-acts';

          const adjustBtn = document.createElement('button');
          adjustBtn.type = 'button';
          adjustBtn.className = 'sp-text-btn';
          adjustBtn.textContent = hasBreak ? '微调课间' : '排除课间';
          adjustBtn.onclick = () => openCutEditor(i);
          right.append(adjustBtn);

          if (hasBreak) {
            const clearBreakBtn = document.createElement('button');
            clearBreakBtn.type = 'button';
            clearBreakBtn.className = 'sp-text-btn';
            clearBreakBtn.textContent = '恢复紧接';
            clearBreakBtn.onclick = () => clearBreakAt(i);
            right.append(clearBreakBtn);
          }

          const mergeBtn = document.createElement('button');
          mergeBtn.type = 'button';
          mergeBtn.className = 'sp-text-btn danger';
          mergeBtn.textContent = '撤销切分';
          mergeBtn.onclick = () => removeCutAt(i);
          right.append(mergeBtn);

          divider.append(left, right);
        } else {
          // 展开的精准微调 / 排除课间面板
          const draft = editingDraft && editingDraft.index === i
            ? editingDraft
            : { index: i, endText: stamp(cut.end), startText: stamp(cut.start), error: '' };

          const top = document.createElement('div');
          top.className = 'sp-edit-top';
          top.innerHTML = `<span class="sp-edit-title">${hasBreak ? '调整课间排除范围' : '微调换课点或排除课间'}</span>`;

          const topActs = document.createElement('div');
          topActs.className = 'sp-cut-acts';
          if (hasBreak) {
            const resetBtn = document.createElement('button');
            resetBtn.type = 'button';
            resetBtn.className = 'sp-text-btn';
            resetBtn.textContent = '恢复紧接';
            resetBtn.onclick = () => clearBreakAt(i);
            topActs.append(resetBtn);
          }
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'sp-text-btn danger';
          delBtn.textContent = '撤销切分';
          delBtn.onclick = () => removeCutAt(i);
          topActs.append(delBtn);
          top.append(topActs);

          const fields = document.createElement('div');
          fields.className = 'sp-edit-fields';

          const makeField = (labelText: string, value: string, edge: 'end' | 'start') => {
            const box = document.createElement('div');
            box.className = 'sp-time-field';
            const lbl = document.createElement('label');
            lbl.textContent = labelText;
            const inputWrap = document.createElement('div');
            inputWrap.className = 'sp-time-input-row';
            const input = document.createElement('input');
            input.type = 'text';
            input.value = value;
            input.placeholder = '00:00:00';
            input.className = 'num';
            input.dataset.edge = edge;
            input.setAttribute('aria-label', labelText);
            const setNow = document.createElement('button');
            setNow.type = 'button';
            setNow.className = 'ghost xs';
            setNow.textContent = '设为当前';
            setNow.setAttribute('aria-label', `${labelText}设为当前播放位置`);
            setNow.onclick = () => {
              const stamped = stamp(Math.round(playhead));
              input.value = stamped;
              const endVal = edge === 'end' ? stamped : fields.querySelector<HTMLInputElement>('[data-edge="end"]')!.value;
              const startVal = edge === 'start' ? stamped : fields.querySelector<HTMLInputElement>('[data-edge="start"]')!.value;
              commitCutEdit(i, endVal, startVal, false);
            };
            input.onkeydown = e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                const endVal = fields.querySelector<HTMLInputElement>('[data-edge="end"]')!.value;
                const startVal = fields.querySelector<HTMLInputElement>('[data-edge="start"]')!.value;
                commitCutEdit(i, endVal, startVal, true);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                closeCutEditor();
              }
            };
            input.oninput = () => {
              if (editingDraft && editingDraft.index === i) {
                if (edge === 'end') editingDraft.endText = input.value;
                else editingDraft.startText = input.value;
              }
            };
            inputWrap.append(input, setNow);
            box.append(lbl, inputWrap);
            return box;
          };

          const endField = makeField(`第 ${i + 1} 节结束`, draft.endText, 'end');
          const arrow = document.createElement('span');
          arrow.className = 'sp-edit-arrow';
          arrow.textContent = '→';
          const startField = makeField(`第 ${i + 2} 节开始`, draft.startText, 'start');

          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'ghost sm';
          cancelBtn.textContent = '取消';
          cancelBtn.onclick = () => closeCutEditor();

          const doneBtn = document.createElement('button');
          doneBtn.type = 'button';
          doneBtn.className = 'primary sm';
          doneBtn.textContent = '确定';
          doneBtn.onclick = () => {
            const endVal = fields.querySelector<HTMLInputElement>('[data-edge="end"]')!.value;
            const startVal = fields.querySelector<HTMLInputElement>('[data-edge="start"]')!.value;
            commitCutEdit(i, endVal, startVal, true);
          };

          const editBtns = document.createElement('div');
          editBtns.className = 'sp-edit-btns';
          editBtns.append(cancelBtn, doneBtn);

          fields.append(endField, arrow, startField, editBtns);
          divider.append(top, fields);

          if (draft.error) {
            const err = document.createElement('div');
            err.className = 'sp-edit-err';
            err.setAttribute('role', 'alert');
            err.textContent = draft.error;
            divider.append(err);
          }
        }

        container.append(divider);
      }
    });

    // 尚未切分时，给出轻量的下一步指引
    if (cuts.length === 0) {
      const tip = document.createElement('div');
      tip.className = 'sp-empty-guide';
      tip.textContent = hints.length
        ? '先点上方「疑似换课」试听声音，或拖动波形到换课处点「在此切开」。'
        : '拖动上方波形找到换课位置，点击「在此切开」即可分成两节。';
      container.append(tip);
    }
  }

  // ---------- 读取音频 ----------
  async function load(files?: File[], ids = sourceIds) {
    const generation = ++loadId;
    stop();
    hints = [];
    tracks = [];
    localFiles = files ? [...files] : null;
    total = 0;
    cuts = [];
    editingCut = null;
    editingDraft = null;
    exportedParts.clear();
    draftKey = '';

    el('work').hidden = true;
    el('error-state').hidden = true;
    el('loading-state').hidden = false;
    el('loading-text').textContent = '正在读取原录音…';
    showNotice('', 'info');
    updateSourceSummary();

    try {
      const who = isTauri ? await call<string>('review_identity') : 'browser-local';
      const items = files ?? ids;
      if (!items.length) throw new Error('请至少勾选一节课程或导入本机音频。');

      const decoded: Track[] = [];
      for (const item of items) {
        if (!dialog.open || generation !== loadId) return;
        const name = typeof item === 'string'
          ? lessons.find(l => l.id === item)?.title ?? `原课程 ${decoded.length + 1}`
          : item.name;
        el('loading-text').textContent = items.length > 1
          ? `正在解析第 ${decoded.length + 1}/${items.length} 段音频 · ${name}`
          : `正在解析音频 · ${name}`;
        if (typeof item === 'string' && !isTauri) throw new Error('浏览器预览模式请直接导入本机音频文件。');
        const bytes = typeof item === 'string'
          ? await call<ArrayBuffer>('review_audio', { lessonId: item })
          : await item.arrayBuffer();
        decoded.push(await decodeTrack(name, bytes));
      }

      if (!dialog.open || generation !== loadId) return;

      activeOwner = who;
      tracks = decoded;
      total = tracks.reduce((n, t) => n + duration(t), 0);
      draftKey = ['classroom-split-v1', who, ...tracks.map(t => t.hash)].join('/');
      hints = suggestions(tracks);

      // 恢复本机草稿
      let restored = false;
      try {
        const saved = JSON.parse(localStorage.getItem(draftKey) ?? 'null');
        if (Array.isArray(saved) && validCuts(saved, total)) {
          cuts = saved;
          restored = true;
        }
      } catch {}

      el('loading-state').hidden = true;
      el('work').hidden = false;
      setSourceDrawer(false);
      updateSourceSummary();
      setDraftStatus(restored ? 'ok' : 'neutral', restored ? '已恢复上次草稿' : '');

      playhead = 0;
      renderHints();
      renderSegments();
      updateTransportUI();
      requestAnimationFrame(() => drawTimeline());
    } catch (e) {
      if (!dialog.open || generation !== loadId) return;
      el('loading-state').hidden = true;
      el('error-state').hidden = false;
      el('error-text').textContent = String(e instanceof Error ? e.message : e);
      updateSourceSummary();
    }
  }

  // ---------- 事件绑定 ----------
  el('src-toggle').onclick = () => setSourceDrawer(!sourceOpen);

  el('reload').onclick = () => {
    const checked = Array.from(courseList.querySelectorAll<HTMLInputElement>('input:checked'), i => i.value);
    void load(undefined, checked);
  };

  el('retry-load').onclick = () => {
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

  el('back5').onclick = () => {
    const wasPlaying = playing;
    const next = Math.max(0, playhead - 5);
    if (wasPlaying) safelyPlay(next, playUntil > next ? playUntil : total);
    else setPosition(next);
  };

  el('fwd5').onclick = () => {
    const wasPlaying = playing;
    const next = Math.min(total, playhead + 5);
    if (wasPlaying) safelyPlay(next, playUntil > next ? playUntil : total);
    else setPosition(next);
  };

  el('rate').onclick = () => {
    rate = SPEEDS[(SPEEDS.indexOf(rate) + 1) % SPEEDS.length];
    if (playing) {
      const seg = playingSegment ?? undefined;
      const h = activeHintAt ?? undefined;
      const lbl = playTagText || undefined;
      safelyPlay(playhead, playUntil, { segment: seg, hintAt: h, label: lbl });
    } else {
      updateTransportUI();
    }
  };

  el('cut-now').onclick = () => applyInsertCut(playhead);

  // 时间轴指针交互：点击/拖拽播放指针 + 拖拽切分手柄
  waveWrap.addEventListener('pointermove', e => {
    if (dragHandle) {
      const sec = Math.round(timeFromPointer(e.clientX));
      const { cutIndex, edge } = dragHandle;
      const current = cuts[cutIndex];
      if (!current) return;
      const prevBound = cutIndex > 0 ? cuts[cutIndex - 1].start + 1 : 1;
      const nextBound = cutIndex < cuts.length - 1 ? cuts[cutIndex + 1].end - 1 : maxCutSecond(total);
      let nextCut: Cut;
      if (edge === 'both') {
        const clamped = Math.max(prevBound, Math.min(nextBound, sec));
        nextCut = { end: clamped, start: clamped };
      } else if (edge === 'end') {
        const clamped = Math.max(prevBound, Math.min(current.start, sec));
        nextCut = { end: clamped, start: current.start };
      } else {
        const clamped = Math.max(current.end, Math.min(nextBound, sec));
        nextCut = { end: current.end, start: clamped };
      }
      if (nextCut.end !== current.end || nextCut.start !== current.start) {
        dragHandle.moved = true;
        cuts = cuts.map((c, idx) => (idx === cutIndex ? nextCut : c));
        if (editingDraft && editingDraft.index === cutIndex) {
          editingDraft.endText = stamp(nextCut.end);
          editingDraft.startText = stamp(nextCut.start);
          editingDraft.error = '';
        }
        setPosition(edge === 'start' ? nextCut.start : nextCut.end);
        renderSegments();
      }
      return;
    }

    if (scrubbing) {
      setPosition(timeFromPointer(e.clientX));
      return;
    }

    waveWrap.style.cursor = hitTestHandle(e.clientX) ? 'ew-resize' : 'pointer';
  });

  waveWrap.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !total) return;
    waveWrap.setPointerCapture(e.pointerId);
    const hit = hitTestHandle(e.clientX);
    if (hit) {
      stop();
      dragHandle = hit;
      waveWrap.style.cursor = 'ew-resize';
      return;
    }
    stop();
    scrubbing = true;
    setPosition(timeFromPointer(e.clientX));
  });

  const endPointer = () => {
    if (dragHandle) {
      const finished = dragHandle;
      dragHandle = null;
      if (finished.moved) {
        exportedParts.clear();
        persistDraft();
        renderHints();
        renderSegments();
      } else {
        const c = cuts[finished.cutIndex];
        if (c) setPosition(finished.edge === 'start' ? c.start : c.end);
      }
      waveWrap.style.cursor = 'pointer';
    }
    scrubbing = false;
  };
  waveWrap.addEventListener('pointerup', endPointer);
  waveWrap.addEventListener('pointercancel', endPointer);

  // 键盘快捷键（空格播放/暂停，左右微调）
  dialog.addEventListener('keydown', e => {
    const t = e.target as HTMLElement;
    if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return;
    if (e.key === ' ' && t.tagName !== 'BUTTON') {
      e.preventDefault();
      if (playing) stop();
      else safelyPlay(playhead >= total - 0.05 ? 0 : playhead, total);
    } else if (t === waveWrap && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const delta = (e.shiftKey ? 1 : 5) * (e.key === 'ArrowRight' ? 1 : -1);
      setPosition(playhead + delta);
    }
  });

  const onResize = () => drawTimeline();
  window.addEventListener('resize', onResize);

  el('dismiss').onclick = () => dialog.close();
  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });

  dialog.onclose = () => {
    ++loadId;
    clearTimeout(noticeTimer);
    window.removeEventListener('resize', onResize);
    stop();
    void context?.close();
    tracks = [];
    localFiles = null;
    dialog.remove();
  };

  void load();
}
