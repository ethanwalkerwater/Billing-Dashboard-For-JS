/**
 * 本机快照：再次打开先画上次看到的内容，云端的新数据到了再换上（README「打开速度」）。
 * 存在 Cache Storage，按登录 token 分开；退出或换人登录就整份删掉（老师共用电脑）。拿不到存储时什么都不存，页面和以前一样等云端。
 */
const TOKEN_KEY = 'classroom-admin-token'; // 后台和工作台共用同一个登录
const PREFIX = 'classroom-data-';
const MAX = 200; // 一节课的详情约 90 KB，最多约 20 MB

const token = () => { try { return localStorage.getItem(TOKEN_KEY) ?? ''; } catch { return ''; } };
const supported = () => typeof caches !== 'undefined' && Boolean(globalThis.crypto?.subtle);
const urlOf = (key: string) => `https://snapshot.invalid/${encodeURIComponent(key)}`;
async function nameOf(t: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return PREFIX + [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function read<T>(key: string): Promise<T | undefined> {
  const t = token();
  if (!t || !supported()) return undefined;
  try {
    const cache = await caches.open(await nameOf(t));
    return (await (await cache.match(urlOf(key)))?.json()) as T | undefined;
  } catch { return undefined; }
}

// 写和清排成一队：退出登录后，路上的写入不会又把内容存回来
let queue: Promise<unknown> = Promise.resolve();
const inOrder = (run: () => Promise<unknown>) => (queue = queue.then(run).catch(() => { /* 存不下就不存 */ }));

export function write(key: string, body: unknown): Promise<unknown> {
  const t = token();
  if (!t || !supported()) return Promise.resolve();
  const text = JSON.stringify(body); // 先定格，排队期间页面可能还在改这份数据
  return inOrder(async () => {
    if (token() !== t) return; // 别的标签页已经退出或换人
    const name = await nameOf(t);
    for (const other of await caches.keys()) if (other.startsWith(PREFIX) && other !== name) await caches.delete(other);
    const cache = await caches.open(name);
    await cache.delete(urlOf(key)); // 先删再放，最近用过的排在后面
    await cache.put(urlOf(key), new Response(text));
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX))) await cache.delete(old);
    if (token() !== t) await caches.delete(name);
  });
}

export function clear(): Promise<unknown> {
  if (!supported()) return Promise.resolve();
  return inOrder(async () => { for (const name of await caches.keys()) if (name.startsWith(PREFIX)) await caches.delete(name); });
}

let updating = 0;
/** 正在用云端的新数据换掉画面上的旧内容：右上角显示「更新中」（样式在各页 styles.css，0.6 秒后才出现） */
export async function whileUpdating<T>(work: Promise<T>): Promise<T> {
  document.documentElement.toggleAttribute('data-updating', ++updating > 0);
  try { return await work; } finally { document.documentElement.toggleAttribute('data-updating', --updating > 0); }
}
