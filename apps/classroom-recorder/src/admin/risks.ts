/**
 * 菁仕课堂后台「课堂回看」（#/risks、#/risks/<课程编号>）：
 * - 不走本机旧快照（保证 410 过期与主管刚排除条目绝不闪现，也不缓存短时效签名音频链接）
 * - 严格只展示当前视角老师本人近 30 天未删音的通过复查提醒
 * - 吸顶播放条、精准起止自动暂停、色弱高对比度高亮、本机按账号隔离「新 / 已看」
 */

export type RiskType = 'A' | 'B' | 'C';

export interface RiskListRow {
  lessonId: string;
  student: string;
  course: string;
  kind: 'lesson' | 'adhoc';
  startAt: number;
  endAt: number;
  audioSec?: number | null;
  items: Array<{ id: string; type: RiskType }>;
}

export interface RiskContextLine {
  line: number;
  speaker: string;
  start: number;
  end: number;
  text: string;
  hit: boolean;
}

export interface RiskSegment {
  at: number;
  keyEnd: number;
  segEnd: number;
  omittedBefore: number;
  gapSecBefore: number;
  lines: RiskContextLine[];
}

export interface RiskCard {
  id: string;
  type: RiskType;
  at: number;
  segments: RiskSegment[];
}

export interface RiskDetail {
  lessonId: string;
  student: string;
  course: string;
  kind: 'lesson' | 'adhoc';
  startAt: number;
  endAt: number;
  audioSec?: number | null;
  audioUrl: string | null;
  differsFromEdited: boolean;
  items: RiskCard[];
}

export interface RisksHost {
  main: () => HTMLElement;
  api: <T = any>(path: string, init?: RequestInit) => Promise<T>;
  esc: (value: unknown) => string;
  when: (ms: number) => string;
  mmss: (s: number) => string;
  myOpenId: () => string;
  myName: () => string;
  realAdmin: () => boolean;
  viewAs: () => { openId: string; name: string } | null;
  viewOptions: () => string;
  logout: (clearHash?: boolean) => void;
  isCurrentRoute: (seq: number) => boolean;
}

const TYPES: Record<RiskType, string> = { A: '相处提醒', B: '用词提醒', C: '语气提醒' };
const PLAY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';
const NOTE_FULL = 'AI 自动识别可能有误（如把老师和学生认反、或把玩笑当真），请点击回听结合当时情况判断';
const SEEN_MAX = 200;

export function riskLessonTitle(row: Pick<RiskListRow, 'student' | 'course' | 'kind'>): string {
  return [row.student, row.course].filter(Boolean).join(' · ') || (row.kind === 'adhoc' ? '随时录制' : '未命名课程');
}

export function riskFingerprint(items: Array<{ id: string }>): string {
  return items.map((x) => x.id).sort().join(',');
}

function seenKey(openId: string): string {
  return `classroom-risk-seen:${openId}`;
}

function readSeen(openId: string): Record<string, string> {
  if (!openId) return {};
  try {
    const raw = localStorage.getItem(seenKey(openId));
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSeen(openId: string, map: Record<string, string>) {
  if (!openId) return;
  try {
    const entries = Object.entries(map);
    const trimmed = entries.length > SEEN_MAX ? Object.fromEntries(entries.slice(-SEEN_MAX)) : map;
    localStorage.setItem(seenKey(openId), JSON.stringify(trimmed));
  } catch {
    /* 隐私模式忽略 */
  }
}

export interface RisksBootPrefetch {
  lessons: RiskListRow[];
  detail?: { id: string; status: number; data?: RiskDetail } | null;
}

export function createRisksController(host: RisksHost) {
  let rows: RiskListRow[] = [];
  let loadedViewKey: string | null = null;
  let selectedId: string | null = null;
  let explicitSelection = false;
  let detail: RiskDetail | null = null;
  let detailState: 'idle' | 'loading' | 'ready' | 'expired' | 'notfound' | 'error' = 'idle';
  let detailError = '';
  let loadSeq = 0;
  let detailSeq = 0;
  let activeSeq = 0;
  let seenTimer = 0;
  let stopAt: number | null = null;
  let pendingSeek: { from: number; stop: number | null; btn?: HTMLButtonElement } | null = null;
  let audioExpired = false;
  let segmentDoneNote = false;
  let boundRoot: HTMLElement | null = null;

  const isWide = () => window.innerWidth > 860;
  const currentSeenMap = () => readSeen(host.viewAs()?.openId || host.myOpenId());

  function isUnseen(row: RiskListRow): boolean {
    if (!row.items.length) return false;
    const map = currentSeenMap();
    return map[row.lessonId] !== riskFingerprint(row.items);
  }

  function markSeen(lessonId: string) {
    if (host.viewAs()) return; // 超管切视角只读不写，不污染老师本人本机已看状态
    const openId = host.myOpenId();
    if (!openId) return;
    const row = rows.find((r) => r.lessonId === lessonId);
    const fp = row ? riskFingerprint(row.items) : detail?.lessonId === lessonId ? riskFingerprint(detail.items) : '';
    if (!fp) return;
    const map = readSeen(openId);
    if (map[lessonId] === fp) return;
    delete map[lessonId]; // 移到末尾做 LRU 截断
    map[lessonId] = fp;
    writeSeen(openId, map);
    const btn = host.main().querySelector<HTMLElement>(`.rrow[data-risk-lesson="${CSS.escape(lessonId)}"]`);
    if (btn) {
      btn.classList.remove('unseen');
      btn.querySelector('.rnew')?.remove();
    }
  }

  function clearSeenTimer() {
    if (seenTimer) {
      window.clearTimeout(seenTimer);
      seenTimer = 0;
    }
  }

  function scheduleSeen(lessonId: string) {
    clearSeenTimer();
    if (!explicitSelection || host.viewAs()) return;
    const row = rows.find((r) => r.lessonId === lessonId);
    if (row && !isUnseen(row)) return;
    const trigger = () => {
      if (document.visibilityState !== 'visible') return;
      if (selectedId === lessonId && host.isCurrentRoute(activeSeq)) markSeen(lessonId);
    };
    seenTimer = window.setTimeout(trigger, 2000);
  }

  function teardownAudio() {
    clearSeenTimer();
    stopAt = null;
    pendingSeek = null;
    audioExpired = false;
    segmentDoneNote = false;
    const au = host.main().querySelector<HTMLAudioElement>('#riskAudio');
    if (au) {
      au.pause();
      au.removeAttribute('src');
      au.load();
    }
  }

  function reset() {
    teardownAudio();
    rows = [];
    loadedViewKey = null;
    selectedId = null;
    explicitSelection = false;
    detail = null;
    detailState = 'idle';
    detailError = '';
    loadSeq++;
    detailSeq++;
  }

  function renderTags(items: Array<{ type: RiskType }>): string {
    return (['A', 'B', 'C'] as RiskType[])
      .map((t) => [t, items.filter((x) => x.type === t).length] as const)
      .filter(([, n]) => n > 0)
      .map(([t, n]) => `<span class="badge b-info">${TYPES[t]}${n > 1 ? ` ${n}` : ''}</span>`)
      .join('');
  }

  function renderAdminBar(): string {
    if (!host.realAdmin()) return '';
    const v = host.viewAs();
    if (v) {
      return `<div class="viewas rview-mobile">
        <span class="rview-label">正在查看</span>
        <select id="riskViewAs" aria-label="切换查看视角">${host.viewOptions()}</select>
        <button type="button" class="btn sm" id="viewExit">回到超级管理员</button>
      </div>`;
    }
    return `<div class="radmin-note" role="note">
      <span>课堂回看仅展示本人课程，当前显示你自己的记录；如需查看某位老师，请切换查看视角。</span>
      <select id="riskViewAs" class="rview-only-narrow" aria-label="切换查看视角">${host.viewOptions()}</select>
    </div>`;
  }

  function renderDetail(): string {
    if (!selectedId) return '';
    const backBtn = `<div class="crumb ronlynarrow"><button type="button" class="btn sm" data-risk-act="back">返回列表</button></div>`;
    if (detailState === 'loading' || detailState === 'idle') {
      return `<div class="rdet">${backBtn}<div class="card empty"><span class="spin"></span></div></div>`;
    }
    if (detailState === 'expired') {
      return `<div class="rdet">${backBtn}<div class="card empty">
        <div style="margin-bottom:14px">这节课的录音和提醒已过期</div>
        <button type="button" class="btn pri" data-risk-act="all">查看其他课程</button>
      </div></div>`;
    }
    if (detailState === 'notfound') {
      return `<div class="rdet">${backBtn}<div class="card empty">
        <div style="margin-bottom:8px">没有找到这节课的提醒</div>
        <div class="muted small" style="margin-bottom:16px">当前登录：${host.esc(host.myName())}；如使用共用电脑，请确认是否为本人账号</div>
        <div class="row" style="justify-content:center">
          <button type="button" class="btn" data-risk-act="switch">切换账号</button>
          <button type="button" class="btn pri" data-risk-act="all">查看我的课程</button>
        </div>
      </div></div>`;
    }
    if (detailState === 'error') {
      return `<div class="rdet">${backBtn}<div class="card empty">
        <div class="err" style="margin-bottom:12px">${host.esc(detailError || '读取失败，请重试')}</div>
        <button type="button" class="btn pri" data-risk-act="retry-detail">重新读取</button>
      </div></div>`;
    }
    if (!detail) return '';

    const title = riskLessonTitle(detail);
    const showAdhoc = detail.kind === 'adhoc' && !title.startsWith('随时录制');
    if (!detail.items.length) {
      return `<div class="rdet">${backBtn}
        <div class="rdh">
          <div class="rdh-title"><h2>${host.esc(title)}</h2>${showAdhoc ? '<span class="badge b-plain">随时录制</span>' : ''}<span class="muted mono">${host.when(detail.startAt)}</span></div>
          <a class="btn sm" href="#/lessons/${host.esc(detail.lessonId)}">查看完整课程</a>
        </div>
        <div class="card empty">
          <div style="margin-bottom:14px">这节课目前没有需要提醒的内容</div>
          <button type="button" class="btn pri" data-risk-act="all">查看其他课程</button>
        </div>
      </div>`;
    }

    const noAudio = !detail.audioUrl;
    const durLabel = detail.audioSec && detail.audioSec > 0 ? `<span class="muted mono small" title="录音时长">${host.mmss(detail.audioSec)}</span>` : '';
    const playerHtml = noAudio
      ? `<div class="rnoaudio" role="note">暂无法播放本节录音，下方文字为自动识别结果，可能存在误差</div>`
      : `<div class="card player rsticky-player">
          <audio id="riskAudio" controls preload="none" src="${host.esc(detail.audioUrl!)}"></audio>
          ${durLabel}
          <div class="rplayer-meta" id="riskPlayerMeta" ${audioExpired || segmentDoneNote ? '' : 'hidden'}>
            ${audioExpired ? '<span class="err small">录音链接已过期</span><button type="button" class="btn sm" data-risk-act="refresh-audio">点击刷新</button>' : ''}
            ${!audioExpired && segmentDoneNote ? '<span class="muted small">本段已播完，点任意句可继续听</span>' : ''}
          </div>
        </div>`;

    const cardsHtml = detail.items.map((card, cardIdx) => {
      const multi = card.segments.length >= 2;
      const segsHtml = card.segments.map((seg, segIdx) => {
        const sep = seg.omittedBefore > 0
          ? `<div class="rsep">…… 省略 ${seg.omittedBefore} 句（间隔 ${host.mmss(seg.gapSecBefore)}）……</div>`
          : '';
        const segBar = multi
          ? `<div class="rseg-head"><span class="muted small">第 ${segIdx + 1} 处</span>${noAudio ? '' : `<button type="button" class="btn pri sm" data-risk-play="${seg.at}" data-risk-stop="${Math.min(seg.segEnd, seg.keyEnd + 3)}" aria-label="回听第 ${cardIdx + 1} 条提醒第 ${segIdx + 1} 处 ${host.mmss(seg.at)}">${PLAY_SVG}回听 ${host.mmss(seg.at)}</button>`}</div>`
          : '';
        const linesHtml = seg.lines.map((ln) => {
          const hitBadge = ln.hit ? '<span class="rhit-tag">AI 提醒句</span>' : '';
          const spCls = ln.speaker === '学生' ? 's2' : '';
          if (noAudio) {
            return `<div class="rline ${ln.hit ? 'hit' : ''}" data-rstart="${ln.start}" data-rend="${ln.end}">
              <span class="rt mono">${host.mmss(ln.start)}</span>
              <span class="rs ${spCls}">${host.esc(ln.speaker)}</span>
              <span class="rtxt">${hitBadge}${host.esc(ln.text)}</span>
            </div>`;
          }
          return `<button type="button" class="rline ${ln.hit ? 'hit' : ''}" data-rstart="${ln.start}" data-rend="${ln.end}" data-risk-line="${ln.start}">
            <span class="rt mono">${host.mmss(ln.start)}</span>
            <span class="rs ${spCls}">${host.esc(ln.speaker)}</span>
            <span class="rtxt">${hitBadge}${host.esc(ln.text)}</span>
          </button>`;
        }).join('');
        return `${sep}${segBar}<div class="rlines">${linesHtml}</div>`;
      }).join('');

      const headerAction = multi
        ? `<span class="muted small">共 ${card.segments.length} 处</span>`
        : noAudio
          ? ''
          : `<button type="button" class="btn pri sm" data-risk-play="${card.segments[0].at}" data-risk-stop="${Math.min(card.segments[0].segEnd, card.segments[0].keyEnd + 3)}" aria-label="回听第 ${cardIdx + 1} 条提醒 ${host.mmss(card.at)}">${PLAY_SVG}回听 ${host.mmss(card.at)}</button>`;

      return `<section class="card rit">
        <header>
          <span class="badge b-info">${TYPES[card.type]}</span>
          ${headerAction}
        </header>
        ${segsHtml}
      </section>`;
    }).join('');

    return `<div class="rdet">
      ${backBtn}
      <div class="rdh">
        <div class="rdh-title">
          <h2>${host.esc(title)}</h2>
          ${showAdhoc ? '<span class="badge b-plain">随时录制</span>' : ''}
          <span class="muted mono">${host.when(detail.startAt)}</span>
          <span class="muted small">共 ${detail.items.length} 条提醒</span>
          ${noAudio ? '<span class="badge b-plain">暂无录音</span>' : ''}
        </div>
        <a class="btn sm" href="#/lessons/${host.esc(detail.lessonId)}">查看完整课程</a>
      </div>
      ${detail.differsFromEdited ? '<div class="rdiff-note">你在「课程」里修改过转写，这里保留最初的识别记录，方便对照原音回听</div>' : ''}
      ${playerHtml}
      ${cardsHtml}
    </div>`;
  }

  function render(listError?: string) {
    const root = host.main();
    const inDetNarrow = Boolean(selectedId && explicitSelection);
    let body = '';
    if (listError) {
      body = `<div class="card empty">
        <div class="err" style="margin-bottom:12px">${host.esc(listError)}</div>
        <button type="button" class="btn pri" data-risk-act="retry-list">重新读取</button>
      </div>`;
    } else if (!rows.length && !selectedId) {
      body = `<div class="card empty">最近 30 天没有需要提醒的课程</div>`;
    } else if (!rows.length && selectedId) {
      body = `<div class="note ${inDetNarrow ? 'rnote-compact' : ''}" role="note">${NOTE_FULL}</div>${renderDetail()}`;
    } else {
      const listHtml = `<div class="card rlist" role="navigation" aria-label="有提醒的课程">${rows.map((r) => {
        const title = riskLessonTitle(r);
        const showAdhoc = r.kind === 'adhoc' && !title.startsWith('随时录制');
        const unseen = isUnseen(r);
        const current = selectedId === r.lessonId;
        return `<button type="button" class="rrow ${unseen ? 'unseen' : ''}" data-risk-lesson="${host.esc(r.lessonId)}" ${current ? 'aria-current="page"' : ''}>
          <span class="rrow-head">
            ${unseen ? '<span class="rnew"><i aria-hidden="true"></i>新</span>' : ''}
            <b>${host.esc(title)}</b>
            ${showAdhoc ? '<span class="badge b-plain">随时录制</span>' : ''}
          </span>
          <span class="mono">${host.when(r.startAt)}</span>
          <span class="row">${renderTags(r.items)}</span>
        </button>`;
      }).join('')}</div>`;
      body = `<div class="note ${inDetNarrow ? 'rnote-compact' : ''}" role="note">${NOTE_FULL}</div>
        <div class="rtwo ${inDetNarrow ? 'indet' : ''}">${listHtml}${renderDetail()}</div>`;
    }

    root.innerHTML = `${renderAdminBar()}
      <div class="head rhead">
        <div class="row" style="align-items:baseline;gap:10px">
          <h1>课堂回看</h1>
          <span class="muted small">最近 30 天（与录音保留期一致）</span>
        </div>
      </div>
      ${body}`;
    bindAudio();
    bindRootEvents();
  }

  function updatePlayerMeta() {
    const meta = host.main().querySelector<HTMLElement>('#riskPlayerMeta');
    if (!meta) return;
    if (audioExpired) {
      meta.hidden = false;
      meta.innerHTML = '<span class="err small">录音链接已过期</span><button type="button" class="btn sm" data-risk-act="refresh-audio">点击刷新</button>';
    } else if (segmentDoneNote) {
      meta.hidden = false;
      meta.innerHTML = '<span class="muted small">本段已播完，点任意句可继续听</span>';
    } else {
      meta.hidden = true;
      meta.innerHTML = '';
    }
  }

  function seekAndPlay(fromSec: number, stopSec: number | null, btn?: HTMLButtonElement) {
    const au = host.main().querySelector<HTMLAudioElement>('#riskAudio');
    if (!au) return;
    if (selectedId) markSeen(selectedId);
    audioExpired = false;
    segmentDoneNote = false;
    updatePlayerMeta();
    stopAt = stopSec;
    const apply = () => {
      au.currentTime = Math.max(0, fromSec);
      void au.play().catch(() => { /* 自动播放被拦时由用户点控件 */ });
      if (btn) btn.classList.remove('loading');
    };
    if (au.readyState === 0) {
      if (pendingSeek?.btn && pendingSeek.btn !== btn) pendingSeek.btn.classList.remove('loading');
      pendingSeek = { from: fromSec, stop: stopSec, btn };
      if (btn) btn.classList.add('loading');
      au.load();
      return;
    }
    pendingSeek = null;
    apply();
  }

  function bindAudio() {
    const au = host.main().querySelector<HTMLAudioElement>('#riskAudio');
    if (!au) return;
    au.addEventListener('loadedmetadata', () => {
      if (!pendingSeek) return;
      const task = pendingSeek;
      pendingSeek = null;
      stopAt = task.stop;
      au.currentTime = Math.max(0, task.from);
      void au.play().catch(() => {});
      if (task.btn) task.btn.classList.remove('loading');
    });
    au.addEventListener('seeking', () => {
      // 用户手动拖拽进度条到当前段之外：放开自动暂停，自由连播
      if (stopAt != null && (au.currentTime > stopAt + 0.3 || au.currentTime < 0)) {
        stopAt = null;
      }
      if (segmentDoneNote) {
        segmentDoneNote = false;
        updatePlayerMeta();
      }
    });
    au.addEventListener('timeupdate', () => {
      const t = au.currentTime;
      if (stopAt != null && t >= stopAt) {
        stopAt = null;
        au.pause();
        segmentDoneNote = true;
        updatePlayerMeta();
      }
      const lineEls = host.main().querySelectorAll<HTMLElement>('.rline');
      lineEls.forEach((el) => {
        const s = Number(el.dataset.rstart);
        const e = Number(el.dataset.rend);
        const end = e > s ? e : s + 1;
        el.classList.toggle('on', t >= s && t < end);
      });
    });
    au.addEventListener('error', () => {
      if (pendingSeek?.btn) pendingSeek.btn.classList.remove('loading');
      pendingSeek = null;
      stopAt = null;
      audioExpired = true;
      updatePlayerMeta();
    });
  }

  function bindRootEvents() {
    const root = host.main();
    if (boundRoot === root) return;
    boundRoot = root;

    root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const btn = target.closest<HTMLButtonElement>('button');
      if (!btn) return;
      const ds = btn.dataset;
      if (ds.riskLesson) {
        const id = ds.riskLesson;
        if (id === selectedId && explicitSelection) {
          markSeen(id);
          return;
        }
        explicitSelection = true;
        location.hash = `#/risks/${id}`;
        return;
      }
      if (ds.riskPlay !== undefined) {
        const at = Number(ds.riskPlay);
        const stop = ds.riskStop !== undefined ? Number(ds.riskStop) : null;
        seekAndPlay(Math.max(0, at - 3), Number.isFinite(stop) ? stop : null, btn);
        return;
      }
      if (ds.riskLine !== undefined) {
        seekAndPlay(Number(ds.riskLine), null);
        return;
      }
      if (ds.riskAct === 'back') {
        explicitSelection = false;
        selectedId = null;
        teardownAudio();
        location.hash = '#/risks';
        return;
      }
      if (ds.riskAct === 'all') {
        explicitSelection = false;
        selectedId = null;
        loadedViewKey = null; // 主动返回总列表时刷新一次最新数据
        teardownAudio();
        if (location.hash !== '#/risks') location.hash = '#/risks';
        else void open(undefined, activeSeq);
        return;
      }
      if (ds.riskAct === 'switch') {
        host.logout(true);
        return;
      }
      if (ds.riskAct === 'retry-list') {
        loadedViewKey = null;
        void open(selectedId ?? undefined, activeSeq);
        return;
      }
      if (ds.riskAct === 'retry-detail' || ds.riskAct === 'refresh-audio') {
        if (selectedId) void loadDetail(selectedId, activeSeq);
        return;
      }
    });

    // 宽屏被动选中首节后，若用户滚动详情区域视为开始阅读
    root.addEventListener('wheel', (event) => {
      if ((event.target as HTMLElement).closest('.rdet') && selectedId) {
        markSeen(selectedId);
      }
    }, { passive: true });
  }

  async function loadDetail(lessonId: string, routeSeq: number) {
    teardownAudio();
    const myDetailSeq = ++detailSeq;
    selectedId = lessonId;
    detail = null;
    detailState = 'loading';
    detailError = '';
    render();
    try {
      const data = await host.api<RiskDetail>(`/admin/risks/${encodeURIComponent(lessonId)}`);
      if (myDetailSeq !== detailSeq || !host.isCurrentRoute(routeSeq)) return;
      detail = data;
      detailState = 'ready';
      render();
      if (data.items.length) scheduleSeen(lessonId);
    } catch (err: any) {
      if (myDetailSeq !== detailSeq || !host.isCurrentRoute(routeSeq)) return;
      const st = err?.status;
      if (st === 410) detailState = 'expired';
      else if (st === 404) detailState = 'notfound';
      else {
        detailState = 'error';
        detailError = err?.message || '读取失败，请重试';
      }
      render();
    }
  }

  async function open(lessonId: string | undefined, routeSeq: number, prefetched?: RisksBootPrefetch) {
    activeSeq = routeSeq;
    const myLoadSeq = ++loadSeq;
    const viewKey = host.viewAs()?.openId || host.myOpenId() || '';
    teardownAudio();
    explicitSelection = Boolean(lessonId);
    selectedId = lessonId ?? null;

    // 1. 首屏 /admin/boot?risks=1 预取直出（0 额外请求）
    if (prefetched) {
      rows = Array.isArray(prefetched.lessons) ? prefetched.lessons : [];
      loadedViewKey = viewKey;
      const targetId = lessonId ?? (isWide() ? rows[0]?.lessonId ?? null : null);
      selectedId = targetId;
      if (!targetId) {
        detail = null;
        detailState = 'idle';
        render();
        return;
      }
      if (prefetched.detail && prefetched.detail.id === targetId) {
        if (prefetched.detail.status === 200 && prefetched.detail.data) {
          detail = prefetched.detail.data;
          detailState = 'ready';
          render();
          if (detail.items.length) scheduleSeen(targetId);
        } else if (prefetched.detail.status === 410) {
          detail = null;
          detailState = 'expired';
          render();
        } else {
          detail = null;
          detailState = 'notfound';
          render();
        }
        return;
      }
      await loadDetail(targetId, routeSeq);
      return;
    }

    // 2. 同视角内切课直接复用内存列表（少发 1 次 /admin/risks 请求）
    if (loadedViewKey === viewKey && lessonId) {
      await loadDetail(lessonId, routeSeq);
      return;
    }

    detail = null;
    detailState = lessonId ? 'loading' : 'idle';
    host.main().innerHTML = `${renderAdminBar()}
      <div class="head rhead"><div class="row" style="align-items:baseline;gap:10px"><h1>课堂回看</h1><span class="muted small">最近 30 天（与录音保留期一致）</span></div></div>
      <div class="card empty"><span class="spin"></span></div>`;

    try {
      const data = await host.api<{ lessons: RiskListRow[] }>('/admin/risks');
      if (myLoadSeq !== loadSeq || !host.isCurrentRoute(routeSeq)) return;
      rows = Array.isArray(data?.lessons) ? data.lessons : [];
      loadedViewKey = viewKey;
      const targetId = lessonId ?? (isWide() ? rows[0]?.lessonId ?? null : null);
      selectedId = targetId;
      if (targetId) {
        await loadDetail(targetId, routeSeq);
      } else {
        detailState = 'idle';
        render();
      }
    } catch (err: any) {
      if (myLoadSeq !== loadSeq || !host.isCurrentRoute(routeSeq)) return;
      render(err?.message || '读取失败，请重试');
    }
  }

  return { open, reset, teardownAudio };
}
