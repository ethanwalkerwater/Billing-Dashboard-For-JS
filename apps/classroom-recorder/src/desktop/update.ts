// 新版本弹窗：屏幕中间的独立窗口。什么时候显示由 Rust 决定（下载好了、老师空闲、没点稍后、没有课堂总结通知在前面），
// 见 engine.rs update_idle / update.rs。
import './styles.css';
import { call, subscribe } from './bridge';
import { esc, MIC_SVG } from './format';

const el = document.querySelector<HTMLDivElement>('#upd')!;
let last = '';

subscribe(s => {
  const v = s.updateReady;
  if (!v) return;
  const phase = s.updatePhase ?? '';
  const now = esc(s.version ?? '');
  const notes = s.updateNotes ?? [];
  const html = `<div class="top"><span class="appicon lg">${MIC_SVG}</span><div><h3 id="updTitle">${phase === 'failed' ? `更新到 ${esc(v)}` : `菁仕课堂有新版本 ${esc(v)}`}</h3><div class="ver">当前 ${now}</div></div></div>${
    phase === 'failed' ? `<div class="fail" role="alert">这次没有更新成功，App 还是 ${now}，可以照常录课</div>`
    : notes.length ? `<ul>${notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''
  }<div class="acts">${phase === 'installing'
    ? '<button class="primary" disabled><span class="spin"></span>正在更新，App 会自动重新打开</button>'
    : `<button class="ghost" data-act="later">稍后</button><button class="primary" data-act="install">${phase === 'failed' ? '重试' : '立即更新'}</button>`}</div>`;
  if (html === last) return;
  last = html;
  el.innerHTML = html;
  void call('fit_update', { height: Math.ceil(document.body.scrollHeight) });
});

el.addEventListener('click', e => {
  const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
  if (act === 'later') void call('snooze_update');
  // 失败时 Rust 把弹窗切到「没有更新成功」，这里不用再提示
  else if (act === 'install') void call('install_update').catch(() => {});
});
