// Hand-rolled, tolerant frontmatter parser (no YAML dependency in desktop/). An
// unrecognized shape becomes a string, so a typo gives a loader warning rather
// than breaking the catalog read.

export type FrontmatterValue = string | string[] | { nested: true };

export function parseFrontmatter(
  raw: string,
): { data: Record<string, FrontmatterValue>; body: string } | { error: string } {
  // Normalize CRLF/CR first.
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');

  if (lines[0]?.trim() !== '---') {
    return { error: 'no frontmatter section found (file must start with ---)' };
  }

  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) {
    return { error: 'frontmatter never closes (no second ---)' };
  }

  const fmLines = lines.slice(1, closeIndex);
  const body = lines.slice(closeIndex + 1).join('\n');

  const data: Record<string, FrontmatterValue> = {};
  let i = 0;
  while (i < fmLines.length) {
    const line = fmLines[i];
    if (line.trim() === '' || indentOf(line) > 0) {
      // Stray blank or indented line: skip.
      i++;
      continue;
    }
    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) {
      i++;
      continue;
    }
    const key = line.slice(0, colonIndex).trim();
    const rest = line.slice(colonIndex + 1).trim();
    i++;

    // Indented lines: a block list, nested map or folded scalar.
    const indentedLines: string[] = [];
    // Blank lines belong to the block; only an unindented line ends it.
    while (i < fmLines.length && (fmLines[i].trim() === '' || indentOf(fmLines[i]) > 0)) {
      indentedLines.push(fmLines[i]);
      i++;
    }
    // Trailing blanks just separate this key from the next one.
    while (indentedLines.length > 0 && indentedLines[indentedLines.length - 1].trim() === '') {
      indentedLines.pop();
    }
    // YAML comments in a block list must not make it look like a map.
    const contentLines = indentedLines.filter(
      (l) => l.trim() !== '' && !l.trim().startsWith('#'),
    );

    if (rest === '') {
      if (contentLines.length === 0) {
        data[key] = '';
      } else if (contentLines.every((l) => /^\s*-\s/.test(l))) {
        data[key] = contentLines.map((l) => stripQuotes(l.replace(/^\s*-\s*/, '').trim()));
      } else {
        // Loaders only need to know a nested map is present, to warn.
        data[key] = { nested: true };
      }
    } else if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const joiner = rest.startsWith('|') ? '\n' : ' ';
      if (joiner === '\n') {
        data[key] = indentedLines.map((l) => l.trim()).join('\n');
      } else {
        // In a folded scalar a blank line is a paragraph break.
        data[key] = foldParagraphs(indentedLines);
      }
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1).trim();
      data[key] = inner === '' ? [] : inner.split(',').map((s) => stripQuotes(s.trim()));
    } else if (contentLines.length > 0 && !rest.startsWith('"') && !rest.startsWith("'")) {
      // A plain value wrapped onto indented lines is one folded string.
      data[key] = foldParagraphs([rest, ...indentedLines.filter((l) => !l.trim().startsWith('#'))]);
    } else {
      data[key] = stripQuotes(rest);
    }
  }

  return { data, body };
}

export type FrontmatterBlock = { key: string | null; lines: string[] };

/** The frontmatter as raw per-key runs of lines (same grouping as above) and the untouched body, so an edit
 *  can rewrite one key and keep every other byte. Null when there is no frontmatter. */
export function splitFrontmatter(raw: string): { blocks: FrontmatterBlock[]; body: string } | null {
  const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return null;
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (close === -1) return null;
  const blocks: FrontmatterBlock[] = [];
  for (const line of lines.slice(1, close)) {
    const last = blocks[blocks.length - 1];
    if (last && (line.trim() === '' || indentOf(line) > 0)) {
      last.lines.push(line);
      continue;
    }
    const colon = line.indexOf(':');
    blocks.push({ key: colon === -1 || indentOf(line) > 0 ? null : line.slice(0, colon).trim(), lines: [line] });
  }
  return { blocks, body: lines.slice(close + 1).join('\n') };
}

// Joins lines with spaces; a blank line becomes a single newline paragraph break.
function foldParagraphs(lines: string[]): string {
  let out = '';
  let pendingBreak = false;
  for (const l of lines) {
    const t = l.trim();
    if (t === '') {
      pendingBreak = true;
      continue;
    }
    out += out === '' ? t : pendingBreak ? '\n' + t : ' ' + t;
    pendingBreak = false;
  }
  return out;
}

function indentOf(line: string): number {
  const match = line.match(/^[ \t]*/);
  return match ? match[0].length : 0;
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}
