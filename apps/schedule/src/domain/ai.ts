import { DAY, MINUTE, addMonths, dateKey, dayStart, fromMinutes, minuteOfDay, monthKey, monthRange, parseDate, weekday, weekStart } from "./time";
import type { Kind, Person } from "./types";
import { PLACES } from "./types";

/** 一句话读成的意图。大模型只负责到这一步，怎么排由 solver 算，撞课永远由代码判断 */
export interface Intent {
  type: "arrange" | "leave" | "cancel" | "move" | "plan" | "free" | "who" | "sub" | "meet" | "join" | "list" | "place" | "closed" | "unknown";
  students: string[];
  teachers: string[];
  subject: string;
  perWeek: number | null;
  minutes: number | null;
  weekdays: number[];
  window: [number, number] | null;
  /** 涉及的日期范围，毫秒 */
  from: number | null;
  to: number | null;
  /** 点了好几天：「明天和周五」。有值时只算这几天 */
  days: number[];
  /** 说的是哪一节：「周六下午」「3 点那节」，当天零点起的分钟数；空 = 当天都算 */
  only: [number, number][];
  /** 「改成线上」「改到滨江」 */
  place: string;
  /** 「以后都改到周三」 */
  every: boolean;
  /** 改期：移到哪天、几点 */
  toDay: number | null;
  toStart: number | null;
  /** 「往后挪一天」「晚半小时」：比原来挪多少分钟 */
  shift: number | null;
  /** 一共几节，不是每周几节 */
  times: number | null;
  /** 点了名来代课的老师 */
  cover: string | null;
  /** 只说了「雅思」「数学」：原话和对得上的科目 */
  said: string;
  maybe: string[];
  /** 「别排某老师」「除了某某」：这些人不要 */
  skip: string[];
  /** 有「别、不要、除了」却没读准避开什么：必须先问，不能照着做 */
  unclear: string;
  /** 「元旦那周不上」「1月12到14号别排」：避开的日子，毫秒 */
  off: [number, number][];
  /** 「取消所有一对一」：只算这几类 */
  kinds: Kind[];
  /** 「最后一节」 */
  nth: "" | "first" | "last";
  /** 说的是会，不是课 */
  meets: boolean;
  /** 「教研会」「备课会」：会叫什么 */
  called?: string;
  /** 这句话里没用上的词：有就不替人预选 */
  extra: string;
}
export const blankIntent = (): Intent => ({ type: "unknown", students: [], teachers: [], subject: "", perWeek: null, minutes: null, weekdays: [], window: null, from: null, to: null, days: [], only: [], place: "", every: false, toDay: null, toStart: null, shift: null, times: null, cover: null, said: "", maybe: [], skip: [], unclear: "", off: [], kinds: [], nth: "", meets: false, extra: "" });

const CN: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 日: 7, 天: 7 };
const digit = (s: string): number => {
  if (/^\d/.test(s)) return Number(s);
  if (s.length === 1) return CN[s] ?? NaN;
  if (s.startsWith("十")) return 10 + (CN[s[1]] ?? 0);
  return s[1] === "十" ? CN[s[0]] * 10 + (CN[s[2]] ?? 0) : NaN;
};
const N = "(\\d{1,2}|[一二两三四五六七八九十]{1,3})";

/** 名字换成代号再发给大模型：学生和老师的真名不出门 */
export function mask(text: string, people: Person[]): { masked: string; names: Map<string, Person> } {
  const names = new Map<string, Person>();
  let masked = text;
  let s = 0, t = 0;
  for (const { key, p } of nameKeys(people)) {
    if (!masked.includes(key)) continue;
    const old = [...names].find(([, x]) => x.id === p.id)?.[0];
    const token = old ?? (p.role === "student" ? `S${++s}` : `T${++t}`);
    names.set(token, p);
    // 前后空开，不然「林知夏3点」会变成「S13点」
    masked = masked.split(key).join(` ${token} `);
  }
  return { masked, names };
}
/** 能叫出这个人的写法，长的优先。同一个叫法对上两个人时不用，避免排错人 */
function nameKeys(people: Person[]) {
  const by = new Map<string, Person[]>();
  for (const p of people) {
    if (!p.active) continue;
    const parts = p.name.split(/\s+/).filter((x) => x.length >= 2);
    for (const key of new Set([p.name, ...parts])) by.set(key, [...(by.get(key) ?? []), p]);
  }
  // 「沈老师」：只有一位姓沈的老师时就是这位
  const sur = new Map<string, Person[]>();
  for (const p of people) if (p.active && p.role === "teacher" && /^[\u4e00-\u9fa5]/.test(p.name)) { const k = `${p.name[0]}老师`; sur.set(k, [...(sur.get(k) ?? []), p]); }
  for (const [k, ps] of sur) if (!by.has(k)) by.set(k, ps);
  return [...by].filter(([, ps]) => ps.length === 1).map(([key, [p]]) => ({ key, p })).sort((a, b) => b.key.length - a.key.length);
}

/** 时间词。没说上午下午的 1–8 点按下午、晚上算，机构没有 8 点的早课 */
function readClock(s: string): number | null {
  const m = new RegExp(`(上午|早上|中午|下午|晚上|晚)?\\s*${N}(?:[:：](\\d{2})|点(半|一刻|三刻|${N}分?)?)`).exec(s.replace(/(周|星期|礼拜)[一二三四五六日天]/g, "$1 "));
  if (!m) return null;
  let h = digit(m[2]);
  if (/下午|晚/.test(m[1] ?? "") && h < 12) h += 12;
  else if (!m[1] && h >= 1 && h <= 8) h += 12;
  const min = m[3] ? Number(m[3]) : m[4] === "半" ? 30 : m[4] === "一刻" ? 15 : m[4] === "三刻" ? 45 : m[5] ? digit(m[5]) : 0;
  return h * 60 + min;
}

function readDay(s: string, now: number): number | null {
  const today = dayStart(now);
  const rel = /大后天|后天|明天|今天/.exec(s)?.[0];
  if (rel) return today + { 今天: 0, 明天: 1, 后天: 2, 大后天: 3 }[rel]! * DAY;
  const md = new RegExp(`(?:${N}月)?${N}[号日]`).exec(s) ?? /(\d{1,2})[/.](\d{1,2})/.exec(s);
  if (md) {
    const month = md[1] ? digit(md[1]) : Number(monthKey(now).slice(5)), date = digit(md[2]);
    if (!(month >= 1 && month <= 12 && date >= 1 && date <= 31)) return null;
    const year = Number(monthKey(now).slice(0, 4)) + (month < Number(monthKey(now).slice(5)) ? 1 : 0);
    return parseDate(`${year}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`);
  }
  const w = /(下下|下|这|本)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/.exec(s);
  if (w) {
    const d = weekStart(now) + ({ 下: 7, 下下: 14 }[w[1] ?? ""] ?? 0) * DAY + (CN[w[2]] - 1) * DAY;
    return !w[1] && d < today ? d + 7 * DAY : d;
  }
  return null;
}

/** 「明天和周五」「1月5号、7号」：连着点了好几天。后面的跟着前面的「下」和月份 */
function readDays(s: string, now: number): { days: number[]; text: string } {
  const found = [...s.matchAll(new RegExp(`大后天|后天|明天|今天|(?:${N}月)?${N}[号日]|(?:下下|下|这|本)?个?(?:周|星期|礼拜)[一二三四五六日天](?![、,和]?[一二三四五六日天])`, "g"))];
  // 「下个月每周二和周四」是每周重复，不是这周的两天
  const weekly = /每|固定|长期|以后|个?月(?!\s*\d)/.test(s);
  for (let i = 0; i < found.length; i++) {
    if (weekly && /[周期拜]./.test(found[i][0])) continue;
    let j = i;
    while (found[j + 1] && /^\s*(?:[和、与跟及,，]|还有|以及)\s*$/.test(s.slice(found[j].index + found[j][0].length, found[j + 1].index))) j++;
    if (j === i) continue;
    let head = "";
    const days = found.slice(i, j + 1).flatMap(([t]) => { const p = /^(?:下下|下|这|本|\d{1,2}月)/.exec(t)?.[0]; if (p) head = p; const d = readDay(p || /天/.test(t.slice(-1)) && !/周|期|拜/.test(t) ? t : /[号日]$/.test(t) && !/周|期|拜/.test(t) ? (/月/.test(head) ? head : "") + t : (/月/.test(head) ? "" : head) + t, now); return d === null ? [] : [d]; });
    return { days: [...new Set(days)].sort((a, b) => a - b), text: s.slice(found[i].index, found[j].index + found[j][0].length) };
  }
  return { days: [], text: "" };
}

/** 「雅思」对上雅思写作、雅思口语；「数学」对上 IG数学、AP数学。取说得最长的那个词 */
function halfSaid(s: string, subjects: string[]): { said: string; maybe: string[] } {
  let said = "", maybe: string[] = [];
  const low = s.toLowerCase();
  for (const x of subjects) for (let n = x.length - 1; n >= Math.max(2, said.length); n--) {
    const w = [x.slice(0, n), x.slice(-n)].find((y) => low.includes(y.toLowerCase()));
    if (!w) continue;
    if (n > said.length) { said = w; maybe = []; }
    if (w === said) maybe.push(x);
    break;
  }
  return { said, maybe };
}

/** 「往后挪一天」「提前半小时」「晚两个小时」 */
const SHIFT = new RegExp(`(往后|向后|推迟|延后|顺延|晚|往前|向前|提前|提早|早)(?:挪|推|移|延|调|改)?了?\\s*(?:${N}\\s*(天|周|个星期|个半小时|个?小时|分钟)|半个?小时)`);
export function shiftIn(text: string): number | null { const m = SHIFT.exec(text); return m && readShift(m); }
function readShift(m: RegExpExecArray): number {
  const n = m[2] ? digit(m[2]) : 0, len = !m[2] ? 30 : m[3] === "天" ? n * 1440 : /周|星期/.test(m[3]) ? n * 7 * 1440 : m[3] === "分钟" ? n : n * 60 + (m[3] === "个半小时" ? 30 : 0);
  return /前|早/.test(m[1]) ? -len : len;
}

/** 只说了几月：已经过去的月份算明年 */
const readMonth = (n: number, now: number) => `${Number(monthKey(now).slice(0, 4)) + (n < Number(monthKey(now).slice(5)) ? 1 : 0)}-${String(n).padStart(2, "0")}`;

/** weekly = 说的是每周固定几天：周几不是日期，只看从哪天起、到哪天止，没说起点就留空 */
function readRange(s: string, now: number, weekly = false): [number | null, number] | null {
  if (weekly) {
    const cut = /(.*?)(?:到|至|直到)\s*((?:这个?|本|下个?|\d{1,2})?月?底|.*[号日].*|.*(?:周|星期)[一二三四五六日天].*)$/.exec(s);
    if (cut && !/下个?月/.test(cut[1])) {
      const from = readDay(cut[1], now), end = cut[2], base = from ?? now;
      const month = /底/.test(end) ? (/下/.test(end) ? addMonths(monthKey(now), 1) : /\d/.test(end) ? monthKey(monthRange(readMonth(Number(/\d+/.exec(end)![0]), now))[0]) : monthKey(base)) : null, to = month ? monthRange(month)[1] : ((d) => (d === null ? null : d + DAY))(readDay(end, base));
      if (to !== null && to > base) return [from, to];
    }
  }
  // 「元旦前」「12月30号之前」：从今天到前一天，不是那一天
  const till = /([^，,。；;]*(?:[号日]|[周期拜][一二三四五六日天]))\s*(?:之前|以前|前(?!天|面))/.exec(s), stop = till && readDay(till[1], now);
  if (stop && stop > dayStart(now) && !/到|至|从/.test(till![1])) return [dayStart(now), stop];
  const month = /下个?月/.test(s) ? addMonths(monthKey(now), 1) : /(这|本)个?月/.test(s) ? monthKey(now) : null;
  if (month) return monthRange(month);
  const m = new RegExp(`${N}月(?!${N}[号日])`).exec(s);
  const n = m ? digit(m[1]) : 0;
  if (n >= 1 && n <= 12) return monthRange(readMonth(n, now));
  const two = /(.+?)(?:到|至|~|—|-)(.+)/.exec(s);
  if (two) {
    const a = readDay(two[1], now);
    let b = readDay(two[2], now);
    // 「下周三到周五」的周五跟着前一个日子走
    if (a !== null && b !== null && b < a) b = readDay(two[2], a);
    if (a !== null && b !== null && b >= a) return [a, b + DAY];
  }
  if (/下(?:个)?(周|星期)(?![一二三四五六日天])/.test(s)) return [weekStart(now) + 7 * DAY, weekStart(now) + 14 * DAY];
  if (/(这|本)(?:个)?(周|星期)(?![一二三四五六日天])/.test(s)) return [weekStart(now), weekStart(now) + 7 * DAY];
  const d = readDay(s, now);
  return d === null ? null : weekly ? [d, d + 28 * DAY] : [d, d + DAY];
}

/** 先把几种写法统一：今晚、一月、1月5到9号 */
export const tidy = (text: string) => text.replace(/元旦(?:那天|当天|节)?(那周|那个?星期)?/g, "1月1日$1").replace(/((?:周|星期)[一二三四五六日天])\s*\/\s*(?=周|星期)/g, "$1、").replace(/(\d{1,2})\/(\d{1,2})\s*(?:到|至|~|–|—|-)\s*(\d{1,2})(?![\d/点:：])/g, "$1月$2号到$1月$3号").replace(/停掉|停了|停上|(?:不上了|不用上了)(?!.*[改挪])/g, "取消").replace(/病了|发烧了?/g, "生病请假").replace(/([二两三四五六七八九]?十[一二三四五六七八九]?)\s*分钟/g, (_, n: string) => `${n.length === 1 ? 10 : n[0] === "十" ? 10 + CN[n[1]] : CN[n[0]] * 10 + (n[2] ? CN[n[2]] : 0)}分钟`).replace(/一刻钟/g, "15分钟").replace(/三刻钟/g, "45分钟").replace(/换成?([^，,。；;]{1,14}?)(?:以外|之外)的?(?:别的|其他)?老师(?:来|去)?[上教带代]?/g, "换个老师，除了$1").replace(/能不能|可不可以|能否/g, "").replace(/(?:时间|老师|地点|其他|其它|其余)(?:的|都)?不变/g, "").replace(/避开([^，,。；;]*?)(?=给|排|加|补|[，,。；;]|$)/g, "别排$1，").replace(/开(一|两)?节/g, "排$1节").replace(/([一二三四五六日天])不来了/g, "$1不来").replace(/(点半?|[:：]\d{2})以后/g, "$1之后").replace(/今(早|晚)/g, "今天$1上").replace(/明(早|晚)/g, "明天$1上").replace(/上上/g, "上")
  .replace(/(^|[^个这下上本])(十[一二]|[一二三四五六七八九十])月/g, (_, a: string, n: string) => `${a}${digit(n)}月`)
  .replace(/(\d{1,2})月(\d{1,2})[号日]?\s*(?:到|至|~|—|-)\s*(\d{1,2})[号日]/g, "$1月$2号到$1月$3号")
  .replace(/(^|[^\d月])(\d{1,2})\s*(?:到|至|~|—|-)\s*(\d{1,2})[号日]/g, "$1$2号到$3号")
  .replace(/a[\s-]*level\s*/gi, "A-Level").replace(/(^|[^A-Za-z])AL\s*(?=[\u4e00-\u9fa5])/gi, "$1A-Level").replace(/(IG|AP|IB)\s+(?=[\u4e00-\u9fa5])/gi, "$1")
  .replace(/参加/g, "到场").replace(/每天|天天/g, "每周一二三四五六日")
  .replace(/([改挪换调])(?=(?:下下?|这|本)?个?(?:周|星期|礼拜)|明天|后天|大后天|上午|下午|晚上|(?:\d{1,2}|[一二两三四五六七八九十]{1,3})(?:月|号|点|[:：]))/g, "$1到").replace(/([改挪换调])到到/g, "$1到");
/** 「不要取消」「算了」：先认出来，不能照着动词做 */
export const REFUSE = /(?:不要|不用|不必|先不|别|不)(?:再|要|用)?(?:取消|改|挪|排|请假|动|调|换)|算了|不变了/;
const MEET = /(?:教研|备课|培训|复盘|沟通|协调|总结|动员)会|家长会|家长会议|会议|例会|开个?会|面谈|碰个?头|约.*(?:聊|谈|见面|见一面|沟通)|约.{0,14}(?:家长|妈妈|爸爸)/;

/** 「改成线上」「换到滨江校区」 */
const where = (s: string) => { const m = new RegExp(`[改换](?:成|为|到|去|上)?\\s*(线上|网课|网上|${PLACES.join("|")})`).exec(s)?.[1] ?? ""; return /线上|网上/.test(m) ? "网课" : m; };

const DAYWORD = "(?:每个?|这个?|本|下个?)?(?:周|星期|礼拜)[一二三四五六日天末](?:[、和]?(?:周|星期|礼拜)?[一二三四五六日天末])*";
const THING = `(?:${DAYWORD}(?:上午|下午|晚上)?|\\s*[ST]\\d+\\s*(?:老师|同学)?|上午|早上|下午|晚上)`, THINGS = `(${THING}(?:\\s*[、和]\\s*${THING})*)`;
const BUT = new RegExp(`除了?${THINGS}(?:的课)?(?:以外|之外|外)?(?:都行|都可以|都可)?`), BUT2 = /除了?([^，,。；;]{1,12}?)(?:以外|之外|外|(?=[，,。；;]))/;
const OUTSIDE = new RegExp(`${THINGS}(?:以外|之外)`);
const AVOID = /(?:但是?|不过|就是)?(?:先别|别|不要|不用|不能|不想)再?(?:排|安排|找|用|选|放|给|让|动|碰)(?:在|到|给|成)?([^，,。；;]*)/, BARE = new RegExp(`(?:别|不要)${THINGS}(?=\\s*(?:$|[，,。；;]))`);
const KEEP = /[^，,。；;]*(?:不动|别动|不变|照旧|不用动|不要动|照常|留着|留下|保留|留一下)(?=$|[，,。；;])/, ONLY = new RegExp(`(?:只|就)(?:留|保留|上)${THINGS}(?:的课)?`), GAP = /([^，,。；;]*[号日周天期](?:那周|那几天|那天)?)(?:就)?(?:不上|不排|停一次|停课|跳过|空着)(?=\s*(?:$|[，,。；;]))/, STAY = /([^，,。；;要]+)(?:不|别)(取消|改|挪|调)(?=$|[，,。；;])/;
/** 「别排周末」「除了某某」「写作不动」：先摘出来，剩下的才当动作读。摘不准的记进 unclear */
export function strip(masked: string): { text: string; not: string[]; unclear: string } {
  let text = masked.replace(/(?:别|不要|不能)太晚/, "别排晚上").replace(/(?:别|不要|不能)太早/, "别排上午"), unclear = "";
  const not: string[] = [];
  // 「林听澜周六的不取消，周日的取消」：人只说了一次，后半句还是他
  const again = (t: string, m: RegExpExecArray, what: string) => { const rest = t.replace(m[0], "，"), one = / [ST]\d+ /.exec(what); return one && !/ [ST]\d+ /.test(rest) && what.replace(one[0], "").replace(/老师|同学|的课?/g, "").trim() ? one[0] : ""; };
  for (let n = 0; n < 6; n++) {
    // 「周日的取消，写作不取消」：别处真要取消，这句才是「写作别动」；「不取消，改到周日」不是
    const but = BUT.exec(text) ?? BUT2.exec(text) ?? OUTSIDE.exec(text) ?? BARE.exec(text) ?? ONLY.exec(text) ?? ((x) => (x && /排|加/.test(text.replace(x[0], "")) ? x : null))(GAP.exec(text)) ?? ((x) => (x && text.replace(x[0], "").includes(x[2]) ? x : null))(STAY.exec(text)), m = but ?? KEEP.exec(text) ?? AVOID.exec(text);
    if (!m) break;
    let what = (but ? m[1] : m[0].replace(/^\s*(?:但是?|不过)|不动|别动|不变|照旧|不用动|不要动|照常|留着|留下|保留|留一下/g, "").replace(AVOID, "$1")).trim();
    const same = /不取消|不改|不挪|不调|不动|别动|不变|照旧|照常/.test(m[0]) ? again(text, m, ` ${what} `) : "";
    if (same) what = ` ${what} `.replace(same, " ").trim();
    // 避开的话里还有动作，或者什么都没说：读不准
    if (!what || /排|改|挪|取消|太|点/.test(what)) unclear ||= m[0].trim(); else not.push(what);
    text = text.replace(m[0], same ? `，${same}` : "，");
  }
  const left = /除了|(?:^|[^特分个])别(?!的|人|处)|不要|不用|不能(?!来)|不想|不排/.exec(text.replace(REFUSE, ""));
  if (left) unclear ||= text.slice(left.index).split(/[，,。；;]/).find((x) => x.trim())!.trim();
  return { text: ` ${text.replace(/^[，,\s]+|[，,\s]+$/g, "").replace(/[，,]\s*[，,]+/g, "，")} `, not, unclear };
}

const USED = /\d{1,2}[:：]\d{2}|A-Level|1[vV]1|往后|向后|往前|向前|推迟|延后|顺延|提前|提早|安排|日程|课程|课表|全部|所有|一起|统一|取消|停课|请假|请|来不了|不来|不在|不上课|不能来|没空|有事|出差|生病|病假|事假|临时|老师|同学|家长|妈妈|爸爸|学生|班课|一对一|晚托班?|值班|自习|刷题|模考|考试|代课|代班|顶班|找人|线上|网上|校区|星期|礼拜|周末|工作日|平时|上午|下午|早上|中午|晚上|今天|明天|大?后天|固定|长期|以后|之后|之前|以前|开始|时间|同一|原来|一下|行不行|可以|麻烦|需要|因为|所以|别的|其他|其它|其余|剩下|最后|最早|最晚|第一|但是?|不过|就是|然后|小时|分钟|会议|开会|小班|随便|什么|圣诞节?|学校|到场|休息|回来|离开|两人|每人|分别|不对|应该|换成|改成|放假|文定|滨江|杨浦|松江|徐滨|网课|[把给帮替让请由跟和与及在从到至的了吧呢吗啊呀就都也再还先那这个位节次堂课全改挪移调换推早晚点半刻分时排加补约开会代顶每周天日月号底下本起成为好我他她它要想只留走上来去各人是有第校区一二三四五六七八九十两末]/g;
/** 这句话里还有哪些词没用上：「周五的课取消，押金退掉」的「押金退掉」 */
function extraOf(s: string, subjects: string[]): string {
  let t = s.replace(new RegExp(subjects.slice().sort((a, b) => b.length - a.length).map((x) => x.replace(/[-+.*?()[\]]/g, "\\$&")).join("|") || "$^", "gi"), " ");
  for (const x of subjects) { const tail = x.replace(/^[A-Za-z-]+/, ""); for (const w of [tail, tail.slice(-2), tail.slice(0, 2)]) if (w.length >= 2) t = t.split(w).join(" "); }
  return t.replace(USED, " ").match(/[\u4e00-\u9fa5]{2,}/)?.[0] ?? "";
}

/** 常见说法直接读，不花钱、不等网络；读不全的返回 unknown，再交给大模型 */
export function readCommand(text: string, people: Person[], now: number, subjects: string[] = []): Intent {
  const all = mask(tidy(text), people), cut = strip(all.masked), masked = cut.text;
  // 只在「除了、别」里提到的人不算这句话要办的人
  const names = new Map([...all.names].filter(([k]) => new RegExp(` ${k}(?!\\d)`).test(` ${masked}`)));
  const namedIn = (t: string) => { if (/模考/.test(t)) return subjects.filter((x) => /模拟?考/.test(x)); const word = t.replace(/的?课|那节|[ST]\d+|的|(?:周|星期|礼拜)[一二三四五六日天末]/g, "").trim().toLowerCase(); return word ? subjects.filter((x) => x.toLowerCase().includes(word)) : []; };
  // 有几月几号、那周：是具体的日子，不是每周几
  const DATED = /\d[号日]|那周|明天|后天|今天/, dated = cut.not.filter((t) => DATED.test(t));
  const out0 = cut.not.filter((t) => !DATED.test(t) && !namedIn(t).length).flatMap((t) => (/周末|星期末|礼拜末/.test(t) ? [5, 6] : [...(/(?:周|星期|礼拜)[一二三四五六日天、和周星期礼拜]*/.exec(t)?.[0] ?? "").matchAll(/[一二三四五六日天]/g)].map((x) => CN[x[0]] - 1))), noPart = cut.not.map((t) => /上午|早上|下午|晚上/.exec(t)?.[0]).filter(Boolean);
  // 「下午 3 点」中间的空格去掉再读
  const s = masked.replace(/ [ST]\d+ /g, "#").replace(/(\d)\s+(?=[点月号日个小])/g, "$1").replace(/(上午|早上|中午|下午|晚上|到|至)\s+(?=\d)/g, "$1").trim();
  const out = blankIntent();
  for (const [, p] of names) (p.role === "student" ? out.students : out.teachers).push(p.id);
  out.unclear = cut.unclear;
  out.skip = [...all.names].filter(([k]) => cut.not.some((t) => new RegExp(`${k}(?!\\d)`).test(t))).map(([, p]) => p.id);
  // 避开的东西认不出来（科目由上面摘掉就够了），也要先问
  for (const t of cut.not) {
    if (DATED.test(t)) continue;
    const named = namedIn(t);
    out.skip.push(...named);
    // 「周二晚上不要」只避开那一天的晚上，做不到；别的认不出来的也先问
    if (!named.length && (!/[ST]\d|周|星期|礼拜|上午|早上|下午|晚上/.test(t) || /[周期拜].*(?:上午|下午|晚上)/.test(t))) out.unclear ||= t;
  }
  out.subject = [...subjects].sort((a, b) => b.length - a.length).find((x) => x && s.toLowerCase().includes(x.toLowerCase())) ?? "";
  if (!out.subject) Object.assign(out, halfSaid(s, subjects));
  const sub = / (T\d+) (?:老师)?(?:来|去)?(?:顶上|顶班|顶|代课|代班|代|替|接着)/.exec(masked) ?? /(?:让|请|由|换成?|移到|移给|转给|交给|挪给) (T\d+) /.exec(masked);
  if (sub && out.teachers.length > 1) { out.cover = names.get(sub[1])!.id; out.teachers = out.teachers.filter((t) => t !== out.cover); }
  // 「林听澜的课换成沈知远上」
  const swapTo = out.students.length && out.teachers.length === 1 && !out.cover ? /的.{0,8}(?:让|由|换成?|改成|换给) (T\d+) (?:老师)?(?:来|去)?(?:上|教|代|带|顶|\s*$)/.exec(masked) : null;
  if (swapTo) { out.cover = out.teachers[0]; out.teachers = []; }
  const per = new RegExp(`(?:每周|一周|每星期)[^，。]{0,3}?${N}(?:次|节)`).exec(s);
  if (per) out.perWeek = digit(per[1]);
  const total = !per && !/每/.test(s) && new RegExp(`(?:^|[^第\\d一二两三四五六七八九十])${N}(?:节|次)`).exec(s);
  if (total) out.times = digit(total[1]); else if (!per && /[加补排]节/.test(s)) out.times = 1;
  // 「从下周一开始每周二、四」：每周的才是要排的那几天
  const days = /(每)(?:个)?(?:周|星期)([一二三四五六日天](?!次)(?:[、,和\s]?(?:周|星期)?[一二三四五六日天](?![点节个次十对]))*)/.exec(s) ?? /(每)?(?:个)?(?:周|星期)([一二三四五六日天](?!次)(?:[、,和\s]?(?:周|星期)?[一二三四五六日天](?![点节个次十对]))*)/.exec(s);
  if (days && (/每|、|和/.test(days[0]) || days[2].length > 1)) out.weekdays = [...new Set([...days[2].matchAll(/[一二三四五六日天]/g)].map((x) => CN[x[0]] - 1))];
  if (/周末/.test(s)) out.weekdays = [5, 6];
  if (/工作日|平时/.test(s)) out.weekdays = [0, 1, 2, 3, 4];
  const listedDays = out.weekdays.length > 0;
  if (out0.length) out.weekdays = (listedDays ? out.weekdays : [0, 1, 2, 3, 4, 5, 6]).filter((d) => !out0.includes(d));
  if (listedDays && out.weekdays.length && !out.perWeek) out.perWeek = /周末|工作日|平时/.test(s) ? null : out.weekdays.length;
  const len = new RegExp(`${N}(个)?(半)?(?:个)?小时|(\\d{2,3})\\s*分钟|半小时`).exec(s);
  if (len) out.minutes = len[4] ? Number(len[4]) : len[1] ? digit(len[1]) * 60 + (len[3] || /个半小时/.test(len[0]) ? 30 : 0) : 30;
  const part = (t: string): [number, number] | null => (/晚上/.test(t) ? [1080, 1290] : /下午/.test(t) ? [720, 1080] : /上午|早上/.test(t) ? [540, 720] : null);
  out.window = part(s);
  // 「别排晚上」：剩下白天；只说别排下午，剩的不连着，先问
  if (noPart.length && !out.window) { if (noPart.every((x) => x === "晚上")) out.window = [540, 1080]; else if (noPart.every((x) => /上午|早上/.test(x!))) out.window = [720, 1290]; else out.unclear ||= `不要${noPart.join("、")}`; }
  // 「下周二、四」是那一周的两天；「每周二、四」不是日期，读起止时先拿掉
  const listed = listedDays && !!days, plain = listed ? s.replace(days![0], /(下|这|本)个?$/.test(s.slice(0, days!.index)) ? "周" : "，") : s;
  // 「从下周一开始每周二、四」：起点单独读，剩下的才是到哪天止
  const since = listedDays ? /从([^，,每]{2,9}?)(?:开始|起)/.exec(plain) : null, tail0 = since ? plain.replace(since[0], "") : plain, start = since && readDay(since[1], now);
  const range = readRange(tail0, start ?? now, listedDays && !/(下|这|本)周/.test(tail0));
  if (range) [out.from, out.to] = range;
  // 「周二和周四」没说每周，就是接下来这一周的两天，不是排四个星期
  else if (listedDays && !/每|固定|长期|以后/.test(s)) [out.from, out.to] = [dayStart(now), dayStart(now) + 7 * DAY];
  if (start) { out.from = start; if (out.to === null || out.to <= start) out.to = start + 28 * DAY; }
  // 要避开的日子：「15号不上」没说几月，就是排课那段时间里的 15 号
  for (const t of dated) {
    const bare = !/月/.test(t) && /[号日]/.test(t.replace(/[周期拜]日/g, "")), near = out.from ?? now, at = (m: number) => `${Number(addMonths(monthKey(near), m).slice(5))}月${t}`;
    const days = (x: string) => { const l = readDays(x, now).days, one = l.length ? null : readDay(x, now); return one === null ? l : [one]; };
    let l = days(bare ? at(0) : t); if (bare && l.some((d) => d < near)) l = days(at(1));
    if (/那周|那个?星期/.test(t) && l.length) out.off.push([weekStart(l[0]), weekStart(l[0]) + 7 * DAY]);
    else if (/到|至|-|~/.test(t)) { const r = readRange(bare ? at(0) : t, now); if (r && r[0] !== null) out.off.push([r[0], r[1]]); else out.unclear ||= t; }
    else if (l.length) out.off.push(...l.map((d): [number, number] => [d, d + DAY])); else out.unclear ||= t;
  }
  // 「一共 6 节」「十节，每周两节」：排满为止，不停在四周
  const sum = per && new RegExp(`(?:^|[^第\\d一二两三四五六七八九十])${N}(?:节|次)`).exec(s.replace(per[0], "")) || new RegExp(`(?:一共|总共|共)${N}(?:节|次)`).exec(s);
  if (sum) out.times = digit(sum[1]);
  // 「找周末两小时补一下」：没说每周、没说几节，就是一节，不是周六周日各一节
  else if (/周末/.test(s) && !out.times && !out.perWeek && !/每|固定|长期|以后|都|各/.test(s)) out.times = 1;
  if (out.times && out.from !== null && (per || /每/.test(s)) && !/到|至|直到/.test(s.replace(/[改挪换调]到/g, ""))) out.to = Math.max(out.to ?? 0, out.from + (Math.ceil(out.times / Math.max(1, out.perWeek ?? out.weekdays.length)) + 3) * 7 * DAY);
  // 「每天晚上，排一周」「连上五天」
  const span0 = new RegExp(`(?:排|连着?上?|上|连续)${N}(天|个?周|个?星期)`).exec(s);
  if (span0) { out.from ??= dayStart(now) + DAY; out.to = out.from + digit(span0[1]) * (/天/.test(span0[2]) ? 1 : 7) * DAY; if (/天/.test(span0[2]) && !listedDays) out.weekdays = []; }
  // 「周五请假，但周六照常」：已经说定了哪天，照常的那天本来就不在里面
  if (range && !listedDays && out0.length && range[1] - (range[0] ?? now) <= DAY) out.weekdays = [];
  const cutAt = /改到|挪到|移到|调到|换到|改成|推迟到|提前到/.exec(s)?.index ?? s.length, head = s.slice(0, cutAt);
  const picked = readDays(head, now);
  if (picked.days.length > 1) { out.days = picked.days; out.from = picked.days[0]; out.to = picked.days.at(-1)! + DAY; out.weekdays = []; out.perWeek = null; if (!out.times && /排|加/.test(s)) out.times = picked.days.length; }
  out.kinds = ([["one", /一对一(?!会)|1\s*[vV对]\s*1/], ["group", /班课/], ["evening", /晚托/], ["drill", /自习|刷题/], ["exam", /模考|考试/]] as [Kind, RegExp][]).filter(([, r]) => r.test(s)).map(([k]) => k);
  out.nth = /最后(?:一|那)节|最晚(?:的|那|一)/.test(s) ? "last" : /第一节|最早(?:的|那|一)|头一节/.test(s) ? "first" : "";
  out.meets = /例会|会议|(?:教研|备课|培训|复盘|沟通|协调|总结|动员)会|家长会|开会|面谈|的会|会都|会全/.test(s);
  out.extra = /(?:跟|和|同|照|像)[^，,。；;]{0,8}(?:一样|相同)|老时间|收(?:一半|全[款价部]|[\d一二三四五六七八九十]+\s*%)|如果[^，,。；;]*|晚到|早走|加到/.exec(s)?.[0] ?? extraOf(s, subjects);
  /** 说的是哪一节：有几点就是那一节，只说下午就是那个下午 */
  const which = (t: string): [number, number][] => { const c = readClock(t), p = part(t); if (c !== null && /[点半刻\d]\s*(?:之后|后面|往后)/.test(t)) return [[c, 1440]]; if (c !== null && /[点半刻\d]\s*(?:之前|以前|前面)/.test(t)) return [[0, c]]; return c !== null ? [[c, c + 1]] : p ? [p] : []; };

  // 「某某每周二晚上七点数学，某老师上」：没说「排」，但人、科目、时间都有了；「某某周六的数学」是在说已有的那节，不算
  const what = out.subject || out.said, bareAsk = !!what && (out.from !== null || out.weekdays.length > 0) && /一起上|找|多上|每|[点:：]/.test(s) && !new RegExp(`的\\s*${what.replace(/[-+.*?()[\]]/g, "\\$&")}\\s*$`, "i").test(s) && !/取消|请假|改|挪|换|移|推|有空|吗|哪|几节|多少|互/.test(s);
  // 「下周请假，课往后推一周」：请假是原因，要办的是改期
  const later = /请假|来不了|不来|不上课|出差|不在/.test(s) && /[，,。；;].*(?:往后|顺延|推迟|延后)/.test(s) && SHIFT.test(s);
  // 「谁能代某老师明天的课」没说几点：按那位老师来不了处理，一节一节找人
  if (/谁|哪/.test(s) && /代|顶/.test(s) && out.teachers.length && !out.window && readClock(s) === null) out.type = "leave";
  else if (/(哪些|哪位|哪个|哪几位|有没有)老师|谁/.test(s) && /有空|空闲|能[^，。]{0,2}[上代带值]|没课/.test(s)) {
    out.type = "who";
    // 晚托谁都能值，不按科目挑
    if (/晚托|值班/.test(s)) { out.subject = ""; out.maybe = []; }
    const two = new RegExp(`${N}(?:[:：]\\d{2}|点半?)\\s*(?:到|至|~|—|-)\\s*(.+)`).exec(s);
    out.toStart = readClock(s);
    const end = two ? readClock((/上午|下午|晚/.exec(s)?.[0] ?? "") + two[2]) : null;
    if (out.toStart !== null && end !== null && end > out.toStart) out.minutes = end - out.toStart;
  }
  // 「某某明天有空吗」问的是学生：把他那几天的课列出来
  else if (out.students.length && !out.teachers.length && /有空|没空|空不空/.test(s) && !/排|加|补|取消|改|挪/.test(s)) out.type = "list";
  else if ((names.size || (range && range[1] - (range[0] ?? now) <= DAY)) && !/排|加|取消|改|挪|教室/.test(s) && (/谁值班|几节|多少节|哪些课|课有哪些|什么课|有课吗|有没有课|什么安排/.test(s) || /看.*课表/.test(s) || /[哪几]节?.{0,3}(?:没上|上了)/.test(s))) out.type = "list";
  else if (out.students.length && (out.cover && !out.teachers.length || /换(?:个|一个|一位|位|下|别的)?老师/.test(s))) { out.type = "sub"; out.only = which(s); }
  else if (names.size && /晚托/.test(s) && /加|排|安排|值/.test(s) && !/取消|请假|每/.test(s)) {
    out.type = "join";
    // 晚托都在下午晚上：「七点半到九点」是 19:30–21:00
    const pm = (m: number | null) => (m !== null && m < 720 ? m + 720 : m), two = new RegExp(`${N}(?:[:：]\\d{2}|点半?)\\s*(?:到|至|~|—|-)\\s*(.+)`).exec(s), end = two ? pm(readClock(two[2])) : null;
    out.toStart = pm(readClock(s)); out.minutes = out.toStart !== null && end !== null && end > out.toStart ? end - out.toStart : null;
  }
  else if (names.size && /[改换]/.test(s) && where(s)) { out.type = "place"; out.place = where(s); out.only = which(s); }
  // 「1月1日放假，全部取消」：没点名，但说清了哪天、全部
  else if (!names.size && /取消|停课/.test(s) && /全部|所有|都|放假/.test(s) && (range || picked.days.length) && cutAt === s.length) { out.type = "closed"; out.only = which(s); }
  else if ((MEET.test(s) || (/约/.test(s) && out.teachers.length > 0 && !out.students.length && !out.subject)) && /约|开|排|安排|加/.test(s) && !/取消|请假|改|挪|推/.test(s)) { out.type = "meet"; out.toStart = readClock(s); const n = /(教研|备课|培训|复盘|沟通|协调|总结|动员)会/.exec(s); if (n) out.called = `${n[1]}会议`; }
  else if (((/取消/.test(s) && cutAt === s.length) || (/请假|来不了|不来|不上课|生病|病假/.test(s) && !out.teachers.length && cutAt === s.length && !later)) && names.size) { out.type = "cancel"; out.only = which(s); }
  else if (out.teachers.length && !later && (out.cover || /请假|不在|出差|来不了|不来|不能来|没空|找人.{0,2}[代顶]/.test(s) || /[点\d半刻].{0,3}(?:走|离开)/.test(s))) { out.type = "leave"; if (/走|离开/.test(s)) out.toStart = readClock(s); else out.only = which(s); }
  else if (names.size && SHIFT.test(s) && !/排|安排|加/.test(s)) {
    const m = SHIFT.exec(s)!, src = readRange(s.replace(m[0], ""), now);
    out.only = which(s.replace(m[0], ""));
    out.shift = readShift(m); out.type = "move"; out.window = null; out.weekdays = [];
    if (!out.days.length) [out.from, out.to] = src ?? [null, null];
  }
  else if (/改到|挪到|移到|调到|换到|改成|推迟|提前到/.test(s)) {
    const [head, tail] = s.split(/改到|挪到|移到|调到|换到|改成|推迟到?|提前到/);
    const src = readRange(head, now);
    if (src && !out.days.length) [out.from, out.to] = src;
    if (src && !listedDays && src[1] - (src[0] ?? now) <= DAY) out.weekdays = [];
    out.only = which(head);
    if (days && !head.includes(days[0])) out.weekdays = [];
    // 「以后都改到周三」：每一周的都改；前面说的周几是原来在哪天上
    if (/以后|每次|每周|(?:所有|全部).*[周期拜][一二三四五六日天]/.test(head)) { out.every = true; out.weekdays = [...head.matchAll(/(?:周|星期|礼拜)([一二三四五六日天])/g)].map((x) => CN[x[1]] - 1); out.from = out.to = null; out.days = []; }
    // 「下周一的课改到下周三」：两个「下周」都从今天算；只说「周三」才跟着原来那节
    out.toDay = readDay(tail ?? "", /今天|明天|后天|[下这本]个?(?:周|星期|礼拜)/.test(tail ?? "") ? now : out.from ?? now);
    // 「周日的改到周六」：同一周的周六还没过，就是这一周的
    if (out.toDay !== null && out.from !== null && /^\s*(?:周|星期|礼拜)[一二三四五六日天]/.test(tail ?? "") && weekStart(out.toDay) > weekStart(out.from) && out.toDay - 7 * DAY >= dayStart(now)) out.toDay -= 7 * DAY;
    out.toStart = readClock(tail ?? "");
    // 「挪到周日下午」的下午是说要去的时间，不是原来那节的
    out.window = part(tail ?? "");
    if ((out.toDay !== null || out.toStart !== null || out.window) && (out.students.length || out.teachers.length)) out.type = "move";
  } else if (/有空|空闲|什么时候有|哪些时间|空档/.test(s) && out.teachers.length) out.type = "free";
  else if (/草稿|起草|下个?月.*(课表|排课)|按(这|本)个?月/.test(s) && !out.perWeek) out.type = "plan";
  else if (/规律/.test(s) && out.students.length && !out.perWeek) out.type = "plan";
  else if (out.students.length && (/排|安排|加|补|找.*时间|约/.test(s) || bareAsk)) {
    out.type = "arrange";
    out.place = /线上|网课|网上/.test(s) ? "网课" : PLACES.find((x) => s.includes(x)) ?? "";
    out.toStart = readClock(s);
    // 「3 点到 6 点」：没说一次多久就是整段；说了就在这段里找
    const till = new RegExp(`${N}(?:[:：]\\d{2}|点半?)\\s*(?:到|至|~|—|-)\\s*(.+)`).exec(s), end = till ? readClock((/上午|下午|晚/.exec(s)?.[0] ?? "") + till[2]) : null;
    if (out.toStart !== null && end !== null && end > out.toStart) { if (!out.minutes) out.minutes = end - out.toStart; else if (end - out.toStart > out.minutes) { out.window = [out.toStart, end]; out.toStart = null; } }
  }
  // 「不对，是周六下午 1 点」：动作在上一句，这里只留住几点
  if (out.type === "unknown") out.toStart = readClock(s);
  return out;
}

/** 给大模型的说明。代号由 mask 生成，回来后再换回真人 */
export function promptFor(masked: string, now: number, subjects: string[], before: string[] = []): string {
  const cal = Array.from({ length: 48 }, (_, i) => dayStart(now) + (i - 2) * DAY).map((d) => `${dateKey(d)}周${"一二三四五六日"[weekday(d)]}`).join(" ");
  return `你帮培训学校的教务把一句中文读成 JSON。只输出 JSON，不解释。
现在是 ${dateKey(now)} 周${"一二三四五六日"[weekday(now)]} ${fromMinutes(minuteOfDay(now))}（北京时间）。日历：${cal}。「这周」「下周」按周一开始算；只说「周六」就是还没过去的最近一个周六。
S1、T1 这类代号代表学生、老师，原样填回，不许编造。

type 只能取一个：
arrange 给学生排新课、加课、补课 | meet 约会议、家长会、和家长聊 | join 把人加进晚托或安排晚托值班 | leave 老师来不了、某位老师的课要换人上（不管有没有说清怎么处理） | sub 学生的课换老师 | cancel 取消课、学生请假 | closed 某天的课全部取消、停课（没点名某个人）| move 把已有的课改到别的时间 | place 把已有的课改网课或换校区 | who 问哪些老师有空（问「谁请假」不算，用 unknown） | free 问某位老师什么时候有空 | list 问某人有哪些课 | plan 按平时的规律起草下个月课表 | unknown 都不是

字段（没说的一律 null 或空数组，不要猜）：
students、teachers：代号数组。leave 时 teachers 是来不了的那位；arrange、meet 时是要来的老师；不要的老师放 avoid
cover：点名来代课或接手的老师代号
avoid：明确不要的老师代号数组
allTeachers：说的是不是全体老师
subject：只能取：${subjects.slice(0, 80).join("、")}。只说了大概（如「数学」「雅思」）就填 null，原话放 subjectSaid
subjectSaid：原话里的科目
times：一共几节；perWeek：每周几次；minutes：一次多少分钟
dates：明确点到的日子数组 "YYYY-MM-DD"（「周二和周四」这种一次性的也展开成日期）
from、to：日期范围，含首尾 "YYYY-MM-DD"，照日历写对年份。说了「这周、下周、这个月、下个月、一月份、某日之前」都要填：「这周」从今天到周日，「下周」从下周一到下周日，「30号之前」从今天到前一天。每周重复但没说到哪天，to 填 null
weekdays：每周重复的周几，0=周一…6=周日；「周末」=[5,6]，「工作日」=[0,1,2,3,4]
skipDates：说了要避开、保留不动的日子数组
start：要排的时间，或说的是哪一节课的开始时间 "HH:MM"。「下午三点」=15:00，「晚上七点半」=19:30；没说上下午时，1–8 点按下午算
partFrom、partTo：只说了「上午、下午、晚上」或一个可选范围时填 "HH:MM"（上午 09:00–12:00，下午 12:00–18:00，晚上 18:00–21:30）
toDate、toTime、toPartFrom、toPartTo：move 时要改到的日期、时间、时段
shift：move 时整体往后挪多少分钟（往前为负，一天=1440）
every：是不是「以后每次都改」
place：文定、滨江、杨浦、松江、徐滨、网课 之一
kinds：只针对某类课时填，取 one 一对一、group 班课、drill 刷题自习、evening 晚托、exam 考试模考
nth：「第一节」填 first，「最后一节」填 last
sick：是不是因为生病
rest：句子里还要做的第二件事，原话照抄；没有就空串
missed：你没法用上面字段表达、但会影响结果的要求，原话照抄；时间、人、原因已经填进字段的不算，「帮忙处理一下」「看看」这类客气话不算；没有就空串
unsure：只有缺了关键信息、完全没法往下做时，才用一句中文问教务；能按常理理解就按常理做，留空串（没说科目、老师、几点都不用问，系统会自己找）
${before.length ? `前面已经说过（这句是在接着说，没重复的条件沿用前面的，合并成完整意图）：${before.map((x) => `「${x}」`).join("")}\n` : ""}这句话：${masked}`;
}

export interface ModelRead { /** 说的是全体老师 */ all: boolean; intent: Intent; rest: string; missed: string; unsure: string; sick: boolean }
/** 大模型的输出不可信：代号必须是我们给的，日期和数字都要合理，不合格的字段丢掉 */
export function readModel(raw: string, names: Map<string, Person>, subjects: string[], now: number): ModelRead {
  const out = blankIntent(), bad: ModelRead = { all: false, intent: out, rest: "", missed: "", unsure: "", sick: false };
  let j: Record<string, unknown>;
  try { j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown>; } catch { return bad; }
  const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" && v ? [v] : []), str = (v: unknown) => (typeof v === "string" && v !== "null" ? v.slice(0, 120) : "");
  const pick = (v: unknown, role: Person["role"]) => [...new Set(list(v).map((x) => names.get(String(x).trim())).filter((p): p is Person => p?.role === role).map((p) => p.id))];
  const day = (v: unknown) => {
    const t = typeof v === "string" && /^20\d{2}-\d{2}-\d{2}$/.test(v) ? parseDate(v) : NaN;
    return t > now - 60 * DAY && t < now + 400 * DAY ? t : null;
  };
  const days = (v: unknown) => [...new Set(list(v).map(day).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const hm = (v: unknown) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? Number(v.slice(0, 2)) * 60 + Number(v.slice(3)) : null);
  const int = (v: unknown, lo: number, hi: number) => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : null);
  const pair = (x: unknown, y: unknown): [number, number] | null => { const a = hm(x), b = hm(y); return a !== null && b !== null && b > a ? [a, b] : null; };
  out.students = pick(j.students, "student"); out.teachers = pick(j.teachers, "teacher"); out.skip = pick(j.avoid, "teacher"); out.cover = pick(j.cover, "teacher")[0] ?? null;
  out.teachers = out.teachers.filter((t) => !out.skip.includes(t) && t !== out.cover);
  out.subject = subjects.includes(str(j.subject)) ? str(j.subject) : "";
  if (!out.subject && str(j.subjectSaid)) { const w = str(j.subjectSaid).toLowerCase(); out.said = str(j.subjectSaid); out.maybe = subjects.filter((x) => x.toLowerCase().includes(w)); if (out.maybe.length === 1) { out.subject = out.maybe[0]; out.said = ""; out.maybe = []; } }
  out.times = int(j.times, 1, 60); out.perWeek = int(j.perWeek, 1, 7); out.minutes = int(j.minutes, 15, 720);
  out.weekdays = [...new Set(list(j.weekdays).filter((x): x is number => int(x, 0, 6) !== null))].sort();
  const dates = days(j.dates), start = hm(j.start), part = pair(j.partFrom, j.partTo), to = day(j.to);
  out.from = day(j.from); out.to = to !== null && (out.from === null || to >= out.from) ? to + DAY : null;
  if (dates.length === 1) { out.from = dates[0]; out.to = dates[0] + DAY; } else if (dates.length > 1) { out.days = dates; out.from = dates[0]; out.to = dates.at(-1)! + DAY; }
  if (dates.length) { out.weekdays = []; out.perWeek = null; }
  out.off = days(j.skipDates).map((d): [number, number] => [d, d + DAY]);
  out.kinds = list(j.kinds).filter((k): k is Kind => ["one", "group", "drill", "evening", "exam"].includes(String(k)));
  out.nth = j.nth === "first" || j.nth === "last" ? j.nth : "";
  out.place = PLACES.includes(str(j.place)) ? str(j.place) : ""; out.every = j.every === true;
  const type = String(j.type), n = out.students.length + out.teachers.length;
  if (["arrange", "meet", "join", "who", "free"].includes(type)) {
    out.toStart = start; out.window = start === null ? part : null;
    // 几点到几点有空、几点到几点上课：时长跟着时段走
    if (type === "who" && start === null && part) { out.toStart = part[0]; out.minutes = part[1] - part[0]; out.window = null; }
    if (out.weekdays.length && !out.perWeek && out.weekdays.length < 5 && !(out.weekdays.join() === "5,6" && out.times === 1)) out.perWeek = out.weekdays.length;
    if (dates.length > 1 && !out.times) out.times = dates.length;
    if (type === "who" && start !== null && !out.minutes) { const b = hm(j.partTo); if (b !== null && b > start) out.minutes = b - start; }
  } else out.only = start !== null ? [[start, start + 1]] : part ? [part] : [];
  // 只说了「元旦前」：从今天算起
  if (out.from === null && out.to !== null && out.to > now) out.from = dayStart(now);
  if (type === "move") {
    out.toDay = day(j.toDate); out.toStart = hm(j.toTime); out.window = pair(j.toPartFrom, j.toPartTo); out.shift = int(j.shift, -20160, 20160);
    if (out.every) { out.weekdays = dates.length === 1 ? [weekday(dates[0])] : out.weekdays; out.from = out.to = null; }
  }
  const ok: Record<string, boolean> = { arrange: out.students.length > 0, meet: out.teachers.length > 0 || j.allTeachers === true, join: n > 0, leave: out.teachers.length > 0, sub: out.students.length > 0, cancel: n > 0, closed: n === 0 && out.from !== null, who: true, free: out.teachers.length > 0, list: n > 0, plan: true, place: n > 0 && !!out.place, move: n > 0 && (out.toDay !== null || out.toStart !== null || out.window !== null || !!out.shift) };
  if (ok[type]) out.type = type as Intent["type"];
  return { all: j.allTeachers === true, intent: out, rest: str(j.rest), missed: str(j.missed), unsure: str(j.unsure), sick: j.sick === true };
}
export const minutesOf = (ms: number) => ms / MINUTE;
