import type { PlannerEvalScores } from "./types";

const AGREE: Record<string, number> = {
  非常同意: 5,
  同意: 4,
  一般: 3,
  不太同意: 2,
  不同意: 1,
};

const PARENT_OVERALL: Record<string, number> = {
  非常满意: 5,
  满意: 4,
  一般: 3,
  不太满意: 2,
  不满意: 1,
};

const STUDENT_OVERALL: Record<string, number> = {
  非常愿意继续: 5,
  愿意继续: 4,
  说不清: 3,
  不太愿意: 2,
  不愿意: 1,
};

function pick(map: Record<string, number>, raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const key = raw.normalize("NFKC").trim();
  return map[key] ?? null;
}

export function mapAgreeScore(raw: string | null | undefined): number | null {
  return pick(AGREE, raw);
}

export function mapOverallScore(raw: string | null | undefined, side: "parent" | "student"): number | null {
  return pick(side === "parent" ? PARENT_OVERALL : STUDENT_OVERALL, raw);
}

export function buildScores(input: {
  service: string | null | undefined;
  plan: string | null | undefined;
  execute: string | null | undefined;
  overall: string | null | undefined;
  side: "parent" | "student";
}): { scores: PlannerEvalScores | null; exceptionCode: string | null } {
  const service = mapAgreeScore(input.service);
  const plan = mapAgreeScore(input.plan);
  const execute = mapAgreeScore(input.execute);
  const overall = mapOverallScore(input.overall, input.side);
  if (service == null || plan == null || execute == null || overall == null) {
    return { scores: null, exceptionCode: "missing_dimension" };
  }
  return { scores: { service, plan, execute, overall }, exceptionCode: null };
}
