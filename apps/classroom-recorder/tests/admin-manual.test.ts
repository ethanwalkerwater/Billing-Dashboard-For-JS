import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  buildAudioSignPayload,
  displayState,
  effectiveNeedsUploadCount,
  evaluateFileCheck,
  formatMB,
  friendlyApiError,
  MANUAL_ICON,
  MAX_UPLOAD_BYTES,
  originalLabel,
  renderBadge,
  renderListAction,
  renderPlayerCard,
  renderProgressCard,
  renderSrcTag,
  renderSyncFoot,
  renderTopAlert,
  renderWaitingCard,
  truncateFileNameKeepExt,
  waitingForUpload,
  type ActiveManualUpload,
  type Detail,
  type Row,
} from '../src/admin/manual';
import {
  backoffDelayMs,
  clearAllCheckpoints,
  clearCheckpoint,
  encodeTusMetadata,
  IncrementalSha256,
  isCheckpointCommitReady,
  ManualUploadEngine,
  matchesCheckpoint,
  readCheckpoint,
  validateTusUrl,
  writeCheckpoint,
  type UploadCheckpoint,
} from '../src/admin/upload';

const BASE_START = Date.parse('2026-12-29T14:00:00+08:00');
const BASE_END = Date.parse('2026-12-29T16:00:00+08:00');

function makeRow(over: Partial<Row> = {}): Row {
  return {
    _id: 'recEXAMPLE01',
    student: '甲同学',
    course: '雅思口语',
    kind: 'lesson',
    teacherName: '示例老师',
    startAt: BASE_START,
    endAt: BASE_END,
    audioSec: 5400,
    audioDeletedAt: null,
    stage: 'done',
    attempts: 0,
    promptVersion: 1,
    stats: { first: 0, last: 5400, learn: 4600, brk: 200, chat: 600, share: 0.85 },
    audioSource: 'app',
    audioVersion: 1,
    activeManualUpload: null,
    ...over,
  };
}

describe('displayState 状态机（契约 §2.2 全分支）', () => {
  it('1. 本页 uploading / retrying / committing 优先级最高', () => {
    const r = makeRow({ stage: 'unrecorded' });
    assert.deepEqual(
      displayState(r, { status: 'uploading', pct: 62, isReplace: false }),
      { key: 'local-uploading', text: '上传中 62%', cls: 'b-info', icon: 'spin' },
    );
    assert.equal(displayState(r, { status: 'retrying', pct: 40, isReplace: false }).text, '上传中 40%');
    assert.deepEqual(
      displayState(r, { status: 'committing', pct: 100, isReplace: false }),
      { key: 'local-committing', text: '正在确认…', cls: 'b-info', icon: 'spin' },
    );
  });

  it('2. 本页 queued -> 排队中', () => {
    const st = displayState(makeRow({ stage: 'unrecorded' }), { status: 'queued', pct: 0, isReplace: false });
    assert.deepEqual(st, { key: 'local-queued', text: '排队中', cls: 'b-plain', icon: 'clock' });
  });

  it('3 & 3b. 中断态（琥珀 + 暂停图标）vs 另一个页面上传中', () => {
    const r = makeRow({
      stage: 'unrecorded',
      activeManualUpload: { uploadId: 'mu_1', status: 'signing', uploadMode: 'tus', isReplace: false, updatedAt: BASE_END },
    });
    const interruptedSt = displayState(r, { status: 'interrupted', pct: 55, isReplace: false });
    const commitFailedSt = displayState(r, { status: 'commit-failed', pct: 100, isReplace: false });
    assert.deepEqual(
      interruptedSt,
      { key: 'interrupted', text: '已中断', cls: 'b-warn', icon: 'pause' },
    );
    assert.deepEqual(
      commitFailedSt,
      { key: 'commit-failed', text: '待确认', cls: 'b-warn', icon: 'upload' },
    );
    assert.notEqual(commitFailedSt.icon, interruptedSt.icon, 'Opus R3 P2-1: 待确认与已中断图标必须不同');
    const readyCp: UploadCheckpoint = {
      uploadId: 'mu_1',
      lessonId: r._id,
      objectKey: `${r._id}/manual-mu_1.m4a`,
      uploadMode: 'tus',
      fileName: 'a.m4a',
      sizeBytes: 1024,
      lastModified: 1,
      head64Hash: 'h',
      tusUrl: null,
      offset: 1024,
      phase: 'commit-failed',
      startedAt: BASE_END,
      heartbeatAt: 0,
      owner: 'o1',
    };
    assert.deepEqual(
      displayState(r, null, { otherTabUploading: false, checkpoint: readyCp }),
      { key: 'commit-failed', text: '待确认', cls: 'b-warn', icon: 'upload' },
    );
    const badgeCommit = renderBadge(r, null, { otherTabUploading: false, checkpoint: readyCp });
    const badgeInterrupted = renderBadge(r, null, { otherTabUploading: false });
    assert.ok(badgeCommit.includes(MANUAL_ICON.upload12), '待确认徽章应使用 upload12 向上箭头图标');
    assert.ok(!badgeCommit.includes(MANUAL_ICON.pause), '待确认徽章不得复用 pause 暂停图标');
    assert.ok(badgeInterrupted.includes(MANUAL_ICON.pause), '已中断徽章应使用 pause 暂停图标');
    assert.ok(!badgeInterrupted.includes(MANUAL_ICON.upload12), '已中断徽章不得使用 upload12 图标');
    assert.deepEqual(
      displayState(r, null, { otherTabUploading: false }),
      { key: 'interrupted', text: '已中断', cls: 'b-warn', icon: 'pause' },
    );
    assert.deepEqual(
      displayState(r, null, { otherTabUploading: true }),
      { key: 'other-tab-uploading', text: '上传中（另一个页面）', cls: 'b-info', icon: 'spin' },
    );
    // D2-P2-3 + Opus P1-8: owner 未就绪时不把 signing 误判成「已中断」，且用灰色 spin 区分排队中
    assert.deepEqual(
      displayState(r, null, { otherTabUploading: false, ownerReady: false }),
      { key: 'checking', text: '检查状态…', cls: 'b-plain', icon: 'spin' },
    );
    // Opus P1-4: unsure -> 琥珀 + 空心警示三角「等待核对」
    assert.deepEqual(
      displayState(makeRow({
        stage: 'unrecorded',
        activeManualUpload: { uploadId: 'mu_u', status: 'submitting', uploadMode: 'put', isReplace: false, updatedAt: BASE_END, unsure: true },
      })),
      { key: 'unsure', text: '等待核对', cls: 'b-warn', icon: 'tri-outline' },
    );
  });

  it('4 & 5 & 6. 在途处理中 / 总结中 / 失败（首次 vs 替换）', () => {
    const firstAsr = displayState(makeRow({
      stage: 'unrecorded',
      activeManualUpload: { uploadId: 'mu_2', status: 'transcribing', uploadMode: 'put', isReplace: false, updatedAt: BASE_END },
    }));
    assert.equal(firstAsr.text, '转写中');
    assert.equal(firstAsr.title, undefined);

    const replaceAsr = displayState(makeRow({
      stage: 'done',
      activeManualUpload: { uploadId: 'mu_3', status: 'uploaded', uploadMode: 'tus', isReplace: true, updatedAt: BASE_END },
    }));
    assert.equal(replaceAsr.text, '替换处理中');
    assert.equal(replaceAsr.title, '家长仍看原版');

    const replaceSum = displayState(makeRow({
      stage: 'done',
      activeManualUpload: { uploadId: 'mu_4', status: 'summarizing', uploadMode: 'tus', isReplace: true, updatedAt: BASE_END },
    }));
    assert.equal(replaceSum.text, '替换总结中');

    const firstSum = displayState(makeRow({
      stage: 'unrecorded',
      activeManualUpload: { uploadId: 'mu_5', status: 'summarizing', uploadMode: 'put', isReplace: false, updatedAt: BASE_END },
    }));
    assert.equal(firstSum.text, '总结中');

    const firstFail = displayState(makeRow({
      stage: 'unrecorded',
      activeManualUpload: { uploadId: 'mu_6', status: 'failed', uploadMode: 'put', isReplace: false, updatedAt: BASE_END },
    }));
    assert.deepEqual(firstFail, { key: 'manual-failed', text: '上传失败', cls: 'b-fail', icon: 'tri' });

    const repFail = displayState(makeRow({
      stage: 'done',
      activeManualUpload: { uploadId: 'mu_7', status: 'failed', uploadMode: 'tus', isReplace: true, updatedAt: BASE_END },
    }));
    assert.deepEqual(repFail, { key: 'manual-failed', text: '替换失败', cls: 'b-fail', icon: 'tri' });
  });

  it('7–14. 主表所有阶段状态', () => {
    assert.deepEqual(displayState(makeRow({ stage: 'unrecorded', audioSec: null })), {
      key: 'unrecorded', text: '未录音', cls: 'b-none', icon: 'ring',
    });

    const wait1 = makeRow({ stage: 'empty', audioSec: null, audioDeletedAt: null });
    assert.equal(waitingForUpload(wait1), true);
    assert.deepEqual(displayState(wait1), { key: 'waiting', text: '等待上传', cls: 'b-warn', icon: 'clock' });

    const wait2 = makeRow({ stage: 'recording', kind: 'lesson', endAt: BASE_END });
    assert.equal(displayState(wait2, null, { now: BASE_END + 31 * 60_000 }).key, 'waiting');
    assert.deepEqual(displayState(wait2, null, { now: BASE_END + 10 * 60_000 }), {
      key: 'recording', text: '录制中', cls: 'b-warn', icon: 'dot',
    });

    assert.deepEqual(displayState(makeRow({ stage: 'done' })), {
      key: 'done', text: '已完成', cls: 'b-done', icon: 'check',
    });
    assert.deepEqual(displayState(makeRow({ stage: 'empty', audioSec: 198 })), {
      key: 'empty', text: '未计入', cls: 'b-plain', icon: 'slash',
    });
    assert.deepEqual(displayState(makeRow({ stage: 'failed', attempts: 3 })), {
      key: 'failed', text: '失败', cls: 'b-fail', icon: 'tri',
    });
    assert.deepEqual(displayState(makeRow({ stage: 'failed', attempts: 1 })), {
      key: 'retrying', text: '重试中', cls: 'b-warn', icon: 'refresh',
    });
    assert.equal(displayState(makeRow({ stage: 'queued' })).text, '转写中');
    assert.equal(displayState(makeRow({ stage: 'transcribing' })).text, '转写中');
    assert.equal(displayState(makeRow({ stage: 'summarizing' })).text, '总结中');
  });
});

describe('evaluateFileCheck 文件前置校验与防错课提醒（契约 §2.4.5）', () => {
  const baseInput = {
    fileName: '甲同学_雅思口语.m4a',
    sizeBytes: 30 * 1024 * 1024,
    ext: 'm4a',
    clientDurationSec: 112 * 60,
    fileDateIso: '2026-12-29',
    sniffResult: { ok: true as const, container: 'mp4' as const },
    student: '甲同学',
    planMins: 120,
    startAt: BASE_START,
    endAt: BASE_END,
    stage: 'unrecorded' as const,
    isWaiting: false,
    isReplace: false,
    share: null,
    hasEditedSummary: false,
    mergedIntoCount: 0,
    uploadAsProxy: false,
    ownerName: '示例老师',
    myName: '某管理员',
  };

  it('正常文件无阻断、无预警', () => {
    const out = evaluateFileCheck(baseInput);
    assert.equal(out.blocked, false);
    assert.deepEqual(out.warnings, []);
    assert.equal(out.primaryLabel, '开始上传');
    assert.equal(out.modalTitle, '确认上传课程音频');
  });

  it('5 种阻断态全部拦截且文案准确', () => {
    const zero = evaluateFileCheck({ ...baseInput, sizeBytes: 0 });
    assert.equal(zero.blocked, true);
    assert.match(zero.blockMessage, /0 字节/);

    const mov = evaluateFileCheck({ ...baseInput, ext: 'mov', fileName: '录屏.mov' });
    assert.equal(mov.blocked, true);
    assert.match(mov.blockMessage, /\.mov/);

    const big = evaluateFileCheck({ ...baseInput, sizeBytes: MAX_UPLOAD_BYTES + 20 * 1024 * 1024 });
    assert.equal(big.blocked, true);
    assert.match(big.blockMessage, /语音备忘录.*压缩/);

    const tooLong = evaluateFileCheck({ ...baseInput, clientDurationSec: 6 * 3600 });
    assert.equal(tooLong.blocked, true);
    assert.match(tooLong.blockMessage, /5 小时上限/);

    const noAudio = evaluateFileCheck({
      ...baseInput,
      sniffResult: { ok: false, code: 'INVALID_CONTAINER', message: '这个文件里只有视频画面、没有找到音轨' },
    });
    assert.equal(noAudio.blocked, true);
    assert.match(noAudio.blockMessage, /没有找到音轨/);
  });

  it('时长与日期防错课提醒（10m / 60m / 200m 双提醒 / 日期不符 / 时长未知跳过）', () => {
    const short10 = evaluateFileCheck({ ...baseInput, clientDurationSec: 10 * 60 });
    assert.equal(short10.blocked, false);
    assert.equal(short10.warnings.length, 1);
    assert.match(short10.warnings[0], /不到排课的 15%/);

    const diff60 = evaluateFileCheck({ ...baseInput, clientDurationSec: 60 * 60 });
    assert.equal(diff60.warnings.length, 1);
    assert.match(diff60.warnings[0], /和排课（120 分钟）差得比较多/);

    // 200 分钟在 120 分钟课上同时触发 >40% 和 >3 小时两条提醒
    const long200 = evaluateFileCheck({ ...baseInput, clientDurationSec: 200 * 60 });
    assert.equal(long200.warnings.length, 2);
    assert.match(long200.warnings[0], /差得比较多/);
    assert.match(long200.warnings[1], /超过 3 小时/);

    const wrongDate = evaluateFileCheck({ ...baseInput, fileDateIso: '2026-12-28' });
    assert.equal(wrongDate.warnings.length, 1);
    assert.match(wrongDate.warnings[0], /2026-12-28.*2026-12-29/);

    const unknownDur = evaluateFileCheck({ ...baseInput, clientDurationSec: null });
    assert.deepEqual(unknownDur.warnings, []);
  });

  it('等待上传接管、替换高占比完整课、改过总结、合并反馈、代传', () => {
    const takeover = evaluateFileCheck({ ...baseInput, stage: 'recording', isWaiting: true });
    assert.equal(takeover.primaryLabel, '改用手机录音上传');
    assert.match(takeover.warnings[0], /电脑上的菁仕课堂还没传完这节课/);

    const rep = evaluateFileCheck({
      ...baseInput,
      stage: 'done',
      isReplace: true,
      share: 0.85,
      hasEditedSummary: true,
      mergedIntoCount: 1,
      uploadAsProxy: true,
    });
    assert.equal(rep.primaryLabel, '仍要替换');
    assert.match(rep.infoMessage, /当前录音已完整（学习占比 85%）/);
    assert.equal(rep.warnings.length, 3);
    assert.match(rep.warnings[0], /改过家长总结/);
    assert.match(rep.warnings[1], /合并反馈/);
    assert.match(rep.warnings[2], /代 示例老师 上传.*某管理员代传/);

    // P1-6: 未计入 / 失败课替换文案不误导家长链接显示原报告
    for (const st of ['empty', 'failed'] as const) {
      const nonDone = evaluateFileCheck({ ...baseInput, stage: st, isReplace: true, share: null });
      assert.equal(
        nonDone.infoMessage,
        '原录音保留 30 天，随时可以撤回。新录音处理好后会生成家长总结和学情报告，并飞书通知你。',
      );
      assert.doesNotMatch(nonDone.infoMessage, /家长链接.*原报告/);
    }
  });
});

describe('上传引擎纯函数：续传比对、退避序列、TUS 元数据、增量 SHA-256、计数修正', () => {
  it('matchesCheckpoint 比对 name + size + lastModified + head64Hash', () => {
    const cp = { fileName: 'lesson.m4a', sizeBytes: 12345, lastModified: 1700000000000, head64Hash: 'abc123' };
    assert.equal(matchesCheckpoint(cp, { name: 'lesson.m4a', size: 12345, lastModified: 1700000000000 }, 'abc123'), true);
    assert.equal(matchesCheckpoint(cp, { name: 'other.m4a', size: 12345, lastModified: 1700000000000 }, 'abc123'), false);
    assert.equal(matchesCheckpoint(cp, { name: 'lesson.m4a', size: 99999, lastModified: 1700000000000 }, 'abc123'), false);
    assert.equal(matchesCheckpoint(cp, { name: 'lesson.m4a', size: 12345, lastModified: 1700000000001 }, 'abc123'), false);
    assert.equal(matchesCheckpoint(cp, { name: 'lesson.m4a', size: 12345, lastModified: 1700000000000 }, 'def456'), false);
  });

  it('backoffDelayMs 2s / 5s / 10s ±20% 抖动', () => {
    assert.equal(backoffDelayMs(1, () => 0), 1600);
    assert.equal(backoffDelayMs(1, () => 0.5), 2000);
    assert.equal(backoffDelayMs(1, () => 1), 2400);
    assert.equal(backoffDelayMs(2, () => 0), 4000);
    assert.equal(backoffDelayMs(2, () => 0.5), 5000);
    assert.equal(backoffDelayMs(2, () => 1), 6000);
    assert.equal(backoffDelayMs(3, () => 0), 8000);
    assert.equal(backoffDelayMs(3, () => 0.5), 10000);
    assert.equal(backoffDelayMs(3, () => 1), 12000);
  });

  it('encodeTusMetadata UTF-8 与 base64 编码', () => {
    const encoded = encodeTusMetadata({ bucketName: 'audio', objectName: 'rec1/甲.m4a' });
    assert.equal(
      encoded,
      `bucketName ${Buffer.from('audio').toString('base64')},objectName ${Buffer.from('rec1/甲.m4a', 'utf8').toString('base64')}`,
    );
  });

  it('IncrementalSha256 与 node:crypto 一致', () => {
    for (const data of [new Uint8Array(0), new TextEncoder().encode('hello world'), new Uint8Array(200_000).map((_, i) => i & 0xff)]) {
      const h = new IncrementalSha256();
      h.update(data.subarray(0, 17));
      h.update(data.subarray(17, 1024));
      h.update(data.subarray(1024));
      const expected = createHash('sha256').update(data).digest('hex');
      assert.equal(h.digestHex(), expected);
    }
  });

  it('effectiveNeedsUploadCount 扣除本页正在传且保留中断任务计数', () => {
    const rows = [
      makeRow({ _id: 'rec1', stage: 'unrecorded' }),
      makeRow({ _id: 'rec2', stage: 'unrecorded' }),
      makeRow({ _id: 'rec3', stage: 'done' }),
    ];
    // 2 个未录音，1 个正在上传 -> 显示 1
    assert.equal(
      effectiveNeedsUploadCount(2, [{ lessonId: 'rec1', status: 'uploading', isReplace: false }], rows),
      1,
    );
    // 1 个上传中 + 1 个排队中 -> 显示 0
    assert.equal(
      effectiveNeedsUploadCount(2, [
        { lessonId: 'rec1', status: 'uploading', isReplace: false },
        { lessonId: 'rec2', status: 'queued', isReplace: false },
      ], rows),
      0,
    );
    // 上传中断 -> 不扣除，仍显示 2
    assert.equal(
      effectiveNeedsUploadCount(2, [{ lessonId: 'rec1', status: 'interrupted', isReplace: false }], rows),
      2,
    );
    // 替换任务中断且服务端尚未反映 -> 补计 +1，显示 3
    assert.equal(
      effectiveNeedsUploadCount(2, [{ lessonId: 'rec3', status: 'interrupted', isReplace: true }], rows),
      3,
    );
    // P2-14: 未计入（empty）课发起替换上传中（isReplace=true）应扣除 1
    const emptyRow = makeRow({ _id: 'recEmpty', stage: 'empty', audioSec: 198 });
    assert.equal(
      effectiveNeedsUploadCount(2, [{ lessonId: 'recEmpty', status: 'uploading', isReplace: true }], [emptyRow]),
      1,
    );
    // P2-14: 刚 commit 完成（status=done）但服务端行尚未刷新 -> 扣除 1；刷新为 transcribing 后不重复扣除
    assert.equal(
      effectiveNeedsUploadCount(2, [{ lessonId: 'rec1', status: 'done', isReplace: false }], rows),
      1,
    );
    const updatedRow = makeRow({
      _id: 'rec1',
      stage: 'unrecorded',
      activeManualUpload: { uploadId: 'mu_1', status: 'transcribing', uploadMode: 'put', isReplace: false, updatedAt: BASE_END },
    });
    assert.equal(
      effectiveNeedsUploadCount(1, [{ lessonId: 'rec1', status: 'done', isReplace: false }], [updatedRow]),
      1,
    );
  });

  it('friendlyApiError 返回契约人话', () => {
    assert.match(friendlyApiError({ name: 'Error', message: '', code: 'UPLOAD_BUSY', status: 409, body: { actorName: '某管理员' } }), /某管理员/);
    assert.match(friendlyApiError({ name: 'Error', message: '', code: 'ALREADY_PUBLISHED', status: 409 }), /撤回/);
    assert.match(friendlyApiError({ name: 'Error', message: '', code: 'EDIT_CONFLICT', status: 409 }), /刚被改过/);
  });

  it('Round 2 视觉与交互修复回归校验（暂停图标 / 动态原版文案 / 播放器信息条 / 降级条 / KB 单位 / 操作列去重 / 预览放弃替换）', () => {
    // P0-1: 暂停图标为两根实心圆角矩形，无外圈，间隙 >= 2px
    assert.match(MANUAL_ICON.pause, /viewBox="0 0 12 12"/);
    assert.doesNotMatch(MANUAL_ICON.pause, /<circle/);
    const rects = [...MANUAL_ICON.pause.matchAll(/x="([\d.]+)"[^>]*width="([\d.]+)"/g)];
    assert.equal(rects.length, 2);
    const gap = Number(rects[1][1]) - (Number(rects[0][1]) + Number(rects[0][2]));
    assert.ok(gap >= 2, `12px pause 间隙应 >= 2px，实际 ${gap}`);
    assert.match(MANUAL_ICON.pause14, /viewBox="0 0 14 14"/);
    assert.doesNotMatch(MANUAL_ICON.pause14, /<circle/);

    // P1-4: originalLabel 动态区分手动上传与菁仕课堂录音
    assert.equal(originalLabel({ audioSource: 'manual' }), '最初原版（手动上传）');
    assert.equal(originalLabel({ audioSource: 'app' }), '最初原版（菁仕课堂录音）');
    assert.equal(originalLabel(null), '最初原版（菁仕课堂录音）');

    // P1-5: 播放器信息条严格匹配实际保留槽位
    const detailBase: Detail = {
      ...makeRow({ audioSource: 'app', audioVersion: 2 }),
      activeManualUpload: null,
      mins: 60,
      fileName: '甲同学_雅思',
      audioUrl: '/mock-audio/a.mp3',
      reportUrl: null,
      recStart: BASE_START,
      audioExt: 'mp3',
      versions: {
        original: {
          slot: 'original',
          version: 1,
          savedAt: BASE_END,
          stage: 'done',
          audioSource: 'app',
          audioFileName: null,
          audioExt: 'mp3',
          audioSec: 3600,
          share: 0.8,
          uploadedByName: null,
          audioExpired: false,
          sameAsCurrent: false,
          sameAsOriginal: true,
        },
        previous: null,
        currentIsOriginal: false,
      },
    };
    const footAppNotOrig = renderPlayerCard(detailBase, {
      previewSlot: null,
      previewDoc: null,
      previewLoading: false,
      hasLockTask: true,
      hasFailedTask: false,
    });
    assert.doesNotMatch(footAppNotOrig, /已保留撤回前的版本/);
    assert.match(footAppNotOrig, /已保留最初原版（菁仕课堂录音）/);

    const footManualOrig = renderPlayerCard(
      {
        ...detailBase,
        audioSource: 'manual',
        uploadedByName: '示例老师',
        versions: {
          ...detailBase.versions!,
          original: { ...detailBase.versions!.original!, audioSource: 'manual' },
        },
      },
      { previewSlot: null, previewDoc: null, previewLoading: false, hasLockTask: false, hasFailedTask: false },
    );
    assert.match(footManualOrig, /最初原版（手动上传）/);

    // D2-P1-4: page == null 渲染明确降级提示条
    const footNull = renderSyncFoot(null, { isAllAdmin: false, syncing: false, cooldownSec: 0 });
    assert.match(footNull, /未录音列表暂不可用，请稍后刷新/);

    // P2-3: formatMB 不足 1 MB 显示 KB
    assert.equal(formatMB(0), '0 KB');
    assert.equal(formatMB(128 * 1024), '128 KB');
    assert.equal(formatMB(5 * 1024 * 1024), '5.0 MB');

    // P2-6: 操作列不重复 % 与 排队中
    const upAct = renderListAction(
      makeRow({ stage: 'unrecorded' }),
      { status: 'uploading', pct: 88, isReplace: false } as any,
      { otherTabUploading: false },
    );
    assert.match(upAct, /inline-bar/);
    assert.equal(upAct.replace(/<[^>]+>/g, '').trim(), '');
    const qAct = renderListAction(
      makeRow({ stage: 'unrecorded' }),
      { status: 'queued', pct: 0, isReplace: false } as any,
      { otherTabUploading: false },
    );
    assert.equal(qAct, '');

    // P2-10: 预览态且有替换处理中任务时提供「放弃替换」按钮
    const prevTop = renderTopAlert(
      {
        ...detailBase,
        activeManualUpload: {
          uploadId: 'mu_rep_1',
          status: 'transcribing',
          uploadMode: 'tus',
          isReplace: true,
          updatedAt: BASE_END,
          fileName: 'new.m4a',
          ext: 'm4a',
          sizeBytes: 30_000_000,
          clientDurationSec: 3600,
          audioSec: null,
          error: '',
          errorCode: null,
          attempts: 0,
          unsure: false,
          canResubmit: false,
          actorName: '示例老师',
          isProxy: false,
          createdAt: BASE_END,
          expiresAt: BASE_END + 86_400_000,
        },
      },
      { previewSlot: 'original', previewDoc: null, hasLockTask: true },
    );
    assert.match(prevTop, /id="abortReplaceBtn"/);
    assert.match(prevTop, /放弃替换/);
    assert.doesNotMatch(prevTop, /）（/, '预览横幅不应出现连续括号');
  });

  it('Round 3 核心回归：文件名保扩展名截断、跨学生名提醒、TUS URL 校验、unsure 琥珀无红字、色弱唯一图标', () => {
    // 1. 125 字符 .m4a 截断保留扩展名
    const longName = `${'a'.repeat(121)}.m4a`;
    const truncated = truncateFileNameKeepExt(longName, 120);
    assert.equal(truncated.length, 120);
    assert.ok(truncated.endsWith('.m4a'), `应保留 .m4a 扩展名，实际 ${truncated}`);

    // 2. XSS 文件名转义
    const xssName = '<script>alert(1)</script>.m4a';
    const xssCard = renderProgressCard(
      {
        ...makeRow({ stage: 'unrecorded' }),
        mins: 120,
        fileName: 'x',
        audioUrl: null,
        reportUrl: null,
        recStart: BASE_START,
        activeManualUpload: {
          uploadId: 'mu_xss',
          status: 'transcribing',
          uploadMode: 'put',
          isReplace: false,
          updatedAt: BASE_END,
          fileName: xssName,
          ext: 'm4a',
          sizeBytes: 102400,
          clientDurationSec: 600,
          audioSec: null,
          error: '',
          errorCode: null,
          attempts: 0,
          unsure: false,
          canResubmit: false,
          actorName: '示例老师',
          isProxy: false,
          createdAt: BASE_END,
          expiresAt: BASE_END + 86_400_000,
        },
      },
      undefined,
      { checkpoint: null, otherTabUploading: false, checkCooldownSec: 0, checkingProgress: false },
    );
    assert.doesNotMatch(xssCard, /<script>/);
    assert.match(xssCard, /&lt;script&gt;alert\(1\)&lt;\/script&gt;\.m4a/);

    // 3. 跨学生名防错课提醒
    const crossStudent = evaluateFileCheck({
      fileName: '甲同学_雅思口语.m4a',
      sizeBytes: 10 * 1024 * 1024,
      ext: 'm4a',
      clientDurationSec: 110 * 60,
      fileDateIso: '2026-12-29',
      sniffResult: { ok: true, container: 'mp4' },
      student: '辛同学',
      planMins: 120,
      startAt: BASE_START,
      endAt: BASE_END,
      stage: 'unrecorded',
      isWaiting: false,
      isReplace: false,
      share: null,
      hasEditedSummary: false,
      mergedIntoCount: 0,
      uploadAsProxy: false,
      ownerName: '示例老师',
      myName: '示例老师',
      otherStudentNames: ['甲同学', '乙同学'],
    });
    assert.ok(crossStudent.warnings.some((w) => w.includes('甲同学') && w.includes('辛同学')));

    // 4. STUDENT_CHANGED 人话错误
    assert.match(friendlyApiError({ name: 'Error', message: '', code: 'STUDENT_CHANGED', status: 409 }), /学生已变更/);

    // 5. TUS Location 可信来源校验
    const ep = 'https://storage.example.com/storage/v1/upload/resumable';
    assert.equal(
      validateTusUrl('/storage/v1/upload/resumable/sess_123', ep),
      'https://storage.example.com/storage/v1/upload/resumable/sess_123',
    );
    assert.equal(validateTusUrl('https://evil.example.com/storage/v1/upload/resumable/sess_123', ep), null);
    assert.equal(validateTusUrl('https://user:pass@storage.example.com/storage/v1/upload/resumable/sess_123', ep), null);
    assert.equal(validateTusUrl('/storage/v1/upload/resumable/sess_123?token=leak', ep), null);
    assert.equal(validateTusUrl('/storage/v1/other/sess_123', ep), null);
    assert.equal(validateTusUrl('http://remote.example.com/tus/1', 'http://remote.example.com/tus'), null);
    assert.equal(validateTusUrl('http://localhost:8080/mock-tus/s1', 'http://localhost:8080/mock-tus'), 'http://localhost:8080/mock-tus/s1');

    // 6. unsure 面板和进度卡：老师端合并为单框且无「收单」内部术语、琥珀无红字、不转圈、去掉 5-10 分钟；管理员端保留操作面板
    const unsureDetail: Detail = {
      ...makeRow({ stage: 'unrecorded' }),
      mins: 120,
      fileName: 'x',
      audioUrl: null,
      reportUrl: null,
      recStart: BASE_START,
      activeManualUpload: {
        uploadId: 'mu_unsure',
        status: 'submitting',
        uploadMode: 'put',
        isReplace: false,
        updatedAt: BASE_END,
        fileName: 'unsure.m4a',
        ext: 'm4a',
        sizeBytes: 2_000_000,
        clientDurationSec: 1800,
        audioSec: null,
        error: '',
        errorCode: null,
        attempts: 1,
        unsure: true,
        canResubmit: false,
        actorName: '示例老师',
        isProxy: false,
        createdAt: BASE_END,
        expiresAt: BASE_END + 86_400_000,
      },
    };
    const unsureTeacherAlert = renderTopAlert(unsureDetail, { previewSlot: null, previewDoc: null, hasLockTask: true });
    assert.equal(unsureTeacherAlert, '', 'Opus P2-R2: 老师视角不再重复渲染顶部 unsure 框');
    const unsureCard = renderProgressCard(unsureDetail, undefined, {
      checkpoint: null,
      otherTabUploading: false,
      checkCooldownSec: 0,
      checkingProgress: false,
    });
    assert.match(unsureCard, /class="keep-open"/);
    assert.match(unsureCard, /转写提交卡住了，正在等管理员核对.*你不用重新上传，处理好后会飞书通知你/);
    assert.doesNotMatch(unsureCard, /收单/);
    assert.doesNotMatch(unsureCard, /class="safe-close"/);
    assert.doesNotMatch(unsureCard, /5–10 分钟/);
    assert.doesNotMatch(unsureCard, /class="spin"/);

    const unsureAdminDetail: Detail = {
      ...unsureDetail,
      activeManualUpload: { ...unsureDetail.activeManualUpload!, canResubmit: true },
    };
    const unsureAdminAlert = renderTopAlert(unsureAdminDetail, { previewSlot: null, previewDoc: null, hasLockTask: true });
    assert.doesNotMatch(unsureAdminAlert, /class="err"/);
    assert.doesNotMatch(unsureAdminAlert, /收单/);
    assert.match(unsureAdminAlert, /alert-box warn/);
    assert.match(unsureAdminAlert, /manualResubmitBtn/);

    // 7. 等待上传文案去第三人称 & 去双句号；撤回原版列表标签改「有历史版本」
    const waitHtml = renderWaitingCard(
      { ...unsureDetail, error: '还在等待录音。', capabilities: { canUpload: false, canReplace: false, canRollback: false, canRemove: false, uploadAsProxy: false, ownerName: '示例老师', reason: '' } },
      { isAdminView: false },
    );
    assert.doesNotMatch(waitHtml, /请让老师/);
    assert.doesNotMatch(waitHtml, /。。/);
    assert.match(renderSrcTag(makeRow({ audioSource: 'app', replaced: true })), /有历史版本/);

    // 8. 失败行（attempts>=3）补上传音频按钮；commit-failed 列表显示「重试确认」；无内存 file 有断点显示「重选文件续传」
    const now = BASE_END + 60_000;
    const failedAct = renderListAction(makeRow({ stage: 'failed', attempts: 3 }), undefined, { otherTabUploading: false, now });
    assert.match(failedAct, /上传音频/);
    const signingRow = makeRow({
      stage: 'unrecorded',
      activeManualUpload: { uploadId: 'mu_cf', status: 'signing', uploadMode: 'put', isReplace: false, updatedAt: BASE_END },
    });
    const commitCp: UploadCheckpoint = {
      uploadId: 'mu_cf',
      lessonId: signingRow._id,
      objectKey: 'rec/a.m4a',
      uploadMode: 'put',
      fileName: 'a.m4a',
      sizeBytes: 1024,
      lastModified: 1,
      head64Hash: 'abc',
      tusUrl: null,
      offset: 1024,
      phase: 'commit-failed',
      startedAt: BASE_END,
      heartbeatAt: 0,
      owner: 'owner1',
    };
    assert.equal(isCheckpointCommitReady(commitCp), true);
    assert.match(
      renderListAction(signingRow, undefined, { otherTabUploading: false, checkpoint: commitCp, now }),
      /重试确认/,
    );
    const tusSigningRow = makeRow({
      stage: 'unrecorded',
      activeManualUpload: { uploadId: 'mu_tus', status: 'signing', uploadMode: 'tus', isReplace: false, updatedAt: BASE_END },
    });
    const tusCp: UploadCheckpoint = { ...commitCp, uploadId: 'mu_tus', uploadMode: 'tus', offset: 512, phase: 'uploading' };
    assert.match(
      renderListAction(tusSigningRow, undefined, { otherTabUploading: false, checkpoint: tusCp, now }),
      /重选文件续传/,
    );
  });
});

// ---------- ManualUploadEngine 全协议边界与恢复链单测 ----------

function installMockEnv(xhrHandler: (req: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Blob | null;
  fireProgress: (loaded: number, total: number) => void;
}) => Promise<{ status: number; headers?: Record<string, any>; bodyText?: string }> | { status: number; headers?: Record<string, any>; bodyText?: string }) {
  const storage = new Map<string, string>();
  const mockLs = {
    get length() { return storage.size; },
    key: (i: number) => [...storage.keys()][i] ?? null,
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  class MockXHR {
    method = '';
    url = '';
    reqHeaders: Record<string, string> = {};
    status = 0;
    responseText = '';
    resHeaders: Record<string, string> = {};
    upload: { onprogress: ((ev: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    aborted = false;
    open(m: string, u: string) { this.method = m; this.url = u; }
    setRequestHeader(k: string, v: string) { this.reqHeaders[k.toLowerCase()] = v; }
    getAllResponseHeaders() {
      return Object.entries(this.resHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    }
    abort() {
      this.aborted = true;
      this.onabort?.();
    }
    send(body: Blob | null) {
      Promise.resolve().then(async () => {
        if (this.aborted) return;
        try {
          const out = await xhrHandler({
            method: this.method,
            url: this.url,
            headers: { ...this.reqHeaders },
            body,
            fireProgress: (loaded, total) => {
              this.upload.onprogress?.({ lengthComputable: true, loaded, total });
            },
          });
          if (this.aborted) return;
          this.status = out.status;
          this.resHeaders = out.headers ?? {};
          this.responseText = out.bodyText ?? '';
          this.onload?.();
        } catch {
          if (!this.aborted) this.onerror?.();
        }
      });
    }
  }
  const prevLs = (globalThis as any).localStorage;
  const prevXhr = (globalThis as any).XMLHttpRequest;
  (globalThis as any).localStorage = mockLs;
  (globalThis as any).XMLHttpRequest = MockXHR;
  clearAllCheckpoints();
  return {
    storage,
    restore() {
      clearAllCheckpoints();
      (globalThis as any).localStorage = prevLs;
      (globalThis as any).XMLHttpRequest = prevXhr;
    },
  };
}

function makeFakeFile(name: string, bytes: Uint8Array, lastModified = 1700000000000): File {
  const blob = new Blob([bytes as unknown as BlobPart]);
  return Object.assign(blob, { name, lastModified }) as unknown as File;
}

function makeActiveUpload(uploadId: string, uploadMode: 'put' | 'tus' | 'parts' = 'put'): ActiveManualUpload {
  return {
    uploadId,
    status: 'transcribing',
    uploadMode,
    isReplace: false,
    updatedAt: Date.now(),
    fileName: 'test.m4a',
    ext: 'm4a',
    sizeBytes: 1024,
    clientDurationSec: 600,
    audioSec: null,
    error: '',
    errorCode: null,
    attempts: 0,
    unsure: false,
    canResubmit: false,
    actorName: '示例老师',
    isProxy: false,
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('ManualUploadEngine 恢复链与协议边界单测（Grok P0-1 / P1-5 / P1-6 + Astra P1-1~5 + Opus P0-1 / P1-1）', () => {
  it('1. PUT 成功后 commit 502 -> commit-failed 跨刷新持久化 -> retryCommit 直接提交且不再 PUT', async () => {
    let putCalls = 0;
    let commitCalls = 0;
    const env = installMockEnv(async (req) => {
      if (req.method === 'PUT') { putCalls++; return { status: 200 }; }
      return { status: 404 };
    });
    try {
      const api = async (path: string): Promise<any> => {
        if (path.endsWith('/audio-commit')) {
          commitCalls++;
          if (commitCalls === 1) throw Object.assign(new Error('502'), { status: 502 });
          return { upload: makeActiveUpload('mu_put_1', 'put') };
        }
        throw new Error(`unexpected ${path}`);
      };
      const eng1 = new ManualUploadEngine({ api, getToken: () => 'tok_1', backoffBaseMs: [10, 10, 10] });
      const file = makeFakeFile('a.m4a', new Uint8Array(2048).fill(7));
      await eng1.start({
        lessonId: 'recPUT1',
        student: '甲同学',
        course: '口语',
        file,
        ext: 'm4a',
        head64Hash: 'h1',
        isReplace: false,
        sign: {
          uploadId: 'mu_put_1',
          objectKey: 'recPUT1/manual-mu_put_1.m4a',
          uploadMode: 'put',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          putUrl: 'https://storage.example.com/put/1',
          putExpiresAt: Date.now() + 600_000,
          upload: makeActiveUpload('mu_put_1', 'put'),
        },
      });
      await waitUntil(() => eng1.getJob('recPUT1')?.status === 'commit-failed');
      assert.equal(putCalls, 1);
      const owner = await eng1.ensureOwner();
      const cp = readCheckpoint('recPUT1', owner);
      assert.equal(cp?.phase, 'commit-failed');
      assert.equal(isCheckpointCommitReady(cp), true);

      // 模拟刷新：全新引擎实例，内存无 job 无 File，直接 retryCommit
      let committed = false;
      const eng2 = new ManualUploadEngine({
        api,
        getToken: () => 'tok_1',
        onCommitted: () => { committed = true; },
      });
      await eng2.retryCommit('recPUT1');
      assert.equal(committed, true);
      assert.equal(putCalls, 1, '重试确认绝不得重发 PUT');
      assert.equal(commitCalls, 2);
      assert.equal(readCheckpoint('recPUT1', owner), null, 'commit 成功后清理断点');
    } finally {
      env.restore();
    }
  });

  it('2. 对象已存在（put-renew 返回 alreadyUploaded:true）-> 直接转 commit 不发 PUT', async () => {
    let putCalls = 0;
    let commitCalls = 0;
    const env = installMockEnv(async () => { putCalls++; return { status: 409, bodyText: 'STORAGE_KEY_ALREADY_EXISTS' }; });
    try {
      const api = async (path: string): Promise<any> => {
        if (path.endsWith('/audio-part-sign')) return { alreadyUploaded: true };
        if (path.endsWith('/audio-commit')) {
          commitCalls++;
          return { upload: makeActiveUpload('mu_exists', 'put') };
        }
        throw new Error(`unexpected ${path}`);
      };
      const eng = new ManualUploadEngine({ api, getToken: () => 'tok_2', backoffBaseMs: [10, 10, 10] });
      const file = makeFakeFile('a.m4a', new Uint8Array(1024).fill(1));
      await eng.start({
        lessonId: 'recEX1',
        student: '乙同学',
        course: '阅读',
        file,
        ext: 'm4a',
        head64Hash: 'h2',
        isReplace: false,
        sign: {
          uploadId: 'mu_exists',
          objectKey: 'recEX1/manual-mu_exists.m4a',
          uploadMode: 'put',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          putUrl: undefined, // 迫使调用 put-renew
          upload: makeActiveUpload('mu_exists', 'put'),
        },
      });
      await waitUntil(() => eng.getJob('recEX1')?.status === 'done');
      assert.equal(putCalls, 0);
      assert.equal(commitCalls, 1);
    } finally {
      env.restore();
    }
  });

  it('3. commit 遇 409 UPLOAD_BUSY 保留 job 和 checkpoint（commit-failed）不清空', async () => {
    let commitCalls = 0;
    const env = installMockEnv(async () => ({ status: 200 }));
    try {
      const api = async (path: string): Promise<any> => {
        if (path.endsWith('/audio-commit')) {
          commitCalls++;
          if (commitCalls === 1) throw Object.assign(new Error('busy'), { status: 409, code: 'UPLOAD_BUSY' });
          return { upload: makeActiveUpload('mu_busy', 'put') };
        }
        throw new Error(`unexpected ${path}`);
      };
      const eng = new ManualUploadEngine({ api, getToken: () => 'tok_3', backoffBaseMs: [10, 10, 10] });
      const file = makeFakeFile('a.m4a', new Uint8Array(1024).fill(2));
      await eng.start({
        lessonId: 'recBUSY',
        student: '丙同学',
        course: '写作',
        file,
        ext: 'm4a',
        head64Hash: 'h3',
        isReplace: false,
        sign: {
          uploadId: 'mu_busy',
          objectKey: 'recBUSY/manual-mu_busy.m4a',
          uploadMode: 'put',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          putUrl: 'https://storage.example.com/put/busy',
          putExpiresAt: Date.now() + 600_000,
          upload: makeActiveUpload('mu_busy', 'put'),
        },
      });
      await waitUntil(() => eng.getJob('recBUSY')?.status === 'commit-failed');
      const owner = await eng.ensureOwner();
      assert.ok(readCheckpoint('recBUSY', owner), 'UPLOAD_BUSY 不得删除 checkpoint');
      await eng.retryCommit('recBUSY');
      assert.equal(eng.getJob('recBUSY')?.status, 'done');
    } finally {
      env.restore();
    }
  });

  it('4. TUS 409 无进展最多 3 次转 interrupted；401 续签成功；423 重试成功；410 清旧 URL 重建成功；跨源 Location 拦截', async () => {
    // 4a. TUS 409 无进展有界终止
    {
      let patchCalls = 0;
      const env = installMockEnv(async (req) => {
        if (req.method === 'POST') return { status: 201, headers: { location: 'https://storage.example.com/tus/s409' } };
        if (req.method === 'PATCH') { patchCalls++; return { status: 409 }; }
        if (req.method === 'HEAD') return { status: 200, headers: { 'upload-offset': '0' } };
        return { status: 404 };
      });
      try {
        const eng = new ManualUploadEngine({ api: async (): Promise<any> => ({}), getToken: () => 'tok_4a', backoffBaseMs: [5, 5, 5] });
        await eng.start({
          lessonId: 'recT409',
          student: '甲',
          course: '课',
          file: makeFakeFile('big.m4a', new Uint8Array(1024)),
          ext: 'm4a',
          head64Hash: 'h',
          isReplace: false,
          sign: {
            uploadId: 'mu_409',
            objectKey: 'recT409/manual-mu_409.m4a',
            uploadMode: 'tus',
            baseVersion: 0,
            expiresAt: Date.now() + 600_000,
            tus: { endpoint: 'https://storage.example.com/tus', headers: { 'x-sig': 's1' }, metadata: {}, chunkSize: 512, tokenExpiresAt: Date.now() + 600_000 },
            upload: makeActiveUpload('mu_409', 'tus'),
          },
        });
        await waitUntil(() => eng.getJob('recT409')?.status === 'interrupted');
        assert.equal(patchCalls, 3, '409 无进展最多 3 次即退出，绝不死循环');
      } finally {
        env.restore();
      }
    }

    // 4b. TUS 401 续签 + 423 重试 + 410 重建会话
    {
      let renewCalls = 0;
      let patchAttempt = 0;
      let createdSessions = 0;
      let serverOffset = 0;
      const env = installMockEnv(async (req) => {
        if (req.method === 'POST') {
          createdSessions++;
          serverOffset = 0;
          return { status: 201, headers: { location: `https://storage.example.com/tus/s_${createdSessions}` } };
        }
        if (req.method === 'HEAD') {
          if (req.url.endsWith('/s_1') && patchAttempt >= 3) return { status: 410 };
          return { status: 200, headers: { 'upload-offset': String(serverOffset) } };
        }
        if (req.method === 'PATCH') {
          patchAttempt++;
          if (patchAttempt === 1) return { status: 401 }; // 触发 tus-renew
          if (patchAttempt === 2) {
            assert.equal(req.headers['x-sig'], 'renewed-sig', '401 续签后应使用新凭证');
            return { status: 423 }; // 触发退避重试
          }
          if (patchAttempt === 3 && req.url.endsWith('/s_1')) {
            return { status: 410 }; // 触发清旧 tusUrl 并重建 s_2
          }
          serverOffset += req.body?.size ?? 0;
          return { status: 204, headers: { 'upload-offset': String(serverOffset) } };
        }
        return { status: 404 };
      });
      try {
        const api = async (path: string): Promise<any> => {
          if (path.endsWith('/audio-part-sign')) {
            renewCalls++;
            return { tus: { headers: { 'x-sig': 'renewed-sig' }, tokenExpiresAt: Date.now() + 600_000 } };
          }
          if (path.endsWith('/audio-commit')) return { upload: makeActiveUpload('mu_tus_ok', 'tus') };
          throw new Error(`unexpected ${path}`);
        };
        const eng = new ManualUploadEngine({ api, getToken: () => 'tok_4b', backoffBaseMs: [5, 5, 5] });
        await eng.start({
          lessonId: 'recTOK',
          student: '甲',
          course: '课',
          file: makeFakeFile('big.m4a', new Uint8Array(1024)),
          ext: 'm4a',
          head64Hash: 'h',
          isReplace: false,
          sign: {
            uploadId: 'mu_tus_ok',
            objectKey: 'recTOK/manual-mu_tus_ok.m4a',
            uploadMode: 'tus',
            baseVersion: 0,
            expiresAt: Date.now() + 600_000,
            tus: { endpoint: 'https://storage.example.com/tus', headers: { 'x-sig': 'init' }, metadata: {}, chunkSize: 512, tokenExpiresAt: Date.now() + 600_000 },
            upload: makeActiveUpload('mu_tus_ok', 'tus'),
          },
        });
        await waitUntil(() => eng.getJob('recTOK')?.status === 'done');
        assert.ok(renewCalls >= 1, '应触发 401 续签');
        assert.equal(createdSessions, 2, '410 后应清空旧 URL 并重建第 2 个会话');
      } finally {
        env.restore();
      }
    }

    // 4c. 跨源 Location 拦截
    {
      const env = installMockEnv(async (req) => {
        if (req.method === 'POST') return { status: 201, headers: { location: 'https://evil.attacker.com/tus/hijack' } };
        throw new Error(`should never contact ${req.url}`);
      });
      try {
        const eng = new ManualUploadEngine({ api: async (): Promise<any> => ({}), getToken: () => 'tok_4c', backoffBaseMs: [5, 5, 5] });
        await eng.start({
          lessonId: 'recEVIL',
          student: '甲',
          course: '课',
          file: makeFakeFile('big.m4a', new Uint8Array(1024)),
          ext: 'm4a',
          head64Hash: 'h',
          isReplace: false,
          sign: {
            uploadId: 'mu_evil',
            objectKey: 'recEVIL/manual-mu_evil.m4a',
            uploadMode: 'tus',
            baseVersion: 0,
            expiresAt: Date.now() + 600_000,
            tus: { endpoint: 'https://storage.example.com/tus', headers: { 'x-sig': 's' }, metadata: {}, chunkSize: 512, tokenExpiresAt: Date.now() + 600_000 },
            upload: makeActiveUpload('mu_evil', 'tus'),
          },
        });
        await waitUntil(() => eng.getJob('recEVIL')?.status === 'interrupted');
        assert.equal(eng.getJob('recEVIL')?.tusUrl, null, '跨源 Location 不得写入 tusUrl');
      } finally {
        env.restore();
      }
    }
  });

  it('5. parts 客户端引擎续传（completedParts=1 + 第 2 片 alreadyUploaded + 第 3 片 PUT）+ partsSha256 提交', async () => {
    const raw = new Uint8Array(2500).map((_, i) => (i * 31) & 0xff);
    const expectedSha = createHash('sha256').update(raw).digest('hex');
    const uploadedParts: number[] = [];
    let commitPayload: any = null;
    const env = installMockEnv(async (req) => {
      if (req.method === 'PUT') {
        const m = req.url.match(/part=(\d+)/);
        if (m) uploadedParts.push(Number(m[1]));
        return { status: 200 };
      }
      return { status: 404 };
    });
    try {
      const api = async (path: string, init?: RequestInit): Promise<any> => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (path.endsWith('/audio-part-sign')) {
          if (body.part === 2) return { alreadyUploaded: true };
          return { partUrl: `https://storage.example.com/part?part=${body.part}` };
        }
        if (path.endsWith('/audio-commit')) {
          commitPayload = body;
          return { upload: makeActiveUpload('mu_parts', 'parts') };
        }
        throw new Error(`unexpected ${path}`);
      };
      const eng = new ManualUploadEngine({ api, getToken: () => 'tok_5', backoffBaseMs: [5, 5, 5] });
      const owner = await eng.ensureOwner();
      const file = makeFakeFile('parts.m4a', raw);
      const cp: UploadCheckpoint = {
        uploadId: 'mu_parts',
        lessonId: 'recPARTS',
        objectKey: 'recPARTS/manual-mu_parts.m4a',
        uploadMode: 'parts',
        fileName: 'parts.m4a',
        sizeBytes: raw.length,
        lastModified: file.lastModified,
        head64Hash: 'hp',
        tusUrl: null,
        offset: 1000,
        phase: 'uploading',
        startedAt: Date.now(),
        heartbeatAt: 0,
        owner,
        completedParts: 1,
        partSize: 1000,
        partCount: 3,
      };
      writeCheckpoint('recPARTS', cp);
      await eng.resumeFromCheckpoint({
        lessonId: 'recPARTS',
        student: '丁同学',
        course: '数学',
        file,
        ext: 'm4a',
        head64Hash: 'hp',
        checkpoint: cp,
        isReplace: false,
      });
      await waitUntil(() => eng.getJob('recPARTS')?.status === 'done');
      assert.deepEqual(uploadedParts, [3], '第 1 片已断点跳过、第 2 片 alreadyUploaded 跳过，只 PUT 第 3 片');
      assert.equal(commitPayload.parts, 3);
      assert.equal(commitPayload.sha256, expectedSha);
    } finally {
      env.restore();
    }
  });

  it('6. 取消先确认后端成功再清断点并尽力 DELETE TUS + 切视角仍固定 x-view-as + 退出保留断点 + 高频 progress 节流不触发 onChange', async () => {
    const deleteUrls: string[] = [];
    const seenViewAs: Array<{ path: string; viewAs: string | undefined }> = [];
    let currentGlobalViewAs = 'ou_teacherA';
    let cancelShouldFail = true;
    const env = installMockEnv(async (req) => {
      if (req.method === 'DELETE') { deleteUrls.push(req.url); return { status: 204 }; }
      if (req.method === 'PUT') {
        for (let i = 1; i <= 30; i++) req.fireProgress(i * 32, 1024);
        await new Promise((r) => setTimeout(r, 40));
        return { status: 200 };
      }
      return { status: 200 };
    });
    try {
      const api = async (path: string, init?: RequestInit): Promise<any> => {
        const h = (init?.headers as Record<string, string>) || {};
        seenViewAs.push({ path, viewAs: h['x-view-as'] });
        if (path.endsWith('/audio-cancel')) {
          if (cancelShouldFail) throw Object.assign(new Error('500'), { status: 500 });
          return { ok: true };
        }
        if (path.endsWith('/audio-commit')) {
          return { upload: makeActiveUpload('mu_view', 'put') };
        }
        return {};
      };
      let changeCountDuringUpload = 0;
      let progressCount = 0;
      const eng = new ManualUploadEngine({
        api,
        getToken: () => 'tok_6',
        getViewAs: () => currentGlobalViewAs,
        backoffBaseMs: [5, 5, 5],
      });
      eng.onChange(() => { changeCountDuringUpload++; });
      eng.onProgress(() => { progressCount++; });

      const file = makeFakeFile('v.m4a', new Uint8Array(1024));
      await eng.start({
        lessonId: 'recVIEW',
        student: '戊',
        course: '物理',
        file,
        ext: 'm4a',
        head64Hash: 'hv',
        isReplace: false,
        sign: {
          uploadId: 'mu_view',
          objectKey: 'recVIEW/manual-mu_view.m4a',
          uploadMode: 'put',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          putUrl: 'https://storage.example.com/put/v',
          putExpiresAt: Date.now() + 600_000,
          upload: makeActiveUpload('mu_view', 'put'),
        },
      });
      // 中途切换全局视角到 teacherB
      currentGlobalViewAs = 'ou_teacherB';
      await waitUntil(() => eng.getJob('recVIEW')?.status === 'done');
      const commitHeader = seenViewAs.find((x) => x.path.endsWith('/audio-commit'));
      assert.equal(commitHeader?.viewAs, 'ou_teacherA', '切视角后 commit 仍携带发起任务时固定的 x-view-as');
      assert.ok(progressCount <= 5, `30 次高频 progress 应被节流合并，实际 ${progressCount}`);
      assert.ok(changeCountDuringUpload <= 5, `高频 progress 不得触发大量 onChange，实际 ${changeCountDuringUpload}`);

      // 测试 cancel 先确认后端 + 尽力 DELETE TUS + onLogout 保留断点
      const owner = await eng.ensureOwner();
      writeCheckpoint('recCAN', {
        uploadId: 'mu_can',
        lessonId: 'recCAN',
        objectKey: 'recCAN/manual-mu_can.m4a',
        uploadMode: 'tus',
        fileName: 'c.m4a',
        sizeBytes: 2048,
        lastModified: 1,
        head64Hash: 'hc',
        tusUrl: 'https://storage.example.com/tus/s_del',
        tusEndpoint: 'https://storage.example.com/tus',
        offset: 512,
        phase: 'uploading',
        startedAt: Date.now(),
        heartbeatAt: 0,
        owner,
        viewAs: 'ou_teacherA',
      });
      await assert.rejects(() => eng.cancel('recCAN', 'mu_can'));
      assert.ok(readCheckpoint('recCAN', owner), '后端 cancel 失败时绝不清除本机 checkpoint');

      cancelShouldFail = false;
      await eng.cancel('recCAN', 'mu_can');
      assert.equal(readCheckpoint('recCAN', owner), null, '后端 cancel 成功后清除 checkpoint');
      assert.equal(seenViewAs.at(-1)?.viewAs, 'ou_teacherA', 'cancel 也使用任务固定视角');

      // onLogout 保留断点不清空
      writeCheckpoint('recLOGOUT', {
        uploadId: 'mu_lo',
        lessonId: 'recLOGOUT',
        objectKey: 'recLOGOUT/manual-mu_lo.m4a',
        uploadMode: 'tus',
        fileName: 'lo.m4a',
        sizeBytes: 2048,
        lastModified: 1,
        head64Hash: 'hlo',
        tusUrl: null,
        offset: 1024,
        phase: 'uploading',
        startedAt: Date.now(),
        heartbeatAt: Date.now(),
        owner,
      });
      eng.onLogout();
      assert.ok(readCheckpoint('recLOGOUT', owner), 'onLogout 不得清空 checkpoint');
      assert.deepEqual(deleteUrls, []); // 无内存 tusHeaders 时不发无效 DELETE
    } finally {
      env.restore();
    }
  });
});

describe('Astra R2 & Opus R2 前端诊断回归（异常 2xx / UPLOAD_INCOMPLETE / 取消防迟到 / TUS 换端点 / 断点强校验 / 日期提醒 / 身份摘要）', () => {
  it('7. TUS PATCH 返回 204 + Upload-Offset: 0（异常偏移）绝不推进到 sizeBytes，触发 HEAD 与有界重试后转 interrupted', async () => {
    let patchCalls = 0;
    let headCalls = 0;
    let commitCalls = 0;
    const env = installMockEnv(async (req) => {
      if (req.method === 'POST') return { status: 201, headers: { location: 'https://storage.example.com/tus/s_bad2xx' } };
      if (req.method === 'PATCH') {
        patchCalls++;
        // 模拟网关异常返回 204 + Upload-Offset: 0（未推进）
        return { status: 204, headers: { 'upload-offset': '0' } };
      }
      if (req.method === 'HEAD') {
        headCalls++;
        return { status: 200, headers: { 'upload-offset': '0' } };
      }
      return { status: 404 };
    });
    try {
      const api = async (path: string): Promise<any> => {
        if (path.endsWith('/audio-commit')) {
          commitCalls++;
          return { upload: makeActiveUpload('mu_bad2xx', 'tus') };
        }
        return {};
      };
      const eng = new ManualUploadEngine({ api, getToken: () => 'tok_r3_1', backoffBaseMs: [5, 5, 5] });
      await eng.start({
        lessonId: 'recBAD2XX',
        student: '甲',
        course: '课',
        file: makeFakeFile('bad.m4a', new Uint8Array(1024)),
        ext: 'm4a',
        head64Hash: 'hb',
        isReplace: false,
        sign: {
          uploadId: 'mu_bad2xx',
          objectKey: 'recBAD2XX/manual-mu_bad2xx.m4a',
          uploadMode: 'tus',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          tus: {
            endpoint: 'https://storage.example.com/tus',
            headers: { 'x-sig': 's1' },
            metadata: {},
            chunkSize: 512,
            tokenExpiresAt: Date.now() + 600_000,
          },
          upload: makeActiveUpload('mu_bad2xx', 'tus'),
        },
      });
      await waitUntil(() => eng.getJob('recBAD2XX')?.status === 'interrupted');
      assert.equal(commitCalls, 0, '异常 2xx 绝不得伪造传完并调用 audio-commit');
      assert.equal(eng.getJob('recBAD2XX')?.confirmedOffset, 0, 'confirmedOffset 绝不得伪造推进到 sizeBytes');
      assert.ok(headCalls >= 3, `异常 2xx 必须触发 HEAD 核对，实际 headCalls=${headCalls}`);
      assert.equal(patchCalls, 3, `有界退避重试 3 次即终止，实际 patchCalls=${patchCalls}`);
      const owner = await eng.ensureOwner();
      const cp = readCheckpoint('recBAD2XX', owner);
      assert.equal(cp?.phase, 'uploading', '异常 2xx 中断后断点 phase 必须为 uploading');
      assert.equal(isCheckpointCommitReady(cp), false);
    } finally {
      env.restore();
    }
  });

  it('8. 刷新后 retryCommit 遇 409 UPLOAD_INCOMPLETE 撤销 commit-failed 降级回 uploading，临时 502 允许二次点击重试', async () => {
    const env = installMockEnv(async () => ({ status: 200 }));
    try {
      // 8a. 409 UPLOAD_INCOMPLETE 降级回 uploading（TUS + PUT + parts 均撤销 commit-failed）
      let commitCalls = 0;
      const engInc = new ManualUploadEngine({
        api: async (path: string): Promise<any> => {
          if (path.endsWith('/audio-commit')) {
            commitCalls++;
            throw Object.assign(new Error('缺字节'), { status: 409, code: 'UPLOAD_INCOMPLETE', body: { actualBytes: 512 } });
          }
          throw new Error(`unexpected ${path}`);
        },
        getToken: () => 'tok_r3_inc',
      });
      const owner = await engInc.ensureOwner();
      writeCheckpoint('recINC_TUS', {
        uploadId: 'mu_inc_tus',
        lessonId: 'recINC_TUS',
        objectKey: 'recINC_TUS/manual-mu_inc_tus.m4a',
        uploadMode: 'tus',
        fileName: 'a.m4a',
        sizeBytes: 1024,
        lastModified: 1,
        head64Hash: 'h',
        tusUrl: 'https://storage.example.com/tus/s1',
        tusEndpoint: 'https://storage.example.com/tus',
        offset: 1024,
        phase: 'commit-failed',
        startedAt: Date.now(),
        heartbeatAt: 0,
        owner,
      });
      await engInc.retryCommit('recINC_TUS');
      assert.equal(commitCalls, 1);
      assert.equal(engInc.getJob('recINC_TUS'), undefined, '刷新后无内存 File 的任务遇 UPLOAD_INCOMPLETE 应移除内存占位，避免吞掉二次操作');
      const cpAfter = readCheckpoint('recINC_TUS', owner);
      assert.equal(cpAfter?.phase, 'uploading', 'UPLOAD_INCOMPLETE 必须撤销 commit-failed 降级回 uploading');
      assert.equal(cpAfter?.offset, 512, 'TUS 应回退到服务端实际字节（< sizeBytes）');
      assert.equal(isCheckpointCommitReady(cpAfter), false, '降级后不再被判为 commit-ready');

      // 8b. 502 临时失败保留 commit-failed，二次点击 retryCommit 绝不被吞掉并成功提交
      let tempCommitCalls = 0;
      let committed = false;
      const engTemp = new ManualUploadEngine({
        api: async (path: string): Promise<any> => {
          if (path.endsWith('/audio-commit')) {
            tempCommitCalls++;
            if (tempCommitCalls === 1) throw Object.assign(new Error('502'), { status: 502 });
            return { upload: makeActiveUpload('mu_temp', 'put') };
          }
          throw new Error(`unexpected ${path}`);
        },
        getToken: () => 'tok_r3_inc',
        onCommitted: () => { committed = true; },
      });
      writeCheckpoint('recTEMP', {
        uploadId: 'mu_temp',
        lessonId: 'recTEMP',
        objectKey: 'recTEMP/manual-mu_temp.m4a',
        uploadMode: 'put',
        fileName: 'b.m4a',
        sizeBytes: 1024,
        lastModified: 1,
        head64Hash: 'h',
        tusUrl: null,
        offset: 1024,
        phase: 'commit-failed',
        startedAt: Date.now(),
        heartbeatAt: 0,
        owner,
      });
      await engTemp.retryCommit('recTEMP');
      assert.equal(engTemp.getJob('recTEMP')?.status, 'commit-failed', '临时失败后回归 commit-failed');
      await engTemp.retryCommit('recTEMP');
      assert.equal(tempCommitCalls, 2, '二次点击 retryCommit 必须正常发起请求，绝不被吞掉');
      assert.equal(committed, true);
    } finally {
      env.restore();
    }
  });

  it('9. parts / put 签名 Promise 挂起期间执行 cancel() 成功后，迟到签名回包绝不发 PUT 也不重建 checkpoint', async () => {
    // 9a. parts 模式
    {
      let putCalls = 0;
      let resolvePartSign!: (v: any) => void;
      const partSignPromise = new Promise((r) => { resolvePartSign = r; });
      const env = installMockEnv(async (req) => {
        if (req.method === 'PUT') putCalls++;
        return { status: 200 };
      });
      try {
        const api = async (path: string): Promise<any> => {
          if (path.endsWith('/audio-part-sign')) return partSignPromise;
          if (path.endsWith('/audio-cancel')) return { ok: true };
          return {};
        };
        const eng = new ManualUploadEngine({ api, getToken: () => 'tok_r3_c1', backoffBaseMs: [5, 5, 5] });
        const owner = await eng.ensureOwner();
        await eng.start({
          lessonId: 'recCAN_PARTS',
          student: '甲',
          course: '课',
          file: makeFakeFile('p.m4a', new Uint8Array(2048)),
          ext: 'm4a',
          head64Hash: 'hp',
          isReplace: false,
          sign: {
            uploadId: 'mu_cp1',
            objectKey: 'recCAN_PARTS/manual-mu_cp1.m4a',
            uploadMode: 'parts',
            baseVersion: 0,
            expiresAt: Date.now() + 600_000,
            partSize: 1024,
            partCount: 2,
            upload: makeActiveUpload('mu_cp1', 'parts'),
          },
        });
        await new Promise((r) => setTimeout(r, 20));
        await eng.cancel('recCAN_PARTS', 'mu_cp1');
        assert.equal(readCheckpoint('recCAN_PARTS', owner), null);
        // 迟到签名回包
        resolvePartSign({ partUrl: 'https://storage.example.com/part/1' });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(putCalls, 0, 'cancel 后迟到 parts 签名回包绝不得发 PUT');
        assert.equal(readCheckpoint('recCAN_PARTS', owner), null, 'cancel 后迟到回包绝不得重建 checkpoint');
      } finally {
        env.restore();
      }
    }

    // 9b. put 模式（put-renew 挂起期间 cancel）
    {
      let putCalls = 0;
      let resolvePutRenew!: (v: any) => void;
      const putRenewPromise = new Promise((r) => { resolvePutRenew = r; });
      const env = installMockEnv(async (req) => {
        if (req.method === 'PUT') putCalls++;
        return { status: 200 };
      });
      try {
        const api = async (path: string): Promise<any> => {
          if (path.endsWith('/audio-part-sign')) return putRenewPromise;
          if (path.endsWith('/audio-cancel')) return { ok: true };
          return {};
        };
        const eng = new ManualUploadEngine({ api, getToken: () => 'tok_r3_c2', backoffBaseMs: [5, 5, 5] });
        const owner = await eng.ensureOwner();
        await eng.start({
          lessonId: 'recCAN_PUT',
          student: '甲',
          course: '课',
          file: makeFakeFile('q.m4a', new Uint8Array(1024)),
          ext: 'm4a',
          head64Hash: 'hq',
          isReplace: false,
          sign: {
            uploadId: 'mu_cput',
            objectKey: 'recCAN_PUT/manual-mu_cput.m4a',
            uploadMode: 'put',
            baseVersion: 0,
            expiresAt: Date.now() + 600_000,
            putUrl: undefined,
            upload: makeActiveUpload('mu_cput', 'put'),
          },
        });
        await new Promise((r) => setTimeout(r, 20));
        await eng.cancel('recCAN_PUT', 'mu_cput');
        resolvePutRenew({ putUrl: 'https://storage.example.com/put/late', putExpiresAt: Date.now() + 600_000 });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(putCalls, 0, 'cancel 后迟到 put-renew 回包绝不得发 PUT');
        assert.equal(readCheckpoint('recCAN_PUT', owner), null, 'cancel 后迟到回包绝不得重建 checkpoint');
      } finally {
        env.restore();
      }
    }
  });

  it('10. TUS 401 续签返回新 endpoint 时清空旧 tusUrl 重建会话，绝不用旧 URL 配新头重发', async () => {
    const patchRequests: Array<{ url: string; sig: string }> = [];
    const postEndpoints: string[] = [];
    let newOffset = 0;
    const env = installMockEnv(async (req) => {
      if (req.method === 'POST') {
        postEndpoints.push(req.url);
        if (req.url === 'https://old.example.com/tus') {
          return { status: 201, headers: { location: 'https://old.example.com/tus/sess_old' } };
        }
        if (req.url === 'https://new.example.com/tus-v2') {
          newOffset = 0;
          return { status: 201, headers: { location: 'https://new.example.com/tus-v2/sess_new' } };
        }
      }
      if (req.method === 'PATCH') {
        patchRequests.push({ url: req.url, sig: req.headers['x-sig'] || '' });
        if (req.url === 'https://old.example.com/tus/sess_old') {
          return { status: 401 };
        }
        if (req.url === 'https://new.example.com/tus-v2/sess_new') {
          newOffset += req.body?.size ?? 0;
          return { status: 204, headers: { 'upload-offset': String(newOffset) } };
        }
      }
      if (req.method === 'HEAD') {
        return { status: 200, headers: { 'upload-offset': String(newOffset) } };
      }
      return { status: 404 };
    });
    try {
      const api = async (path: string): Promise<any> => {
        if (path.endsWith('/audio-part-sign')) {
          return {
            tus: {
              endpoint: 'https://new.example.com/tus-v2',
              headers: { 'x-sig': 'new-secret-token' },
              tokenExpiresAt: Date.now() + 600_000,
            },
          };
        }
        if (path.endsWith('/audio-commit')) return { upload: makeActiveUpload('mu_ep', 'tus') };
        return {};
      };
      const eng = new ManualUploadEngine({ api, getToken: () => 'tok_r3_ep', backoffBaseMs: [5, 5, 5] });
      await eng.start({
        lessonId: 'recEP',
        student: '甲',
        course: '课',
        file: makeFakeFile('ep.m4a', new Uint8Array(1024)),
        ext: 'm4a',
        head64Hash: 'hep',
        isReplace: false,
        sign: {
          uploadId: 'mu_ep',
          objectKey: 'recEP/manual-mu_ep.m4a',
          uploadMode: 'tus',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          tus: {
            endpoint: 'https://old.example.com/tus',
            headers: { 'x-sig': 'old-token' },
            metadata: {},
            chunkSize: 512,
            tokenExpiresAt: Date.now() + 600_000,
          },
          upload: makeActiveUpload('mu_ep', 'tus'),
        },
      });
      await waitUntil(() => eng.getJob('recEP')?.status === 'done');
      assert.deepEqual(postEndpoints, ['https://old.example.com/tus', 'https://new.example.com/tus-v2']);
      assert.equal(
        patchRequests.some((r) => r.url.includes('old.example.com') && r.sig === 'new-secret-token'),
        false,
        '绝不得把续签后的新凭证发往旧 endpoint 的 tusUrl',
      );
      assert.ok(patchRequests.some((r) => r.url === 'https://new.example.com/tus-v2/sess_new' && r.sig === 'new-secret-token'));
    } finally {
      env.restore();
    }
  });

  it('11. readCheckpoint 强校验 objectKey 前缀与 lessonId/uploadId 一致，clearCheckpoint 按 expectedUploadId 保护', () => {
    const env = installMockEnv(async () => ({ status: 200 }));
    try {
      const baseCp: UploadCheckpoint = {
        uploadId: 'mu_good',
        lessonId: 'recCHK1',
        objectKey: 'recCHK1/manual-mu_good.m4a',
        uploadMode: 'tus',
        fileName: 'a.m4a',
        sizeBytes: 1024,
        lastModified: 1,
        head64Hash: 'h',
        tusUrl: null,
        offset: 128,
        phase: 'uploading',
        startedAt: Date.now(),
        heartbeatAt: 0,
        owner: 'ownerA',
      };
      writeCheckpoint('recCHK1', baseCp);
      assert.ok(readCheckpoint('recCHK1', 'ownerA'), '合法 objectKey 前缀应可读');

      // 篡改 objectKey（跨课或错 uploadId）应被 readCheckpoint 拒绝并清理
      writeCheckpoint('recCHK1', { ...baseCp, objectKey: 'recOTHER/manual-mu_good.m4a' });
      assert.equal(readCheckpoint('recCHK1', 'ownerA'), null, 'objectKey 课号不匹配应拒绝');

      writeCheckpoint('recCHK1', { ...baseCp, objectKey: 'recCHK1/manual-mu_other.m4a' });
      assert.equal(readCheckpoint('recCHK1', 'ownerA'), null, 'objectKey uploadId 不匹配应拒绝');

      writeCheckpoint('recCHK1', { ...baseCp, objectKey: 'recCHK1/manual-mu_good.' });
      assert.equal(readCheckpoint('recCHK1', 'ownerA'), null, 'objectKey 缺扩展名应拒绝');

      // clearCheckpoint 按 expectedUploadId 保护新任务断点
      writeCheckpoint('recCHK1', { ...baseCp, uploadId: 'mu_new', objectKey: 'recCHK1/manual-mu_new.m4a' });
      assert.equal(clearCheckpoint('recCHK1', 'mu_old'), false, '旧 uploadId 不得删除新任务断点');
      assert.equal(readCheckpoint('recCHK1', 'ownerA')?.uploadId, 'mu_new');
      assert.equal(clearCheckpoint('recCHK1', 'mu_new'), true, '匹配 uploadId 才删除断点');
      assert.equal(readCheckpoint('recCHK1', 'ownerA'), null);
    } finally {
      env.restore();
    }
  });

  it('12. evaluateFileCheck 日期提醒仅在早于开课 > 1 小时触发；次日补传 / 跨午夜不误报', () => {
    const common = {
      fileName: '甲同学_雅思口语.m4a',
      sizeBytes: 10 * 1024 * 1024,
      ext: 'm4a',
      clientDurationSec: 110 * 60,
      fileDateIso: '2026-12-30',
      sniffResult: { ok: true as const, container: 'mp4' as const },
      student: '甲同学',
      planMins: 120,
      startAt: BASE_START,
      endAt: BASE_END,
      stage: 'unrecorded' as const,
      isWaiting: false,
      isReplace: false,
      share: null,
      hasEditedSummary: false,
      mergedIntoCount: 0,
      uploadAsProxy: false,
      ownerName: '示例老师',
      myName: '示例老师',
    };
    // 次日补传（晚于开课 24h）不误报
    assert.deepEqual(
      evaluateFileCheck({ ...common, fileLastModified: BASE_START + 24 * 3_600_000 }).warnings,
      [],
    );
    // 跨午夜课程（23:30-01:30）次日导出不误报
    const midnightStart = Date.parse('2026-12-29T23:30:00+08:00');
    const midnightEnd = Date.parse('2026-12-30T01:30:00+08:00');
    assert.deepEqual(
      evaluateFileCheck({
        ...common,
        startAt: midnightStart,
        endAt: midnightEnd,
        fileDateIso: '2026-12-30',
        fileLastModified: midnightEnd + 5 * 60_000,
      }).warnings,
      [],
    );
    // 早于开课 30 分钟（≤ 1h 容差）不误报
    assert.deepEqual(
      evaluateFileCheck({ ...common, fileLastModified: BASE_START - 30 * 60_000 }).warnings,
      [],
    );
    // 早于开课 2 小时（> 1h）触发提醒
    const early2h = evaluateFileCheck({ ...common, fileLastModified: BASE_START - 2 * 3_600_000 });
    assert.equal(early2h.warnings.length, 1);
    assert.match(early2h.warnings[0], /早于开课时间超过 1 小时/);
    // 早于开课 1 天触发提醒
    const early1d = evaluateFileCheck({ ...common, fileLastModified: BASE_START - 24 * 3_600_000 });
    assert.equal(early1d.warnings.length, 1);
    assert.match(early1d.warnings[0], /2026-12-28.*早于上课日期.*2026-12-29/);
  });

  it('13. buildAudioSignPayload 携带 expectedStudentIds / expectedStudent / expectedGeneration + UNVERIFIED_TASK 人话 + 版本叫法统一', () => {
    const payload = buildAudioSignPayload({
      lesson: {
        student: '甲同学',
        studentIds: ['stu_001', 'stu_002'],
        audioVersion: 2,
        lessonGeneration: 3,
      },
      inspected: {
        fileName: 'a.m4a',
        sizeBytes: 1024,
        mimeType: 'audio/mp4',
        clientDurationSec: 3600,
        head64Hash: 'abc123',
      },
      isReplace: true,
      takeoverApp: false,
    });
    assert.deepEqual(payload.expectedStudentIds, ['stu_001', 'stu_002']);
    assert.equal(payload.expectedStudent, '甲同学');
    assert.equal(payload.expectedGeneration, 3);
    assert.equal(payload.baseVersion, 2);

    const noIdsPayload = buildAudioSignPayload({
      lesson: { student: '乙同学', audioVersion: 0 },
      inspected: { fileName: 'b.m4a', sizeBytes: 512, mimeType: '', clientDurationSec: null, head64Hash: 'def' },
      isReplace: false,
      takeoverApp: false,
    });
    assert.deepEqual(noIdsPayload.expectedStudentIds, []);
    assert.equal(noIdsPayload.expectedStudent, '乙同学');
    assert.equal(noIdsPayload.expectedGeneration, 1);

    assert.match(
      friendlyApiError({ name: 'Error', message: '', code: 'UNVERIFIED_TASK', status: 409 }),
      /任务号/,
    );

    // Opus P2-R3: 当前版本与 original 同版本号时不重复显示「已保留最初原版」和「看最初原版」
    const sameOrigDetail: Detail = {
      ...makeRow({ audioSource: 'app', audioVersion: 1 }),
      activeManualUpload: null,
      mins: 60,
      fileName: '甲同学_雅思',
      audioUrl: '/mock-audio/a.mp3',
      reportUrl: null,
      recStart: BASE_START,
      audioExt: 'mp3',
      versions: {
        original: {
          slot: 'original',
          version: 1,
          savedAt: BASE_END,
          stage: 'done',
          audioSource: 'app',
          audioFileName: null,
          audioExt: 'mp3',
          audioSec: 3600,
          share: 0.8,
          uploadedByName: null,
          audioExpired: false,
          sameAsCurrent: false,
          sameAsOriginal: true,
        },
        previous: null,
        currentIsOriginal: false,
      },
    };
    const sameOrigHtml = renderPlayerCard(sameOrigDetail, {
      previewSlot: null,
      previewDoc: null,
      previewLoading: false,
      hasLockTask: true,
      hasFailedTask: false,
    });
    assert.doesNotMatch(sameOrigHtml, /已保留最初原版/);
    assert.doesNotMatch(sameOrigHtml, /看最初原版/);
    assert.doesNotMatch(sameOrigHtml, /原菁仕课堂录音/);
    assert.doesNotMatch(sameOrigHtml, /撤回前/);
  });

  it('14. Astra R3 P1-4: cancel(lessonId, "mu_old") 绝不中止当前内存任务 mu_cp1，也不删新断点或 DELETE 新 TUS 会话', async () => {
    const cancelPayloads: string[] = [];
    const deleteUrls: string[] = [];
    let releasePatch!: () => void;
    const patchGate = new Promise<void>((r) => { releasePatch = r; });
    let patchStarted!: () => void;
    const patchStartedPromise = new Promise<void>((r) => { patchStarted = r; });
    let serverOffset = 0;

    const env = installMockEnv(async (req) => {
      if (req.method === 'POST') {
        return { status: 201, headers: { location: 'https://storage.example.com/tus/sess_cp1' } };
      }
      if (req.method === 'PATCH') {
        patchStarted();
        await patchGate;
        serverOffset += req.body?.size ?? 0;
        return { status: 204, headers: { 'upload-offset': String(serverOffset) } };
      }
      if (req.method === 'DELETE') {
        deleteUrls.push(req.url);
        return { status: 204 };
      }
      return { status: 404 };
    });
    try {
      const api = async (path: string, init?: RequestInit): Promise<any> => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (path.endsWith('/audio-cancel')) {
          cancelPayloads.push(body.uploadId);
          return { ok: true };
        }
        if (path.endsWith('/audio-commit')) {
          return { upload: makeActiveUpload(body.uploadId, 'tus') };
        }
        return {};
      };
      const eng = new ManualUploadEngine({ api, getToken: () => 'tok_r3_p1_4', backoffBaseMs: [5, 5, 5] });
      const owner = await eng.ensureOwner();
      await eng.start({
        lessonId: 'recMISMATCH',
        student: '甲',
        course: '口语',
        file: makeFakeFile('new.m4a', new Uint8Array(512)),
        ext: 'm4a',
        head64Hash: 'h_cp1',
        isReplace: false,
        sign: {
          uploadId: 'mu_cp1',
          objectKey: 'recMISMATCH/manual-mu_cp1.m4a',
          uploadMode: 'tus',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          tus: {
            endpoint: 'https://storage.example.com/tus',
            headers: { 'x-sig': 'sig_cp1' },
            metadata: {},
            chunkSize: 512,
            tokenExpiresAt: Date.now() + 600_000,
          },
          upload: makeActiveUpload('mu_cp1', 'tus'),
        },
      });
      await patchStartedPromise;

      // 在新任务 mu_cp1 传输期间取消旧的 mu_old
      await eng.cancel('recMISMATCH', 'mu_old');
      assert.deepEqual(cancelPayloads, ['mu_old'], '仅对 mu_old 发送后端 audio-cancel');
      assert.deepEqual(deleteUrls, [], '绝不得 DELETE 当前新任务 mu_cp1 的 TUS 会话');
      const curJob = eng.getJob('recMISMATCH');
      assert.ok(curJob && curJob.uploadId === 'mu_cp1', '内存新任务 mu_cp1 必须保留');
      assert.equal(curJob.cancelling, false, 'mu_cp1 的 cancelling 不得被污染');
      assert.equal(curJob.cancelled, false, 'mu_cp1 的 cancelled 不得被污染');
      assert.equal(curJob.status, 'uploading', 'mu_cp1 必须保持 uploading 不被中止');
      assert.equal(readCheckpoint('recMISMATCH', owner)?.uploadId, 'mu_cp1', 'mu_cp1 的本地断点必须保留');

      // 放行 mu_cp1 的 PATCH，验证顺利传完并提交
      releasePatch();
      await waitUntil(() => eng.getJob('recMISMATCH')?.status === 'done');
      assert.equal(readCheckpoint('recMISMATCH', owner), null, 'mu_cp1 commit 成功后正常清理断点');
    } finally {
      env.restore();
    }
  });

  it('15. commit 返回 503 STORAGE_UNAVAILABLE 保留 commit-failed 断点且允许二次 retryCommit 成功', async () => {
    let putCalls = 0;
    let commitCalls = 0;
    const env = installMockEnv(async (req) => {
      if (req.method === 'PUT') { putCalls++; return { status: 200 }; }
      return { status: 404 };
    });
    try {
      const api = async (path: string): Promise<any> => {
        if (path.endsWith('/audio-commit')) {
          commitCalls++;
          if (commitCalls === 1) {
            throw Object.assign(new Error('存储服务暂时不可用'), { status: 503, code: 'STORAGE_UNAVAILABLE' });
          }
          return { upload: makeActiveUpload('mu_503', 'put') };
        }
        throw new Error(`unexpected ${path}`);
      };
      const eng = new ManualUploadEngine({ api, getToken: () => 'tok_r3_503', backoffBaseMs: [5, 5, 5] });
      await eng.start({
        lessonId: 'rec503',
        student: '丙同学',
        course: '听力',
        file: makeFakeFile('c.m4a', new Uint8Array(1024)),
        ext: 'm4a',
        head64Hash: 'h503',
        isReplace: false,
        sign: {
          uploadId: 'mu_503',
          objectKey: 'rec503/manual-mu_503.m4a',
          uploadMode: 'put',
          baseVersion: 0,
          expiresAt: Date.now() + 600_000,
          putUrl: 'https://storage.example.com/put/503',
          putExpiresAt: Date.now() + 600_000,
          upload: makeActiveUpload('mu_503', 'put'),
        },
      });
      await waitUntil(() => eng.getJob('rec503')?.status === 'commit-failed');
      const owner = await eng.ensureOwner();
      const cp = readCheckpoint('rec503', owner);
      assert.ok(cp, '503 STORAGE_UNAVAILABLE 必须保留本地断点');
      assert.equal(cp.phase, 'commit-failed', '503 STORAGE_UNAVAILABLE 断点 phase 必须为 commit-failed');
      assert.equal(isCheckpointCommitReady(cp), true);
      assert.equal(putCalls, 1);

      await eng.retryCommit('rec503');
      assert.equal(eng.getJob('rec503')?.status, 'done');
      assert.equal(putCalls, 1, '重试确认绝不得重发 PUT');
      assert.equal(commitCalls, 2);
      assert.equal(readCheckpoint('rec503', owner), null);
    } finally {
      env.restore();
    }
  });
});
