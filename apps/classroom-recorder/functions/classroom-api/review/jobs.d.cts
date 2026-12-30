export const VERSION: 2;
export function processReview(lessonId: string, deadline?: number): Promise<{status: string}>;
export function matchSourceTranscript(doc: {generation?: number; transcript?: string | null; rawTranscript?: string | null}, sourceHash: string): string | null;
