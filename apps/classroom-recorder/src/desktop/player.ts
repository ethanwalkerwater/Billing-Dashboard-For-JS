// 录音条：本机回听这节课的录音。<audio> 不进 DOM（模块级对象），详情区怎么重画都不打断声音；DOM 每次只从它的状态重画。
import { call, type Lesson } from './bridge';
import { esc } from './format';
import { clock, playerNote, type LocalInfo } from './player-note';

const SPEEDS = [1, 1.5, 2];
const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>';

let audio: HTMLAudioElement | null = null;
let url = '';
let forId = ''; // audio 是哪节课的（正在读的也算：读的时候切走要作废）
let seq = 0; // 读音频的请求序号：切走后迟到的结果丢掉
let loading = false;
let failed = '';
let rate = 1;
let info: LocalInfo | null = null;
let infoFor = '';
let infoSeq = 0;
let lesson: Lesson | null = null;
let online = true;
let el: HTMLElement | null = null;
let noteHtml = ''; // 第二行只在内容变了时重画：播放中每秒更新进度，不能把老师正在用键盘选中的「点这里听」按钮换掉
let dragging = false;
let wantAt = 0; // 拖波形时最后指到的位置：第一次拖、录音还没读完时，读完就跳到这里

/** 录音条的结构键：课程、可播时长变了才重建（总结、报告、上传进度到达都不重建） */
export const playerKey = (l: Lesson) => `${l.id}|${l.localSec ?? 0}`;

export function playerHtml(l: Lesson) {
  const total = clock(l.localSec ?? 0);
  return `<section class="player" data-player="${esc(l.id)}" aria-label="本节录音">
    <div class="pl-row">
      <button class="pl-play" data-pl="play" aria-label="播放">${PLAY}</button>
      <div class="pl-wave" data-pl="wave" role="slider" tabindex="0" aria-label="播放进度" aria-valuemin="0" aria-valuemax="${l.localSec ?? 0}" aria-valuenow="0" aria-valuetext="已播放 0 秒，共 ${esc(total)}"><canvas></canvas></div>
      <span class="pl-time num"><b data-pl="now">0:00</b><span> / <span data-pl="total">${esc(total)}</span></span></span>
      <button class="pl-rate num" data-pl="rate" aria-label="播放速度 1 倍">1x</button>
    </div>
    <div class="pl-note" data-pl="note" hidden></div>
  </section>`;
}

/** 切课、删除、退出登录：停下并释放 */
export function releasePlayer() {
  seq++;
  infoSeq++;
  audio?.pause();
  if (url) URL.revokeObjectURL(url);
  audio = null;
  url = '';
  forId = '';
  loading = false;
  failed = '';
  info = null;
  infoFor = '';
}

/** 每次详情渲染后调用：绑定到当前这条录音条（没有就传 null），刷新动态部分 */
export function mountPlayer(container: HTMLElement | null, l: Lesson | null, isOnline: boolean) {
  if (forId && l?.id !== forId) releasePlayer();
  lesson = l;
  online = isOnline;
  const next = container?.querySelector<HTMLElement>('.player') ?? null;
  if (next !== el) noteHtml = '';
  el = next;
  if (!el || !l) return;
  if (infoFor !== l.id) {
    infoFor = l.id;
    info = null;
    const mine = ++infoSeq;
    call<LocalInfo>('local_info', { lessonId: l.id }).then(v => { if (mine === infoSeq) { info = v; update(); } }, () => {});
  }
  update();
}

function now() {
  return audio?.currentTime ?? 0;
}
function total() {
  return audio && Number.isFinite(audio.duration) ? audio.duration : info?.sec ?? lesson?.localSec ?? 0;
}

function update() {
  if (!el || !lesson) return;
  const playing = Boolean(audio && !audio.paused);
  const btn = el.querySelector<HTMLButtonElement>('[data-pl="play"]')!;
  btn.innerHTML = loading ? '<span class="spin"></span>' : playing ? PAUSE : PLAY;
  btn.setAttribute('aria-label', loading ? '正在读取录音' : playing ? '暂停' : '播放');
  btn.classList.toggle('on', playing);
  el.querySelector('[data-pl="now"]')!.textContent = clock(now());
  el.querySelector('[data-pl="total"]')!.textContent = clock(total());
  const r = el.querySelector<HTMLButtonElement>('[data-pl="rate"]')!;
  r.textContent = `${rate}x`;
  r.setAttribute('aria-label', `播放速度 ${rate} 倍`);
  const wave = el.querySelector<HTMLElement>('[data-pl="wave"]')!;
  wave.setAttribute('aria-valuemax', String(Math.round(total())));
  wave.setAttribute('aria-valuenow', String(Math.round(now())));
  wave.setAttribute('aria-valuetext', `已播放 ${spoken(now())}，共 ${spoken(total())}`);
  draw(wave.querySelector('canvas')!);
  const noteEl = el.querySelector<HTMLElement>('[data-pl="note"]')!;
  const n = failed ? { text: failed, warn: true, retry: true } : playerNote(lesson, info, online);
  const html = !n ? '' : 'seek' in n && n.seek !== undefined
    ? `<button class="link" data-pl="seek" data-at="${n.seek}">${esc(n.text)}</button>`
    : `${esc(n.text)}${'retry' in n ? ' <button class="link" data-pl="retry">重试</button>' : ''}`;
  if (html !== noteHtml) {
    noteHtml = html;
    noteEl.hidden = !n;
    noteEl.className = `pl-note${n?.warn ? ' warn' : ''}`;
    noteEl.innerHTML = html;
  }
}

const spoken = (s: number) => {
  const t = Math.floor(s), m = Math.floor(t / 60), sec = t % 60;
  return m ? `${m} 分 ${sec} 秒` : `${sec} 秒`;
};

/** 波形：每根柱子取它覆盖的那几秒的平均电平（取最大值整条都一样高，看不出起伏）；已播放的部分用强调色。没有电平（旧录音）画一条细进度线 */
function draw(canvas: HTMLCanvasElement) {
  const box = canvas.parentElement!;
  const dpr = window.devicePixelRatio || 1;
  const w = box.clientWidth, h = box.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const c = canvas.getContext('2d')!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  const cs = getComputedStyle(box);
  const on = cs.getPropertyValue('--accent').trim() || '#2f6bff';
  const off = cs.getPropertyValue('--wave-off').trim() || '#d5d9e0';
  const p = total() ? Math.min(1, now() / total()) : 0;
  const levels = info?.levels ?? [];
  if (!levels.length) {
    c.fillStyle = off;
    c.fillRect(0, h / 2 - 1.5, w, 3);
    c.fillStyle = on;
    c.fillRect(0, h / 2 - 1.5, w * p, 3);
    return;
  }
  const step = 3, bar = 2, n = Math.max(1, Math.floor(w / step));
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i / n) * levels.length), b = Math.max(a + 1, Math.floor(((i + 1) / n) * levels.length));
    let v = 0;
    for (let k = a; k < b; k++) v += levels[k] ?? 0;
    v /= b - a;
    const bh = Math.max(2, (v / 100) * (h - 2));
    c.fillStyle = (i + 0.5) / n <= p ? on : off;
    c.fillRect(i * step, (h - bh) / 2, bar, bh); // 不用 roundRect：macOS 11/12 的 WebKit 没有
  }
}

async function load(): Promise<boolean> {
  if (!lesson || loading) return false;
  if (audio && forId === lesson.id) return true;
  const id = lesson.id;
  const mine = ++seq;
  forId = id; // 读之前就记下是哪节：读的时候切到别的课，mountPlayer 会作废这次读取
  loading = true;
  failed = '';
  update();
  try {
    const buf = await call<ArrayBuffer>('local_audio', { lessonId: id });
    if (mine !== seq) return false;
    url = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
    audio = new Audio(url);
    // 读的时候顺带校验了每一段：重新取一次概况，坏段、实际可播时长以这次为准
    const again = ++infoSeq;
    call<LocalInfo>('local_info', { lessonId: id }).then(v => { if (again === infoSeq) { info = v; update(); } }, () => {});
    audio.playbackRate = rate;
    audio.preservesPitch = true;
    for (const ev of ['timeupdate', 'play', 'pause', 'ended', 'loadedmetadata', 'seeked']) audio.addEventListener(ev, update);
    return true;
  } catch {
    if (mine === seq) {
      failed = '读不到本机录音';
      forId = '';
    }
    return false;
  } finally {
    if (mine === seq) {
      loading = false;
      update();
    }
  }
}

async function toggle() {
  if (loading) return;
  if (!(await load()) || !audio) return;
  if (audio.paused) await audio.play().catch(() => { failed = '这段录音播放不了'; update(); });
  else audio.pause();
}

async function seek(sec: number, play = false) {
  wantAt = sec;
  if (!(await load()) || !audio) return;
  audio.currentTime = Math.max(0, Math.min(wantAt, total() - 0.1));
  if (play && audio.paused) await audio.play().catch(() => {});
  update();
}

// 事件挂在 document 上：录音条的 DOM 会随详情重画，监听不跟着丢
document.addEventListener('click', e => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-pl]');
  if (!t || !el?.contains(t)) return;
  const what = t.dataset.pl;
  if (what === 'play') void toggle();
  else if (what === 'rate') {
    rate = SPEEDS[(SPEEDS.indexOf(rate) + 1) % SPEEDS.length];
    if (audio) audio.playbackRate = rate;
    update();
  } else if (what === 'seek') void seek(Number(t.dataset.at), true);
  else if (what === 'retry') { failed = ''; void toggle(); }
});

document.addEventListener('keydown', e => {
  const t = e.target as HTMLElement;
  if (!el?.contains(t) || t.tagName === 'TEXTAREA' || t.tagName === 'INPUT') return;
  if (e.key === ' ' && t.dataset.pl !== 'play' && t.dataset.pl !== 'rate') { e.preventDefault(); void toggle(); return; }
  if (t.dataset.pl !== 'wave') return;
  const jump = e.key === 'ArrowRight' ? 10 : e.key === 'ArrowLeft' ? -10 : null;
  if (jump !== null) { e.preventDefault(); void seek(now() + jump); }
  else if (e.key === 'Home') { e.preventDefault(); void seek(0); }
  else if (e.key === 'End') { e.preventDefault(); void seek(total()); }
});

// 波形：按下就跳过去，按住拖动跟着走
const at = (e: PointerEvent, wave: HTMLElement) => {
  const r = wave.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * total();
};
document.addEventListener('pointerdown', e => {
  const wave = (e.target as HTMLElement).closest<HTMLElement>('[data-pl="wave"]');
  if (!wave || !el?.contains(wave) || e.button !== 0) return;
  dragging = true;
  wave.setPointerCapture(e.pointerId);
  void seek(at(e, wave));
});
document.addEventListener('pointermove', e => {
  const wave = el?.querySelector<HTMLElement>('[data-pl="wave"]');
  if (!dragging || !wave) return;
  wantAt = at(e, wave);
  if (audio) {
    audio.currentTime = wantAt;
    update();
  }
});
document.addEventListener('pointerup', () => { dragging = false; });
document.addEventListener('pointercancel', () => { dragging = false; });

window.addEventListener('resize', () => update());
