/**
 * 本机快照：再次打开先画上次看到的内容，云端的新数据到了再换上（README「打开速度」）。
 * 存在 Cache Storage，按登录 token 分开；退出或换人登录就整份删掉（老师共用电脑）。拿不到存储时什么都不存，页面和以前一样等云端。
 */
const TOKEN_KEY = 'classroom-admin-token'; // 后台和工作台共用同一个登录
const PREFIX = 'classroom-data-';
const MAX = 200; // 一节课的详情约 90 KB，最多约 20 MB

const stored = () => { try { return localStorage.getItem(TOKEN_KEY) ?? ''; } catch { return ''; } };
/** 本页是用哪次登录打开的。请求都用它发，快照也只按它存取，不看浏览器里此刻登录的是谁 */
let owner = '';
let cachedOwner = '', cachedName: Promise<string> | null = null, cachedCache: Promise<Cache> | null = null;
const resetMemo = () => { cachedOwner = ''; cachedName = null; cachedCache = null; };
const mine = () => Boolean(owner) && owner === stored();
/** 页面打开时报上登录。别的标签页退出或换人后，本页不再存取快照，并重新打开（busy = 有没存的内容就先不动） */
export function use(token: string, busy: () => boolean) {
  if (owner !== token) resetMemo();
  owner = token;
  addEventListener('storage', () => {
    if (!owner || mine() || busy()) return;
    try { sessionStorage.removeItem('classroom-admin-view'); } catch { /* 隐私模式 */ } // 上一位选的老师视角不留给下一位
    location.reload();
  });
}

const supported = () => typeof caches !== 'undefined' && Boolean(globalThis.crypto?.subtle);
const urlOf = (key: string) => `https://snapshot.invalid/${encodeURIComponent(key)}`;
function nameOf(t: string) {
  if (cachedOwner === t && cachedName) return cachedName;
  cachedOwner = t;
  cachedCache = null;
  return (cachedName = crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))
    .then((digest) => PREFIX + [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('')));
}
function openMine(t: string) {
  if (cachedOwner === t && cachedCache) return cachedCache;
  const p = nameOf(t).then((name) => caches.open(name));
  cachedCache = p;
  return p;
}

export async function readEntry<T>(key: string): Promise<{ data: T; etag: string } | undefined> {
  if (!mine() || !supported()) return undefined;
  try {
    const cache = await openMine(owner);
    const res = await cache.match(urlOf(key));
    if (!res) return undefined;
    const etag = res.headers.get('etag') ?? '';
    const data = (await res.json()) as T;
    return mine() ? { data, etag } : undefined;
  } catch { return undefined; }
}

export async function read<T>(key: string): Promise<T | undefined> {
  return (await readEntry<T>(key))?.data;
}

// 写和清排成一队：退出登录后，路上的写入不会又把内容存回来
let queue: Promise<unknown> = Promise.resolve();
const inOrder = (run: () => Promise<unknown>) => (queue = queue.then(run).catch(() => { /* 存不下就不存 */ }));

export function write(key: string, body: unknown, etag = ''): Promise<unknown> {
  if (!mine() || !supported()) return Promise.resolve();
  const text = JSON.stringify(body); // 先定格，排队期间页面可能还在改这份数据
  return inOrder(async () => {
    if (!mine()) return;
    const name = await nameOf(owner);
    for (const other of await caches.keys()) if (other.startsWith(PREFIX) && other !== name) await caches.delete(other);
    const cache = await openMine(owner);
    await cache.delete(urlOf(key)); // 先删再放，最近用过的排在后面
    await cache.put(urlOf(key), new Response(text, etag ? { headers: { etag } } : undefined));
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX))) await cache.delete(old);
    if (!mine()) await caches.delete(name);
  });
}
/** 这一份作废：云端说没有或不给看了，或者刚做了会让它过时的操作 */
export const drop = (key: string) => inOrder(async () => { if (mine() && supported()) await (await openMine(owner)).delete(urlOf(key)); });

export function clear(): Promise<unknown> {
  owner = '';
  resetMemo();
  if (!supported()) return Promise.resolve();
  return inOrder(async () => { for (const name of await caches.keys()) if (name.startsWith(PREFIX)) await caches.delete(name); });
}

const flag = (name: string, on: boolean) => document.documentElement.toggleAttribute(name, on);
let updating = 0;
/** 正在用云端的新数据换掉画面上的旧内容：右上角显示「更新中」（样式在各页 styles.css，0.6 秒后才出现） */
export async function whileUpdating<T>(work: Promise<T>): Promise<T> {
  flag('data-updating', ++updating > 0);
  try { return await work; } finally { flag('data-updating', --updating > 0); }
}
/** 云端没连上，画面上还是旧内容：同一个位置一直说明，直到下次取到 */
export const stale = (on: boolean) => flag('data-stale', on);
/** 云端明确说没有、不给看或已过期：旧内容也不能留 */
export const refused = (error: unknown) => [403, 404, 410].includes((error as { status?: number }).status ?? 0);
