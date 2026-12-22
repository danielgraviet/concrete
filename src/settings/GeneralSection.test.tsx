import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Theme } from '@radix-ui/themes';
import { GeneralSection } from './GeneralSection';
import { buildConcreteMcpPrompt, resolveNotesMcpUrl } from './concreteMcpPrompt';

describe('GeneralSection', () => {
  it('normalizes the remote MCP URL', () => {
    expect(resolveNotesMcpUrl('https://notes.concrete.test/')).toBe('https://notes.concrete.test/mcp');
    expect(resolveNotesMcpUrl('https://notes.concrete.test/mcp')).toBe('https://notes.concrete.test/mcp');
    expect(resolveNotesMcpUrl('')).toBeNull();
  });

  it('includes rename_note and delete_note and no local desktop MCP references', () => {
    const prompt = buildConcreteMcpPrompt('https://notes.concrete.test/mcp');
    expect(prompt).toContain('https://notes.concrete.test/mcp');
    expect(prompt).toContain('rename_note');
    expect(prompt).toContain('delete_note');
    expect(prompt).not.toMatch(/set_theme|export_note_pdf|concreteMcp\.mjs|CONCRETE_BRIDGE/i);
  });

  it('renders the remote MCP endpoint and onboarding prompt', () => {
    const html = renderToStaticMarkup(
      <Theme>
        <GeneralSection notesApiUrl="https://notes.concrete.test" />
      </Theme>,
    );
    expect(html).toContain('https://notes.concrete.test/mcp');
    expect(html).toContain('Copy URL');
    expect(html).toContain('Copy prompt');
    expect(html).toContain('rename_note');
    expect(html).toContain('delete_note');
  });

  it('explains when VITE_NOTES_API_URL is not configured', () => {
    const html = renderToStaticMarkup(
      <Theme>
        <GeneralSection notesApiUrl="" />
      </Theme>,
    );
    expect(html).toContain('VITE_NOTES_API_URL');
    expect(html).not.toContain('Copy URL');
  });
});
