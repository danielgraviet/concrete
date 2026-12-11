const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * Create a new note file with a heading, refusing to overwrite an existing one.
 * A duplicate name surfaces as a readable message instead of the raw
 * `EEXIST: file already exists, open ...` error. The `code` is kept so callers
 * that retry on EEXIST (e.g. quiz titles) still recognise it.
 */
async function createNoteFile(absolutePath, title) {
  try {
    await fs.writeFile(absolutePath, `# ${title}\n\n`, { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const conflict = new Error(
      `A note named "${path.basename(absolutePath)}" already exists in this folder. Choose a different name.`,
    );
    conflict.code = 'EEXIST';
    throw conflict;
  }
}

module.exports = { createNoteFile };
