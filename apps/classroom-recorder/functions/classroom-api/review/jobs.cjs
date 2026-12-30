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

function matchSourceTranscript(doc, sourceHash) {
  const prefix = doc.generation > 1 ? doc.generation + ":" : "";
  if (doc.rawTranscript && doc.rawTranscript.trim() && hash(prefix + doc.rawTranscript.trim()) === sourceHash) return doc.rawTranscript;
  if (doc.transcript && doc.transcript.trim() && hash(prefix + doc.transcript) === sourceHash) return doc.transcript;
  return null;
}

async function processReview(id, deadline = Date.now() + 240_000) {
  const lease = randomUUID();
  const doc = await rest("rpc/claim_classroom_review", "", "POST", { p_id: id, p_version: VERSION, p_lease: lease });
  if (!doc) return { status: "not_queued" };
  const guard = "lesson_id=" + eq(id) + "&source_hash=" + eq(doc.source_hash) + "&version=eq." + VERSION +
    "&lesson_generation=eq." + (doc.generation ?? 1) + "&status=eq.running&lease=" + eq(lease) + "&select=status";
  const matched = matchSourceTranscript(doc, doc.source_hash);
  if (!matched) {
    await rest(TABLE, guard, "PATCH", { status: "superseded", lease: null });
    return { status: "superseded" };
  }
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
      available_at: new Date(Date.now() + 15000 * doc.attempts).toISOString(),
    });
    throw Error(code);
  }
}
module.exports = { rest, processReview, matchSourceTranscript, TABLE, VERSION };
