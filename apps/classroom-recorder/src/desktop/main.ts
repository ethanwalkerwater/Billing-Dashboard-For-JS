import './styles.css';
import { openReview, closeReview } from './review';
import { call, isMeeting, leftMin, on, onLevel, subscribe, type AppState, type Lesson } from './bridge';
import { addDays, dateLabel, esc, hasStudentAnchor, holdToEnd, MIC_SVG, ordered, resolveMergeTargetId, sameMergeStudent, sameSourceIds, shanghaiToday, tick, type StudentAnchor } from './format';
import { mountPlayer, playerHtml, playerKey, releasePlayer } from './player';
import { SHARED_WAIT } from './player-note';

const app = document.querySelector<HTMLDivElement>('#app')!;
app.className = 'main';
const mac = navigator.userAgent.includes('Mac');
const REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>';
const RISK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="m10 8.5 5 3.5-5 3.5z"/></svg>';
const GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';

let S: AppState | null = null;
let at = 0;
let sel: string | null = null;
let asked: string | null = null; // 上一次 state.selectedLessonId，只在它变化时跟随
let sheetOpen = false;
let flash: string | null = null; // 刚复制过的课，按钮显示「已复制 ✓」
const drafts = new Map<string, string>();
let saveTimer = 0;
// 总结的保存 / 复制排队发：前一个请求还在路上时，后发的新版本不能先到、再被旧版本覆盖
let saving: Promise<unknown> = Promise.resolve();
const inOrder = (cmd: string, args: Record<string, unknown>) => (saving = saving.catch(() => {}).then(() => call(cmd, args)));
let note: { id: string; text: string } | null = null; // 手动开录失败的原因，显示在按钮下
let delAsk: string | null = null; // 右键删除、正在确认的课
let endAsk = false; // 窗口里点了「结束录制」，确认框就出在窗口里
/** 「合并反馈」选课弹窗：mergeId = 重新选课程时那份合并反馈的编号；origSources = 原来源集合；anchor = 锁定学生组 */
let pick: { mergeId: string | null; origSources: string[] | null; anchor: StudentAnchor | null; current: string | null; picked: Set<string> } | null = null;
let failedMerge: Lesson | null = null;
/** 最近一次合并反馈失败原因（独立于 failedMerge，重试服务端已有合并反馈失败时也能持久展示） */
let mergeErr: { id: string; text: string } | null = null;
/** 正在生成的合并反馈（等云端约 15 秒）：列表里先放一行「整理中」 */
let merging: { id: string; ids: string[] } | null = null;
let updMsg = ''; // 设置里「检查更新」的结果
let installing = false;
const updating = () => installing || S?.updatePhase === 'installing';
const UP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
let refreshing = false;
let topErr = ''; // 刷新 / 删除失败的原因，在标题栏显示 5 秒
const showErr = (text: string) => {
  topErr = text;
  render();
  setTimeout(() => { if (topErr === text) { topErr = ''; render(); } }, 5000);
};
// 详情区分五个槽（头部 / 主内容 / 学情入口 / 课堂回看 / 录音条），各自按键重画：总结到了不重建录音条，报告或回看提醒到了不重建总结输入框
const last = { shell: '', list: '', detail: '', sheet: '', ask: '', dh: '', dm: '', dr: '', dk: '', dp: '' };

const $ = <T extends HTMLElement>(s: string) => app.querySelector<T>(s);
/** 课表 + 正在生成的合并反馈；不算录制的随时录制直接不显示（本机还有录音的照样显示，老师可以自己听） */
function lessons(): Lesson[] {
  const all = (S?.lessons ?? []).filter(l => !(l.kind && l.status === 'empty' && !l.localSec));
  if (failedMerge && !all.some(l => l.id === failedMerge!.id)) all.push(failedMerge);
  if (!merging) return all;
  const m = merging;
  const src = m.ids.map(id => all.find(l => l.id === id)).filter((l): l is Lesson => Boolean(l)).sort((a, b) => a.startAt - b.startAt);
  const last = src.at(-1);
  if (!last) return all;
  const scheduledSrc = src.filter(l => !l.kind);
  const student = scheduledSrc.at(-1)?.student ?? '';
  const studentIds = scheduledSrc.find(l => l.studentIds?.length)?.studentIds;
  const fake: Lesson = {
    ...all.find(l => l.id === m.id),
    id: m.id, date: last.date, start: last.start, end: last.end, startAt: last.startAt, endAt: last.endAt,
    title: `${student || last.title.split(' · ')[0]} · 合并反馈`, topic: last.title.split(' · ')[0], status: 'processing', copied: false, kind: 'merged', student, ...(studentIds?.length ? { studentIds } : {}), sources: m.ids,
  };
  return [...all.filter(l => l.id !== m.id), fake];
}
const lessonOf = (id: string | null) => lessons().find(l => l.id === id);
const swap = (key: keyof typeof last, el: HTMLElement | null, html: string) => {
  if (!el || last[key] === html) return false;
  last[key] = html;
  el.innerHTML = html;
  return true;
};

function render() {
  const s = S!;
  const titlebar = (who: string) => `<div class="titlebar${mac ? ' mac' : ''}" data-tauri-drag-region><span class="name" data-tauri-drag-region>菁仕课堂</span>${who}</div>`;
  if (!s.teacher) {
    closeReview();
    failedMerge = null;
    mergeErr = null;
    sheetOpen = false;
    last.list = last.detail = last.sheet = last.ask = '';
    releasePlayer();
    delAsk = null;
    endAsk = false;
    pick = null;
    swap('shell', app, `${titlebar('')}<div class="login"><div class="login-card"><span class="appicon lg">${MIC_SVG}</span><h1>菁仕课堂</h1><p>用飞书登录后，课表会自动同步，到点自动录课</p>${
      s.loggingIn
        ? '<div class="waiting" role="status"><span class="spin dark"></span>已在浏览器打开飞书授权，完成后会自动回来</div>'
        : '<button class="primary" data-act="login">用飞书登录</button>'
    }</div></div>`);
    return;
  }
  if (swap('shell', app, `${titlebar(`<span class="who" data-tauri-drag-region>${esc(s.teacher.name)} · 飞书已登录</span><button class="upbtn hidden" data-act="install"></button><button class="recbtn" data-act="rec" title="不在课表里的课、会议也能随时录"><i></i><span>开始录制</span></button><button class="riskbtn" data-act="risks-all" title="打开网页端课堂回看">${RISK_ICON}<span>回看</span></button><button class="iconbtn" data-act="refresh" title="刷新课表" aria-label="刷新课表">${REFRESH}</button><button class="iconbtn" data-act="settings" title="设置" aria-label="设置">${GEAR}</button>`)}
    <div class="body"><div class="list" id="list"></div><div class="detail" id="detail"></div></div><div class="sheet hidden" id="sheet"></div><div class="sheet hidden" id="ask"></div>`)) {
    last.list = last.detail = last.sheet = last.ask = '';
  }

  const rows = ordered(lessons(), shanghaiToday());
  if (s.selectedLessonId !== asked) {
    asked = s.selectedLessonId;
    if (asked && lessonOf(asked)) sel = asked;
  }
  if (!lessonOf(sel)) sel = (rows.find(r => r.group === '今天') ?? rows[0])?.lesson.id ?? null;

  const rb = $('[data-act="refresh"]');
  rb?.classList.toggle('busy', refreshing);
  const who = $('.who');
  if (who) who.textContent = topErr || `${s.teacher.name} · 飞书已登录`;
  who?.classList.toggle('err', !!topErr);
  const up = $<HTMLButtonElement>('[data-act="install"]');
  if (up) {
    const v = esc(s.updateReady ?? '');
    up.classList.toggle('hidden', !s.updateReady);
    up.disabled = updating() || !s.updateIdle;
    up.innerHTML = updating() ? '正在更新…' : s.updateIdle ? `${UP}更新到 ${v}` : `下课后可更新到 ${v}`;
  }
  const recBtn = $('[data-act="rec"]');
  if (recBtn) {
    recBtn.classList.toggle('on', recording() && !s.rec.paused);
    recBtn.classList.toggle('paused', recording() && s.rec.paused);
    recBtn.querySelector('span')!.textContent = !recording() ? '开始录制' : s.rec.paused ? '继续录制' : '结束录制';
  }
  if (!recording()) endAsk = false;
  if (sheetOpen || delAsk || endAsk || pick) hidePop(); // 弹窗盖住了总结
  renderList(rows);
  renderDetail(lessonOf(sel));
  renderSheet();
  renderAsk();
  tick(s.rec, at);
}

/** 下课 10 分钟后还没录的课：Rust 不会再自动 / 手动开录，界面不能再显示「待开始」 */
const missed = (l: Lesson) => l.status === 'empty' || (l.status === 'upcoming' && Date.now() > l.endAt + 10 * 60_000);
const EARLY = 30 * 60_000; // 与 engine.rs MANUAL_EARLY 一致
/** 总结能看能复制了：done，或者总结先出、学情还在做 / 学情没成（0.1.16） */
const hasSummary = (l: Lesson) => l.summary != null && (l.status === 'done' || l.phase === 'report' || l.phase === 'report-failed');
/** 会议纪要不发家长，不算「总结未发送」 */
const unsent = (l: Lesson) => hasSummary(l) && !l.copied && !isMeeting(l);
const tag = (l: Lesson) => (l.kind === 'merged' ? `<span class="badge2">${l.sources?.length ?? 0} 节</span>`
  : l.kind && !l.title.startsWith('随时录制') ? `<span class="tag">${isMeeting(l) ? '会议' : '随时录制'}</span>` : '');
/** 合并反馈里的几节（列表里还在的），按上课时间 */
const sourcesOf = (l: Lesson) => (l.sources ?? []).map(id => S!.lessons.find(x => x.id === id)).filter((x): x is Lesson => Boolean(x)).sort((a, b) => a.startAt - b.startAt);
/** 能合并的课（最近 7 天）：已出报告的随时录制（课程），加上课表里的课——指定学生时列这个学生的全部，不指定时只列已出报告的 */
// 「已出报告」以云端给了报告链接为准：断网时从本机恢复的课只知道「传完了」，不能拿来合并
const reported = (x: Lesson) => x.status === 'done' && Boolean(x.reportUrl);
/** 既已出报告又具备可合并条件（排除缺少持久化 studentIds 的历史旧课） */
const mergeableDone = (x: Lesson) => reported(x) && !x.unmergeable;
const mergeable = (anchor: StudentAnchor | null) => {
  const from = addDays(shanghaiToday(), -7);
  const locked = hasStudentAnchor(anchor);
  return S!.lessons.filter(x => x.date >= from && (x.kind === 'adhoc' ? reported(x)
    : !x.kind && x.status !== 'cancelled' && (locked ? sameMergeStudent(x, anchor) : reported(x))));
};
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });

function renderList(rows: ReturnType<typeof ordered>) {
  const s = S!;
  const count = s.lessons.filter(unsent).length;
  let html = '', group = '';
  for (const { lesson: l, label, group: g } of rows) {
    if (g !== group) {
      html += `<div class="group"><span>${g}</span>${!group && count ? `<span class="unsent">${count} 节总结未发送</span>` : ''}</div>`;
      group = g;
    }
    const side =
      l.status === 'recording' && l.id === s.rec.lessonId && s.rec.paused ? '<span class="side pz">已暂停</span>'
      : l.status === 'recording' ? `<span class="side rec num"${l.id === s.rec.lessonId ? ' data-sec' : ''}>${l.id === s.rec.lessonId ? '' : '录制中'}</span>`
      : l.needsName ? '<span class="side">待填主题</span>'
      : l.phase === 'report' ? `<span class="side early">${l.copied ? '学情生成中' : '总结可复制'}</span>`
      : l.pendingUpload && l.uploadIssue ? '<span class="side bad">待补传</span>'
      : l.status === 'processing' ? '<span class="side">整理中</span>'
      : l.phase === 'report-failed' ? `<span class="side bad">${l.copied ? '学情没生成' : '总结可复制'}</span>`
      : l.status === 'failed' ? '<span class="side bad">没能生成</span>'
      : l.status === 'empty' && l.localSec ? `<span class="side">${l.phase === 'little' ? '内容较少' : '待上传'}</span>`
      : missed(l) ? '<span class="side">未录制</span>'
      : l.status === 'upcoming' ? '<span class="side">待开始</span>'
      : l.status === 'cancelled' ? '<span class="side">临时取消</span>'
      : `<span class="side">${unsent(l) ? '<span class="unread" title="总结还没复制"></span>' : ''}</span>`;
    const parts = l.kind === 'merged' ? sourcesOf(l) : [];
    const riskPill = !isMeeting(l) && l.kind !== 'merged' && (l.riskCount ?? 0) > 0
      ? `<span class="risk-dot" title="有 ${l.riskCount} 条 AI 提醒">· ${l.riskCount} 条提醒</span>` : '';
    const time = parts.length ? `<div class="time2 num">${parts.map(x => `${x.date === l.date ? '' : `${x.date.slice(5).replace('-', '/')} `}${esc(x.start)}–${esc(x.end)}`).join(' · ')}</div>`
      : `<div class="time num">${g === '更早' ? `${label} ` : ''}${esc(l.start)}–${esc(l.end)}${riskPill}</div>`;
    html += `<button class="row ${l.id === sel ? 'sel' : ''} ${l.status}" data-id="${esc(l.id)}"><span class="st ${l.status}"></span><span><div class="title">${esc(l.title)}${tag(l)}</div>${time}</span>${side}</button>`;
  }
  swap('list', $('#list'), html);
}

function renderDetail(l: Lesson | undefined) {
  const s = S!;
  if (!l) {
    mountPlayer(null, null, s.rec.online);
    return void swap('detail', $('#detail'), '<p class="empty">最近 7 天和明天都没有课</p>');
  }
  if (swap('detail', $('#detail'), `<div id="dh" data-for="${esc(l.id)}"></div><div id="dm"></div><div id="dr"></div><div id="dk"></div><div id="dp"></div>`)) last.dh = last.dm = last.dr = last.dk = last.dp = '';
  let head = `<h2>${esc(l.title)}${tag(l)}</h2><div class="meta num">${l.date.slice(5).replace('-', '/')} · ${esc(l.start)}–${esc(l.end)}${l.topic ? ` · ${esc(l.topic)}` : ''}</div>`;
  const busy = merging?.id === l.id;
  if (l.kind === 'merged') {
    const parts = sourcesOf(l);
    head = `<div class="dhead"><div><h2>${esc(l.title)}${tag(l)}</h2><div class="meta num">${esc(l.topic)}</div></div>${busy || l.status !== 'done' ? '' : '<button class="ghost sm" data-act="merge-again">重新选课程</button>'}</div>
      <div class="parts"><span class="lab">包含：</span>${parts.map(x => `<button data-goto="${esc(x.id)}">${dateLabel(x.date)} ${esc(x.start)}–${esc(x.end)} ↗</button>`).join('')}</div>`;
  } else if (mergeableDone(l) && (l.kind === 'adhoc' || (!l.kind && l.student))) {
    // 最近 7 天还有别的已出报告且可合并的课（同一个学生的课表课，或随时录制的课）：可以选几节合并一份反馈
    const anchor: StudentAnchor | null = !l.kind && hasStudentAnchor(l) ? { student: l.student, studentIds: l.studentIds } : null;
    const others = mergeable(anchor).filter(x => x.id !== l.id && mergeableDone(x));
    const same = others.filter(x => !x.kind && !l.kind);
    const today = same.filter(x => x.date === l.date).length;
    if (others.length) {
      head = `<div class="dhead"><div>${head}</div><button class="ghost sm" data-act="merge">合并反馈</button></div>
        <p class="hintline">${!same.length ? `最近 7 天还有 ${others.length} 节已出报告的课` : today ? `${l.date === shanghaiToday() ? '今天' : '这天'}和${esc(l.student)}还上了 ${today} 节课，最近 7 天共 ${same.length + 1} 节` : `最近 7 天和${esc(l.student)}还上了 ${same.length} 节课`}，可以选几节合并一份反馈。</p>`;
    }
  } else if (reported(l) && l.unmergeable && !l.kind && l.student) {
    const anchor: StudentAnchor | null = hasStudentAnchor(l) ? { student: l.student, studentIds: l.studentIds } : null;
    if (mergeable(anchor).some(x => x.id !== l.id && reported(x))) {
      head = `${head}<p class="hintline">▲ 这节课待补录学生信息，暂不可合并反馈；回填完成后刷新课表即可合并。</p>`;
    }
  }
  // 本机能回听：结束了、不是正在录、不是合并反馈（0.1.16）
  const player = (l.localSec ?? 0) > 0 && l.kind !== 'merged' && !['recording', 'upcoming', 'cancelled'].includes(l.status);
  let body = '';
  if (l.needsName) {
    body = `<div class="card"><div class="card-h">这段录音是关于什么？ <small>10 分钟不填按「课程」处理</small></div>
      <form class="name-form" data-name="${esc(l.id)}"><input name="topic" maxlength="30" placeholder="例如：教研周会、雅思口语试讲" autocomplete="off" aria-label="主题">
        <span class="seg" role="radiogroup" aria-label="类型"><button type="button" data-kind="adhoc" class="on">课程</button><button type="button" data-kind="meeting">会议</button></span>
        <button class="primary" type="submit">完成</button></form></div>
      ${player ? '' : '<p class="empty">录音在后台上传。选「课程」出家长总结和学情报告，选「会议」出会议纪要。</p>'}`;
  } else if (hasSummary(l)) {
    const copied = flash === l.id;
    const name = isMeeting(l) ? '会议纪要' : '家长总结';
    const retryErr = l.kind === 'merged' && mergeErr?.id === l.id
      ? `<div class="sub err" role="alert" style="margin-bottom:10px">重新合并未成功：${esc(mergeErr.text)} <button class="linkbtn" data-act="merge-err-close">知道了</button></div>`
      : '';
    // 复制放在卡头：窄窗口里总结很长时，不用滚到底就能复制
    body = `${retryErr}<div class="card">
        <div class="card-h"><span>${name} <small>可以直接修改，复制的是改过的版本</small></span>
          <span class="card-act"><span class="num" id="cnt"></span>${l.copied && !copied ? '<span>已复制过</span>' : ''}<button class="primary sm${copied ? ' ok' : ''}" data-act="copy">${copied ? '已复制 ✓' : copyLabel(l)}</button></span></div>
        <textarea class="summary" id="sum" spellcheck="false" aria-label="${name}"></textarea>
      </div>${l.kind === 'merged' ? '<p class="empty">单节课的总结和报告都还在，点上面的课程可以单独看。不要这份合并反馈了，在左边列表里右键删除，单节不受影响。</p>' : ''}`;
  } else if (l.pendingUpload && l.uploadIssue && !l.sharedWait) {
    const network = /超时|连接/.test(l.uploadIssue);
    body = `<div class="hero" role="status"><div class="sub lead">${esc(l.uploadIssue)}，正在自动重试</div>
      <div class="sub">录音留在本机，传齐后再生成总结。请保持应用运行，先别合盖。</div>
      <div class="sub">${network ? '可暂停代理或换手机热点，再点立即补传。' : '如多次未成功，请联系教务并保留本机录音。'}</div>
      <div class="acts"><button class="primary" data-act="retry-upload">立即补传</button></div></div>`;
  } else if (player && (l.status === 'processing' || l.status === 'empty' || missed(l))) {
    body = ''; // 进度、上传、内容太少都在录音条第二行说，不另起一块
  } else if (missed(l)) {
    body = `<div class="hero"><div class="sub lead">这节课没有录音</div><div class="sub">${l.status === 'empty' ? '没有识别到足够的课堂内容' : '下课已超过 10 分钟，不会再自动录制'}</div></div>`;
  } else if (l.status === 'upcoming') {
    body = `<div class="hero"><div class="big num">${esc(l.start)}</div><div class="sub">开课前 3 分钟自动开始录制，你什么都不用做</div>
      <div class="acts">${Date.now() < l.startAt - EARLY
        ? `<span class="sub">${hhmm(l.startAt - EARLY)} 起可以提前手动开始录制</span>`
        : '<button class="primary" data-act="start">现在开始录制</button>'}</div>${
        note?.id === l.id ? `<div class="sub err" role="alert">${esc(note.text)}</div>` : ''}</div>`;
  } else if (l.status === 'recording' && l.id === s.rec.lessonId && s.rec.paused) {
    body = `<div class="hero paused"><div class="big amber num">已暂停 <span data-pz></span></div>
      <div class="sub">这段不录音 · 已录 <span class="num" data-sec></span> · 暂停 10 分钟或听到在讲课会提醒你；暂停到${l.kind ? '开录后 3 小时' : '下课后 30 分钟'}自动结束</div>
      <div class="acts"><button class="primary" data-act="resume">继续录</button><button class="ghost" data-act="stop">结束录制</button></div></div>
      <p class="empty">暂停期间麦克风只看音量、不录音。闲聊不用暂停也不会进家长报告，暂停是为了不留录音。</p>`;
  } else if (l.status === 'recording') {
    body = `<div class="hero rec"><div class="big red num" data-sec></div><div class="sub">${l.kind ? '随时录制 · 结束时再填主题，最长 3 小时' : `正在录制 · 拖堂会接着录，下课后安静 3 分钟会问你是否结束，最晚 ${esc(s.rec.autoStopAt)}`}</div>
      <div class="chips">${l.sharedWait ? `<span class="chip">${SHARED_WAIT}</span>`
        : leftMin(l) > 10 ? '<span class="chip warn">▲ 网络不好，录音存在本机，稍后补传</span>'
        : '<span class="chip">边录边传到云端</span>'}</div>
      <div class="acts"><button class="primary" data-act="pause">暂停</button><button class="ghost" data-act="stop">结束录制</button></div></div>
      <p class="empty">可以关掉这个窗口，录音会继续；屏幕顶部的胶囊会一直陪着你。</p>`;
  } else if (l.kind === 'merged' && l.status !== 'done') {
    const reason = mergeErr?.id === l.id && mergeErr.text ? `：${esc(mergeErr.text)}` : '';
    body = `<div class="hero"><div class="sub lead">${!busy && l.status === 'failed' ? '合并反馈未完成' : '正在合并课堂反馈…'}</div>
      <div class="sub">${busy ? '大约 15 秒；不用重新转写，直接用各节已经整理好的课堂记录' : l.status === 'failed' ? `生成没成功${reason}，可以点「重新选课程」再试一次` : '生成没成功，云端会在 30 分钟内自动重试；也可以点「重新选课程」再试一次'}</div>${busy ? '' : '<div class="acts"><button class="ghost" data-act="merge-again">重新选课程</button></div>'}</div>`;
  } else if (l.status === 'failed') {
    body = `<div class="hero"><div class="sub lead">没能生成总结</div><div class="sub">已经自动重试 3 次。${player ? '录音在这台电脑上，可以先听一下；' : '录音还在，'}已通知管理员处理，好了会发到你的飞书</div></div>`;
  } else if (l.status === 'processing' && l.uploadFailed) {
    body = '<div class="hero"><div class="sub lead">录音上传未完成</div><div class="sub">录音仍在这台电脑上，请联系教务处理</div></div>';
  } else if (l.status === 'processing' && l.sharedWait) {
    body = `<div class="hero"><div class="sub lead">${SHARED_WAIT}</div></div>`;
  } else if (l.status === 'processing' && l.pendingUpload) {
    const left = leftMin(l), total = Math.ceil((l.audioSec ?? 0) / 60), got = Math.min(total, Math.floor((l.cloudSec ?? 0) / 60));
    body = s.rec.online
      ? `<div class="hero"><div class="sub lead"><span class="spin dark" style="display:inline-block;vertical-align:-2px;margin-right:8px"></span>${left ? `正在上传最后 ${left} 分钟…` : '正在确认录音…'}</div><div class="sub">请保持联网，等录音上传完成再合盖</div></div>`
      : `<div class="hero"><div class="sub lead">录音已存本机，上传尚未完成</div><div class="sub">${total ? `云端已收到 ${got}/${total} 分钟，` : ''}请保持菁仕课堂运行，联网后会自动补传</div><div class="sub">进度不动时可换手机热点，等传完再合盖</div></div>`;
  } else if (l.status === 'processing') {
    body = '<div class="hero"><div class="sub lead">录音已到云端，正在整理</div><div class="sub">总结好了会发到你的飞书，一般 5 分钟内；回到这里也会自动更新</div></div>';
  } else if (l.status === 'cancelled') {
    body = '<div class="hero"><div class="sub lead">这节课在课表上标了「临时取消」</div><div class="sub">不会自动录制</div></div>';
  }
  // 学情入口：总结先出时占位，好了换成入口
  const report = l.status === 'done' && l.reportUrl ? `<section class="card report-cta" aria-label="${isMeeting(l) ? '会议纪要网页' : '完整课堂学情报告'}">
        ${isMeeting(l) ? '<div><h3>会议纪要网页</h3><p>决定、待办、议题时间分布与发言占比 · 支持下载 PDF</p></div>'
          : l.kind === 'merged' ? `<div><h3>合并的课堂学情报告</h3><p>${l.sources?.length ?? 0} 节课的学习内容、时间分布、掌握情况与课后建议 · 支持下载 PDF</p></div>`
          : '<div><h3>完整课堂学情报告</h3><p>学习内容、时间分布、掌握情况与课后建议 · 支持下载 PDF</p></div>'}
        <button class="primary cta" data-act="report">${isMeeting(l) ? '查看纪要网页' : '查看完整报告'} <span aria-hidden="true">↗</span></button>
      </section>`
    : l.phase === 'report' ? '<section class="card report-wait" role="status"><span class="spin dark"></span><span>学情报告生成中，好了会出现在这里</span></section>'
    : l.phase === 'report-failed' ? '<section class="card report-wait"><span>▲ 学情报告没能生成，已通知管理员；总结可以先用</span></section>' : '';
  // 换电脑 / 本机已清理：只在课表课结束 7 天内、老师可能在找录音时轻轻说一句
  const away = !player && !l.kind && ['processing', 'done', 'failed'].includes(l.status) && Date.now() - l.endAt < 7 * 86_400_000;
  swap('dh', $('#dh'), head);
  if (!l.needsName && !isMeeting(l) && (player || ['done', 'failed', 'processing'].includes(l.status))) {
    body += '<section class="card report-cta"><div><h3>手动分课</h3><p>连堂未自动切分或合并未完成时，可按时间轴切开并分别导出音频。</p></div><button class="ghost" data-act="split">手动分课</button></section>';
  }
  const changed = swap('dm', $('#dm'), body);
  swap('dr', $('#dr'), report);
  // 独立第 5 槽 #dk：与 #dm 总结编辑框彻底隔离，刷新 riskCount 变化绝不打断输入光标
  const riskCard = !isMeeting(l) && l.kind !== 'merged' && (l.riskCount ?? 0) > 0
    ? `<section class="card report-cta risk-cta" aria-label="课堂回看"><div><h3>课堂回看</h3><p>有 ${l.riskCount} 条 AI 提醒，点击回听原音判断</p></div><button class="ghost" data-act="risks">查看 <span aria-hidden="true">↗</span></button></section>`
    : '';
  swap('dk', $('#dk'), riskCard);
  swap('dp', $('#dp'), player ? `<!--${playerKey(l)}-->${playerHtml(l)}` : away ? '<p class="pl-none">这台电脑上没有这节课的录音</p>' : '');
  mountPlayer($('#dp'), player ? l : null, s.rec.online);
  // 总结文本不进 key：老师正在输入时，服务端回推不会冲掉光标。
  const ta = $<HTMLTextAreaElement>('#sum');
  const text = drafts.get(l.id) ?? l.summary ?? '';
  if (ta && (changed || (document.activeElement !== ta && ta.value !== text))) { ta.value = text; fit(ta); }
}

const copyLabel = (l?: Lesson) => (isMeeting(l) ? '复制纪要' : '复制总结');

/** 高度跟着内容走。先设 auto 时内容会瞬间变矮，外层滚动位置被夹回去（Windows 上看得出输入框跳动），所以量完把滚动位置还原 */
function fit(ta: HTMLTextAreaElement) {
  const boxes = [$('#detail'), $('.body')].filter(Boolean).map(b => [b!, b!.scrollTop] as const);
  ta.style.height = 'auto';
  ta.style.height = `${ta.scrollHeight}px`;
  for (const [b, top] of boxes) b.scrollTop = top;
  $('#cnt')!.textContent = `${ta.value.length} 字`;
}

function renderSheet() {
  const s = S!;
  const el = $('#sheet');
  el?.classList.toggle('hidden', !sheetOpen);
  if (!sheetOpen) return;
  swap('sheet', el, `<div class="panel" role="dialog" aria-label="设置">
    <div class="set"><div class="lab"><b>麦克风</b><span>说句话试试，绿条会跳</span><div class="meter"><i id="meter"></i></div></div>
      <select data-act="mic" aria-label="麦克风">${s.mics.map(m => `<option value="${esc(m)}"${m === s.mic ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select></div>
    <div class="set"><div class="lab"><b>悬浮录制按钮</b><span>不在课表里的会议、试讲也能随时录</span></div><button class="switch${s.fab ? '' : ' off'}" data-act="fab" role="switch" aria-checked="${s.fab}" aria-label="悬浮录制按钮"></button></div>
    <div class="set"><div class="lab"><b>开机自动启动</b><span>关掉后，没打开 App 就不会自动录课</span></div><button class="switch${s.autostart ? '' : ' off'}" data-act="autostart" role="switch" aria-checked="${s.autostart}" aria-label="开机自动启动"></button></div>
    <div class="set"><div class="lab"><b>版本 ${esc(s.version ?? '')}</b><span>${esc(updMsg || '每天自动检查，有新版本会在下课后提示你')}</span></div>${s.updateReady
      ? `<button class="primary sm" data-act="install"${updating() || !s.updateIdle ? ' disabled' : ''}>${s.updateIdle ? '' : '下课后可'}更新到 ${esc(s.updateReady)}</button>`
      : `<button class="ghost sm" data-act="update"${updMsg === '正在检查…' ? ' disabled' : ''}>检查更新</button>`}</div>
    <div class="set"><div class="lab"><b>${esc(s.teacher!.name)}</b><span>飞书账号</span></div><button class="logout" data-act="logout">退出登录</button></div>
    <div class="foot"><button class="ghost" data-act="close-settings">完成</button></div>
  </div>`);
}

const recording = () => ['recording', 'paused', 'confirm', 'warn', 'quiet', 'ending'].includes(S?.rec.mode ?? '');

/** 窗口里的弹窗：右键「删除」确认、「结束录制」确认（按住 1 秒）、合并反馈选课 */
function renderAsk() {
  const el = $('#ask');
  const l = lessonOf(delAsk);
  if (!l) delAsk = null;
  const html = l ? deleteAsk(l) : endAsk ? endPanel() : pick ? pickPanel(pick) : '';
  el?.classList.toggle('hidden', !html);
  if (html) swap('ask', el, html);
  else last.ask = '';
}

function deleteAsk(l: Lesson) {
  const extra = l.kind === 'merged' ? '只删除这份合并反馈，单节课的总结和报告都保留。'
    : l.status === 'recording' ? '正在录的音会立即停止并丢弃，不会生成总结。'
    : l.status === 'processing' || l.status === 'failed' ? '录音和正在生成的总结都会放弃。' : '';
  return `<div class="panel ask" role="alertdialog" aria-label="删除确认">
    <h3>删除「${esc(l.title)}」？</h3>
    <p>${l.kind === 'merged' ? '' : '只从菁仕课堂里删除，不会改课表。'}${extra}删除后不能恢复。</p>
    <div class="foot"><button class="ghost" data-act="delete-cancel">取消</button><button class="primary danger" data-act="delete-ok">删除</button></div>
  </div>`;
}

function endPanel() {
  const adhoc = Boolean(lessonOf(S!.rec.lessonId)?.kind);
  return `<div class="panel ask" role="alertdialog" aria-label="结束确认"><h3>${adhoc ? '结束这段录制？' : '结束这节课的录制？'}</h3>
    <p class="num">已录 <span data-sec></span>。结束后录音提交整理，${adhoc ? '这段' : '这节课'}不能再接着录。</p>
    <div class="foot">${S!.rec.paused ? '' : '<button class="linkbtn left" data-act="end-pause">只是想停一会儿？改成暂停</button>'}<button class="ghost sm hold light" data-hold><span>按住 1 秒结束</span></button><button class="primary sm" data-act="end-cancel">${S!.rec.paused ? '保持暂停' : '继续录'}</button></div>
    <div class="hint">按住按钮 1 秒才会结束，误点、连点都不会结束；按 Esc 或点外面取消。</div></div>`;
}

/** 选课：最近 7 天能合并的课，已出报告且非待补录旧课的才能勾；当前这节和同一天的默认勾上。课表课只能是同一个学生，随时录制不限 */
function pickPanel(p: NonNullable<typeof pick>) {
  const rank = (x: Lesson) => (x.status !== 'done' || x.unmergeable ? 2 : x.id === p.current ? 0 : 1);
  const rows = mergeable(p.anchor).sort((a, b) => rank(a) - rank(b) || b.startAt - a.startAt);
  const who: StudentAnchor | null = hasStudentAnchor(p.anchor) ? p.anchor : (rows.find(x => !x.kind && p.picked.has(x.id)) ?? null);
  const can = (x: Lesson) => mergeableDone(x) && (Boolean(x.kind) || !hasStudentAnchor(who) || sameMergeStudent(x, who));
  const locked = hasStudentAnchor(p.anchor);
  const name = (x: Lesson) => (x.kind ? x.title : locked ? '' : x.student ?? '');
  const note = (x: Lesson) => (x.id === p.current ? '这节' : x.unmergeable ? '待补录学生信息' : x.status === 'done' ? '' : x.status === 'processing' ? '整理中' : x.status === 'recording' ? '录制中' : missed(x) ? '没有录音' : '还没上');
  const pickedIds = rows.filter(x => p.picked.has(x.id)).map(x => x.id);
  const n = pickedIds.length;
  const changedSources = Boolean(p.mergeId && p.origSources && !sameSourceIds(p.origSources, pickedIds));
  return `<div class="panel ask pick" role="dialog" aria-label="合并反馈"><h3>合并反馈</h3>
    <div class="keep"><b>每节课自己的反馈都会保留。</b>${changedSources ? '已调整所选课程，将另存为新的合并反馈，原合并报告与家长链接保留。' : '合并后另外多出一份，不会替换或改动单节的总结和报告。'}</div>
    <div class="picks">${rows.map(x => `<label class="${can(x) ? '' : 'off'}"><input type="checkbox" data-pick="${esc(x.id)}"${p.picked.has(x.id) ? ' checked' : ''}${can(x) ? '' : ' disabled'}><span class="num">${dateLabel(x.date)} ${esc(x.start)}–${esc(x.end)}</span>${name(x) ? `<span class="who">${esc(name(x))}</span>` : ''}<span class="pn">${note(x)}</span></label>`).join('')}</div>
    <div class="foot"><button class="ghost sm" data-act="merge-cancel">取消</button><button class="primary sm" data-act="merge-ok"${n < 2 || n > 8 ? ' disabled' : ''}>${changedSources ? `另存合并 ${n} 节` : `合并 ${n} 节`}</button></div></div>`;
}

function openPick(l: Lesson) {
  if (l.kind === 'merged') {
    const anchor: StudentAnchor | null = hasStudentAnchor(l) ? { student: l.student, studentIds: l.studentIds } : null;
    const valid = (l.sources ?? []).filter(id => { const row = lessonOf(id); return Boolean(row && mergeableDone(row)); });
    pick = { mergeId: l.id, origSources: [...(l.sources ?? [])], anchor, current: null, picked: new Set(valid) };
  } else {
    const anchor: StudentAnchor | null = !l.kind && hasStudentAnchor(l) ? { student: l.student, studentIds: l.studentIds } : null;
    const picked = mergeable(anchor).filter(x => x.id === l.id || (mergeableDone(x) && x.date === l.date && Boolean(x.kind) === Boolean(l.kind)));
    pick = { mergeId: null, origSources: null, anchor, current: l.id, picked: new Set(picked.map(x => x.id)) };
  }
  render();
}

function submitPick() {
  if (!pick) return;
  const all = S!.lessons;
  const ids = [...pick.picked].filter(id => all.some(x => x.id === id && mergeableDone(x)))
    .sort((a, b) => all.find(x => x.id === a)!.startAt - all.find(x => x.id === b)!.startAt);
  if (ids.length < 2) return;
  const existing = pick.mergeId ? { id: pick.mergeId, sources: pick.origSources ?? [] } : null;
  const { id } = resolveMergeTargetId(existing, ids, () => `merged-${[...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('')}`);
  pick = null;
  mergeErr = null;
  merging = { id, ids };
  if (sel) flushSave(sel);
  sel = id;
  drafts.delete(id);
  render();
  const attempted = lessonOf(id);
  call('merge_lessons', { mergeId: id, lessonIds: ids }).then(() => {
    if (mergeErr?.id === id) mergeErr = null;
  }, err => {
    const text = String(err);
    mergeErr = { id, text };
    if (attempted && S?.teacher && ids.every(source => S!.lessons.some(l => l.id === source))) {
      failedMerge = { ...attempted, status: 'failed' };
    }
    showErr(text);
  }).finally(() => { merging = null; render(); });
}

function setSheet(open: boolean) {
  if (open === sheetOpen || !S?.teacher) return;
  sheetOpen = open;
  void call(open ? 'start_level_preview' : 'stop_level_preview');
  render();
}

function flushSave(id: string) {
  clearTimeout(saveTimer);
  const text = drafts.get(id);
  if (text !== undefined) void inOrder('save_summary', { lessonId: id, text });
}

app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  const kind = t.closest<HTMLElement>('[data-kind]');
  if (kind) return void kind.parentElement!.querySelectorAll('[data-kind]').forEach(b => b.classList.toggle('on', b === kind));
  const row = t.closest<HTMLElement>('.row');
  if (row) {
    if (sel) flushSave(sel);
    sel = row.dataset.id!;
    flash = null;
    delAsk = null;
    if (lessonOf(sel)?.status === 'processing') void call('peek_status'); // 总结可能先出来了：30 秒内拉过就等满 30 秒再拉
    return render();
  }
  if (t.id === 'ask') { delAsk = null; endAsk = false; pick = null; return render(); }
  const goto = t.closest<HTMLElement>('[data-goto]')?.dataset.goto;
  if (goto && lessonOf(goto)) {
    if (sel) flushSave(sel);
    sel = goto;
    flash = null;
    return render();
  }
  if (t.classList.contains('sheet')) return setSheet(false);
  const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
  if (!act || !S) return;
  const lessonId = sel;
  if (act === 'login') void call('login');
  else if (act === 'settings') setSheet(true);
  else if (act === 'retry-upload' && lessonId) void call('retry_upload', { lessonId }).catch(err => showErr(String(err)));
  else if (act === 'refresh') {
    if (refreshing) return;
    refreshing = true;
    topErr = '';
    render();
    call('refresh_lessons').catch(err => showErr(String(err))).finally(() => { refreshing = false; render(); });
  }
  else if (act === 'delete-cancel') { delAsk = null; render(); }
  else if (act === 'delete-ok') {
    const id = delAsk;
    delAsk = null;
    render();
    if (!id) return;
    if (id === sel) clearTimeout(saveTimer);
    drafts.delete(id);
    call('delete_lesson', { lessonId: id }).catch(err => showErr(String(err)));
  }
  else if (act === 'rec') {
    if (!recording()) void call('start_adhoc').catch(err => showErr(String(err)));
    else if (S.rec.paused) void call('resume_recording');
    else { endAsk = true; render(); }
  }
  else if (act === 'update') {
    updMsg = '正在检查…';
    render();
    call<string>('check_update').then(m => { updMsg = m; }, err => { updMsg = String(err); }).finally(render);
  }
  else if (act === 'install') {
    installing = true;
    render();
    call('install_update').catch(err => { installing = false; showErr(String(err)); });
  }
  else if (act === 'close-settings') setSheet(false);
  else if (act === 'autostart') void call('set_autostart', { enabled: !S.autostart });
  else if (act === 'fab') void call('set_fab', { enabled: !S.fab });
  else if (act === 'logout') void call('logout');
  else if (act === 'start') {
    note = null;
    call('start_recording', { lessonId }).catch(err => { note = { id: lessonId!, text: String(err) }; render(); });
  }
  else if (act === 'stop') { endAsk = true; render(); }
  else if (act === 'pause') void call('pause_recording');
  else if (act === 'resume') void call('resume_recording');
  else if (act === 'end-pause') { endAsk = false; render(); void call('pause_recording'); }
  else if (act === 'end-cancel') { endAsk = false; render(); }
  else if (act === 'split') { const l = lessonOf(sel); if (l) { releasePlayer(); openReview(l, lessons()); } }
  else if (act === 'merge' || act === 'merge-again') { const l = lessonOf(sel); if (l) openPick(l); }
  else if (act === 'merge-err-close') { mergeErr = null; render(); }
  else if (act === 'merge-cancel') { pick = null; render(); }
  else if (act === 'merge-ok') submitPick();
  else if (act === 'report') void call('open_report', { lessonId });
  else if (act === 'risks') void call('open_risks', { lessonId });
  else if (act === 'risks-all') void call('open_risks', { lessonId: null });
  else if (act === 'copy') {
    const ta = $<HTMLTextAreaElement>('#sum');
    clearTimeout(saveTimer);
    void inOrder('copy_summary', { lessonId, text: ta?.value ?? '' }).then(() => {
      flash = lessonId; // 草稿留到服务端回推同样的文本时再清
      render();
    });
  }
});

app.addEventListener('change', e => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.act === 'mic') void call('switch_mic', { name: t.value });
  if (t.dataset.pick && pick) {
    if (t.checked) pick.picked.add(t.dataset.pick);
    else pick.picked.delete(t.dataset.pick);
    render();
  }
});
// 结束后选中刚结束的这节：老师在看别的课时点顶栏结束，眼前的录音条也要是这一节的
holdToEnd(app, () => { endAsk = false; if (S?.rec.lessonId) { if (sel) flushSave(sel); sel = S.rec.lessonId; } render(); void call('end_recording'); });

app.addEventListener('input', e => {
  const ta = e.target as HTMLTextAreaElement;
  if (ta.id !== 'sum' || !sel) return;
  const id = sel;
  drafts.set(id, ta.value);
  fit(ta);
  if (flash === id) { flash = null; const b = $('[data-act="copy"]'); if (b) { b.textContent = copyLabel(lessonOf(id)); b.classList.remove('ok'); } }
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void inOrder('save_summary', { lessonId: id, text: ta.value }), 800);
});

// 随时录制填主题（主窗口里的那份表单，和胶囊上的是同一件事）
app.addEventListener('submit', e => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const topic = (form.elements.namedItem('topic') as HTMLInputElement).value;
  const kind = form.querySelector<HTMLElement>('[data-kind].on')?.dataset.kind ?? 'adhoc';
  void call('name_adhoc', { lessonId: form.dataset.name, topic, kind });
});

// ---------- 划词全文替换：总结里同一个词反复识别错时，选中它，一次全部改掉 ----------
const pop = document.body.appendChild(document.createElement('div'));
pop.className = 'replace hidden';
let picked = '';
const hidePop = () => { picked = ''; pop.classList.add('hidden'); };
const short = (t: string) => (t.length > 12 ? `${t.slice(0, 12)}…` : t).replace(/\n/g, '↵');

/** textarea 里某个字符位置在屏幕上的坐标（镜像一个同样排版的 div 量出来） */
function caretXY(ta: HTMLTextAreaElement, pos: number) {
  const cs = getComputedStyle(ta);
  const m = document.body.appendChild(document.createElement('div'));
  for (const k of ['font', 'fontSize', 'fontFamily', 'fontWeight', 'lineHeight', 'letterSpacing', 'padding', 'border', 'boxSizing', 'wordBreak', 'overflowWrap'] as const) m.style[k] = cs[k];
  Object.assign(m.style, { position: 'fixed', visibility: 'hidden', whiteSpace: 'pre-wrap', width: `${ta.offsetWidth}px`, left: '0', top: '0' });
  m.textContent = ta.value.slice(0, pos);
  const mark = m.appendChild(document.createElement('span'));
  mark.textContent = '​';
  const r = ta.getBoundingClientRect();
  const xy = { x: r.left + mark.offsetLeft, y: r.top + mark.offsetTop + mark.offsetHeight - ta.scrollTop };
  m.remove();
  return xy;
}

function place(el: HTMLElement, x: number, y: number) {
  el.style.left = `${Math.max(8, Math.min(x, innerWidth - el.offsetWidth - 8))}px`;
  el.style.top = `${Math.max(8, Math.min(y, innerHeight - el.offsetHeight - 8))}px`;
}

/** 鼠标拖选、双击、Shift+方向键、全选，只要总结里有选中的字就弹出 */
function checkPick() {
  const ta = $<HTMLTextAreaElement>('#sum');
  if (!ta || document.activeElement !== ta) return;
  const text = ta.value.slice(ta.selectionStart, ta.selectionEnd);
  if (!text.trim()) return hidePop();
  if (text === picked && !pop.classList.contains('hidden')) return;
  picked = text;
  pop.innerHTML = `<button data-r="open">全部替换 · ${ta.value.split(text).length - 1} 处</button>`;
  pop.classList.remove('hidden');
  const { x, y } = caretXY(ta, ta.selectionEnd);
  place(pop, x - 20, y + 6);
}
document.addEventListener('mouseup', () => setTimeout(checkPick));
app.addEventListener('keyup', e => { if ((e.target as HTMLElement).id === 'sum') checkPick(); });
app.addEventListener('select', e => { if ((e.target as HTMLElement).id === 'sum') checkPick(); }, true);

pop.addEventListener('mousedown', e => { if ((e.target as HTMLElement).tagName === 'BUTTON') e.preventDefault(); }); // 不让 textarea 丢掉选区
pop.addEventListener('click', e => {
  const r = (e.target as HTMLElement).closest<HTMLElement>('[data-r]')?.dataset.r;
  const ta = $<HTMLTextAreaElement>('#sum');
  if (!ta || !picked) return hidePop();
  if (r === 'open') {
    const n = ta.value.split(picked).length - 1;
    const field = picked.includes('\n') ? `<textarea rows="3" aria-label="替换成">${esc(picked)}</textarea>` : `<input value="${esc(picked)}" aria-label="替换成">`;
    pop.innerHTML = `<form><label>把 ${n} 处「${esc(short(picked))}」改成</label>${field}<button class="primary" data-r="go">全部替换</button></form>`;
    const input = pop.querySelector<HTMLInputElement>('input,textarea')!;
    place(pop, pop.offsetLeft, pop.offsetTop);
    input.focus();
    input.select();
  }
});
pop.addEventListener('submit', e => {
  e.preventDefault();
  const ta = $<HTMLTextAreaElement>('#sum');
  const to = pop.querySelector<HTMLInputElement>('input,textarea')!.value;
  if (ta && picked && to !== picked) replaceAll(ta, picked, to);
  hidePop();
});

/** 用 insertText 整段替换，Cmd/Ctrl+Z 能撤销；会触发 input，草稿和自动保存照常走 */
function replaceAll(ta: HTMLTextAreaElement, from: string, to: string) {
  const at = ta.selectionStart;
  const before = ta.value.slice(0, at).split(from).length - 1; // 光标前有几处，替换后光标跟着挪
  const next = ta.value.split(from).join(to);
  const boxes = [$('#detail'), $('.body')].filter(Boolean).map(b => [b!, b!.scrollTop] as const);
  ta.focus();
  ta.select();
  if (!document.execCommand('insertText', false, next)) {
    ta.value = next;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const caret = at + before * (to.length - from.length);
  ta.setSelectionRange(caret, caret + to.length);
  for (const [b, top] of boxes) b.scrollTop = top;
}

// ---------- 右键课程 → 删除 ----------
const menu = document.body.appendChild(document.createElement('div'));
menu.className = 'ctx hidden';
menu.innerHTML = '<button data-m="delete">删除</button>';
let menuId: string | null = null;
const hideMenu = () => { menuId = null; menu.classList.add('hidden'); };
app.addEventListener('contextmenu', e => {
  const row = (e.target as HTMLElement).closest<HTMLElement>('.row');
  if (!row) return;
  e.preventDefault();
  menuId = row.dataset.id!;
  menu.classList.remove('hidden');
  place(menu, e.clientX, e.clientY);
});
menu.addEventListener('click', () => {
  delAsk = menuId;
  hideMenu();
  render();
});

document.addEventListener('mousedown', e => {
  if (!pop.contains(e.target as Node)) hidePop();
  if (!menu.contains(e.target as Node)) hideMenu();
});
app.addEventListener('input', e => { if ((e.target as HTMLElement).id === 'sum') hidePop(); });
document.addEventListener('scroll', () => { hideMenu(); if (!pop.contains(document.activeElement)) hidePop(); }, true);

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  hidePop();
  hideMenu();
  if (delAsk || endAsk || pick) { delAsk = null; endAsk = false; pick = null; render(); }
  setSheet(false);
});
window.addEventListener('beforeunload', () => { if (sel) flushSave(sel); });

subscribe(s => {
  if (S?.teacher && (S.teacher.id !== s.teacher?.id || S.teacher.name !== s.teacher?.name)) {
    closeReview();
    failedMerge = null;
    mergeErr = null;
  }
  if (failedMerge && s.lessons.some(l => l.id === failedMerge!.id)) failedMerge = null;
  // 服务端已经是草稿内容时，草稿完成使命。
  for (const l of s.lessons) if (drafts.get(l.id) === l.summary) drafts.delete(l.id);
  S = s;
  at = Date.now();
  render();
});
void on('open-settings', () => setSheet(true));
onLevel(level => {
  const m = sheetOpen && $('#meter');
  if (m) m.style.width = `${Math.min(100, 4 + level * 90)}%`;
});
setInterval(() => S && tick(S.rec, at), 1000);
setInterval(() => S?.teacher && render(), 30_000); // 「可提前开录」「未录制」随时间变化；render 有 diff，没变不动 DOM
