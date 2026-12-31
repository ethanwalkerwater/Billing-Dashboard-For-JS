// 录音条第二行：此刻老师最需要知道的一件事。纯函数，tests/desktop-player.test.ts 覆盖。
import type { Lesson } from './bridge';
import { esc } from './format';

/** local_info 的返回：可播秒数、每秒电平（旧录音为空）、读不出来的段、不完整类型、暂停时段（录音里的秒） */
export interface LocalInfo { sec: number; levels: number[]; bad: number[]; note: '' | 'tail' | 'gap' | 'bad'; pauses: Array<[number, number]> }

/** 0–100 的电平：低于它算「声音很小」（约 -45 dBFS 峰值，处理后已经过自动增益，这么小基本是没人说话或麦克风离得太远） */
export const QUIET_LEVEL = 25;
/** 连续这么久都很小才提醒 */
export const QUIET_MIN_SEC = 180;
/** 合上的课另一位老师先录了，这台的录音在等（主窗口、录音条同一句） */
export const SHARED_WAIT = '另一位老师在录，录音先留在本机';

export const summaryFailureNote = (local: boolean) =>
  (local ? '录音在这台电脑上，可以先听一下。' : '录音还在。') + '已通知管理员处理，总结生成后会通过飞书发给你。';

export const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(sec).padStart(2, '0')}`;
};
const mins = (s: number) => Math.max(1, Math.round(s / 60));

/** 连续 ≥ 3 分钟声音很小的区间（暂停时段不算），按时间顺序 */
export function quietSpans(levels: number[], pauses: Array<[number, number]> = []): Array<[number, number]> {
  const paused = (t: number) => pauses.some(([a, b]) => t >= a && t < b);
  const out: Array<[number, number]> = [];
  let from = -1;
  for (let t = 0; t <= levels.length; t++) {
    const quiet = t < levels.length && levels[t] < QUIET_LEVEL && !paused(t);
    if (quiet && from < 0) from = t;
    if (!quiet && from >= 0) {
      if (t - from >= QUIET_MIN_SEC) out.push([from, t]);
      from = -1;
    }
  }
  return out;
}

export type Note = { text: string; warn: boolean; seek?: number };

/**
 * 按优先级取第一条：① 本机录音不完整 ② 有一段声音很小 ③ 云端进度（总结出来后不再说）。没有就 null（正常就不说话）。
 * online = 现在联网；info 还没读到时只看快照里的 localNote / localSec
 */
export function playerNote(l: Lesson, info: LocalInfo | null, online: boolean): Note | null {
  const sec = info?.sec ?? l.localSec ?? 0;
  const kind = info?.note || l.localNote || ''; // 快照只看文件记录；读录音时还能发现坏段，两边取发现了问题的那个
  if (kind === 'tail') return { text: `▲ 本机已保存 ${mins(sec)} 分钟，最后约 30 秒可能没录上`, warn: true };
  if (kind === 'gap') return { text: `▲ 本机已保存 ${mins(sec)} 分钟，中间有中断`, warn: true };
  if (kind === 'bad') return { text: `▲ 本机可回听 ${mins(sec)} 分钟（有 ${info?.bad.length ?? 1} 段读不出来）`, warn: true };
  const [quiet] = info ? quietSpans(info.levels, info.pauses) : [];
  if (quiet) return { text: `▲ ${clock(quiet[0])}–${clock(quiet[1])} 声音很小，点这里听一下`, warn: true, seek: quiet[0] };
  if (l.summary !== undefined && l.summary !== null) return null;
  if (l.uploadFailed) return { text: '录音上传未完成，请联系教务', warn: false };
  if (l.sharedWait) return { text: SHARED_WAIT, warn: false };
  if (l.pendingUpload) {
    const total = Math.ceil((l.audioSec ?? 0) / 60), got = Math.min(total, Math.floor((l.cloudSec ?? 0) / 60));
    const left = Math.ceil(Math.max(0, (l.audioSec ?? 0) - (l.cloudSec ?? 0)) / 60); // 和胶囊上的「最后 N 分钟」同一算法
    if (l.uploadIssue) return { text: total && left ? `已上传约 ${got}/${total} 分钟，正在自动补传` : '正在重试，等待云端确认录音', warn: true };
    if (!online) return { text: total ? `云端已收到 ${got}/${total} 分钟，请联网补传，先别合盖` : '请联网补传，先别合盖', warn: false };
    return { text: left ? `正在上传最后 ${left} 分钟，先别合盖` : '正在确认录音，先别合盖', warn: false };
  }
  if (l.status === 'empty') return l.phase === 'little' ? { text: '识别到的课堂内容较少，没有生成总结', warn: false } : { text: '云端还没收到，联网后自动补传', warn: false };
  if (l.status === 'processing') return { text: '正在整理课堂内容，总结好了会出现在上面', warn: false };
  return null;
}

export function mergeProgressHtml(status: Lesson['status'], busy: boolean, reason = '') {
  return !busy && status === 'failed'
    ? `<div class="hero"><div class="sub lead">合并反馈未完成</div><div class="sub">${reason ? esc(reason) + "。" : ""}请重新选课程再试一次。</div><div class="acts"><button class="ghost" data-act="merge-again">重新选课程</button></div></div>`
    : '<div class="hero"><div class="sub lead">正在合并课堂反馈…</div><div class="sub">完成后可在这里查看。</div></div>';
}
