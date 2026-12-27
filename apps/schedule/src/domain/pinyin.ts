import { TABLE } from "./pinyin-table";

/** 姓和名里常见的另一个读音，两种都认 */
const ALSO: Record<string, string> = { 单: "shan", 曾: "zeng", 仇: "qiu", 解: "xie", 区: "ou", 查: "zha", 盖: "ge", 朴: "piao", 尉: "yu", 乐: "yue", 覃: "qin", 重: "chong", 长: "chang", 翟: "zhai", 缪: "miao", 晟: "sheng", 茜: "xi", 行: "hang", 召: "shao" };
let read: Map<string, string> | null = null;
const table = () => (read ??= new Map(TABLE.split(" ").flatMap((g) => { const py = /^[a-z]+/.exec(g)![0]; return [...g.slice(py.length)].map((c): [string, string] => [c, py]); })));
const soundsOf = (c: string): string[] => (/[\u4e00-\u9fa5]/.test(c) ? [table().get(c), ALSO[c]].filter((x): x is string => !!x) : /\s/.test(c) ? [] : [c]);

/** 从第 i 个字起，每个字吃掉它拼音的开头一段：「ltl」「lintinglan」「lintl」都对得上林听澜 */
const eats = (all: string[][], i: number, q: string): boolean => !q || (i < all.length && (all[i].length ? all[i].some((py) => { for (let n = Math.min(py.length, q.length); n > 0; n--) if (q.startsWith(py.slice(0, n)) && eats(all, i + 1, q.slice(n))) return true; return false; }) : eats(all, i + 1, q)));

const cache = new Map<string, string[][]>();
/** 名字里有这几个字，或拼音从头对得上；打了两个字母以上，只打名不打姓也算 */
export function matches(text: string, q: string): boolean {
  const k = q.trim().toLowerCase().replace(/\s+/g, "").replace(/v(?=e?$|e?[^aeiou])/g, "u"), t = text.toLowerCase();
  if (!k || t.includes(q.trim().toLowerCase())) return true;
  if (!/^[a-z]+$/.test(k)) return false;
  if (!cache.has(t)) cache.set(t, [...t].map(soundsOf));
  const all = cache.get(t)!;
  return eats(all, 0, k) || (k.length > 3 && all.length > 1 && eats(all, 1, k));
}
