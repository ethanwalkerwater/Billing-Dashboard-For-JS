/** 一句话默认主标签词表（tech-plan S5）。命中任一关键词即取该标签；皆未命中 → 其他。 */

export const PLANNER_EVAL_TAG_RULES = [
  { tag: "表扬", keywords: ["感谢", "谢谢", "很好", "真棒", "满意", "靠谱", "专业", "耐心"] },
  { tag: "改进建议", keywords: ["希望", "建议", "不满", "不够", "太慢", "失望", "吐槽"] },
  { tag: "请求跟进", keywords: ["催", "还没", "何时", "进度", "回复我", "跟进一下"] },
  { tag: "计划相关", keywords: ["方案", "目标", "选校", "规划", "路径", "申请", "专业方向"] },
  { tag: "服务态度", keywords: ["态度", "回复", "迟到", "冷淡", "语气", "响应"] },
] as const;

export type PlannerEvalPrimaryTag =
  | (typeof PLANNER_EVAL_TAG_RULES)[number]["tag"]
  | "其他";

export const PLANNER_EVAL_PRIMARY_TAGS: readonly PlannerEvalPrimaryTag[] = [
  ...PLANNER_EVAL_TAG_RULES.map((r) => r.tag),
  "其他",
];

/** 展示用：优先库内 tag_primary，空则回落自动词表建议 */
export function resolvePlannerEvalTag(
  tagPrimary: string | null | undefined,
  comment: string | null | undefined,
): PlannerEvalPrimaryTag {
  const raw = (tagPrimary ?? "").trim();
  if (raw && (PLANNER_EVAL_PRIMARY_TAGS as readonly string[]).includes(raw)) {
    return raw as PlannerEvalPrimaryTag;
  }
  return defaultTagFromComment(comment);
}

export function defaultTagFromComment(comment: string | null | undefined): PlannerEvalPrimaryTag {
  const text = (comment ?? "").trim();
  if (!text) return "其他";
  for (const rule of PLANNER_EVAL_TAG_RULES) {
    if (rule.keywords.some((kw) => text.includes(kw))) return rule.tag;
  }
  return "其他";
}

/**
 * 同步写答卷：库里已有的答卷不带 tag_primary，主标签只归教务改（同步中途有人改标也不会被写回旧值）；
 * 新答卷按留言给默认主标签。
 */
export function splitSyncRows<T extends { response_record_id: string; comment: string | null }>(rows: T[], storedIds: Set<string>) {
  return {
    existing: rows.filter((row) => storedIds.has(row.response_record_id)),
    fresh: rows.filter((row) => !storedIds.has(row.response_record_id)).map((row) => ({ ...row, tag_primary: defaultTagFromComment(row.comment) })),
  };
}
