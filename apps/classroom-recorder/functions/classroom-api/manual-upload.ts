import { randomBytes } from "node:crypto";
import { parseTeacher } from "../../../teacher-birthday/src/domain/records";
import * as L from "../../src/server/logic";
import * as W from "../../src/server/workbench";
import { sniffContainer, SUPPORTED_AUDIO_EXTS } from "../../src/server/audio-container";
import { readCache, syncOne, staleAfter } from "./workbench";
import {
  pg,
  pgRpc,
  eq,
  inList,
  getRow,
  json,
  jsonBody,
  jsonEtag,
  fail,
  canOpen,
  feishu,
  schedule,
  teacherTableOf,
  ADMIN_SESSIONS,
  STORAGE,
  BUCKET,
  storageAuth,
  objectSize,
  signedUrl,
  uploadSignature,
  concatObjects,
  removeObjects,
  LEASE_MS,
  NeedMoreTime,
  invokeSelf,
  submitAsr,
  asrApi,
  withRoles,
  reportModel, remaining, ReviewRequired,
  lessonPrompts,

  metaOf,
  writeReport,
  sendNotice,
  sendReview,
  sha256,
  type AdminSession,
  type HttpEvent,
} from "./index";

import { ReportRun, type RunState } from "./report-run";

const UPLOADS = "classroom_manual_uploads";
const VERSIONS = "classroom_lesson_versions";
const LESSONS = "classroom_lessons";
const ID = /^mu_[A-Za-z0-9_-]{22}$/;
const HEX = /^[a-f0-9]{64}$/;
type Mode = "put" | "tus" | "parts";
type Lesson = Pick<L.LessonDoc, "teacherName" | "startAt" | "endAt" | "course" | "student" | "location"> & { owner: string; teachers: string[] };
type Upload = {
  uploadId: string;
  lessonId: string;
  actorOpenId: string;
  actorName: string;
  teacherOpenId: string;
  objectKey: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  head64Hash: string;
  clientDurationSec: number | null;
  isReplace: boolean;
  takeoverApp: boolean;
  baseVersion: number;
  generation: number;
  uploadMode: Mode;
  lesson: Lesson;
  studentIds?: string[];
  assembledHash?: string;
  summary?: string | null;
  report?: L.LessonDoc["report"];
  promptVersion?: number;
  styleAt?: number | null;
  summaryModel?: L.LessonDoc["summaryModel"];
  status: "signing" | "uploaded" | "submitting" | "transcribing" | "summarizing" | "published" | "failed" | "cancelled";
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  checkedAt?: number;
  leaseOwner?: string | null;
  lockedUntil: number;
  audioSec?: number | null;
  transcript?: string;
  archive?: L.Archive;
  reportRun?: RunState;
  asrTaskId?: number | null;
  tencentSubmit?: "started" | "ok" | "failed";
  error: string;
  errorCode?: string;
  attempts: number;
};
type Version = L.LessonDoc & { stats?: { share?: number }; slot: "original" | "previous"; version: number; savedAt: number };
const messages: Record<string, string> = {
  STUDENT_CHANGED: "学生信息已变化，请刷新课表并重新确认学生，不能沿用其他学生的家长链接",
  STALE: "这节课刚有变化，请刷新后再试",
  UPLOAD_BUSY: "这节课正在处理新录音，请稍后再试",
  FORBIDDEN: "你没有这节课的权限",
  NOT_FOUND: "没有找到这节课（可能已取消或改期）",
  EDIT_CONFLICT: "这节课的转写、总结或报告刚被改过，请刷新后再操作",
  BAD_BODY: "参数不对",
  NO_VERSION: "这个历史版本已不存在，请刷新",
  ALREADY_ORIGINAL: "当前已经是最初原版了",
  ALREADY_PUBLISHED: "新版已生成并发布，可以用「撤回」恢复原来的版本",
  NOT_UPLOADABLE: "仅能上传近 30 天已开课、未在录制或处理中的课表课",
  TAKEOVER_REQUIRED: "电脑上的菁仕课堂还在补传这节课，确认改用手机录音后再上传",
  LESSON_CANCELLED: "飞书课表里这节课已取消，不能再上传",
  UPLOAD_INCOMPLETE: "云端还没收到完整文件，请继续上传",
  INVALID_CONTAINER: "这个文件里没有找到可识别的音轨（可能是纯视频、录屏或文件损坏）。请换 M4A / MP3 再试",
  NOT_UNSURE: "这节课已经不在待核对状态，请刷新",
  UNVERIFIED_TASK: "无法核实该任务属于本节课录音，为防止串课禁止直接接回，请确认未收单后重新提交",
  BAD_TASK: "任务不存在、已失败或时长不符，请核对任务号",
};
function problem(code: string, extra = {}, message = messages[code]) {
  const status =
    code === "NOT_FOUND"
      ? 404
      : code === "FORBIDDEN"
        ? 403
        : code.startsWith("BAD_")
          ? 400
          : code === "INVALID_CONTAINER"
            ? 422
            : code === "RATE_LIMITED"
              ? 429
              : 409;
  return json(status, { error: code, message, ...extra });
}
function brief(u: Upload) {
  const { uploadId, status, uploadMode, isReplace, updatedAt } = u;
  return { uploadId, status, uploadMode, isReplace, updatedAt };
}
const unsure = (u: Upload) => u.status === "submitting" && u.tencentSubmit === "started" && !u.asrTaskId && u.updatedAt < Date.now() - 120_000;
function present(u: Upload, admin: AdminSession) {
  const { fileName, ext, sizeBytes, clientDurationSec, attempts, actorName, createdAt, expiresAt } = u;
  return {
    ...brief(u),
    fileName,
    ext,
    sizeBytes,
    clientDurationSec,
    audioSec: u.audioSec ?? null,
    attempts,
    actorName,
    isProxy: u.actorOpenId !== u.teacherOpenId,
    createdAt,
    expiresAt,
    error: u.error || "",
    errorCode: u.errorCode ?? null,
    unsure: unsure(u),
    canResubmit: unsure(u) && admin.role === "admin",
  };
}

let directory: { until: number; teachers: ReturnType<typeof parseTeacher>[] } | undefined;
async function teachers() {
  if (!directory || directory.until < Date.now()) {
    const rows = await feishu().listAllRecords(teacherTableOf());
    directory = { until: Date.now() + 600_000, teachers: rows.map(parseTeacher) };
  }
  return directory.teachers;
}
export async function scheduleName(openId: string) {
  const [s] = await pg(
    "GET",
    ADMIN_SESSIONS,
    "openId=" + eq(openId) + "&scheduleName=not.is.null&select=openId,scheduleName&order=expiresAt.desc&limit=1"
  ).catch(() => []);
  if (s?.openId === openId && s.scheduleName) return s.scheduleName as string;
  return (await teachers()).find((t) => t.openId === openId)?.scheduleName ?? null;
}
export async function sync(event: HttpEvent) {
  const { force = false } = jsonBody(event) ?? {};
  if (typeof force !== "boolean") return problem("BAD_BODY");
  const now = Date.now(),
    start = W.monthOf(now - L.AUDIO_KEEP_MS);
  const months = W.windowMonths(now).filter((m) => m >= start && m <= W.monthOf(now));
  const times = async () => {
    const rows = await pg("GET", "wb_cache", "select=key,syncedAt&key=" + inList(months.map((m) => "m:" + m)));
    return rows.length === months.length ? Math.min(...rows.map((r) => r.syncedAt)) : 0;
  };
  if (force) {
    const syncedAt = await times(),
      n = Math.floor((now - syncedAt) / 1000);
    if (n < 60) return problem("RATE_LIMITED", { retryAfterSec: 60 - n, syncedAt }, "课表 " + n + " 秒前刚更新过，已是最新");
  }
  try {
    const changed = await Promise.all(months.map((m) => syncOne("m:" + m, staleAfter(m, now, force), now)));
    return json(200, { changed: changed.some(Boolean), syncedAt: await times() });
  } catch {
    return fail(502, "SCHEDULE_SYNC_FAILED", "飞书课表暂时拉不到，请稍后再试");
  }
}

type Viewer = Pick<AdminSession, "role" | "openId" | "scheduleName">;
export async function page(admin: Viewer, query: Record<string, string>, id?: string, people = false) {
  const q = (query.q ?? "").replace(/[^\p{L}\p{N}-]/gu, "").slice(0, 20);
  const cursor = Buffer.from((query.cursor ?? "").slice(0, 200), "base64url")
    .toString()
    .match(/^(\d{1,15}):([\w-]+)$/);
  const before = cursor?.[1] ?? (/^\d{1,15}$/.test(query.before ?? "") ? query.before : undefined);
  const teacherOpenId = admin.role === "admin" && /^ou_[\w-]{8,64}$/.test(query.teacherOpenId) ? query.teacherOpenId : undefined;
  return pgRpc("admin_lessons_page", {
    p_now: Date.now(),
    p_teacher: admin.role === "admin" ? null : admin.openId,
    p_name: admin.scheduleName || null,
    p_id: id ?? null,
    p_people: people,
    p_query: {
      q: q || undefined,
      before,
      last: cursor?.[2],
      stage: query.stage || undefined,
      kind: query.kind || undefined,
      teacher: query.teacher?.slice(0, 40) || undefined,
      student: query.student?.slice(0, 40) || undefined,
      teacherOpenId,
      scheduleName: teacherOpenId ? await scheduleName(teacherOpenId) : undefined,
      tryable: query.tryable === undefined ? undefined : true,
    },
  });
}

const extension = (d: L.LessonDoc) => (d.audioSource === "manual" ? (d.audioFileName?.split(".").pop()?.toLowerCase() ?? "") : "mp3");
export async function playback(id: string, startAt: number, d: L.LessonDoc) {
  const ttl = Math.min(21600, Math.floor((startAt + L.AUDIO_KEEP_MS - Date.now()) / 1000));
  return ttl > 0 && !d.audioDeletedAt && !d.audioExpiring && L.isValidLessonAudioKey(id, d.mergedFileId) ? signedUrl(d.mergedFileId, ttl) : null;
}
function same(a: L.LessonDoc, b: L.LessonDoc) {
  return (a.mergedFileId ?? null) === (b.mergedFileId ?? null) && L.computeEditHash(a) === L.computeEditHash(b);
}
function versionSummary(v: Version, current: L.LessonDoc, original?: Version) {
  const { slot, version, savedAt, stage, audioSource, audioFileName, audioSec, uploadedByName } = v;
  return {
    slot,
    version,
    savedAt,
    stage,
    audioSource,
    audioFileName,
    audioSec,
    uploadedByName,
    audioExt: extension(v),
    share: v.stats?.share ?? null,
    audioExpired: !!(v.audioDeletedAt || v.audioExpiring),
    sameAsCurrent: same(v, current),
    sameAsOriginal: !!original && same(v, original),
  };
}
function eligibility(d: L.LessonDoc | undefined) {
  const empty = d?.stage === "empty" && d.audioSec == null && !d.audioDeletedAt && !d.mergedFileId;
  const waiting = empty || (d?.stage === "recording" && d.endAt + 1800000 < Date.now());
  return {
    waiting,
    upload: !d || d.stage === "removed" || waiting || (d.stage === "failed" && !d.summary),
    replace: d?.stage === "done" || (d?.stage === "empty" && !empty),
  };
}
export async function detail(admin: AdminSession, d: L.LessonDoc, unrecorded: boolean, allowed: boolean) {
  const id = d._id,
    scheduled = /^rec[A-Za-z0-9]+$/.test(id) && (d.kind ?? "lesson") === "lesson";
  const recent = d.startAt >= Date.now() - L.AUDIO_KEEP_MS && d.startAt <= Date.now();
  const [uploads, versions, mergedInto, published, row] = await Promise.all([
    scheduled && (unrecorded || d.audioVersion !== undefined)
      ? pg<Upload>("GET", UPLOADS, "lessonId=" + eq(id) + "&status=not.in.(published,cancelled)&order=createdAt.desc&limit=1&select=" + publicFields)
      : [],
    d.audioVersion
      ? pg<Version>(
          "GET",
          VERSIONS,
          "lessonId=" +
            eq(id) +
            "&select=slot,version,savedAt,stage,audioSource,audioFileName,audioSec,uploadedByName,audioDeletedAt,audioExpiring,mergedFileId,transcript,editedSummary,report,stats:archive->stats"
        )
      : [],
    scheduled && (unrecorded || d.audioVersion !== undefined)
      ? pg("GET", LESSONS, "kind=eq.merged&sources=cs." + encodeURIComponent(JSON.stringify([id])) + "&select=_id,startAt&order=startAt.desc")
      : [],
    d.audioSource === "manual"
      ? pg("GET", UPLOADS, "lessonId=" + eq(id) + "&status=eq.published&select=updatedAt,objectKey,fileName&order=updatedAt.desc")
      : [],
    scheduled && recent && !unrecorded && d.audioVersion !== undefined
      ? live(id).catch(() => undefined)
      : null,
  ]);
  const pending = uploads[0];
  const locked = (!!pending && pending.status !== "failed") || !!d.activeManualUploadId;
  const u = pending && pending.generation === (d.generation ?? 1) && L.sameStudent(pending, d.studentIds) &&
    (unrecorded ? d.teacherName.split("、").includes(pending.lesson.owner) : pending.teacherOpenId === d.teacherOpenId)
    ? pending : undefined;
  const raw = versions.find((v) => v.slot === "original"),
    last = versions.find((v) => v.slot === "previous");
  const original = raw && versionSummary(raw, d, raw),
    previous = last && versionSummary(last, d, raw);
  const names = row ? W.teachersOf(row) : d.teacherName.split("、");
  const mine = !!admin.scheduleName && names.includes(admin.scheduleName);
  // 飞书异常为 undefined，明确找不到为 null。签名和提交仍须实时核对课表。
  const ids = L.studentIds(d.studentIds);
  const valid = unrecorded || (row === undefined ? ids.length > 0 :
    !!(row && L.sameStudent(d, row[3]) && W.isTeaching(row) && (admin.role === "admin" || mine)));
  const eligible = allowed && scheduled && recent && valid && !locked;
  const state = eligibility(unrecorded ? undefined : d);
  const canUpload = eligible && state.upload,
    canReplace = eligible && state.replace;
  const canRollback = allowed && !locked && !!((original && !original.sameAsCurrent) || (previous && !previous.sameAsCurrent));
  const canRemove = allowed && !locked && d.audioSource === "manual" && !original && !mergedInto.length && ["done", "empty", "failed"].includes(d.stage);
  const reason =
    canUpload || canReplace || canRollback || canRemove
      ? ""
      : !scheduled
        ? "会议和合并反馈不能上传录音"
        : !recent
          ? "未开课或超过 30 天的课不能上传"
          : locked
            ? messages.UPLOAD_BUSY
            : !valid
              ? ids.length ? "课表已取消或改派" : "历史录音缺少学生编号，无法核实学生身份"
              : d.stage === "recording"
                ? "正在上课录制，下课后再上传"
                : "这节课正在处理，处理完再替换";
  let ownerName = d.teacherName,
    ownerId = d.teacherOpenId;
  if (unrecorded) {
    const self = admin.role === "teacher" || names.includes(admin.scheduleName ?? "");
    ownerName = self ? admin.scheduleName! : names[0];
    ownerId = self ? admin.openId : ((await teachers()).find((t) => t.scheduleName === ownerName)?.openId ?? "");
  }
  return {
    studentIds: ids,
    lessonGeneration: d.generation ?? 1,
    audioSource: unrecorded ? null : (d.audioSource ?? "app"),
    audioVersion: unrecorded ? 0 : (d.audioVersion ?? 0),
    audioFileName: d.audioFileName ?? null,
    audioExt: unrecorded ? "" : extension(d),
    uploadedByName: d.uploadedByName ?? null,
    uploadedByProxy: !!d.uploadedByOpenId && d.uploadedByOpenId !== d.teacherOpenId,
    uploadedAt: published.find((p) => (d.mergedFileId ? p.objectKey === d.mergedFileId : p.fileName === d.audioFileName))?.updatedAt ?? null,
    uploadConflict: !!pending && !u && locked,
    activeManualUpload: u ? present(u, admin) : null,
    replaced: !!original && !original.sameAsCurrent,
    versions: { original: original ?? null, previous: previous ?? null, currentIsOriginal: !!original?.sameAsCurrent },
    editHash: unrecorded ? null : L.computeEditHash(d),
    sourceChangedAt: d.sourceChangedAt ?? null,
    mergedInto,
    capabilities: { canUpload, canReplace, canRollback, canRemove, ownerName, uploadAsProxy: admin.self.openId !== ownerId, reason },
  };
}

async function preview(event: HttpEvent, doc: L.LessonDoc, slot: string) {
  if (!["original", "previous"].includes(slot)) return problem("BAD_BODY");
  const [v] = await pg<Version>("GET", VERSIONS, "lessonId=" + eq(doc._id) + "&slot=" + eq(slot));
  if (!v) return fail(404, "NO_VERSION", messages.NO_VERSION);
  const audioUrl = await playback(doc._id, doc.startAt, v);
  const { version, savedAt, stage, audioSource, audioFileName, audioSec, audioDeletedAt, report, archive, uploadedByName } = v;
  const key = {
    slot,
    version,
    savedAt,
    stage,
    audioSource,
    audioFileName,
    audioExt: extension(v),
    audioSec,
    audioDeletedAt,
    transcript: v.transcript ?? "",
    summary: v.summary ?? "",
    editedSummary: v.editedSummary ?? "",
    report,
    archive,
    uploadedByName,
  };
  return jsonEtag(event, { ...key, audioUrl }, { key, extra: { audioUrl } });
}

const publicFields =
  "uploadId,lessonId,generation,teacherOpenId,actorOpenId,actorName,status,uploadMode,isReplace,updatedAt,createdAt,expiresAt,fileName,ext,sizeBytes,clientDurationSec,audioSec,error,errorCode,attempts,tencentSubmit,asrTaskId,checkedAt,lockedUntil,leaseOwner,objectKey,head64Hash,lesson,studentIds,assembledHash";
const numParts = (u: Upload) => Math.ceil(u.sizeBytes / L.MANUAL_PART_BYTES);
const partKey = (u: Upload, n: number) => u.lessonId + "/tmp-" + u.uploadId + "/" + String(n).padStart(3, "0");
export function mode(size: number): Mode | null {
  return size <= L.MANUAL_PUT_BYTES
    ? "put"
    : process.env.MANUAL_UPLOAD_TUS !== "0"
      ? "tus"
      : process.env.MANUAL_UPLOAD_PARTS === "1"
        ? "parts"
        : null;
}
const mime: Record<string, string> = { m4a: "audio/mp4", mp4: "audio/mp4", mp3: "audio/mpeg", "3gp": "audio/3gpp" };
const signFailure = () => fail(503, "STORAGE_SIGN_FAILED", "存储签名暂时不可用，请稍后重试");
function signatureExpiry(token: string | undefined, now: number) {
  const configured = Number(process.env.MANUAL_UPLOAD_SIGN_TTL_SEC);
  const ttl = Number.isSafeInteger(configured) && configured > 0 ? configured : 600;
  // 只用服务端签发的 exp 安排续签。没有可读期限时按 Storage 默认 60 秒处理。
  let expiresAt = now + 60_000;
  const payload = token?.split(".")[1];
  if (payload) {
    try {
      const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (Number.isSafeInteger(exp)) expiresAt = exp * 1000;
    } catch { /* 兼容非 JWT 签名 */ }
  }
  return Math.min(now + ttl * 1000, expiresAt);
}
async function credentials(u: Upload, part?: number) {
  if (u.uploadMode === "parts" && !part) return { partSize: L.MANUAL_PART_BYTES, partCount: numParts(u) };
  const key = part ? partKey(u, part) : u.objectKey;
  const now = Date.now();
  const { url, token: issued } = await uploadSignature(key, false);
  const token = (typeof issued === "string" && issued.trim()) || (url && new URL(url).searchParams.get("token")) || undefined;
  const until = Math.min(signatureExpiry(token, now), u.expiresAt);
  if (until <= now) throw new Error("存储签名已过期");
  if (u.uploadMode !== "tus") {
    if (!url) throw new Error("存储未返回上传地址");
    if (part) return { partKey: key, partUrl: url, partExpiresAt: until };
    return { putUrl: url, putExpiresAt: until, putHeaders: { "Content-Type": mime[u.ext] ?? "audio/" + u.ext } };
  }
  if (!token) throw new Error("存储未返回受限上传签名");
  return {
    tus: {
      endpoint: STORAGE() + "/upload/resumable/sign",
      headers: { "x-signature": token },
      metadata: { bucketName: BUCKET, objectName: u.objectKey, contentType: mime[u.ext] ?? "audio/" + u.ext },
      chunkSize: L.MANUAL_TUS_CHUNK,
      tokenExpiresAt: until,
    },
  };
}
async function live(id: string) {
  const record = await feishu().getRecord({ ...schedule(), recordId: id });
  const row = record ? W.parseLesson(record) : null;
  if (record && row && L.isUnparsedLinkField(record.fields?.["学生"], row[3])) {
    console.error("飞书课表「学生」关联字段未解析出 record_id", { lessonId: id, source: "manual-live", shape: L.linkFieldShape(record.fields?.["学生"]) });
  }
  return row;
}
function scheduleError(u: Upload, row: W.LessonRow | null, admin?: AdminSession) {
  if (!row || row[9]) return "LESSON_CANCELLED";
  const names = W.teachersOf(row);
  if (!W.isTeaching(row) || !names.includes(u.lesson.owner) || (admin && admin.role !== "admin" && !names.includes(admin.scheduleName ?? "")) ||
      row[1] > Date.now() || row[1] < Date.now() - L.AUDIO_KEEP_MS) return "STALE";
  const ids = L.studentIds(row[3]);
  if (ids.length ? !L.sameStudent(u, ids) : u.studentIds?.length !== 0 || !row[4] || row[4].trim() !== u.lesson.student.trim())
    return "STUDENT_CHANGED";
  return null;
}

const metadata = (r: W.LessonRow, owner: string, teacherName: string, student = ""): Lesson => ({
  startAt: r[1],
  endAt: r[2],
  student: r[4] || student,
  course: r[5],
  location: r[7],
  owner,
  teachers: W.teachersOf(r),
  teacherName,
});
async function studentName(row: W.LessonRow) {
  if (row[4] || !row[3].length) return row[4];
  const roster = await readCache<W.RosterStudent>(["roster"]);
  return roster.get("roster")?.data.rows.find((s) => s.id === row[3][0])?.name ?? "";
}

export async function unrecordedLesson(id: string, admin: AdminSession) {
  if (!/^rec[A-Za-z0-9]+$/.test(id)) return null;
  const row = await live(id);
  if (!row || !W.isTeaching(row) || row[1] > Date.now() || row[1] < Date.now() - L.AUDIO_KEEP_MS) return null;
  const names = W.teachersOf(row);
  if (admin.role !== "admin" && !names.includes(admin.scheduleName ?? "")) return null;
  return {
    _id: id, kind: "lesson", stage: "unrecorded", teacherName: names.join("、"), student: await studentName(row),
    studentIds: L.studentIds(row[3]), course: row[5], startAt: row[1], endAt: row[2], attempts: 0, audioVersion: 0,
  };
}

async function sign(id: string, admin: AdminSession, b: Record<string, any>) {
  const { fileName, sizeBytes, clientDurationSec, head64Hash, takeoverApp, baseVersion, isReplace } = b;
  if (
    !Array.isArray(b.expectedStudentIds) || b.expectedStudentIds.some((x: unknown) => typeof x !== "string" || !x.trim()) ||
    !Number.isSafeInteger(b.expectedGeneration) || b.expectedGeneration < 1 ||
    typeof b.expectedStudent !== "string" ||
    typeof fileName !== "string" ||
    !fileName.trim() ||
    /[\\/\x00-\x1f]/.test(fileName) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 1 ||
    typeof b.mimeType !== "string" ||
    (clientDurationSec !== null && (!Number.isInteger(clientDurationSec) || clientDurationSec < 0)) ||
    !Number.isSafeInteger(baseVersion) ||
    baseVersion < 0 ||
    typeof head64Hash !== "string" ||
    !HEX.test(head64Hash) ||
    typeof takeoverApp !== "boolean" ||
    typeof isReplace !== "boolean" ||
    !["auto", "put", "tus", "parts"].includes(b.mode ?? "auto")
  )
    return problem("BAD_BODY");
  const ext = fileName.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() ?? "";
  if (!SUPPORTED_AUDIO_EXTS.has(ext)) {
    const reason = ext ? `暂不支持 .${ext} 文件。` : "无法识别文件格式，";
    return fail(415, "UNSUPPORTED_FORMAT", reason + "请选 M4A、MP3、WAV、AAC、OGG(Opus)、FLAC、AMR、MP4 或 3GP 音频");
  }
  if (sizeBytes > L.MANUAL_MAX_BYTES)
    return fail(413, "FILE_TOO_LARGE", `文件 ${Math.ceil(sizeBytes / 1024 ** 2)} MB，超过 180 MB 上限。iPhone 语音备忘录开了「无损」时 2 小时会有几百 MB：到 设置 › App › 语音备忘录 › 音频质量 改成「压缩」；这一份可先转成 M4A 再传`);
  if (clientDurationSec > L.MANUAL_MAX_SEC) return fail(422, "TOO_LONG", "录音超过 5 小时上限，请剪辑后上传");
  const uploadMode = mode(sizeBytes);
  if (!uploadMode) return problem("NOT_UPLOADABLE", {}, "大文件上传暂不可用，请稍后再试");
  const [[d], row] = await Promise.all([
    pg<L.LessonDoc>(
      "GET",
      LESSONS,
      "_id=" + eq(id) + "&select=kind,stage,startAt,endAt,teacherOpenId,teacherName,audioVersion,audioSec,audioDeletedAt,mergedFileId,student,studentIds,generation,summary"
    ),
    live(id),
  ]);
  if (!row) return problem("NOT_FOUND");
  const names = W.teachersOf(row),
    mine = !!admin.scheduleName && names.includes(admin.scheduleName);
  if (!mine && admin.role !== "admin") return problem(d?.teacherOpenId === admin.openId ? "STALE" : "FORBIDDEN");
  if (row[9]) return problem("LESSON_CANCELLED");
  const now = Date.now();
  if (!W.isTeaching(row) || row[1] < now - L.AUDIO_KEEP_MS || row[1] > now || (d && d.kind !== "lesson")) return problem("NOT_UPLOADABLE");
  const ids = L.studentIds(row[3]);
  const student = await studentName(row);
  const existing = d?.stage === "removed" ? undefined : d;
  if ((!ids.length && !student.trim()) ||
      JSON.stringify(L.studentIds(b.expectedStudentIds)) !== JSON.stringify(ids) ||
      b.expectedStudent.trim() !== student.trim() ||
      (existing && !L.sameStudent(existing, ids))) return problem("STUDENT_CHANGED");
  if (b.expectedGeneration !== (d?.generation ?? 1)) return problem("STALE");
  if ((existing?.audioVersion ?? 0) !== baseVersion) return problem("STALE");
  if (existing && (existing.startAt < now - L.AUDIO_KEEP_MS || existing.startAt > now)) return problem("NOT_UPLOADABLE");
  const state = eligibility(d);
  if (!state.replace && !state.upload) return problem("NOT_UPLOADABLE");
  if (state.replace !== isReplace) return problem("STALE");
  if (state.waiting && !takeoverApp) return problem("TAKEOVER_REQUIRED");
  const own = mine && (!existing || existing.teacherOpenId === admin.openId);
  const teacher = own ? null : (await teachers()).find((t) => (existing ? t.openId === existing.teacherOpenId : t.scheduleName === names[0]));
  const teacherOpenId = own ? admin.openId : teacher?.openId,
    owner = own ? admin.scheduleName : teacher?.scheduleName;
  if (!teacherOpenId || !owner || !names.includes(owner)) return problem("STALE", {}, "课表归属老师已变化或未绑定飞书账号");
  const uploadId = "mu_" + randomBytes(16).toString("base64url"),
    objectKey = id + "/manual-" + uploadId + "." + ext;
  const expiresAt = now + L.DAY;
  const u: Upload = {
    studentIds: ids,
    uploadId,
    lessonId: id,
    objectKey,
    uploadMode,
    fileName: fileName.length > 120 ? fileName.slice(0, 119 - ext.length).replace(/[\uD800-\uDBFF]$/, "") + "." + ext : fileName,
    sizeBytes,
    ext,
    clientDurationSec,
    head64Hash,
    baseVersion: d?.audioVersion ?? 0,
    generation: b.expectedGeneration,
    isReplace,
    takeoverApp,
    teacherOpenId,
    actorOpenId: admin.self.openId,
    actorName: admin.self.name,
    lesson: metadata(row, owner, existing?.teacherName || teacher?.name || (admin.openId === admin.self.openId ? admin.name : owner), student),
    status: "signing",
    createdAt: now,
    updatedAt: now,
    expiresAt,
    attempts: 0,
    error: "",
    lockedUntil: 0,
  };
  const result = await pgRpc("create_manual_upload", { p_lesson_id: id, p_upload: u });
  if (result.error) {
    const busy = result.upload;
    return problem(result.error, busy && busy.generation === u.generation && busy.teacherOpenId === teacherOpenId && L.sameStudent(busy, ids) ? { upload: brief(busy), actorName: busy.actorName, mine: busy.actorOpenId === admin.self.openId } : {});
  }
  try {
    return json(200, { uploadId, objectKey, uploadMode, baseVersion, expiresAt, upload: present(u, admin), ...(await credentials(u)) });
  } catch {
    await transition(u, "cancelled");
    return signFailure();
  }
}

const fetchUpload = async (id: string, uid: string) =>
  (await pg<Upload>("GET", UPLOADS, "uploadId=" + eq(uid) + "&lessonId=" + eq(id) + "&select=" + publicFields))[0];
const transition = (u: Upload, action: string, patch = {}) =>
  pgRpc("manual_transition", {
    p_lesson_id: u.lessonId,
    p_upload_id: u.uploadId,
    p_owner: u.leaseOwner ?? null,
    p_action: action,
    p_patch: patch,
  });
const lease = () => randomBytes(16).toString("hex");
const held = (u: Upload) => "uploadId=" + eq(u.uploadId) + "&leaseOwner=" + eq(u.leaseOwner!) + "&select=uploadId";
const release = (u: Upload) => pg("PATCH", UPLOADS, held(u), { lockedUntil: 0, leaseOwner: null }, "return=minimal");
async function assemble(u: Upload, hash: string, signal: AbortSignal) {
  const keys = Array.from({ length: numParts(u) }, (_, i) => partKey(u, i + 1));
  if ((await objectSize(u.objectKey, signal)) !== u.sizeBytes) {
    const sizes = await Promise.all(keys.map((k) => objectSize(k, signal)));
    if (sizes.some((n, i) => n !== Math.min(L.MANUAL_PART_BYTES, u.sizeBytes - i * L.MANUAL_PART_BYTES))) return false;
    // 最终 PUT 成功但响应丢失时，下次确认仍须使用同一个整文件摘要。
    if (!(await pg("PATCH", UPLOADS, held(u), { assembledHash: hash }, "return=representation", signal)).length) return false;
    try {
      if ((await concatObjects(u.objectKey, keys, mime[u.ext] ?? "audio/" + u.ext, hash, signal)) !== u.sizeBytes) return false;
    } catch (e) {
      const { status, message } = e as Error & { status?: number };
      if (status === 404 || status === 416 || message.includes("校验值不一致")) return false;
      throw e;
    }
  } else if (u.assembledHash && u.assembledHash !== hash) return false;
  if (!(await removeObjects(keys, signal)))
    await pg(
      "POST",
      "classroom_audio_garbage",
      "",
      keys.map((objectKey) => ({ lessonId: u.lessonId, objectKey, reason: "parts" })),
      "return=minimal"
    );
  return true;
}
class IncompleteRange extends Error {}
class RangeBudgetExceeded extends Error {}
class WrongFile extends Error {}
async function checkFile(u: Upload, deadline: AbortSignal) {
  const total = AbortSignal.any([deadline, AbortSignal.timeout(30_000)]);
  let received = 0, calls = 0;
  const read = async (off: number, len: number) => {
    if (++calls > 64) throw new RangeBudgetExceeded();
    const end = off + len - 1;
    const res = await fetch(STORAGE() + "/object/authenticated/" + BUCKET + "/" + u.objectKey, {
      signal: AbortSignal.any([total, AbortSignal.timeout(8000)]),
      headers: { ...storageAuth(), Range: "bytes=" + off + "-" + end },
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 404 || res.status === 416) throw new IncompleteRange();
      throw new Error("存储核验失败 " + res.status);
    }
    const range = res.headers.get("content-range")?.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    const full = res.status === 200 && off === 0 && end + 1 === u.sizeBytes;
    const start = range ? Number(range[1]) : 0;
    const last = range ? Number(range[2]) : u.sizeBytes - 1;
    const size = last - start + 1;
    if (
      !(full || (res.status === 206 && range)) ||
      start > off || last < end || last >= u.sizeBytes ||
      (range && range[3] !== "*" && Number(range[3]) !== u.sizeBytes) ||
      (res.headers.has("content-length") && Number(res.headers.get("content-length")) !== size) ||
      !res.body
    ) {
      await res.body?.cancel();
      throw new IncompleteRange("存储未按范围返回录音");
    }
    // 网关可能向两侧扩展范围，只保留嗅探需要的字节。
    const data = new Uint8Array(len);
    let pos = start;
    const reader = res.body.getReader();
    try {
      while (pos <= end) {
        const { value: chunk, done } = await reader.read();
        if (done) throw new IncompleteRange("存储返回录音被截断");
        received += chunk.length;
        if (received > 4 * 1024 * 1024) throw new RangeBudgetExceeded();
        const lo = Math.max(off, pos), hi = Math.min(end + 1, pos + chunk.length);
        if (hi > lo) data.set(chunk.subarray(lo - pos, hi - pos), lo - off);
        pos += chunk.length;
        if (pos > last + 1) throw new IncompleteRange("存储返回录音过长");
      }
    } finally {
      await reader.cancel();
    }
    return data;
  };
  const head = await read(0, Math.min(65536, u.sizeBytes));
  if (sha256(Buffer.from(head)) !== u.head64Hash) throw new WrongFile();
  return (
    await sniffContainer(
      (off, len) => (off + len <= head.length ? Promise.resolve(head.subarray(off, off + len)) : read(off, len)),
      u.sizeBytes,
      u.ext
    )
  ).ok;
}
const committed = (u: Upload) => !["signing", "failed", "cancelled"].includes(u.status);
async function commit(u: Upload, admin: AdminSession, b: Record<string, any>) {
  if (committed(u)) return json(200, { upload: present(u, admin) });
  if (u.status !== "signing" || u.expiresAt <= Date.now()) return problem("STALE");
  if (b.sizeBytes !== u.sizeBytes) return problem("UPLOAD_INCOMPLETE");
  if (u.uploadMode === "parts" && (b.parts !== numParts(u) || typeof b.sha256 !== "string" || !HEX.test(b.sha256))) return problem("BAD_BODY");
  const owner = lease();
  const [won] = await pg("PATCH", UPLOADS, "uploadId=" + eq(u.uploadId) + "&status=eq.signing&lockedUntil=lt." + Date.now() + "&select=uploadId", {
    leaseOwner: owner,
    lockedUntil: Date.now() + LEASE_MS,
  });
  if (!won) {
    const latest = await fetchUpload(u.lessonId, u.uploadId);
    return committed(latest) ? json(200, { upload: present(latest, admin) }) : problem("UPLOAD_BUSY");
  }
  u.leaseOwner = owner;
  try {
    const deadline = AbortSignal.timeout(230_000);
    let valid = false;
    try {
      if ((u.uploadMode === "parts" && !(await assemble(u, b.sha256, deadline))) || (await objectSize(u.objectKey, deadline)) !== u.sizeBytes)
        return problem("UPLOAD_INCOMPLETE");
      valid = await checkFile(u, deadline);
    } catch (e) {
      if (e instanceof WrongFile) return problem("UPLOAD_INCOMPLETE", {}, "文件与所选不一致，请重新上传");
      if (e instanceof IncompleteRange) return problem("UPLOAD_INCOMPLETE");
      if (!(e instanceof RangeBudgetExceeded)) return fail(503, "STORAGE_UNAVAILABLE", "存储暂时无法核验录音，请稍后重试确认");
    }
    if (!valid) {
      await transition(u, "failed", { errorCode: "INVALID_CONTAINER", error: messages.INVALID_CONTAINER });
      return problem("INVALID_CONTAINER");
    }
    const row = await live(u.lessonId);
    const error = scheduleError(u, row, admin);
    if (error) {
      await transition(u, "cancelled", { errorCode: error, error: messages[error] });
      return problem(error);
    }
    const r = await transition(u, "uploaded", {
      lesson: metadata(row!, u.lesson.owner, u.lesson.teacherName, u.lesson.student),
      studentIds: L.studentIds(row![3]),
    });
    if (r.error) {
      if (r.error === "STUDENT_CHANGED") await transition(u, "cancelled", { errorCode: r.error, error: messages[r.error] });
      return problem(r.error);
    }
    u.leaseOwner = null;
    if ((await invokeSelf({ action: "ride", lessonIds: [], manualUploadIds: [u.uploadId] })) !== "ok") await processManualUpload(u.uploadId);
    return json(200, { upload: present(await fetchUpload(u.lessonId, u.uploadId), admin) });
  } finally {
    if (u.leaseOwner) await release(u);
  }
}

function validDuration(u: Upload, seconds?: number) {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0 || seconds > L.MANUAL_MAX_SEC) return false;
  if (u.clientDurationSec != null) return Math.abs(seconds - u.clientDurationSec) <= 5;
  const planned = (u.lesson.endAt - u.lesson.startAt) / 1000;
  const bitrate = u.sizeBytes * 8 / seconds;
  // 无本机时长时只允许接回与课长接近、码率可解释的已完成任务。
  return planned > 0 && Math.abs(seconds - planned) <= Math.max(300, planned * 0.25) && bitrate >= 4000 && bitrate <= 4_608_000;
}

// 收单凭据绑定的是这一次提交，不依赖易过期的处理租约。取消、人工重提、旧回调均不能覆盖新任务号。
export async function saveReceipt(uploadId: string, nonce: string, taskId: number) {
  if (!ID.test(uploadId) || !/^[a-f0-9]{32}$/.test(nonce) || !Number.isSafeInteger(taskId) || taskId <= 0) return;
  for (let n = 0; ; n++) {
    try {
      await pg("PATCH", UPLOADS, "uploadId=" + eq(uploadId) + "&submitNonce=" + eq(nonce) +
        "&status=eq.submitting&tencentSubmit=eq.started&asrTaskId=is.null&select=uploadId", {
        status: "transcribing", tencentSubmit: "ok", asrTaskId: taskId, updatedAt: Date.now(), error: "", errorCode: null,
      }, "return=minimal", AbortSignal.timeout(5000));
      return;
    } catch (error) {
      if (n >= 2 || /BAD_TASK|classroom_manual_task_id/.test((error as Error).message)) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * (n + 1)));
    }
  }
}

async function check(u: Upload, admin: AdminSession, b: Record<string, any>) {
  const now = Date.now();
  if (b.action !== undefined && admin.role !== "admin") return problem("FORBIDDEN");
  if (b.action !== undefined && !["resubmit", "attachTask"].includes(b.action)) return problem("BAD_BODY");
  if (b.action === "attachTask" && (!Number.isSafeInteger(b.taskId) || b.taskId <= 0)) return problem("BAD_TASK");
  const registered = b.action === "attachTask" && u.asrTaskId === b.taskId && u.tencentSubmit === "ok" && u.status === "transcribing";
  if (b.action && !registered && !unsure(u)) return problem("NOT_UNSURE");
  const rate = (at: number) => {
    const retryAfterSec = Math.max(1, Math.ceil((at + 30000 - now) / 1000));
    return problem("RATE_LIMITED", { retryAfterSec }, "刚检查过，" + retryAfterSec + " 秒后再试");
  };
  if (u.checkedAt && u.checkedAt > now - 30000) return rate(u.checkedAt);
  const filter = "uploadId=" + eq(u.uploadId) + "&select=uploadId";
  if (!(await pg("PATCH", UPLOADS, filter + "&or=(checkedAt.is.null,checkedAt.lte." + (now - 30000) + ")", { checkedAt: now })).length)
    return rate(now);
  if (b.action && !registered) {
    if (b.action === "attachTask") {
      const data = await (await asrApi()).DescribeTaskStatus({ TaskId: b.taskId }).then(
        (r) => r.Data,
        () => null
      );
      if (
        !data ||
        data.Status !== 2 || (data.TaskId != null && data.TaskId !== b.taskId) ||
        !validDuration(u, data.AudioDuration)
      )
        return problem("BAD_TASK");
      const used = await Promise.all([LESSONS, UPLOADS, VERSIONS].map(table =>
        pg("GET", table, "asrTaskId=" + eq(b.taskId) + "&select=asrTaskId&limit=1")));
      if (used.some(rows => rows.length)) return problem("BAD_TASK");
      // 时长和未占用只能排除错单。仅收单响应或带本次 nonce 的回调可登记任务号。
      return problem("UNVERIFIED_TASK");
    }
    const saved = await pg("PATCH", UPLOADS, filter + "&status=eq.submitting&tencentSubmit=eq.started&asrTaskId=is.null&lockedUntil=lt." + now, {
      tencentSubmit: "failed", updatedAt: now, submitNonce: null,
    });
    if (!saved.length) return problem("NOT_UNSURE");
  }
  await processManualUpload(u.uploadId);
  return json(200, { upload: present(await fetchUpload(u.lessonId, u.uploadId), admin) });
}

export async function route(action: string, id: string, event: HttpEvent, admin: AdminSession) {
  if (!/^rec[A-Za-z0-9]+$/.test(id)) return problem("NOT_UPLOADABLE");
  const b = jsonBody(event);
  if (!b || typeof b !== "object" || Array.isArray(b)) return problem("BAD_BODY");
  if (action === "sign") return sign(id, admin, b);
  if (["version-preview", "rollback", "remove"].includes(action)) {
    const doc = await getRow<L.LessonDoc>(LESSONS, id);
    if (!doc) return problem("NOT_FOUND");
    if (!(await canOpen(admin, doc))) return problem("FORBIDDEN");
    if (action === "version-preview") return preview(event, doc, event.queryStringParameters?.slot ?? "");
    if (
      typeof b.expectedEditHash !== "string" ||
      !HEX.test(b.expectedEditHash) ||
      (action === "rollback" ? [b.expectedAudioVersion, b.expectedTargetVersion] : [b.expectedAudioVersion]).some(v => !Number.isSafeInteger(v) || v < 0 || v > 2147483647) ||
      (action === "rollback" && !["original", "previous"].includes(b.slot))
    )
      return problem("BAD_BODY");
    const r = await pgRpc(action === "rollback" ? "rollback_lesson_version" : "remove_manual_upload", {
      p_lesson_id: id,
      p_expected_edit_hash: b.expectedEditHash,
      p_report: JSON.stringify(doc.report ?? null),
      p_expected_audio_version: b.expectedAudioVersion,
      ...(action === "rollback" ? { p_slot: b.slot, p_expected_target_version: b.expectedTargetVersion } : {}),
    });
    if (r.error) return problem(r.error, {}, r.message);
    if (action === "rollback") await sendReview(id);
    return json(200, r);
  }
  if (typeof b.uploadId !== "string" || !ID.test(b.uploadId)) return problem("BAD_BODY");
  const u = await fetchUpload(id, b.uploadId);
  if (!u) return problem("NOT_FOUND");
  const actor =
    u.actorOpenId === admin.self.openId &&
    (admin.role === "admin" ||
      u.actorOpenId === admin.openId ||
      u.teacherOpenId === admin.openId ||
      u.lesson.teachers.includes(admin.scheduleName ?? ""));
  if (action === "cancel" || action === "check") {
    if (!actor && admin.role !== "admin" && u.teacherOpenId !== admin.openId) return problem("FORBIDDEN");
    if (action === "check") return check(u, admin, b);
    if (u.status === "published") return problem("ALREADY_PUBLISHED");
    if (u.status !== "cancelled") {
      const result = await transition(u, "cancelled");
      if (result.error) {
        const latest = await fetchUpload(id, u.uploadId);
        if (latest.status !== "cancelled") return problem(result.error);
      }
    }
    return json(200, { ok: true, upload: present(await fetchUpload(id, u.uploadId), admin) });
  }
  if (!actor) return problem("FORBIDDEN");
  if (action === "commit") return commit(u, admin, b);
  if (u.status !== "signing" || u.expiresAt <= Date.now()) return problem("STALE", { upload: present(u, admin) });
  if (
    u.uploadMode === "parts"
      ? b.kind !== "part" || !Number.isInteger(b.part) || b.part < 1 || b.part > numParts(u)
      : b.kind !== u.uploadMode + "-renew"
  )
    return problem("BAD_BODY");
  const part = u.uploadMode === "parts" ? b.part : undefined;
  const key = part ? partKey(u, part) : u.objectKey;
  const expected = part ? Math.min(L.MANUAL_PART_BYTES, u.sizeBytes - (part - 1) * L.MANUAL_PART_BYTES) : u.sizeBytes;
  const complete = async () => u.uploadMode !== "tus" && await objectSize(key, AbortSignal.timeout(5000)) === expected;
  const already = () => json(200, { alreadyUploaded: true, ...(part ? { partKey: key } : {}) });
  if (await complete().catch(() => false)) return already();
  try {
    return json(200, await credentials(u, part));
  } catch (e) {
    if (u.uploadMode !== "tus" && ((e as { code?: string }).code === "STORAGE_KEY_ALREADY_EXISTS" ||
        await complete().catch(() => false))) return already();
    return signFailure();
  }
}

const failures = {
  EMPTY_RECORDING: "录音里几乎没有说话声，没法生成总结。请确认选对了文件。",
  ASR_REJECTED: "腾讯云识别拒收了这份录音（可能是立体声或格式特殊）。请导出为单声道 M4A / MP3 再试。",
  ASR_FAILED: "转文字失败，已自动重试 3 次。可以换一个文件重新上传。",
  SUMMARY_FAILED: "总结生成失败，已自动重试 3 次。请稍后点「检查进度」，或联系管理员。",
  OBJECT_MISSING: "云端没收到完整文件，请重新上传。",
};
const pending =
  "status=in.(uploaded,submitting,transcribing,summarizing,failed)&attempts=lt.3" +
  "&or=(tencentSubmit.is.null,tencentSubmit.neq.started,asrTaskId.not.is.null)&lockedUntil=lt.";
export async function pendingIds(now: number, limit: number) {
  const rows = await pg("GET", UPLOADS, pending + now + "&select=uploadId&order=updatedAt.asc&limit=" + limit);
  return rows.map((r) => r.uploadId as string);
}
export async function processIds(ids: unknown, deadline: number) {
  if (!Array.isArray(ids)) return;
  for (const id of new Set(ids)) {
    if (Date.now() >= deadline) break;
    if (typeof id === "string" && ID.test(id)) await processManualUpload(id);
  }
}
export async function processManualUpload(uploadId: string) {
  const owner = lease(),
    now = Date.now();
  if (!ID.test(uploadId)) return;
  const [won] = await pg("PATCH", UPLOADS, "uploadId=" + eq(uploadId) + "&" + pending + now + "&select=uploadId", {
    leaseOwner: owner,
    lockedUntil: now + LEASE_MS,
  });
  if (!won) return;
  const [u] = await pg<Upload>("GET", UPLOADS, "uploadId=" + eq(uploadId) + "&leaseOwner=" + eq(owner));
  if (!u || u.leaseOwner !== owner) return;
  if (!L.isValidLessonAudioKey(u.lessonId, u.objectKey)) {
    await transition(u, "failed", { errorCode: "OBJECT_MISSING", error: failures.OBJECT_MISSING });
    return;
  }
  const patch = async (values: Record<string, unknown>, filter = "") => {
    const [saved] = await pg("PATCH", UPLOADS, held(u) + filter, { ...values, updatedAt: Date.now() });
    if (!saved) throw new Error("LEASE_LOST");
    Object.assign(u, values);
  };
  const stop = (errorCode: keyof typeof failures, error = failures[errorCode]) => transition(u, "failed", { errorCode, error });
  let failure: keyof typeof failures = "ASR_FAILED";
  let later = false;
  try {
    if (u.status === "summarizing" && !u.transcript) {
      await stop("SUMMARY_FAILED");
      return;
    }
    if (!u.transcript && !u.asrTaskId) {
      if (u.tencentSubmit === "started") return;
      if ((await objectSize(u.objectKey)) !== u.sizeBytes) {
        await stop("OBJECT_MISSING");
        return;
      }
      const nonce = lease();
      await patch({ status: "submitting", tencentSubmit: "started", submitNonce: nonce }, "&asrTaskId=is.null&or=(tencentSubmit.is.null,tencentSubmit.eq.failed)");
      let task;
      try {
        task = await submitAsr({ _id: u.lessonId }, u.objectKey, u.uploadId, nonce);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (!code || /^(E[A-Z_]+|UND_ERR_.*)$/.test(code) || /timeout|network|socket|abort/i.test(code)) return;
        failure = "ASR_REJECTED";
        await patch({ tencentSubmit: "failed" });
        throw e;
      }
      try {
        await saveReceipt(uploadId, nonce, task.asrTaskId);
      } catch {
        const receipt = { uploadId, nonce, taskId: task.asrTaskId };
        if (await invokeSelf({ action: "manualReceipt", receipt }) !== "ok")
          await saveReceipt(uploadId, nonce, task.asrTaskId).catch(() => console.error("手动转写收单待核对", uploadId, task.asrTaskId));
      }
      return;
    }
    if (!u.transcript) {
      const { Data: data } = await (await asrApi()).DescribeTaskStatus({ TaskId: u.asrTaskId! });
      if (!data || (data.TaskId != null && data.TaskId !== u.asrTaskId)) throw new Error("ASR_FAILED");
      if (data.Status === 3) {
        await patch({ status: "submitting", asrTaskId: null, tencentSubmit: "failed" });
        throw new Error("ASR_FAILED");
      }
      if (data.Status !== 2) return;
      if (data.AudioDuration == null || !Number.isFinite(data.AudioDuration) || data.AudioDuration < 0) throw new Error("NO_DURATION");
      const audioSec = Math.round(data.AudioDuration);
      await patch({ audioSec });
      if (audioSec > L.MANUAL_MAX_SEC) {
        await stop("ASR_REJECTED", "录音超过 5 小时上限，请剪辑后上传");
        return;
      }
      const text = L.formatTranscript(data.ResultDetail, data.Result ?? "");
      if (L.isEmptyRecording(audioSec, text, "lesson")) {
        await stop("EMPTY_RECORDING");
        return;
      }
      await patch({ transcript: await withRoles(text), status: "summarizing", attempts: 0, errorCode: null, error: "" });
    }
    failure = "SUMMARY_FAILED";
    if (!u.summary || !u.report || !L.archiveUsable(u.archive, u.transcript)) {
      const doc: Pick<L.LessonDoc, "_id" | "summaryModel"> = { _id: u.lessonId, summaryModel: u.summaryModel };
      const { prompts, version, styleAt } = await lessonPrompts(u.teacherOpenId);
      const run = new ReportRun(L.archiveSrc(JSON.stringify([uploadId, u.transcript, prompts, L.ARCHIVE_RULES])),
        u.reportRun, reportRun => patch({ reportRun, summaryModel: doc.summaryModel }), remaining, true);
      const model = reportModel(doc, true, run.state);
      if (!L.archiveUsable(u.archive, u.transcript, prompts.rules)) {
        const archive = await run.extract(u.transcript!, prompts, model, u.audioSec ?? 0);
        run.state.blocks = {};
        // 只清理手动任务中的旧候选，避免写作失败后把旧正文和新档案一起发布。
        await patch({ archive, summary: null, report: null, reportRun: run.state, summaryModel: doc.summaryModel });
      }
      if (!L.learnSegments(u.archive!).length) {
        await stop("EMPTY_RECORDING", "没有可用于生成课堂总结的学习环节");
        return;
      }
      const out = await writeReport(metaOf(u.lesson), u.archive!, prompts, model, [u.transcript!], run);
      await patch({ status: "summarizing", error: "", errorCode: null, summary: out.parentSummary, reportRun: null, report: { ...out.report, gapMinutes: 0 },
        promptVersion: version, styleAt, summaryModel: doc.summaryModel ?? null });
    }
    // 飞书暂时不可用时保留已完成报告，等待下一轮兜底。
    const row = await live(u.lessonId).catch(() => undefined);
    if (row === undefined) return;
    const reason = scheduleError(u, row);
    if (reason) {
      await transition(u, "cancelled", { errorCode: reason, error: messages[reason] });
      return;
    }
    const result = await pgRpc("publish_manual_upload", {
      p_lesson_id: u.lessonId,
      p_upload_id: uploadId,
      p_owner: owner,
      p_token: randomBytes(24).toString("base64url"),
      p_prompt: u.promptVersion ?? null,
      p_style: u.styleAt ?? null,
      p_model: u.summaryModel ?? null,
    });
    if (result.error === "STUDENT_CHANGED") {
      await transition(u, "cancelled", { errorCode: result.error, error: messages[result.error] });
      return;
    }
    if (result.error) throw new Error(result.error);
    u.status = "published";
    const published = await getRow<L.LessonDoc>(LESSONS, u.lessonId);
    if (published && published.audioVersion === result.audioVersion) await Promise.allSettled([sendNotice(published), sendReview(u.lessonId)]);
  } catch (error) {
    if (u.status === "published" || (error as Error).message === "LEASE_LOST" || (u.tencentSubmit === "started" && !u.asrTaskId)) return;
    if (error instanceof NeedMoreTime) {
      later = true;
      return;
    }
    const attempts = u.attempts + 1;
    if (error instanceof ReviewRequired) await stop(failure, error.message);
    else if (attempts >= L.MAX_ATTEMPTS) await stop(failure);
    else await patch({ attempts, errorCode: failure, error: "处理暂时失败，将自动重试" }).catch(e => {
      if ((e as Error).message !== "LEASE_LOST") throw e;
    });
  } finally {
    if (u.status !== "published") await release(u);
    if (later) await invokeSelf({ action: "ride", lessonIds: [], manualUploadIds: [uploadId] });
  }
}

export async function callback(id: string, uid?: string, taskId?: number, nonce?: string) {
  if (uid && !ID.test(uid)) return true;
  for (let i = 0; i < 12; i++) {
    const [u] = await pg<Upload>(
      "GET",
      UPLOADS,
      "lessonId=" +
        eq(id) +
        (uid ? "&uploadId=" + eq(uid) : "&status=in.(submitting,transcribing,summarizing)") +
        "&select=uploadId,status,lockedUntil,tencentSubmit,asrTaskId&limit=1"
    );
    if (!u || !["submitting", "transcribing", "summarizing"].includes(u.status)) return !!uid || u?.status === "cancelled";
    if (u.status === "submitting" && !u.asrTaskId && u.tencentSubmit !== "started") return !!uid;
    if (i === 0 && uid && nonce && taskId && u.status === "submitting" && !u.asrTaskId)
      await saveReceipt(uid, nonce, taskId);
    if (u.lockedUntil < Date.now()) {
      await processManualUpload(u.uploadId);
      return true;
    }
    if (u.status === "summarizing") return true;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  return true;
}
