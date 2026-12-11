import type { QuizDocument, QuizQuestion } from './types';

const NUMBERED_QUESTION = /^[ \t]*(?:Question[ \t]+)?(\d+)[.):][ \t]+(?=\S)/gim;
const OPTION_LABEL = /^[ \t]*(?:\(([A-Z])\)|([A-Z])[.)])[ \t]+(?=\S)/gm;
const ANSWER_KEY_HEADING = /^[ \t]*(?:#{1,6}[ \t]+)?(?:answer key|answers|solutions)[ \t]*:?[ \t]*$/im;

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function questionText(question: QuizQuestion): string {
  if (question.type === 'cloze') return question.prompt.replace(/\{\{([^}]+)\}\}/g, '$1');
  return question.prompt;
}

/** Validate before saving. Numbered sources also give us independent question and choice counts. */
export function verifyRecreatedQuiz(doc: QuizDocument, sources: string[]): QuizDocument {
  const sections = sources.map((source) => {
    const prepared = source.replace(/^\[(?:p\. |slide )\d+\][ \t]*$/gim, '');
    return prepared.split(ANSWER_KEY_HEADING, 2);
  });
  const numbered = sections.map(([body]) => [...body.matchAll(NUMBERED_QUESTION)]);
  const hasNumberedSources = numbered.every((matches) =>
    matches.length > 0 && matches.every((match, i) => i === 0 || Number(match[1]) === Number(matches[i - 1][1]) + 1),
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
        const keyEntry = new RegExp(`(?:^|\\s)${block.number}[.):][ \\t]*\\(?([A-Z])\\)?(?=\\s|$)`, 'im').exec(block.key);
        if (keyEntry) {
          const expected = keyEntry[1].toUpperCase();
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
