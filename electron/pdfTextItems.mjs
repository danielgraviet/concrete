const SUPERSCRIPT_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻';
const SUBSCRIPT_DIGITS = '₀₁₂₃₄₅₆₇₈₉₊₋';
const SCRIPT_CHARACTERS = '0123456789+-';

function scriptOffset(item, baseline, previous) {
  if (!baseline || !previous || !/^[0-9.+−-]+$/.test(item.str)) return 0;

  const [a, b, c, size, x, y] = item.transform;
  const [baseA, baseB, baseC, baseSize, , baseY] = baseline.transform;
  const gap = x - (previous.transform[4] + previous.width);
  const rise = y - baseY;
  // Restrict this to adjacent glyphs on horizontal, left-to-right lines.
  if (
    a <= 0 || baseA <= 0 || b !== 0 || c !== 0 || baseB !== 0 || baseC !== 0 ||
    item.dir !== 'ltr' || baseline.dir !== 'ltr' ||
    size <= 0 || size > baseSize * 0.85 ||
    Math.abs(gap) > baseSize * 0.2 ||
    Math.abs(rise) < baseSize * 0.12 || Math.abs(rise) > baseSize * 0.65
  ) return 0;

  return Math.sign(rise);
}

function formatScript(text, direction) {
  if (!/\d/.test(text)) return text;
  if (text.includes('.')) return direction > 0 ? `^(${text})` : `_(${text})`;
  const digits = direction > 0 ? SUPERSCRIPT_DIGITS : SUBSCRIPT_DIGITS;
  return Array.from(text, (char) => digits[SCRIPT_CHARACTERS.indexOf(char === '−' ? '-' : char)]).join('');
}

/** Preserve numeric superscripts and subscripts flattened by PDF.js. */
export function renderPdfTextItems(items) {
  let baseline;
  let previous;
  let script = '';
  let direction = 0;
  const parts = [];

  for (const item of items) {
    if (!('str' in item)) continue;
    const offset = scriptOffset(item, baseline, previous);
    if (script && offset !== direction) {
      parts.push(formatScript(script, direction));
      script = '';
    }
    if (offset) {
      script += item.str;
      direction = offset;
    } else {
      parts.push(item.str);
      if (item.str) baseline = item.str.trim() ? item : undefined;
    }
    if (item.str) previous = item;

    if (item.hasEOL) {
      if (script) parts.push(formatScript(script, direction));
      script = '';
      parts.push('\n');
      baseline = undefined;
      previous = undefined;
    }
  }
  if (script) parts.push(formatScript(script, direction));
  return parts.join('');
}
