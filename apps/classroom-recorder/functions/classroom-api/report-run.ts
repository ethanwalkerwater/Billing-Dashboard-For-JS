import * as L from "../../src/server/logic";
import { checkInput } from "../../src/server/report-evidence";

export class ReviewRequired extends Error {
  constructor(reason: string) { super("待核对：" + reason); }
}
export class NeedMoreTime extends Error {}

export type RunState = {
  key: string;
  tries: Record<string, number>;
  blocks: Record<string, string>;
  draft?: Awaited<ReturnType<typeof L.writeSummary>>;
};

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

  async reserve(keys: string[]) {
    const { tries } = this.state;
    const used = Object.values(tries).reduce((n, v) => n + v - 1, 0);
    if (keys.some(k => tries[k] >= 2) || used + keys.filter(k => tries[k]).length > 2) {
      await this.save(this.state);
      throw new ReviewRequired("请求预算已用完，请检查 " + keys.join("、"));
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
    return async (...args) => {
      await this.reserve([key]);
      try { return await chat(...args); }
      catch (e) {
        if (e instanceof NeedMoreTime || this.deferTransportRetry) throw e;
        await this.reserve([key]);
        return chat(...args);
      }
    };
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
      const issues = new Map<number, string>();
      while (batch.length) {
        await this.reserve(batch.map(i => keys[i]));
        // 不在单块里面递归并发重试。等本批全部结束，保存成功块，再判断能否补余下的块。
        const results = await Promise.allSettled(batch.map(async i => {
          const prompt = L.archivePrompt(chunks[i], prompts.rules, issues.get(i));
          const raw = await chat([{ role: "user", content: prompt }], true, 8000);
          try {
            const a = L.parseArchive(raw, chunks[i]);
            // 暂存通过校验的结构化字段，丢弃模型的附加文本。合并时依据全课行号重新绑定。
            const time = (t: number) => Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
            const item = (v: L.Archive["facts"][number]) => ({ ...v, time: time(v.time) });
            blocks[keys[i]] = JSON.stringify({
              segments: a.segments.map(s => ({ ...s, start: time(s.start), end: time(s.end) })),
              moments: a.moments.map(item), facts: a.facts.map(item),
            });
          }
          catch (e) {
            issues.set(i, e instanceof SyntaxError ? "请输出完整 JSON" : (e as Error).message);
            throw e;
          }
        }));
        batch = batch.filter((_, i) => results[i].status === "rejected");
        if (batch.length && batch.some(i => this.state.tries[keys[i]] >= 2)) {
          await this.save(this.state);
          const i = batch[0];
          throw new ReviewRequired(`${source} 第 ${i+1} 块，${issues.get(i) ?? "模型请求失败"}`);
        }
      }
    }
    let archive: L.Archive;
    try { archive = L.parseArchive(keys.map(k => blocks[k]), text); }
    catch (error) {
      await this.save(this.state);
      throw new ReviewRequired("拼接档案未通过核对，" + (error as Error).message);
    }
    for (const {chunk,line,offset} of fragments) {
      const segment = archive.segments.find(s=>s.line===line);
      const part = L.parseArchive(blocks[keys[chunk]],chunks[chunk]);
      for (const {focus, line: local} of part.segments) {
        if (!focus || !local) continue;
        if (!segment) throw new ReviewRequired("长句分片的教学依据无法关联原句");
        if (segment.focus !== focus) (segment.continuations ??= []).push({focus,line,offset});
      }
    }
    return { ...archive, rules: L.ARCHIVE_RULES, src: L.archiveSrc(text), promptSrc: L.archiveSrc(prompts.rules) };
  }
}
