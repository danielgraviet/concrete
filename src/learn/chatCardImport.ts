import { linkedInputProblem, type LinkedCardInput } from './LinkedCards';

/** A ready-to-copy prompt for ChatGPT, Claude, or another web chat. */
export const CHAT_CARD_PROMPT = `Create flashcards for the key concepts we reviewed in this chat. Choose the best mix of basic, cloze, and multiple-choice cards for the material.

Return ONLY one plain-text code block containing the cards, with no commentary outside it. Use these three record shapes and repeat them as needed, with a blank line between cards.

Basic front/back:
Q: <self-contained question>
A: <concise answer>

Cloze:
CLOZE: <self-contained sentence with {{one key answer}} hidden in double braces>

Multiple choice:
MCQ: <self-contained question>
OPTION: <plausible incorrect option>
CORRECT: <correct option>
OPTION: <plausible incorrect option>

Rules:
- Copy the prefixes exactly: "Q: ", "A: ", "CLOZE: ", "MCQ: ", "OPTION: ", and "CORRECT: ".
- Keep every question, answer, cloze, and MCQ choice on one line. Colons and Markdown inside the text are fine, but do not add backslashes at the ends of lines.
- For cloze cards, hide one meaningful term with {{double braces}} and leave enough context to recall it.
- For MCQs, provide 3-5 total choices of similar length. Prefix every incorrect choice with "OPTION: " and exactly one correct choice with "CORRECT: ". Do not use bullets, checkboxes, or A), B), C), etc. for choices.
- Separate cards with a blank line. Do not number cards or add descriptive headings or commentary inside the code block.
- Cover the important concepts, avoid duplicates, and make every card understandable without this chat.`;

type CardBuilder =
  | { kind: 'basic'; front: string[]; back: string[]; answerSeen: boolean; line: number }
  | { kind: 'cloze'; text: string[]; line: number }
  | { kind: 'mcq'; prompt: string[]; options: Array<{ text: string; correct: boolean }>; line: number };

function withoutWrappingFence(text: string): string {
  const match = text.trim().match(/^```(?:text|txt|markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  return match ? match[1] : text;
}

/** Remove a solitary trailing hard-break slash copied from a rendered web chat. */
function cleanInlineText(text: string): string {
  return text.replace(/(?<!\\)\\\s*$/, '');
}

/**
 * Parse line-oriented basic, cloze, and MCQ records. Prefixes are only special
 * at the start of a line, so URLs, times, and other colons need no escaping.
 * Continuation lines are accepted for basic and cloze text even though the
 * copyable prompt asks models for one line. Nothing returns until every record
 * has passed the same validation used by the manual card composer.
 */
export function parseChatCards(text: string): LinkedCardInput[] {
  const source = withoutWrappingFence(text.replace(/\r\n?/g, '\n')).trim();
  if (!source) throw new Error('Paste at least one card first.');

  const cards: LinkedCardInput[] = [];
  let current: CardBuilder | null = null;

  const fail = (line: number, message: string): never => {
    throw new Error(`Card ${cards.length + 1} (line ${line}) ${message}`);
  };

  const finish = () => {
    if (!current) return;
    const builder = current;
    if (builder.kind === 'basic') {
      const front = builder.front.join('\n').trim();
      const back = builder.back.join('\n').trim();
      if (!front) fail(builder.line, 'needs a question after Q:.');
      if (!builder.answerSeen) fail(builder.line, 'is missing its A: answer.');
      if (!back) fail(builder.line, 'needs an answer after A:.');
      cards.push({ kind: 'basic', front, back });
    } else if (builder.kind === 'cloze') {
      const card: LinkedCardInput = { kind: 'cloze', text: builder.text.join('\n').trim() };
      const problem = linkedInputProblem(card);
      if (problem) fail(builder.line, problem);
      cards.push(card);
    } else {
      const card: LinkedCardInput = {
        kind: 'mcq',
        prompt: builder.prompt.join('\n').trim(),
        options: builder.options.map((option) => ({ ...option, text: option.text.trim() })).filter((option) => option.text),
      };
      const problem = linkedInputProblem(card);
      if (problem) fail(builder.line, problem);
      if (card.kind === 'mcq' && card.options.filter((option) => option.correct).length !== 1) {
        fail(builder.line, 'must have exactly one correct choice.');
      }
      cards.push(card);
    }
    current = null;
  };

  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const question = line.match(/^Q:\s?(.*)$/i);
    const cloze = line.match(/^CLOZE:\s?(.*)$/i);
    const mcq = line.match(/^MCQ:\s?(.*)$/i);

    if (question || cloze || mcq) {
      finish();
      const lineNumber = index + 1;
      if (question) current = { kind: 'basic', front: [cleanInlineText(question[1])], back: [], answerSeen: false, line: lineNumber };
      else if (cloze) current = { kind: 'cloze', text: [cleanInlineText(cloze[1])], line: lineNumber };
      else if (mcq) current = { kind: 'mcq', prompt: [cleanInlineText(mcq[1])], options: [], line: lineNumber };
      continue;
    }

    const answer = line.match(/^A:\s?(.*)$/i);
    if (answer) {
      if (!current) throw new Error(`Line ${index + 1} has an A: answer before its Q: question.`);
      if (current.kind !== 'basic') throw new Error(`Line ${index + 1} has an A: answer outside a Q:/A: card.`);
      if (current.answerSeen) fail(current.line, 'has more than one A: line.');
      current.back = [cleanInlineText(answer[1])];
      current.answerSeen = true;
      continue;
    }

    const labeledOption = line.match(/^(OPTION|CORRECT):\s?(.*)$/i);
    const checkboxOption = line.match(/^-\s+\[([ xX])\]\s*(.*)$/);
    if (labeledOption || checkboxOption) {
      if (!current || current.kind !== 'mcq') throw new Error(`Line ${index + 1} has an MCQ option before its MCQ: question.`);
      current.options.push(labeledOption
        ? { text: cleanInlineText(labeledOption[2]), correct: labeledOption[1].toLowerCase() === 'correct' }
        // Legacy checkbox records remain importable; new prompts avoid them because web chats can erase the markers.
        : { text: cleanInlineText(checkboxOption![2]), correct: checkboxOption![1].toLowerCase() === 'x' });
      continue;
    }

    if (current?.kind === 'mcq' && /^-\s+/.test(line)) {
      throw new Error(`Line ${index + 1} uses a plain bullet. Prefix each MCQ choice with OPTION: or CORRECT: so the correct answer is preserved.`);
    }

    if (!current) {
      if (line.trim()) throw new Error(`Line ${index + 1} should start with Q:, CLOZE:, or MCQ:. Paste only the cards, without an introduction.`);
      continue;
    }

    if (current.kind === 'basic') {
      current[current.answerSeen ? 'back' : 'front'].push(line);
    } else if (current.kind === 'cloze') {
      current.text.push(line);
    } else if (current.options.length === 0) {
      current.prompt.push(line);
    } else if (line.trim()) {
      throw new Error(`Line ${index + 1} should start with OPTION:, CORRECT:, or a new card prefix.`);
    }
  }
  finish();

  if (cards.length === 0) throw new Error('No cards found. Start cards with Q:, CLOZE:, or MCQ:.');
  return cards;
}
