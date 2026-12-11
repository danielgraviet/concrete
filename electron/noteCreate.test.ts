import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createNoteFile } from './noteCreate.cjs';

describe('createNoteFile', () => {
  it('refuses to overwrite an existing note and explains the conflict', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'concrete-note-create-'));
    const target = path.join(dir, 'Test.md');
    await writeFile(target, 'keep me');

    await expect(createNoteFile(target, 'Test')).rejects.toThrow(
      'A note named "Test.md" already exists in this folder.',
    );
    expect(await readFile(target, 'utf8')).toBe('keep me');
  });

  it('still allows the same name in a different directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'concrete-note-create-'));
    const first = path.join(root, 'a', 'Test.md');
    const second = path.join(root, 'b', 'Test.md');
    await mkdir(path.dirname(first), { recursive: true });
    await mkdir(path.dirname(second), { recursive: true });

    await createNoteFile(first, 'Test');
    await createNoteFile(second, 'Test');

    expect(await readFile(first, 'utf8')).toBe('# Test\n\n');
    expect(await readFile(second, 'utf8')).toBe('# Test\n\n');
  });
});
