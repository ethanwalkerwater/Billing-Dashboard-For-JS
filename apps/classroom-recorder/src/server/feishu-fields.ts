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
