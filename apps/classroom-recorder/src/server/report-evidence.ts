import { seconds, timedLines } from "../transcript-coverage";
import type { Archive, ClassReport, Segment } from "./logic";

type Line = ReturnType<typeof timedLines>[number];
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const generic = /^(打印.{0,6}|(?:发|传)文件.{0,6}|发一下|(?:先|自己|继续)?(?:刷题|做题)|调时间|约时间|下课了?|休息一下|讲解|例题|知识点|练习|学习|复习|学生|老师|这个|那个|然后|题目|答案|方法|例题讲解|课堂|讲题|分析|计算|问题|可以|我们|所以|就是|好的|对的|okay|yes|the|and)$/i;
export const privateText = (s: string) =>
  /报酬|陪我家|帮我家|加我微信|微信号|手机号|联系电话|(?:^|\D)1[3-9]\d[ \t‐‑–—-]*\d{4}[ \t‐‑–—-]*\d{4}(?:\D|$)|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(s.normalize("NFKC"));
const taught = /例题|讲解|解题|代入|推导|求解|证明|计算|纠正|怎么算|怎么做|为什么|注意看|答对|答错|改错|翻译|语法|复述|造句|读一遍|概念|原理|定义|影响因素|区别|第\s*\d+\s*题|solve|calculate|explain|define/i;
const disciplines = [
  "angle|equation|function|derivative|integral|vector|matrix|probabilit|distribution|triangle|ratio|percent",
  "velocity|force|energy|voltage|current|resistance|circuit",
  "electron|molecule|enzyme|cell|gene",
  "inflation|demand|supply|market|export|import|tax|tariff|quota",
  "grammar|essay|paragraph|thesis|topic|paper|question",
  "formula|theorem|graph|diagram|cosine|sine|tangent|algebra|geometry|calculus|statistic|economic|physics|chemistry|biology",
  "research|model|theory|method|variable|factor|sample|cost|profit|revenue|price|income",
  "elastic|plastic|metal|material|thermal|conduction|radiation|convection|wave",
  "ion|acid|base|atom|bond|reaction|mitosis|meiosis|osmosis|diffusion|hormone|neuron|reflex|tropism",
  "listening|speaking|reading|writing|vocabulary",
  "algorithm|programming|database|binary|ledger|accounting|business|design",
].join("|");
const subject = new RegExp(String.raw`概率|分布|力矩|方程|函数|导数|积分|公式|定理|向量|几何|语法|词汇|单词|时态|作文|阅读|听力|口语|物理|化学|经济|通胀|汇率|市场|需求|供给|电路|电阻|电压|矩阵|微积分|\b(?:${disciplines})(?:s|es|y|ies|ity|al|ic|ation|ing)?\b|[=∫√π]|第\s*\d+\s*题`, "i");
const answerTerms = new RegExp(subject.source + "|分母|分子|斜率|基因|染色体|分数|denominator|numerator","gi");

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

export const assent = /^(?:嗯+|哦+|好[的吧]?|是[的啊]?|对[的啊]?|行|OK|yes|知道了|明白了|听懂了|没[有懂]?|不会|不知道)[。！!,.，？?]*$/i;
export const answer = (l: Line) => l.who === "学生" && !assent.test(l.text.trim()) && !privateText(l.text);

// 只有程序构造的校验提示可以带进日志和重试请求。
export class ArchiveError extends Error {}

const NUM_WORDS: Record<string, string> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  first: "1st", second: "2nd", third: "3rd", fourth: "4th", fifth: "5th",
  sixth: "6th", seventh: "7th", eighth: "8th", ninth: "9th", tenth: "10th",
  lambda: "λ", mu: "μ", theta: "θ", delta: "δ", alpha: "α", beta: "β", pi: "π",
};
const spokenAngles: Record<string,string> = {
  二百七:"270", 三百六:"360", 一百八:"180", 九十:"90", 六十:"60", 四十五:"45", 三十:"30",
};
const normalizeSymbols = (s: string) =>
  s.normalize("NFKC")
    .replace(/\b([A-Z])\s+(?=[A-Z]\b)/g, "$1")
    .replace(/(二百七|三百六|一百八)十?|九十|六十|四十五|三十/g, (w, hundred) => spokenAngles[hundred || w])
    .replace(/等于/g, "=")
    .toLowerCase()
    .replace(/(\b[a-z]|\d)\s*(?:加|[+]|plus)\s*(?=[a-z]\b|\d)/g, "$1 plus ")
    .replace(/(\b[a-z]|\d)\s*(?:减|[-−]|minus)\s*(?=[a-z]\b|\d)/g, "$1 minus ")
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|lambda|mu|theta|delta|alpha|beta|pi)\b/gi, w => NUM_WORDS[w.toLowerCase()] ?? w);

const alignNorm = (s: string) =>
  normalizeSymbols(s)
    .replace(/[\s\p{P}]+/gu, "")
    .replace(/(?<=[\u4e00-\u9fff])的(?=[\u4e00-\u9fff])/g, "");

const isGenericText = (s: string) => {
  const clean = norm(s).replace(/\p{P}/gu, "");
  return !clean || generic.test(clean) || assent.test(s.trim());
};

const validTerm = (key: string) =>
  key.length >= 2 && key.length <= 80 && !generic.test(key.replace(/\p{P}/gu, "")) && !assent.test(key) && !privateText(key);

const words = (text: string): string[] => normalizeSymbols(text).match(/[a-z]+|\d+|[\u03b1-\u03c9=]|[^\sa-z\d\u03b1-\u03c9=\p{P}]+/gu) ?? [];
const contentWords = (tokens: string[]) => tokens.filter(w => !/^(of|to|the|a|an|in|on|for|and|is|are|be|by|at|with|from|that|this|some|any|your|our|their|its|more|very|just|then|also)$/.test(w));
const plural = (w: string) => /[^aeiou]y$/.test(w) ? w.slice(0,-1) + "ies" : w + (/(s|x|z|ch|sh)$/.test(w) ? "es" : "s");
const sameWord = (a: string, b: string) => a === b || (/^[a-z]{3,}$/.test(a) && /^[a-z]{3,}$/.test(b) && (plural(a) === b || plural(b) === a ||
  (a.length >= 6 && a + "ship" === b) || (b.length >= 6 && b + "ship" === a)));

// ASR 粘连词校验（如 perceptualperceptual、centriccustomer、slotdifferent）：
// 严禁将否定前缀（indirect/direct、unemployment/employment）或词形后缀（interesting/interest）当作粘连命中。
const AFFIX_PREFIX = /^(?:in|un|dis|non|im|il|ir|anti|over|under|sub|pre|post|out|mis|re|de|co)$/;
const AFFIX_SUFFIX = /^(?:ing|ed|er|est|ly|al|ic|ion|tion|ation|ity|ment|ness|ous|ive|able|ible|ful|less|ize|ise|ship)$/;
function gluedWordMatch(w: string, r: string): boolean {
  if (w.length < 4 || !/^[a-z]+$/.test(w) || !/^[a-z]+$/.test(r)) return false;
  if (r === w + w) return true;
  if (r.startsWith(w)) {
    const rest = r.slice(w.length);
    return rest.length >= 4 && !AFFIX_SUFFIX.test(rest);
  }
  if (r.endsWith(w)) {
    const rest = r.slice(0, r.length - w.length);
    return rest.length >= 4 && !AFFIX_PREFIX.test(rest);
  }
  return false;
}

// 仅用于英文拼写纠错校验：Damerau-Levenshtein 距离（相邻换位算 1）。
function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = v;
    }
  }
  return dp[m][n];
}

// 只接受一个词的窄拼写变化或 ASR 连写合并：首两字母须一致且编辑距离 ≤ 1，严防 macro/micro、import/export、inflation/deflation、excise/exercise、momentary/monetary 混淆。
function spelling(focus: string, quote: string) {
  if (quote.length > 80 || !validTerm(norm(quote)) || !/^[a-z\s-]+$/i.test(quote) || !/^[a-z\s-]+$/i.test(focus)) return false;
  const a = contentWords(words(focus)), b = contentWords(words(quote));
  if (!a.length || !b.length) return false;
  if (a.length !== b.length) {
    const aj = a.join(""), bj = b.join("");
    return aj === bj || (aj.length >= 8 && bj.length >= 8 && aj.slice(0, 3) === bj.slice(0, 3) && editDistance(aj, bj) <= 1);
  }
  const stem = (w: string) => w.replace(/([bcdfghjklmnpqrstvwxyz])\1/g, "$1").replace(/ise$/, "es");
  let changed = false;
  for (const [i, w] of a.entries()) {
    const q = b[i];
    if (w === q || (a.length > 1 && sameWord(w, q))) continue;
    if (changed || w.length < 5 || q.length < 5 || w.slice(0, 2) !== q.slice(0, 2)) return false;
    const sameStem = stem(w) === stem(q);
    const closeEdit = w.length >= 6 && editDistance(w, q) <= 1;
    if (!sameStem && !closeEdit) return false;
    changed = true;
  }
  return changed;
}

// 同一套对齐用于定位原话和验收正文。保留否定、方向和编号，不能跨句凑词。
const normalizeRatio = (text: string) => text.replace(/\b([a-z]{1,3})\s*(?:与|和)\s*([a-z]{1,3})\s*的?\s*(?:比值|比例|ratio\b)/gi, "$1比$2");
function phraseWords(text: string, keepRatio = false) {
  const normalized = normalizeSymbols(text);
  return contentWords(words((keepRatio ? normalized : normalizeRatio(normalized))
    .replace(/\b([a-z]+)[ -]based\b/g, "$1base")
    .replace(/(?<=[a-z])\s*的\s*(?=[a-z])/g, " ")));
}

const negated = /(?:不是|没有|[不非无未没])$|^(?:not|no|never|non|don|doesn|didn|won|can|cannot|isn|aren|wasn|weren)$/;
export function alignContains(text: string, phrase: string, asr = false): boolean {
  const key = alignNorm(phrase);
  if (/^[a-z]$/.test(key)) return variables(text).includes(key);
  if (key.length < 2) return false;
  if (asr && /^\d+度$/.test(key) && Object.entries(spokenAngles).some(([word,value]) =>
      value + "度" === key && text.includes(word)) && alignContains(text,key.slice(0,-1))) return true;
  const tokens = phraseWords(phrase);
  return text.split(/(?<!\d)\.|\.(?!\d)|[。！？!?；;\n]/).some(sentence => {
    if (/^[\u4e00-\u9fff]+$/.test(key)) {
      const zh = alignNorm(sentence);
      const term = asr && key.endsWith("区别") && key.length >= 4 ? key.slice(0,-2) : key;
      for (let i = zh.indexOf(term); i >= 0; i = zh.indexOf(term,i+1)) {
        if (!/^[不非无未没]/.test(key) && negated.test(zh.slice(0,i))) continue;
        if (term === key || zh.slice(i+term.length,i+term.length+10).includes("区别")) return true;
      }
      return false;
    }
    const row = phraseWords(sentence, key === "ratio");
    if (!tokens.length) return false;
    if (asr && tokens.length === 1 && /\p{Pd}/u.test(sentence) &&
        alignContains(sentence.replace(/(?<=[a-z])\p{Pd}(?=[a-z])/giu,""),phrase)) return true;
    const joined = tokens.every(w => /^[a-z]+$/.test(w)) ? tokens.join("") : "";
    return row.some((word,i) => {
      const prev = row[i-1] === "t" ? row[i-2] : row[i-1];
      if (negated.test(prev) && !negated.test(tokens[0])) return false;
      if (word === joined) return true;
      return i + tokens.length <= row.length && tokens.every((w,j) => {
        const r = row[i+j];
        if (sameWord(w,r)) return true;
        if (tokens.length > 1 && gluedWordMatch(w,r)) return true;
        if (!/[\u4e00-\u9fff]/.test(w)) return false;
        return (j === 0 && r.endsWith(w)) || (j === tokens.length-1 && r.startsWith(w));
      });
    });
  });
}

function shortDetailMatch(s: Segment, rows: Line[]) {
  if (s.end - s.start >= 300 || !s.detail || norm(s.detail).length < 10 ||
      /打印|[发传].{0,6}文件/.test(s.title + s.focus + s.detail)) return false;
  const source = rows.filter(l => !privateText(l.text)).map(l => l.text).join("\n");
  // 两分钟以上的段落不能只凭一句零散原话隔离。
  if (s.end - s.start >= 120 && !source.includes("\n")) return false;
  const hits = new Set<string>();
  const tokens = new Intl.Segmenter("zh",{granularity:"word"}).segment(s.detail.replace(modifiers," "));
  for (const { segment: term, isWordLike } of tokens) {
    if (!isWordLike || (!validTerm(norm(term)) && !/^[A-Z]$/.test(term)) ||
        !contentWords([norm(term)]).length || !alignContains(source,term)) continue;
    hits.add(norm(term));
    if (term.length >= 3 || hits.size >= 2) return true;
  }
  return false;
}

function matchingLine(lines: Line[], ids: number[], focus: string, split = true) {
  if (!validTerm(norm(focus)) && !/^[a-z]$/i.test(focus)) return;
  const mixed = split && /^([a-z]+(?:\s+[a-z]+)*)\s+([一-龥].*)$/i.exec(focus.trim());
  const pair = mixed && validTerm(norm(mixed[1])) && validTerm(norm(mixed[2])) ? mixed : undefined;
  let previous: number | undefined;
  for (const i of ids) {
    const text = lines[i].text;
    if (privateText(text)) { previous = undefined; continue; }
    if (alignContains(text,focus,true)) return i;
    if (previous !== undefined && alignContains(lines[previous].text + " " + text,focus,true)) return previous;
    if (pair && alignContains(text,pair[2],true)) {
      if (alignContains(text,pair[1],true)) return i;
      if (previous === i-1 && alignContains(lines[previous].text,pair[1],true)) return previous;
    }
    previous = i;
  }
  if (!split) return;
  const explicit = /[与和及/、]/.test(focus);
  const parts = focus.trim().split(explicit ? /[与和及/、]/ : /\s+/).map(t => t.trim());
  if (!explicit && (parts.length !== 2 || !parts.every(t => /[一-龥]/.test(t)))) return;
  if (parts.length < 2 || parts.length > 3) return;
  const terms = parts.map(t => explicit ? /^([a-z])(?:对应|的值|取值)?$/i.exec(norm(t))?.[1] ?? t : t);
  if (!terms.some(t => validTerm(norm(t))) || terms.some(t => !validTerm(norm(t)) && !/^[a-z]$/i.test(t))) return;
  // 三个孤立英文单词不能跨句拼成术语。
  if (parts.length === 3 && parts.every(t => /^[a-z]+$/i.test(t))) return;
  const hits = terms.map(t => ids.find(i => !privateText(lines[i].text) && alignContains(lines[i].text,t,true)));
  if (hits.every(i => i !== undefined)) return Math.min(...hits);
}

export function topicCovered(text: string, focus: string, aliases: string[] = []): boolean {
  return [focus, ...aliases].some(t => alignContains(text, t));
}

// 只认本环节出现的完整中文别称。英文标题不能靠拆出 tax、Paper 等单词代替整条术语。
function verifiedAliases(a: Archive, lines: Line[]) {
  const owners = new Map<string, Set<string>>();
  const byFocus = new Map<string, Set<string>>();
  const bound = a.segments.filter(s => s.focus && s.line);
  for (const s of bound) {
    if (!s.focus || !s.title) continue;
    const candidates = s.title.split(/[与和及、，,：:·/（）()「」《》“”"]|的/)
      .map(t => t.trim().replace(/^(?:讲解|学习|复习|练习|分析|介绍|推导|梳理)/,"")
        .replace(/(?:讲解|练习|介绍|分析|推导|原理|概念|方法|问题|计算|题型|例题|知识点|总结|复习)$/,""))
      .filter(t => /^[\u4e00-\u9fff]{2,}$/.test(t) && validTerm(t) &&
        !/^(数学|物理|化学|生物|经济|英语|商务|会计|高数|考试|内容|关系|应用|题型)$/.test(t));
    for (const term of candidates) {
      const set = owners.get(term) ?? new Set<string>();
      set.add(s.focus);
      owners.set(term,set);
      if (bound.some(b => alignContains(b.focus!,term) || alignContains(term,b.focus!))) continue;
      if (!lines.some(l => l.start >= s.start && l.start < s.end &&
          !privateText(l.text) && alignContains(l.text.replace(/公共开支/g,"政府支出"),term))) continue;
      const aliases = byFocus.get(s.focus) ?? new Set<string>();
      aliases.add(term);
      byFocus.set(s.focus,aliases);
    }
  }
  return new Map([...byFocus].map(([focus, terms]) => [focus, [...terms].filter(t => owners.get(t)?.size === 1)]));
}

const teachingSignal = (rows: Line[], i: number) => taught.test(rows[i].text) &&
  rows.slice(Math.max(0,i-1),i+2).some(l => subject.test(l.text));

/** 在未按档案类别过滤的原文上核对。行号按本节源课的有效转写顺序，从 1 开始。 */
export function bindEvidence(text: string, segments: (Segment & { quote?: string })[], learn: readonly string[], blockQuotes?: Map<Segment, string>) {
  const lines = timedLines(text);
  const windows = new Map<number, Line[]>();
  const credited = new Set<Line>();
  const groups = new Map<Segment, number[]>();
  let cursor = 0;
  for (const [i, line] of lines.entries()) {
    while (cursor < segments.length && line.start >= segments[cursor].end) cursor++;
    const s = segments[cursor];
    const w = Math.floor((line.start - lines[0].start) / 600);
    const bucket = windows.get(w) ?? [];
    windows.set(w,bucket);
    bucket.push(line);
    if (!s || line.start < s.start || !learn.includes(s.kind)) continue;
    if (!groups.has(s)) groups.set(s, []);
    groups.get(s)!.push(i);
  }
  let needsEvidence = false;
  let learnSecs = 0;
  let explicitTotal = 0;
  const ungrounded: Segment[] = [];
  for (const s of segments) {
    const quote = s.quote;
    delete s.quote;
    if (!learn.includes(s.kind) || !lines.length) continue;
    learnSecs += Math.max(0, s.end - s.start);
    const ids = groups.get(s) ?? [];
    if (privateText(s.title + s.detail)) throw new ArchiveError("教学依据包含私事或联系方式");
    const optionalEmpty = s.kind === "学习规划" || s.kind === "练习";
    if (optionalEmpty && s.focus && isGenericText(s.focus)) delete s.focus;
    const focus = s.focus || s.title;
    const key = norm(focus);
    const boundaryIds: number[] = [];
    if (ids.length || s.start > 0) {
      const firstId = ids.length ? ids[0] : lines.findIndex(l => l.start >= s.start);
      const endPrev = firstId < 0 ? lines.length : firstId;
      // 仅有泛泛过渡语时，不向更早的环节借用主题。
      const lookback = ids.some(i => !privateText(lines[i].text) &&
        (subject.test(lines[i].text) || /\d/.test(lines[i].text))) ? 45 : 25;
      for (let p = endPrev - 1; p >= Math.max(0, endPrev - 6); p--) {
        if (s.start - lines[p].start > lookback) break;
        if (privateText(lines[p].text)) break;
        boundaryIds.unshift(p);
      }
    }
    const candidateIds = boundaryIds.length ? [...boundaryIds, ...ids] : ids;
    let match = matchingLine(lines, ids, focus);
    if (match === undefined && boundaryIds.length) match = matchingLine(lines, candidateIds, focus, false);
    if (match === undefined && s.focus && validTerm(key) && quote && spelling(focus, quote)) {
      const escaped = quote.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
      const literal = new RegExp("(?<![a-zA-Z])" + escaped + "(?![a-zA-Z])", "i");
      match = candidateIds.find(i => !privateText(lines[i].text) && literal.test(lines[i].text));
      if (match !== undefined) blockQuotes?.set(s, quote);
    }
    if (match === undefined && s.focus && (validTerm(key) || /^[a-z]$/.test(key)) && quote &&
        !privateText(quote) && !isGenericText(quote) && !/打印|[发传].{0,6}文件/.test(quote) && alignNorm(quote).length >= 3) {
      const core = phraseWords(focus), quoted = phraseWords(quote);
      const shared = (w: string) => quoted.some(q => sameWord(w,q));
      const english = !/[一-龥]/.test(focus + quote);
      const conflict = core.some(w => !shared(w) && (
        /^\d+$/.test(w) && quoted.some(q => /^\d+$/.test(q)) ||
        ["macro micro","import export","inflation deflation","excise exercise","momentary monetary",
          "direct indirect","employment unemployment","up down"].some(pair => pair.split(" ").includes(w) && pair.split(" ").some(shared))));
      const related = core.some(shared) || overlaps(focus,quote,true);
      if (!conflict && (!english || (core.length && core.every(shared) && !quoted.some(w => negated.test(w))))) {
        const candidates = related ? candidateIds : alignNorm(quote).length >= 6 ? ids : [];
        match = candidates.find(i => !privateText(lines[i].text) && alignContains(lines[i].text,quote,true));
        if (match !== undefined) blockQuotes?.set(s, quote);
      }
    }
    if (match === undefined) {
      const rows = ids.map(i => lines[i]);
      const teaching = rows.filter((_,i) => teachingSignal(rows,i)).length >= (optionalEmpty ? 2 : 1);
      if (optionalEmpty && !teaching) {
        delete s.focus;
        continue;
      }
      const substantive = ids.filter(i => !assent.test(lines[i].text.trim()) && !privateText(lines[i].text)).length;
      if (!optionalEmpty && substantive) needsEvidence = true;
      if (s.focus || teaching || (!optionalEmpty && substantive >= 3)) {
        delete s.focus;
        if (shortDetailMatch(s,rows)) continue;
        explicitTotal++;
        // 持续 ≥ 5 分钟的大型教学环节不允许静默剥离，避免吞掉整段主线
        if (s.end - s.start >= 300 && teaching) {
          throw new ArchiveError(`${s.start} 秒环节原话未命中具体教学依据，请核对 focus 和纠错原词 quote`);
        }
        ungrounded.push(s);
      }
      continue;
    }
    if (isGenericText(s.title) && (!s.detail || isGenericText(s.detail) || alignNorm(s.detail).length < 8))
      throw new ArchiveError(`${s.start} 秒环节标题和说明过于空泛，缺少本段具体教学依据`);
    if (s.focus) explicitTotal++;
    s.focus = focus;
    s.line = match + 1;
    for (const i of ids) if (!privateText(lines[i].text)) credited.add(lines[i]);
  }
  const allowedUngrounded = Math.floor(explicitTotal / 3);
  if (ungrounded.length > allowedUngrounded) {
    const first = ungrounded[0];
    throw new ArchiveError(`${first.start} 秒环节原话未命中具体教学依据，请核对 focus 和纠错原词 quote`);
  }
  for (const [w, rows] of windows) {
    if (rows.length < 8 || new Set(rows.map(l => Math.floor(l.start / 60))).size < 3) continue;
    const teaching = rows.filter(l => !privateText(l.text) && credited.has(l) && (l.who !== "学生" || answer(l))).length;
    if (teaching * 5 >= rows.length) continue;
    const uncredited = rows.filter(l => !credited.has(l));
    const paired = uncredited.filter((_,i) => teachingSignal(uncredited,i));
    if (paired.length >= (rows.length >= 25 ? 3 : 2)) throw new ArchiveError(`第 ${w + 1} 个十分钟窗疑似漏掉教学内容，请核对分类`);
  }
  const hasSubjectLesson = lines.filter(l => !privateText(l.text) && subject.test(l.text)).length >= 3;
  if ((needsEvidence || (learnSecs >= 900 && hasSubjectLesson)) && !segments.some(s => s.line) && lines.length >= 8)
    throw new ArchiveError("没有能回到原话的教学依据");
}

export interface TopicAnchor { focus: string; aliases: string[]; part: number }

/** 按重叠分区、累计时长和每节源课提取必写主题及其经过原话核验的唯一别名（用于写作覆盖验收） */
export function requiredTopicAnchors(a: Archive, dialogue = "") {
  const parent: TopicAnchor[] = [], report: TopicAnchor[] = [];
  const aliases = verifiedAliases(a, timedLines(dialogue));
  const parts = a.parts ?? [{ start: a.stats.first, end: a.stats.last }];
  for (const [part, {start, end}] of parts.entries()) {
    const parentKeys = new Set<string>(), reportKeys = new Set<string>();
    const bound = a.segments.filter(s => s.line && s.focus && s.end > start && s.start < end);
    const teaching = bound.filter(s => s.kind !== "学习规划");
    const candidates = teaching.length ? teaching : bound;
    // 算例里的孤立数字不能挤掉教学主题，保留题号、带单位的量和公式。
    const named = candidates.filter(s => !/^[\d.,，\s]+(?:道题)?$/.test(s.focus!));
    const segments = named.length ? named : candidates;
    const durations = (from: number, to: number) => {
      const group = new Map<string, number>();
      for (const s of segments) {
        const overlap = Math.min(s.end,to) - Math.max(s.start,from);
        if (overlap > 0) group.set(s.focus!, (group.get(s.focus!) ?? 0) + overlap);
      }
      return [...group].sort((a,b) => b[1]-a[1]);
    };
    for (const s of segments) {
      for (const c of s.continuations ?? []) parentKeys.add(c.focus);
    }
    const ranked = durations(start,end);
    if (!ranked.length) continue;
    parentKeys.add(ranked[0][0]);
    for (const [focus, seconds] of ranked) if (seconds >= 600) parentKeys.add(focus);
    const addLeaders = (size: number, target: Set<string>) => {
      for (let from = start; from < end; from += size) {
        const top = durations(from, Math.min(from + size,end))[0];
        if (top) target.add(top[0]);
      }
    };
    if (ranked[0][1] < 600 && end-start >= 1800) addLeaders(Math.ceil((end-start)/2),parentKeys);
    addLeaders(Math.max(600,Math.ceil((end-start)/5)),reportKeys);
    for (const [focus, seconds] of ranked.slice(0,6)) if (seconds >= 300) reportKeys.add(focus);
    const anchor = (focus: string) => ({ focus, aliases: aliases.get(focus) ?? [], part });
    for (const focus of parentKeys) {
      parent.push(anchor(focus));
      reportKeys.add(focus);
    }
    for (const focus of reportKeys) report.push(anchor(focus));
  }
  return { parent, report, aliases };
}

/** 每节单独选取，每个覆盖窗优先保留持续最久的事实。重复教学、短例子可以合写。 */
export function requiredTopics(a: Archive) {
  const anchors = requiredTopicAnchors(a);
  return {
    parent: [...new Set(anchors.parent.map(t => t.focus))],
    report: [...new Set(anchors.report.map(t => t.focus))],
  };
}

const noAnswer = /不知[道晓]|不太?(?:会|懂|确定|清楚)|不明白|没听懂|没弄懂|没学会|没想出来|忘了|[做算想]不出来|[没未]掌握|没[做算解]出来|没想明白|不熟|错了|记不住|没记住|卡住了|有点懵|比较难|太难了|挺难的|好难|没写|(?:do not|don['’]?t) know|not sure|no idea|not really|i forgot|can['’]?t do|couldn['’]?t/i;
const negativeEvidence = /[未没]掌握|没有掌握|不会做|没[做算解]出来|没听懂|没弄懂|没学会|不知[道晓]|无法作答|未作答/;
const trivialQuote = /^(?:我|你|他|她|它|这|那|这个|那个|就是|然后|因为|所以|可以|应该|可能|好像|嗯+|哦+|好[的吧]?|是[的啊]?|对[的啊]?|行|ok|yes|(?:我觉得|应该|我认为|感觉)?(?:还行|可以|挺好的?|不错|没问题))$/i;
const dailyNonAcademic = /喝[点口些]?水|喝[奶咖茶饮料]|上[个趟]?厕所|洗手间|[开关].{0,2}空调|吃饭|[午晚早]饭|点外卖|点咖啡|下课|回家|手机|充电|静音|听不清|没听清|卡了|掉线|跨年|放假|睡觉|起床|堵车|地铁|打车|走楼梯|电梯/;
const conflicting = (t: string) => {
  if (noAnswer.test(t)) return true;
  if (norm(t).replace(/\p{P}/gu,"").length >= 14 && !/怎么|为什么|为何|啥|什么|多少|哪|行不行|是不是|对不对|是否|能否/.test(t)) {
    t = t.replace(/不是[^？?。！]*吗[？?]/g,"").replace(/(?:对吧|是吧)[？?。！!\s]*$/,"");
  }
  return /[？?]|怎么[算做求解]|为什么|啥叫|什么是|是不是|对不对|行不行|[吗呢][。！!\s]*$/.test(t);
};
const claim = /(?:独立|独自|自主|自行)(?:完成|解出|答对|掌握|解决|做对)|(?:已经?|基本|完全|熟练)掌握|掌握了|回答正确/g;
const notAssertion = /(?:未|还没|没有|没|不能|无法|难以|不|需要提示|需提示|在提示下|请|建议|课后|回去|下次|可以尝试|试着|作业要求|要求|需|需要|应当|应该|应)(?:能|才|学生|孩子|同学|自己|再|先|逐步|进一步|继续|试着|尝试|基本|完全|熟练)*$/;
export function claims(text: string) {
  return [...text.matchAll(claim)].some(m => !notAssertion.test(text.slice(0,m.index).trimEnd()));
}

const teachingAction = /讲解了|学习了|补充了?|复习了|练习了|梳理了|介绍了|推导了|涉及了?/;
const modifiers = /代入|消元|化简|配方|因式分解|通分|约分|移项|换元|增减|大小|正负|方向|二元|一元|线性|建立|变化量?|边长|长度|面积|体积|角度|坐标|系数|常数|变量|温度|压强|质量|能量|税率|成本|利润|收入|句型|词汇|语法|论证|观点|方案|设元|列式|公式|概念|定义|原理|性质|规律|关系式?|方法|步骤|思路|计算|求解|推导|证明|判断|辨析|区分|理解|运用|应用|表达式?|表示|转化|转成|转换|建模|取值|范围|分母|分子|交集|并集|事件|题目|题型|例题|练习|复习|总结|梳理|分析|影响因素|联系|对比|位置|条件|分类|图像|模型|方程|通项|求和|结构|过程|作用|机制|特征|原因|含义|要点|考点|策略|技巧|文字|机会|内容|情况|部分|问题|规则|核心|基本|主要|相关|结合|对应|常见|典型|实际|综合|讲解|包含|参数|唯一|实数解|知识点|学生|老师|本节|本课|课堂|另外|补充|学习|介绍|涉及|今天|这道题|这道|这个|那个|我们|能够|已经|自己|可以|然后|所以|就是|(?:的|与|和|及|中|里|把|用|由|对|求)/g;
const normalizeEvidence = (s: string) => normalizeSymbols(s.replace(/公共开支/g,"政府支出").replace(/温度差/g,"温差"));
function variables(text: string) {
  const source = normalizeEvidence(text);
  return [...source.matchAll(/(?<![a-z])[a-z](?![a-z])/g)].filter(m =>
    m[0] !== "a" || /[一-龥\d=+*/−^-]\s*$/.test(source.slice(0,m.index)) ||
      /^\s*[一-龥\d=+*/−^-]/.test(source.slice(m.index!+1))).map(m => m[0]);
}
function overlaps(text: string, context: string, keepModifiers = false) {
  const clean = normalizeEvidence(text).replace(keepModifiers ? /这个|那个|然后|所以|就是|可以|应该|觉得|老师|学生|答案|题目|我们/g : modifiers, " ");
  const source = normalizeEvidence(context);
  if (keepModifiers && [...text.matchAll(/\b[A-Z]{2}\b/g)].some(([v]) => new RegExp("\\b"+v+"\\b").test(context))) return true;
  if (variables(text).some(v => variables(context).includes(v))) return true;
  return contentWords(words(clean)).some(w => {
    if (/^[a-z]{3,}$/.test(w)) return new RegExp("\\b"+w+"\\b").test(source);
    if (/^\d+$/.test(w)) return new RegExp("(?<!\\d)"+w+"(?!\\d)").test(source);
    return [...w.matchAll(/(?=([一-龥]{2}))/g)].some(m => !generic.test(m[1]) && source.includes(m[1]));
  });
}

// 已知词组先整体移除，余下的中英文实词必须能在指定范围内回查。
function unknownConcept(text: string, context: string, field: "strict" | "name" | "detail" = "strict") {
  const source = normalizeEvidence(context);
  const rest = normalizeEvidence(text).replace(/[a-z]+|[一-龥]{2,}/g, word => {
    if (/^[a-z]/.test(word)) return new RegExp("\\b"+word+"\\b").test(source) ? " " : word;
    return [...word].map((c,i) => (i && source.includes(word.slice(i-1,i+1))) ||
      (i+1 < word.length && source.includes(word.slice(i,i+2))) ? " " : c).join("");
  });
  const threshold = field === "strict" ? /[一-龥]{3}|[a-z]{4}/ :
    field === "name" && /以及|与|和|及|、|[a-z]\s+[一-龥]|[一-龥]\s+[a-z]/i.test(text) ? /[一-龥]{4}|[a-z]{4}/ : /[一-龥]{5}|[a-z]{5}/;
  const residual = field === "strict" ? rest : rest.replace(/核对/g," ");
  return threshold.test(residual.replace(modifiers," ").replace(/\b(?:with|from|that|this|into)\b/g," "));
}

export function unknownTitle(text: string, context: string) {
  if (unknownConcept(text,context)) return true;
  const parts = text.split(/以及|与|和|及|、/);
  return parts.length > 1 && parts.some(part => {
    const term = part.replace(modifiers," ").trim();
    return /[一-龥]{2}|[a-z]{3}/i.test(term) && !overlaps(term,context,true);
  });
}

export class MissingContent extends Error {
  constructor(readonly field: "parentSummary" | "report" | "both", parent: string[], report: string[]) {
    super([parent.length && "家长总结正文缺少 " + parent.join("、"), report.length && "学情正文缺少 " + report.join("、")].filter(Boolean).join("。"));
  }
}

export function checkWriting(a: Archive, dialogue: string, parent: string, r: Omit<ClassReport,"homework"|"next">, standard: boolean, quotes: unknown[], soften = false, rawTimes: unknown[] = []) {
  const anchors = requiredTopicAnchors(a, dialogue);
  const body = standard ? parent.match(/^1️⃣[^\n]*\n([\s\S]*?)(?=^\d️⃣|$[^\s\S])/m)?.[1] ?? "" :
    parent.split(/^(?:4️⃣|【?(?:课后)?作业|课后任务)/m)[0];
  const missing = (list: TopicAnchor[], text: string) => {
    const clean = text.replace(/<!--[\s\S]*?-->/g, "");
    return [...new Set(list.filter(t => !topicCovered(clean, t.focus, t.aliases)).map(t => t.focus))];
  };
  const needParent = missing(anchors.parent, body);
  const needReport = missing(anchors.report, r.content.join("\n"));
  const lines = timedLines(dialogue);
  const stripP = (s: string) => norm(s).replace(/\p{P}/gu, "");
  r.questions = r.questions?.filter(q => {
    const key = stripP(q.text);
    return key.length >= 3 && lines.some(l => l.start === q.time && l.who === "学生" && stripP(l.text).includes(key));
  });
  checkVisible(parent, r);
  const grounded = a.segments.filter(s => s.line && s.focus);
  const topics = new Set(grounded.flatMap(s => [s.focus!, ...(s.continuations ?? []).map(c => c.focus)]));
  const supported = new Set<string>();
  const distinctNames = new Set(r.mastery.map(m => norm(m.name))).size;
  const limit = soften ? Math.min(2, Math.floor((distinctNames-1)/2)) : 0;
  const downgradable: number[] = [];
  const mentions = (text: string, focus: string) => topicCovered(text, focus, anchors.aliases.get(focus));
  const spoken = lines.filter(l => !privateText(l.text));
  const terms = (s: Segment) => [s.focus!, ...(anchors.aliases.get(s.focus!) ?? [])];
  const speech = spoken.map(l => l.text).join("\n");
  const vocabulary = [...grounded.flatMap(terms), speech].join("\n");
  const contexts = grounded.map(s => {
    const rows = spoken.filter(l => l.start >= s.start && l.start < s.end);
    const evidence = [...terms(s), ...rows.map(l => l.text)].join("\n");
    const detail = s.detail && !privateText(s.detail) && (topicCovered(s.detail,s.focus!) || overlaps(s.detail,evidence)) &&
      !unknownConcept(s.detail,evidence,"detail") ? s.detail : "";
    const teacher = [...terms(s), detail, ...rows.filter(l => l.who === "老师").map(l => l.text)].join("\n");
    return { evidence, related: evidence + "\n" + detail, teacher };
  });
  for (const [i, m] of r.mastery.entries()) {
    const tag = `学生知识点第 ${i + 1} 项`;
    const related = grounded.filter((s,j) => alignContains(s.focus!,m.name) ||
      alignContains(contexts[j].related,m.name) || overlaps(m.name,contexts[j].related) ||
      mentions(m.name,s.focus!));
    if (!related.length || claims(m.name) || dailyNonAcademic.test(norm(m.name)) || !validTerm(norm(m.name)) ||
        unknownConcept(m.name,vocabulary,"name"))
      throw new Error(tag + (privateText(m.name) ? "" : "「"+m.name+"」") + "缺少本课教学依据，请改用本课真实讲到的知识点原词或已出现术语");
    const asserts = claims(m.evidence);
    if (m.status === "本课已学习" && !asserts) continue;
    const positive = m.status === "基本掌握" || m.status === "开始运用";
    const rawTime = rawTimes[i];
    const quote = typeof quotes[i] === "string" ? quotes[i].trim() : "";
    const clean = stripP(quote);
    const weak = !!quote && (clean.length < 2 || !/[\p{L}\p{N}]/u.test(clean) || trivialQuote.test(clean));
    const invalidQuote = tag + "判断学生掌握程度须提供不少于 2 字的有效教学相关学生回答 quote 和起点";
    if (weak && downgradable.length >= limit) throw new Error(invalidQuote);
    const time = m.time ?? seconds(rawTime);
    // parseSummary 只保留精确起点，偏移时间须用原始值和唯一学生引文归位。
    const tolerance = typeof rawTime === "string" && /^\d{2,}:[0-5]\d$/.test(rawTime.trim()) ? 5 : 2;
    const student = lines.filter(l => l.who === "学生" && Math.abs(l.start-time) <= tolerance && (!quote || stripP(l.text).includes(clean)));
    let at = student.filter(l => l.start === time);
    if (quote && !at.length) {
      at = student;
      if (!at.length && tolerance === 5 && clean.length >= 4 && !/[？?]/.test(quote)) {
        const hits = lines.filter(l => l.who === "学生" && Math.abs(l.start-time) <= 30 &&
          related.some(s => s.start <= l.start && l.start < s.end) && stripP(l.text).includes(clean));
        if (hits.length === 1) at = hits;
      }
      if (at.length === 1) m.time = at[0].start;
    }
    if (rawTime != null && (typeof rawTime !== "string" || (rawTime.trim() &&
        (m.time == null || !/^(?:\d+:[0-5]\d|\d+):[0-5]\d$/.test(rawTime.trim())))))
      throw new Error(tag + "时间无效，须照抄学生原话起点");

    const replies = [quote,...at.map(l => l.text)];
    const denied = negativeEvidence.test(m.evidence);
    const canSoften = downgradable.length < limit && !asserts && !denied &&
      !replies.some(t => noAnswer.test(t) || /怎么[算做求解]/.test(t) ||
        (/[吗呢][？?。！!\s]*$/.test(t) && !/需要.+吗[？?。]*$/.test(t))) &&
      ![m.evidence,...replies].some(t => dailyNonAcademic.test(norm(t)) || privateText(t)) &&
      (!quote || !Number.isFinite(time) || at.length > 0);
    const when = m.time!;
    const current = a.segments.find(s => s.start <= when && when < s.end);
    const distance = (s: Segment) => Math.max(s.start - when, when - s.end, 0);
    const nearby = (s: Segment, limit: number) => distance(s) <= limit &&
      (!a.parts || a.parts.some(p => p.start <= when && when < p.end && p.start <= s.start && s.start < p.end)) &&
      !a.segments.some(b => b.kind === "课间休息" && b.start < Math.max(when,s.start) && b.end > Math.min(when,s.start));
    let segment = current && grounded.includes(current) ? current : undefined;
    if (current && !segment && at.length) {
      segment = related.filter(s => nearby(s,120)).sort((a,b) => distance(a)-distance(b))[0];
    } else if (current && segment && !related.includes(segment)) {
      const pos = a.segments.indexOf(current);
      segment = related.find(s => nearby(s,15) && Math.abs(a.segments.indexOf(s)-pos) === 1 &&
        ![...current.focus!.matchAll(answerTerms)].some(t => !mentions(contexts[grounded.indexOf(s)].evidence,t[0])) &&
        !at.some(l => mentions(l.text,current.focus!)));
    }
    const segIdx = segment ? grounded.indexOf(segment) : -1;
    const inCluster = (t: string) => grounded.some((s,j) => {
      if (j === segIdx) return t === s.focus || mentions(contexts[j].evidence,t);
      if (!nearby(s,90) || !mentions(contexts[j].evidence,t)) return false;
      return grounded.slice(Math.min(j,segIdx)+1,Math.max(j,segIdx)).every(mid => mentions(m.name,mid.focus!));
    });
    if (m.time != null && (!segment || !related.includes(segment) ||
        [...topics].some(t => mentions(m.name,t) && !inCluster(t)))) {
      if (canSoften && current && at.length === 1) {
        downgradable.push(i);
        continue;
      }
      throw new Error(tag + "与该时刻环节主题不符，不能用其他知识点的回答作为依据");
    }
    if (dailyNonAcademic.test(norm(quote)) || at.some(l => dailyNonAcademic.test(norm(l.text))))
      throw new Error(tag + "学生原话属于日常非教学交流，不能作为掌握依据");
    const contradicts = (text: string) => {
      if (!conflicting(text)) return false;
      if (clean.length < 8) return true;
      const statement = text.trim().replace(/[？?]$/, "");
      if (/什么|怎么|为何|为什么|哪|多少|几[个次]|是否|能否|[吗呢]|啥|\b(?:what|why|how|which|when|where|who)\b/i.test(text)) return true;
      if (statement !== text.trim() && stripP(statement).length < 15) return true;
      const rest = statement.replace(/^[嗯啊呃，,\s]*(?:我还)?我?不知道[，,。\s]+/, "");
      return conflicting(rest) || !stripP(rest).endsWith(clean);
    };
    if (weak && !canSoften) throw new Error(invalidQuote);
    const spokenConflict = conflicting(quote) || at.some(l => contradicts(l.text));
    if (canSoften && (weak || spokenConflict || /多少[？?。]*$/.test(quote))) {
      downgradable.push(i);
      continue;
    }
    if ((positive || asserts || !quote) && (denied || spokenConflict))
      throw new Error(tag + "学生提问或明确表示未能作答，不能作为已掌握的依据");
    if (canSoften && (!quote || at.length !== 1 || !answer(at[0]))) {
      downgradable.push(i);
      continue;
    }
    if (!quote && !asserts) throw new Error(invalidQuote);
    if (!quote || !segment || at.length !== 1 || !answer(at[0]))
      throw new Error(tag + "未命中唯一的学生实质作答原句，请核对 quote/time");
    if (positive || asserts) {
      const idx = lines.indexOf(at[0]);
      const teacher = contexts[segIdx].teacher;
      const reply = at[0].text;
      const confirmed = lines.slice(idx+1,idx+3).some(l => l.who === "老师" &&
        l.start >= segment.start && l.start < segment.end && !privateText(l.text) &&
        /(?:^|[，,。！!\s])(?:对[的了啊呀]?|没错|是的|正确|很好|不错|太棒|完全正确|bingo|yes|yeah|correct|right|exactly|good)(?:[，,。！!\s]|$)/i.test(l.text));
      const asked = lines.slice(Math.max(0,idx-2),idx).some(l => l.who === "老师" &&
        l.start >= segment.start && l.start < segment.end && !privateText(l.text) &&
        !dailyNonAcademic.test(norm(l.text)) && /[？?]|有哪些|是什么|怎么|为什么|多少|哪个|啥/.test(l.text));
      // 回答本身不能给错科词提供旁证。
      const foreign = [...reply.matchAll(answerTerms)].some(match =>
        !norm(m.name).includes(norm(match[0])) && !spoken.some(l => l !== at[0] && norm(l.text).includes(norm(match[0]))));
      if (!overlaps(reply,m.name + "\n" + teacher,true) && (!(confirmed || asked) || foreign || trivialQuote.test(stripP(reply)))) {
        if (canSoften && !foreign) {
          downgradable.push(i);
          continue;
        }
        throw new Error(tag + "学生原话与该知识点或本环节老师发言无实质关联");
      }
    }
    if (positive) {
      if (mentions(m.name,segment.focus!)) supported.add(segment.focus!);
      supported.add(m.name);
    }
  }
  for (const i of downgradable) {
    const m = r.mastery[i];
    m.status = "本课已学习";
    m.evidence = "本课涉及「" + m.name + "」";
    delete m.time;
  }
  const names = new Set([...topics, ...r.mastery.map(m => m.name)]);
  for (const field of [parent, r.topic, r.lead, r.performance, ...r.content, r.issue.title, r.issue.fix, r.review, r.reminder, ...r.mastery.flatMap(m => [m.name, m.evidence]), ...(r.questions ?? []).map(q => q.answer)]) {
    for (const sentence of (field ?? "").split(/[，,；;。！？!?\n]/)) {
      if (!claims(sentence)) continue;
      const named = [...names].filter(t => mentions(sentence,t));
      const known = named.flatMap(t => [t, ...(anchors.aliases.get(t) ?? [])]).sort((a,b) => b.length-a.length);
      let rest = normalizeSymbols(normalizeRatio(sentence)).replace(claim," ");
      for (const t of known) rest = rest.replaceAll(normalizeSymbols(normalizeRatio(t)), "•");
      const unknown = rest.split(/以及|和|与|、|及/).some(item =>
        unknownConcept(item,"") || (!item.includes("•") && /[一-龥]{2}|[a-z]{3}/.test(item.replace(modifiers," "))));
      if (!named.length || unknown || named.some(t => !supported.has(t)))
        throw new Error("学生掌握或独立完成的表述须逐项写明有实际作答依据的对应知识点");
    }
  }
  if (needParent.length || needReport.length)
    throw new MissingContent(needParent.length ? needReport.length ? "both" : "parentSummary" : "report", needParent, needReport);
  const material = [vocabulary, ...grounded.flatMap(s => [s.title,s.detail])].join("\n");
  const relevant = (text: string) => grounded.some(s => mentions(text,s.focus!)) || overlaps(text,material);
  for (const item of r.content) {
    if (/[：:][\s.…]*$/.test(item)) throw new Error("学情要点须写明具体教学内容，不能只保留提纲");
    if (!relevant(item)) throw new Error("学情正文有要点缺少本课教学依据");
  }
  for (const sentence of body.split(/[。！？!?；;\n]/))
    if (teachingAction.test(sentence) && !relevant(sentence)) throw new Error("家长总结正文新增教学内容缺少本课依据");
}

// 只核对有完整正整数题面和明确结论的句子，口述残缺时不补题。
function checkLcm(text: string) {
  if (!/最小公倍数|lowest common multiple/i.test(text)) return;
  const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
  const claim = /(?<![\d.、])([1-9]\d{0,8}(?:(?:、|和|与)[1-9]\d{0,8}){1,7})的(?:最小公倍数|lowestcommonmultiple)(?:是|为|等于|=|[^。！？；\n]{0,90}?找到首个(?:共同倍数|公倍数)(?:是|为)?)(\d+)(?=[。！；\n]|$)/gi;
  for (const [, list, answer] of text.replace(/[ \t]/g, "").matchAll(claim)) {
    const expected = list.split(/[、和与]/).map(Number).reduce((a, b) => a / gcd(a, b) * b);
    if (Number.isSafeInteger(expected) && expected !== Number(answer))
      throw new Error("最小公倍数与题目不符，请只描述方法，不引用有冲突的答案");
  }
}

export function checkVisible(parent: string, r: Omit<ClassReport, "homework" | "next"> & Partial<Pick<ClassReport,"homework"|"next">>) {
  const fields = [parent,r.topic,r.lead,r.performance,...r.content,r.issue.title,r.issue.fix,r.review,r.reminder,r.homework,r.next,
    ...r.mastery.flatMap(m => [m.name,m.evidence]),...(r.questions ?? []).flatMap(q => [q.text,q.answer]),
    ...(r.chapters ?? []).flatMap(c => [c.title,c.point])];
  for (const field of fields) if (field) checkLcm(field);
  if (privateText(fields.join("\n"))) throw new Error("正文含非教学私事或联系方式");
}
