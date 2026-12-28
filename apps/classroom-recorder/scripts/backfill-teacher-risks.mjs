#!/usr/bin/env node
/**
 * 上线一次性补跑脚本：给最近 30 天（version >= 2）已完成的复盘补跑老师端 3 路复查标记。
 * 只在原始 findings jsonb 上按 id 合并 { teacher, teacherType, keyLines } 与 usage.teacherReview，
 * 绝不重新跑主分析、不改动 id/priority/category/title/check/evidence，不影响 /fupan/ 与 fupan_decisions。
 *
 * 用法（须先经用户确认再执行）：
 *   node scripts/backfill-teacher-risks.mjs --dry-run   # 只检查统计，不调模型不写库
 *   node scripts/backfill-teacher-risks.mjs             # 正式补跑（支持断点续跑，跳过 ok/none）
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

const envFile = path.join(appRoot, "server.env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const { parseTranscript, batches, verifyForTeacher, isTeacherCandidate, hash } = require(
  path.join(appRoot, "functions/classroom-api/review/analyze.cjs"),
);
const { rest, matchSourceTranscript, TABLE } = require(
  path.join(appRoot, "functions/classroom-api/review/jobs.cjs"),
);

const DRY_RUN = process.argv.includes("--dry-run");
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.BACKFILL_CONCURRENCY || 4)));
const AUDIO_KEEP_MS = 30 * 24 * 3_600_000;
const eq = (s) => "eq." + encodeURIComponent(s);

async function main() {
  if (!DRY_RUN && new URL(process.env.AI_BASE_URL || "").origin !== "https://api.deepseek.com") {
    throw new Error("AI_BASE_URL 必须指向 https://api.deepseek.com");
  }
  const since = Date.now() - AUDIO_KEEP_MS;
  const lessons = [];
  for (let offset = 0; ; offset += 500) {
    const page = await rest(
      "classroom_lessons",
      `startAt=gt.${since}&audioDeletedAt=is.null&kind=in.(lesson,adhoc)&select=_id,student,teacherName,transcript,rawTranscript&order=startAt.desc&limit=500&offset=${offset}`,
    );
    lessons.push(...page);
    if (page.length < 500) break;
  }
  const byId = new Map(lessons.map((l) => [l._id, l]));
  const ids = [...byId.keys()];
  const reviews = [];
  for (let i = 0; i < ids.length; i += 40) {
    const chunk = ids.slice(i, i + 40).map(encodeURIComponent).join(",");
    const rows = await rest(
      "fupan_current_reviews",
      `lesson_id=in.(${chunk})&status=eq.done&version=gte.2&select=lesson_id,source_hash,version,findings,usage`,
    );
    reviews.push(...rows);
  }

  const todo = reviews.filter((r) => {
    const st = r.usage?.teacherReview;
    return st !== "ok" && st !== "none";
  });

  console.log(`近 30 天未删音课程 ${lessons.length} 节，当前已完成 v2+ 复盘 ${reviews.length} 节，待补跑 ${todo.length} 节${DRY_RUN ? "（dry-run）" : ""}`);
  if (DRY_RUN) {
    const withCand = todo.filter((r) => Array.isArray(r.findings) && r.findings.some(isTeacherCandidate)).length;
    console.log(`其中含候选（紧急 / 重要·课堂用语）${withCand} 节，0 候选 ${todo.length - withCand} 节`);
    return;
  }

  let cursor = 0;
  const stats = { ok: 0, none: 0, skippedHash: 0, failed: 0, keptItems: 0 };

  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < todo.length) {
        const review = todo[cursor++];
        const doc = byId.get(review.lesson_id);
        if (!doc) continue;
        const findings = Array.isArray(review.findings) ? review.findings : [];
        const usage = { ...(review.usage || {}) };
        const key =
          `lesson_id=${eq(review.lesson_id)}&source_hash=${eq(review.source_hash)}&version=eq.${review.version}&status=eq.done&select=lesson_id`;

        if (!findings.some(isTeacherCandidate)) {
          // 0 候选的历史课绝不会出现 teacher: true，无需发无意义的 PATCH 写库（省数百次 PostgREST 写入与资源点）
          stats.none++;
          continue;
        }

        const matched = matchSourceTranscript(doc, review.source_hash);
        if (!matched || hash(matched) !== review.source_hash) {
          console.warn("[skip-hash-mismatch]", review.lesson_id, review.source_hash);
          stats.skippedHash++;
          continue;
        }

        try {
          const lines = parseTranscript(matched);
          const names = [doc.teacherName, doc.student]
            .filter((n) => typeof n === "string" && n.trim().length > 1)
            .map((n) => n.trim());
          const maskedGroups = batches(lines, names);
          const updated = await verifyForTeacher(findings, lines, maskedGroups, usage, Date.now() + 180_000);
          if (usage.teacherReview !== "ok") {
            stats.failed++;
            console.warn("[backfill-failed]", review.lesson_id, usage.teacherReview, usage.teacherReviewError);
            continue;
          }
          // 精确按 id 合入 teacher/teacherType/keyLines，不改动任何既有主管字段
          const markById = new Map(
            updated
              .filter((f) => f.teacher === true && ["A", "B", "C"].includes(f.teacherType))
              .map((f) => [f.id, { teacher: true, teacherType: f.teacherType, keyLines: f.keyLines }]),
          );
          const mergedFindings = findings.map((orig) => {
            const m = markById.get(orig.id);
            return m ? { ...orig, ...m } : orig;
          });
          await rest(TABLE, key, "PATCH", { findings: mergedFindings, usage });
          stats.ok++;
          stats.keptItems += markById.size;
          console.log(`[ok] ${review.lesson_id} 保留 ${markById.size} 条`);
        } catch (err) {
          stats.failed++;
          console.error("[backfill-error]", review.lesson_id, err instanceof Error ? err.message : String(err));
        }
      }
    }),
  );

  console.log("补跑完成：", JSON.stringify(stats));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
