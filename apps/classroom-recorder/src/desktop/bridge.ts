import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

// 与 docs/design.md「Rust ↔ Web 约定」一致。
/** failed = 云端重试用完了还没出总结；empty = 没有可用转写，不算录制（当作没录） */
export type LessonStatus = 'upcoming' | 'recording' | 'processing' | 'done' | 'cancelled' | 'failed' | 'empty';
export interface Lesson {
  id: string; date: string; start: string; end: string; startAt: number; endAt: number;
  title: string; topic: string; status: LessonStatus; copied: boolean; summary?: string; reportUrl?: string;
  /** 随时录制：adhoc = 课程，meeting = 会议；merged = 老师选几节课合并的一份反馈；课表里的课没有 */
  kind?: 'adhoc' | 'meeting' | 'merged';
  /** 随时录制已结束、等老师填主题 */
  needsName?: boolean;
  /** 课表里的课有学生，按 studentIds（旧版按 student）找同一个学生的课来合并 */
  student?: string;
  /** 规范化后的飞书学生关联 record_id（去重排序），用于改名或多人组重排时识别同一学生组 */
  studentIds?: string[];
  /** 合并反馈由哪几节课合并 */
  sources?: string[];
  /** 本机已录完、录音还没交给云端（断网时恢复后自动上传） */
  pendingUpload?: boolean;
  uploadFailed?: boolean;
  uploadIssue?: string;
  /** 合上的课另一位老师先录了：这台的录音先留在本机，过一阵再问云端要不要（对方没传上就由这台接着传） */
  sharedWait?: boolean;
  /** 录制中和没传完的课：云端已收到 / 本机一共录了多少秒（上课时每 5 分钟传一块） */
  cloudSec?: number; audioSec?: number;
  /** 云端整理到哪一步（0.1.16 起）：report = 总结已出、学情在做；report-failed = 学情没成、总结可用；little = 识别到的内容太少 */
  phase?: 'transcribing' | 'report' | 'report-failed' | 'little';
  /** 本机可回听的秒数（0 / 没有 = 这台电脑上没有这节课的录音，或不是当前老师录的） */
  localSec?: number;
  /** 本机录音不完整：tail = 最后一段没写成；gap = 中间有中断 */
  localNote?: '' | 'tail' | 'gap' | 'bad';
  /** 课表上课地点是「网课」：麦克风之外再录电脑声音 */
  onlineClass?: boolean;
  /** 通过复查的老师端课堂回看提醒数（仅本人录制的课表课和随时录制下发） */
  riskCount?: number;
  /** 历史旧课表课缺少持久化 studentIds：可查看报告，但暂不可合并 */
  unmergeable?: boolean;
}
/** 还差几分钟没传到云端（向上取整） */
export const leftMin = (l?: Lesson) => Math.ceil(Math.max(0, (l?.audioSec ?? 0) - (l?.cloudSec ?? 0)) / 60);
export const isMeeting = (l?: Lesson) => l?.kind === 'meeting';
export type RecMode = 'idle' | 'pre' | 'recording' | 'paused' | 'confirm' | 'warn' | 'quiet' | 'ending' | 'processing' | 'naming' | 'gone';
export interface AppState {
  teacher: { name: string; id?: string } | null;
  loggingIn: boolean;
  lessons: Lesson[];
  rec: {
    mode: RecMode; lessonId: string | null; sec: number; endLeft: number; autoStopAt: string; autoStartAt: string;
    /** 暂停着（「结束？」确认时 mode 是 confirm，靠它知道底下是不是暂停）；pausedSec = 这次暂停了多久；nudge = 胶囊上的暂停提醒 */
    paused: boolean; pausedSec: number; nudge: '' | 'long' | 'voice';
    /** 上课时每 5 分钟传一块、下课后补传最后一块；uploading = 刚结束的那节还在上传 */
    savedSegments: number; uploading: boolean; online: boolean;
    /** 网课：on = 在录电脑声音；wait = 还没听到，先等；warn = 胶囊提醒；miss = 提醒过老师点了「知道了」。sysErr = 打不开的原因（系统太旧等） */
    sys?: '' | 'on' | 'wait' | 'warn' | 'miss'; sysErr?: string;
  };
  mics: string[]; mic: string;
  autostart: boolean;
  /** 这台电脑能录电脑声音（macOS 14.2 以下不能）；旧版没有这个字段 */
  sysOk?: boolean;
  /** 设置里「悬浮录制按钮」开着 */
  fab: boolean;
  /**
   * 通知弹窗：
   * - kind = summary：精简总结通知（who + suffix + riskCount + meeting）
   * - kind = pause：暂停满 10 分钟提醒，按钮换成「继续录」
   * - kind = updated：更新完成提醒，无按钮 8 秒自动收起
   */
  toast: {
    lessonId: string;
    title: string;
    body: string;
    kind?: 'summary' | 'pause' | 'updated';
    who?: string;
    suffix?: string;
    riskCount?: number;
    meeting?: boolean;
  } | null;
  selectedLessonId: string | null;
  /** App 版本号（设置里显示） */
  version?: string;
  /** 已下载好、等老师点「立即更新」的新版本号 */
  updateReady?: string | null;
  /** 新版本的更新内容，一行一条（发版时写进 latest.json 的 notes） */
  updateNotes?: string[];
  /** installing / failed：新版本弹窗一直在 */
  updatePhase?: '' | 'installing' | 'failed';
  /** 现在能更新：不在课前 30 分钟到下课后 40 分钟之间，没在录、传、填主题；0.1.20 及以前没有这个字段 */
  updateIdle?: boolean;
}

export interface Backend {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  listen(event: string, cb: (payload: never) => void): Promise<unknown>;
}

export const isTauri = '__TAURI_INTERNALS__' in window;
// 浏览器里（npm run dev）用 mock，?scene=0..5 复现 MVP 的 6 个场景，?scene=adhoc 是随时录制刚结束。
const backend: Promise<Backend> = isTauri
  ? Promise.resolve({ invoke, listen: (event, cb) => listen(event, e => cb(e.payload as never)) })
  : import('./mock').then(m => m.mock);

export const call = async <T = unknown>(cmd: string, args?: Record<string, unknown>) =>
  (await backend).invoke(cmd, args) as Promise<T>;
export const on = async <T>(event: string, cb: (payload: T) => void) => (await backend).listen(event, cb as (p: never) => void);
export const onLevel = (cb: (level: number) => void) => on<number>('level', cb);

/** 先订阅 app-state 再取首帧；首帧晚于事件到达时丢弃首帧。 */
export function subscribe(render: (s: AppState) => void) {
  let got = false;
  on<AppState>('app-state', s => { got = true; render(s); })
    .then(() => call<AppState>('get_state'))
    .then(s => { if (!got) render(s); });
}

export const startDragging = () => { if (isTauri) void getCurrentWindow().startDragging(); };

/**
 * 窗口隐藏 8 分钟后 WebKit 会挂起页面进程并丢掉图层（GPU 进程被回收时也一样），
 * 静止的页面重新显示时没有新绘制可等，就一直白屏。可见 / 聚焦时强制整页重绘一次。
 */
function repaint() {
  if (document.hidden) return;
  const r = document.documentElement.style; // 临时多一层合成层，WebKit 会把整页重新画进新的图层；不动滚动位置和焦点
  r.transform = 'translateZ(0)';
  requestAnimationFrame(() => requestAnimationFrame(() => { r.transform = ''; }));
}
document.addEventListener('visibilitychange', repaint);
window.addEventListener('focus', repaint);
