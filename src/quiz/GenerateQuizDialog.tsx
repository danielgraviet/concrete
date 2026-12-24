import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Card,
  Checkbox,
  Heading,
  ScrollArea,
  SegmentedControl,
  TextField,
} from '@radix-ui/themes';
import {
  ChevronDownIcon,
  ClipboardIcon,
  Cross2Icon,
} from '@radix-ui/react-icons';
import { isQuizPath, quizFileTitle } from './paths';
import { parsePageRange } from './pdfContext';
import { notePathKey } from './QuizFromNotePrompt';
import { isDocumentFileName, isSlideDeckFileName, noteTitle } from '../vault/fileTree';
import type { QuizDifficulty, QuizGenerationSettings } from '../settings';
import type { AutoQuizAnalysis, AutoQuizCounts, ExistingSourceQuiz } from './autoComposition';

export type GenerateQuizDialogResult = {
  title: string;
  sourcePaths: string[];
  /** Page or slide range text per selected PDF or deck ("3-10, 15"); missing or blank = all. */
  pageRanges: Record<string, string>;
  /** Per-run generation settings (seeded from Settings, not saved back). */
  settings: QuizGenerationSettings;
  sourceIntent: 'generate' | 'recreate' | 'similar';
  sourceQuizContext?: string;
};

type Props = {
  files: string[];
  /** PDFs and slide decks in the vault; selectable as sources alongside notes. */
  pdfFiles: string[];
  existingSourceQuizzes: ReadonlyMap<string, ExistingSourceQuiz>;
  quizSourceIndexReady: boolean;
  /** Currently open note — preselected when it is not a quiz. */
  defaultSourcePath: string;
  folderHint?: string;
  /** Starting counts / difficulty / rubric, from Settings. */
  defaultSettings: QuizGenerationSettings;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (result: GenerateQuizDialogResult) => void;
  onAnalyzeAuto: (sources: string[], pageRanges: Record<string, string>) => Promise<AutoQuizAnalysis>;
};

const SPLIT_FIELDS = [
  ['mcqCount', 'MCQ', 'Multiple choice'],
  ['clozeCount', 'Cloze', 'Cloze'],
  ['openCount', 'Open', 'Open ended'],
] as const;

type SplitKey = (typeof SPLIT_FIELDS)[number][0];

const SPLIT_KEYS: readonly SplitKey[] = ['mcqCount', 'clozeCount', 'openCount'];

const INTENT_LABEL: Record<'generate' | 'recreate' | 'similar', string> = {
  generate: 'Generate',
  recreate: 'Recreate',
  similar: 'Similar',
};

const DIFFICULTY_LABEL: Record<QuizDifficulty, string> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
};

function defaultTitleFromSources(paths: string[]): string {
  if (paths.length === 0) return 'Untitled';
  if (paths.length === 1) return noteTitle(paths[0]);
  return `${noteTitle(paths[0])} +${paths.length - 1}`;
}

function pageRangeError(input: string): string | null {
  try {
    parsePageRange(input);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Scale the visible MCQ/cloze/open counts to a new total, keeping their proportions. */
function scaleSplitCounts(current: AutoQuizCounts, total: number): AutoQuizCounts {
  const target = Math.max(0, Math.round(total));
  const values = SPLIT_KEYS.map((key) => Math.max(0, current[key]));
  const sum = values.reduce((a, b) => a + b, 0);
  if (sum === 0) {
    return { ...current, mcqCount: target, clozeCount: 0, openCount: 0 };
  }
  const exact = values.map((value) => (value / sum) * target);
  const floored = exact.map(Math.floor);
  let leftover = target - floored.reduce((a, b) => a + b, 0);
  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .filter(({ index }) => values[index] > 0)
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; leftover > 0 && order.length > 0; i = (i + 1) % order.length, leftover -= 1) {
    floored[order[i].index] += 1;
  }
  return {
    ...current,
    mcqCount: floored[0],
    clozeCount: floored[1],
    openCount: floored[2],
  };
}

/** Set one visible split count without touching the others; the total follows it. */
function setSplitCountIn(
  current: AutoQuizCounts,
  key: SplitKey,
  raw: number,
): AutoQuizCounts {
  const otherVisible =
    current.mcqCount + current.clozeCount + current.openCount - current[key];
  const max = Math.max(0, 50 - current.codeCount - otherVisible);
  const next = Number.isFinite(raw)
    ? Math.max(0, Math.min(max, Math.round(raw)))
    : 0;
  const result = { ...current };
  result[key] = next;
  return result;
}

/**
 * Pick source note(s) and a quiz title before calling the AI generator.
 * Defaults to the open note and starts auto composition immediately.
 * The main view only shows total questions and the MCQ/cloze/open split;
 * sources, title, style, difficulty and code questions live under Options.
 */
export function GenerateQuizDialog({
  files,
  pdfFiles,
  existingSourceQuizzes,
  quizSourceIndexReady,
  defaultSourcePath,
  folderHint,
  defaultSettings,
  busy = false,
  onCancel,
  onConfirm,
  onAnalyzeAuto,
}: Props) {
  const noteFiles = useMemo(
    () => {
      const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
      const currentDir = defaultSourcePath ? dirOf(defaultSourcePath) : null;
      // Clicked note first, then notes in its folder, then everything else; A–Z within each group.
      const rank = (path: string) =>
        path === defaultSourcePath ? 0 : currentDir !== null && dirOf(path) === currentDir ? 1 : 2;
      return [...files, ...pdfFiles]
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    },
    [files, pdfFiles, defaultSourcePath],
  );

  const initialSources = useMemo(() => {
    if (defaultSourcePath) {
      return [defaultSourcePath];
    }
    return noteFiles[0] ? [noteFiles[0]] : [];
  }, [defaultSourcePath, noteFiles]);

  const [selected, setSelected] = useState<string[]>(initialSources);
  const [title, setTitle] = useState(() =>
    quizFileTitle(defaultTitleFromSources(initialSources)).replace(/^Quiz\s+/, ''),
  );
  const [optionsOpen, setOptionsOpen] = useState(false);

  const [counts, setCounts] = useState(() => {
    const result = { mcqCount: 0, clozeCount: 0, openCount: 0, codeCount: 0 };
    let remaining = 50;
    for (const key of ['mcqCount', 'clozeCount', 'openCount', 'codeCount'] as const) {
      result[key] = Math.min(remaining, defaultSettings[key]);
      remaining -= result[key];
    }
    return result;
  });
  const [difficulty, setDifficulty] = useState<QuizDifficulty>(defaultSettings.difficulty);
  const [sourceIntent, setSourceIntent] = useState<'generate' | 'recreate' | 'similar'>(() =>
    defaultSourcePath && isQuizPath(defaultSourcePath) ? 'similar' : 'generate',
  );
  const [analyzing, setAnalyzing] = useState(() => initialSources.length > 0);
  const [analysisPending, setAnalysisPending] = useState(false);
  const [pageRanges, setPageRanges] = useState<Record<string, string>>({});
  const visibleTotal = counts.mcqCount + counts.clozeCount + counts.openCount;
  const totalQuestions = visibleTotal + counts.codeCount;
  const relatedQuizzes = [...new Map(
    selected
      .map((path) => existingSourceQuizzes.get(notePathKey(path)))
      .filter((quiz): quiz is ExistingSourceQuiz => Boolean(quiz))
      .map((quiz) => [notePathKey(quiz.quizPath), quiz] as const),
  ).values()];
  const rangeInvalid = selected.some((path) => isDocumentFileName(path) && pageRangeError(pageRanges[path] ?? ''));
  const analyzeRef = useRef(onAnalyzeAuto);
  analyzeRef.current = onAnalyzeAuto;
  const selectionKey = selected.join('\n');
  const rangeKey = selected
    .filter(isDocumentFileName)
    .map((path) => `${path}\t${pageRanges[path] ?? ''}`)
    .join('\n');
  const [trackedSelection, setTrackedSelection] = useState(selectionKey);
  const [settledRangeKey, setSettledRangeKey] = useState(rangeKey);
  if (trackedSelection !== selectionKey) {
    setTrackedSelection(selectionKey);
    setSettledRangeKey(rangeKey);
  }
  const rangesSettling = settledRangeKey !== rangeKey;
  const canSubmit =
    !busy &&
    !analyzing &&
    !analysisPending &&
    !rangesSettling &&
    selected.length > 0 &&
    (sourceIntent === 'recreate' || totalQuestions > 0) &&
    !rangeInvalid;

  useEffect(() => {
    if (!rangesSettling) return undefined;
    const timer = window.setTimeout(() => setSettledRangeKey(rangeKey), 400);
    return () => window.clearTimeout(timer);
  }, [rangeKey, rangesSettling]);

  useEffect(() => {
    if (selected.length > 0 && !quizSourceIndexReady) {
      setAnalyzing(true);
      setAnalysisPending(false);
      return;
    }
    if (selected.length === 0 || rangeInvalid || rangesSettling) {
      setAnalyzing(false);
      setAnalysisPending(rangesSettling && selected.length > 0 && !rangeInvalid);
      return;
    }

    if (relatedQuizzes.length > 0) {
      const combined: AutoQuizCounts = { mcqCount: 0, clozeCount: 0, openCount: 0, codeCount: 0 };
      for (const quiz of relatedQuizzes) {
        for (const key of Object.keys(combined) as (keyof AutoQuizCounts)[]) {
          combined[key] += quiz.counts[key];
        }
      }
      let remaining = 50;
      for (const key of ['mcqCount', 'clozeCount', 'openCount', 'codeCount'] as const) {
        combined[key] = Math.min(combined[key], remaining);
        remaining -= combined[key];
      }
      setCounts(combined);
      setSourceIntent('similar');
      setAnalyzing(false);
      setAnalysisPending(false);
      return;
    }

    let cancelled = false;
    setAnalysisPending(false);
    setAnalyzing(true);
    const ranges = Object.fromEntries(
      selected.filter(isDocumentFileName).map((path) => [path, pageRanges[path] ?? '']),
    );
    const timer = window.setTimeout(() => {
      void analyzeRef
        .current(selected, ranges)
        .then((detected) => {
          if (cancelled) return;
          const { sourceIntent: detectedIntent, ...detectedCounts } = detected;
          setCounts(detectedCounts);
          setSourceIntent(detectedIntent);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          console.error('Quiz composition estimate failed', error);
        })
        .finally(() => {
          if (!cancelled) setAnalyzing(false);
        });
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [selectionKey, settledRangeKey, rangeInvalid, rangesSettling, selected, pageRanges, quizSourceIndexReady, existingSourceQuizzes]);

  const setTotal = (raw: number) => {
    setCounts((current) => {
      const maxTotal = 50 - current.codeCount;
      const next = Number.isFinite(raw)
        ? Math.max(0, Math.min(maxTotal, Math.round(raw)))
        : 0;
      return scaleSplitCounts(current, next);
    });
  };

  const setSplitCount = (key: SplitKey, raw: number) => {
    setCounts((current) => setSplitCountIn(current, key, raw));
  };

  const setCodeCount = (raw: number) => {
    setCounts((current) => {
      const visible = current.mcqCount + current.clozeCount + current.openCount;
      const max = Math.max(0, 50 - visible);
      const next = Number.isFinite(raw)
        ? Math.max(0, Math.min(max, Math.round(raw)))
        : 0;
      return { ...current, codeCount: next };
    });
  };

  const toggle = (path: string) => {
    setSelected((current) => {
      const next = current.includes(path)
        ? current.filter((p) => p !== path)
        : [...current, path];
      if (next.length > 0) {
        setTitle((prev) => {
          const prevDefault = defaultTitleFromSources(current).replace(/^Quiz\s+/i, '');
          if (!prev.trim() || prev.trim() === prevDefault) {
            return defaultTitleFromSources(next).replace(/^Quiz\s+/i, '');
          }
          return prev;
        });
      }
      return next;
    });
  };

  const submit = () => {
    if (!canSubmit) return;
    const descriptive = title.trim() || defaultTitleFromSources(selected);
    onConfirm({
      title: quizFileTitle(descriptive),
      sourcePaths: selected,
      pageRanges: Object.fromEntries(
        selected.filter(isDocumentFileName).map((path) => [path, pageRanges[path] ?? '']),
      ),
      settings: { ...defaultSettings, ...counts, difficulty },
      sourceIntent,
      sourceQuizContext: relatedQuizzes
        .filter((quiz) => !selected.some((path) => notePathKey(path) === notePathKey(quiz.quizPath)))
        .map((quiz) => `### Existing quiz: ${quiz.quizPath}\n\n${quiz.markdown}`)
        .join('\n\n-----\n\n'),
    });
  };

  const controlsDisabled =
    busy || analyzing || analysisPending || rangesSettling || sourceIntent === 'recreate';
  const sourceSummary =
    selected.length === 1
      ? noteTitle(selected[0])
      : selected.length > 0
        ? `${selected.length} sources`
        : 'No source selected';
  const optionsSummary =
    sourceIntent === 'recreate'
      ? 'Recreate'
      : [
          DIFFICULTY_LABEL[difficulty],
          sourceIntent !== 'generate' ? INTENT_LABEL[sourceIntent] : null,
          counts.codeCount > 0 ? `+${counts.codeCount} code` : null,
        ]
          .filter(Boolean)
          .join(' · ');
  const barTotal = Math.max(1, totalQuestions);
  const statusText = analyzing || analysisPending
    ? 'Reading sources…'
    : sourceIntent === 'recreate'
      ? 'All source questions'
      : counts.codeCount > 0
        ? `${totalQuestions} total (+${counts.codeCount} code)`
        : `${visibleTotal} ${visibleTotal === 1 ? 'question' : 'questions'}`;
  const footerText = selected.length === 0
    ? 'Select at least one source'
    : folderHint
      ? `Saves to ${folderHint}`
      : sourceSummary;

  return (
    <div
      className="mv-overlay mv-prompt-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="generate-quiz-heading"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) onCancel();
      }}
    >
      <Card size="3" className="generate-quiz-panel simple-quiz-panel">
        <div className="gq-header">
          <span className="gq-icon-badge" aria-hidden>
            <ClipboardIcon width={17} height={17} />
          </span>
          <div className="gq-header-copy">
            <Heading size="4" id="generate-quiz-heading">Generate quiz</Heading>
            <span className="gq-subtitle">{sourceSummary}</span>
          </div>
          <button
            type="button"
            className="gq-close"
            aria-label="Close"
            disabled={busy}
            onClick={onCancel}
          >
            <Cross2Icon width={15} height={15} />
          </button>
        </div>

        <div className="gq-body">
          <div className="gq-section">
            <div className="gq-section-head">
              <span className="gq-label">Questions</span>
              <span className="gq-meta">
                {(analyzing || analysisPending) && <span className="gq-spinner" aria-hidden />}
                <span>{statusText}</span>
              </span>
            </div>

            <div className="gq-count-card">
              <div className="gq-count-grid">
                <label className="gq-count-field is-total">
                  <span className="gq-count-label">Total</span>
                  <TextField.Root
                    type="number"
                    size="2"
                    min={0}
                    max={50 - counts.codeCount}
                    value={String(visibleTotal)}
                    disabled={controlsDisabled}
                    aria-label="Total questions"
                    onChange={(e) => setTotal(Number(e.target.value))}
                  />
                </label>

                {SPLIT_FIELDS.map(([key, shortLabel, fullLabel]) => (
                  <label key={key} className="gq-count-field">
                    <span className="gq-count-label">{shortLabel}</span>
                    <TextField.Root
                      type="number"
                      size="2"
                      min={0}
                      max={50 - counts.codeCount - (visibleTotal - counts[key])}
                      value={String(counts[key])}
                      disabled={controlsDisabled}
                      aria-label={fullLabel}
                      onChange={(e) => setSplitCount(key, Number(e.target.value))}
                    />
                  </label>
                ))}
              </div>

              {sourceIntent !== 'recreate' && (
                <div className="gq-ratio-bar" aria-hidden>
                  {counts.mcqCount > 0 && (
                    <span
                      className="gq-ratio-seg mcq"
                      style={{ width: `${(counts.mcqCount / barTotal) * 100}%` }}
                    />
                  )}
                  {counts.clozeCount > 0 && (
                    <span
                      className="gq-ratio-seg cloze"
                      style={{ width: `${(counts.clozeCount / barTotal) * 100}%` }}
                    />
                  )}
                  {counts.openCount > 0 && (
                    <span
                      className="gq-ratio-seg open"
                      style={{ width: `${(counts.openCount / barTotal) * 100}%` }}
                    />
                  )}
                  {counts.codeCount > 0 && (
                    <span
                      className="gq-ratio-seg code"
                      style={{ width: `${(counts.codeCount / barTotal) * 100}%` }}
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="gq-options-group">
            <button
              type="button"
              className="gq-options-trigger"
              aria-expanded={optionsOpen}
              onClick={() => setOptionsOpen((open) => !open)}
            >
              <ChevronDownIcon className="gq-chevron" width={15} height={15} />
              <span>Options</span>
              <span className="gq-options-summary">{optionsSummary}</span>
            </button>

            {optionsOpen && (
              <div className="gq-options-panel">
                <div className="gq-section">
                  <span className="gq-label">Title</span>
                  <TextField.Root
                    size="2"
                    value={title}
                    disabled={busy}
                    placeholder="t-tests"
                    onChange={(e) => setTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        submit();
                      }
                    }}
                  />
                </div>

                <hr className="gq-divider" />

                <div className="gq-section">
                  <span className="gq-label">Question style</span>
                  <SegmentedControl.Root
                    className="gq-segmented"
                    size="2"
                    value={sourceIntent}
                    disabled={busy || analyzing}
                    onValueChange={(value) => setSourceIntent(value as typeof sourceIntent)}
                  >
                    <SegmentedControl.Item value="generate">Generate</SegmentedControl.Item>
                    <SegmentedControl.Item value="recreate">Recreate</SegmentedControl.Item>
                    <SegmentedControl.Item value="similar">Similar</SegmentedControl.Item>
                  </SegmentedControl.Root>
                  <p className="gq-helper">
                    {sourceIntent === 'recreate'
                      ? 'Preserves the source questions and answer key verbatim.'
                      : sourceIntent === 'similar'
                        ? 'Writes new practice questions matching the source skills and difficulty.'
                        : 'Creates fresh questions from the selected material.'}
                  </p>
                </div>

                <div className="gq-control-row">
                  <div className="gq-section">
                    <span className="gq-label">Difficulty</span>
                    <SegmentedControl.Root
                      className="gq-segmented"
                      size="2"
                      value={difficulty}
                      disabled={busy || analyzing || sourceIntent === 'recreate'}
                      onValueChange={(value) => setDifficulty(value as QuizDifficulty)}
                    >
                      <SegmentedControl.Item value="easy">Easy</SegmentedControl.Item>
                      <SegmentedControl.Item value="medium">Medium</SegmentedControl.Item>
                      <SegmentedControl.Item value="hard">Hard</SegmentedControl.Item>
                    </SegmentedControl.Root>
                  </div>

                  <label className="gq-count-field">
                    <span className="gq-label">Code Qs</span>
                    <TextField.Root
                      type="number"
                      size="2"
                      min={0}
                      max={50 - visibleTotal}
                      value={String(counts.codeCount)}
                      disabled={controlsDisabled}
                      aria-label="Extra code questions"
                      onChange={(e) => setCodeCount(Number(e.target.value))}
                    />
                  </label>
                </div>

                <hr className="gq-divider" />

                <div className="gq-section">
                  <div className="gq-section-head">
                    <span className="gq-label">Sources</span>
                    <span className="gq-pill">{selected.length} selected</span>
                  </div>
                  {noteFiles.length === 0 ? (
                    <p className="gq-helper">
                      No notes available. Create a note or add a PDF or slide deck to your vault first.
                    </p>
                  ) : (
                    <div className="gq-source-list">
                      <ScrollArea
                        type="auto"
                        scrollbars="vertical"
                        className="gq-source-scroll"
                      >
                        {noteFiles.map((path) => {
                          const checked = selected.includes(path);
                          const isDefault = path === defaultSourcePath;
                          const isPdf = isDocumentFileName(path);
                          const isDeck = isSlideDeckFileName(path);
                          const rangeError = isPdf && checked ? pageRangeError(pageRanges[path] ?? '') : null;
                          return (
                            <label
                              key={path}
                              className={`gq-source-row${checked ? ' selected' : ''}`}
                            >
                              <Checkbox
                                className="gq-source-check"
                                checked={checked}
                                disabled={busy || analyzing}
                                onCheckedChange={() => toggle(path)}
                              />
                              <div className="gq-source-copy">
                                <span className="gq-source-name">{noteTitle(path)}</span>
                                <span className="gq-source-path">
                                  {isDeck ? 'Slides · ' : isPdf ? 'PDF · ' : isQuizPath(path) ? 'Existing quiz · ' : ''}
                                  {path}
                                  {isDefault ? ' · current' : ''}
                                </span>
                                {isPdf && checked && (
                                  <div className="gq-source-range">
                                    <TextField.Root
                                      size="1"
                                      value={pageRanges[path] ?? ''}
                                      disabled={busy || analyzing}
                                      placeholder={`${isDeck ? 'Slides' : 'Pages'}, e.g. 1-20, 25 (blank = all)`}
                                      aria-label={`${isDeck ? 'Slides' : 'Pages'} to use from ${noteTitle(path)}`}
                                      onChange={(e) => {
                                        setPageRanges((current) => ({ ...current, [path]: e.target.value }));
                                      }}
                                    />
                                    {rangeError && (
                                      <p className="gq-error">{rangeError}</p>
                                    )}
                                  </div>
                                )}
                              </div>
                            </label>
                          );
                        })}
                      </ScrollArea>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="gq-footer">
          <span className="gq-footer-status">{footerText}</span>
          <div className="gq-footer-actions">
            <Button variant="outline" color="gray" size="2" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
            <Button
              size="2"
              highContrast
              disabled={!canSubmit}
              loading={busy}
              onClick={submit}
            >
              <ClipboardIcon width={14} height={14} />
              Generate quiz
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
