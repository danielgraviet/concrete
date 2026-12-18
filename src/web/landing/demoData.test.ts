import { describe, expect, it } from 'vitest';
import { DEMO_PRESETS, parseDemoMarkdown, renderClozeParts } from './demoData';

describe('landing demo presets', () => {
  it('parses real flashcards and wikilinks (resolved + missing gap) for every preset', () => {
    for (const preset of DEMO_PRESETS) {
      const preview = parseDemoMarkdown(preset.markdown, preset.knownNotes);
      expect(preview.cards.length).toBeGreaterThanOrEqual(2);
      expect(preview.links.some((l) => l.resolved)).toBe(true);
      expect(preview.links.some((l) => !l.resolved)).toBe(true);
    }
  });

  it('splits cloze blanks including Anki-style group/hint syntax', () => {
    expect(renderClozeParts('The {{mitochondria}} makes ATP.')).toEqual([
      { value: 'The ', isBlank: false },
      { value: 'mitochondria', isBlank: true },
      { value: ' makes ATP.', isBlank: false },
    ]);
    expect(renderClozeParts('Use {{c1::VACUUM::cleanup}} to reclaim tuples.')).toEqual([
      { value: 'Use ', isBlank: false },
      { value: 'VACUUM', isBlank: true, hint: 'cleanup' },
      { value: ' to reclaim tuples.', isBlank: false },
    ]);
  });
});
