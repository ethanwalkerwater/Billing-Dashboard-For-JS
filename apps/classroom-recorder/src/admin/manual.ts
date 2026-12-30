/**
 * 课程手动上传音频 · 前端类型、状态机、校验、弹窗、详情组件、版本预览与底部托盘
 * 严格按契约 v1.0（§1.1 类型、§1.14 错误码、§2.2 状态机、§2.4 详情、§2.7 托盘）实现。
 */
import { sniffContainer, SUPPORTED_AUDIO_EXTS, type SniffResult } from '../server/audio-container';
import {
  computeHead64Hash,
  isCheckpointCommitReady,
  type ApiErrorLike,
  type LocalUploadJob,
  type UploadCheckpoint,
} from './upload';

// ---------- §1.1 公共类型 ----------

export type Stage =
  | 'recording'
  | 'queued'
  | 'transcribing'
  | 'summarizing'
  | 'done'
  | 'failed'
  | 'empty'
  | 'unrecorded';
export type AudioSource = 'app' | 'manual';
export type UploadMode = 'put' | 'tus' | 'parts';
export type UploadStatus =
  | 'signing'
  | 'uploaded'
  | 'submitting'
  | 'transcribing'
  | 'summarizing'
  | 'published'
  | 'failed'
  | 'cancelled';
export type UploadErrorCode =
  | 'EMPTY_RECORDING'
  | 'ASR_REJECTED'
  | 'ASR_FAILED'
  | 'SUMMARY_FAILED'
  | 'OBJECT_MISSING'
  | 'INVALID_CONTAINER'
  | 'LESSON_CANCELLED'
  | 'EXPIRED'
  | 'UNKNOWN';

export interface Stats {
  first: number;
  last: number;
  learn: number;
  brk: number;
  chat: number;
  share: number;
}

export interface Archive {
  segments: Array<{ start: number; end: number; kind: string; title: string; detail: string }>;
  moments: unknown[];
  stats: Stats;
  parts?: Array<{ lessonId: string; start: number; end: number; clock0: number; plan: number }>;
}

export interface ManualUploadBrief {
  uploadId: string;
  status: UploadStatus;
  uploadMode: UploadMode;
  isReplace: boolean;
  updatedAt: number;
  unsure?: boolean;
}

export interface ActiveManualUpload extends ManualUploadBrief {
  fileName: string;
  ext: string;
  sizeBytes: number;
  clientDurationSec: number | null;
  audioSec: number | null;
  error: string;
  errorCode: UploadErrorCode | null;
  attempts: number;
  unsure: boolean;
  canResubmit: boolean;
  actorName: string;
  isProxy: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface VersionSummary {
  slot: 'original' | 'previous';
  version: number;
  savedAt: number;
  stage: 'done' | 'empty' | 'failed';
  audioSource: AudioSource;
  audioFileName: string | null;
  audioExt: string;
  audioSec: number | null;
  share: number | null;
  uploadedByName: string | null;
  audioExpired: boolean;
  sameAsCurrent: boolean;
  sameAsOriginal: boolean;
}

export interface Capabilities {
  canUpload: boolean;
  canReplace: boolean;
  canRollback: boolean;
  canRemove: boolean;
  uploadAsProxy: boolean;
  ownerName: string;
  reason: string;
}

export interface LessonsPage {
  nextCursor: string | null;
  syncedAt: number;
  stale: boolean;
  scheduleMissing: boolean;
  counts: { needsUpload: number; unrecorded: number };
}

export interface Row {
  audioDeletedAt?: number | null;
  _id: string;
  student: string;
  course: string;
  kind?: 'lesson' | 'adhoc' | 'meeting' | 'merged';
  teacherName: string;
  startAt: number;
  endAt: number;
  audioSec?: number | null;
  stage: Stage;
  attempts: number;
  promptVersion: number | null;
  stats?: Stats | null;
  // 新增字段（旧快照兼容可选）
  studentIds?: string[];
  lessonGeneration?: number;
  audioSource?: AudioSource | null;
  audioVersion?: number;
  uploadedByName?: string | null;
  uploadedByProxy?: boolean;
  replaced?: boolean;
  activeManualUpload?: ManualUploadBrief | null;
}

export interface Detail extends Row {
  missingFinish?: boolean;
  error?: string;
  transcript?: string;
  transcriptEdited?: boolean;
  summary?: string;
  editedSummary?: string;
  mins: number;
  gapMinutes?: number;
  fileName: string;
  audioUrl: string | null;
  audioDeletedAt?: number | null;
  reportUrl: string | null;
  archive?: Archive | null;
  recStart: number;
  updatedAt?: number;
  asrTaskId?: number | null;
  diar?: { tencentSubmit?: string } | null;
  sourceLessons?: Array<{ _id: string; startAt: number; endAt: number }>;
  // §1.4.2 新增（旧快照缺省兼容）
  hasRow?: boolean;
  removedAt?: number | null;
  planMins?: number;
  audioFileName?: string | null;
  audioExt?: string;
  uploadedAt?: number | null;
  activeManualUpload?: ActiveManualUpload | null;
  versions?: {
    original: VersionSummary | null;
    previous: VersionSummary | null;
    currentIsOriginal: boolean;
  };
  editHash?: string | null;
  sourceChangedAt?: number | null;
  mergedInto?: Array<{ _id: string; startAt: number }>;
  capabilities?: Capabilities;
}

export interface VersionPreview {
  slot: 'original' | 'previous';
  version: number;
  savedAt: number;
  stage: 'done' | 'empty' | 'failed';
  audioSource: AudioSource;
  audioFileName: string | null;
  audioExt: string;
  audioSec: number | null;
  audioDeletedAt: number | null;
  audioUrl: string | null;
  transcript: string;
  summary: string;
  editedSummary: string;
  report: unknown | null;
  archive: Archive | null;
  uploadedByName: string | null;
}

export interface AudioSignReq {
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  clientDurationSec: number | null;
  mode: 'auto' | 'put' | 'tus' | 'parts';
  takeoverApp: boolean;
  baseVersion: number;
  head64Hash: string;
  isReplace: boolean;
  expectedStudentIds: string[];
  expectedStudent: string;
  expectedGeneration: number;
}

/** 构造 audio-sign 请求体：始终携带前端确认页所见学生身份摘要与代次（默认 expectedStudentIds=[]、expectedGeneration=1），供后端拦截签名前课表换人 */
export function buildAudioSignPayload(params: {
  lesson: Pick<Row, 'student' | 'studentIds' | 'audioVersion' | 'lessonGeneration'>;
  inspected: Pick<InspectedAudioFile, 'fileName' | 'sizeBytes' | 'mimeType' | 'clientDurationSec' | 'head64Hash'>;
  isReplace: boolean;
  takeoverApp: boolean;
}): AudioSignReq {
  return {
    fileName: params.inspected.fileName,
    sizeBytes: params.inspected.sizeBytes,
    mimeType: params.inspected.mimeType,
    clientDurationSec: params.inspected.clientDurationSec,
    mode: 'auto',
    takeoverApp: params.takeoverApp,
    baseVersion: params.lesson.audioVersion ?? 0,
    head64Hash: params.inspected.head64Hash,
    isReplace: params.isReplace,
    expectedStudentIds: params.lesson.studentIds ?? [],
    expectedStudent: params.lesson.student ?? '',
    expectedGeneration: params.lesson.lessonGeneration ?? 1,
  };
}

export interface AudioSignRes {
  uploadId: string;
  objectKey: string;
  uploadMode: UploadMode;
  baseVersion: number;
  expiresAt: number;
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
  partSize?: number;
  partCount?: number;
  upload: ActiveManualUpload;
}

// ---------- 常量与内联 SVG（每个显式带 width/height） ----------

export const MAX_UPLOAD_BYTES = 180 * 1024 * 1024; // 188_743_680
export const MAX_UPLOAD_SEC = 5 * 3600; // 18000
export const LONG_AUDIO_WARN_SEC = 3 * 3600; // 10800
export const THIRTY_DAYS_MS = 30 * 86_400_000;

export const DEFAULT_CAPS: Capabilities = {
  canUpload: false,
  canReplace: false,
  canRollback: false,
  canRemove: false,
  uploadAsProxy: false,
  ownerName: '',
  reason: '',
};

export const MANUAL_ICON = {
  up: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0-4 4m4-4 4 4M4 20h16"/></svg>',
  up18: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0-4 4m4-4 4 4M4 20h16"/></svg>',
  up11: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0-4 4m4-4 4 4M4 20h16"/></svg>',
  dl: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>',
  swap: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>',
  undo: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>',
  check: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  ring: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="8" stroke-dasharray="4 3"/></svg>',
  clock: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  slash: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><path d="m6 18 12-12"/></svg>',
  tri: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3 2 20h20L12 3zm0 5.5c.6 0 1 .4 1 1v4a1 1 0 1 1-2 0v-4c0-.6.4-1 1-1zm0 8.5a1.2 1.2 0 1 1 0-2.4 1.2 1.2 0 0 1 0 2.4z"/></svg>',
  triOutline: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18.4A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.6L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
  refresh12: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
  pause: '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><rect x="2.4" y="2" width="2.5" height="8" rx=".8"/><rect x="7.1" y="2" width="2.5" height="8" rx=".8"/></svg>',
  upload12: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4m0 0-4 4m4-4 4 4M4 20h16"/></svg>',
  pause14: '<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><rect x="3" y="2.5" width="3" height="9" rx="1"/><rect x="8" y="2.5" width="3" height="9" rx="1"/></svg>',
  warn: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18.4A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.6L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
  copy: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  x: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  eye: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  trash: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14"/></svg>',
  refresh: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
};

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const shanghaiDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const shanghaiShortDateFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
});
const shanghaiTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const shanghaiMdHmFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function shanghaiIsoDate(ms: number): string {
  return shanghaiDateFmt.format(ms);
}

export function shanghaiMdHm(ms: number): string {
  const p = Object.fromEntries(shanghaiMdHmFmt.formatToParts(ms).map((part) => [part.type, part.value]));
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function shanghaiTimeRange(startAt: number, endAt: number): string {
  return `${shanghaiTimeFmt.format(startAt)}–${shanghaiTimeFmt.format(endAt)}`;
}

export function shanghaiShortDate(ms: number): string {
  return shanghaiShortDateFmt.format(ms);
}

export function formatMB(bytes: number): string {
  if (bytes < 1_048_576) {
    if (bytes <= 0) return '0 KB';
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export function originalLabel(v?: Pick<VersionSummary, 'audioSource'> | null): string {
  return v?.audioSource === 'manual' ? '最初原版（手动上传）' : '最初原版（菁仕课堂录音）';
}

export function formatPlanHours(startAt: number, endAt: number): string {
  const h = (endAt - startAt) / 3_600_000;
  if (!Number.isFinite(h) || h <= 0) return '排课 —';
  const rounded = Math.round(h * 10) / 10;
  return `排课 ${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} 小时`;
}

export function formatDurationHuman(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '时长未知（上传后自动识别）';
  if (sec < 60) return `约 ${Math.max(1, Math.round(sec))} 秒`;
  const totalMin = Math.round(sec / 60);
  if (totalMin < 60) return `约 ${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `约 ${h} 小时 ${m} 分钟` : `约 ${h} 小时`;
}

export function formatEta(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return '计算中…';
  if (sec < 60) return `剩余约 ${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `剩余约 ${m} 分 ${s} 秒` : `剩余约 ${m} 分钟`;
}

export function formatRelativeTime(ms: number, now = Date.now()): string {
  if (!ms) return '尚未同步';
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${Math.floor(diffHr / 24)} 天前`;
}

export function extractExt(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).trim().toLowerCase() : '';
}

/** 截断超长文件名时保留扩展名（防止 slice(0, 120) 切碎 .m4a 导致 415） */
export function truncateFileNameKeepExt(name: string, maxLen = 120): string {
  const str = String(name ?? '');
  if (str.length <= maxLen) return str;
  const dot = str.lastIndexOf('.');
  if (dot > 0 && dot < str.length - 1) {
    const extWithDot = str.slice(dot);
    if (extWithDot.length <= 16 && extWithDot.length < maxLen) {
      const stemMax = Math.max(1, maxLen - extWithDot.length);
      return str.slice(0, stemMax) + extWithDot;
    }
  }
  return str.slice(0, maxLen);
}

export function isInAppWebview(ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''): boolean {
  return /MicroMessenger|Lark|Feishu/i.test(ua);
}

export function isIosUa(ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''): boolean {
  return /iPhone|iPad|iPod/i.test(ua);
}

// ---------- §2.2 状态机（唯一真源） ----------

export type DisplayIconKind =
  | 'spin'
  | 'clock'
  | 'pause'
  | 'upload'
  | 'tri'
  | 'tri-outline'
  | 'refresh'
  | 'ring'
  | 'check'
  | 'dot'
  | 'slash';

export interface DisplayStateResult {
  key:
    | 'local-uploading'
    | 'local-committing'
    | 'local-queued'
    | 'checking'
    | 'commit-failed'
    | 'interrupted'
    | 'other-tab-uploading'
    | 'unsure'
    | 'manual-transcribing'
    | 'manual-summarizing'
    | 'manual-failed'
    | 'unrecorded'
    | 'waiting'
    | 'done'
    | 'recording'
    | 'empty'
    | 'failed'
    | 'retrying'
    | 'processing';
  text: string;
  cls: 'b-done' | 'b-info' | 'b-warn' | 'b-fail' | 'b-plain' | 'b-none';
  icon: DisplayIconKind;
  title?: string;
}

export function waitingForUpload(row: Pick<Row, 'stage' | 'audioSec' | 'audioDeletedAt' | 'kind' | 'endAt'>, now = Date.now()): boolean {
  return (
    (row.stage === 'empty' && row.audioSec == null && !row.audioDeletedAt) ||
    (row.stage === 'recording' && row.kind === 'lesson' && now > row.endAt + 30 * 60_000)
  );
}

export function displayState(
  row: Pick<Row, 'stage' | 'attempts' | 'audioSec' | 'audioDeletedAt' | 'kind' | 'endAt' | 'activeManualUpload'>,
  localJob?: Pick<LocalUploadJob, 'status' | 'pct' | 'isReplace'> | null,
  opts: { otherTabUploading?: boolean; ownerReady?: boolean; checkpoint?: UploadCheckpoint | null; now?: number } = {},
): DisplayStateResult {
  const now = opts.now ?? Date.now();
  const active = row.activeManualUpload ?? null;

  // 1a. 本标签页任务 committing
  if (localJob && localJob.status === 'committing') {
    return {
      key: 'local-committing',
      text: '正在确认…',
      cls: 'b-info',
      icon: 'spin',
    };
  }
  // 1b. 本标签页任务 uploading / retrying
  if (localJob && (localJob.status === 'uploading' || localJob.status === 'retrying')) {
    return {
      key: 'local-uploading',
      text: `上传中 ${localJob.pct}%`,
      cls: 'b-info',
      icon: 'spin',
    };
  }
  // 2. 本标签页任务 queued
  if (localJob && localJob.status === 'queued') {
    return {
      key: 'local-queued',
      text: '排队中',
      cls: 'b-plain',
      icon: 'clock',
    };
  }
  // 2b. owner 尚未就绪时，不把服务端 signing 误判成「已中断」
  if (active?.status === 'signing' && (!localJob || localJob.status === 'done') && opts.ownerReady === false) {
    return {
      key: 'checking',
      text: '检查状态…',
      cls: 'b-plain',
      icon: 'spin',
    };
  }
  // 3a. 已传完待确认（本页 commit-failed 或刷新后匹配断点已 commit-ready）
  const matchingCp =
    opts.checkpoint && (!active || opts.checkpoint.uploadId === active.uploadId)
      ? opts.checkpoint
      : null;
  if (
    (localJob && localJob.status === 'commit-failed') ||
    (active?.status === 'signing' && (!localJob || localJob.status === 'done') && !opts.otherTabUploading && isCheckpointCommitReady(matchingCp))
  ) {
    return {
      key: 'commit-failed',
      text: '待确认',
      cls: 'b-warn',
      icon: 'upload',
    };
  }
  // 3b. 本标签页任务 interrupted，或服务端 signing 且本页无活任务且心跳超时/无记录
  if (
    (localJob && localJob.status === 'interrupted') ||
    (active?.status === 'signing' && (!localJob || localJob.status === 'done') && !opts.otherTabUploading)
  ) {
    return {
      key: 'interrupted',
      text: '已中断',
      cls: 'b-warn',
      icon: 'pause',
    };
  }
  // 3b. 服务端 signing 且别的标签页心跳 ≤ 15s
  if (active?.status === 'signing' && (!localJob || localJob.status === 'done') && opts.otherTabUploading) {
    return {
      key: 'other-tab-uploading',
      text: '上传中（另一个页面）',
      cls: 'b-info',
      icon: 'spin',
    };
  }
  // 3c. 腾讯提交结果不明（unsure）：琥珀 + 空心警示三角，停止转圈
  if (active && active.unsure && ['uploaded', 'submitting', 'transcribing', 'summarizing'].includes(active.status)) {
    return {
      key: 'unsure',
      text: '等待核对',
      cls: 'b-warn',
      icon: 'tri-outline',
    };
  }
  // 4. 在途 uploaded / submitting / transcribing
  if (active && (active.status === 'uploaded' || active.status === 'submitting' || active.status === 'transcribing')) {
    return {
      key: 'manual-transcribing',
      text: active.isReplace ? '替换处理中' : '转写中',
      cls: 'b-info',
      icon: 'spin',
      title: active.isReplace ? '家长仍看原版' : undefined,
    };
  }
  // 5. 在途 summarizing
  if (active && active.status === 'summarizing') {
    return {
      key: 'manual-summarizing',
      text: active.isReplace ? '替换总结中' : '总结中',
      cls: 'b-info',
      icon: 'spin',
      title: active.isReplace ? '家长仍看原版' : undefined,
    };
  }
  // 6. 在途 failed
  if (active && active.status === 'failed') {
    return {
      key: 'manual-failed',
      text: active.isReplace ? '替换失败' : '上传失败',
      cls: 'b-fail',
      icon: 'tri',
    };
  }
  // 7. unrecorded
  if (row.stage === 'unrecorded') {
    return { key: 'unrecorded', text: '未录音', cls: 'b-none', icon: 'ring' };
  }
  // 8. waitingForUpload
  if (waitingForUpload(row, now)) {
    return { key: 'waiting', text: '等待上传', cls: 'b-warn', icon: 'clock' };
  }
  // 9. done
  if (row.stage === 'done') {
    return { key: 'done', text: '已完成', cls: 'b-done', icon: 'check' };
  }
  // 10. recording
  if (row.stage === 'recording') {
    return { key: 'recording', text: '录制中', cls: 'b-warn', icon: 'dot' };
  }
  // 11. empty
  if (row.stage === 'empty') {
    return { key: 'empty', text: '未计入', cls: 'b-plain', icon: 'slash' };
  }
  // 12. failed attempts >= 3
  if (row.stage === 'failed' && row.attempts >= 3) {
    return { key: 'failed', text: '失败', cls: 'b-fail', icon: 'tri' };
  }
  // 13. failed attempts < 3
  if (row.stage === 'failed') {
    return { key: 'retrying', text: '重试中', cls: 'b-warn', icon: 'refresh' };
  }
  // 14. queued / transcribing / summarizing
  return {
    key: 'processing',
    text: row.stage === 'summarizing' ? '总结中' : '转写中',
    cls: 'b-info',
    icon: 'spin',
  };
}

function iconMarkup(kind: DisplayIconKind): string {
  switch (kind) {
    case 'spin': return '<span class="spin" aria-hidden="true"></span>';
    case 'clock': return MANUAL_ICON.clock;
    case 'pause': return MANUAL_ICON.pause;
    case 'upload': return MANUAL_ICON.upload12;
    case 'tri': return MANUAL_ICON.tri;
    case 'tri-outline': return MANUAL_ICON.triOutline;
    case 'refresh': return MANUAL_ICON.refresh12;
    case 'ring': return MANUAL_ICON.ring;
    case 'check': return MANUAL_ICON.check;
    case 'dot': return '<i aria-hidden="true"></i>';
    case 'slash': return MANUAL_ICON.slash;
  }
}

export function renderBadge(
  row: Pick<Row, 'stage' | 'attempts' | 'audioSec' | 'audioDeletedAt' | 'kind' | 'endAt' | 'activeManualUpload'>,
  localJob?: Pick<LocalUploadJob, 'status' | 'pct' | 'isReplace'> | null,
  opts?: { otherTabUploading?: boolean; ownerReady?: boolean; checkpoint?: UploadCheckpoint | null; now?: number },
): string {
  const st = displayState(row, localJob, opts);
  const titleAttr = st.title ? ` title="${esc(st.title)}"` : '';
  return `<span class="badge ${st.cls}" data-badge-key="${st.key}"${titleAttr}>${iconMarkup(st.icon)}<span class="badge-text">${esc(st.text)}</span></span>`;
}

/**
 * §1.2.5 前端「待上传」显示数修正：
 * max(0, counts.needsUpload − 本标签页正在传（uploading/queued/retrying/committing）且服务端仍算入待上传的任务数)
 * 同时：
 * - 若本页刚 commit 完成（status=done）但列表尚未刷新，仍按服务端是否还计入扣除；
 * - 若本页存在尚未被服务端计入的替换中断任务，补回计数以免遗忘。
 */
export function effectiveNeedsUploadCount(
  serverCount: number,
  localJobs: ReadonlyArray<Pick<LocalUploadJob, 'lessonId' | 'status' | 'isReplace'>>,
  serverRows?: ReadonlyArray<Pick<Row, '_id' | 'stage' | 'activeManualUpload'>>,
): number {
  const rowMap = serverRows ? new Map(serverRows.map((r) => [r._id, r])) : null;
  let subtract = 0;
  let addInterrupted = 0;
  for (const job of localJobs) {
    const r = rowMap?.get(job.lessonId);
    const serverSigning = r?.activeManualUpload?.status === 'signing';
    const serverFailed = r?.activeManualUpload?.status === 'failed';
    const serverAlreadyProcessing =
      r?.activeManualUpload &&
      ['uploaded', 'submitting', 'transcribing', 'summarizing'].includes(r.activeManualUpload.status);
    const serverCountsRow = r
      ? !serverAlreadyProcessing &&
        (r.stage === 'unrecorded' ||
          r.stage === 'empty' ||
          r.stage === 'recording' ||
          serverSigning ||
          serverFailed)
      : !job.isReplace;
    if (job.status === 'uploading' || job.status === 'queued' || job.status === 'retrying' || job.status === 'committing') {
      if (!serverAlreadyProcessing && (serverCountsRow || serverSigning)) {
        subtract++;
      }
    } else if (job.status === 'done') {
      if (r && serverCountsRow) {
        subtract++;
      }
    } else if (job.status === 'interrupted' || job.status === 'commit-failed') {
      if (job.isReplace && r && r.stage === 'done' && !serverSigning && !serverFailed) {
        addInterrupted++;
      }
    }
  }
  return Math.max(0, serverCount - subtract + addInterrupted);
}

// ---------- §2.4.5 文件前置校验与防错课提醒（纯函数，单测全覆盖） ----------

export interface FileCheckInput {
  fileName: string;
  sizeBytes: number;
  ext: string;
  clientDurationSec: number | null;
  fileDateIso: string | null;
  fileLastModified?: number | null;
  sniffResult: SniffResult | null;
  // 课程信息
  student: string;
  planMins: number;
  startAt: number;
  endAt: number;
  stage: Stage;
  isWaiting: boolean;
  isReplace: boolean;
  share: number | null;
  hasEditedSummary: boolean;
  mergedIntoCount: number;
  uploadAsProxy: boolean;
  ownerName: string;
  myName: string;
  otherStudentNames?: string[];
}

export interface FileCheckOutcome {
  blocked: boolean;
  blockMessage: string;
  infoMessage: string;
  warnings: string[];
  primaryLabel: string;
  modalTitle: string;
}

export function evaluateFileCheck(input: FileCheckInput): FileCheckOutcome {
  const ext = input.ext.trim().toLowerCase().replace(/^\./, '');
  let blockMessage = '';

  if (input.sizeBytes <= 0) {
    blockMessage = '文件为空（0 字节），请重新选择';
  } else if (!ext || !SUPPORTED_AUDIO_EXTS.has(ext)) {
    blockMessage = ext
      ? `暂不支持 .${ext} 文件。请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频`
      : '无法识别文件格式，请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频';
  } else if (input.sizeBytes > MAX_UPLOAD_BYTES) {
    const mb = Math.round(input.sizeBytes / 1_048_576);
    blockMessage = `文件 ${mb} MB，超过 180 MB 上限。iPhone 语音备忘录开了「无损」时 2 小时会有几百 MB：到 设置 › App › 语音备忘录 › 音频质量 改成「压缩」；这一份可先转成 M4A 再传`;
  } else if (input.clientDurationSec != null && input.clientDurationSec > MAX_UPLOAD_SEC) {
    blockMessage = '录音超过 5 小时上限，请剪辑后上传';
  } else if (input.sniffResult && !input.sniffResult.ok) {
    blockMessage = input.sniffResult.message;
  }

  const warnings: string[] = [];
  let infoMessage = '';

  if (!blockMessage) {
    // 按契约 §2.4.5 精确顺序
    if (input.isWaiting) {
      warnings.push('电脑上的菁仕课堂还没传完这节课。上传成功后，电脑端没传完的分段会停用，改用你上传的这份录音。');
    }
    if (input.clientDurationSec != null && input.planMins > 0) {
      const ratio = input.clientDurationSec / (input.planMins * 60);
      const minsRounded = Math.max(1, Math.round(input.clientDurationSec / 60));
      if (ratio < 0.15) {
        const minsDisplay = input.clientDurationSec < 60
          ? `${Math.max(0.1, Math.round((input.clientDurationSec / 60) * 10) / 10)}`
          : `${minsRounded}`;
        warnings.push(`录音只有 ${minsDisplay} 分钟，不到排课的 15%，可能选错了文件，或不够生成总结。`);
      } else if (Math.abs(ratio - 1) > 0.4) {
        const dateShort = shanghaiShortDate(input.startAt);
        const range = shanghaiTimeRange(input.startAt, input.endAt);
        warnings.push(`录音约 ${minsRounded} 分钟，和排课（${input.planMins} 分钟）差得比较多，请确认是 ${dateShort} ${range} ${input.student} 的课。`);
      }
      if (input.clientDurationSec > LONG_AUDIO_WARN_SEC) {
        warnings.push('录音超过 3 小时，处理会久一些（约 15–20 分钟）。');
      }
    }
    const lessonDateIso = shanghaiIsoDate(input.startAt);
    // Opus P2-R1: 仅当文件修改时间早于开课时间超过 1 小时才提醒（消除跨午夜 / 次日补传误报）
    if (input.fileLastModified != null && Number.isFinite(input.fileLastModified) && input.fileLastModified > 0) {
      if (input.fileLastModified < input.startAt - 3_600_000) {
        const fileDateStr = shanghaiIsoDate(input.fileLastModified);
        warnings.push(
          fileDateStr !== lessonDateIso
            ? `文件日期（${fileDateStr}）早于上课日期（${lessonDateIso}），请核对有没有选错课。`
            : '文件修改时间早于开课时间超过 1 小时，请核对有没有选错课。',
        );
      }
    } else if (input.fileLastModified === undefined && input.fileDateIso && lessonDateIso && input.fileDateIso < lessonDateIso) {
      warnings.push(`文件日期（${input.fileDateIso}）早于上课日期（${lessonDateIso}），请核对有没有选错课。`);
    }
    if (input.student && input.otherStudentNames?.length && !input.fileName.includes(input.student)) {
      const candidates = [...new Set(input.otherStudentNames)]
        .filter((n) => n && n.length >= 2 && n !== input.student)
        .sort((a, b) => b.length - a.length);
      const matchedOther = candidates.find((n) => input.fileName.includes(n));
      if (matchedOther) {
        warnings.push(`文件名里是「${matchedOther}」，这节课是「${input.student}」，请确认没有选错。`);
      }
    }
    if (input.isReplace && input.hasEditedSummary) {
      warnings.push('你改过家长总结。替换后会按新录音重新生成，你改的版本留在原版里，撤回可以找回。');
    }
    if (input.isReplace && input.mergedIntoCount > 0) {
      warnings.push('这节课已经参与了合并反馈，替换后合并反馈不会自动更新，需要重新合并。');
    }
    if (input.uploadAsProxy) {
      warnings.push(`这次将代 ${input.ownerName} 上传，归属和总结风格仍按 ${input.ownerName}，并记录「${input.myName}代传」。`);
    }

    if (input.isReplace) {
      if (input.stage !== 'done') {
        infoMessage = '原录音保留 30 天，随时可以撤回。新录音处理好后会生成家长总结和学情报告，并飞书通知你。';
      } else if (input.share != null && input.share >= 0.7) {
        infoMessage = `当前录音已完整（学习占比 ${Math.round(input.share * 100)}%）。替换期间家长链接仍显示原报告，新版好了自动更新、不推送家长；原录音保留 30 天，随时可以撤回。`;
      } else {
        infoMessage = '处理期间家长链接继续显示原报告，新版好了自动更新、不推送家长；原录音保留 30 天，随时可以撤回。';
      }
    }
  }

  const goodCourseReplace = input.isReplace && input.stage === 'done' && (input.share ?? 0) >= 0.7;
  const primaryLabel = input.isWaiting
    ? '改用手机录音上传'
    : goodCourseReplace
      ? '仍要替换'
      : input.isReplace
        ? '开始上传并替换'
        : '开始上传';

  const modalTitle = blockMessage
    ? '无法上传该文件'
    : input.isReplace
      ? '确认替换课程音频'
      : '确认上传课程音频';

  return {
    blocked: Boolean(blockMessage),
    blockMessage,
    infoMessage,
    warnings,
    primaryLabel,
    modalTitle,
  };
}

// ---------- 浏览器读取文件元数据 + 嗅探 + head64Hash ----------

export interface InspectedAudioFile {
  file: File;
  fileName: string;
  sizeBytes: number;
  ext: string;
  mimeType: string;
  clientDurationSec: number | null;
  fileDateIso: string | null;
  fileLastModified: number | null;
  head64Hash: string;
  sniffResult: SniffResult;
}

function readAudioDurationSec(file: File, timeoutMs = 1500): Promise<number | null> {
  if (typeof Audio === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    let settled = false;
    const done = (val: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.src = '';
      URL.revokeObjectURL(url);
      resolve(val);
    };
    const timer = window.setTimeout(() => done(null), timeoutMs);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      const d = audio.duration;
      done(Number.isFinite(d) && d > 0 ? Math.round(d) : null);
    };
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

export async function inspectAudioFile(file: File): Promise<InspectedAudioFile> {
  const safeFileName = truncateFileNameKeepExt(file.name, 120);
  const ext = extractExt(safeFileName);
  const readRange = async (offset: number, length: number): Promise<Uint8Array> => {
    const slice = file.slice(offset, Math.min(file.size, offset + length));
    return new Uint8Array(await slice.arrayBuffer());
  };
  const [clientDurationSec, head64Hash, sniffResult] = await Promise.all([
    file.size > 0 && file.size <= MAX_UPLOAD_BYTES && SUPPORTED_AUDIO_EXTS.has(ext)
      ? readAudioDurationSec(file)
      : Promise.resolve(null),
    file.size > 0 ? computeHead64Hash(file) : Promise.resolve(''),
    file.size > 0 && SUPPORTED_AUDIO_EXTS.has(ext)
      ? sniffContainer(readRange, file.size, ext)
      : Promise.resolve<SniffResult>({
          ok: false,
          code: file.size <= 0 ? 'INVALID_CONTAINER' : 'UNSUPPORTED_FORMAT',
          message:
            file.size <= 0
              ? '文件为空（0 字节），请重新选择'
              : ext
                ? `暂不支持 .${ext} 文件。请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频`
                : '无法识别文件格式，请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频',
        }),
  ]);
  const fileLastModified = Number.isFinite(file.lastModified) && file.lastModified > 0
    ? file.lastModified
    : null;
  const fileDateIso = fileLastModified != null
    ? shanghaiIsoDate(fileLastModified)
    : null;
  return {
    file,
    fileName: safeFileName,
    sizeBytes: file.size,
    ext,
    mimeType: file.type || '',
    clientDurationSec,
    fileDateIso,
    fileLastModified,
    head64Hash,
    sniffResult,
  };
}

// ---------- §1.14 统一错误码人话 ----------

export function friendlyApiError(err: ApiErrorLike | Error | unknown): string {
  const e = err as ApiErrorLike | undefined;
  const code = e?.code;
  const body = e?.body ?? {};
  switch (code) {
    case 'UPLOAD_BUSY':
      return body.mine
        ? '你上次的上传还没完成'
        : `这节课已经有一个上传任务在进行（${body.actorName || '其他成员'}），请等它完成或先取消`;
    case 'STALE':
      return '这节课刚有变化（录音被替换/撤回或课表改派），已为你刷新';
    case 'EDIT_CONFLICT':
      return '这节课的转写、总结或报告刚被改过，请刷新后再操作';
    case 'INVALID_CONTAINER':
      return e?.message || '这个文件里没有找到可识别的音轨（可能是纯视频、录屏或文件损坏）。请换 M4A / MP3 再试';
    case 'UNSUPPORTED_FORMAT':
      return e?.message || '暂不支持该格式。请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频';
    case 'FILE_TOO_LARGE':
      return e?.message || '文件超过 180 MB 上限，请先压缩为 M4A 再上传';
    case 'TOO_LONG':
      return '录音超过 5 小时上限，请剪辑后上传';
    case 'LESSON_CANCELLED':
      return '飞书课表里这节课已取消，不能再上传';
    case 'STUDENT_CHANGED':
      return e?.message || '飞书课表里这节课的学生已变更，已为你刷新详情，请重新核对后再操作';
    case 'UNVERIFIED_TASK':
      return e?.message || '无法确认这个任务号属于本次上传，请核对后再试或重新提交';
    case 'TAKEOVER_REQUIRED':
      return '电脑上的菁仕课堂还在补传这节课，确认改用手机录音后再上传';
    case 'UPLOAD_INCOMPLETE':
      return '云端还没收到完整文件，请继续上传';
    case 'ALREADY_PUBLISHED':
      return '新版已生成并发布，可以用「撤回」恢复原来的版本';
    case 'ALREADY_ORIGINAL':
      return '当前已经是最初原版了';
    case 'NO_VERSION':
      return '这个历史版本已不存在，请刷新';
    case 'FORBIDDEN':
      return '你没有这节课的权限';
    case 'RATE_LIMITED':
      return e?.message || (body.retryAfterSec ? `刚检查过，${body.retryAfterSec} 秒后再试` : '操作太频繁，请稍后再试');
    case 'NOT_FOUND':
    case 'LESSON_NOT_FOUND':
      return '没有找到这节课（可能已取消或改期）';
    case 'SCHEDULE_SYNC_FAILED':
      return '飞书课表暂时拉不到，请稍后再试';
    case 'STORAGE_UNAVAILABLE':
      return e?.message || '存储服务暂时不可用，请稍后再试';
    case 'NOT_UPLOADABLE':
    case 'NOT_REMOVABLE':
    case 'NOT_UNSURE':
    case 'BAD_TASK':
      return e?.message || '当前状态不能执行这项操作';
    default:
      if (!e?.status) return e?.message && !/fetch|network/i.test(e.message) ? e.message : '网络不稳定，请稍后再试';
      return e.message || '操作失败，请稍后再试';
  }
}

// ---------- UI 片段渲染 ----------

export const IOS_HELP_HTML = `<details class="ios-help">
  <summary>怎么找到 iPhone / iPad 语音备忘录里的录音？</summary>
  <ol class="ios-steps">
    <li>打开「语音备忘录」，点开这节课的录音</li>
    <li>点右上角「···」→「共享」→「存储到“文件”」</li>
    <li>回到本页点「选择音频文件」→「浏览」选中</li>
  </ol>
</details>`;

export function renderWebviewBanner(): string {
  if (!isInAppWebview()) return '';
  return `<div class="webview-bar" role="note">
    <div class="left">${MANUAL_ICON.warn}<span>在微信 / 飞书里传大文件容易中断，建议点右上角「···」用 Safari / 系统浏览器打开</span></div>
    <button type="button" class="btn sm" id="copyPageLink">${MANUAL_ICON.copy}复制链接</button>
  </div>`;
}

export function renderSrcTag(r: Row): string {
  if (r.audioSource !== 'manual' && !r.replaced) return '';
  const label = r.uploadedByProxy
    ? '代传'
    : r.audioSource === 'manual'
      ? (r.replaced ? '已替换' : '手动')
      : '有历史版本';
  const title = r.uploadedByName ? ` title="${esc(r.uploadedByName)}"` : '';
  return `<span class="src-tag"${title}>${MANUAL_ICON.up11}${label}</span>`;
}

export function renderSyncFoot(
  page: LessonsPage | null,
  opts: { isAllAdmin: boolean; syncing: boolean; cooldownSec: number },
): string {
  if (!page) {
    return `<div class="sync-foot is-warn" role="alert" id="pageUnavailableBar">
      <span>未录音列表暂不可用，请稍后刷新</span>
      <button type="button" class="btn sm ghost" id="reloadListBtn">${MANUAL_ICON.refresh}刷新</button>
    </div>`;
  }
  if (page.scheduleMissing) {
    return `<div class="sync-foot is-warn">
      <span>重新登录后才能看到没录音的课</span>
      <button type="button" class="btn sm" id="reloginSchedule">重新登录</button>
    </div>`;
  }
  const now = Date.now();
  const hoursOld = page.syncedAt ? Math.floor((now - page.syncedAt) / 3_600_000) : 0;
  const isOld = page.stale || (page.syncedAt > 0 && now - page.syncedAt >= 3_600_000);
  const leftText = isOld && hoursOld >= 1
    ? `未录音的课只列最近 30 天 · 课表 ${hoursOld} 小时没更新`
    : `未录音的课只列最近 30 天 · 课表更新于 ${formatRelativeTime(page.syncedAt, now)}`;
  const btnText = opts.syncing
    ? '同步中…'
    : opts.cooldownSec > 0
      ? `${opts.cooldownSec} 秒后可再刷新`
      : '刷新课表';
  return `<div class="sync-foot${isOld ? ' is-warn' : ''}">
    <div class="row" style="gap:8px">
      <span>${esc(leftText)}</span>
      <button type="button" class="btn sm ghost" id="syncScheduleBtn" ${opts.syncing || opts.cooldownSec > 0 ? 'disabled' : ''}>${MANUAL_ICON.refresh}${btnText}</button>
    </div>
    ${opts.isAllAdmin ? '<span class="muted">全部老师视图默认不列未录音，点「待上传」查看全校</span>' : ''}
  </div>`;
}

/** 列表操作列（§2.3.2） */
export function renderListAction(
  r: Row,
  localJob: LocalUploadJob | undefined,
  opts: { otherTabUploading: boolean; ownerReady?: boolean; checkpoint?: UploadCheckpoint | null; now?: number },
): string {
  const now = opts.now ?? Date.now();
  const st = displayState(r, localJob, {
    otherTabUploading: opts.otherTabUploading,
    ownerReady: opts.ownerReady,
    checkpoint: opts.checkpoint,
    now,
  });

  if (st.key === 'local-uploading') {
    const pct = localJob?.pct ?? 0;
    return `<span class="inline-prog" title="上传中 ${pct}%"><span class="inline-bar"><i style="width:${pct}%"></i></span></span>`;
  }
  if (st.key === 'local-committing' || st.key === 'local-queued' || st.key === 'checking') {
    return '';
  }
  if (st.key === 'commit-failed') {
    return `<button type="button" class="btn sm pri" data-resume="${esc(r._id)}" data-resume-kind="commit"><span class="act-full">重试确认</span><span class="act-short">确认</span></button>`;
  }
  if (st.key === 'interrupted') {
    const cp = opts.checkpoint && (!r.activeManualUpload || opts.checkpoint.uploadId === r.activeManualUpload.uploadId)
      ? opts.checkpoint
      : null;
    const isPut = (localJob?.uploadMode ?? r.activeManualUpload?.uploadMode) === 'put';
    if (!localJob?.file && cp) {
      const label = isPut ? '重新上传' : '重选文件续传';
      const shortLabel = isPut ? '重传' : '续传';
      return `<button type="button" class="btn sm pri" data-resume="${esc(r._id)}" data-resume-kind="reselect"><span class="act-full">${label}</span><span class="act-short">${shortLabel}</span></button>`;
    }
    if (!localJob?.file && !cp) {
      return `<button type="button" class="btn sm" data-progress="${esc(r._id)}"><span class="act-full">重传</span><span class="act-short">重传</span></button>`;
    }
    const label = isPut ? '重新上传' : '继续上传';
    const shortLabel = isPut ? '重传' : '继续';
    return `<button type="button" class="btn sm pri" data-resume="${esc(r._id)}"><span class="act-full">${label}</span><span class="act-short">${shortLabel}</span></button>`;
  }
  if (st.key === 'other-tab-uploading' || st.key === 'manual-transcribing' || st.key === 'manual-summarizing' || st.key === 'unsure') {
    return `<button type="button" class="btn sm ghost act-link" data-progress="${esc(r._id)}">看进度 ›</button>`;
  }
  if (st.key === 'manual-failed') {
    return `<button type="button" class="btn sm" data-progress="${esc(r._id)}">看原因</button>`;
  }
  // 预判可上传：lesson && 无在途 && 近 30 天内
  const canPreUpload =
    r.kind === 'lesson' &&
    !r.activeManualUpload &&
    r.startAt >= now - THIRTY_DAYS_MS &&
    r.startAt <= now;
  if (canPreUpload && (st.key === 'unrecorded' || st.key === 'waiting' || st.key === 'failed')) {
    return `<button type="button" class="btn sm" data-up="${esc(r._id)}" data-replace="0">${MANUAL_ICON.up}<span class="act-full">上传音频</span><span class="act-short">上传</span></button>`;
  }
  if (canPreUpload && st.key === 'empty' && r.audioSec != null) {
    return `<button type="button" class="btn sm ghost act-link" data-up="${esc(r._id)}" data-replace="1"><span class="act-full">替换音频 ›</span><span class="act-short">替换 ›</span></button>`;
  }
  return '';
}

/** 详情顶部提示条（§2.4.2） */
export function renderTopAlert(
  d: Detail,
  opts: {
    previewSlot: 'original' | 'previous' | null;
    previewDoc: VersionPreview | null;
    hasLockTask: boolean;
    localJob?: LocalUploadJob;
  },
): string {
  const parts: string[] = [];
  const active = d.activeManualUpload ?? null;

  if (opts.previewSlot) {
    const label = opts.previewSlot === 'original'
      ? originalLabel(d.versions?.original)
      : '上一版';
    const canOfferRollback =
      !opts.hasLockTask &&
      !(opts.previewSlot === 'original' && d.versions?.currentIsOriginal);
    const canAbortReplaceInPreview = Boolean(
      opts.hasLockTask &&
      active?.isReplace &&
      ['uploaded', 'submitting', 'transcribing', 'summarizing'].includes(active.status),
    );
    parts.push(`<div class="viewas is-info">
      <span>正在只读预览 <b>${esc(label)}</b>${opts.hasLockTask ? ' · 新录音处理中，完成或放弃替换后可撤回' : '，确认后再点撤回'}</span>
      <div class="row">
        <button type="button" class="btn sm" id="exitVersionPreview">回到当前版本</button>
        ${canAbortReplaceInPreview ? `<button type="button" class="btn sm ghost" id="abortReplaceBtn" data-uid="${esc(active!.uploadId)}">放弃替换</button>` : ''}
        ${canOfferRollback ? `<button type="button" class="btn sm pri" id="rollbackPreviewBtn">${MANUAL_ICON.undo}撤回为此版本</button>` : ''}
      </div>
    </div>`);
  } else if (active?.status === 'failed' && !opts.localJob) {
    if (active.isReplace) {
      parts.push(`<div class="viewas is-bad">
        <span>${MANUAL_ICON.tri} <b>新录音替换失败</b>：${esc(active.error || '音频无法识别')} 原版本和家长链接没有受影响。</span>
        <div class="row">
          <button type="button" class="btn sm pri" id="keepOriginalBtn" data-uid="${esc(active.uploadId)}">保留原版本</button>
          <button type="button" class="btn sm" id="replaceAudioBtn">换文件重试</button>
        </div>
      </div>`);
    } else {
      parts.push(`<div class="viewas is-bad">
        <span>${MANUAL_ICON.tri} <b>音频解析失败</b>：${esc(active.error || '音频无法识别')}</span>
        <div class="row">
          <button type="button" class="btn sm pri" id="uploadAudioBtn">换一个文件重新上传</button>
          <button type="button" class="btn sm" id="dismissFailedUploadBtn" data-uid="${esc(active.uploadId)}">${d.hasRow === false ? '移除，恢复未录音' : '放弃这次上传'}</button>
        </div>
      </div>`);
    }
  }

  if (active?.unsure && !opts.previewSlot && active.canResubmit) {
    parts.push(`<div class="card panel" style="margin-bottom:16px">
      <div class="alert-box warn" style="margin-bottom:10px">${MANUAL_ICON.warn}<span>转写提交结果不明，可能已进入腾讯云识别队列。请到腾讯云录音识别控制台按时间核对：</span></div>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button type="button" class="btn sm" id="manualResubmitBtn" data-uid="${esc(active.uploadId)}">未查到任务，重新提交</button>
        <input class="input" id="manualAttachTaskInput" inputmode="numeric" placeholder="已查到任务：填任务号" style="width:170px">
        <button type="button" class="btn sm" id="manualAttachTaskBtn" data-uid="${esc(active.uploadId)}">接回原任务</button>
      </div>
    </div>`);
  }

  if (d.kind === 'merged' && d.sourceChangedAt) {
    parts.push(`<div class="viewas">
      ${MANUAL_ICON.warn}<span>有源课的录音被替换或撤回，这份合并反馈没有自动更新，请重新合并</span>
    </div>`);
  }

  return parts.join('');
}

/** 详情进度卡（§2.4.6） */
export function renderProgressCard(
  d: Detail,
  localJob: LocalUploadJob | undefined,
  opts: {
    checkpoint: UploadCheckpoint | null;
    otherTabUploading: boolean;
    ownerReady?: boolean;
    checkCooldownSec: number;
    checkingProgress: boolean;
    activeUploadCount?: number;
  },
): string {
  const active = d.activeManualUpload ?? null;

  // 1. 本标签页有非 done 的本地任务
  if (localJob && localJob.status !== 'done') {
    const ext = (localJob.ext || 'AUDIO').toUpperCase().slice(0, 4);
    const sentSize = formatMB(localJob.displayedBytes ?? localJob.offset);
    const totalSize = formatMB(localJob.sizeBytes);

    if (localJob.status === 'queued') {
      const runningN = Math.max(1, opts.activeUploadCount ?? 2);
      return `<div class="card proc-card" data-prog-state="queued">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(localJob.fileName)}</div>
              <div class="small muted prog-meta">排队中 · 当前已有 ${runningN} 个文件正在上传，轮到后自动开始</div>
            </div>
          </div>
          <button type="button" class="btn sm" id="cancelUploadBtn" data-uid="${esc(localJob.uploadId)}">取消</button>
        </div>
        <div class="steps-inline">
          <span class="st on">${MANUAL_ICON.clock}排队等待上传</span><span>→</span>
          <span class="st">转成文字</span><span>→</span>
          <span class="st">生成总结和报告</span>
        </div>
      </div>`;
    }

    if (localJob.status === 'uploading') {
      const wakeSuffix = localJob.wakeLockActive ? '（已开启防息屏）' : '';
      return `<div class="card proc-card" data-prog-state="uploading">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(localJob.fileName)}</div>
              <div class="small muted prog-meta">已传 ${sentSize} / ${totalSize} · ${formatEta(localJob.etaSec)}</div>
            </div>
          </div>
          <div class="row">
            <span class="mono small prog-pct" style="font-weight:600;color:var(--done)">${localJob.pct}%</span>
            <button type="button" class="btn sm" id="cancelUploadBtn" data-uid="${esc(localJob.uploadId)}">取消</button>
          </div>
        </div>
        <div class="bar-bg"><div class="bar-fg" style="width:${localJob.pct}%"></div></div>
        <div class="keep-open">${MANUAL_ICON.warn}<span class="prog-keep">上传期间请保持本页打开，不要锁屏或切到别的 App${wakeSuffix}</span></div>
        <div class="steps-inline">
          <span class="st on"><span class="spin" aria-hidden="true"></span>上传录音</span><span>→</span>
          <span class="st">转成文字</span><span>→</span>
          <span class="st">生成总结和报告</span>
        </div>
      </div>`;
    }

    if (localJob.status === 'retrying') {
      return `<div class="card proc-card" data-prog-state="retrying">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(localJob.fileName)}</div>
              <div class="small muted prog-meta">网络不稳，${localJob.retryInSec} 秒后自动重试（第 ${localJob.retryCount}/3 次）</div>
            </div>
          </div>
          <button type="button" class="btn sm" id="cancelUploadBtn" data-uid="${esc(localJob.uploadId)}">取消</button>
        </div>
        <div class="bar-bg"><div class="bar-fg" style="width:${localJob.pct}%"></div></div>
        <div class="steps-inline">
          <span class="st on"><span class="spin" aria-hidden="true"></span>上传录音</span><span>→</span>
          <span class="st">转成文字</span><span>→</span>
          <span class="st">生成总结和报告</span>
        </div>
      </div>`;
    }

    if (localJob.status === 'interrupted') {
      const isPut = localJob.uploadMode === 'put';
      return `<div class="card proc-card" data-prog-state="interrupted">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(localJob.fileName)}</div>
              <div class="small muted">${isPut
                ? '上传没完成，需要从头重新上传。'
                : `网络断开或切到了后台，已传 ${localJob.pct}%（断点已保留；页面被刷新的话，重选同一个文件就能接着传）`}</div>
            </div>
          </div>
        </div>
        <div class="bar-bg"><div class="bar-fg is-paused" style="width:${Math.max(4, localJob.pct)}%"></div></div>
        <div class="row" style="margin-top:12px">
          <button type="button" class="btn sm pri" id="resumeLocalBtn" data-uid="${esc(localJob.uploadId)}">${MANUAL_ICON.up}${isPut ? '重新上传' : `继续上传（从 ${localJob.pct}% 接着传）`}</button>
          <button type="button" class="btn sm" id="repickInterruptedBtn" data-uid="${esc(localJob.uploadId)}">重新选择文件</button>
          <button type="button" class="btn sm ghost" id="discardInterruptedBtn" data-uid="${esc(localJob.uploadId)}" data-pct="${localJob.pct}">放弃</button>
        </div>
      </div>`;
    }

    if (localJob.status === 'committing') {
      return `<div class="card proc-card" data-prog-state="committing">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(localJob.fileName)}</div>
              <div class="small muted">文件已传完，正在确认（几秒）</div>
            </div>
          </div>
        </div>
        <div class="bar-bg"><div class="bar-fg" style="width:100%"></div></div>
        <div class="steps-inline">
          <span class="st on"><span class="spin" aria-hidden="true"></span>上传录音</span><span>→</span>
          <span class="st">转成文字</span><span>→</span>
          <span class="st">生成总结和报告</span>
        </div>
      </div>`;
    }

    if (localJob.status === 'commit-failed') {
      return `<div class="card proc-card" data-prog-state="commit-failed">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(localJob.fileName)}</div>
              <div class="small muted">${esc(localJob.errorMessage || '文件已传完，确认时网络断了')}</div>
            </div>
          </div>
        </div>
        <div class="bar-bg"><div class="bar-fg is-paused" style="width:100%"></div></div>
        <div class="row" style="margin-top:12px">
          <button type="button" class="btn sm pri" id="retryCommitBtn" data-uid="${esc(localJob.uploadId)}">重试确认（无需重新上传）</button>
          <button type="button" class="btn sm ghost" id="discardInterruptedBtn" data-uid="${esc(localJob.uploadId)}" data-pct="100">放弃</button>
        </div>
      </div>`;
    }
  }

  if (!active) return '';

  const ext = (active.ext || 'AUDIO').toUpperCase().slice(0, 4);

  // 2. 服务端 signing（杀页后回来 / 另一个页面在传 / 换了设备）
  if (active.status === 'signing') {
    if (opts.ownerReady === false) {
      return `<div class="card proc-card" data-prog-state="checking">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(active.fileName)}</div>
              <div class="small muted">正在核对本地上传进度…</div>
            </div>
          </div>
          <span class="badge b-plain"><span class="spin" aria-hidden="true"></span>检查状态…</span>
        </div>
      </div>`;
    }
    if (opts.otherTabUploading) {
      return `<div class="card proc-card" data-prog-state="other-tab">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(active.fileName)}</div>
              <div class="small muted">正在另一个浏览器页面上传中，请勿关闭那个页面</div>
            </div>
          </div>
          <span class="badge b-info"><span class="spin" aria-hidden="true"></span>上传中（另一个页面）</span>
        </div>
      </div>`;
    }
    const cp = opts.checkpoint && opts.checkpoint.uploadId === active.uploadId ? opts.checkpoint : null;
    const hasLocalCp = Boolean(cp);
    const commitReady = hasLocalCp && isCheckpointCommitReady(cp);
    const pct = cp && cp.sizeBytes > 0 ? Math.min(99, Math.round((cp.offset / cp.sizeBytes) * 100)) : 0;
    const isPut = active.uploadMode === 'put';

    if (commitReady) {
      return `<div class="card proc-card" data-prog-state="commit-failed">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(active.fileName)}</div>
              <div class="small muted">文件已传完，确认时网络断了</div>
            </div>
          </div>
        </div>
        <div class="bar-bg"><div class="bar-fg is-paused" style="width:100%"></div></div>
        <div class="row" style="margin-top:12px">
          <button type="button" class="btn sm pri" id="retryCommitBtn" data-uid="${esc(active.uploadId)}">重试确认（无需重新上传）</button>
          <button type="button" class="btn sm ghost" id="discardInterruptedBtn" data-uid="${esc(active.uploadId)}" data-pct="100">放弃</button>
        </div>
      </div>`;
    }

    if (!hasLocalCp) {
      return `<div class="card proc-card" data-prog-state="other-device">
        <div class="file-row">
          <div class="file-meta">
            <div class="file-ext">${esc(ext)}</div>
            <div style="min-width:0">
              <div class="file-name">${esc(active.fileName)}</div>
              <div class="small muted">上次在其他设备或页面开始的上传未完成，可以放弃旧进度后重新上传</div>
            </div>
          </div>
        </div>
        <div class="row" style="margin-top:12px">
          <button type="button" class="btn sm pri" id="abandonAndReuploadBtn" data-uid="${esc(active.uploadId)}">放弃旧进度并重传</button>
          <button type="button" class="btn sm ghost" id="discardInterruptedBtn" data-uid="${esc(active.uploadId)}" data-pct="0">放弃</button>
        </div>
      </div>`;
    }

    return `<div class="card proc-card" data-prog-state="checkpoint">
      <div class="file-row">
        <div class="file-meta">
          <div class="file-ext">${esc(ext)}</div>
          <div style="min-width:0">
            <div class="file-name">${esc(active.fileName)}</div>
            <div class="small muted">${isPut
              ? '上传没完成，需要从头重新上传。'
              : `网络断开或页面被刷新，已传 ${pct}% · 重选刚才那个文件即可从断点继续上传`}</div>
          </div>
        </div>
      </div>
      <div class="bar-bg"><div class="bar-fg is-paused" style="width:${Math.max(4, pct)}%"></div></div>
      <div class="row" style="margin-top:12px">
        <button type="button" class="btn sm pri" id="resumeCheckpointBtn" data-uid="${esc(active.uploadId)}">${MANUAL_ICON.up}${isPut ? '重新上传' : `重选文件续传（从 ${pct}% 接着传）`}</button>
        <button type="button" class="btn sm" id="repickInterruptedBtn" data-uid="${esc(active.uploadId)}">重新选择文件</button>
        <button type="button" class="btn sm ghost" id="discardInterruptedBtn" data-uid="${esc(active.uploadId)}" data-pct="${pct}">放弃</button>
      </div>
    </div>`;
  }

  // 3. 服务端处理中：uploaded / submitting / transcribing / summarizing
  if (
    active.status === 'uploaded' ||
    active.status === 'submitting' ||
    active.status === 'transcribing' ||
    active.status === 'summarizing'
  ) {
    const isSum = active.status === 'summarizing';
    const isUnsure = Boolean(active.unsure);
    const checkBtnLabel = opts.checkingProgress
      ? '检查中…'
      : opts.checkCooldownSec > 0
        ? `${opts.checkCooldownSec} 秒后可再查`
        : '检查进度';
    const safeCloseText = active.isReplace
      ? '<b>新录音已上传，可以先关掉页面。</b>处理期间家长链接继续显示下面的原版本，新版好了自动替换、链接不变，并通过飞书通知你。'
      : '<b>录音已上传，现在可以安全关掉页面。</b>生成转写、家长总结和学情报告通常要 5–10 分钟，好了飞书会通知你。';
    const noticeHtml = isUnsure
      ? `<div class="keep-open" style="margin-top:10px;padding:10px 12px;font-size:13px">${MANUAL_ICON.warn}<span>${active.canResubmit
          ? '转写提交卡住了，请在上方核对腾讯云任务后重新提交或接回原任务。'
          : '<b>转写提交卡住了，正在等管理员核对</b>，你不用重新上传，处理好后会飞书通知你。'}</span></div>`
      : `<div class="safe-close">${MANUAL_ICON.check}<span>${safeCloseText}</span></div>`;
    const step2Icon = isSum
      ? MANUAL_ICON.check
      : isUnsure
        ? MANUAL_ICON.pause
        : '<span class="spin" aria-hidden="true"></span>';
    return `<div class="card proc-card" data-prog-state="${isUnsure ? 'unsure' : active.status}">
      <div class="file-row">
        <div class="file-meta">
          <div class="file-ext">${esc(ext)}</div>
          <div style="min-width:0">
            <div class="file-name">${active.isReplace ? '新录音处理中：' : ''}${esc(active.fileName)}</div>
            <div class="small muted">${shanghaiMdHm(active.createdAt)} 上传 · ${formatMB(active.sizeBytes)}</div>
          </div>
        </div>
        <div class="row">
          <button type="button" class="btn sm" id="checkProgressBtn" data-uid="${esc(active.uploadId)}" ${opts.checkingProgress || opts.checkCooldownSec > 0 ? 'disabled' : ''}>${checkBtnLabel}</button>
          ${active.isReplace ? `<button type="button" class="btn sm ghost" id="abortReplaceBtn" data-uid="${esc(active.uploadId)}">放弃替换</button>` : ''}
        </div>
      </div>
      ${noticeHtml}
      <div class="steps-inline">
        <span class="st done">${MANUAL_ICON.check}上传录音</span><span>→</span>
        <span class="st ${isSum ? 'done' : isUnsure ? '' : 'on'}"${isUnsure ? ' style="color:var(--warn);font-weight:600"' : ''}>${step2Icon}转成文字</span><span>→</span>
        <span class="st ${isSum ? 'on' : ''}">${isSum ? '<span class="spin" aria-hidden="true"></span>' : ''}生成总结和报告</span>
      </div>
    </div>`;
  }

  return '';
}

/** 未录音上传区（§2.4.3） */
export function renderUnrecordedBox(d: Detail): string {
  const caps = d.capabilities ?? DEFAULT_CAPS;
  return `<div class="upload-box">
    <div class="upload-ico">${MANUAL_ICON.up18}</div>
    <p class="upload-title">上传这节课的录音</p>
    <p class="upload-sub">手机录音、语音备忘录都可以 · 最长 5 小时 · 最大 180 MB</p>
    <p class="upload-sub">课间分两段录的，请先在手机里合并为一个文件再上传</p>
    <div class="row" style="justify-content:center">
      <button type="button" class="btn pri" id="uploadAudioBtn" ${caps.canUpload ? '' : 'disabled'}>${MANUAL_ICON.up}选择音频文件</button>
    </div>
    ${!caps.canUpload && caps.reason ? `<p class="small muted" style="margin:10px 0 0">${esc(caps.reason)}</p>` : ''}
    ${IOS_HELP_HTML}
  </div>`;
}

/** 等待上传卡（§2.4.4） */
export function renderWaitingCard(d: Detail, opts: { isAdminView?: boolean } = {}): string {
  const caps = d.capabilities ?? DEFAULT_CAPS;
  if (!caps.canUpload) {
    const errClean = (d.error || '还在等待录音').replace(/。+$/, '');
    const actorText = opts.isAdminView ? '请让老师用上课的电脑' : '请用上课的电脑';
    return `<div class="card empty">${esc(errClean)}。${actorText}联网打开菁仕课堂，传齐后自动生成总结。</div>`;
  }
  return `<div class="card panel" style="margin-bottom:16px">
    <div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px">
      <div style="flex:1;min-width:220px">
        <div style="font-weight:600;margin-bottom:4px">电脑上的菁仕课堂还没传完录音</div>
        <div class="muted small">电脑联网打开菁仕课堂会自动续传；如果这节课改用手机 / Pad 录了，也可以直接上传（上传后电脑端没传完的分段会停用）</div>
      </div>
      <button type="button" class="btn sm pri" id="uploadAudioBtn">${MANUAL_ICON.up}改用手机录音上传</button>
    </div>
  </div>`;
}

/** 未计入卡（§2.4.10） */
export function renderEmptyCard(d: Detail): string {
  const caps = d.capabilities ?? DEFAULT_CAPS;
  if (d.audioSec == null) {
    return '<div class="card empty">未识别到足够的课堂内容，没有生成总结</div>';
  }
  const m = Math.floor(d.audioSec / 60);
  const s = Math.floor(d.audioSec % 60);
  return `<div class="card empty" style="margin-bottom:16px">
    <div style="color:var(--fg);font-weight:600;margin-bottom:6px">只录到 ${m} 分 ${s} 秒，不够生成总结</div>
    <div class="small muted" style="margin-bottom:14px">如果用手机或 Pad 另外录了整节课，可以直接上传替换（原录音保留 30 天）</div>
    ${caps.canReplace ? `<button type="button" class="btn sm pri" id="replaceAudioBtn">${MANUAL_ICON.up}上传整节课录音</button>` : ''}
  </div>`;
}

export function downloadAudioHref(audioUrl: string, fileName: string, audioExt: string): string {
  const ext = (audioExt || 'mp3').toLowerCase().replace(/^\./, '');
  const sep = audioUrl.includes('?') ? '&' : '?';
  return `${audioUrl}${sep}download=${encodeURIComponent(`${fileName}.${ext}`)}`;
}

/** 播放器 + 底部一体化信息条（§2.4.7） */
export function renderPlayerCard(
  d: Detail,
  opts: {
    previewSlot: 'original' | 'previous' | null;
    previewDoc: VersionPreview | null;
    previewLoading: boolean;
    hasLockTask: boolean;
    hasFailedTask: boolean;
    hideReplaceBtn?: boolean;
  },
): string {
  if (opts.previewSlot && opts.previewLoading) {
    return '<div class="card empty" style="margin-bottom:16px"><span class="spin" aria-hidden="true"></span></div>';
  }
  const isPreview = Boolean(opts.previewSlot && opts.previewDoc);
  const audioUrl = isPreview ? opts.previewDoc!.audioUrl : d.audioUrl;
  const audioDeletedAt = isPreview ? opts.previewDoc!.audioDeletedAt : d.audioDeletedAt;
  const audioExt = (isPreview ? opts.previewDoc!.audioExt : d.audioExt) || 'mp3';
  const extUpper = audioExt.toUpperCase();
  const isAmr = extUpper === 'AMR';
  const caps = d.capabilities ?? DEFAULT_CAPS;
  const versions = d.versions ?? { original: null, previous: null, currentIsOriginal: false };

  // 底部一体化信息条（A/B 互斥，C 叠加）
  let footHtml = '';
  const lowShare = !isPreview && d.stats != null && d.stats.share < 0.7;

  if (!isPreview && (versions.original || versions.previous)) {
    const curIsOrig = Boolean(
      versions.currentIsOriginal ||
      versions.original?.sameAsCurrent ||
      (versions.original && d.audioVersion != null && versions.original.version === d.audioVersion),
    );
    const canSeeOrig = Boolean(versions.original && !curIsOrig);
    const canSeePrev = Boolean(
      versions.previous &&
      !versions.previous.sameAsCurrent &&
      !(d.audioVersion != null && versions.previous.version === d.audioVersion) &&
      (curIsOrig || !versions.previous.sameAsOriginal),
    );
    const timeStr = d.uploadedAt ? shanghaiMdHm(d.uploadedAt) : '刚刚';
    const kept = canSeeOrig && canSeePrev
      ? '最初原版与上一版'
      : canSeeOrig
        ? originalLabel(versions.original)
        : canSeePrev
          ? '上一版'
          : '';
    const head = d.audioSource === 'manual'
      ? (d.uploadedByProxy
        ? `当前为${d.uploadedByName || '管理员'}代传（${timeStr}，归属 ${d.teacherName}）`
        : `当前为手动上传（${d.uploadedByName || d.teacherName} · ${timeStr}）`)
      : (curIsOrig ? '当前为最初原版（菁仕课堂录音）' : '当前为菁仕课堂录音');
    let leftText = kept
      ? (kept.endsWith('）')
        ? `${head} · 已保留${kept}，录音保留 30 天`
        : `${head} · 已保留${kept}（录音保留 30 天）`)
      : head;
    if (opts.hasLockTask && (canSeeOrig || canSeePrev)) {
      leftText += ' · 新录音处理中，完成后可撤回';
    }
    const showRollbackBtn = !opts.hasLockTask && caps.canRollback && (canSeeOrig || canSeePrev);
    footHtml = `<div class="audio-foot${lowShare ? ' is-warn' : ''}">
      <div class="left">${lowShare ? MANUAL_ICON.warn : MANUAL_ICON.swap}<span>${esc(leftText)}</span></div>
      <div class="row">
        ${canSeeOrig ? `<button type="button" class="btn sm ghost" data-vpreview="original">${MANUAL_ICON.eye}看最初原版</button>` : ''}
        ${canSeePrev ? `<button type="button" class="btn sm ghost" data-vpreview="previous">${MANUAL_ICON.eye}看上一版</button>` : ''}
        ${showRollbackBtn ? `<button type="button" class="btn sm" id="openRollbackBtn">${MANUAL_ICON.undo}${curIsOrig ? '恢复上一版' : '撤回'}</button>` : ''}
      </div>
    </div>`;
  } else if (
    !isPreview &&
    d.audioSource === 'manual' &&
    !versions.original &&
    !versions.previous &&
    !opts.hasLockTask &&
    !opts.hasFailedTask
  ) {
    const timeStr = d.uploadedAt ? shanghaiMdHm(d.uploadedAt) : '刚刚';
    const leftText = d.uploadedByProxy
      ? `${d.uploadedByName || '管理员'}代传（${timeStr}，归属 ${d.teacherName}）· ${d.audioFileName || ''}`
      : `手动上传（${d.uploadedByName || d.teacherName} · ${timeStr}）· ${d.audioFileName || ''}`;
    footHtml = `<div class="audio-foot${lowShare ? ' is-warn' : ''}">
      <div class="left">${lowShare ? MANUAL_ICON.warn : MANUAL_ICON.up}<span>${esc(leftText)}</span></div>
      ${caps.canRemove ? `<button type="button" class="btn sm ghost" id="removeManualBtn">${MANUAL_ICON.trash}传错了，移除</button>` : ''}
    </div>`;
  }

  // 已过期（30 天自动删除）
  if (audioUrl == null && audioDeletedAt) {
    return `<div class="card audio-card">
      <div class="empty" style="padding:20px">录音已超过 30 天自动删除，转写和总结仍保留</div>
      ${footHtml}
    </div>`;
  }
  if (audioUrl == null) {
    return footHtml ? `<div class="card audio-card">${footHtml}</div>` : '';
  }

  const showReplaceBtn = !isPreview && caps.canReplace && !opts.hasLockTask && !opts.hideReplaceBtn;
  const dlHref = audioUrl ? downloadAudioHref(audioUrl, d.fileName, audioExt) : '';

  return `<div class="card audio-card">
    <div class="player-main">
      ${isAmr
        ? '<div class="amr-note muted small">AMR 格式网页不能直接试听，可以下载后用手机播放（转写和报告正常）</div>'
        : `<audio id="audio" controls preload="metadata" ${audioUrl ? `src="${esc(audioUrl)}"` : ''}></audio>`}
      <div class="row player-actions">
        <a class="btn sm" id="mp3" ${dlHref ? `href="${esc(dlHref)}"` : ''}>${MANUAL_ICON.dl}${esc(extUpper)}</a>
        ${showReplaceBtn ? `<button type="button" class="btn sm" id="replaceAudioBtn">${MANUAL_ICON.swap}替换音频</button>` : ''}
      </div>
    </div>
    ${footHtml}
  </div>`;
}

/** 历史版本只读学情报告简卡（§2.4.8） */
export function renderPreviewReportCard(reportRaw: unknown, preview: VersionPreview): string {
  const r = (reportRaw && typeof reportRaw === 'object' ? reportRaw : null) as Record<string, any> | null;
  if (!r) {
    return '<div class="card empty">这个历史版本没有学情报告内容</div>';
  }
  const topic = r.topic || r.title || r.lessonTopic || '课堂学情报告';
  const lead = r.lead || r.overview || r.summary || '';
  const mins = r.mins ?? (preview.audioSec ? Math.round(preview.audioSec / 60) : null);
  const homework = r.homework || r.assignment || r.nextStep || '—';
  const mastery: Array<{ name: string; status: string; evidence: string }> = Array.isArray(r.mastery)
    ? r.mastery
    : Array.isArray(r.knowledgePoints)
      ? r.knowledgePoints.map((k: any) => ({
          name: k.name || k.title || '',
          status: k.status || k.level || '本课已学习',
          evidence: k.evidence || k.detail || '',
        }))
      : [];

  return `<div class="card panel">
    <div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:12px">
      <div>
        <div style="font-size:15.5px;font-weight:600">${esc(topic)}</div>
        ${lead ? `<div class="muted small" style="margin-top:3px">${esc(lead)}</div>` : ''}
      </div>
      <span class="badge b-plain">历史版本简版</span>
    </div>
    <div class="rep-grid">
      <div class="rep-stat"><span>识别课堂时长</span><b class="mono">${mins != null ? `${mins} 分钟` : '—'}</b></div>
      <div class="rep-stat"><span>音频来源</span><b>${preview.audioSource === 'manual' ? `手动上传 · ${esc(preview.audioExt.toUpperCase())}` : '菁仕课堂'}</b></div>
      <div class="rep-stat"><span>课后作业</span><b style="font-size:13px;font-weight:500">${esc(homework)}</b></div>
    </div>
    ${mastery.length
      ? `<div class="kp-list">${mastery.map((m) => {
          const needMore = /巩固|薄弱|待加强|需要/.test(String(m.status));
          return `<div class="kp">
            <div><div style="font-weight:500">${esc(m.name)}</div>${m.evidence ? `<div class="small muted" style="margin-top:2px">${esc(m.evidence)}</div>` : ''}</div>
            <span class="badge ${needMore ? 'b-warn' : 'b-done'}">${needMore ? MANUAL_ICON.warn : MANUAL_ICON.check}${esc(m.status)}</span>
          </div>`;
        }).join('')}</div>`
      : ''}
  </div>`;
}

// ---------- 原生 <dialog> 弹窗组（§2.4.5、§2.4.6、§2.4.9） ----------

function mountDialog(cls = 'manual-dialog'): HTMLDialogElement {
  document.querySelectorAll('dialog.manual-dialog').forEach((d) => d.remove());
  const dlg = document.createElement('dialog');
  dlg.className = cls;
  document.body.append(dlg);
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close('cancel');
  });
  return dlg;
}

/** 通用危险二次确认弹窗（§2.4.6：破坏按钮实心橙 .danger，保留按钮 .pri） */
export function openDangerConfirmDialog(opts: {
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => Promise<void> | void;
  onCancel?: () => void;
}) {
  const dlg = mountDialog();
  dlg.innerHTML = `<div class="body">
    <div class="modal-head">
      <h2>${esc(opts.title)}</h2>
      <button type="button" class="btn sm ghost" data-close aria-label="关闭">${MANUAL_ICON.x}</button>
    </div>
    <div class="modal-desc">${esc(opts.body)}</div>
    <div id="dangerErr" class="alert-box bad" hidden></div>
    <div class="modal-foot">
      <button type="button" class="btn sm danger" id="dangerConfirmBtn">${esc(opts.confirmLabel)}</button>
      <button type="button" class="btn sm pri" id="dangerCancelBtn" autofocus>${esc(opts.cancelLabel)}</button>
    </div>
  </div>`;
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close('dismiss')));
  dlg.querySelector('#dangerCancelBtn')?.addEventListener('click', () => {
    dlg.close('cancel');
    opts.onCancel?.();
  });
  const btn = dlg.querySelector<HTMLButtonElement>('#dangerConfirmBtn')!;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await opts.onConfirm();
      dlg.close('ok');
    } catch (err) {
      btn.disabled = false;
      const errBox = dlg.querySelector<HTMLElement>('#dangerErr')!;
      errBox.hidden = false;
      errBox.innerHTML = `${MANUAL_ICON.tri}<span>${esc(friendlyApiError(err))}</span>`;
    }
  });
  dlg.showModal();
}

/** 杀页/刷新后重选文件续传前置说明弹窗（主按钮同步 click 手势内打开文件选择器，兼容 iOS） */
export function openReselectResumeDialog(opts: {
  cp: UploadCheckpoint;
  onPickFile: () => void;
}) {
  const { cp } = opts;
  const pct = cp.sizeBytes > 0 ? Math.min(99, Math.round((cp.offset / cp.sizeBytes) * 100)) : 0;
  const isPut = cp.uploadMode === 'put';
  const dlg = mountDialog();
  dlg.innerHTML = `<div class="body">
    <div class="modal-head">
      <h2>${isPut ? '重新选择文件上传' : '重选文件继续上传'}</h2>
      <button type="button" class="btn sm ghost" data-close aria-label="关闭">${MANUAL_ICON.x}</button>
    </div>
    <div class="modal-desc">${isPut
      ? `请重新选择「<b>${esc(cp.fileName)}</b>」（${formatMB(cp.sizeBytes)}），会重新上传。`
      : `请重新选择「<b>${esc(cp.fileName)}</b>」（${formatMB(cp.sizeBytes)}），会从 <b>${pct}%</b> 接着传。`}</div>
    <div class="modal-foot">
      <button type="button" class="btn sm" data-close>取消</button>
      <button type="button" class="btn sm pri" id="reselectResumePickBtn" autofocus>选择这个文件</button>
    </div>
  </div>`;
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close('cancel')));
  dlg.querySelector('#reselectResumePickBtn')?.addEventListener('click', () => {
    dlg.close('pick');
    opts.onPickFile();
  });
  dlg.showModal();
  return dlg;
}

/** 选文件前置核对弹窗（§2.4.5） */
export function openConfirmUploadDialog(opts: {
  lesson: {
    _id: string;
    student: string;
    course: string;
    teacherName: string;
    startAt: number;
    endAt: number;
    planMins: number;
    stage: Stage;
    isWaiting: boolean;
    share: number | null;
    hasEditedSummary: boolean;
    mergedIntoCount: number;
    capabilities: Capabilities;
  };
  inspected: InspectedAudioFile;
  isReplace: boolean;
  myName: string;
  otherStudentNames?: string[];
  onRepick: () => void;
  onConfirm: () => Promise<void> | void;
}): HTMLDialogElement {
  const { lesson, inspected, isReplace, myName } = opts;
  const outcome = evaluateFileCheck({
    fileName: inspected.fileName,
    sizeBytes: inspected.sizeBytes,
    ext: inspected.ext,
    clientDurationSec: inspected.clientDurationSec,
    fileDateIso: inspected.fileDateIso,
    fileLastModified: inspected.fileLastModified,
    sniffResult: inspected.sniffResult,
    student: lesson.student,
    planMins: lesson.planMins,
    startAt: lesson.startAt,
    endAt: lesson.endAt,
    stage: lesson.stage,
    isWaiting: lesson.isWaiting,
    isReplace,
    share: lesson.share,
    hasEditedSummary: lesson.hasEditedSummary,
    mergedIntoCount: lesson.mergedIntoCount,
    uploadAsProxy: lesson.capabilities.uploadAsProxy,
    ownerName: lesson.capabilities.ownerName || lesson.teacherName,
    myName,
    otherStudentNames: opts.otherStudentNames,
  });

  const dlg = mountDialog();
  const dateRange = `${shanghaiMdHm(lesson.startAt).slice(0, 5)} ${shanghaiTimeRange(lesson.startAt, lesson.endAt)}`;
  const extBadge = (inspected.ext || '?').toUpperCase().slice(0, 4);
  const durDisplay = outcome.blocked && inspected.clientDurationSec == null
    ? '时长未知'
    : formatDurationHuman(inspected.clientDurationSec);
  const fmtWarnHtml = (w: string) =>
    esc(w).replace(/\d{4}-\d{2}-\d{2}/g, (d) => `<span style="white-space:nowrap">${d.replace(/-/g, '\u2011')}</span>`);

  dlg.innerHTML = `<div class="body">
    <div class="modal-head">
      <div>
        <h2>${esc(outcome.modalTitle)}</h2>
        <div class="target-lesson-line" style="font-size:15px;font-weight:600;margin-top:4px;color:var(--fg)">传到：${esc(lesson.student || '—')} · ${esc(lesson.course)}<span style="font-weight:500;font-size:13px;color:var(--text-2);margin-left:8px">${esc(dateRange)}</span></div>
        <div class="small muted" style="margin-top:2px">${esc(lesson.teacherName)}</div>
      </div>
      <button type="button" class="btn sm ghost" data-close aria-label="关闭">${MANUAL_ICON.x}</button>
    </div>
    <div class="card file-preview-card">
      <div class="file-row">
        <div class="file-meta">
          <div class="file-ext">${esc(extBadge)}</div>
          <div style="min-width:0">
            <div class="file-name-2l" title="${esc(inspected.fileName)}">${esc(inspected.fileName)}</div>
            <div class="small muted">${formatMB(inspected.sizeBytes)} · ${esc(durDisplay)}</div>
          </div>
        </div>
        <button type="button" class="btn sm" id="confirmRepickBtn">重选</button>
      </div>
    </div>
    ${outcome.blocked
      ? `<div class="alert-box bad">${MANUAL_ICON.tri}<span>${esc(outcome.blockMessage)}</span></div>`
      : ''}
    ${!outcome.blocked
      ? outcome.warnings.map((w) => `<div class="alert-box warn">${MANUAL_ICON.warn}<span>${fmtWarnHtml(w)}</span></div>`).join('')
      : ''}
    ${!outcome.blocked && outcome.infoMessage
      ? `<div class="alert-box info"><span>${esc(outcome.infoMessage)}</span></div>`
      : ''}
    <div class="modal-foot">
      <button type="button" class="btn sm" data-close>取消</button>
      ${!outcome.blocked
        ? `<button type="button" class="btn sm pri" id="confirmStartUploadBtn">${esc(outcome.primaryLabel)}</button>`
        : ''}
    </div>
  </div>`;

  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close('cancel')));
  dlg.querySelector('#confirmRepickBtn')?.addEventListener('click', () => {
    dlg.close('repick');
    opts.onRepick();
  });
  const startBtn = dlg.querySelector<HTMLButtonElement>('#confirmStartUploadBtn');
  if (startBtn) {
    startBtn.addEventListener('click', () => {
      dlg.close('ok');
      void opts.onConfirm();
    });
  }
  dlg.showModal();
  return dlg;
}

/** 撤回弹窗（§2.4.9） */
export function openRollbackDialog(opts: {
  detail: Detail;
  initialSlot?: 'original' | 'previous' | null;
  onRollback: (
    slot: 'original' | 'previous',
    expectedEditHash: string,
    expectedAudioVersion: number,
    expectedTargetVersion: number,
  ) => Promise<void>;
  onRefresh: () => void;
}) {
  const { detail } = opts;
  const versions = detail.versions ?? { original: null, previous: null, currentIsOriginal: false };
  const curIsOrig = Boolean(
    versions.currentIsOriginal ||
    versions.original?.sameAsCurrent ||
    (versions.original && detail.audioVersion != null && versions.original.version === detail.audioVersion),
  );
  const availOrig = Boolean(versions.original && !curIsOrig);
  const availPrev = Boolean(
    versions.previous &&
    !versions.previous.sameAsCurrent &&
    !(detail.audioVersion != null && versions.previous.version === detail.audioVersion) &&
    (curIsOrig || !versions.previous.sameAsOriginal),
  );
  if (!availOrig && !availPrev) return;

  const hasTwo = availOrig && availPrev;
  let targetSlot: 'original' | 'previous' =
    opts.initialSlot === 'previous' && availPrev
      ? 'previous'
      : opts.initialSlot === 'original' && availOrig
        ? 'original'
        : availOrig
          ? 'original'
          : 'previous';

  const dlg = mountDialog();
  dlg.addEventListener('close', () => dlg.remove());

  const durText = (sec: number | null | undefined) =>
    sec == null ? '—' : sec < 60 ? `${sec} 秒` : `${Math.round(sec / 60)} 分钟`;
  const stageText = (s: string) => (s === 'done' ? '已完成' : s === 'empty' ? '未计入' : '失败');
  const srcText = (s: AudioSource | null | undefined) => (s === 'app' ? '菁仕课堂' : '手动上传');

  function buildWarnBlockHtml(): string {
    const target = targetSlot === 'original' ? versions.original! : versions.previous!;
    const dropsPrev = hasTwo && targetSlot === 'original' && versions.previous && !versions.previous.sameAsOriginal;
    const mergedText = detail.mergedInto && detail.mergedInto.length > 0
      ? '这节课参与了合并反馈，撤回后合并反馈不会自动更新；'
      : '';
    const expiredLine = target.audioExpired
      ? '<div class="alert-box warn" style="margin-top:8px">' + MANUAL_ICON.warn + '<span>这个版本的录音已超过 30 天自动删除，撤回后只恢复转写、总结和报告，没有音频可播。</span></div>'
      : '';
    if (dropsPrev) {
      return `<div class="alert-box warn">${MANUAL_ICON.warn}<span><b>不能找回：</b>上一版（${durText(versions.previous!.audioSec)}）会被移除</span></div>
        <div class="alert-box info" style="margin-top:8px"><span><b>可以反悔：</b>当前版本（含你在上面做的修改）会存为「上一版」，随时可恢复。${mergedText}已发给老师的飞书消息不会撤回。</span></div>${expiredLine}`;
    }
    return `<div class="alert-box info"><span><b>可以反悔：</b>当前版本（含你在上面做的修改）会存为「上一版」，随时可恢复。${mergedText}已发给老师的飞书消息不会撤回。</span></div>${expiredLine}`;
  }

  function syncSelection(focusSelected = false) {
    dlg.querySelectorAll<HTMLButtonElement>('[data-slot]').forEach((el) => {
      const slot = el.dataset.slot as 'original' | 'previous';
      const on = slot === targetSlot;
      el.classList.toggle('target', on);
      el.setAttribute('aria-checked', String(on));
      el.tabIndex = on ? 0 : -1;
      const lbl = el.querySelector('.lbl');
      if (lbl) {
        lbl.innerHTML = `${on ? MANUAL_ICON.check : ''}${slot === 'original' ? '最初原版' : '上一版'}`;
      }
      if (on && focusSelected) el.focus();
    });
    const warnEl = dlg.querySelector<HTMLElement>('#rollbackWarnBox');
    if (warnEl) warnEl.innerHTML = buildWarnBlockHtml();
  }

  function showInlineError(inlineError?: { message: string; showRefresh?: boolean }) {
    const box = dlg.querySelector<HTMLElement>('#rollbackInlineErr');
    if (!box) return;
    if (!inlineError) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = `${MANUAL_ICON.tri}<span>${esc(inlineError.message)}</span>${inlineError.showRefresh ? '<button type="button" class="btn sm" id="rollbackRefreshBtn" style="margin-left:auto">刷新</button>' : ''}`;
    box.querySelector('#rollbackRefreshBtn')?.addEventListener('click', () => {
      dlg.close('refresh');
      opts.onRefresh();
    });
  }

  const singleTarget = targetSlot === 'original' ? versions.original! : versions.previous!;
  const singleTargetLabel = targetSlot === 'original'
    ? originalLabel(versions.original)
    : '上一版';

  dlg.innerHTML = `<div class="body">
    <div class="modal-head">
      <div>
        <h2>${curIsOrig ? '恢复上一版？' : '撤回为历史版本？'}</h2>
        <div class="small muted" style="margin-top:2px">${esc(detail.student || '—')} · ${esc(detail.course)}</div>
      </div>
      <button type="button" class="btn sm ghost" data-close aria-label="关闭">${MANUAL_ICON.x}</button>
    </div>
    ${hasTwo
      ? `<div class="small muted">请选择要恢复的版本：</div>
        <div class="cmp-cards" role="radiogroup" aria-label="选择要恢复的历史版本">
          <button type="button" role="radio" aria-checked="${targetSlot === 'original'}" tabindex="${targetSlot === 'original' ? 0 : -1}" class="cmp-card opt${targetSlot === 'original' ? ' target' : ''}" data-slot="original">
            <div class="lbl">${targetSlot === 'original' ? MANUAL_ICON.check : ''}最初原版</div>
            <div style="font-weight:600">${srcText(versions.original!.audioSource)} · ${esc(versions.original!.audioExt.toUpperCase())}</div>
            <div class="small muted">${durText(versions.original!.audioSec)} · ${stageText(versions.original!.stage)}</div>
          </button>
          <button type="button" role="radio" aria-checked="${targetSlot === 'previous'}" tabindex="${targetSlot === 'previous' ? 0 : -1}" class="cmp-card opt${targetSlot === 'previous' ? ' target' : ''}" data-slot="previous">
            <div class="lbl">${targetSlot === 'previous' ? MANUAL_ICON.check : ''}上一版</div>
            <div style="font-weight:600">${srcText(versions.previous!.audioSource)} · ${esc(versions.previous!.audioExt.toUpperCase())}</div>
            <div class="small muted">${durText(versions.previous!.audioSec)} · ${stageText(versions.previous!.stage)}</div>
          </button>
        </div>`
      : `<div class="cmp-cards">
          <div class="cmp-card">
            <div class="lbl">当前版本</div>
            <div style="font-weight:600">${srcText(detail.audioSource)} · ${esc((detail.audioExt || 'mp3').toUpperCase())}</div>
            <div class="small muted">${durText(detail.audioSec)}</div>
          </div>
          <div class="cmp-card target">
            <div class="lbl">${MANUAL_ICON.check}将恢复为</div>
            <div style="font-weight:600">${esc(singleTargetLabel)}</div>
            <div class="small muted">${durText(singleTarget.audioSec)} · ${stageText(singleTarget.stage)}</div>
          </div>
        </div>`}
    <div id="rollbackWarnBox">${buildWarnBlockHtml()}</div>
    <div class="small muted">撤回后立即恢复所选版本的录音、转写、家长总结和学情报告（家长链接不变），不用重新转写。</div>
    <div id="rollbackInlineErr" class="alert-box bad" role="alert" hidden></div>
    <div class="modal-foot">
      <button type="button" class="btn sm" data-close>取消</button>
      <button type="button" class="btn sm pri" id="confirmRollbackBtn">${MANUAL_ICON.undo}${curIsOrig ? '恢复上一版' : '确认撤回'}</button>
    </div>
  </div>`;

  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close('cancel')));
  dlg.querySelectorAll<HTMLButtonElement>('[data-slot]').forEach((el) => {
    el.addEventListener('click', () => {
      targetSlot = el.dataset.slot as 'original' | 'previous';
      syncSelection(false);
    });
  });
  dlg.querySelector('[role="radiogroup"]')?.addEventListener('keydown', (ev) => {
    const ke = ev as KeyboardEvent;
    if (ke.key === 'ArrowLeft' || ke.key === 'ArrowRight' || ke.key === 'ArrowUp' || ke.key === 'ArrowDown') {
      ke.preventDefault();
      targetSlot = targetSlot === 'original' ? 'previous' : 'original';
      syncSelection(true);
    }
  });

  const confirmBtn = dlg.querySelector<HTMLButtonElement>('#confirmRollbackBtn')!;
  const confirmBtnIdleHtml = confirmBtn.innerHTML;
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '<span class="spin" aria-hidden="true"></span>撤回中…';
    showInlineError(undefined);
    try {
      const target = targetSlot === 'original' ? versions.original! : versions.previous!;
      await opts.onRollback(targetSlot, detail.editHash ?? '', detail.audioVersion ?? 0, target.version);
      dlg.close('ok');
    } catch (err) {
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = confirmBtnIdleHtml;
      const apiErr = err as ApiErrorLike;
      if (apiErr.code === 'EDIT_CONFLICT') {
        showInlineError({ message: friendlyApiError(apiErr), showRefresh: true });
      } else if (apiErr.code === 'ALREADY_ORIGINAL' || apiErr.code === 'NO_VERSION' || apiErr.code === 'STALE') {
        dlg.close('stale');
        opts.onRefresh();
      } else {
        showInlineError({ message: friendlyApiError(apiErr) });
      }
    }
  });

  dlg.showModal();
}

// ---------- §2.7 批量补传底部托盘（含 ResizeObserver 写 --tray-h 防遮挡，支持原地进度 patch） ----------

export class UploadTrayController {
  private root: HTMLElement;
  private expanded: boolean;
  private userToggled = false;
  private ro: ResizeObserver | null = null;
  private onResume: (lessonId: string) => void;
  private lastStructureKey = '';

  constructor(opts: { onResume: (lessonId: string) => void }) {
    this.onResume = opts.onResume;
    this.expanded = !this.isCompactDefault();
    this.root = document.createElement('div');
    this.root.id = 'uploadTrayRoot';
    document.body.append(this.root);

    this.root.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('#trayToggle')) {
        this.userToggled = true;
        this.expanded = !this.expanded;
        const btn = this.root.querySelector('#trayToggle');
        const list = this.root.querySelector<HTMLElement>('#trayList');
        if (btn && list) {
          btn.setAttribute('aria-expanded', String(this.expanded));
          list.hidden = !this.expanded;
          const lbl = btn.querySelector('.tray-toggle-lbl');
          if (lbl) lbl.textContent = this.expanded ? '收起' : '展开';
        }
        this.updateBodyHeight();
        return;
      }
      const res = target.closest<HTMLElement>('[data-tray-resume]');
      if (res) {
        e.stopPropagation();
        this.onResume(res.dataset.trayResume!);
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.updateBodyHeight());
    }
  }

  private isCompactDefault(): boolean {
    if (typeof window === 'undefined') return false;
    return window.innerWidth <= 600 || window.matchMedia?.('(pointer: coarse)').matches === true;
  }

  private computeStructureKey(jobs: LocalUploadJob[], currentDetailId: string | null): string {
    const visible = jobs.length > 0 && !(jobs.length === 1 && currentDetailId === jobs[0].lessonId);
    if (!visible) return '';
    return jobs
      .map((j) => `${j.lessonId}:${j.status}:${j.file ? 1 : 0}:${j.student}:${j.course}`)
      .join('|');
  }

  private computeTitleText(jobs: LocalUploadJob[]): string {
    const hasInterrupted = jobs.some((j) => j.status === 'interrupted' || j.status === 'commit-failed');
    const allDone = jobs.every((j) => j.status === 'done');
    const avgPct = Math.round(jobs.reduce((s, j) => s + (j.status === 'done' ? 100 : j.pct), 0) / jobs.length);
    return allDone
      ? '已全部上传 ✓'
      : `${jobs.length} 个上传任务 · ${hasInterrupted ? '有中断' : `${avgPct}%`}`;
  }

  /** 高频进度更新：仅原地修改进度条宽度和百分比文本，绝不重建 #trayToggle 或按钮节点 */
  patchProgress(jobs: LocalUploadJob[], currentDetailId: string | null) {
    const key = this.computeStructureKey(jobs, currentDetailId);
    if (key !== this.lastStructureKey) {
      this.render(jobs, currentDetailId);
      return;
    }
    if (!key) return;
    const titleEl = this.root.querySelector<HTMLElement>('.tray-title-text');
    if (titleEl) titleEl.textContent = this.computeTitleText(jobs);
    for (const j of jobs) {
      const item = this.root.querySelector<HTMLElement>(`.tray-item[data-tray-id="${CSS.escape(j.lessonId)}"]`);
      if (!item) continue;
      const pct = j.status === 'done' ? 100 : j.pct;
      const bar = item.querySelector<HTMLElement>('.bar-fg');
      if (bar) bar.style.width = `${pct}%`;
      const pctEl = item.querySelector<HTMLElement>('.tray-pct');
      if (pctEl) pctEl.textContent = `${pct}%`;
    }
  }

  render(jobs: LocalUploadJob[], currentDetailId: string | null) {
    const key = this.computeStructureKey(jobs, currentDetailId);
    // 正在唯一那个任务的详情页时不显示托盘
    if (!key) {
      this.lastStructureKey = '';
      this.root.innerHTML = '';
      this.ro?.disconnect();
      document.body.classList.remove('has-tray');
      document.documentElement.style.setProperty('--tray-h', '0px');
      return;
    }
    // 结构未变时走原地 patch，保住所有按钮引用
    if (key === this.lastStructureKey && this.root.querySelector('.tray')) {
      this.patchProgress(jobs, currentDetailId);
      return;
    }
    this.lastStructureKey = key;

    if (!this.userToggled) {
      this.expanded = !this.isCompactDefault();
    }

    const hasInterrupted = jobs.some((j) => j.status === 'interrupted' || j.status === 'commit-failed');
    const titleText = this.computeTitleText(jobs);

    this.root.innerHTML = `<div class="tray" role="region" aria-label="上传任务">
      <button type="button" class="tray-head" id="trayToggle" aria-expanded="${this.expanded}" aria-controls="trayList">
        <span class="row" style="gap:6px">${hasInterrupted ? MANUAL_ICON.pause14 : ''}<span class="tray-title-text">${titleText}</span></span>
        <span class="small muted tray-toggle-lbl">${this.expanded ? '收起' : '展开'}</span>
      </button>
      <div id="trayList" ${this.expanded ? '' : 'hidden'}>
        ${jobs.map((j) => {
          const isInt = j.status === 'interrupted' || j.status === 'commit-failed';
          const resumeBtnText = j.status === 'commit-failed'
            ? '重试确认'
            : j.file
              ? '继续'
              : '重选文件续传';
          const right = j.status === 'done'
            ? '<span class="small" style="color:var(--done);font-weight:500">已上传 ✓</span>'
            : j.status === 'queued'
              ? '<span class="small muted">排队中</span>'
              : j.status === 'committing'
                ? '<span class="small" style="color:var(--done);font-weight:500">确认中…</span>'
                : isInt
                  ? `<button type="button" class="btn sm pri" data-tray-resume="${esc(j.lessonId)}">${resumeBtnText}</button>`
                  : `<span class="mono small tray-pct" style="color:var(--done);font-weight:600">${j.pct}%</span>`;
          const barCls = isInt ? 'bar-fg is-paused' : 'bar-fg';
          const pct = j.status === 'done' ? 100 : j.pct;
          return `<div class="tray-item" data-tray-id="${esc(j.lessonId)}">
            <div class="row" style="justify-content:space-between;flex-wrap:nowrap">
              <a class="tray-link" href="#/lessons/${esc(j.lessonId)}">${esc([j.student, j.course].filter(Boolean).join(' · ') || j.fileName)}</a>
              ${right}
            </div>
            <div class="bar-bg" style="margin:6px 0 2px"><div class="${barCls}" style="width:${pct}%"></div></div>
          </div>`;
        }).join('')}
      </div>
    </div>`;

    const trayEl = this.root.querySelector<HTMLElement>('.tray');
    this.ro?.disconnect();
    if (trayEl && this.ro) this.ro.observe(trayEl);
    document.body.classList.add('has-tray');
    this.updateBodyHeight();
  }

  private updateBodyHeight() {
    const trayEl = this.root.querySelector<HTMLElement>('.tray');
    if (!trayEl) {
      document.body.classList.remove('has-tray');
      document.documentElement.style.setProperty('--tray-h', '0px');
      return;
    }
    const h = Math.ceil(trayEl.getBoundingClientRect().height);
    document.documentElement.style.setProperty('--tray-h', `${h}px`);
  }
}
