import type { QuizDocument, QuizQuestion } from './types';

const NUMBERED_QUESTION = /^[ \t]*(?:Question[ \t]+)?(\d+)[.):][ \t]+(?=\S)/gim;
const OPTION_LABEL = /^[ \t]*(?:\(([A-Z])\)|([A-Z])[.)])(?:[ \t]+|(?=[\r\n]|$))/gm;
const ANSWER_KEY_HEADING = /^[ \t]*(?:#{1,6}[ \t]+)?(?:answer key|answers|solutions)[ \t]*:?[ \t]*$/im;
const PAGE_MARKER = /^\[(?:p\. |slide )\d+\][ \t]*$/gim;
const PDF_PAGE_MARKER = /^\[p\. (\d+)\][ \t]*$/gm;
const VISUAL_CHOICE = /^(?:panel|figure|graph|plot|diagram|image|picture|chart)\s+[A-Z0-9]+\.?$/i;
const PLOT_TICK = '[+−-]?\\d+(?:\\.\\d+)?';
const QQ_PANEL_TEXT = new RegExp(
  `[ \\t]*(?:\\r?\\n[ \\t]*)?${PLOT_TICK}(?:[ \\t]+${PLOT_TICK})+\\r?\\n` +
  `normal quantiles\\r?\\n(?:${PLOT_TICK}\\r?\\n)+data\\r?\\n(Panel [A-Z0-9]+)(?=\\r?\\n|$)`,
  'gi',
);

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function flattenMarkdownTables(text: string): string {
  // PDF extraction leaves cells separated by whitespace. Remove only table
  // syntax in a block with a Markdown header divider.
  const row = /^[ \t]*\|[^\r\n]*\|[ \t]*$/;
  const divider = /^[ \t]*\|(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*$/;
  const lines = text.split(/\r?\n/);
  const flattened: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!row.test(lines[i]) || !divider.test(lines[i + 1] ?? '')) {
      flattened.push(lines[i]);
      continue;
    }
    flattened.push(lines[i].trim().slice(1, -1).replace(/\|/g, ' '));
    i += 1;
    while (row.test(lines[i + 1] ?? '') && !divider.test(lines[i + 2] ?? '')) {
      i += 1;
      flattened.push(lines[i].trim().slice(1, -1).replace(/\|/g, ' '));
    }
  }
  return flattened.join('\n');
}

function questionText(question: QuizQuestion): string {
  if (question.type === 'cloze') return question.prompt.replace(/\{\{([^}]+)\}\}/g, '$1');
  return question.prompt;
}

function answerKeyChoice(key: string, questionNumber: string): string | undefined {
  return new RegExp(`(?:^|\\s)${questionNumber}[.):][ \\t]*\\(?([A-Z])\\)?(?=\\s|$)`, 'im')
    .exec(key)?.[1].toUpperCase();
}

function removeQqPanelText(stem: string, choices: Iterable<string>): string {
  const labels = [...choices].map((text) => text.replace(/\.$/, '').toLowerCase());
  const panels = [...stem.matchAll(QQ_PANEL_TEXT)];
  // Require one complete axis/tick block per choice before stripping plot text.
  if (panels.length < 2 || panels.length !== labels.length ||
    panels.some((panel, i) => panel[1].toLowerCase() !== labels[i])) return stem;
  return stem.replace(QQ_PANEL_TEXT, '');
}

/** Add literal descriptions of visual choices before the text-only recreation pass. */
export async function describePdfChoices(
  source: string,
  describe: (page: number, number: string, question: string) => Promise<Record<string, string>>,
): Promise<string> {
  const keyStart = source.search(ANSWER_KEY_HEADING);
  const body = keyStart < 0 ? source : source.slice(0, keyStart);
  const key = keyStart < 0 ? '' : source.slice(keyStart);
  const pages = [...body.matchAll(PDF_PAGE_MARKER)];
  const questions = [...body.matchAll(NUMBERED_QUESTION)];
  const chunks: string[] = [body.slice(0, questions[0]?.index ?? body.length)];
  for (const [index, question] of questions.entries()) {
    const block = body.slice(question.index, questions[index + 1]?.index);
    const choices = [...block.matchAll(OPTION_LABEL)];
    const choiceText = new Map(choices.map((label, i) => [
      label[1] ?? label[2],
      block.slice(label.index + label[0].length, choices[i + 1]?.index).replace(PAGE_MARKER, '').trim(),
    ]));
    const stem = block.slice(0, choices[0]?.index);
    const keyed = answerKeyChoice(key, question[1]);
    const missing = [...choiceText].filter(([, text]) => !text || VISUAL_CHOICE.test(text)).map(([label]) => label);
    const missingKeyedChoice = keyed && choices.length > 0 && !choiceText.has(keyed);
    if (missingKeyedChoice) missing.push(keyed);
    const page = pages.findLast((marker) => marker.index < question.index);
    if (!missing.length || !page) {
      chunks.push(block);
      continue;
    }
    const descriptions = await describe(Number(page[1]), question[1], block.replace(PAGE_MARKER, '').trim());
    if (missing.some((label) => !descriptions[label])) {
      chunks.push(block);
      continue;
    }
    const describedStem = removeQqPanelText(stem, choiceText.values());
    for (const label of missing) {
      const existing = choiceText.get(label);
      choiceText.set(label, existing ? `${existing} ${descriptions[label]}` : descriptions[label]);
    }
    const describedChoices = [...choiceText];
    if (missingKeyedChoice) describedChoices.sort(([a], [b]) => a.localeCompare(b));
    chunks.push([
      describedStem.trimEnd(),
      ...describedChoices.map(([label, text]) => `(${label}) ${text}`),
      ...[...block.matchAll(PDF_PAGE_MARKER)].map((marker) => marker[0]),
      '',
      '',
    ].join('\n'));
  }
  return chunks.join('') + key;
}

/** Omit PDF questions with evidence that extraction dropped a choice. */
export function preparePdfRecreation(source: string): { text: string; omitted: number } {
  const keyStart = source.search(ANSWER_KEY_HEADING);
  const body = keyStart < 0 ? source : source.slice(0, keyStart);
  const questions = [...body.matchAll(NUMBERED_QUESTION)];
  const kept: string[] = [];
  let omitted = 0;
  questions.forEach((question, index) => {
    const block = body.slice(question.index, questions[index + 1]?.index);
    const choices = [...block.matchAll(OPTION_LABEL)];
    const hasEmptyChoice = choices.some((choice, i) => {
      const text = block.slice(choice.index + choice[0].length, choices[i + 1]?.index).replace(PAGE_MARKER, '').trim();
      return !text || VISUAL_CHOICE.test(text);
    });
    const expected = keyStart < 0 ? undefined : answerKeyChoice(source.slice(keyStart), question[1]);
    const missingKeyedChoice = expected && choices.length > 0 &&
      !choices.some((choice) => (choice[1] ?? choice[2]) === expected);
    if (hasEmptyChoice || missingKeyedChoice) omitted += 1;
    else kept.push(block);
  });
  if (!omitted) return { text: source, omitted };
  if (!kept.length) return { text: '', omitted };
  return {
    text: body.slice(0, questions[0].index) + kept.join('') + (keyStart < 0 ? '' : source.slice(keyStart)),
    omitted,
  };
}

/** Validate before saving. Numbered sources also give us independent question and choice counts. */
export function verifyRecreatedQuiz(
  doc: QuizDocument,
  sources: string[],
  pdfSourcesWithOmissions: ReadonlySet<number> = new Set(),
): QuizDocument {
  const sections = sources.map((source) => {
    const prepared = source.replace(PAGE_MARKER, '');
    return prepared.split(ANSWER_KEY_HEADING, 2);
  });
  const numbered = sections.map(([body]) => [...body.matchAll(NUMBERED_QUESTION)]);
  const hasNumberedSources = numbered.every((matches, sourceIndex) =>
    matches.length > 0 && (pdfSourcesWithOmissions.has(sourceIndex) ||
      matches.every((match, i) => i === 0 || Number(match[1]) === Number(matches[i - 1][1]) + 1)),
  );

  const blocks = sections.flatMap(([body, key], sourceIndex) =>
    numbered[sourceIndex].map((match, i, matches) => ({
      number: match[1],
      body: body.slice(match.index + match[0].length, matches[i + 1]?.index),
      key,
    })),
  );
  if (hasNumberedSources && blocks.length !== doc.questions.length) {
    throw new Error(`Recreation found ${blocks.length} numbered source questions, but the model returned ${doc.questions.length}. The quiz was not saved.`);
  }

  const sourceText = normalize(sections.map(([body]) => body).join('\n'));
  let cursor = 0;
  const questions = doc.questions.map((question, index) => {
    const fail = (part: string): never => {
      throw new Error(`Recreation could not match ${part} in question ${index + 1} to the source. The quiz was not saved.`);
    };
    const prompt = questionText(question);
    let stem = normalize(prompt);
    const block = hasNumberedSources ? blocks[index] : undefined;
    const options = block ? [...block.body.matchAll(OPTION_LABEL)] : [];
    const sourcePrompt = block && options.length >= 2 ? block.body.slice(0, options[0].index).trim() : undefined;
    if (sourcePrompt !== undefined && stem !== normalize(sourcePrompt)) {
      stem = normalize(flattenMarkdownTables(prompt));
    }
    if (block && !normalize(block.body).startsWith(stem)) fail('the wording');
    if (sourcePrompt !== undefined) {
      if (question.type !== 'mcq' || question.options.length !== options.length) fail('the answer choices');
      if (stem !== normalize(sourcePrompt)) fail('the full question');
    }

    const matchText = (text: string, part: string) => {
      const value = normalize(text);
      const match = sourceText.indexOf(value, cursor);
      if (!value || match < 0) fail(part);
      cursor = match + value.length;
    };
    matchText(stem, 'the wording');
    if (question.type === 'code' && question.snippet) matchText(question.snippet, 'the code');
    if (question.type === 'mcq') {
      if (question.options.length < 2 || !question.options.some((option) => option.correct)) fail('the answer selections');
      question.options.forEach((choice, i) => {
        const label = options[i];
        if (block && label) {
          const text = block.body.slice(label.index + label[0].length, options[i + 1]?.index);
          if (normalize(text) !== normalize(choice.text)) fail(`answer choice ${i + 1}`);
        }
        matchText(choice.text, `answer choice ${i + 1}`);
      });
      if (block?.key && options.length) {
        const expected = answerKeyChoice(block.key, block.number);
        if (expected) {
          if (question.options.some((choice, i) => choice.correct !== ((options[i]?.[1] ?? options[i]?.[2]) === expected))) {
            fail('the supplied answer key');
          }
        }
      }
      if (sourcePrompt !== undefined) {
        return { ...question, prompt: sourcePrompt };
      }
    }
    return question;
  });

  return { ...doc, questions, preserveOrder: true };
}
