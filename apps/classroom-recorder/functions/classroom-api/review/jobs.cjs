const { randomUUID } = require("node:crypto");
const { analyze, hash } = require("./analyze.cjs");
const VERSION = 2;
const TABLE = "classroom_content_reviews";
const eq = (s) => "eq." + encodeURIComponent(s);
async function rest(table, query, method = "GET", body) {
  const r = await fetch(
    "https://" +
      process.env.CLOUDBASE_ENV_ID +
      ".api.tcloudbasegateway.com/v1/rdb/rest/" +
      table +
      "?" +
      query,
    {
      method,
      headers: {
        authorization: "Bearer " + process.env.CLOUDBASE_API_KEY,
        "content-type": "application/json",
        prefer: "return=representation",
        "accept-profile": "public",
        "content-profile": "public",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!r.ok) throw Error("DATABASE_" + r.status);
  return r.json();
}

/** 毒丸自清理：课程变为 meeting/merged、无来源指纹、或二次编辑导致原文指纹无法匹配时，作废待办，杜绝无限重试 */
async function supersedeOpenJobs(id) {
  await rest(
    TABLE,
    "lesson_id=" + eq(id) + "&status=in.(pending,running,failed)&select=status",
    "PATCH",
    { status: "superseded", lease: null },
  );
  return { status: "superseded" };
}

function matchSourceTranscript(doc, sourceHash) {
  if (doc.rawTranscript && doc.rawTranscript.trim() && hash(doc.rawTranscript) === sourceHash) return doc.rawTranscript;
  if (doc.transcript && doc.transcript.trim() && hash(doc.transcript) === sourceHash) return doc.transcript;
  return null;
}

async function processReview(id, deadline = Date.now() + 240_000) {
  const [[doc], [src]] = await Promise.all([
    rest("classroom_lessons", "_id=" + eq(id) + "&select=kind,transcript,rawTranscript,student,teacherName"),
    rest("fupan_sources", "lesson_id=" + eq(id) + "&select=source_hash"),
  ]);
  if (!doc || ["meeting", "merged"].includes(doc.kind) || !src?.source_hash) {
    return supersedeOpenJobs(id);
  }
  const matched = matchSourceTranscript(doc, src.source_hash);
  if (!matched) {
    return supersedeOpenJobs(id);
  }
  const h = src.source_hash,
    now = new Date().toISOString();
  const key = "lesson_id=" + eq(id) + "&source_hash=" + eq(h) + "&version=eq." + VERSION;
  const [job] = await rest(TABLE, key + "&select=status,available_at,attempts");
  if (!job) return { status: "not_queued" };
  if (
    !["pending", "running", "failed"].includes(job.status) ||
    job.attempts >= 4 ||
    Date.parse(job.available_at) > Date.now()
  )
    return { status: job.status };
  const lease = randomUUID();
  const claimed = await rest(
    TABLE,
    key +
      "&status=" +
      eq(job.status) +
      "&attempts=eq." +
      job.attempts +
      "&available_at=lte." +
      encodeURIComponent(now) +
      "&select=status",
    "PATCH",
    {
      lease,
      status: "running",
      attempts: job.attempts + 1,
      available_at: new Date(Date.now() + 8 * 60000).toISOString(),
    },
  );
  if (!claimed.length) return { status: "busy" };
  const guard = key + "&lease=" + eq(lease) + "&select=status";
  try {
    const result = await analyze({ ...doc, transcript: matched }, deadline);
    const saved = await rest(TABLE, guard, "PATCH", {
      ...result,
      status: "done",
      lease: null,
      error_code: null,
      completed_at: new Date().toISOString(),
    });
    if (!saved.length) return { status: "superseded" };
    return { status: "done", count: result.findings.length, usage: result.usage };
  } catch (err) {
    const message = String(err.message);
    const code =
      /^(MODEL_(HTTP_\d+|SCHEMA|EVIDENCE|INCOMPLETE|ENDPOINT)|TRANSCRIPT_FORMAT|DATABASE_\d+)$/.test(message)
        ? message
        : err instanceof SyntaxError
          ? "MODEL_JSON"
          : "REQUEST_ERROR";
    await rest(TABLE, guard, "PATCH", {
      status: "failed",
      lease: null,
      error_code: code,
      available_at: new Date(Date.now() + 15000 * (job.attempts + 1)).toISOString(),
    });
    throw Error(code);
  }
}
module.exports = { rest, processReview, matchSourceTranscript, TABLE, VERSION };
