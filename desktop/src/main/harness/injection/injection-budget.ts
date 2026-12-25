// Bounds model-facing content by token budget: fitInjection for injected messages,
// fitProjectInstructions for the root instruction file in the system prompt. Both
// share one chars-per-token constant.
// Always announce a cut and NAME THE FILE: a silently truncated procedure is
// followed as if whole, and a notice with no path is a dead end on a small model
// without the Skill tool.
const APPROX_CHARS_PER_TOKEN = 4;

function injectionNotice(sourcePath?: string): string {
  return sourcePath
    ? `\n\n[...truncated to fit this model's context window. Read ${sourcePath} for the rest.]`
    : "\n\n[...truncated to fit this model's context window.]";
}

/** Cut at a line boundary, preferably a paragraph break, keeping at least 50%: a
*  half-written instruction reads as a whole one. */
function cutOnLineBoundary(text: string, room: number): string {
  const candidate = text.slice(0, room);
  for (const sep of ['\n\n', '\n']) {
    const at = candidate.lastIndexOf(sep);
    if (at > candidate.length * 0.5) return text.slice(0, at);
  }
  return candidate;
}

/** `sourcePath` is named in the notice so the model can read the rest; pass it. */
export function fitInjection(text: string, budgetTokens: number, sourcePath?: string): { text: string; truncated: boolean } {
  const budgetChars = Math.max(0, budgetTokens) * APPROX_CHARS_PER_TOKEN;
  if (text.length <= budgetChars) return { text, truncated: false };
  // Room for the notice is reserved so it is never the thing cut. A too-small budget
  // yields the notice alone, never an empty string.
  const notice = injectionNotice(sourcePath);
  const room = Math.max(0, budgetChars - notice.length);
  return { text: cutOnLineBoundary(text, room) + notice, truncated: true };
}

// --- Root project instructions (AGENTS.md / CLAUDE.md) ----------------------
// Baked into the byte-stable system prompt once per session (so compaction cannot
// drop it), hence its own fitter. It outlines rather than cuts: EVERY heading
// survives, since a section the model cannot see is one it cannot go read. Body
// text scales with the budget.
const HEADING_LINE = /^#{1,6} /;
// Trails an outlined section; one glyph to save budget.
const OUTLINE_MARK = '…';
// Preview depths tried, richest first.
const PREVIEW_DEPTHS = [3, 2, 1, 0];
// Preview lines are elided to about a sentence: a "first line" is often a long
// paragraph, and uncapped previews collapse the outline to bare headings.
const PREVIEW_LINE_CHARS = 200;

interface Section { heading: string; body: string[] }

function parseSections(text: string): { preamble: string[]; sections: Section[] } {
  const preamble: string[] = [];
  const sections: Section[] = [];
  // '# comment' inside a ``` block is not a heading.
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
    }
    if (fence === null && !marker && HEADING_LINE.test(line)) sections.push({ heading: line, body: [] });
    else if (sections.length === 0) preamble.push(line);
    else sections[sections.length - 1].body.push(line);
  }
  return { preamble, sections };
}

/** First `n` NON-BLANK body lines (markdown puts a blank under every heading). */
function previewLines(body: string[], n: number): string[] {
  const out: string[] = [];
  for (const line of body) {
    if (out.length === n) break;
    if (line.trim() === '') continue;
    out.push(line.length <= PREVIEW_LINE_CHARS ? line : elide(line));
  }
  return out;
}

/** Cut a long line at a word boundary with an inline ellipsis. */
function elide(line: string): string {
  const head = line.slice(0, PREVIEW_LINE_CHARS);
  const lastSpace = head.lastIndexOf(' ');
  return `${(lastSpace > PREVIEW_LINE_CHARS * 0.6 ? head.slice(0, lastSpace) : head).trimEnd()}…`;
}

function renderOutline(preamble: string[], sections: Section[], fullCount: number, depth: number): string {
  const parts: string[] = [];
  const intro = preamble.join('\n').trim();
  if (intro !== '') parts.push(intro);
  sections.forEach((s, i) => {
    const lines = i < fullCount
      ? [s.heading, ...s.body]
      : [s.heading, ...previewLines(s.body, depth), OUTLINE_MARK];
    parts.push(lines.join('\n').trimEnd());
  });
  return parts.join('\n\n');
}

/** At `depth` 0 there are no preview lines, so the notice must not claim them. */
function outlineNotice(outlined: number, total: number, fileName: string, depth: number): string {
  const shape = depth > 0 ? 'heading + first line(s)' : 'heading only';
  return `\n\n[${outlined} of ${total} sections above are shown as ${shape}, marked ${OUTLINE_MARK}, to fit this model's context window. Every heading is present — Read ${fileName} for the full text of any section you need.]`;
}

function headCutNotice(omitted: number, total: number, fileName: string): string {
  // `total > 0`: headings were dropped. `total === 0`: a heading-less file, only the
  // tail is missing.
  const scope = total > 0 ? ` — ${omitted} of ${total} section headings omitted entirely` : '';
  return `\n\n[...truncated to fit this model's context window${scope}. Read ${fileName} directly for the rest.]`;
}

/** Head cut on a line boundary: for a file with no headings, or when even the
*  headings do not fit. */
function headCut(text: string, budgetChars: number, omitted: number, total: number, fileName: string) {
  const room = Math.max(0, budgetChars - headCutNotice(omitted, total, fileName).length);
  if (room === 0) return { text: headCutNotice(omitted, total, fileName).trimStart(), truncated: true };
  const candidate = text.slice(0, room);
  let cut = candidate.length;
  for (const sep of ['\n\n', '\n']) {
    const at = candidate.lastIndexOf(sep);
    if (at > candidate.length * 0.5) { cut = at; break; }
  }
  return { text: text.slice(0, cut) + headCutNotice(omitted, total, fileName), truncated: true };
}

export function fitProjectInstructions(
  text: string,
  budgetTokens: number,
  fileName: string,
): { text: string; truncated: boolean } {
  const budgetChars = Math.max(0, budgetTokens) * APPROX_CHARS_PER_TOKEN;
  if (text.length <= budgetChars) return { text, truncated: false };

  const { preamble, sections } = parseSections(text);
  const total = sections.length;
  if (total === 0) return headCut(text, budgetChars, 0, 0, fileName);

  // Reserve against the longest notice this call could produce.
  const room = budgetChars - Math.max(
    outlineNotice(total, total, fileName, 1).length,
    outlineNotice(total, total, fileName, 0).length,
  );

  // Richest depth first, then most full sections. Cost is not monotonic per section,
  // so scan rather than binary-search.
  for (const depth of PREVIEW_DEPTHS) {
    for (let fullCount = total; fullCount >= 0; fullCount--) {
      const body = renderOutline(preamble, sections, fullCount, depth);
      if (body.length <= room) {
        const outlined = total - fullCount;
        return { text: body + outlineNotice(outlined, total, fileName, depth), truncated: true };
      }
    }
  }

  // Even the headings do not fit: the one path where content is lost, with a count.
  const headingsOnly = sections.map((s) => s.heading).join('\n');
  const kept = headCut(headingsOnly, budgetChars, total, total, fileName);
  const survivors = kept.text.split('\n').filter((l) => HEADING_LINE.test(l)).length;
  return survivors === total
    ? kept
    : { text: kept.text.replace(`${total} of ${total} section headings`, `${total - survivors} of ${total} section headings`), truncated: true };
}
