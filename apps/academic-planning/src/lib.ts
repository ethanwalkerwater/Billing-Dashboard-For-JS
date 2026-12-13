// 纯函数：日期、分组、模板、文件类别。前端和测试共用，不碰网络。

const DAY = 864e5;
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

/** 上海时区的日期 YYYY-MM-DD；时间戳（done_at、created_at）也用它取日期。 */
export const dateOf = (value: string | number | Date = new Date()) => fmt.format(new Date(value));
export const today = () => dateOf();

const D = (s: string) => new Date(`${s}T00:00:00`);
export const days = (s: string, now = today()) => Math.round((D(s).getTime() - D(now).getTime()) / DAY);
export const WK = "日一二三四五六";
/** 本周还剩几天（周日是本周最后一天） */
export const weekLeft = (now = today()) => 6 - ((D(now).getDay() + 6) % 7);
export const md = (s: string) => {
  const d = D(s);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
};
export const ymd = (s: string, now = today()) => (s.slice(0, 4) === now.slice(0, 4) ? md(s) : `${s.slice(0, 4)}年${md(s)}`);

export function rel(s: string, now = today()) {
  const n = days(s, now);
  const d = D(s);
  const left = weekLeft(now);
  if (n < 0) return `逾期 ${-n} 天`;
  if (n === 0) return "今天";
  if (n === 1) return "明天";
  if (n <= left) return `周${WK[d.getDay()]}`;
  if (n <= left + 7) return `下周${WK[d.getDay()]}`;
  return ymd(s, now);
}

export const dueCls = (s: string, now = today()) => (days(s, now) < 0 ? "over" : days(s, now) <= 2 ? "soon" : "");

/** 预估日期只写到月，其他按相对日期 */
export function dueText(due: string | null, est: boolean, now = today()) {
  if (!due) return "";
  if (est) return `约 ${due.slice(0, 4) === now.slice(0, 4) ? "" : `${due.slice(0, 4)}年`}${+due.slice(5, 7)}月`;
  return rel(due, now);
}

export const byDue = <T extends { due: string | null }>(a: T, b: T) => (a.due || "9").localeCompare(b.due || "9");

/** 待办按截止分组：逾期 / 今天 / 本周 / 以后 / 没有日期，空组不出现 */
export function dueGroups<T extends { due: string | null }>(list: T[], now = today()): [string, T[], string?][] {
  const left = weekLeft(now);
  const groups: [string, T[], string?][] = [
    ["逾期", list.filter((t) => t.due && days(t.due, now) < 0), "red"],
    ["今天", list.filter((t) => t.due && days(t.due, now) === 0)],
    ["本周", list.filter((t) => t.due && days(t.due, now) > 0 && days(t.due, now) <= left)],
    ["以后", list.filter((t) => t.due && days(t.due, now) > left)],
    ["没有日期", list.filter((t) => !t.due)],
  ];
  return groups.filter((g) => g[1].length);
}

// ---------- 路线模板：[申请季前几年, 月, 日, 名称, 预估日期] ----------
type TemplateItem = [number, number, number, string, boolean];
export const TEMPLATES: Record<string, { name: string; items: TemplateItem[] }> = {
  uk: {
    name: "英国本科 · G5 经济",
    items: [[-2, 1, 15, "确定英国方向和专业大类", false], [-2, 7, 15, "第一个学术夏校或竞赛", true], [-1, 3, 15, "A-Level 选课", true], [-1, 5, 15, "IGCSE 大考", true], [-1, 11, 15, "第一次雅思", true], [0, 2, 28, "暑期夏校申请", true], [0, 5, 10, "AS 大考", true], [0, 7, 31, "个人陈述初稿", false], [0, 9, 20, "学校 UCAS 校内截止", true], [0, 10, 15, "牛剑 UCAS 申请", false], [1, 1, 29, "UCAS 常规申请", false]],
  },
  us: {
    name: "美本 · 早申",
    items: [[-2, 10, 15, "PSAT 10", true], [-1, 3, 1, "暑期夏校申请", true], [-1, 12, 6, "SAT 首考", true], [0, 3, 14, "SAT 二考", true], [0, 6, 30, "暑期科研或实习", true], [0, 9, 30, "主文书定稿", false], [0, 11, 1, "ED 申请", false], [1, 1, 1, "RD 申请", false]],
  },
};

/** 申请季（入学那年秋季）：G12 今年申请，G11 明年…… 年级不认识就按今年 */
export const seasonYear = (grade: string, now = today()) => +now.slice(0, 4) + Math.max(0, 12 - (Number(grade.replace(/\D/g, "")) || 12));

export const tplRows = (key: string, A: number, now = today()) =>
  TEMPLATES[key].items.map(([yo, mo, dd, t, est], i) => {
    const d = `${A + yo}-${String(mo).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    return { i, d, t, est, past: days(d, now) < 0 };
  });

// ---------- 文件 ----------
export const CATS = ["会议纪要", "成绩单", "标化成绩", "证书", "文书", "推荐信", "其他"];
export function guessCat(n: string) {
  if (/纪要|会议/.test(n)) return "会议纪要";
  if (/推荐/.test(n)) return "推荐信";
  if (/雅思|托福|SAT|ACT|AP |IELTS|TOEFL/i.test(n)) return "标化成绩";
  if (/成绩|transcript|月考|期中|期末/i.test(n)) return "成绩单";
  if (/证书|奖|award|certificate/i.test(n)) return "证书";
  if (/文书|essay|陈述/i.test(n)) return "文书";
  return "其他";
}
export const isImage = (mime: string, name = "") => /^image\//.test(mime) || /\.(png|jpe?g|gif|webp|heic)$/i.test(name);
