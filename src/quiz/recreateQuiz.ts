import type { QuizDocument, QuizQuestion } from './types';

const NUMBERED_QUESTION = /^[ \t]*(?:Question[ \t]+)?(\d+)[.):][ \t]+(?=\S)/gim;
const OPTION_LABEL = /^[ \t]*(?:\(([A-Z])\)|([A-Z])[.)])(?:[ \t]+|(?=[\r\n]|$))/gm;
const ANSWER_KEY_HEADING = /^[ \t]*(?:#{1,6}[ \t]+)?(?:answer key|answers|solutions)[ \t]*:?[ \t]*$/im;
const PAGE_MARKER = /^\[(?:p\. |slide )\d+\][ \t]*$/gim;

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function questionText(question: QuizQuestion): string {
  if (question.type === 'cloze') return question.prompt.replace(/\{\{([^}]+)\}\}/g, '$1');
  return question.prompt;
}

function answerKeyChoice(key: string, questionNumber: string): string | undefined {
  return new RegExp(`(?:^|\\s)${questionNumber}[.):][ \\t]*\\(?([A-Z])\\)?(?=\\s|$)`, 'im')
    .exec(key)?.[1].toUpperCase();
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
    const hasEmptyChoice = choices.some((choice, i) =>
      !block.slice(choice.index + choice[0].length, choices[i + 1]?.index).replace(PAGE_MARKER, '').trim(),
    );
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
    const stem = normalize(questionText(question));
    const block = hasNumberedSources ? blocks[index] : undefined;
    const options = block ? [...block.body.matchAll(OPTION_LABEL)] : [];
    if (block && !normalize(block.body).startsWith(stem)) fail('the wording');
    if (block && options.length >= 2) {
      if (question.type !== 'mcq' || question.options.length !== options.length) fail('the answer choices');
      if (stem !== normalize(block.body.slice(0, options[0].index))) fail('the full question');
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
      if (block && options.length >= 2) {
        return { ...question, prompt: block.body.slice(0, options[0].index).trim() };
      }
    }
    return question;
  });

  return { ...doc, questions, preserveOrder: true };
}
