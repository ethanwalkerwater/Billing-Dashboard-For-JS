// 阶跃逐字结果 + 本机时间线 → 带老师/学生的整段文字。
// 逐条照搬已定稿的 Python 原型（data/local/asr-diar/work/transcript.py + zh_words.py），改规则要两边一起改并重跑对照：
// 删口水词 → 只在阶跃标点和词边界断句 → 按词定人、短插话并回 → 没有一个字的句子 → 同一人连续说的合成一段。

export type Word = { text: string; start: number; end: number }; // 秒
export type Segment = { start: number; end: number; role: string };
export type Line = { a: number; b: number; r: string; t: string };

const PUNCT = "，。？！、,.?!;；：:";
const END = "。？！?!";
const FILLER = new Set("嗯呃唔啊呀哼哦噢喔诶欸哎唉"); // 「哈」「额」另判：会出现在词里
const WORD_E_PREV = new Set("金名数余限总差前份配超定"); // 金额 名额 数额 …
const WORD_E_NEXT = new Set("外度头"); // 额外 额度 额头
const WORD_HA = new Set("佛尔密萨利达根巴欠"); // 哈佛 哈尔滨 哈密 哈萨克 哈利 哈达 哈根达斯 哈巴狗 哈欠
const ACK = new Set("对好行是没不嗯哦"); // 单字应答
// 听的一方插的附和：夹在对方一段话中间时删掉，让对方前后两半接成一段
const BACKCHANNEL = new Set(["对", "对的", "对对", "对对对", "好", "好的", "行", "是", "是的", "是是", "OK", "ok", "没错", "可以", "明白", "懂了", "知道了"]);
const TURN_GAP = 8, TURN_MAX = 90; // 同一个人停 8 秒以上、或一段超过 90 秒，另起一段
const MIN_UNITS = 2;
const GAP_CLAUSE = 3, GAP_SENT = 1.2, GAP_MERGE = 3; // 分句只按阶跃的标点断；3 秒没标点才强断
const SPLIT_MIN = 2; // 分句里对方连续说到几个字才切出来
const NUM = new Set("零一二两三四五六七八九十百千万亿点之分0123456789.%"); // 「百分之八十五」「一千八」整体算一个词

const chars = (s: string) => [...s];
const rstrip = (s: string, set: string) => { const c = chars(s); let n = c.length; while (n && set.includes(c[n - 1])) n--; return c.slice(0, n).join(""); };
const strip = (s: string, set: string) => { const c = chars(rstrip(s, set)); let i = 0; while (i < c.length && set.includes(c[i])) i++; return c.slice(i).join(""); };
const last = (s: string) => chars(s).slice(-1)[0] ?? "";
const bare = (t: string) => rstrip(t, PUNCT + " ");

/** 一个汉字或一个英文/数字词算 1 个单位 */
export const units = (text: string) => (text.match(/[A-Za-z0-9%]+|[一-鿿]/gu) ?? []).length;

function stripFillers(words: Word[]): Word[] {
  const out: Word[] = [];
  words.forEach((w, i) => {
    const ch = rstrip(w.text, PUNCT), tail = w.text.slice(ch.length);
    const prev = i ? last(rstrip(words[i - 1].text, PUNCT)) : "";
    const nxt = i + 1 < words.length ? chars(words[i + 1].text)[0] ?? "" : "";
    const filler = FILLER.has(ch) || (ch === "额" && !WORD_E_PREV.has(prev) && !WORD_E_NEXT.has(nxt)) || (ch === "哈" && !WORD_HA.has(nxt));
    if (filler) {
      // 口水词带的句末标点留给前一个字
      if (tail && out.length && !PUNCT.includes(last(out[out.length - 1].text))) out[out.length - 1] = { ...out[out.length - 1], text: out[out.length - 1].text + tail };
      return;
    }
    out.push(w);
  });
  return out;
}

/** 口吃式重复：我我我 → 我（单字连说 ≥3 次），那个那个 → 那个（只收常见口头禅）；看看、谢谢这类正常叠词不动 */
export function collapseRepeats(text: string) {
  return text.replace(/([一-鿿])\1{2,}/gu, (m, c: string) => ("零一二两三四五六七八九十".includes(c) ? m : c)) // 读数字「一一一」不收
    .replace(/(那个|这个|就是|然后|那么|所以|我们|你看)(?:[，,]?\1)+/gu, "$1");
}

// Python 的 max(dict, key=dict.get)：并列时取最先放进去的
const argmax = (m: Map<string, number>) => { let best = "", v = -Infinity; for (const [k, x] of m) if (x > v) { best = k; v = x; } return best; };

/** 一个识别块里两人都说了不少（英文课常见 80–150 秒的整块）：不硬归给多数方，记作没判断出的「说话人1」（档案提示词里说明过） */
export const MIXED = "说话人1";
function roleOf(a: number, b: number, segs: Segment[]) {
  if (b - a < 0.08) { a -= 0.04; b += 0.04; } // 阶跃有零时长的字，给一点宽度；粗块按原始起止算，不把块外的说话算进来
  const score = new Map<string, number>();
  for (const s of segs) { const o = Math.min(b, s.end) - Math.max(a, s.start); if (o > 0) score.set(s.role, (score.get(s.role) ?? 0) + o); }
  // 粗块（≥ 2 秒）里少数方说了 ≥ 10 秒且占双方说话合计的 ≥ 20%（按实际说话算，不按块长：块里可能大半是静音）：分不开，不归给任何一方
  const said = [...score.values()].sort((x, y) => y - x), minor = said[1] ?? 0, total = said.reduce((s, x) => s + x, 0);
  if (b - a >= 2 && minor >= 10 && minor >= 0.2 * total) return MIXED;
  if (score.size) return argmax(score);
  const mid = (a + b) / 2;
  let best = segs[0], d = Infinity;
  for (const s of segs) { const x = Math.min(Math.abs(s.start - mid), Math.abs(s.end - mid)); if (x < d) { d = x; best = s; } }
  return best.role;
}

function clauses(words: Word[]): Word[][] {
  const out: Word[][] = []; let cur: Word[] = [];
  for (const w of words) {
    if (cur.length && w.start - cur[cur.length - 1].end > GAP_CLAUSE) { out.push(cur); cur = []; }
    cur.push(w);
    if (PUNCT.includes(last(w.text))) { out.push(cur); cur = []; }
  }
  if (cur.length) out.push(cur);
  return out;
}

/** 把逐字 token 按分词结果拼成词，切分只发生在词边界（程咬金不会被切成 程咬|金） */
function groupWords(c: Word[], lengths: number[]) {
  const out: Word[][] = []; let need = 0; lengths = [...lengths];
  for (const tok of c) {
    if (out.length && need > 0) out[out.length - 1].push(tok);
    else { out.push([tok]); need = lengths.length ? lengths.shift()! : 0; }
    if (need > 0) need -= chars(bare(tok.text)).length;
  }
  return out;
}

/** 中文分词（Node 自带 ICU），返回每句的词长（按字计）；相邻的数字片段合成一个词 */
export function segmentZh(texts: string[]): number[][] {
  const seg = new Intl.Segmenter("zh", { granularity: "word" });
  return texts.map((t) => {
    const c = chars(t), merged: number[] = []; let pos = 0;
    for (const s of seg.segment(t)) {
      const n = chars(s.segment).length;
      if (merged.length && NUM.has(c[pos - 1]) && NUM.has(c[pos])) merged[merged.length - 1] += n; else merged.push(n);
      pos += n;
    }
    return merged;
  });
}

type Run = Line & { w: number };

export function buildLines(words: Word[], segments: Segment[], segment: (t: string[]) => number[][] = segmentZh): Line[] {
  if (!segments.length) throw new Error("时间线为空"); // 空时间线由调用方转腾讯兜底
  const segs = [...segments].sort((x, y) => x.start - y.start || x.end - y.end);
  const cl = clauses(stripFillers(words)).filter((c) => units(c.map((w) => w.text).join("")));
  const lengths = segment(cl.map((c) => c.map((w) => bare(w.text)).join("")));
  const cs: Line[] = [];
  cl.forEach((c, ci) => {
    // 分句内按词定人，再把不到 SPLIT_MIN 个字的小段并回邻段：短插话不单独成句，长插话照样切开
    const runs: Run[] = [];
    for (const wd of groupWords(c, lengths[ci])) {
      const t = wd.map((x) => x.text).join(""), a = wd[0].start, b = wd[wd.length - 1].end;
      const vote = new Map<string, number>();
      for (const x of wd) { const r = roleOf(x.start, x.end, segs); vote.set(r, (vote.get(r) ?? 0) + Math.max(x.end - x.start, 0.04)); }
      const r = argmax(vote), w = [...vote.values()].reduce((p, q) => p + q, 0);
      const prev = runs[runs.length - 1];
      if (prev && prev.r === r) { prev.b = b; prev.t += t; prev.w += w; } else runs.push({ a, b, r, t, w });
    }
    while (runs.length > 1 && Math.min(...runs.map((x) => units(x.t))) < SPLIT_MIN) {
      let i = 0;
      runs.forEach((x, k) => { const u = units(x.t), ui = units(runs[i].t); if (u < ui || (u === ui && x.w < runs[i].w)) i = k; });
      const j = i === runs.length - 1 || (i > 0 && runs[i - 1].w >= runs[i + 1].w) ? i - 1 : i + 1;
      const [x, y] = runs[i].a <= runs[j].a ? [runs[i], runs[j]] : [runs[j], runs[i]];
      runs.splice(Math.min(i, j), 2, { a: x.a, b: y.b, r: runs[j].r, t: x.t + y.t, w: x.w + y.w });
    }
    for (const { a, b, r, t } of runs) cs.push({ a, b, r, t });
  });
  const lines: Line[] = [];
  for (const c of cs) {
    const p = lines[lines.length - 1];
    if (p && p.r === c.r && c.a - p.b <= GAP_SENT && !END.includes(last(p.t))) { p.b = c.b; p.t += c.t; } else lines.push({ ...c });
  }
  return turns(noSingleChar(lines));
}

const round2 = (x: number) => Math.round(x * 100) / 100;

function noSingleChar(lines: Line[]): Line[] {
  const out: Line[] = [];
  lines.forEach((l, i) => {
    l.t = collapseRepeats(l.t);
    if (units(l.t) >= MIN_UNITS) { out.push(l); return; }
    // 1. 并进 3 秒内同一个人的前一句或后一句
    const prev = [...out].reverse().find((x) => x.r === l.r);
    const nxt = lines.slice(i + 1).find((x) => x.r === l.r);
    if (prev && l.a - prev.b <= GAP_MERGE && prev === out[out.length - 1]) { prev.b = l.b; prev.t = rstrip(prev.t, END) + "，" + l.t; return; }
    if (nxt && nxt === lines[i + 1] && nxt.a - l.b <= GAP_MERGE) { nxt.a = l.a; nxt.t = rstrip(l.t, PUNCT) + "，" + nxt.t; return; }
    // 2. 单字应答（对/好/不…）单独成句：删
    if (ACK.has(strip(l.t, PUNCT))) return;
    // 3. 剩下的单字多是被切出来的半个词：并进时间上最近的一句，不管是谁
    const cands = [out[out.length - 1], lines[i + 1]].filter(Boolean) as Line[];
    if (!cands.length) return;
    const dist = (x: Line) => Math.min(Math.abs(x.a - l.b), Math.abs(l.a - x.b));
    const near = cands.reduce((m, x) => (dist(x) < dist(m) ? x : m));
    if (out.length && near === out[out.length - 1]) { near.b = l.b; near.t += l.t; } else { near.a = l.a; near.t = l.t + near.t; }
  });
  return out.filter((l) => units(l.t) >= MIN_UNITS).map((l) => ({ a: round2(l.a), b: round2(l.b), r: l.r, t: l.t }));
}

/** 一个人连续说的话合成一段：先删夹在对方话中间的附和，再把同一人相邻的句子接起来 */
export function turns(lines: Line[]): Line[] {
  const keep = lines.filter((l, i) => {
    const p = lines[i - 1], n = lines[i + 1];
    return !(p && n && p.r === n.r && n.r !== l.r && BACKCHANNEL.has(strip(l.t, PUNCT + " ")) && n.a - p.b <= TURN_GAP);
  });
  const out: Line[] = [];
  for (const l of keep) {
    const p = out[out.length - 1];
    if (p && p.r === l.r && l.a - p.b <= TURN_GAP && l.b - p.a <= TURN_MAX) { p.b = l.b; p.t += (PUNCT.includes(last(p.t)) ? "" : "，") + l.t; } else out.push({ ...l });
  }
  return out;
}
