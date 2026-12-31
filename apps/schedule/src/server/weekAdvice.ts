import { mask, readCommand, tidy } from "../domain/ai";
import { propose } from "../domain/solver";
import { DAY, MINUTE, WEEKDAYS, weekday, dayLabel, dayStart, fromMinutes, monthKey, span, weekStart } from "../domain/time";
import { isCancelled } from "../domain/types";
import type { Entry, Person } from "../domain/types";
import type { Availability, Proposal, ProposalOption } from "./assistant";
import type { Deps, Settings } from "./ports";

interface Context {
  people: Person[];
  now: number;
  settings: Settings;
  load: (a: number, b: number) => Promise<Entry[]>;
  drafts: (a: number, b: number) => Promise<Entry[]>;
  llm?: Deps["llm"];
}

/** 每个星期几绑定各自的学生。不能把不同日子的名单合并成一节班课。 */
export async function weekAdvice(text: string, ctx: Context): Promise<Proposal | null> {
  const { people, now, settings } = ctx;
  if (!/(周|星期|礼拜)/.test(text)) return null;
  const { masked, names } = mask(tidy(text), people);
  const days = [...masked.matchAll(/(?:周|星期|礼拜)([一二三四五六日天])/g)];
  if (days.length < 2 || !/S\d/.test(masked) || !/排|安排|合适|建议/.test(masked)) return null;
  const pairs = [...masked.matchAll(/(?:周|星期|礼拜)([一二三四五六日天])\s*(?:是|给|安排|排|[:：])?\s*(S\d+)\b/g)];
  if (!pairs.length && ((masked.match(/S\d+/g) ?? []).length < 2 || /一起|同堂|合上|班课/.test(masked))) return null;
  const ask = (ask: string): Proposal => ({ by: "rules", heard: "", groups: [], ask });
  const i = readCommand(text, people, now);
  const tasks = pairs.map(([, d, token]) => ({ wd: "一二三四五六日".indexOf(d === "天" ? "日" : d), student: names.get(token)?.id }));
  if (/[ST]\d+/.test(text) || pairs.length !== days.length || tasks.some(t => !t.student) || (masked.match(/S\d+/g) ?? []).length !== tasks.length ||
      new Set(tasks.map(t => t.wd)).size !== tasks.length || (i.times && i.times !== tasks.length) || i.teachers.length !== 1)
    return ask("请指定一位老师，并把每个上课日和学生配对，例如「周一小林，周二小陈」。");
  if (/别|不|避开|除|改|取消|请假|一起|合上|班课|每周|下下|下月|个月|\d月|\d号|\d日|点|\d[:：]|上周/.test(masked) ||
      i.unclear || i.skip.length || i.off.length || (masked.match(/上午|下午|晚上|早上/g) ?? []).length > 1 ||
      (masked.match(/(?:本|这|下)(?:个)?(?:周|星期|礼拜)/g) ?? []).length > 1)
    return ask("请按同一周、同一时段分别查询，注明老师、星期和学生。");
  const teacher = i.teachers[0], minutes = i.minutes ?? 120;
  const window: [number, number] = i.window ?? (/晚课|晚间/.test(masked) ? [1080, 1290] : [540, 1290]);
  const explicit = /(?:本|这|下)(?:个)?(?:周|星期|礼拜)/.exec(masked)?.[0];
  const next = explicit ? explicit.startsWith("下") : tasks.some(t => weekStart(now) + t.wd * DAY < dayStart(now));
  const monday = weekStart(now) + (next ? 7 : 0) * DAY;
  const rows = tasks.map(t => ({ day: monday + t.wd * DAY, student: t.student! })).sort((a, b) => a.day - b.day);
  // 只在原请求涉及的已同步月份内找本周工作日，不额外读取其他月份。
  const months = new Set(rows.map(r => monthKey(r.day)));
  const otherDays = [0, 1, 2, 3, 4].map(d => monday + d * DAY)
    .filter(d => d >= dayStart(now) && months.has(monthKey(d)) && !rows.some(r => r.day === d));
  const from = Math.min(rows[0].day, ...otherDays);
  const to = Math.max(rows.at(-1)!.day, ...otherDays) + DAY - 1;
  const missing = rows.find(r => !settings.syncedAt[monthKey(r.day)]);
  if (settings.phase !== 4 && missing) return ask(dayLabel(missing.day) + "的课表尚未同步，请先手动同步对应月份。");
  const [live, drafts] = await Promise.all([ctx.load(from, to), ctx.drafts(from, to)]);
  const entries = [...live, ...drafts].filter(e => !isCancelled(e));
  function inspect({ day, student }: { day: number; student: string }) {
    const related = entries.filter(e => e.seats.some(s => !s.cancel && (s.teachers.includes(teacher) || s.students.includes(student))));
    const start = day + window[0] * MINUTE, end = day + window[1] * MINUTE;
    const busy = related.filter(e => e.startsAt < end && e.endsAt > start).sort((a, b) => a.startsAt - b.startsAt);
    const rest = settings.rests.some(([a, b]) => day >= a && day < b);
    // 时间条和最长空档共用同一份日程，不能把分散的空档拼成一节课。
    const availability: Availability = { day, teacher: [], student: [], free: [], rest };
    let cursor = Math.max(start, Math.ceil(now / MINUTE) * MINUTE);
    for (const e of busy) {
      const a = Math.max(start, e.startsAt), b = Math.min(end, e.endsAt);
      if (e.seats.some(s => !s.cancel && s.teachers.includes(teacher))) availability.teacher.push([a, b]);
      if (e.seats.some(s => !s.cancel && s.students.includes(student))) availability.student.push([a, b]);
      if (!rest && a > cursor) availability.free.push([cursor, a]);
      cursor = Math.max(cursor, b);
    }
    if (!rest && cursor < end) availability.free.push([cursor, end]);
    const options: ProposalOption[] = rest ? [] : propose({
      students: [student], teachers: [teacher], kind: "one", types: [i.subject || "一对一"], place: i.place,
      minutes, perWeek: 1, from: day, to: day + DAY, weekdays: [], window, adjacentChoices: true,
    }, related, now, 4).filter(o => !o.warnings.length).map(o => {
      const entry = o.slots[0];
      const gap = Math.min(...related.map(e => Math.max(entry.startsAt - e.endsAt, e.startsAt - entry.endsAt))) / MINUTE;
      const detail = gap === 0 ? "紧接另一项日程，未留休息时间" : gap < 30 ? `与相邻日程只隔 ${Math.floor(gap)} 分钟` : "";
      return { title: span(entry.startsAt, entry.endsAt), detail, warnings: [], changes: [{ op: "create" as const, entry }] };
    });
    const reason = busy.map(e => (e.seats.some(s => !s.cancel && s.teachers.includes(teacher)) ? "老师" : "学生") + " " + span(e.startsAt, e.endsAt) + (drafts.includes(e) ? " 有草稿" : " 已占用"));
    let title = reason.slice(0, 2).join("，");
    if (rest) title = "当天放假";
    else if (day + DAY <= now) title = "日期已过";
    else if (!options.length) {
      const free = Math.floor(Math.max(0, ...availability.free.map(([a, b]) => b - a)) / MINUTE);
      const why = free < minutes ? `最长空档 ${free} 分钟` : "没有合适的完整时段";
      title = [why, title].filter(Boolean).join(" · ");
    }
    return { title, options, availability };
  }
  const inspected = rows.map(inspect);
  const groups = inspected.map(({ title, options }) => ({ title, options }));
  const compared = rows.map((r, j) => ({ ...r, availability: [inspected[j].availability] }));
  const result: Proposal = {
    by: "rules", groups, compare: { teacher, window, rows: compared, syncedAt: Math.min(...rows.map(r => settings.syncedAt[monthKey(r.day)] ?? 0)) },
    heard: [explicit ? "" : "暂按" + (next ? "下周" : "本周"), (i.minutes ? "" : "暂按") + "每节 " + minutes + " 分钟", window.map(fromMinutes).join("–")].filter(Boolean).join(" · "),
  };
  if (!ctx.llm) return result;

  // 原日期有空就只允许原日。改期由教务另行确认，不能挤占其他学生的指定日期。
  const choices = groups.map((g, j) => {
    if (g.options.length) return [inspected[j]];
    return otherDays.map(day => inspect({ day, student: rows[j].student })).filter(c => c.options.length);
  });
  if (!choices.some(c => c.length)) return result;
  const label = (day: number) => WEEKDAYS[weekday(day)];
  const requests = rows.map((row, j) => ({
    原日: label(row.day),
    操作: groups[j].options.length ? "新建" : choices[j].length ? "确认改期" : "待协调",
    可用: choices[j].map(c => ({
      日期: label(c.availability.day),
      时段: c.options.map(o => o.title + (o.detail ? "（间隔短）" : "")),
    })),
  }));
  const prompt = [
    "为一位老师拟一份一对一排课方案，每个原日代表一位指定学生。只返回 JSON，每个原日恰好一行。",
    '新建示例 {"plan":[{"原日":"周一","操作":"新建","日期":"周一","开始":"18:00","结束":"20:00"}]}。',
    '改期示例 {"原日":"周二","操作":"确认改期","日期":"周五","开始":"19:30","结束":"21:30"}。',
    "照抄每行原日和操作，只能用该行可用的完整时段，按所选时段填日期、开始和结束。每个日期最多用一次。",
    "优先排满，其次避开间隔短的时段，再尽量统一开课时间，同等条件优先早结束。无法安排的行操作填待协调，日期、开始、结束填空字符串。",
    JSON.stringify(requests),
  ].join("\n");
  try {
    const plan = JSON.parse(await ctx.llm(prompt, "week"))?.plan;
    if (!Array.isArray(plan) || plan.length !== rows.length) return result;
    const used = new Set<number>();
    const checked = compared.map((row, j) => {
      const line = plan.find(l => l?.原日 === label(row.day));
      if (!line) return null;
      if (line.操作 === "待协调") {
        if (line.日期 !== "" || line.开始 !== "" || line.结束 !== "" || groups[j].options.length) return null;
        return { ...row, options: [] };
      }
      const choice = choices[j].find(c => label(c.availability.day) === line.日期);
      if (!choice || used.has(choice.availability.day)) return null;
      const moved = choice.availability.day !== row.day;
      if (line.操作 !== (moved ? "确认改期" : "新建")) return null;
      if (typeof line.开始 !== "string" || typeof line.结束 !== "string") return null;
      const selected = choice.options.find(o => o.title === line.开始 + "–" + line.结束);
      if (!selected) return null;
      used.add(choice.availability.day);
      return { ...row, ...(moved ? { suggestedDay: choice.availability.day, availability: [...row.availability, choice.availability] } : {}), options: [selected, ...choice.options.filter(o => o !== selected)] };
    });
    // 整份方案通过后再替换，避免前几行已生效、后面才发现漏人或时间错误。
    if (checked.some(r => !r)) return result;
    // 只检查剩余日期可能漏掉互换后能排满的解。这里只匹配同周最多五个备选日。
    const owner = new Map<number, number>();
    function assign(j: number, seen: Set<number>): boolean {
      for (const { availability: { day } } of choices[j]) {
        if (seen.has(day)) continue;
        seen.add(day);
        const prior = owner.get(day);
        if (prior === undefined || assign(prior, seen)) {
          owner.set(day, j);
          return true;
        }
      }
      return false;
    }
    if (used.size < rows.length) {
      for (const j of choices.keys()) assign(j, new Set());
      if (owner.size > used.size) return result;
    }
    const valid = checked.filter(r => r !== null);
    return {
      ...result, by: "model",
      compare: { ...result.compare!, rows: valid.map(({ options, ...row }) => row) },
      groups: valid.map((r, j) => ({ ...groups[j], options: r.options })),
    };
  } catch { return result; }
}
