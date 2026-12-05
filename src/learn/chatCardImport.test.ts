import { describe, expect, it } from 'vitest';
import { CHAT_CARD_PROMPT, parseChatCards } from './chatCardImport';

describe('parseChatCards', () => {
  it('parses repeated Q:/A: pairs without treating later colons as delimiters', () => {
    expect(parseChatCards([
      'Q: What does TCP guarantee?',
      'A: Reliable, ordered delivery at https://example.com:443',
      '',
      'Q: When did the event occur?',
      'A: At 14:30 UTC.',
    ].join('\n'))).toEqual([
      { kind: 'basic', front: 'What does TCP guarantee?', back: 'Reliable, ordered delivery at https://example.com:443' },
      { kind: 'basic', front: 'When did the event occur?', back: 'At 14:30 UTC.' },
    ]);
  });

  it('accepts a wrapping code fence and normalizes Windows line endings', () => {
    expect(parseChatCards('```text\r\nQ: Question?\r\nA: Answer.\r\n```')).toEqual([
      { kind: 'basic', front: 'Question?', back: 'Answer.' },
    ]);
  });

  it('keeps multi-line Markdown on either side of a basic card', () => {
    expect(parseChatCards([
      'Q: What does this print?',
      '```python',
      'print(1)',
      '```',
      'A: It prints:',
      '',
      '```text',
      '1',
      '```',
    ].join('\n'))).toEqual([
      {
        kind: 'basic',
        front: 'What does this print?\n```python\nprint(1)\n```',
        back: 'It prints:\n\n```text\n1\n```',
      },
    ]);
  });

  it('parses basic, cloze, and MCQ records in one batch', () => {
    expect(parseChatCards([
      'Q: What is active recall?',
      'A: Retrieving information from memory.',
      '',
      'CLOZE: The {{mitochondria}} produces ATP.',
      '',
      'MCQ: Which structure produces ATP?',
      'OPTION: Nucleus',
      'CORRECT: Mitochondria',
      'OPTION: Ribosome',
    ].join('\n'))).toEqual([
      { kind: 'basic', front: 'What is active recall?', back: 'Retrieving information from memory.' },
      { kind: 'cloze', text: 'The {{mitochondria}} produces ATP.' },
      {
        kind: 'mcq',
        prompt: 'Which structure produces ATP?',
        options: [
          { text: 'Nucleus', correct: false },
          { text: 'Mitochondria', correct: true },
          { text: 'Ribosome', correct: false },
        ],
      },
    ]);
  });

  it('removes solitary hard-break backslashes copied from web chats', () => {
    expect(parseChatCards('MCQ: What is 2 + 2?\\\nOPTION: 3\nCORRECT: 4\nQ: Is it even?\\\nA: Yes.')).toEqual([
      {
        kind: 'mcq',
        prompt: 'What is 2 + 2?',
        options: [{ text: '3', correct: false }, { text: '4', correct: true }],
      },
      { kind: 'basic', front: 'Is it even?', back: 'Yes.' },
    ]);
  });

  it('continues to accept legacy checkbox MCQ records', () => {
    expect(parseChatCards('MCQ: Pick one\n- [ ] A\n- [x] B')[0]).toMatchObject({
      kind: 'mcq',
      options: [{ text: 'A', correct: false }, { text: 'B', correct: true }],
    });
  });

  it('validates cloze and MCQ cards using the manual composer rules', () => {
    expect(() => parseChatCards('CLOZE: No hidden answer.')).toThrow('Wrap the hidden answer');
    expect(() => parseChatCards('MCQ: Pick one\nOPTION: A\nOPTION: B')).toThrow('Mark at least one option as correct');
    expect(() => parseChatCards('MCQ: Pick one\nCORRECT: A')).toThrow('Add at least two options');
    expect(() => parseChatCards('MCQ: Pick one\nCORRECT: A\nCORRECT: B')).toThrow('exactly one correct choice');
  });

  it('rejects incomplete cards instead of returning a partial batch', () => {
    expect(() => parseChatCards('Q: First?\nA: One.\nQ: Second?')).toThrow('Card 2 (line 3) is missing its A: answer.');
    expect(() => parseChatCards('Q: First?\nQ: Second?\nA: Two.')).toThrow('Card 1 (line 1) is missing its A: answer.');
    expect(() => parseChatCards('Q: Empty answer?\nA:')).toThrow('needs an answer after A:');
    expect(() => parseChatCards('Q: Valid?\nA: Yes.\nCLOZE: Invalid.')).toThrow('Card 2');
  });

  it('rejects prose, reversed records, misplaced options, and empty input', () => {
    expect(() => parseChatCards('Here are your cards.')).toThrow('Line 1 should start with Q:');
    expect(() => parseChatCards('A: Answer first.')).toThrow('before its Q: question');
    expect(() => parseChatCards('- [x] Option first.')).toThrow('before its MCQ: question');
    expect(() => parseChatCards('MCQ: Pick one\n- A\n- B')).toThrow('uses a plain bullet');
    expect(() => parseChatCards('  \n')).toThrow('Paste at least one card first.');
  });
});

describe('CHAT_CARD_PROMPT', () => {
  it('documents all three import formats and their validation rules', () => {
    expect(CHAT_CARD_PROMPT).toContain('Q: <self-contained question>');
    expect(CHAT_CARD_PROMPT).toContain('A: <concise answer>');
    expect(CHAT_CARD_PROMPT).toContain('CLOZE: <self-contained sentence with {{one key answer}}');
    expect(CHAT_CARD_PROMPT).toContain('MCQ: <self-contained question>');
    expect(CHAT_CARD_PROMPT).toContain('OPTION: <plausible incorrect option>');
    expect(CHAT_CARD_PROMPT).toContain('CORRECT: <correct option>');
    expect(CHAT_CARD_PROMPT).toContain('exactly one correct choice with "CORRECT: "');
    expect(CHAT_CARD_PROMPT).toContain('Return ONLY one plain-text code block');
    expect(CHAT_CARD_PROMPT).toContain('Do not use bullets, checkboxes');
  });
});
