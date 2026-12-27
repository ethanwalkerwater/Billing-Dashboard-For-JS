/** 每个声母开头的第一个字；按拼音排序，落在哪两个之间就是哪个字母 */
const FIRST = "阿八嚓哒妸发旮哈讥咔垃痳拏噢妑七呥扨它穵夕丫帀", LETTER = "abcdefghjklmnopqrstwxyz";
const zh = (a: string, b: string) => a.localeCompare(b, "zh-Hans-CN-u-co-pinyin");
const letter = (c: string) => { if (!/[\u4e00-\u9fa5]/.test(c)) return c; let i = FIRST.length - 1; while (i > 0 && zh(c, FIRST[i]) < 0) i--; return LETTER[i]; };
const cache = new Map<string, string>();

/** 名字里有这几个字，或拼音首字母从头对得上：「ssy」能找到宋时雨。
 * shortcut: 多音字按最常见的读音，个别姓（如「单」）要打汉字；手机没带拼音排序时退回只按字找 */
export function matches(text: string, q: string): boolean {
  const k = q.trim().toLowerCase(), t = text.toLowerCase();
  if (!k || t.includes(k)) return true;
  if (!/^[a-z]+$/.test(k)) return false;
  if (!cache.has(t)) cache.set(t, [...t].map(letter).join("").replace(/\s/g, ""));
  return cache.get(t)!.startsWith(k);
}
