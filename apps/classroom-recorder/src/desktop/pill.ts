import './styles.css';
import { call, leftMin, onLevel, startDragging, subscribe, type AppState } from './bridge';
import { esc, hms, holdToEnd, tick } from './format';

const pill = document.querySelector<HTMLDivElement>('#pill')!;
// body 的 padding（styles.css .pill-page）给阴影留位置，窗口尺寸 = 胶囊 + 这些边距。
const PAD_X = 36 * 2, PAD_Y = 20 + 44;
const WAVE = (tone: string) => `<span class="wave ${tone}" id="wave">${'<i></i>'.repeat(9)}</span>`;
let S: AppState | null = null;
let at = 0;
let html = '';
let size = '';
const MAC = navigator.userAgent.includes('Mac');
/** 和 sysaudio.rs OLD_OS 一致：只有这条原因要换文案 */
const OLD_OS = '系统版本低于 macOS 14.2，录不了电脑声音';

function render() {
  const { rec, lessons } = S!;
  const l = lessons.find(x => x.id === rec.lessonId);
  const title = esc(l?.title);
  pill.classList.toggle('hidden', rec.mode === 'idle' || rec.mode === 'gone');
  const sysWarn = rec.mode === 'recording' && rec.sys === 'warn';
  pill.classList.toggle('warn', rec.mode === 'warn' || rec.mode === 'quiet' || sysWarn);
  pill.classList.toggle('form', rec.mode === 'naming');
  pill.classList.toggle('confirm', rec.mode === 'confirm');
  pill.classList.toggle('paused', rec.mode === 'paused');
  const adhoc = Boolean(l?.kind);
  let h = '';
  if (rec.mode === 'pre') h = `<span class="col"><span class="t1">${esc(l?.start)} ${title}</span><span class="t2">${esc(rec.autoStartAt)} 自动开始录制 · 麦克风正常${l?.onlineClass ? (S!.sysOk === false ? ' · 这台电脑请外放上课' : ' · 建议戴耳机') : ''}</span></span>${WAVE('green')}<button class="btn" data-act="start">现在开始</button>`;
  // 网课录不到电脑声音：打不开（系统太旧等）马上提醒、请外放；打开了但上课 5 分钟没声音，多半是没授权或会议开在手机上。
  // 计时和暂停、结束都留着（悬停展开），录音照常继续；打不开的具体原因随 finish 报给云端
  else if (sysWarn) {
    const old = rec.sysErr === OLD_OS;
    const [t1, t2] = rec.sysErr
      ? ['这台电脑录不了电脑声音', old ? '需要 macOS 14.2 以上 · 这节请外放上课' : '这节请外放上课']
      : ['没录到电脑里的声音', MAC ? '会议要在这台电脑上开，并允许录制电脑音频' : '会议要在这台电脑上开，扬声器选系统默认'];
    h = `<span class="dot"></span><span class="timer num" data-sec></span><span>⚠</span><span class="col"><span class="t1">${t1}</span><span class="t2">${t2}</span></span>${MAC && !old ? '<button class="btn white" data-act="sysfix">去设置</button>' : ''}<button class="btn soft" data-act="sysok">知道了</button><span class="more"><button class="btn pause" data-act="pause">暂停</button><button class="btn soft" data-act="stop">结束</button></span>`;
  }
  // 「暂停」是实心按钮，「结束」是不显眼的文字按钮；结束要在确认卡片上按住 1 秒
  else if (rec.mode === 'recording') h = `<span class="dot"></span><span class="timer num" data-sec></span>${WAVE('red')}<span class="more"><span class="t2">${adhoc ? '随时录制' : `${title} · ${rec.sys === 'on' ? '网课，电脑声音也在录' : rec.sys === 'miss' ? '网课，没录到电脑声音' : '拖堂会接着录'}`}</span><button class="btn pause" data-act="pause">暂停</button><button class="btn soft" data-act="stop">结束</button></span>`;
  else if (rec.mode === 'paused' && rec.nudge === 'long') h = '<span class="pz"></span><span class="col"><span class="t1">已经暂停 <span class="num" data-pz></span> 了</span><span class="t2">回来上课记得点继续，暂停的这段不会录音</span></span><button class="btn white" data-act="resume">继续录</button>';
  else if (rec.mode === 'paused' && rec.nudge === 'voice') h = `<span class="pz"></span><span class="col"><span class="t1">好像开始讲课了？还在暂停中</span><span class="t2">只听了音量，没有录音</span></span>${WAVE('amber')}<button class="btn white" data-act="resume">继续录</button><button class="btn soft" data-act="still">还在聊</button>`;
  else if (rec.mode === 'paused') h = '<span class="pz"></span><span class="col"><span class="t1 num">已暂停 <span data-pz></span></span><span class="t2 num">这段不录音 · 已录 <span data-sec></span></span></span><button class="btn white" data-act="resume">继续录</button><button class="btn soft" data-act="stop">结束</button>';
  else if (rec.mode === 'confirm') h = `<span class="t1">${adhoc ? '结束这段录制？' : '结束这节课的录制？'}</span>
    <span class="t2 num">已录 <span data-sec></span> · 结束后录音提交整理，${adhoc ? '这段' : '这节课'}不能再接着录</span>
    <span class="row2">${rec.paused ? '' : '<button class="link" data-act="pause">只是想停一会儿？改成暂停</button>'}<span class="sp"></span>
      <button class="btn hold" data-hold><span>按住 1 秒结束</span></button>${rec.paused ? '<button class="btn white" data-act="cancel">保持暂停</button>' : '<button class="btn white" data-act="resume">继续录</button>'}</span>`;
  else if (rec.mode === 'warn') h = `<span>⚠</span><span class="col"><span class="t1">没听到声音</span><span class="t2">录音仍在继续 · 检查一下麦克风</span></span>${WAVE('flat')}<select data-act="mic" aria-label="切换麦克风">${S!.mics
    .map(m => `<option value="${esc(m)}"${m === S!.mic ? ' selected' : ''}>${m === S!.mic ? '' : '切换到 '}${esc(m)}</option>`).join('')}</select>`;
  else if (rec.mode === 'quiet') h = '<span class="dot"></span><span class="col"><span class="t1">好像下课了，要结束录制吗？</span><span class="t2 num" data-end></span></span><button class="btn" data-act="keep">继续录</button><button class="btn red" data-act="end">结束</button>';
  else if (rec.mode === 'ending') h = '<span class="dot"></span><span class="col"><span class="t1 num" data-end></span><span class="t2 num">已到下课后 30 分钟 · 已录 <span data-sec></span></span></span><button class="btn red" data-act="end">现在停止</button>';
  // 录完先能听（0.1.16）：结束后胶囊上直接给「回听」，打开主窗口并选中这节
  else if (rec.mode === 'processing' && rec.uploading && l?.uploadIssue) h = `<span class="col"><span class="t1">${esc(l.uploadIssue)}</span><span class="t2">录音留在本机，正在自动重试</span></span><button class="btn white" data-act="listen">查看</button>`;
  else if (rec.mode === 'processing' && rec.uploading) h = `<span class="spin"></span><span class="col"><span class="t1">${leftMin(l) ? `已结束，正在上传最后 ${leftMin(l)} 分钟…` : '已结束，正在确认录音…'}</span><span class="t2">请保持联网，等上传完成再合盖</span></span><button class="btn white" data-act="listen">回听</button>`;
  else if (rec.mode === 'processing') h = `<span class="col"><span class="t1">已结束，录音已上传</span><span class="t2">${adhoc ? '整理' : '课堂总结'}好了会飞书通知你</span></span><button class="btn white" data-act="listen">回听</button>`;
  else if (rec.mode === 'naming') h = `<form data-name="${esc(rec.lessonId)}"><span class="t1">这段录音是关于什么？</span>
    <input name="topic" maxlength="30" placeholder="例如：教研周会、雅思口语试讲" autocomplete="off" aria-label="主题">
    <span class="seg" role="radiogroup" aria-label="类型"><button type="button" data-kind="adhoc" class="on">课程</button><button type="button" data-kind="meeting">会议</button></span>
    <span class="foot"><span class="t2 num">${rec.sec ? `已录 ${hms(rec.sec)} · ` : ''}录音在后台上传</span><button class="link" type="button" data-act="listen">回听</button><button class="btn red" type="submit">完成</button></span></form>`;
  if (h !== html) {
    html = h;
    pill.innerHTML = h;
    pill.querySelector('input')?.focus();
  }
  tick(rec, at);
  if (h) fit();
}

/**
 * 量胶囊尺寸，让 Rust 把窗口改成刚好包住它（窗口按中心缩放，胶囊在窗口里也居中，所以不会左右跳）。
 * 悬停时按 .more 完全展开后的宽度算，否则悬停期间来一次状态推送就会把窗口缩回去。
 */
function fit() {
  requestAnimationFrame(() => {
    const r = pill.getBoundingClientRect();
    const more = pill.matches(':hover') ? pill.querySelector<HTMLElement>('.more') : null;
    const width = Math.ceil(r.width) + (more ? more.scrollWidth - more.clientWidth : 0) + PAD_X, height = Math.ceil(r.height) + PAD_Y;
    if (`${width}x${height}` === size) return;
    size = `${width}x${height}`;
    void call('resize_pill', { width, height });
  });
}
pill.addEventListener('mouseenter', () => { if (pill.querySelector('.more')) fit(); });
pill.addEventListener('mouseleave', () => { if (pill.querySelector('.more')) setTimeout(fit, 380); });

pill.addEventListener('pointerdown', e => {
  if (e.button === 0 && !(e.target as HTMLElement).closest('button,select,input')) startDragging();
});
pill.addEventListener('click', e => {
  const kind = (e.target as HTMLElement).closest<HTMLElement>('[data-kind]');
  if (kind) return void kind.parentElement!.querySelectorAll('[data-kind]').forEach(b => b.classList.toggle('on', b === kind));
  const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
  if (!act || act === 'mic' || !S) return;
  if (act === 'listen') void call('open_main', { lessonId: S.rec.lessonId });
  else if (act === 'start') void call('start_recording', { lessonId: S.rec.lessonId });
  else if (act === 'stop') void call('request_stop');
  else if (act === 'resume') void call('resume_recording');
  else if (act === 'pause') void call('pause_recording');
  else if (act === 'still') void call('still_chatting');
  else if (act === 'cancel') void call('cancel_stop');
  else if (act === 'end') void call('end_recording');
  else if (act === 'keep') void call('keep_recording');
  else if (act === 'sysfix') void call('open_sys_settings');
  else if (act === 'sysok') void call('dismiss_sys');
});
holdToEnd(pill, () => void call('end_recording'));
// 填主题：回车或「完成」；类型取当前选中的那个
pill.addEventListener('submit', e => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const topic = (form.elements.namedItem('topic') as HTMLInputElement).value;
  const kind = form.querySelector<HTMLElement>('[data-kind].on')?.dataset.kind ?? 'adhoc';
  void call('name_adhoc', { lessonId: form.dataset.name, topic, kind });
});
pill.addEventListener('change', e => {
  const t = e.target as HTMLSelectElement;
  if (t.dataset.act === 'mic') void call('switch_mic', { name: t.value });
});

subscribe(s => { S = s; at = Date.now(); render(); });
onLevel(level => {
  const wave = document.querySelector('#wave');
  if (!wave) return;
  const flat = wave.classList.contains('flat');
  wave.querySelectorAll<HTMLElement>('i').forEach((b, i) => {
    b.style.height = `${flat ? 3 : 4 + Math.min(1, level * 1.6) * (5 + 10 * Math.abs(Math.sin(Date.now() / 180 + i * 0.9)))}px`;
  });
});
setInterval(() => S && tick(S.rec, at), 1000);
