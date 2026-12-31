import { timedLines } from "../transcript-coverage";
import type { Archive, ClassReport, Segment } from "./logic";

type Line = ReturnType<typeof timedLines>[number];
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const generic = /^(打印|打印练习|打印资料|讲解|例题|知识点|练习|学习|复习|学生|老师|这个|那个|然后|题目|答案|方法|例题讲解|课堂|讲题|分析|计算|问题|可以|我们|所以|就是|好的|对的|okay|yes|the|and)$/i;
export const privateText = (s: string) => /报酬|陪我家|帮我家|加我微信|微信号|手机号|联系电话|(?:^|\D)1[3-9]\d[ \t‐‑–—-]*\d{4}[ \t‐‑–—-]*\d{4}(?:\D|$)/.test(s.normalize("NFKC"));
const taught = /例题|讲解|解题|练习|代入|推导|求解|证明|计算|纠正|答案|怎么算|怎么做|为什么|注意看|答对|答错|改错|翻译|语法|复述|造句|读一遍|第\s*\d+\s*题|solve|calculate|explain/i;
const subject = /概率|分布|力矩|方程|函数|导数|积分|公式|定理|向量|几何|语法|词汇|单词|时态|作文|阅读|听力|口语|物理|化学|[a-z]{4,}|[=∫√π]|第\s*\d+\s*题/i;

export function checkInput(text: string, chunks: string[]) {
  const rows = text.split("\n").filter(s => s.trim());
  const lines = timedLines(text);
  const invalid = () => new Error("转写存在未归入分块的原话或时间异常，请核对转写格式");
  if (!lines.length || rows.length !== lines.length || lines.some(l => !l.text.trim() || l.end < l.start)) throw invalid();
  const fragments: Array<{ chunk: number; line: number; offset: number }> = [];
  let index = 0, offset = 0;
  for (const [chunk, value] of chunks.entries()) {
    for (const part of value.split("\n").filter(s => s.trim())) {
      const row = rows[index];
      if (!row) throw invalid();
      if (!offset && row === part) { index++; continue; }
      const prefix = row.match(/^\[[^\]\n]+\] */)?.[0];
      if (!prefix || !part.startsWith(prefix)) throw invalid();
      const slice = part.slice(prefix.length);
      if (!slice || !row.startsWith(slice, prefix.length + offset)) throw invalid();
      fragments.push({ chunk, line:index + 1, offset });
      offset += slice.length;
      if (prefix.length + offset === row.length) { index++; offset = 0; }
    }
  }
  if (index !== rows.length || offset) throw invalid();
  return fragments;
}

/** 在未按档案类别过滤的原文上核对。行号按本节源课的有效转写顺序，从 1 开始。 */
export function bindEvidence(text: string, segments: Segment[], learn: readonly string[]) {
  const lines = timedLines(text);
  if (!lines.length) return;
  const windows = new Map<number, { rows: Line[]; teaching: number }>();
  const groups = new Map<Segment, number[]>();
  let cursor = 0;
  for (const [i, line] of lines.entries()) {
    while (cursor < segments.length && line.start >= segments[cursor].end) cursor++;
    const s = segments[cursor];
    const w = Math.floor((line.start - lines[0].start) / 600);
    const bucket = windows.get(w) ?? { rows: [], teaching: 0 };
    windows.set(w, bucket);
    bucket.rows.push(line);
    if (!s || line.start < s.start || !learn.includes(s.kind)) continue;
    if (!groups.has(s)) groups.set(s, []);
    groups.get(s)!.push(i);
  }
  for (const [s, ids] of groups) {
    const focus = s.focus || s.title;
    const key = norm(focus);
    const match = key.length >= 2 && key.length <= 32 && !generic.test(key) &&
      norm(s.title + " " + s.detail).includes(key) &&
      ids.find(i => !privateText(lines[i].text) && norm(lines[i].text).includes(key));
    if (typeof match !== "number") {
      if (s.focus || ids.length >= 3 || ids.some(i => taught.test(lines[i].text) && subject.test(lines[i].text))) throw new Error(`${s.start} 秒环节缺少本段原话依据，请将具体短语同时写入 focus 和标题或说明`);
      continue;
    }
    if (privateText(s.title + s.detail)) throw new Error("教学依据包含私事或联系方式");
    s.focus = focus;
    s.line = match + 1;
    // 只统计有原文依据的学习环节，单独的「嗯」「好的」不能替代教学证据。
    for (const i of ids) {
      const row = lines[i];
      if (row.who === "学生" && !answer(row)) continue;
      windows.get(Math.floor((row.start - lines[0].start) / 600))!.teaching++;
    }
  }
  for (const [w, { rows, teaching }] of windows) {
    if (teaching * 5 >= rows.length || rows.length < 8 || new Set(rows.map(l => Math.floor(l.start / 60))).size < 3) continue;
    // 单独的「为什么」和几分钟前出现的英文词无法说明漏课。至少两次相邻的讲解与学科信号。
    const paired = rows.filter((l,i) => taught.test(l.text) &&
      rows.slice(Math.max(0, i - 1), i + 2).some(v => subject.test(v.text)));
    if (paired.length >= 2) throw new Error(`第 ${w + 1} 个十分钟窗疑似漏掉教学内容，请核对分类`);
  }
  if (groups.size && ![...groups.keys()].some(s => s.line) && lines.length >= 8)
    throw new Error("没有能回到原话的教学依据");
}

/** 每节单独选取，每个十分钟窗优先保留持续最久的事实。重复教学、短例子可以合写。 */
export function requiredTopics(a: Archive) {
  const report = new Set<string>(), parent = new Set<string>();
  for (const part of a.parts ?? [{ start: a.stats.first, end: a.stats.last }]) {
    const totals = new Map<string, number>();
    const windows = new Map<number, Map<string, number>>();
    for (const s of a.segments) {
      if (!s.focus || !s.line || s.start < part.start || s.start >= part.end) continue;
      for (const c of s.continuations ?? []) { report.add(c.focus); parent.add(c.focus); }
      const duration = s.end - s.start;
      totals.set(s.focus, (totals.get(s.focus) ?? 0) + duration);
      const w = Math.floor((s.start - part.start) / 600);
      const group = windows.get(w) ?? new Map<string, number>();
      group.set(s.focus, (group.get(s.focus) ?? 0) + duration);
      windows.set(w, group);
    }
    const top = (group: Map<string, number>) => [...group].sort((a,b) => b[1]-a[1])[0][0];
    if (totals.size) parent.add(top(totals));
    for (const window of windows.values()) report.add(top(window));
    for (const [topic, seconds] of totals) {
      if (seconds >= 300) report.add(topic);
      if (seconds >= 600) parent.add(topic);
    }
  }
  return { parent: [...parent], report: [...new Set([...report, ...parent])] };
}

const answer = (l: Line) => l.who === "学生" && !/^(?:嗯+|哦+|好[的吧]?|是[的啊]?|对[的啊]?|行|OK|yes|知道了|明白了|听懂了|没[有懂]?|不会|不知道)[。！!,.，？?]*$/i.test(l.text.trim()) && !privateText(l.text);
const noAnswer = /(?:不知[道晓]|不会|不懂|不明白|没听懂|没弄懂|没学会|没想出来|不确定|不清楚|忘了|不知道怎么|做不出来|算不出来)|(?:do not|don['’]?t) know|not sure|no idea/i;
export const claims = /独立(?:完成|解出|答对|掌握|解决|做对)|(?:已经?|基本|完全|熟练)掌握|掌握了|自行(?:完成|解出|答对)/;

export class MissingContent extends Error {
  constructor(readonly field: "parentSummary" | "report" | "both", parent: string[], report: string[]) {
    super([parent.length && "家长总结正文缺少 " + parent.join("、"), report.length && "学情正文缺少 " + report.join("、")].filter(Boolean).join("。"));
  }
}

export function checkWriting(a: Archive, dialogue: string, parent: string, r: Omit<ClassReport,"homework"|"next">, standard: boolean, quotes: unknown[]) {
  const required = requiredTopics(a);
  const body = standard ? parent.match(/^1️⃣[^\n]*\n([\s\S]*?)(?=^\d️⃣|$[^\s\S])/m)?.[1] ?? "" :
    parent.split(/^(?:4️⃣|【?(?:课后)?作业|课后任务)/m)[0];
  const missing = (topics: string[], text: string) => {
    const clean = norm(text.replace(/<!--[\s\S]*?-->/g, ""));
    return topics.filter(t => !clean.includes(norm(t)));
  };
  const needParent = missing(required.parent, body);
  const needReport = missing(required.report, r.content.join("\n"));
  const lines = timedLines(dialogue);
  const questionKey = (s: string) => norm(s).replace(/\p{P}/gu, "");
  r.questions = r.questions?.filter(q => {
    const key = questionKey(q.text);
    return key.length >= 3 && lines.some(l => l.start === q.time && l.who === "学生" && questionKey(l.text).includes(key));
  });
  checkVisible(parent, r);
  const supported = new Set<string>();
  const topics = new Set(a.segments.flatMap(s => s.line && s.focus ? [s.focus] : []));
  for (const [i, m] of r.mastery.entries()) {
    const assertsMastery = claims.test(m.name) || claims.test(m.evidence);
    if (m.status === "本课已学习" && !assertsMastery) continue;
    const quote = typeof quotes[i] === "string" ? norm(quotes[i]) : "";
    const at = lines.filter(l => l.start === m.time && answer(l) && quote && norm(l.text).includes(quote));
    if (at.length !== 1) throw new Error("判断学生掌握程度须提供对应学生回答原词 quote 和起点，只有老师讲解时写本课已学习");
    if ((m.status === "基本掌握" || m.status === "开始运用" || assertsMastery) &&
        (noAnswer.test(at[0].text) || /[？?]$/.test(at[0].text.trim()) || noAnswer.test(quote) || !/[\p{L}\p{N}]/u.test(quote)))
      throw new Error("学生提问或明确表示未能作答，不能作为已掌握的依据");
    const s = a.segments.find(s => s.start <= m.time! && m.time! < s.end);
    if (!s?.line || !s.focus || !norm(m.name + m.evidence).includes(norm(s.focus)))
      throw new Error("学生掌握判断与对应环节不符，请保留该环节 focus");
    for (const topic of topics) {
      if (topic !== s.focus && norm(m.name).includes(norm(topic)) && !norm(s.focus).includes(norm(topic)))
        throw new Error("学生作答不能作为其他知识点的掌握依据");
    }
    if (m.status === "基本掌握" || m.status === "开始运用") supported.add(s.focus);
  }
  for (const field of [parent, r.topic, r.lead, r.performance, ...r.content, r.issue.title, r.issue.fix, r.review, r.reminder, ...r.mastery.flatMap(m => [m.name, m.evidence]), ...(r.questions ?? []).map(q => q.answer)]) {
    for (const sentence of (field ?? "").split(/[。！？；\n]/)) {
      if (!claims.test(sentence)) continue;
      const named = [...topics].filter(t => norm(sentence).includes(norm(t)));
      if (named.length ? named.some(t => !supported.has(t)) : supported.size !== topics.size || !supported.size)
        throw new Error("学生掌握或独立完成的表述须写明有实际作答依据的对应知识点");
    }
  }
  if (needParent.length || needReport.length)
    throw new MissingContent(needParent.length ? needReport.length ? "both" : "parentSummary" : "report", needParent, needReport);
}

export function checkVisible(parent: string, r: Omit<ClassReport, "homework" | "next"> & Partial<Pick<ClassReport,"homework"|"next">>) {
  const fields = [parent,r.topic,r.lead,r.performance,...r.content,r.issue.title,r.issue.fix,r.review,r.reminder,r.homework,r.next,
    ...r.mastery.flatMap(m => [m.name,m.evidence]),...(r.questions ?? []).flatMap(q => [q.text,q.answer]),
    ...(r.chapters ?? []).flatMap(c => [c.title,c.point])];
  if (privateText(fields.join("\n"))) throw new Error("正文含非教学私事或联系方式");
}
