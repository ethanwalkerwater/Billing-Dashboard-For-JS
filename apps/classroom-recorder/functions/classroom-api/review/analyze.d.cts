interface TranscriptLine {
  speaker: string;
  start: number;
  end: number;
  text: string;
}
export function parseTranscript(text: string): TranscriptLine[];
export function batches(lines: TranscriptLine[], names: string[]): string[];
export function hash(text: string): string;
export function decode(content: string, lines: TranscriptLine[], allowed: Set<number>): {id: string; priority: string; category: string; evidence: (TranscriptLine & {line: number})[]}[];
export function isTeacherCandidate(f: {priority: string; category: string}): boolean;
export function decideTeacherVotes(
  votes: Array<{decision?: string; type?: string; keyLines?: number[]} | null | undefined>,
  finding: {evidence?: Array<{line: number; speaker?: string}>},
  lineCount: number,
): {teacher: true; teacherType: "A" | "B" | "C"; keyLines: number[]} | null;
export function verifyForTeacher(
  findings: Array<{id: string; priority: string; category: string; evidence: (TranscriptLine & {line: number})[]}>,
  lines: TranscriptLine[],
  maskedGroups: string[],
  usage: Record<string, unknown>,
  deadline?: number,
  askFn?: (system: string, input: string, opts: {signal: AbortSignal; timeoutMs: number}) => Promise<string>,
): Promise<Array<Record<string, unknown>>>;
export function analyze(doc: {transcript: string; teacherName?: string; student?: string}, deadline?: number): Promise<{
  findings: Array<ReturnType<typeof decode>[number] & {teacher?: boolean; teacherType?: "A" | "B" | "C"; keyLines?: number[]}>;
  usage: {model: string; input: number; output: number; calls: number; lines: number; urgentChecked: number; teacherChecked?: number; teacherKept?: number; teacherReview?: "ok" | "none" | "failed" | "skipped"; teacherReviewError?: string};
}>;
