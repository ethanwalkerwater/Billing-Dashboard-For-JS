/** 飞书字段读成字符串 / 老师名单。单独成文件：工作台网页也要 readTeachers，logic.ts 用了 node:crypto 打不进浏览器包 */
export function text(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (Array.isArray(value)) return value.map(text).join("").trim();
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("value" in record) return text(record.value);
    if (typeof record.text === "string") return record.text.trim();
    if (typeof record.name === "string") return record.name.trim();
  }
  return "";
}

/** 课表「老师」是多选，飞书给字符串数组；旧单选和测试夹具是字符串。读成去空、去重、保序的名字数组 */
export function readTeachers(value: unknown): string[] {
  if (value && typeof value === "object" && !Array.isArray(value) && "value" in value) return readTeachers((value as { value: unknown }).value);
  const names = Array.isArray(value) ? value.map(text) : text(value).split(/[,，、]+/);
  return [...new Set(names.map((name) => name.trim()).filter(Boolean))];
}

/** 规范化学生关联 record_id 列表：去空、去重、按字典序排序 */
export const studentIds = (ids: string[] | null | undefined): string[] =>
  [...new Set((ids ?? []).map((id) => id.trim()).filter(Boolean))].sort();

function extractStringIdArray(ids: unknown): { ids: string[]; malformed: boolean } {
  if (!Array.isArray(ids)) return { ids: [], malformed: true };
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !id.trim()) return { ids: [], malformed: true };
    out.push(id.trim());
  }
  return { ids: out, malformed: false };
}

function parseLinkObject(rec: Record<string, unknown>): { ids: string[]; malformed: boolean } {
  const candidates: string[][] = [];
  if ("value" in rec) {
    const inner = parseLinkField(rec.value);
    if (inner.malformed) return { ids: [], malformed: true };
    candidates.push(inner.ids);
  }
  for (const key of ["record_ids", "link_record_ids"] as const) {
    if (!(key in rec)) continue;
    const parsed = extractStringIdArray(rec[key]);
    if (parsed.malformed) return { ids: [], malformed: true };
    candidates.push(studentIds(parsed.ids));
  }
  if (!candidates.length) return { ids: [], malformed: Object.keys(rec).length > 0 };
  const firstSig = JSON.stringify(candidates[0]);
  if (candidates.some((c) => JSON.stringify(c) !== firstSig)) return { ids: [], malformed: true };
  return { ids: candidates[0], malformed: false };
}

/**
 * 严格解析飞书多维表格关联字段，区分「合法空关联 / 合法非空关联 / 结构漂移或残缺」：
 * - POST /records/search：{ link_record_ids: ["rec..."] }
 * - GET /records/:id、GET /records、POST /records/batch_get：[{ record_ids: ["rec..."], text, ... }]
 * 一旦任意元素或 ID 残缺（如混入未知字段、非字符串 ID、纯空白 ID，或同时出现多个身份字段且不一致），
 * 整体判 malformed 且返回空数组，避免把多人课残缺解析成单人子集后误放行共享、合并或替换。
 */
export function parseLinkField(value: unknown): { ids: string[]; malformed: boolean } {
  if (value == null) return { ids: [], malformed: false };
  if (typeof value === "string") return { ids: [], malformed: value.trim() !== "" };
  if (Array.isArray(value)) {
    if (!value.length) return { ids: [], malformed: false };
    const out: string[] = [];
    let hasEmpty = false;
    let hasNonEmpty = false;
    for (const item of value) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return { ids: [], malformed: true };
      const rec = item as Record<string, unknown>;
      if (!("record_ids" in rec) && !("link_record_ids" in rec) && !("value" in rec)) {
        return { ids: [], malformed: true };
      }
      const parsed = parseLinkObject(rec);
      if (parsed.malformed) return { ids: [], malformed: true };
      if (parsed.ids.length) {
        hasNonEmpty = true;
        out.push(...parsed.ids);
      } else {
        hasEmpty = true;
      }
    }
    if (hasEmpty && hasNonEmpty) return { ids: [], malformed: true };
    return { ids: studentIds(out), malformed: false };
  }
  if (typeof value === "object") {
    return parseLinkObject(value as Record<string, unknown>);
  }
  return { ids: [], malformed: true };
}

/**
 * 飞书多维表格关联字段在两类接口返回不同结构：
 * - POST /records/search：{ link_record_ids: ["rec..."] }
 * - GET /records/:id、GET /records、POST /records/batch_get：[{ record_ids: ["rec..."], text, ... }]
 * 两种结构统一解析并规范化；遇残缺结构返回空数组（不返回残缺子集）。
 */
export function readLinkIds(value: unknown): string[] {
  return parseLinkField(value).ids;
}

/** 描述关联字段结构（不含姓名等 PII），供告警日志排查飞书接口结构变化 */
export function linkFieldShape(value: unknown): string {
  if (value == null) return String(value);
  if (Array.isArray(value)) {
    if (!value.length) return "array(0)";
    const first = value[0];
    const keys = first && typeof first === "object" && !Array.isArray(first) ? Object.keys(first).sort().join(",") : typeof first;
    return `array(${value.length})[${keys}]`;
  }
  if (typeof value === "object") return `object{${Object.keys(value as Record<string, unknown>).sort().join(",")}}`;
  return typeof value;
}

/** 原始「学生」字段存在结构漂移或残缺元素（即使部分元素含 record_ids 也告警，合法空关联不误报） */
export function isUnparsedLinkField(value: unknown, _parsed?: readonly string[]): boolean {
  return parseLinkField(value).malformed;
}
