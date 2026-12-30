/**
 * 课程手动上传音频 · 全局单例上传引擎（与页面渲染解耦，路由切换不打断上传）
 * - ≤ 20 MiB：XMLHttpRequest PUT（进度、中止、put-renew 重签）
 * - > 20 MiB：零依赖 TUS 1.0.0 客户端（POST/PATCH/HEAD、6 MiB 分片、自动 tus-renew、409 校正）
 * - parts 降级：8 MiB 分片 + 增量 SHA-256 + commit 校验
 * - 并发上限 2，其余 queued；退避重试 3 次（2s / 5s / 10s ±20%）；online 自动续一次
 * - localStorage 断点持久化 + 5s 本地心跳（零网络轮询）；beforeunload / document.title / Wake Lock
 */
import type { ActiveManualUpload, AudioSignRes, UploadMode } from './manual';

export const MAX_CONCURRENT_UPLOADS = 2;
export const CHECKPOINT_PREFIX = 'classroom-manual-upload:';
export const CHECKPOINT_TTL_MS = 7 * 86_400_000;
export const HEARTBEAT_INTERVAL_MS = 5_000;
export const OTHER_TAB_HEARTBEAT_MS = 15_000;
export const TUS_RENEW_LEAD_MS = 10_000;
export const PROGRESS_THROTTLE_MS = 250;
export const XHR_STALL_TIMEOUT_MS = 45_000;
export const MAX_STALLED_409_RETRIES = 3;
export const BACKOFF_BASE_MS = [2_000, 5_000, 10_000] as const;

export type LocalJobStatus =
  | 'queued'
  | 'uploading'
  | 'retrying'
  | 'interrupted'
  | 'committing'
  | 'commit-failed'
  | 'done';

export interface UploadCheckpoint {
  uploadId: string;
  lessonId?: string;
  objectKey: string;
  uploadMode: UploadMode;
  fileName: string;
  sizeBytes: number;
  lastModified: number;
  head64Hash: string;
  tusUrl: string | null;
  tusEndpoint?: string;
  tusMetadata?: Record<string, string>;
  tusChunkSize?: number;
  offset: number;
  phase?: 'uploading' | 'commit-failed';
  startedAt: number;
  heartbeatAt: number;
  owner: string;
  isReplace?: boolean;
  completedParts?: number;
  partSize?: number;
  partCount?: number;
  partsSha256?: string;
  viewAs?: string;
  lessonTitle?: string;
  student?: string;
  course?: string;
}

export interface LocalUploadJob {
  lessonId: string;
  student: string;
  course: string;
  uploadId: string;
  objectKey: string;
  uploadMode: UploadMode;
  isReplace: boolean;
  fileName: string;
  ext: string;
  sizeBytes: number;
  lastModified: number;
  head64Hash: string;
  file: File | null;
  status: LocalJobStatus;
  /** 仅由服务端确认（PATCH Upload-Offset / HEAD / 已完成分片 / PUT 完成）更新 */
  confirmedOffset: number;
  /** UI 展示的发送进度字节数（允许随 onprogress 平滑递增，绝不用于切片或落盘） */
  displayedBytes: number;
  /** 兼容别名，始终与 confirmedOffset 保持一致 */
  offset: number;
  pct: number;
  speedBps: number;
  etaSec: number | null;
  retryCount: number;
  retryInSec: number;
  putUrl?: string;
  putExpiresAt?: number;
  putHeaders?: Record<string, string>;
  tus?: {
    endpoint: string;
    headers: Record<string, string>;
    metadata: Record<string, string>;
    chunkSize: number;
    tokenExpiresAt: number;
  };
  tusUrl: string | null;
  partSize?: number;
  partCount?: number;
  completedParts: number;
  partsSha256?: string;
  /** 发起任务时锁定的视角 openId；'' 表示超管原视角（不带 x-view-as） */
  viewAs: string;
  errorMessage: string;
  startedAt: number;
  doneAt: number | null;
  wakeLockActive: boolean;
  autoOnlineResumed: boolean;
  autoVisResumed: boolean;
  cancelling: boolean;
  cancelled: boolean;
  speedSamples: Array<{ t: number; bytes: number }>;
}

export interface ApiErrorLike extends Error {
  code?: string;
  status?: number;
  body?: Record<string, any>;
}

export interface UploadEngineDeps {
  api: <T = any>(path: string, init?: RequestInit) => Promise<T>;
  getToken: () => string;
  getViewAs?: () => string;
  baseTitle?: string;
  stallTimeoutMs?: number;
  backoffBaseMs?: readonly number[];
  onCommitted?: (lessonId: string, upload: ActiveManualUpload, job: LocalUploadJob) => void;
  onServerRejected?: (lessonId: string, err: ApiErrorLike, job: LocalUploadJob) => void;
  onToast?: (msg: string) => void;
}

// ---------- 纯函数工具（单测直接覆盖） ----------

/** 退避延迟：第 1/2/3 次分别 2s / 5s / 10s，带 ±20% 抖动 */
export function backoffDelayMs(
  attempt: number,
  rand: () => number = Math.random,
  baseSeq: readonly number[] = BACKOFF_BASE_MS,
): number {
  const idx = Math.max(0, Math.min(baseSeq.length - 1, attempt - 1));
  const base = baseSeq[idx];
  const factor = 0.8 + Math.max(0, Math.min(1, rand())) * 0.4;
  return Math.round(base * factor);
}

/**
 * 校验 TUS Location / tusUrl 是否与服务端下发的可信 endpoint 同源、同协议、同路径前缀、无凭据与意外 query。
 * 仅允许 HTTPS，或本地测试的 127.0.0.1 / localhost HTTP。
 */
export function validateTusUrl(rawUrl: string | null | undefined, trustedEndpoint: string | null | undefined): string | null {
  if (!rawUrl || !trustedEndpoint) return null;
  let ep: URL;
  let resolved: URL;
  try {
    ep = new URL(trustedEndpoint);
    resolved = new URL(rawUrl, ep);
  } catch {
    return null;
  }
  const isLocalHost = ep.hostname === '127.0.0.1' || ep.hostname === 'localhost';
  if (ep.protocol !== 'https:' && !(ep.protocol === 'http:' && isLocalHost)) return null;
  if (ep.username || ep.password || resolved.username || resolved.password) return null;
  if (resolved.origin !== ep.origin || resolved.protocol !== ep.protocol) return null;
  if (resolved.search !== '' || resolved.hash !== '') return null;
  const basePath = ep.pathname.replace(/\/+$/, '');
  if (!basePath) return null;
  if (!resolved.pathname.startsWith(`${basePath}/`) || resolved.pathname.length <= basePath.length + 1) {
    return null;
  }
  return resolved.href;
}

/** 判断本地断点是否已传完并可直接走重试确认（无需重新 PUT/PATCH） */
export function isCheckpointCommitReady(cp: UploadCheckpoint | null | undefined): boolean {
  if (!cp) return false;
  if (cp.uploadMode === 'parts' && !cp.partsSha256) return false;
  if (cp.phase === 'commit-failed') return true;
  if (cp.phase === 'uploading') return false;
  if (cp.sizeBytes > 0 && cp.offset >= cp.sizeBytes) return true;
  if (cp.uploadMode === 'parts' && cp.partCount && cp.completedParts != null && cp.completedParts >= cp.partCount) {
    return true;
  }
  return false;
}

/** 判断是否为存储对象已存在错误（409 STORAGE_KEY_ALREADY_EXISTS） */
export function isStorageAlreadyExistsError(status?: number, code?: string, text?: string): boolean {
  if (code === 'STORAGE_KEY_ALREADY_EXISTS') return true;
  if (status === 409 && text && /STORAGE_KEY_ALREADY_EXISTS|KeyAlreadyExists|already\s*exists/i.test(text)) {
    return true;
  }
  return false;
}

/** 续传文件一致性比对：name + size + lastModified + head64Hash */
export function matchesCheckpoint(
  cp: Pick<UploadCheckpoint, 'fileName' | 'sizeBytes' | 'lastModified' | 'head64Hash'>,
  file: { name: string; size: number; lastModified: number },
  head64Hash: string,
): boolean {
  return (
    cp.fileName === file.name &&
    cp.sizeBytes === file.size &&
    cp.lastModified === file.lastModified &&
    cp.head64Hash === head64Hash
  );
}

/** TUS 1.0.0 Upload-Metadata 编码（每项 key base64(utf8(value))，逗号分隔） */
export function encodeTusMetadata(meta: Record<string, string>): string {
  const encoder = new TextEncoder();
  return Object.entries(meta)
    .filter(([, v]) => v != null)
    .map(([k, v]) => {
      const bytes = encoder.encode(String(v));
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
      return `${k} ${b64}`;
    })
    .join(',');
}

/** 轻量级纯 JS 增量 SHA-256（大文件 parts 降级模式下分块流式计算，无需整文件进内存） */
export class IncrementalSha256 {
  private h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private buf = new Uint8Array(64);
  private bufLen = 0;
  private totalBytes = 0;

  private static readonly K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  private w = new Uint32Array(64);

  update(chunk: Uint8Array): this {
    this.totalBytes += chunk.length;
    let off = 0;
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, chunk.length);
      this.buf.set(chunk.subarray(0, take), this.bufLen);
      this.bufLen += take;
      off += take;
      if (this.bufLen === 64) {
        this.compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    while (off + 64 <= chunk.length) {
      this.compress(chunk, off);
      off += 64;
    }
    if (off < chunk.length) {
      this.buf.set(chunk.subarray(off), 0);
      this.bufLen = chunk.length - off;
    }
    return this;
  }

  digestHex(): string {
    const bitLen = this.totalBytes * 8;
    const pad = new Uint8Array(this.bufLen < 56 ? 64 - this.bufLen : 128 - this.bufLen);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(pad.length - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(pad.length - 4, bitLen >>> 0, false);
    let off = 0;
    while (off < pad.length) {
      const take = Math.min(64 - this.bufLen, pad.length - off);
      this.buf.set(pad.subarray(off, off + take), this.bufLen);
      this.bufLen += take;
      off += take;
      if (this.bufLen === 64) {
        this.compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    let hex = '';
    for (let i = 0; i < 8; i++) hex += this.h[i].toString(16).padStart(8, '0');
    return hex;
  }

  private compress(block: Uint8Array, off: number) {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.h;
    const K = IncrementalSha256.K;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + h) >>> 0;
  }
}

export async function sha256HexBytes(data: Uint8Array): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const digest = await crypto.subtle.digest('SHA-256', ab);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return new IncrementalSha256().update(data).digestHex();
}

export async function computeHead64Hash(file: Blob): Promise<string> {
  const slice = file.slice(0, Math.min(65536, file.size));
  const buf = new Uint8Array(await slice.arrayBuffer());
  return sha256HexBytes(buf);
}

export async function computeFullFileSha256(file: Blob): Promise<string> {
  const hasher = new IncrementalSha256();
  const STEP = 4 * 1024 * 1024;
  for (let off = 0; off < file.size; off += STEP) {
    const buf = new Uint8Array(await file.slice(off, Math.min(file.size, off + STEP)).arrayBuffer());
    hasher.update(buf);
    await new Promise((r) => setTimeout(r, 0)); // 让出主线程
  }
  return hasher.digestHex();
}

export async function tokenOwnerId(token: string): Promise<string> {
  if (!token) return '';
  return (await sha256HexBytes(new TextEncoder().encode(token))).slice(0, 12);
}

export function checkpointKey(lessonId: string): string {
  return `${CHECKPOINT_PREFIX}${lessonId}`;
}

function lsGet(k: string): string | null {
  try { return localStorage.getItem(k); } catch { return null; }
}
function lsSet(k: string, v: string) {
  try { localStorage.setItem(k, v); } catch { /* 隐私模式忽略 */ }
}
function lsDel(k: string) {
  try { localStorage.removeItem(k); } catch { /* 隐私模式忽略 */ }
}

// 缓存解析后的 checkpoint，避免高频渲染重复 JSON.parse
const checkpointCache = new Map<string, { raw: string | null; cp: UploadCheckpoint | null }>();

export function invalidateCheckpointCache(lessonId?: string) {
  if (lessonId) checkpointCache.delete(lessonId);
  else checkpointCache.clear();
}

function isValidCheckpointShape(cp: unknown, lessonId: string): cp is UploadCheckpoint {
  if (!cp || typeof cp !== 'object') return false;
  const c = cp as UploadCheckpoint;
  if (typeof c.uploadId !== 'string' || !c.uploadId) return false;
  if (typeof c.objectKey !== 'string' || !c.objectKey) return false;
  const expectedPrefix = `${lessonId}/manual-${c.uploadId}.`;
  if (!c.objectKey.startsWith(expectedPrefix) || c.objectKey.length <= expectedPrefix.length) return false;
  if (c.uploadMode !== 'put' && c.uploadMode !== 'tus' && c.uploadMode !== 'parts') return false;
  if (typeof c.fileName !== 'string' || typeof c.startedAt !== 'number') return false;
  if (typeof c.sizeBytes !== 'number' || !Number.isFinite(c.sizeBytes) || c.sizeBytes <= 0) return false;
  if (typeof c.offset !== 'number' || !Number.isFinite(c.offset) || c.offset < 0 || c.offset > c.sizeBytes) return false;
  if (c.lessonId && c.lessonId !== lessonId) return false;
  return true;
}

export function readCheckpoint(lessonId: string, currentOwner: string, now = Date.now()): UploadCheckpoint | null {
  if (!currentOwner) return null;
  const raw = lsGet(checkpointKey(lessonId));
  if (!raw) {
    checkpointCache.set(lessonId, { raw: null, cp: null });
    return null;
  }
  const cached = checkpointCache.get(lessonId);
  let cp: UploadCheckpoint | null = null;
  if (cached && cached.raw === raw) {
    cp = cached.cp;
  } else {
    try {
      const parsed = JSON.parse(raw);
      cp = isValidCheckpointShape(parsed, lessonId) ? parsed : null;
    } catch {
      cp = null;
    }
    checkpointCache.set(lessonId, { raw, cp });
  }
  if (!cp) {
    lsDel(checkpointKey(lessonId));
    checkpointCache.delete(lessonId);
    return null;
  }
  if (cp.owner !== currentOwner || now - cp.startedAt > CHECKPOINT_TTL_MS) {
    lsDel(checkpointKey(lessonId));
    checkpointCache.delete(lessonId);
    return null;
  }
  return cp;
}

export function writeCheckpoint(lessonId: string, cp: UploadCheckpoint) {
  const normalized: UploadCheckpoint = { ...cp, lessonId };
  const raw = JSON.stringify(normalized);
  lsSet(checkpointKey(lessonId), raw);
  checkpointCache.set(lessonId, { raw, cp: isValidCheckpointShape(normalized, lessonId) ? normalized : null });
}

export function clearCheckpoint(lessonId: string, expectedUploadId?: string): boolean {
  const key = checkpointKey(lessonId);
  if (expectedUploadId) {
    const raw = lsGet(key);
    if (!raw) {
      checkpointCache.delete(lessonId);
      return false;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<UploadCheckpoint>;
      if (parsed?.uploadId && parsed.uploadId !== expectedUploadId) {
        return false;
      }
    } catch {
      // 损坏数据允许清除
    }
  }
  lsDel(key);
  checkpointCache.delete(lessonId);
  return true;
}

export function removeCheckpoint(lessonId: string, expectedUploadId?: string): boolean {
  return clearCheckpoint(lessonId, expectedUploadId);
}

export function clearAllCheckpoints() {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CHECKPOINT_PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* 隐私模式忽略 */ }
  checkpointCache.clear();
}

export function pruneForeignOrExpiredCheckpoints(currentOwner: string, now = Date.now()) {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CHECKPOINT_PREFIX)) keys.push(k);
    }
    for (const k of keys) {
      const lid = k.slice(CHECKPOINT_PREFIX.length);
      readCheckpoint(lid, currentOwner, now);
    }
  } catch { /* 忽略 */ }
}

export function isOtherTabUploading(lessonId: string, currentOwner: string, hasLocalJob: boolean, now = Date.now()): boolean {
  if (hasLocalJob) return false;
  const cp = readCheckpoint(lessonId, currentOwner, now);
  if (!cp || !cp.heartbeatAt) return false;
  return now - cp.heartbeatAt <= OTHER_TAB_HEARTBEAT_MS;
}

// ---------- XHR 辅助 ----------

interface XhrResult {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
}

class AbortError extends Error {
  constructor() { super('ABORTED'); this.name = 'AbortError'; }
}

function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return out;
}

function xhrSend(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Blob | null;
  stallTimeoutMs?: number;
  onProgress?: (loaded: number, total: number) => void;
  registerAbort?: (abort: () => void) => void;
}): Promise<XhrResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let aborted = false;
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const stallMs = opts.stallTimeoutMs ?? XHR_STALL_TIMEOUT_MS;
    const clearStall = () => {
      if (stallTimer != null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const armStall = () => {
      clearStall();
      if (stallMs > 0) {
        stallTimer = setTimeout(() => {
          stalled = true;
          xhr.abort();
        }, stallMs);
      }
    };

    opts.registerAbort?.(() => {
      aborted = true;
      clearStall();
      xhr.abort();
    });
    xhr.open(opts.method, opts.url, true);
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) xhr.setRequestHeader(k, v);
    }
    let lastLoaded = -1;
    if (xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (ev.loaded > lastLoaded) {
          lastLoaded = ev.loaded;
          armStall();
        }
        if (opts.onProgress && ev.lengthComputable) opts.onProgress(ev.loaded, ev.total);
      };
    }
    xhr.onload = () => {
      clearStall();
      resolve({
        status: xhr.status,
        headers: parseHeaders(xhr.getAllResponseHeaders()),
        bodyText: xhr.responseText ?? '',
      });
    };
    xhr.onerror = () => {
      clearStall();
      reject(aborted ? new AbortError() : new Error('NETWORK_ERROR'));
    };
    xhr.ontimeout = () => {
      clearStall();
      reject(aborted ? new AbortError() : new Error('NETWORK_TIMEOUT'));
    };
    xhr.onabort = () => {
      clearStall();
      if (stalled && !aborted) reject(new Error('NETWORK_TIMEOUT'));
      else reject(new AbortError());
    };
    armStall();
    xhr.send(opts.body ?? null);
  });
}

const TERMINAL_COMMIT_CODES = new Set([
  'ALREADY_PUBLISHED',
  'LESSON_CANCELLED',
  'INVALID_CONTAINER',
  'NOT_FOUND',
  'LESSON_NOT_FOUND',
  'STUDENT_CHANGED',
  'STALE',
  'BAD_BODY',
  'UNSUPPORTED_FORMAT',
  'FILE_TOO_LARGE',
  'TOO_LONG',
]);

// ---------- 全局单例上传引擎 ----------

export class ManualUploadEngine {
  private deps: UploadEngineDeps;
  private jobs = new Map<string, LocalUploadJob>();
  private aborters = new Map<string, () => void>();
  private retryTimers = new Map<string, ReturnType<typeof setInterval>>();
  private doneTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private listeners = new Set<() => void>();
  private progressListeners = new Set<(job: LocalUploadJob) => void>();
  private progressTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingProgressJobs = new Set<string>();
  private lastProgressEmitAt = new Map<string, number>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private owner = '';
  private ownerToken = '';
  private baseTitle: string;
  private wakeLockSentinel: { release(): Promise<void>; addEventListener?: (t: string, fn: () => void) => void } | null = null;
  private wakeLockPending: Promise<void> | null = null;
  private boundOnline: () => void;
  private boundVis: () => void;
  private boundPageHide: () => void;
  private boundStorage: (e: StorageEvent) => void;

  constructor(deps: UploadEngineDeps) {
    this.deps = deps;
    this.baseTitle = deps.baseTitle || (typeof document !== 'undefined' ? document.title : '菁仕课堂后台');
    this.boundOnline = () => this.handleOnline();
    this.boundVis = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (this.hasLive()) void this.acquireWakeLock();
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          for (const job of this.jobs.values()) {
            if (job.status === 'interrupted' && job.file && !job.autoVisResumed) {
              this.resume(job.lessonId, { autoVis: true });
            }
          }
        }
      }
    };
    this.boundPageHide = () => {
      for (const job of this.jobs.values()) {
        if (job.status !== 'done') {
          this.saveJobCheckpoint(job, this.owner, 0);
        }
      }
    };
    this.boundStorage = (e: StorageEvent) => {
      if (e.key === null || e.key.startsWith(CHECKPOINT_PREFIX)) {
        invalidateCheckpointCache(e.key ? e.key.slice(CHECKPOINT_PREFIX.length) : undefined);
        this.emit();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.boundOnline);
      window.addEventListener('pagehide', this.boundPageHide);
      window.addEventListener('storage', this.boundStorage);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.boundVis);
    }
  }

  /** 状态变更监听（仅在状态切换 / 增删任务 / 跨页同步时触发，进度更新不触发） */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 进度变更监听（250ms 节流合并，仅原地 patch 进度条与文本，绝不重建按钮） */
  onProgress(fn: (job: LocalUploadJob) => void): () => void {
    this.progressListeners.add(fn);
    return () => this.progressListeners.delete(fn);
  }

  private emit() {
    this.syncTitle();
    this.syncHeartbeat();
    for (const fn of this.listeners) {
      try { fn(); } catch (e) { console.error(e); }
    }
  }

  private emitProgressNow(job: LocalUploadJob) {
    this.lastProgressEmitAt.set(job.lessonId, Date.now());
    this.syncTitle();
    for (const fn of this.progressListeners) {
      try { fn(job); } catch (e) { console.error(e); }
    }
  }

  private scheduleProgressEmit(job: LocalUploadJob) {
    const now = Date.now();
    const last = this.lastProgressEmitAt.get(job.lessonId) ?? 0;
    if (now - last >= PROGRESS_THROTTLE_MS) {
      const existing = this.progressTimers.get(job.lessonId);
      if (existing != null) {
        clearTimeout(existing);
        this.progressTimers.delete(job.lessonId);
      }
      this.pendingProgressJobs.delete(job.lessonId);
      this.emitProgressNow(job);
      return;
    }
    this.pendingProgressJobs.add(job.lessonId);
    if (!this.progressTimers.has(job.lessonId)) {
      const delay = Math.max(16, PROGRESS_THROTTLE_MS - (now - last));
      const t = setTimeout(() => {
        this.progressTimers.delete(job.lessonId);
        if (!this.pendingProgressJobs.delete(job.lessonId)) return;
        const cur = this.jobs.get(job.lessonId);
        if (cur && (cur.status === 'uploading' || cur.status === 'retrying')) {
          this.emitProgressNow(cur);
        }
      }, delay);
      this.progressTimers.set(job.lessonId, t);
    }
  }

  private apiForViewAs<T = any>(viewAs: string, path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      ...((init.headers as Record<string, string>) || {}),
      'x-view-as': viewAs,
    };
    return this.deps.api<T>(path, { ...init, headers });
  }

  async ensureOwner(): Promise<string> {
    const tok = this.deps.getToken();
    if (!tok) { this.owner = ''; this.ownerToken = ''; return ''; }
    if (tok !== this.ownerToken) {
      this.ownerToken = tok;
      this.owner = await tokenOwnerId(tok);
      pruneForeignOrExpiredCheckpoints(this.owner);
    }
    return this.owner;
  }

  getOwnerSync(): string {
    return this.owner;
  }

  isOwnerReady(): boolean {
    const tok = this.deps.getToken();
    return !tok || (Boolean(this.owner) && this.ownerToken === tok);
  }

  getJob(lessonId: string): LocalUploadJob | undefined {
    return this.jobs.get(lessonId);
  }

  getAllJobs(): LocalUploadJob[] {
    return [...this.jobs.values()];
  }

  /** 正在传字节或提交确认的任务 */
  hasLive(): boolean {
    for (const j of this.jobs.values()) {
      if (j.status === 'uploading' || j.status === 'retrying' || j.status === 'committing') return true;
    }
    return false;
  }

  /** 是否存在未完成任务（含排队、上传中、重试、提交中、已中断、待重试确认） */
  unfinishedCount(): number {
    let n = 0;
    for (const j of this.jobs.values()) {
      if (j.status !== 'done') n++;
    }
    return n;
  }

  /** 当前正在传输中的任务数（不含排队） */
  activeTransferCount(): number {
    let n = 0;
    for (const j of this.jobs.values()) {
      if (j.status === 'uploading' || j.status === 'retrying') n++;
    }
    return n;
  }

  /** 服务端仍计为 signing、但本标签页正在主动上传/排队中的数量（用于修正侧栏与待上传计数） */
  activeSigningCount(): number {
    let n = 0;
    for (const j of this.jobs.values()) {
      if (j.status === 'queued' || j.status === 'uploading' || j.status === 'retrying' || j.status === 'committing') n++;
    }
    return n;
  }

  /** 新建上传任务（调用方已完成 audio-sign） */
  async start(params: {
    lessonId: string;
    student: string;
    course: string;
    file: File;
    ext: string;
    head64Hash: string;
    isReplace: boolean;
    sign: AudioSignRes;
    viewAs?: string;
  }): Promise<LocalUploadJob> {
    const owner = await this.ensureOwner();
    this.cleanupTimers(params.lessonId);
    const now = Date.now();
    const viewAs = params.viewAs !== undefined ? params.viewAs : (this.deps.getViewAs?.() ?? '');
    const job: LocalUploadJob = {
      lessonId: params.lessonId,
      student: params.student,
      course: params.course,
      uploadId: params.sign.uploadId,
      objectKey: params.sign.objectKey,
      uploadMode: params.sign.uploadMode,
      isReplace: params.isReplace,
      fileName: params.file.name,
      ext: params.ext.toLowerCase(),
      sizeBytes: params.file.size,
      lastModified: params.file.lastModified,
      head64Hash: params.head64Hash,
      file: params.file,
      status: 'queued',
      confirmedOffset: 0,
      displayedBytes: 0,
      offset: 0,
      pct: 0,
      speedBps: 0,
      etaSec: null,
      retryCount: 0,
      retryInSec: 0,
      putUrl: params.sign.putUrl,
      putExpiresAt: params.sign.putExpiresAt,
      putHeaders: params.sign.putHeaders,
      tus: params.sign.tus ? { ...params.sign.tus, headers: { ...params.sign.tus.headers } } : undefined,
      tusUrl: null,
      partSize: params.sign.partSize,
      partCount: params.sign.partCount,
      completedParts: 0,
      viewAs,
      errorMessage: '',
      startedAt: now,
      doneAt: null,
      wakeLockActive: Boolean(this.wakeLockSentinel),
      autoOnlineResumed: false,
      autoVisResumed: false,
      cancelling: false,
      cancelled: false,
      speedSamples: [],
    };
    this.jobs.set(params.lessonId, job);
    this.saveJobCheckpoint(job, owner);
    this.pumpQueue();
    this.emit();
    return job;
  }

  /**
   * 杀页/刷新后用重选的同文件恢复断点续传
   */
  async resumeFromCheckpoint(params: {
    lessonId: string;
    student: string;
    course: string;
    file: File;
    ext: string;
    head64Hash: string;
    checkpoint: UploadCheckpoint;
    isReplace: boolean;
  }): Promise<LocalUploadJob> {
    const owner = await this.ensureOwner();
    this.cleanupTimers(params.lessonId);
    const cp = params.checkpoint;
    const initConfirmed = cp.uploadMode === 'put' ? (isCheckpointCommitReady(cp) ? cp.sizeBytes : 0) : cp.offset;
    const validatedTusUrl =
      cp.uploadMode === 'tus' && cp.tusUrl && cp.tusEndpoint
        ? validateTusUrl(cp.tusUrl, cp.tusEndpoint)
        : null;
    const job: LocalUploadJob = {
      lessonId: params.lessonId,
      student: params.student || cp.student || '',
      course: params.course || cp.course || '',
      uploadId: cp.uploadId,
      objectKey: cp.objectKey,
      uploadMode: cp.uploadMode,
      isReplace: params.isReplace,
      fileName: params.file.name,
      ext: params.ext.toLowerCase(),
      sizeBytes: params.file.size,
      lastModified: params.file.lastModified,
      head64Hash: params.head64Hash,
      file: params.file,
      status: isCheckpointCommitReady(cp) ? 'commit-failed' : 'queued',
      confirmedOffset: initConfirmed,
      displayedBytes: initConfirmed,
      offset: initConfirmed,
      pct: initConfirmed >= params.file.size
        ? 100
        : Math.min(99, Math.round((initConfirmed / Math.max(1, params.file.size)) * 100)),
      speedBps: 0,
      etaSec: null,
      retryCount: 0,
      retryInSec: 0,
      tus:
        cp.uploadMode === 'tus' && (cp.tusEndpoint || cp.tusMetadata || cp.tusChunkSize)
          ? {
              endpoint: cp.tusEndpoint ?? '',
              headers: {},
              metadata: cp.tusMetadata ? { ...cp.tusMetadata } : {},
              chunkSize: cp.tusChunkSize ?? 6_291_456,
              tokenExpiresAt: 0,
            }
          : undefined,
      tusUrl: validatedTusUrl,
      partSize: cp.partSize ?? 8_388_608,
      partCount: cp.partCount ?? Math.ceil(params.file.size / (cp.partSize ?? 8_388_608)),
      completedParts: cp.completedParts ?? 0,
      partsSha256: cp.partsSha256,
      viewAs: cp.viewAs !== undefined ? cp.viewAs : (this.deps.getViewAs?.() ?? ''),
      errorMessage: '',
      startedAt: cp.startedAt,
      doneAt: null,
      wakeLockActive: Boolean(this.wakeLockSentinel),
      autoOnlineResumed: false,
      autoVisResumed: false,
      cancelling: false,
      cancelled: false,
      speedSamples: [],
    };
    this.jobs.set(params.lessonId, job);
    this.saveJobCheckpoint(job, owner);
    if (job.status === 'commit-failed') {
      void this.runCommit(job);
    } else {
      this.pumpQueue();
      this.emit();
    }
    return job;
  }

  /** 同标签页内存里还有 File 对象时直接继续 */
  resume(lessonId: string, opts: { autoOnline?: boolean; autoVis?: boolean } = {}): boolean {
    const job = this.jobs.get(lessonId);
    if (!job || job.status !== 'interrupted' || !job.file) return false;
    job.status = 'queued';
    job.retryCount = 0;
    job.retryInSec = 0;
    job.errorMessage = '';
    if (opts.autoOnline) job.autoOnlineResumed = true;
    if (opts.autoVis) job.autoVisResumed = true;
    if (!opts.autoOnline && !opts.autoVis) {
      job.autoOnlineResumed = false;
      job.autoVisResumed = false;
    }
    if (job.uploadMode === 'put') {
      job.confirmedOffset = 0;
      job.displayedBytes = 0;
      job.offset = 0;
      job.pct = 0;
    } else {
      job.displayedBytes = job.confirmedOffset;
      job.offset = job.confirmedOffset;
      job.pct = job.sizeBytes > 0 ? Math.min(99, Math.round((job.confirmedOffset / job.sizeBytes) * 100)) : 0;
    }
    this.pumpQueue();
    this.emit();
    return true;
  }

  /** commit 失败后重试确认（支持刷新后仅凭本地 checkpoint 直接重试确认，绝不重传字节） */
  async retryCommit(lessonId: string, fallbackMeta?: { student?: string; course?: string }): Promise<void> {
    let job = this.jobs.get(lessonId);
    if (job && job.status === 'commit-failed') {
      await this.runCommit(job);
      return;
    }
    if (job) return;
    const owner = await this.ensureOwner();
    const cp = readCheckpoint(lessonId, owner);
    if (!cp || !isCheckpointCommitReady(cp)) return;
    const ext = cp.fileName.includes('.') ? cp.fileName.split('.').pop()!.toLowerCase() : 'm4a';
    job = {
      lessonId,
      student: cp.student || fallbackMeta?.student || '',
      course: cp.course || fallbackMeta?.course || '',
      uploadId: cp.uploadId,
      objectKey: cp.objectKey,
      uploadMode: cp.uploadMode,
      isReplace: Boolean(cp.isReplace),
      fileName: cp.fileName,
      ext,
      sizeBytes: cp.sizeBytes,
      lastModified: cp.lastModified,
      head64Hash: cp.head64Hash,
      file: null,
      status: 'commit-failed',
      confirmedOffset: cp.sizeBytes,
      displayedBytes: cp.sizeBytes,
      offset: cp.sizeBytes,
      pct: 100,
      speedBps: 0,
      etaSec: null,
      retryCount: 0,
      retryInSec: 0,
      tusUrl: cp.tusUrl,
      partSize: cp.partSize,
      partCount: cp.partCount,
      completedParts: cp.completedParts ?? cp.partCount ?? 0,
      partsSha256: cp.partsSha256,
      viewAs: cp.viewAs !== undefined ? cp.viewAs : (this.deps.getViewAs?.() ?? ''),
      errorMessage: '',
      startedAt: cp.startedAt,
      doneAt: null,
      wakeLockActive: false,
      autoOnlineResumed: false,
      autoVisResumed: false,
      cancelling: false,
      cancelled: false,
      speedSamples: [],
    };
    this.jobs.set(lessonId, job);
    await this.runCommit(job);
  }

  /** 取消 / 放弃任务：传入 uploadIdOverride 时先匹配内存任务再动本地状态；确认后端 audio-cancel 成功才清本机状态，并尽力终止合法 TUS 会话 */
  async cancel(lessonId: string, uploadIdOverride?: string): Promise<void> {
    const job = this.jobs.get(lessonId);
    const targetJob =
      uploadIdOverride
        ? (job && job.uploadId === uploadIdOverride ? job : null)
        : (job ?? null);
    if (targetJob) {
      targetJob.cancelling = true;
      this.abortLocal(lessonId);
    }
    const owner = this.owner || (await this.ensureOwner());
    const rawCp = readCheckpoint(lessonId, owner);
    const targetCp =
      uploadIdOverride
        ? (rawCp && rawCp.uploadId === uploadIdOverride ? rawCp : null)
        : rawCp;
    const uid = uploadIdOverride || targetJob?.uploadId || targetCp?.uploadId;
    const viewAs = targetJob?.viewAs ?? targetCp?.viewAs ?? this.deps.getViewAs?.() ?? '';
    const rawTusUrl = targetJob?.tusUrl ?? targetCp?.tusUrl ?? null;
    const tusEndpoint = targetJob?.tus?.endpoint ?? targetCp?.tusEndpoint ?? '';
    const validTusUrl = rawTusUrl && tusEndpoint ? validateTusUrl(rawTusUrl, tusEndpoint) : null;
    const tusHeaders = targetJob?.tus?.headers ? { ...targetJob.tus.headers } : null;

    if (uid) {
      try {
        await this.apiForViewAs(viewAs, `/admin/lessons/${lessonId}/audio-cancel`, {
          method: 'POST',
          body: JSON.stringify({ uploadId: uid }),
        });
      } catch (err) {
        const apiErr = err as ApiErrorLike;
        // 后端已经不存在或已取消，仍可安全清理本机；其余失败复位 cancelling 并保留本机断点与任务后抛错
        if (apiErr.code !== 'NOT_FOUND' && apiErr.code !== 'LESSON_NOT_FOUND') {
          if (targetJob) {
            targetJob.cancelling = false;
            if (targetJob.status !== 'done' && targetJob.status !== 'commit-failed') {
              targetJob.status = 'interrupted';
              this.saveJobCheckpoint(targetJob, owner, 0);
            }
          }
          this.pumpQueue();
          this.emit();
          throw err;
        }
      }
    }

    // 仅当目标内存任务匹配时，尽力发 DELETE 终止合法 TUS 会话碎片（静默失败，不影响主流程）
    if (targetJob && validTusUrl && tusHeaders && Object.keys(tusHeaders).length > 0) {
      void xhrSend({
        method: 'DELETE',
        url: validTusUrl,
        headers: { 'Tus-Resumable': '1.0.0', ...tusHeaders },
        stallTimeoutMs: 5_000,
      }).catch(() => { /* 静默 */ });
    }

    if (targetJob) {
      targetJob.cancelled = true;
      targetJob.cancelling = false;
      if (this.jobs.get(lessonId) === targetJob) this.jobs.delete(lessonId);
    }
    clearCheckpoint(lessonId, uid);
    this.pumpQueue();
    this.emit();
  }

  /** 仅移除本地状态（如外部已取消/已替换） */
  dropLocal(lessonId: string) {
    const job = this.jobs.get(lessonId);
    const uid = job?.uploadId;
    if (job) {
      job.cancelling = true;
      job.cancelled = true;
    }
    this.abortLocal(lessonId);
    this.jobs.delete(lessonId);
    clearCheckpoint(lessonId, uid);
    this.pumpQueue();
    this.emit();
  }

  /** 退出登录 / 401：中止本地传输并落盘 checkpoint（不清空全部断点，按 owner 隔离与换人自动清理） */
  onLogout() {
    for (const [lessonId, job] of this.jobs.entries()) {
      this.abortLocal(lessonId);
      if (job.status !== 'done') {
        if (job.status !== 'commit-failed') job.status = 'interrupted';
        if (this.owner) this.saveJobCheckpoint(job, this.owner, 0);
      }
    }
    this.jobs.clear();
    this.owner = '';
    this.ownerToken = '';
    void this.releaseWakeLock();
    this.emit();
  }

  private abortLocal(lessonId: string) {
    this.cleanupTimers(lessonId);
    const abort = this.aborters.get(lessonId);
    if (abort) {
      this.aborters.delete(lessonId);
      try { abort(); } catch { /* ignore */ }
    }
  }

  private cleanupTimers(lessonId: string) {
    const rt = this.retryTimers.get(lessonId);
    if (rt != null) { clearInterval(rt); this.retryTimers.delete(lessonId); }
    const dt = this.doneTimers.get(lessonId);
    if (dt != null) { clearTimeout(dt); this.doneTimers.delete(lessonId); }
    const pt = this.progressTimers.get(lessonId);
    if (pt != null) { clearTimeout(pt); this.progressTimers.delete(lessonId); }
    this.pendingProgressJobs.delete(lessonId);
  }

  private handleOnline() {
    for (const job of this.jobs.values()) {
      if (job.status === 'interrupted' && job.file && !job.autoOnlineResumed) {
        this.resume(job.lessonId, { autoOnline: true });
      }
    }
  }

  private pumpQueue() {
    while (this.activeTransferCount() < MAX_CONCURRENT_UPLOADS) {
      let next: LocalUploadJob | null = null;
      for (const j of this.jobs.values()) {
        if (j.status === 'queued') { next = j; break; }
      }
      if (!next) break;
      next.status = 'uploading';
      void this.acquireWakeLock();
      void this.executeJob(next);
    }
    if (!this.hasLive()) void this.releaseWakeLock();
  }

  private isJobCurrent(job: LocalUploadJob): boolean {
    return !job.cancelling && !job.cancelled && this.jobs.get(job.lessonId) === job;
  }

  private assertJobAlive(job: LocalUploadJob): void {
    if (!this.isJobCurrent(job)) throw new AbortError();
  }

  private setConfirmedOffset(job: LocalUploadJob, confirmed: number) {
    const clamped = Math.min(job.sizeBytes, Math.max(0, Math.floor(confirmed)));
    job.confirmedOffset = clamped;
    job.offset = clamped;
    if (job.displayedBytes < clamped) job.displayedBytes = clamped;
    job.pct = job.sizeBytes > 0
      ? (clamped >= job.sizeBytes ? 100 : Math.min(99, Math.round((job.displayedBytes / job.sizeBytes) * 100)))
      : 0;
  }

  private recordProgress(job: LocalUploadJob, uploadedBytes: number) {
    if (!this.isJobCurrent(job)) return;
    const now = Date.now();
    // 绝不修改 confirmedOffset / offset；仅更新展示进度
    job.displayedBytes = Math.min(job.sizeBytes, Math.max(job.confirmedOffset, uploadedBytes));
    job.pct = job.sizeBytes > 0 ? Math.min(99, Math.round((job.displayedBytes / job.sizeBytes) * 100)) : 0;
    job.speedSamples.push({ t: now, bytes: job.displayedBytes });
    const cutoff = now - 10_000;
    while (job.speedSamples.length > 2 && job.speedSamples[0].t < cutoff) {
      job.speedSamples.shift();
    }
    if (job.speedSamples.length >= 2) {
      const first = job.speedSamples[0];
      const last = job.speedSamples[job.speedSamples.length - 1];
      const dt = (last.t - first.t) / 1000;
      const db = last.bytes - first.bytes;
      if (dt > 0.2 && db > 0) {
        job.speedBps = db / dt;
        const remain = Math.max(0, job.sizeBytes - job.displayedBytes);
        job.etaSec = Math.ceil(remain / job.speedBps);
      }
    }
    this.scheduleProgressEmit(job);
  }

  private async waitBackoff(job: LocalUploadJob, attempt: number): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    const ms = backoffDelayMs(attempt, Math.random, this.deps.backoffBaseMs ?? BACKOFF_BASE_MS);
    job.status = 'retrying';
    job.retryCount = attempt;
    job.retryInSec = Math.max(1, Math.ceil(ms / 1000));
    this.emit();

    const deadline = Date.now() + ms;
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        const t = this.retryTimers.get(job.lessonId);
        if (t != null) { clearInterval(t); this.retryTimers.delete(job.lessonId); }
        this.aborters.delete(job.lessonId);
        resolve(ok);
      };
      this.aborters.set(job.lessonId, () => finish(false));
      const iv = setInterval(() => {
        if (!this.isJobCurrent(job)) return finish(false);
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return finish(false);
        const left = deadline - Date.now();
        if (left <= 0) {
          job.status = 'uploading';
          job.retryInSec = 0;
          this.emit();
          return finish(true);
        }
        const nextSec = Math.max(1, Math.ceil(left / 1000));
        if (nextSec !== job.retryInSec) {
          job.retryInSec = nextSec;
          this.scheduleProgressEmit(job);
        }
      }, 250);
      this.retryTimers.set(job.lessonId, iv);
    });
  }

  private isRetryableError(err: unknown): boolean {
    const apiErr = err as ApiErrorLike & { retryable?: boolean };
    if (apiErr?.retryable === false) return false;
    if (apiErr?.retryable === true) return true;
    const status = apiErr?.status;
    if (!status) return true; // 网络错误或超时
    if (status >= 500) return true;
    return status === 408 || status === 423 || status === 429;
  }

  private async withRetries<T>(job: LocalUploadJob, op: (attempt: number) => Promise<T>): Promise<T> {
    const maxRetries = (this.deps.backoffBaseMs ?? BACKOFF_BASE_MS).length;
    let attempt = 0;
    for (;;) {
      this.assertJobAlive(job);
      try {
        return await op(attempt);
      } catch (err) {
        if (err instanceof AbortError || !this.isJobCurrent(job)) throw new AbortError();
        if (!this.isRetryableError(err)) throw err;
        attempt++;
        if (attempt > maxRetries || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          throw err;
        }
        const ok = await this.waitBackoff(job, attempt);
        if (!this.isJobCurrent(job)) throw new AbortError();
        if (!ok) throw err;
      }
    }
  }

  private async executeJob(job: LocalUploadJob) {
    try {
      if (!job.file) throw new Error('NO_FILE');
      if (job.uploadMode === 'put') {
        await this.uploadPut(job);
      } else if (job.uploadMode === 'tus') {
        await this.uploadTus(job);
      } else {
        await this.uploadParts(job);
      }
      if (!this.isJobCurrent(job)) return;
      // 字节传完，先标记已确认传完并落盘 commit-failed 阶段（防止 commit 前崩溃丢进度），再释放传输并发槽去 commit
      this.setConfirmedOffset(job, job.sizeBytes);
      job.displayedBytes = job.sizeBytes;
      job.pct = 100;
      job.status = 'committing';
      this.saveJobCheckpoint(job, this.owner);
      this.pumpQueue();
      this.emit();
      await this.runCommit(job);
    } catch (err) {
      if (err instanceof AbortError || !this.isJobCurrent(job)) {
        this.pumpQueue();
        return;
      }
      const apiErr = err as ApiErrorLike;
      if (apiErr.code && TERMINAL_COMMIT_CODES.has(apiErr.code)) {
        this.jobs.delete(job.lessonId);
        clearCheckpoint(job.lessonId, job.uploadId);
        this.pumpQueue();
        this.emit();
        this.deps.onServerRejected?.(job.lessonId, apiErr, job);
        return;
      }
      job.status = 'interrupted';
      job.retryCount = 0;
      job.retryInSec = 0;
      job.displayedBytes = job.confirmedOffset;
      job.pct = job.sizeBytes > 0 ? Math.min(99, Math.round((job.confirmedOffset / job.sizeBytes) * 100)) : 0;
      job.autoOnlineResumed = false;
      job.errorMessage = apiErr.code === 'FORBIDDEN'
        ? '当前视角无权继续上传，请切回原视角重试'
        : (apiErr.message || '网络断开');
      this.saveJobCheckpoint(job, this.owner, 0);
      this.pumpQueue();
      this.emit();
      if (apiErr.code === 'FORBIDDEN') {
        this.deps.onToast?.(job.errorMessage);
      }
    }
  }

  // ---------- PUT 上传（≤ 20 MiB） ----------

  private async renewPut(job: LocalUploadJob): Promise<'signed' | 'alreadyUploaded'> {
    this.assertJobAlive(job);
    try {
      const res = await this.apiForViewAs<{ putUrl?: string; putExpiresAt?: number; alreadyUploaded?: boolean }>(
        job.viewAs,
        `/admin/lessons/${job.lessonId}/audio-part-sign`,
        { method: 'POST', body: JSON.stringify({ uploadId: job.uploadId, kind: 'put-renew' }) },
      );
      this.assertJobAlive(job);
      if (res.alreadyUploaded) return 'alreadyUploaded';
      if (res.putUrl) job.putUrl = res.putUrl;
      if (res.putExpiresAt) job.putExpiresAt = res.putExpiresAt;
      return 'signed';
    } catch (err) {
      this.assertJobAlive(job);
      const apiErr = err as ApiErrorLike;
      if (isStorageAlreadyExistsError(apiErr.status, apiErr.code, apiErr.message)) {
        return 'alreadyUploaded';
      }
      throw err;
    }
  }

  private async uploadPut(job: LocalUploadJob) {
    await this.withRetries(job, async () => {
      this.assertJobAlive(job);
      if (!job.putUrl || (job.putExpiresAt && job.putExpiresAt - Date.now() < TUS_RENEW_LEAD_MS)) {
        const state = await this.renewPut(job);
        this.assertJobAlive(job);
        if (state === 'alreadyUploaded') {
          this.setConfirmedOffset(job, job.sizeBytes);
          return;
        }
      }
      const sendPut = () => {
        this.assertJobAlive(job);
        return xhrSend({
          method: 'PUT',
          url: job.putUrl!,
          headers: job.putHeaders,
          body: job.file!,
          stallTimeoutMs: this.deps.stallTimeoutMs,
          onProgress: (loaded) => this.recordProgress(job, loaded),
          registerAbort: (a) => this.aborters.set(job.lessonId, a),
        });
      };

      let res = await sendPut();
      this.aborters.delete(job.lessonId);
      this.assertJobAlive(job);
      if (res.status === 401 || res.status === 403) {
        const state = await this.renewPut(job);
        this.assertJobAlive(job);
        if (state === 'alreadyUploaded') {
          this.setConfirmedOffset(job, job.sizeBytes);
          return;
        }
        res = await sendPut();
        this.aborters.delete(job.lessonId);
        this.assertJobAlive(job);
      }
      if (isStorageAlreadyExistsError(res.status, undefined, res.bodyText)) {
        this.setConfirmedOffset(job, job.sizeBytes);
        return;
      }
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(new Error(`PUT 失败（${res.status}）`), { status: res.status });
      }
      this.setConfirmedOffset(job, job.sizeBytes);
    });
  }

  // ---------- TUS 1.0.0 上传（> 20 MiB，零外部依赖） ----------

  private async renewTus(job: LocalUploadJob): Promise<'signed' | 'alreadyUploaded'> {
    this.assertJobAlive(job);
    try {
      const res = await this.apiForViewAs<{
        alreadyUploaded?: boolean;
        tus?: {
          endpoint?: string;
          headers: Record<string, string>;
          metadata?: Record<string, string>;
          chunkSize?: number;
          tokenExpiresAt: number;
        };
      }>(
        job.viewAs,
        `/admin/lessons/${job.lessonId}/audio-part-sign`,
        { method: 'POST', body: JSON.stringify({ uploadId: job.uploadId, kind: 'tus-renew' }) },
      );
      this.assertJobAlive(job);
      if (res.alreadyUploaded) return 'alreadyUploaded';
      if (!res.tus) throw Object.assign(new Error('缺少续传凭证'), { status: 500 });
      if (!job.tus) {
        job.tus = {
          endpoint: res.tus.endpoint || '',
          headers: { ...res.tus.headers },
          metadata: res.tus.metadata ? { ...res.tus.metadata } : {},
          chunkSize: res.tus.chunkSize || 6_291_456,
          tokenExpiresAt: res.tus.tokenExpiresAt,
        };
      } else {
        if (res.tus.endpoint) job.tus.endpoint = res.tus.endpoint;
        if (res.tus.metadata) job.tus.metadata = { ...res.tus.metadata };
        if (res.tus.chunkSize) job.tus.chunkSize = res.tus.chunkSize;
        job.tus.headers = { ...res.tus.headers };
        job.tus.tokenExpiresAt = res.tus.tokenExpiresAt;
      }
      // 校验已有 tusUrl 与最新 endpoint 一致；不合法则清坏地址
      if (job.tusUrl && job.tus.endpoint && !validateTusUrl(job.tusUrl, job.tus.endpoint)) {
        job.tusUrl = null;
        this.saveJobCheckpoint(job, this.owner);
      }
      return 'signed';
    } catch (err) {
      this.assertJobAlive(job);
      const apiErr = err as ApiErrorLike;
      if (isStorageAlreadyExistsError(apiErr.status, apiErr.code, apiErr.message)) {
        return 'alreadyUploaded';
      }
      throw err;
    }
  }

  private async ensureTusToken(job: LocalUploadJob): Promise<'signed' | 'alreadyUploaded'> {
    this.assertJobAlive(job);
    if (!job.tus || job.tus.tokenExpiresAt - Date.now() < TUS_RENEW_LEAD_MS) {
      return this.renewTus(job);
    }
    return 'signed';
  }

  private async headTusOffset(job: LocalUploadJob): Promise<{ offset?: number; gone?: boolean; alreadyUploaded?: boolean }> {
    const tokenState = await this.ensureTusToken(job);
    this.assertJobAlive(job);
    if (tokenState === 'alreadyUploaded') return { alreadyUploaded: true };
    const validUrl = validateTusUrl(job.tusUrl, job.tus?.endpoint);
    if (!validUrl) {
      job.tusUrl = null;
      this.saveJobCheckpoint(job, this.owner);
      return { gone: true };
    }
    const sendHead = (url: string) => {
      this.assertJobAlive(job);
      return xhrSend({
        method: 'HEAD',
        url,
        headers: { 'Tus-Resumable': '1.0.0', ...job.tus!.headers },
        stallTimeoutMs: this.deps.stallTimeoutMs,
        registerAbort: (a) => this.aborters.set(job.lessonId, a),
      });
    };
    let res = await sendHead(validUrl);
    this.aborters.delete(job.lessonId);
    this.assertJobAlive(job);
    if (res.status === 401 || res.status === 403) {
      const renewed = await this.renewTus(job);
      this.assertJobAlive(job);
      if (renewed === 'alreadyUploaded') return { alreadyUploaded: true };
      const revalidatedUrl = validateTusUrl(job.tusUrl, job.tus?.endpoint);
      if (!revalidatedUrl) {
        job.tusUrl = null;
        this.saveJobCheckpoint(job, this.owner);
        return { gone: true };
      }
      res = await sendHead(revalidatedUrl);
      this.aborters.delete(job.lessonId);
      this.assertJobAlive(job);
    }
    if (res.status === 404 || res.status === 410) {
      return { gone: true };
    }
    if (res.status >= 200 && res.status < 300) {
      const rawOff = res.headers['upload-offset'];
      if (rawOff != null && /^\d+$/.test(rawOff)) {
        const off = Number(rawOff);
        if (Number.isInteger(off) && off >= 0 && off <= job.sizeBytes) {
          return { offset: off };
        }
      }
      throw Object.assign(new Error('HEAD 返回的 Upload-Offset 无效'), { status: 502 });
    }
    throw Object.assign(new Error(`HEAD 校正失败（${res.status}）`), { status: res.status });
  }

  private async createTusSession(job: LocalUploadJob): Promise<'created' | 'alreadyUploaded'> {
    return this.withRetries(job, async () => {
      const tokenState = await this.ensureTusToken(job);
      this.assertJobAlive(job);
      if (tokenState === 'alreadyUploaded') return 'alreadyUploaded';
      if (!job.tus?.endpoint) {
        throw Object.assign(new Error('缺少续传地址，请重新选择文件上传'), { status: 400 });
      }
      const makeHeaders = () => ({
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(job.sizeBytes),
        'Upload-Metadata': encodeTusMetadata(job.tus!.metadata),
        ...job.tus!.headers,
      });
      this.assertJobAlive(job);
      let res = await xhrSend({
        method: 'POST',
        url: job.tus!.endpoint,
        headers: makeHeaders(),
        stallTimeoutMs: this.deps.stallTimeoutMs,
        registerAbort: (a) => this.aborters.set(job.lessonId, a),
      });
      this.aborters.delete(job.lessonId);
      this.assertJobAlive(job);
      if (res.status === 401 || res.status === 403) {
        const renewed = await this.renewTus(job);
        this.assertJobAlive(job);
        if (renewed === 'alreadyUploaded') return 'alreadyUploaded';
        if (!job.tus?.endpoint) {
          throw Object.assign(new Error('缺少续传地址，请重新选择文件上传'), { status: 400 });
        }
        res = await xhrSend({
          method: 'POST',
          url: job.tus!.endpoint,
          headers: makeHeaders(),
          stallTimeoutMs: this.deps.stallTimeoutMs,
          registerAbort: (a) => this.aborters.set(job.lessonId, a),
        });
        this.aborters.delete(job.lessonId);
        this.assertJobAlive(job);
      }
      if (isStorageAlreadyExistsError(res.status, undefined, res.bodyText)) {
        return 'alreadyUploaded';
      }
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(new Error(`创建 TUS 会话失败（${res.status}）`), { status: res.status });
      }
      const loc = res.headers['location'];
      const validated = validateTusUrl(loc, job.tus!.endpoint);
      if (!validated) {
        throw Object.assign(new Error('TUS 会话返回的 Location 地址无效或跨源'), { status: 400 });
      }
      job.tusUrl = validated;
      this.saveJobCheckpoint(job, this.owner);
      return 'created';
    });
  }

  private async uploadTus(job: LocalUploadJob) {
    let recreateCount = 0;
    const ensureSession = async (): Promise<'ready' | 'alreadyUploaded'> => {
      this.assertJobAlive(job);
      if (!job.tusUrl) {
        const created = await this.createTusSession(job);
        this.assertJobAlive(job);
        if (created === 'alreadyUploaded') {
          this.setConfirmedOffset(job, job.sizeBytes);
          return 'alreadyUploaded';
        }
        return 'ready';
      }
      // 续传前先校验 tusUrl 来源并 HEAD 校验服务端实际 offset
      const head = await this.withRetries(job, () => this.headTusOffset(job));
      this.assertJobAlive(job);
      if (head.alreadyUploaded) {
        this.setConfirmedOffset(job, job.sizeBytes);
        return 'alreadyUploaded';
      }
      if (head.gone) {
        if (recreateCount >= 2) {
          throw Object.assign(new Error('上传会话已过期且重建失败，请稍后重试'), { status: 410 });
        }
        recreateCount++;
        job.tusUrl = null;
        this.setConfirmedOffset(job, 0);
        job.displayedBytes = 0;
        job.pct = 0;
        this.saveJobCheckpoint(job, this.owner);
        const created = await this.createTusSession(job);
        this.assertJobAlive(job);
        if (created === 'alreadyUploaded') {
          this.setConfirmedOffset(job, job.sizeBytes);
          return 'alreadyUploaded';
        }
        return 'ready';
      }
      if (head.offset != null) {
        this.setConfirmedOffset(job, head.offset);
        job.displayedBytes = job.confirmedOffset;
        job.pct = job.sizeBytes > 0 ? Math.min(99, Math.round((job.confirmedOffset / job.sizeBytes) * 100)) : 0;
        this.saveJobCheckpoint(job, this.owner);
        this.scheduleProgressEmit(job);
      }
      return 'ready';
    };

    const initState = await ensureSession();
    this.assertJobAlive(job);
    if (initState === 'alreadyUploaded') return;

    const chunkSize = job.tus?.chunkSize || 6_291_456;
    let stalled409Count = 0;

    while (job.confirmedOffset < job.sizeBytes) {
      this.assertJobAlive(job);
      let needRecreate = false;
      let alreadyUploaded = false;

      await this.withRetries(job, async (attempt) => {
        const tokenState = await this.ensureTusToken(job);
        this.assertJobAlive(job);
        if (tokenState === 'alreadyUploaded') {
          alreadyUploaded = true;
          return;
        }
        // 异常重发前先 HEAD 校对服务端已确认位置，防止切片错位或发送空 PATCH
        if (attempt > 0 && job.tusUrl) {
          const head = await this.headTusOffset(job);
          this.assertJobAlive(job);
          if (head.alreadyUploaded) {
            alreadyUploaded = true;
            return;
          }
          if (head.gone) {
            needRecreate = true;
            return;
          }
          if (head.offset != null) {
            this.setConfirmedOffset(job, head.offset);
            job.displayedBytes = job.confirmedOffset;
            this.saveJobCheckpoint(job, this.owner);
            if (job.confirmedOffset >= job.sizeBytes) return;
          }
        }

        const validUrl = validateTusUrl(job.tusUrl, job.tus?.endpoint);
        if (!validUrl) {
          needRecreate = true;
          return;
        }

        const start = job.confirmedOffset;
        if (start >= job.sizeBytes) return;
        const end = Math.min(job.sizeBytes, start + chunkSize);
        if (end <= start) return;
        const slice = job.file!.slice(start, end);

        const sendPatch = (url: string) => {
          this.assertJobAlive(job);
          return xhrSend({
            method: 'PATCH',
            url,
            headers: {
              'Tus-Resumable': '1.0.0',
              'Content-Type': 'application/offset+octet-stream',
              'Upload-Offset': String(start),
              ...job.tus!.headers,
            },
            body: slice,
            stallTimeoutMs: this.deps.stallTimeoutMs,
            onProgress: (loaded) => this.recordProgress(job, start + loaded),
            registerAbort: (a) => this.aborters.set(job.lessonId, a),
          });
        };

        let res = await sendPatch(validUrl);
        this.aborters.delete(job.lessonId);
        this.assertJobAlive(job);
        if (res.status === 401 || res.status === 403) {
          const renewed = await this.renewTus(job);
          this.assertJobAlive(job);
          if (renewed === 'alreadyUploaded') {
            alreadyUploaded = true;
            return;
          }
          const revalidatedUrl = validateTusUrl(job.tusUrl, job.tus?.endpoint);
          if (!revalidatedUrl) {
            job.tusUrl = null;
            this.saveJobCheckpoint(job, this.owner);
            needRecreate = true;
            return;
          }
          res = await sendPatch(revalidatedUrl);
          this.aborters.delete(job.lessonId);
          this.assertJobAlive(job);
        }
        if (res.status === 404 || res.status === 410) {
          needRecreate = true;
          return;
        }
        if (res.status === 409) {
          if (isStorageAlreadyExistsError(res.status, undefined, res.bodyText)) {
            alreadyUploaded = true;
            return;
          }
          const head = await this.headTusOffset(job);
          this.assertJobAlive(job);
          if (head.alreadyUploaded) {
            alreadyUploaded = true;
            return;
          }
          if (head.gone) {
            needRecreate = true;
            return;
          }
          const corrected = head.offset ?? start;
          if (corrected > start) {
            // 有真实进展：推进已确认位置并重置无进展计数
            stalled409Count = 0;
            this.setConfirmedOffset(job, corrected);
            job.displayedBytes = job.confirmedOffset;
            this.saveJobCheckpoint(job, this.owner);
            this.scheduleProgressEmit(job);
            return;
          }
          // offset 未前进：同步回服务端位置并纳入有界退避重试，最多 3 次即转 interrupted
          this.setConfirmedOffset(job, corrected);
          job.displayedBytes = job.confirmedOffset;
          this.saveJobCheckpoint(job, this.owner);
          stalled409Count++;
          throw Object.assign(new Error('分片偏移量冲突且未前进，请稍后重试'), {
            status: 409,
            retryable: stalled409Count < MAX_STALLED_409_RETRIES,
          });
        }
        if (res.status < 200 || res.status >= 300) {
          throw Object.assign(new Error(`分片上传失败（${res.status}）`), { status: res.status });
        }
        // Astra P1-3: 严格校验 2xx Upload-Offset 存在、为合法非负整数且精确等于本片预期结束位置 end
        const rawNext = res.headers['upload-offset'];
        const parsedNext = rawNext != null && /^\d+$/.test(rawNext) ? Number(rawNext) : NaN;
        if (!Number.isInteger(parsedNext) || parsedNext !== end) {
          const head = await this.headTusOffset(job);
          this.assertJobAlive(job);
          if (head.alreadyUploaded) {
            alreadyUploaded = true;
            return;
          }
          if (head.gone) {
            needRecreate = true;
            return;
          }
          const reconciled = head.offset ?? start;
          this.setConfirmedOffset(job, reconciled);
          job.displayedBytes = job.confirmedOffset;
          this.saveJobCheckpoint(job, this.owner);
          stalled409Count++;
          throw Object.assign(new Error('分片响应偏移量异常，请稍后重试'), {
            status: 502,
            retryable: stalled409Count < MAX_STALLED_409_RETRIES,
          });
        }
        stalled409Count = 0;
        this.setConfirmedOffset(job, parsedNext);
        job.displayedBytes = job.confirmedOffset;
        this.saveJobCheckpoint(job, this.owner);
        this.scheduleProgressEmit(job);
      });

      this.assertJobAlive(job);
      if (alreadyUploaded) {
        this.setConfirmedOffset(job, job.sizeBytes);
        return;
      }
      if (needRecreate) {
        if (recreateCount >= 2) {
          throw Object.assign(new Error('上传会话已失效，请稍后继续上传'), { status: 410 });
        }
        recreateCount++;
        job.tusUrl = null;
        this.setConfirmedOffset(job, 0);
        job.displayedBytes = 0;
        job.pct = 0;
        this.saveJobCheckpoint(job, this.owner);
        const created = await this.createTusSession(job);
        this.assertJobAlive(job);
        if (created === 'alreadyUploaded') {
          this.setConfirmedOffset(job, job.sizeBytes);
          return;
        }
      }
    }
  }

  // ---------- Parts 降级模式（8 MiB 分片 + 整文件 SHA-256） ----------

  private async uploadParts(job: LocalUploadJob) {
    const partSize = job.partSize || 8_388_608;
    const partCount = job.partCount || Math.ceil(job.sizeBytes / partSize);
    job.partSize = partSize;
    job.partCount = partCount;

    for (let part = job.completedParts + 1; part <= partCount; part++) {
      this.assertJobAlive(job);
      const start = (part - 1) * partSize;
      const end = Math.min(job.sizeBytes, part * partSize);
      const slice = job.file!.slice(start, end);

      await this.withRetries(job, async () => {
        this.assertJobAlive(job);
        let signed: { partUrl?: string; alreadyUploaded?: boolean };
        try {
          signed = await this.apiForViewAs<{ partUrl?: string; alreadyUploaded?: boolean }>(
            job.viewAs,
            `/admin/lessons/${job.lessonId}/audio-part-sign`,
            { method: 'POST', body: JSON.stringify({ uploadId: job.uploadId, kind: 'part', part }) },
          );
        } catch (err) {
          this.assertJobAlive(job);
          const apiErr = err as ApiErrorLike;
          if (isStorageAlreadyExistsError(apiErr.status, apiErr.code, apiErr.message)) {
            return;
          }
          throw err;
        }
        this.assertJobAlive(job);
        if (signed.alreadyUploaded) return;
        const res = await xhrSend({
          method: 'PUT',
          url: signed.partUrl!,
          body: slice,
          stallTimeoutMs: this.deps.stallTimeoutMs,
          onProgress: (loaded) => this.recordProgress(job, start + loaded),
          registerAbort: (a) => this.aborters.set(job.lessonId, a),
        });
        this.aborters.delete(job.lessonId);
        this.assertJobAlive(job);
        if (isStorageAlreadyExistsError(res.status, undefined, res.bodyText)) {
          return;
        }
        if (res.status < 200 || res.status >= 300) {
          throw Object.assign(new Error(`分片 ${part} 上传失败（${res.status}）`), { status: res.status });
        }
      });

      this.assertJobAlive(job);
      job.completedParts = part;
      this.setConfirmedOffset(job, end);
      job.displayedBytes = job.confirmedOffset;
      this.saveJobCheckpoint(job, this.owner);
      this.scheduleProgressEmit(job);
    }

    if (!job.partsSha256) {
      this.assertJobAlive(job);
      const sha = await computeFullFileSha256(job.file!);
      this.assertJobAlive(job);
      job.partsSha256 = sha;
      this.saveJobCheckpoint(job, this.owner);
    }
  }

  // ---------- Commit ----------

  private async runCommit(job: LocalUploadJob) {
    if (!this.isJobCurrent(job)) return;
    job.status = 'committing';
    job.errorMessage = '';
    this.saveJobCheckpoint(job, this.owner);
    this.emit();
    try {
      const payload: Record<string, unknown> = {
        uploadId: job.uploadId,
        sizeBytes: job.sizeBytes,
      };
      if (job.uploadMode === 'parts') {
        payload.sha256 = job.partsSha256;
        payload.parts = job.partCount;
      }
      const res = await this.apiForViewAs<{ upload: ActiveManualUpload }>(
        job.viewAs,
        `/admin/lessons/${job.lessonId}/audio-commit`,
        { method: 'POST', body: JSON.stringify(payload) },
      );
      if (!this.isJobCurrent(job)) return;
      clearCheckpoint(job.lessonId, job.uploadId);
      job.status = 'done';
      job.pct = 100;
      job.doneAt = Date.now();
      job.file = null; // 释放文件引用
      if (!this.hasLive()) void this.releaseWakeLock();
      this.emit();
      this.deps.onCommitted?.(job.lessonId, res.upload, job);
      const dt = setTimeout(() => {
        if (this.jobs.get(job.lessonId) === job && job.status === 'done') {
          this.jobs.delete(job.lessonId);
          this.emit();
        }
      }, 15_000);
      (dt as unknown as { unref?: () => void }).unref?.();
      this.doneTimers.set(job.lessonId, dt);
    } catch (err) {
      if (!this.isJobCurrent(job)) return;
      const apiErr = err as ApiErrorLike;
      if (apiErr.code === 'UPLOAD_INCOMPLETE') {
        // Astra P1-3: 真实缺字节显式撤销 commit-failed 阶段，降级回 uploading 并写回 checkpoint
        if (job.uploadMode === 'put') {
          this.setConfirmedOffset(job, 0);
          job.displayedBytes = 0;
          job.pct = 0;
          job.errorMessage = apiErr.message || '云端还没收到完整文件，请重新上传';
        } else if (job.uploadMode === 'parts') {
          job.completedParts = 0;
          job.partsSha256 = undefined;
          this.setConfirmedOffset(job, 0);
          job.displayedBytes = 0;
          job.pct = 0;
          job.errorMessage = apiErr.message || '云端分片不完整，请继续上传补齐缺失分片';
        } else {
          const actual = typeof apiErr.body?.actualBytes === 'number' && Number.isFinite(apiErr.body.actualBytes) && apiErr.body.actualBytes >= 0 && apiErr.body.actualBytes < job.sizeBytes
            ? Math.floor(apiErr.body.actualBytes)
            : 0;
          this.setConfirmedOffset(job, actual);
          job.displayedBytes = job.confirmedOffset;
          job.pct = job.sizeBytes > 0 ? Math.min(99, Math.round((job.confirmedOffset / job.sizeBytes) * 100)) : 0;
          job.errorMessage = apiErr.message || '云端还没收到完整文件，请重选文件续传';
        }
        job.status = 'interrupted';
        this.saveJobCheckpoint(job, this.owner, 0);
        // 刷新后无内存 File 的临时 retryCommit 任务在落盘 uploading 断点后撤除，让 UI 回到重选文件续传/重新上传分支
        if (!job.file && this.jobs.get(job.lessonId) === job) {
          this.jobs.delete(job.lessonId);
        }
        if (!this.hasLive()) void this.releaseWakeLock();
        this.emit();
        this.deps.onToast?.(job.errorMessage);
        return;
      }
      if (apiErr.code && TERMINAL_COMMIT_CODES.has(apiErr.code)) {
        // 明确业务终态拒绝（ALREADY_PUBLISHED / LESSON_CANCELLED / INVALID_CONTAINER / NOT_FOUND / STUDENT_CHANGED 等）
        if (this.jobs.get(job.lessonId) === job) this.jobs.delete(job.lessonId);
        clearCheckpoint(job.lessonId, job.uploadId);
        if (!this.hasLive()) void this.releaseWakeLock();
        this.emit();
        this.deps.onServerRejected?.(job.lessonId, apiErr, job);
        return;
      }
      // 可恢复错误（409 UPLOAD_BUSY / 429 / 403 视角 / 503 STORAGE_UNAVAILABLE / 5xx / 网络超时）：保留 job 与 checkpoint 处于 commit-failed 供「重试确认」
      job.status = 'commit-failed';
      job.errorMessage = apiErr.code === 'UPLOAD_BUSY'
        ? '上一个确认请求还在处理中，请稍候点击「重试确认」'
        : apiErr.code === 'FORBIDDEN'
          ? '当前视角无权确认上传，请切回原视角后点「重试确认」'
          : apiErr.code === 'STORAGE_UNAVAILABLE'
            ? '存储服务暂时不可用，请稍候点击「重试确认」'
            : '文件已传完，确认时网络断了';
      this.saveJobCheckpoint(job, this.owner, 0);
      if (!this.hasLive()) void this.releaseWakeLock();
      this.emit();
    }
  }

  // ---------- 本地心跳 / 标题 / Wake Lock ----------

  private saveJobCheckpoint(job: LocalUploadJob, owner: string, heartbeatOverride?: number) {
    if (!owner || !this.isJobCurrent(job)) return;
    const isActivelyRunning =
      job.status === 'uploading' || job.status === 'retrying' || job.status === 'queued' || job.status === 'committing';
    const heartbeatAt = heartbeatOverride !== undefined ? heartbeatOverride : (isActivelyRunning ? Date.now() : 0);
    const phase: 'uploading' | 'commit-failed' =
      job.status === 'commit-failed' || job.status === 'committing'
        ? 'commit-failed'
        : (job.status !== 'interrupted' && job.sizeBytes > 0 && job.confirmedOffset >= job.sizeBytes)
          ? 'commit-failed'
          : 'uploading';
    const lessonTitle = [job.student, job.course].filter(Boolean).join(' · ') || job.fileName;
    writeCheckpoint(job.lessonId, {
      uploadId: job.uploadId,
      lessonId: job.lessonId,
      objectKey: job.objectKey,
      uploadMode: job.uploadMode,
      fileName: job.fileName,
      sizeBytes: job.sizeBytes,
      lastModified: job.lastModified,
      head64Hash: job.head64Hash,
      tusUrl: job.tusUrl,
      tusEndpoint: job.tus?.endpoint || undefined,
      tusMetadata: job.tus?.metadata ? { ...job.tus.metadata } : undefined,
      tusChunkSize: job.tus?.chunkSize || undefined,
      offset: job.confirmedOffset,
      phase,
      startedAt: job.startedAt,
      heartbeatAt,
      owner,
      isReplace: job.isReplace,
      completedParts: job.completedParts,
      partSize: job.partSize,
      partCount: job.partCount,
      partsSha256: job.partsSha256,
      viewAs: job.viewAs,
      lessonTitle,
      student: job.student,
      course: job.course,
    });
  }

  private syncHeartbeat() {
    const need = this.activeTransferCount() > 0;
    if (need && this.heartbeatTimer == null) {
      this.heartbeatTimer = setInterval(() => {
        for (const job of this.jobs.values()) {
          if (job.status === 'uploading' || job.status === 'retrying') {
            this.saveJobCheckpoint(job, this.owner);
          }
        }
      }, HEARTBEAT_INTERVAL_MS);
    } else if (!need && this.heartbeatTimer != null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private syncTitle() {
    if (typeof document === 'undefined') return;
    const live: LocalUploadJob[] = [];
    for (const j of this.jobs.values()) {
      if (j.status === 'uploading' || j.status === 'retrying' || j.status === 'committing') live.push(j);
    }
    if (live.length) {
      const avg = Math.round(live.reduce((s, j) => s + j.pct, 0) / live.length);
      document.title = `(${avg}%) 上传中 · ${this.baseTitle}`;
    } else if (document.title !== this.baseTitle) {
      document.title = this.baseTitle;
    }
  }

  private async acquireWakeLock() {
    if (this.wakeLockSentinel || this.wakeLockPending) return;
    const wl = (typeof navigator !== 'undefined'
      ? (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void>; addEventListener?: (t: string, fn: () => void) => void }> } }).wakeLock
      : undefined);
    if (!wl) return;
    const p = (async () => {
      try {
        const sentinel = await wl.request('screen');
        if (!this.hasLive()) {
          try { await sentinel.release(); } catch { /* ignore */ }
          return;
        }
        this.wakeLockSentinel = sentinel;
        sentinel.addEventListener?.('release', () => {
          if (this.wakeLockSentinel === sentinel) {
            this.wakeLockSentinel = null;
            for (const j of this.jobs.values()) j.wakeLockActive = false;
            this.emit();
          }
        });
        for (const j of this.jobs.values()) j.wakeLockActive = true;
        this.emit();
      } catch {
        // 失败静默，文案不写「已开启防息屏」
      } finally {
        this.wakeLockPending = null;
      }
    })();
    this.wakeLockPending = p;
    await p;
  }

  private async releaseWakeLock() {
    const s = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    for (const j of this.jobs.values()) j.wakeLockActive = false;
    if (s) {
      try { await s.release(); } catch { /* ignore */ }
    }
  }
}
