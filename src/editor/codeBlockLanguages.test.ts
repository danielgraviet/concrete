import { describe, expect, it } from 'vitest';
import { languages } from '@codemirror/language-data';
import {
  CODE_BLOCK_LANGUAGES,
  NON_GRAMMAR_CODE_BLOCK_KEYS,
} from './codeBlockLanguages';
import { highlightCode } from '../quiz/highlight';

describe('CODE_BLOCK_LANGUAGES', () => {
  it('maps every grammar key to a real CodeMirror language-data entry', () => {
    const missing: string[] = [];
    for (const key of Object.keys(CODE_BLOCK_LANGUAGES)) {
      if (NON_GRAMMAR_CODE_BLOCK_KEYS.has(key)) continue;
      // Matches MDXEditor CodeMirrorEditor's exact lookup semantics.
      const match = languages.find(
        (l) => l.name === key || l.alias.includes(key) || l.extensions.includes(key),
      );
      if (!match) missing.push(key);
    }
    expect(missing).toEqual([]);
  });

  it('includes a broad set of popular languages plus special blocks', () => {
    const labels = new Set(Object.values(CODE_BLOCK_LANGUAGES));
    expect(labels.size).toBeGreaterThanOrEqual(60);
    for (const required of [
      'Raw Text',
      'Bash / Shell',
      'C',
      'C#',
      'C++',
      'Go',
      'Rust',
      'Python',
      'JavaScript',
      'TypeScript',
      'SQL',
      'Dockerfile',
      'YAML',
      'TOML',
      'Diff',
      'Mermaid',
      'Excalidraw',
    ]) {
      expect(labels).toContain(required);
    }
  });

  it('highlights quiz snippets for languages outside the initial 13-language set', async () => {
    const bashSpans = await highlightCode('echo "hello world" # comment', 'bash');
    expect(bashSpans).not.toBeNull();
    expect(bashSpans?.some((span) => span.className.includes('tok-string'))).toBe(true);
    expect(bashSpans?.some((span) => span.className.includes('tok-comment'))).toBe(true);

    const rustSpans = await highlightCode('pub fn main() { println!("hi"); }', 'rust');
    expect(rustSpans?.some((span) => span.className.includes('tok-macroName'))).toBe(true);
    expect(rustSpans?.some((span) => span.className.includes('tok-keyword'))).toBe(true);
  });
});
