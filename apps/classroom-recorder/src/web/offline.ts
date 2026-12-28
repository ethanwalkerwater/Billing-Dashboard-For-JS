/** 注册页面缓存（sw.js），发了新版就换上：还没动过页面直接刷新，动过就给一个按钮，不打断正在填的内容 */
const RELOADED = 'classroom-reloaded-at';

export function keepPages() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  let touched = false;
  for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => { touched = true; }, { once: true, capture: true });
  sw.addEventListener('message', (event) => {
    if (event.data !== 'new-version') return;
    let last = 0;
    try { last = Number(sessionStorage.getItem(RELOADED)); sessionStorage.setItem(RELOADED, String(Date.now())); } catch { touched = true; }
    if (!touched && Date.now() - last > 60_000) return location.reload(); // 一分钟内刷过就不再自动刷，防来回跳
    if (document.querySelector('.new-version')) return;
    const button = Object.assign(document.createElement('button'), { className: 'new-version', type: 'button', textContent: '有新版本，点这里刷新' });
    button.addEventListener('click', () => location.reload());
    document.body.append(button);
  });
  const scope = location.pathname.startsWith('/work/') ? '/work/' : '/classroom/';
  const first = !sw.controller;
  sw.register(`${scope}sw.js`, { scope })
    .then(() => { if (first) void sw.ready.then((reg) => reg.active?.postMessage({ warm: location.pathname })); })
    .catch(() => { /* 装不上就和以前一样每次从网上取 */ });
}
