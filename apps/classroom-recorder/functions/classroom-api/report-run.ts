import * as L from "../../src/server/logic";
import { ArchiveError, MissingContent, checkInput } from "../../src/server/report-evidence";

export class ReviewRequired extends Error {
  constructor(reason: string) {
    super("待核对：" + reason);
    console.warn("报告生成", { code: "REVIEW_REQUIRED", reason });
  }
}
export class NeedMoreTime extends Error {}

type Issue = { code: string; reason: string };
export type RunState = {
  key: string;
  tries: Record<string, number>;
  blocks: Record<string, string>;
  issues?: Record<string, Issue>;
  fallback?: boolean;
  writingRetry?: L.WritingRetryState;
  chapterRepair?: { problem: string; chapters: L.Chapter[] };
  draft?: Awaited<ReturnType<typeof L.writeSummary>>;
};

// JSON 解析异常和上游错误正文可能包含转写或模型输出，只取已知的错误类别。
function diagnose(error: unknown, parsing: boolean): Issue {
  if (parsing) {
    if (error instanceof ArchiveError) return { code: "ARCHIVE", reason: error.message };
    return { code: "JSON", reason: "请输出完整的档案 JSON" };
  }
  const message = error instanceof Error ? error.message : "";
  const status = message.match(/^(?:(?:大模型|step-5 )调用失败：|HTTP )?([45]\d\d)\b/)?.[1];
  if (status) return { code: "HTTP_" + status, reason: "模型请求失败 " + status };
  if (error instanceof Error && ["TimeoutError","AbortError"].includes(error.name))
    return { code: "TIMEOUT", reason: "模型请求超时" };
  if (/^(模型输出被截断|step-5 调用失败：200 length)/.test(message))
    return { code: "TRUNCATED", reason: "模型输出被截断" };
  if (message === "模型未返回正文（含安全计数）") return { code: "EMPTY_WITH_SAFETY", reason: message };
  if (error instanceof SyntaxError) return { code: "INVALID_RESPONSE", reason: "模型接口未返回有效 JSON" };
  if (/^(?:大模型|step-5 )调用失败：200\b/.test(message)) return { code: "EMPTY_RESPONSE", reason: "模型未返回正文" };
  return { code: "TRANSPORT", reason: "模型请求失败" };
}

const unit = (key: string) => key === "writing" ? "写作" : key === "chapters" ? "归章" : "第 " + key.split("/")[1] + " 块";

/** 一份生成任务的实际模型请求。初次、重发、换模型和跨调用续跑共享额度。 */
export class ReportRun {
  state: RunState;
  constructor(
    key = "", previous?: RunState | null,
    private save: (run: RunState) => Promise<void> = async () => {},
    private remaining: () => number = () => Infinity,
    private deferTransportRetry = false,
  ) {
    this.state = previous?.key === key ? previous : { key, tries: {}, blocks: {} };
  }

  private failed(key: string, issue: Issue) {
    (this.state.issues ??= {})[key] = issue;
    this.state.fallback = true;
    console.warn("报告生成", { unit: unit(key), attempt: this.state.tries[key], ...issue });
  }

  private async reserve(keys: string[], isExtract = false) {
    const { tries, issues } = this.state;
    // 合并课的源课也共享最多四次提取补发；单块上限 2 次天然约束小课补发次数；写作和归章各保留一次。
    const used = Object.keys(tries).filter(k => k.includes("/") && tries[k] >= 2).length;
    const left = Math.max(0, 4 - used);
    const retries = keys.filter(k => tries[k]);
    const unitExhausted = retries.some(k => tries[k] >= 2);
    if (unitExhausted || (isExtract && retries.length > left)) {
      await this.save(this.state);
      const reasons = retries.map(k => unit(k) + " " + (issues?.[k]?.reason ?? "未取得有效结果"));
      throw new ReviewRequired((!unitExhausted && isExtract ? "提取补发剩余 " + left + " 次，" : "") + reasons.join("；"));
    }
    if (this.remaining() < 40_000) {
      await this.save(this.state);
      throw new NeedMoreTime();
    }
    for (const k of keys) tries[k] = (tries[k] ?? 0) + 1;
    await this.save(this.state);
  }

  // 写作和章节本身各有一次格式修复机会。传输失败的补发也占用同一个名额。
  model(key: "writing" | "chapters", chat: L.Chat): L.Chat {
    let returned = false;
    return async (...args) => {
      if (returned) this.failed(key, { code: "CONTENT", reason: "首次输出未通过内容校验" });
      for (;;) {
        await this.reserve([key]);
        try {
          const raw = await chat(...args);
          returned = true;
          return raw;
        } catch (e) {
          if (e instanceof NeedMoreTime) throw e;
          const issue = diagnose(e, false);
          this.failed(key, issue);
          if (!this.deferTransportRetry && this.state.tries[key] < 2) continue;
          await this.save(this.state);
          if (this.state.tries[key] >= 2) throw new ReviewRequired(unit(key) + " " + issue.reason);
          throw new Error(issue.reason);
        }
      }
    };
  }

  write(meta: L.PromptMeta, archive: L.Archive, prompts: L.Prompts, chat: L.Chat, sources: string[]) {
    return L.writeSummary(this.model("writing", chat), meta, archive, prompts, sources, this.state, async error => {
      // 只保存固定分类。异常正文可能含学生原话、主题词或模型输出。
      const message = error instanceof Error ? error.message : "";
      const reason = error instanceof MissingContent
        ? ({ parentSummary: "家长总结", report: "学情报告", both: "家长总结和学情报告" })[error.field] + "缺少教学主题"
        : /^最小公倍数与题目不符/.test(message) ? "最小公倍数与题目不符"
        : /私事|联系方式/.test(message) ? "含非教学私事或联系方式"
        : /JSON/.test(message) ? "JSON 格式错误"
        : /^学生知识点|学生掌握/.test(message) ? "知识点与学生作答依据不符"
        : /^缺少 report(?:$|\.)|^report\./.test(message) ? "学情报告缺失或格式错误"
        : /^(?:缺少 )?parentSummary/.test(message) ? "家长总结缺失或格式错误"
        : "正文未通过内容校验";
      this.failed("writing", { code: "CONTENT", reason: "最终输出" + reason });
      await this.save(this.state);
    });
  }

  async extract(text: string, prompts: L.Prompts, chat: L.Chat, seconds = 0, source = "lesson") {
    const chunks = L.splitTranscriptForArchive(text, seconds);
    let fragments: ReturnType<typeof checkInput>;
    try { fragments = checkInput(text, chunks); }
    catch (e) { throw new ReviewRequired((e as Error).message); }
    const { blocks } = this.state;
    const keys = chunks.map((chunk,i) => source + "/" + (i + 1) + "/" + L.archiveSrc(chunk));
    const pending = chunks.flatMap((_,i) => blocks[keys[i]] ? [] : [i]);
    for (let offset = 0; offset < pending.length; offset += 4) {
      let batch = pending.slice(offset, offset + 4);
      while (batch.length) {
        await this.reserve(batch.map(i => keys[i]), true);
        const results = await Promise.allSettled(batch.map(async i => {
          const key = keys[i];
          const prior = this.state.issues?.[key];
          const hint = prior && (prior.code === "ARCHIVE" || prior.code === "JSON") ? prior.reason : "";
          const prompt = L.archivePrompt(chunks[i], prompts.rules, hint);
          let parsing = false;
          try {
            const raw = await chat([{ role: "user", content: prompt }], true, 8000);
            parsing = true;
            // 只暂存校验通过的纠错短引，合并时依据全课行号重新绑定。
            const quotes = new Map<L.Segment, string>();
            const a = L.parseArchive(raw, chunks[i], quotes);
            const time = (t: number) => Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
            const item = (v: L.Archive["facts"][number]) => ({ ...v, time: time(v.time) });
            blocks[key] = JSON.stringify({
              segments: a.segments.map(s => ({ ...s, quote: quotes.get(s), start: time(s.start), end: time(s.end) })),
              moments: a.moments.map(item), facts: a.facts.map(item),
            });
            delete this.state.issues?.[key];
          } catch (e) {
            if (!(e instanceof NeedMoreTime)) this.failed(key, diagnose(e, parsing));
            throw e;
          }
        }));
        for (const result of results) {
          if (result.status === "rejected" && result.reason instanceof NeedMoreTime) {
            await this.save(this.state);
            throw result.reason;
          }
        }
        batch = batch.filter((_, i) => results[i].status === "rejected");
      }
    }
    try {
      const archive = L.parseArchive(keys.map(k => blocks[k]), text);
      for (const {chunk,line,offset} of fragments) {
        const segment = archive.segments.find(s=>s.line===line);
        const part = L.parseArchive(blocks[keys[chunk]],chunks[chunk]);
        for (const {focus, line: local} of part.segments) {
          if (!focus || !local) continue;
          if (!segment) throw new ArchiveError("长句分片的教学依据无法关联原句");
          if (segment.focus !== focus) (segment.continuations ??= []).push({focus,line,offset});
        }
      }
      return { ...archive, rules: L.ARCHIVE_RULES, src: L.archiveSrc(text), promptSrc: L.archiveSrc(prompts.rules) };
    } catch (error) {
      for (const key of keys) delete blocks[key];
      await this.save(this.state);
      throw new ReviewRequired("拼接档案未通过核对，" + diagnose(error, true).reason);
    }
  }
}
