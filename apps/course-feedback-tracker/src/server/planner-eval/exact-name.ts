/**
 * 规划评价姓名匹配（M2）：trim + NFKC，保留内部空格。
 * 禁止用 nameMatchKey（会去空格）做自动 matched。
 */
export function exactNameKey(value: string): string {
  return value.normalize("NFKC").trim();
}

export function namesEqualExact(a: string, b: string): boolean {
  return exactNameKey(a) === exactNameKey(b);
}
