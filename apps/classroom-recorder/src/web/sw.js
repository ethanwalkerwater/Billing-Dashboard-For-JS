/**
 * 后台（/classroom/admin/）和工作台（/work/、/classroom/workbench/）的页面缓存：
 * - 带哈希的资源文件名变内容就变，存下来直接用；
 * - 页面先用上次的，同时去取最新的；不一样就先把新资源存好，再告诉页面有新版本（src/web/offline.ts）。
 * 接口、报告页、家长收集表都不经过这里。要停用：把这个文件换成 activate 时 registration.unregister() 的版本再部署。
 */
const PAGES = 'classroom-pages', ASSETS = 'classroom-assets', MAX_ASSETS = 40;
const isPage = (path) => /^\/(work|classroom\/(admin|workbench))\/(index\.html)?$/.test(path);
const isAsset = (path) => /^\/classroom\/assets\/.+-[\w-]{8}\.\w+$/.test(path);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/** 真的是资源文件，不是托管出错时给的跳转或网页 */
const good = (response) => response.ok && !response.redirected && !/text\/html/.test(response.headers.get('content-type') ?? '');
async function asset(url) {
  const cache = await caches.open(ASSETS);
  const hit = await cache.match(url);
  if (hit) return hit;
  const response = await fetch(url);
  if (response.status === 404) await caches.delete(PAGES); // 存着的页面太旧，要的文件已经没了：下次打开从网上取页面
  if (good(response)) {
    await cache.put(url, response.clone());
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(old);
  }
  return response;
}

/** 取最新页面存好；和存着的不一样时通知开着的页面 */
async function refresh(url) {
  const cache = await caches.open(PAGES);
  const old = await (await cache.match(url))?.text();
  const response = await fetch(url, { cache: 'no-cache' });
  if (response.status === 404) await cache.delete(url);
  if (response.redirected) return Response.redirect(response.url); // 跳转过的不能直接交给页面，也不存
  if (!response.ok) return response;
  const html = await response.clone().text();
  if (html === old) return response;
  // 新页面要用的资源先全部存好；有一个没取到就先不换，下次再来
  const files = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => new URL(m[1], url)).filter((u) => isAsset(u.pathname));
  if (!(await Promise.all(files.map((u) => asset(u.href)))).every(good)) return response;
  await cache.put(url, response.clone());
  if (old !== undefined) for (const client of await self.clients.matchAll({ includeUncontrolled: true })) if (client.url.split(/[?#]/)[0] === url) client.postMessage('new-version');
  return response;
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (isAsset(url.pathname)) return event.respondWith(asset(url.href));
  if (event.request.mode !== 'navigate' || !isPage(url.pathname)) return;
  const page = url.origin + url.pathname;
  const fresh = refresh(page);
  event.waitUntil(fresh.catch(() => {}));
  event.respondWith(caches.open(PAGES).then((cache) => cache.match(page)).then((hit) => hit ?? fresh));
});
// 第一次装上时页面已经打开了：让它把自己存进来，下次打开就快
self.addEventListener('message', (event) => {
  const url = new URL(event.data?.warm ?? '/', self.location.origin);
  if (isPage(url.pathname)) event.waitUntil(refresh(url.origin + url.pathname).catch(() => {}));
});
