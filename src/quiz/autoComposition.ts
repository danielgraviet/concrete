import type { QuizGenerationSettings } from '../settings';

export type AutoQuizCounts = Pick<
  QuizGenerationSettings,
  'mcqCount' | 'clozeCount' | 'openCount' | 'codeCount'
>;

export type AutoQuizAnalysis = AutoQuizCounts & {
  sourceIntent: 'generate' | 'recreate' | 'similar';
};

export type ExistingSourceQuiz = {
  quizPath: string;
  markdown: string;
  counts: AutoQuizCounts;
};

export const AUTO_QUIZ_ANALYSIS_SYSTEM = `Estimate a quiz composition from the provided material. Return only one JSON object with integer fields mcqCount, clozeCount, openCount, codeCount, and a sourceIntent string.

sourceIntent must be exactly one of: "generate", "recreate", or "similar".
- "recreate": the source contains an explicit class quiz, test, or exam to transfer into the app. Count every explicit question by its best-fitting type (total up to 50).
- "similar": the source is already a Concrete quiz (file path begins with "Quiz "). Match its composition.
- "generate": ordinary study notes, PDFs, or slides.

For "generate":
- Target 20-25 total questions (fewer only if the source is very short; never pad).
- Make the bulk multiple choice (~15-19).
- clozeCount: 0-2 (usually 2 only when there are concise facts or key terms).
- openCount: 2-3 (for conceptual or explanation prompts).
- codeCount: 0 in almost all cases. Generally avoid code questions — only set 1-2 when the notes contain specific, concrete programming code that is meant to be written, traced, or debugged (never for math formulas, pseudocode, concepts, or passing mentions).

Examples for "generate":
- Typical notes (default): {"mcqCount":18,"clozeCount":2,"openCount":3,"codeCount":0,"sourceIntent":"generate"}
- Notes centered on specific code snippets: {"mcqCount":17,"clozeCount":2,"openCount":3,"codeCount":1,"sourceIntent":"generate"}`;

const GENERATE_TOTAL_CAP = 25;
const GENERATE_TYPE_CAPS: Record<keyof Omit<AutoQuizCounts, 'mcqCount'>, number> = {
  clozeCount: 2,
  openCount: 3,
  codeCount: 2,
};

export function parseAutoQuizCounts(raw: string): AutoQuizAnalysis {
  const match = /\{[\s\S]*\}/.exec(raw);
  if (!match) throw new Error('The AI did not return a usable quiz estimate. Try again.');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    throw new Error('The AI returned an invalid quiz estimate. Try again.');
  }
  const intent = parsed.sourceIntent;
  const sourceIntent = intent === 'recreate' || intent === 'similar' ? intent : 'generate';
  const keys = ['mcqCount', 'clozeCount', 'openCount', 'codeCount'] as const;
  const counts = Object.fromEntries(keys.map((key) => {
    const value = Number(parsed[key]);
    return [key, Number.isFinite(value) ? Math.max(0, Math.min(50, Math.round(value))) : 0];
  })) as AutoQuizCounts;

  if (sourceIntent === 'generate') {
    counts.clozeCount = Math.min(counts.clozeCount, GENERATE_TYPE_CAPS.clozeCount);
    counts.openCount = Math.min(counts.openCount, GENERATE_TYPE_CAPS.openCount);
    counts.codeCount = Math.min(counts.codeCount, GENERATE_TYPE_CAPS.codeCount);
    const nonMcq = counts.clozeCount + counts.openCount + counts.codeCount;
    counts.mcqCount = Math.min(counts.mcqCount, GENERATE_TOTAL_CAP - nonMcq);
  } else {
    let remaining = 50;
    for (const key of keys) {
      counts[key] = Math.min(counts[key], remaining);
      remaining -= counts[key];
    }
  }

  return { ...counts, sourceIntent };
}
