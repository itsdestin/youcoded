/**
 * Split a STREAMING markdown message into pieces, so only the piece still being
 * typed is re-parsed and re-drawn.
 *
 * A PIECE is a run of top-level blocks with no blank line between them. Cut at
 * blank lines only: a block right under a paragraph can read differently alone
 * ("para\n* *") or be pulled into it (lazy continuation).
 *
 * Every piece except the last is frozen. The last one's FIRST line can still
 * become a list marker and join the list before it (`startIsFinal`).
 *
 * Cross-block effects:
 *  - link definitions: each group gets, in front, only the definitions it names.
 *    Footnotes and nested definitions fall back to whole-message rendering,
 *    sticky for the rest of the stream.
 *  - rehypeSafeDisclosures pairs `<details>` with a later `</details>` across
 *    blocks; `planStream` mirrors it. Other raw HTML only affects itself.
 *
 * Drawn content keeps its elements: see `advanceStream`.
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { remarkMathSpans } from './math/math-syntax';

// The parser react-markdown builds internally (remark-parse + our remark plugins),
// so block boundaries match what it will see.
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMathSpans).freeze();

// The raw-HTML shapes rehypeSafeDisclosures pairs into a <details>. It imports
// them so `planStream` predicts its pairing from the same copy.
export const DETAILS_OPEN_WITH_SUMMARY = /^\s*<details(\s+open)?\s*>\s*<summary>\s*([^<>]*?)\s*<\/summary>\s*$/i;
export const DETAILS_OPEN = /^\s*<details(\s+open)?\s*>\s*$/i;
export const DETAILS_SUMMARY = /^\s*<summary>\s*([^<>]*?)\s*<\/summary>\s*$/i;
export const DETAILS_CLOSE = /^\s*<\/details>\s*$/i;
export const DETAILS_OPEN_ANY = /^\s*<details(?:\s+open)?\s*>/i;

interface MdNode {
  type: string;
  value?: string;
  label?: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/**
 * What a top-level block means for the parts of drawing that look ACROSS blocks.
 * Only definitions and raw-HTML blocks can affect another block; everything else
 * is 'other'.
 */
/** A top-level link definition. */
interface DefInfo {
  /** Its label as micromark matches it (`normalizeIdentifier`): first one wins. */
  id: string;
  /** `id` loosened for finding it in a group's text (see labelKey). */
  key: string;
  /** Its source text, to put in front of a group that names it. */
  text: string;
  /** Offset in the message. */
  at: number;
}

type BlockInfo =
  | ({ kind: 'def' } & DefInfo)
  | { kind: 'html'; opener: 'with-summary' | 'bare' | null; summary: boolean; close: boolean; nested: boolean }
  | { kind: 'other' };

/** A run of top-level blocks with no blank line between them (see header). */
interface Piece {
  /** Offset in the message where this piece starts. */
  start: number;
  text: string;
  blocks: BlockInfo[];
  /**
   * Set on the LAST piece when its last block is a top-level fenced code block
   * that is still open and whose opening line is finished: where (in `text`)
   * the code starts. See `extendLastPiece`.
   */
  fenceBody?: number;
}

export interface MarkdownBlocks {
  /** The content these pieces were computed for. */
  source: string;
  /** Render `source` as ONE markdown document (footnotes — see header). */
  whole: boolean;
  /** Finished pieces, in order. Never re-parsed. */
  frozen: Piece[];
  /** Offset in `source` where the live (re-parsed) region begins. */
  frozenEnd: number;
  /** Every link definition in `frozen`, in order. */
  frozenDefs: DefInfo[];
  /** Pieces still being typed, in order, after the frozen ones. */
  live: Piece[];
}

/** The pieces' text, in order. Joining them gives back `source` (bar trailing blank text). */
export function blockChunks(blocks: MarkdownBlocks): string[] {
  return blocks.whole ? [blocks.source] : [...blocks.frozen, ...blocks.live].map((p) => p.text);
}

/** Every top-level link definition in the message, in order. */
export function definitionsOf(blocks: MarkdownBlocks): string[] {
  return [...blocks.frozenDefs, ...liveDefs(blocks)].map((d) => d.text);
}

const liveDefs = (blocks: MarkdownBlocks): DefInfo[] =>
  blocks.live.flatMap((p) => p.blocks.flatMap((b) => (b.kind === 'def' ? [b] : [])));

// micromark-util-normalize-identifier, copied (it is not a direct dependency):
// how micromark decides two labels are the same definition.
const normalizeIdentifier = (value: string) =>
  value.replace(/[\t\n\r ]+/g, ' ').replace(/^ | $/g, '').toLowerCase().toUpperCase();

/**
 * A label without whitespace or `>`: a reference can span lines inside a quote
 * or list. Looser on both sides only finds extra matches, which draw nothing.
 */
const labelKey = (folded: string) => folded.replace(/[\t\n\r >]+/g, '');

/**
 * Every label `text` could name (innermost `[...]`), folded and loosened by
 * labelKey. A superset of what it really references.
 */
function labelsOf(text: string): string[] {
  if (!text.includes('[')) return [];
  const found = new Set<string>();
  for (const m of text.toLowerCase().toUpperCase().matchAll(/\[((?:[^[\]\\]|\\[\s\S])*)\]/g)) found.add(labelKey(m[1]));
  return [...found];
}

/**
 * The piece with the definitions in FRONT: at the end an open fence or HTML
 * block could swallow them.
 */
export function withDefinitions(text: string, defs: string): string {
  return defs ? `${defs}\n\n${text}` : text;
}

// Footnotes (numbered across the message) and nested definitions (cannot be
// lifted out cleanly) force the whole-message render.
function needsWhole(node: MdNode, topLevel: boolean): boolean {
  if (node.type === 'footnoteDefinition') return true;
  if (node.type === 'definition' && !topLevel) return true;
  return !!node.children?.some((c) => needsWhole(c, node.type === 'root'));
}

function lineStart(text: string, offset: number): number {
  let i = offset;
  while (i > 0 && text[i - 1] !== '\n' && text[i - 1] !== '\r') i--;
  return i;
}

// One blank line. Normalise line endings first, or one CRLF reads as two.
const hasBlankLine = (gap: string) => /\n[ \t]*\n/.test(gap.replace(/\r\n?/g, '\n'));

function isIndentedCode(text: string, block: MdNode): boolean {
  if (block.type !== 'code') return false;
  const at = block.position?.start.offset ?? 0;
  return !/^ {0,3}(?:```|~~~)/.test(text.slice(lineStart(text, at)));
}

/** The raw text between a definition's brackets, or null if it cannot be read. */
function rawLabel(source: string): string | null {
  const open = source.indexOf('[');
  if (open === -1) return null;
  for (let i = open + 1; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === ']') return source.slice(open + 1, i);
  }
  return null;
}

function blockInfo(text: string, block: MdNode, base: number): BlockInfo {
  if (block.type === 'definition') {
    const at = block.position?.start.offset ?? 0;
    const source = text.slice(at, block.position?.end.offset ?? text.length);
    // The RAW label, not mdast's: mdast decodes escapes and entities, but micromark
    // (and labelsOf) match on the raw text between the brackets.
    const id = normalizeIdentifier(rawLabel(source) ?? block.label ?? '');
    return { kind: 'def', id, key: labelKey(id), text: source, at: base + at };
  }
  if (block.type !== 'html') return { kind: 'other' };
  const v = block.value ?? '';
  return {
    kind: 'html',
    opener: DETAILS_OPEN_WITH_SUMMARY.test(v) ? 'with-summary' : DETAILS_OPEN.test(v) ? 'bare' : null,
    summary: DETAILS_SUMMARY.test(v),
    close: DETAILS_CLOSE.test(v),
    nested: DETAILS_OPEN_ANY.test(v),
  };
}

// A line that could close a code fence; loose on purpose.
const FENCE_CLOSE_LINE = /(?:^|[\r\n]) {0,3}(?:`{3,}|~{3,})[ \t]*(?=[\r\n]|$)/;

// A first line that could still become a list marker and join the list before:
// "1. a\n\n2" is a list and a paragraph, "1. a\n\n2." is one list.
const MAYBE_LIST_MARKER = /^[ \t]*(?:[-+*]|\d{1,9}[.)]?)?[ \t]*$/;

/**
 * Whether the piece starting `text` can no longer join the piece before it.
 * Only its first line can (indented code is never cut).
 */
function startIsFinal(text: string): boolean {
  const end = text.search(/[\r\n]/);
  return end !== -1 || !MAYBE_LIST_MARKER.test(text);
}

// A line starting (after quote or list markers) with `<` or a possible
// definition label: the only blocks the splitter records begin this way.
function mayHoldDefinitionOrHtml(text: string): boolean {
  for (const m of text.matchAll(/(?:^|\r\n?|\n)[ \t>*+\-0-9.)]*([<[])/g)) {
    if (m[1] === '<') return true;
    const open = m.index! + m[0].length - 1;
    const close = text.indexOf(']', open + 1);
    if (close === -1 || close === text.length - 1 || text[close + 1] === ':') return true;
    // An escaped "\]" may hide the label's real end; do not guess.
    if (text.slice(open + 1, close).includes('\\')) return true;
  }
  return false;
}

/**
 * Whether the appended text COMPLETES a code fence's opening line. The fence
 * start is only recorded by a parse at that moment; miss it and the whole fence
 * is re-read per word. Do not condition on the old text: the opener can arrive
 * in any split.
 */
function completesFenceOpener(last: string, text: string): boolean {
  const from = Math.max(last.lastIndexOf('\n'), last.lastIndexOf('\r')) + 1;
  for (const m of text.slice(from).matchAll(/(?:^|[\r\n]) {0,3}(?:`{3,}[^`\r\n]*|~{3,}[^\r\n]*)(?:\r\n?|\n)/g)) {
    if (from + m.index! + m[0].length > last.length) return true;
  }
  return false;
}

/**
 * Whether the appended text cannot leave the list that `last` is: every line it touches is blank, indented as
 * deep as the current item, or the next item. A spaced-out list holds blank lines, so without this it is
 * re-parsed per word on top of being drawn.
 */
function stillInsideList(last: Piece, text: string): boolean {
  const first = /^([-+*]|\d{1,9}([.)])) {1,4}(?:\*\*)?[A-Za-z]/.exec(last.text);
  if (!first || last.blocks.length !== 1 || last.blocks[0].kind !== 'other' || text.includes('\r')) return false;
  const marker = first[2] ? `\\d{1,9}\\${first[2]}` : `\\${first[1]}`;
  const item = new RegExp(`^${marker} {1,4}(?:\\*\\*)?[A-Za-z]`);
  let offset = 0; // where the current item's text starts
  for (const m of last.text.matchAll(new RegExp(`(?:^|\\n)(${marker} {1,4})`, 'g'))) offset = m[1].length;
  for (const line of text.slice(lineStart(text, last.text.length)).split('\n')) {
    if (line.trim() === '') continue;
    const next = item.test(line) && new RegExp(`^${marker} {1,4}`).exec(line);
    if (next) offset = next[0].length;
    else if (/^ */.exec(line)![0].length < offset) return false;
  }
  return true;
}

/**
 * The previous pieces with only the LAST one grown by the appended text, or null
 * when the tail must be parsed. Safe when:
 *  - an open top-level fence: no appended line could close it;
 *  - otherwise: no blank line (or a list the new lines stay inside) and no line that could start a definition or HTML.
 * Either way the piece's first line must be final (`startIsFinal`).
 */
function extendLastPiece(prev: MarkdownBlocks, content: string): MarkdownBlocks | null {
  const last = prev.live[prev.live.length - 1];
  if (!last) return null;
  const text = content.slice(last.start);
  // The OLD text too: an unfinished first line ("2") left the piece before live,
  // and the appended text (". x") may be what joins them.
  if (!startIsFinal(last.text) || !startIsFinal(text)) return null;
  if (last.fenceBody !== undefined) {
    // Lines of the fence before the old text's last line were already checked.
    const from = Math.max(last.fenceBody, lineStart(text, Math.max(0, last.text.length - 1)));
    if (FENCE_CLOSE_LINE.test(text.slice(from))) return null;
  } else if ((hasBlankLine(text) && !stillInsideList(last, text)) || mayHoldDefinitionOrHtml(text)) {
    return null;
  } else if (completesFenceOpener(last.text, text)) {
    // One parse per fence, so the piece records where the code starts.
    return null;
  }
  const live = prev.live.slice();
  live[live.length - 1] = { ...last, text };
  return { ...prev, source: content, live };
}

/**
 * When the one live piece starts with FINISHED link definitions (the next line
 * starts with `[`, so no title can follow): where parsing can resume, and the
 * definitions skipped. Without it a trailing definition list is re-parsed per word.
 */
function finishedDefinitions(prev: MarkdownBlocks, content: string) {
  if (prev.whole || prev.live.length !== 1) return null;
  const piece = prev.live[0];
  let k = 0;
  let at = -1;
  for (const b of piece.blocks) {
    if (b.kind !== 'def') break;
    const end = b.at + b.text.length;
    const eol = /^(?:\r\n|\r|\n)/.exec(content.slice(end, end + 2));
    if (!eol || content[end + eol[0].length] !== '[') break;
    k++;
    at = end + eol[0].length;
  }
  return k ? { at, piece, blocks: piece.blocks.slice(0, k) } : null;
}

/**
 * Where the code of an open top-level fence starts, if `block` (the tail's last
 * block) is one — see `Piece.fenceBody`. Offsets are in `tail`.
 */
function openFenceBody(tail: string, block: MdNode): number | undefined {
  if (block.type !== 'code' || isIndentedCode(tail, block)) return undefined;
  const at = lineStart(tail, block.position?.start.offset ?? 0);
  const eol = tail.slice(at).search(/\r\n?|\n/);
  if (eol === -1) return undefined; // the opening line is still being typed
  const body = at + eol + (tail.startsWith('\r\n', at + eol) ? 2 : 1);
  return FENCE_CLOSE_LINE.test(tail.slice(body - 1)) ? undefined : body;
}

const wholeOf = (content: string): MarkdownBlocks =>
  ({ source: content, whole: true, frozen: [], frozenEnd: 0, frozenDefs: [], live: [] });

/**
 * Pieces for `content`, reusing `prev` when `content` only APPENDS to it (the
 * streaming case) — then only the text after `prev.frozenEnd` is parsed. Any
 * other change starts over from the top.
 */
export function splitMarkdownBlocks(content: string, prev?: MarkdownBlocks | null): MarkdownBlocks {
  const appended = !!prev && content.startsWith(prev.source);
  if (appended && content === prev!.source) return prev!;
  // Sticky: the footnote / nested definition that forced whole mode is still there.
  if (appended && prev!.whole) return wholeOf(content);
  const extended = appended ? extendLastPiece(prev!, content) : null;
  if (extended) return extended;

  const resume = appended ? finishedDefinitions(prev!, content) : null;
  const start = resume ? resume.at : appended ? prev!.frozenEnd : 0;
  const tail = content.slice(start);
  const root = parser.parse(tail) as MdNode;
  if (needsWhole(root, false)) return wholeOf(content);

  // A piece starts at offset 0 or at a block with a blank line above it, and runs
  // to the next piece's start, so the pieces join back into exactly `tail`.
  const blocks = root.children ?? [];
  const pieceStarts: number[] = [];
  const pieceBlocks: BlockInfo[][] = [];
  blocks.forEach((block, i) => {
    if (i === 0) {
      pieceStarts.push(0);
      pieceBlocks.push([]);
    } else {
      const at = lineStart(tail, block.position?.start.offset ?? 0);
      const before = blocks[i - 1];
      const gap = tail.slice(before.position?.end.offset ?? at, at);
      // Never cut beside indented code: micromark reads the lines around it
      // differently depending on what came before.
      if (hasBlankLine(gap) && !isIndentedCode(tail, before) && !isIndentedCode(tail, block)) {
        pieceStarts.push(at);
        pieceBlocks.push([]);
      }
    }
    pieceBlocks[pieceBlocks.length - 1].push(blockInfo(tail, block, start));
  });
  const n = pieceStarts.length;
  const fenceBody = n > 0 ? openFenceBody(tail, blocks[blocks.length - 1]) : undefined;
  const piece = (i: number): Piece => {
    const p: Piece = {
      start: start + pieceStarts[i],
      text: tail.slice(pieceStarts[i], i + 1 < n ? pieceStarts[i + 1] : undefined),
      blocks: pieceBlocks[i],
    };
    if (i === n - 1 && fenceBody !== undefined) p.fenceBody = fenceBody - pieceStarts[i];
    if (i === 0 && resume) {
      // The finished definitions the parse skipped are the front of this piece.
      const lead = content.slice(resume.piece.start, start);
      p.start = resume.piece.start;
      p.text = lead + p.text;
      p.blocks = resume.blocks.concat(p.blocks);
      if (p.fenceBody !== undefined) p.fenceBody += lead.length;
    }
    return p;
  };
  // One live piece: the only way it can reach back is its first line joining a
  // list, which startIsFinal rules out.
  const liveFrom = n >= 2 && startIsFinal(tail.slice(pieceStarts[n - 1])) ? n - 1 : Math.max(0, n - 2);

  // Copy the frozen list only when something new freezes (no per-word work
  // proportional to the reply).
  let frozen = appended ? prev!.frozen : [];
  let frozenDefs = appended ? prev!.frozenDefs : [];
  if (liveFrom > 0) {
    frozen = frozen.slice();
    frozenDefs = frozenDefs.slice();
    for (let i = 0; i < liveFrom; i++) {
      const p = piece(i);
      frozen.push(p);
      for (const b of p.blocks) if (b.kind === 'def') frozenDefs.push(b);
    }
  }
  const live: Piece[] = [];
  for (let i = liveFrom; i < n; i++) live.push(piece(i));
  return {
    source: content,
    whole: false,
    frozen,
    frozenDefs,
    // n === 0 (an empty or blank tail): nothing is frozen, so the blank text is
    // re-read next time — four leading spaces can still become a code block.
    // A resumed parse's first piece starts at the skipped definitions, not at `start`.
    frozenEnd: resume && liveFrom === 0 ? resume.piece.start : start + (n > 0 ? pieceStarts[liveFrom] : 0),
    live,
  };
}

// ---------------------------------------------------------------------------
// From pieces to what the bubble draws.

/** One markdown document the bubble draws, as a sibling of the others. */
interface DrawnGroup {
  /** Where it starts in the message — its React key (see advanceStream). */
  key: number;
  source: string;
  /**
   * What is handed to react-markdown: `source`, minus trailing blank lines when
   * another group follows (see trimTrailingBlank).
   */
  draw: string;
  /** Draws at least one element (a group of only link definitions draws nothing). */
  paints: boolean;
  /** The labels it may reference (labelsOf `draw`). */
  labels: string[];
  /** The winning definitions of those labels that live OUTSIDE it, to put in front (withDefinitions). */
  defs: string;
  /**
   * Set on the LAST group when it ends in a top-level code fence that is still open:
   * where in `source` that fence's opening line starts. Lets a bubble that mounted
   * mid-reply (switching back to a chat, a torn-off window, a chat that was hidden)
   * still draw a long fence in chunks, though text came before it in the same group.
   */
  fenceAt?: number;
}

/** Link definitions that won (first of each label), indexed by labelKey. */
interface DefIndex {
  /** The frozen definition list this index was built from. */
  from: DefInfo[];
  winners: Map<string, DefInfo>;
  byKey: Map<string, DefInfo[]>;
}

export interface StreamView {
  /** The content this view draws. */
  drawn: string;
  /** Pieces, once the content has grown while mounted; null = drawn as ONE document. */
  blocks: MarkdownBlocks | null;
  /** Everything before this offset was drawn as one document and stays in group 0. */
  floor: number;
  /** Leading groups that can never change again, and how many frozen pieces they hold. */
  settled: DrawnGroup[];
  settledPieces: number;
  /** Winning definitions among the frozen pieces, and among the live ones (those not already won). */
  frozenIndex: DefIndex | null;
  liveWinners: Map<string, DefInfo>;
  groups: DrawnGroup[];
}

const oneDocument = (content: string): StreamView => ({
  drawn: content,
  blocks: null,
  floor: 0,
  settled: [],
  settledPieces: 0,
  frozenIndex: null,
  liveWinners: new Map(),
  groups: [{ key: 0, source: content, draw: content, paints: true, labels: [], defs: '' }],
});

/** A message as first drawn: one document, no parsing (history messages never grow). */
export function startStream(content: string): StreamView {
  return oneDocument(content);
}

/**
 * The next view for `content`.
 *
 * Grouping is shaped around what is ALREADY ON SCREEN: content that moves between
 * documents is rebuilt, losing a loaded picture, an open disclosure, a selection.
 *  - groups are keyed by where they START in the message, never list position;
 *  - a message drawn as one document that starts to grow keeps that text in
 *    group 0 (`floor`); only new text is split off;
 *  - link definitions are handed to groups rather than merging pieces.
 * Rebuilds remain for a late footnote or nested definition, a content
 * replacement, and a last line changing block kind as a new block starts.
 */
export function advanceStream(view: StreamView, content: string): StreamView {
  if (content === view.drawn) return view;
  if (!content.startsWith(view.drawn)) return oneDocument(content);
  // A message drawn as one document stays one until new text could start a piece.
  // Also split inside an open fence: code may have no blank line for hundreds of
  // lines, and would be redrawn whole per word.
  if (!view.blocks && !mayStartPiece(content, view.drawn.length) && !mayEndInOpenFence(content)) return oneDocument(content);
  const floor = view.blocks ? view.floor : view.drawn.length;
  const blocks = splitMarkdownBlocks(content, view.blocks);
  if (blocks.whole) {
    return { ...oneDocument(content), blocks, floor };
  }
  // Only a view that was already split can be built on; one drawn as a single
  // document computed no labels or definitions for its group.
  const split = view.blocks && !view.blocks.whole ? view : null;

  // Each group gets only the winning definitions of the labels it names, and is
  // recomputed only when one of those changes. Frozen winners never change.
  const frozenIndex = indexDefs(split?.frozenIndex ?? null, blocks.frozenDefs);
  const liveWinners = new Map<string, DefInfo>();
  for (const d of liveDefs(blocks)) if (!frozenIndex.winners.has(d.id) && !liveWinners.has(d.id)) liveWinners.set(d.id, d);
  const liveByKey = new Map<string, DefInfo[]>();
  for (const d of liveWinners.values()) liveByKey.set(d.key, [...(liveByKey.get(d.key) ?? []), d]);
  const lookup = (key: string) => {
    const f = frozenIndex.byKey.get(key);
    const l = liveByKey.get(key);
    return f && l ? f.concat(l) : f ?? l ?? [];
  };
  // Labels whose winner changed since the last view: only live winners and
  // newly frozen ones can differ.
  const changed = new Set<string>();
  if (split) {
    const winnerIn = (v: StreamView, id: string) => v.frozenIndex?.winners.get(id) ?? v.liveWinners.get(id);
    const now = (id: string) => frozenIndex.winners.get(id) ?? liveWinners.get(id);
    const ids = new Set([...split.liveWinners.keys(), ...liveWinners.keys()]);
    for (let i = split.frozenIndex?.from.length ?? 0; i < blocks.frozenDefs.length; i++) ids.add(blocks.frozenDefs[i].id);
    for (const id of ids) {
      const a = winnerIn(split, id);
      const b = now(id);
      if (a?.text !== b?.text || a?.at !== b?.at) changed.add((a ?? b)!.key);
    }
  }
  const finish = (g: DrawnGroup, prev: DrawnGroup | undefined): DrawnGroup => {
    const same = !!prev && prev.source === g.source && prev.draw === g.draw;
    const labels = same ? prev!.labels : labelsOf(g.draw);
    const defs = same && !labels.some((k) => changed.has(k)) ? prev!.defs : defsFor(g, labels, lookup);
    if (same && defs === prev!.defs && g.paints === prev!.paints) return prev!;
    // Same string object when unchanged, so the memoised drawing compares in O(1).
    return { ...g, labels, defs: prev && defs === prev.defs ? prev.defs : defs };
  };

  let settledIn = split ? split.settled : [];
  if (changed.size && settledIn.length) {
    const refreshed = settledIn.map((g) => {
      if (!g.labels.some((k) => changed.has(k))) return g;
      const defs = defsFor(g, g.labels, lookup);
      return defs === g.defs ? g : { ...g, defs };
    });
    if (refreshed.some((g, i) => g !== settledIn[i])) settledIn = refreshed;
  }
  const prevPending = new Map<number, DrawnGroup>();
  if (split) for (const g of split.groups.slice(split.settled.length)) prevPending.set(g.key, g);
  const { newlySettled, settledPieces, pending } = planStream(blocks, floor, split ? split.settledPieces : 0);
  const settled = newlySettled.length
    ? settledIn.concat(newlySettled.map((g) => finish(g, prevPending.get(g.key))))
    : settledIn;
  const pendingGroups = pending.map((g) => finish(g, prevPending.get(g.key)));
  return {
    drawn: content,
    blocks,
    floor,
    settled,
    settledPieces,
    frozenIndex,
    liveWinners,
    groups: settled.length ? settled.concat(pendingGroups) : pendingGroups,
  };
}

/**
 * The winners among the frozen `defs`, built on `prev` when `defs` only extends
 * it. Copied only when something new froze, never per word.
 */
function indexDefs(prev: DefIndex | null, defs: DefInfo[]): DefIndex {
  if (prev && prev.from === defs) return prev;
  const extends_ = !!prev && prev.from.length <= defs.length
    && (prev.from.length === 0 || defs[prev.from.length - 1] === prev.from[prev.from.length - 1]);
  const winners = extends_ ? new Map(prev!.winners) : new Map<string, DefInfo>();
  const byKey = extends_ ? new Map(prev!.byKey) : new Map<string, DefInfo[]>();
  for (let i = extends_ ? prev!.from.length : 0; i < defs.length; i++) {
    const d = defs[i];
    if (winners.has(d.id)) continue;
    winners.set(d.id, d);
    byKey.set(d.key, [...(byKey.get(d.key) ?? []), d]);
  }
  return { from: defs, winners, byKey };
}

/**
 * The definitions to put in front of group `g`: the winner of each label it may
 * name, unless that winner is inside `g` itself (then `g` resolves it on its
 * own, and first-wins holds because the winner is the first in the message).
 */
function defsFor(g: DrawnGroup, labels: string[], lookup: (key: string) => DefInfo[]): string {
  if (!labels.length) return '';
  const end = g.key + g.source.length;
  const found: DefInfo[] = [];
  for (const k of labels) for (const d of lookup(k)) if ((d.at < g.key || d.at >= end) && !found.includes(d)) found.push(d);
  if (!found.length) return '';
  found.sort((a, b) => a.at - b.at);
  return found.map((d) => d.text).join('\n\n');
}

/** Whether `content` may end inside a code fence: an odd number of lines that could open or close one. */
function mayEndInOpenFence(content: string): boolean {
  let n = 0;
  for (const _ of content.matchAll(/(?:^|\n) {0,3}(?:`{3,}|~{3,})/g)) n++;
  return n % 2 === 1;
}

/**
 * Whether a piece could start at or after `floor` in `content`: pieces start
 * only on the line after a blank line, so with no blank line ending at or after
 * the drawn text, everything still belongs to what was drawn. Looks back over
 * whitespace so a blank line straddling `floor` (drawn "a\n", then "\nb") counts.
 */
function mayStartPiece(content: string, floor: number): boolean {
  let from = Math.max(0, floor - 2);
  while (from > 0 && /[ \t\r\n]/.test(content[from - 1])) from--;
  return hasBlankLine(content.slice(from));
}

/**
 * `text` without its trailing blank lines, so a group's string is unchanged when
 * the next one starts and the memoised drawing is reused. Never for the LAST
 * group: an open fence keeps trailing blanks as code.
 */
function trimTrailingBlank(text: string): string {
  const m = /(?:\r\n|\r|\n)[ \t\r\n]*$/.exec(text);
  if (!m) return text;
  const trimmed = text.slice(0, m.index);
  // Raw HTML and a trailing definition line read differently at the very end of a
  // document, so those keep their blank lines.
  if (/(?:^|[\r\n])[ \t>*+\-0-9.)]*</.test(trimmed)) return text;
  if (/^[ \t>*+\-0-9.)]*\[/.test(trimmed.slice(lineStart(trimmed, trimmed.length)))) return text;
  return trimmed;
}

const groupOf = (pieces: Piece[], last: boolean): DrawnGroup => {
  const source = pieces.length === 1 ? pieces[0].text : pieces.map((p) => p.text).join('');
  // Only from the splitter's parsed `fenceBody`: a text scan cannot tell a
  // top-level fence from one inside a quote, list or other fence.
  const tail = pieces[pieces.length - 1];
  let fenceAt: number | undefined;
  if (last && tail.fenceBody !== undefined) {
    const before = source.length - tail.text.length;
    fenceAt = before + lineStart(tail.text, tail.fenceBody - 1);
  }
  return {
    ...(fenceAt !== undefined ? { fenceAt } : {}),
    key: pieces[0].start,
    source,
    draw: last ? source : trimTrailingBlank(source),
    paints: pieces.some((p) => p.blocks.some((b) => b.kind !== 'def')),
    labels: [],
    defs: '',
  };
};

/**
 * Cut the not-yet-settled pieces into groups, mirroring rehypeSafeDisclosures:
 * a top-level `<details>` block (with its summary in the same block or the next)
 * becomes a real disclosure holding every block up to the FIRST `</details>`
 * block after it, unless another `<details>` opens in between — then it stays
 * text. A paired run is drawn as one group. Every other raw-HTML block only
 * affects itself. A group is SETTLED (never recomputed again) once it and the
 * cut after it can no longer change: all its pieces are frozen and every
 * disclosure opener before the cut was decided by frozen blocks.
 */
function planStream(blocks: MarkdownBlocks, floor: number, settledPiecesIn: number) {
  const frozenCount = blocks.frozen.length - settledPiecesIn;
  const pieces = frozenCount > 0 ? blocks.frozen.slice(settledPiecesIn).concat(blocks.live) : blocks.live;

  // The blocks that draw something, with the piece each is in. Definitions draw
  // nothing, so the plugin's "next sibling" skips them just as it skips the
  // newline text between blocks.
  const flat: { info: Extract<BlockInfo, { kind: 'html' }> | null; piece: number }[] = [];
  pieces.forEach((p, pi) => {
    for (const b of p.blocks) if (b.kind !== 'def') flat.push({ info: b.kind === 'html' ? b : null, piece: pi });
  });
  const joinBefore = new Array<boolean>(pieces.length).fill(false);
  let unsettledFrom = pieces.length; // first piece holding an opener not yet decided by frozen blocks
  for (let i = 0; i < flat.length; i++) {
    const h = flat[i].info;
    if (!h?.opener) continue;
    let contentStart = i + 1;
    let paired = h.opener === 'with-summary';
    if (h.opener === 'bare' && flat[i + 1]?.info?.summary) {
      paired = true;
      contentStart = i + 2;
    }
    // A bare opener followed by a FROZEN non-<summary> block can never pair; only
    // one that could still pair holds later groups unsettled.
    const next = flat[i + 1];
    const mayPair = h.opener === 'with-summary' || !next || next.piece >= frozenCount || !!next.info?.summary;
    let closing = -1;
    for (let k = i + 1; k < flat.length; k++) if (flat[k].info?.close) { closing = k; break; }
    // Decided only by a FROZEN closing block; a live one can still change.
    if (mayPair && (closing === -1 || flat[closing].piece >= frozenCount)) unsettledFrom = Math.min(unsettledFrom, flat[i].piece);
    if (!paired || closing === -1 || closing < contentStart) continue;
    let nested = false;
    for (let k = contentStart; k < closing; k++) if (flat[k].info?.nested) { nested = true; break; }
    if (nested) continue;
    for (let pi = flat[i].piece + 1; pi <= flat[closing].piece; pi++) joinBefore[pi] = true;
    i = closing;
  }

  const groups: DrawnGroup[] = [];
  const groupPieces: number[] = []; // index of each group's last piece
  let run: Piece[] = [];
  pieces.forEach((p, pi) => {
    if (run.length && !joinBefore[pi] && p.start >= floor) {
      groups.push(groupOf(run, false));
      groupPieces.push(pi - 1);
      run = [];
    }
    run.push(p);
  });
  if (run.length) { groups.push(groupOf(run, true)); groupPieces.push(pieces.length - 1); }

  // Settle leading groups whose pieces are all frozen and whose closing cut is final.
  let s = 0;
  while (s < groups.length - 1 && groupPieces[s] < frozenCount && groupPieces[s] < unsettledFrom) s++;
  if (s === 0) return { newlySettled: [], settledPieces: settledPiecesIn, pending: groups };
  return {
    newlySettled: groups.slice(0, s),
    settledPieces: settledPiecesIn + groupPieces[s - 1] + 1,
    pending: groups.slice(s),
  };
}

// ---------------------------------------------------------------------------
// A long code fence that is still being typed.

/** Lines per frozen chunk of an open code fence (see splitOpenFence). */
export const OPEN_FENCE_CHUNK_LINES = 20;

export interface OpenFenceSplit {
  /** Everything before the fence in the same piece of text (empty when the fence starts it). */
  prefix: string;
  /** The fence's opening line, with its line ending — hand it to every chunk so each reads as the same language. */
  opening: string;
  /** The code lines that are final, in whole chunks of OPEN_FENCE_CHUNK_LINES; each line ends with "\n". */
  frozen: string;
  /** Everything after them: the few dozen newest lines plus the line still being typed. */
  tail: string;
}

/**
 * Cut a piece that is ONE still-open code fence into a frozen head and a small
 * live tail (so a long fence is not redrawn per word), or null.
 *
 * Only a fence at column 0 with LF endings and nothing before it. The tail keeps
 * at least one chunk so a line is coloured with context before it freezes.
 */
export function splitOpenFence(whole: string, fenceAt = 0): OpenFenceSplit | null {
  const source = whole.slice(fenceAt);
  const open = /^(`{3,}|~{3,})([^\n]*)\n/.exec(source);
  if (!open || whole.includes('\r')) return null;
  // A backtick fence's info string may not hold a backtick (then it is not a fence).
  if (open[1][0] === '`' && open[2].includes('`')) return null;
  // The reference block is drawn by its own component from the whole body.
  if (/^\s*conversations(?:\s|$)/.test(open[2])) return null;
  const openingLen = open[0].length;
  // Any line that could close the fence means the block may already be finished.
  if (FENCE_CLOSE_LINE.test(source.slice(openingLen - 1))) return null;
  // Complete lines in the code; the line still being typed is not counted.
  let lines = 0;
  for (let at = source.indexOf('\n', openingLen); at !== -1; at = source.indexOf('\n', at + 1)) lines++;
  const frozenLines = lines < 2 * OPEN_FENCE_CHUNK_LINES ? 0 : Math.floor((lines - OPEN_FENCE_CHUNK_LINES) / OPEN_FENCE_CHUNK_LINES) * OPEN_FENCE_CHUNK_LINES;
  if (frozenLines === 0) return null;
  let end = openingLen;
  for (let i = 0; i < frozenLines; i++) end = source.indexOf('\n', end) + 1;
  return { prefix: whole.slice(0, fenceAt), opening: open[0], frozen: source.slice(openingLen, end), tail: source.slice(end) };
}

/**
 * Size limit for syntax colouring of one code fence: highlight.js runs
 * synchronously and takes seconds on big input. Decide on the WHOLE fence, never
 * a streaming chunk, so colour does not change when it ends.
 */
export const HIGHLIGHT_MAX_LINES = 1500;
export const HIGHLIGHT_MAX_CHARS = 100_000;

/**
 * True when the code made of `parts` joined (a streaming fence is its frozen head plus its live tail;
 * a finished one is a single text) is over the colour limit.
 *
 * The streaming and finished counts must agree EXACTLY at the limit, so both
 * ignore one trailing line ending and count a half-typed last line.
 */
export function fenceOverHighlightLimit(...parts: string[]): boolean {
  let total = 0;
  for (const p of parts) total += p.length;
  if (total === 0) return false;
  let last = '';
  for (let i = parts.length - 1; i >= 0 && !last; i--) last = parts[i];
  const endsWithNewline = last.endsWith('\n');
  if (total - (endsWithNewline ? 1 : 0) > HIGHLIGHT_MAX_CHARS) return true;
  let newlines = 0;
  for (const p of parts) {
    for (let at = p.indexOf('\n'); at !== -1; at = p.indexOf('\n', at + 1)) {
      if (++newlines > HIGHLIGHT_MAX_LINES) return true;
    }
  }
  return newlines + (endsWithNewline ? 0 : 1) > HIGHLIGHT_MAX_LINES;
}

// ---------------------------------------------------------------------------
// Drawing a big FINISHED document a slice at a time (the file viewer).

/**
 * One synchronous draw of a huge .md/.txt freezes the screen, so the viewer
 * feeds the streaming path a growing prefix, one slice per frame.
 */
export const PROGRESSIVE_MIN_CHARS = 60_000;
export const PROGRESSIVE_FIRST_CHARS = 12_000;
export const PROGRESSIVE_BATCH_CHARS = 6_000;

/**
 * Whether a text may be drawn as a growing prefix. Not with link definitions or
 * footnotes, which a block can depend on from far below. Loose on purpose.
 */
export function canDrawInSlices(text: string): boolean {
  return !/^[ \t>]*\[[^\]\n]+\]:/m.test(text);
}

/**
 * Offsets where a growing prefix may end: after a blank line outside a code fence
 * (a fence cut open is redrawn whole each slice). Ascending, below `text.length`.
 */
export function sliceCuts(text: string): number[] {
  const cuts: number[] = [];
  let fence: { ch: string; len: number } | null = null;
  let at = 0;
  while (at < text.length) {
    let nl = text.indexOf('\n', at);
    if (nl === -1) nl = text.length - 1;
    const line = text.slice(at, nl + 1);
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/[\r\n]+$/, ''));
    if (fence) {
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === '') fence = null;
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = { ch: m[1][0], len: m[1].length };
    } else {
      const blank = /^[ \t\r]*\n?$/.test(line);
      if (blank && at > 0 && nl + 1 < text.length) cuts.push(nl + 1);
    }
    at = nl + 1;
  }
  return cuts;
}

/** The end of the slice after the one ending at `from`: the first cut at least `budget` further on, else the end. */
export function nextSliceEnd(cuts: readonly number[], from: number, budget: number, length: number): number {
  let lo = 0;
  let hi = cuts.length;
  const target = from + budget;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cuts[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo < cuts.length ? cuts[lo] : length;
}

/** The frozen head cut into its chunks of OPEN_FENCE_CHUNK_LINES lines (each line ends with "\n"). */
export function fenceChunks(frozen: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < frozen.length) {
    let end = start;
    for (let i = 0; i < OPEN_FENCE_CHUNK_LINES; i++) end = frozen.indexOf('\n', end) + 1;
    chunks.push(frozen.slice(start, end));
    start = end;
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// A long list (or table: markdown-open-table.ts) that is still being typed.

/** A finished chunk of a list or table closes at this many items or characters, whichever comes first. */
export const OPEN_LIST_CHUNK_ITEMS = 20;
export const OPEN_CHUNK_CHARS = 1500;
/** A chunk of a spaced-out list needs two items: one alone would be drawn tight. */
const MIN_CHUNK_ITEMS = 2;

/** What a scan of a growing list or table carries from one update to the next. */
export interface OpenScanState {
  /** The text scanned so far (the new text must start with this to resume). */
  source: string;
  /** Where the block starts in `source` (0, or after other text). */
  at: number;
  /** The block cannot be drawn in chunks (and never will be, however much text follows). Text merely following it does not count. */
  bad: boolean;
  /**
   * Offsets of item marker (or table row) lines. Shared and appended in place; only the first
   * `itemCount` are this scan's own, so a discarded render cannot leak entries.
   */
  itemStarts: number[];
  itemCount: number;
  /** Offset of the first line not read yet (the line still being typed is never read). */
  scanned: number;
  /** The frozen head, cut into chunks (each ends right before the next item); `ends` = item index each stops at. */
  chunks: string[];
  ends: number[];
}

/**
 * Where a scan of a growing list has got to, so each update reads only new lines.
 * A missing or stale scan gives the same answer, only slower.
 */
export interface ListScan extends OpenScanState {
  kind: 'list';
  ordered: boolean;
  /** The bullet character, or the `.`/`)` after the number. */
  marker: string;
  /** First item's number (ordered lists; react-markdown's `start`). */
  start: number;
  /** What the last line read was: a marker line, a plain col-0 line that continues its paragraph, or an indented line. */
  lastKind: 'marker' | 'lazy' | 'indented';
  /** Columns the current item's content starts at (marker + spaces); deeper lines belong to it. */
  offset: number;
  /** Blank lines between items (spaced-out) or none (tight); null until the second item. */
  loose: boolean | null;
  /** The last line read was blank. */
  blank: boolean;
  /** The first item holds a blank line, which makes a list spaced-out. */
  innerBlank: boolean;
  /** An open code fence inside the current item: blank lines in it are code. */
  fence: { ch: string; len: number } | null;
}

const LIST_MARKER = /^(?:([-+*])|(\d{1,9})([.)]))( {1,4})(?=\S)/;
// Content right after a marker that starts something other than a paragraph, or that reads
// differently once it is a list item (a nested list, heading, quote, fence, HTML, table row,
// definition, task checkbox). Such a list is drawn whole, as before.
const LIST_ITEM_NOT_PLAIN = /^(?:[`~]{3}|#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|\d{1,9}[.)](?:\s|$)|<|\||\[[ xX]\](?:\s|$)|\[[^\]]*\]:|[-=]+\s*$|\t)/;
// A column-0 line that is not a marker but only continues the item's paragraph: starts with a
// letter or any non-ASCII character, never a character that can open another kind of block.
const LAZY_START = /^[A-Za-z\u00a0-\uffff]/;
// Looser than LIST_MARKER, to find where a list might start: any marker line.
const ANY_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;

/** Whether the text before a list or table leaves its chunks standing alone (they are separate documents). */
export function standsAloneAfter(before: string): boolean {
  // No code fence left open above (a fence only closes with its own character and at least its own length)...
  let open: { ch: string; len: number } | null = null;
  for (const m of before.matchAll(/(?:^|\n) {0,3}(`{3,}|~{3,})([^\n]*)/g)) {
    const ch = m[1][0];
    if (open) {
      if (ch === open.ch && m[1].length >= open.len && m[2].trim() === '') open = null;
    } else if (!(ch === '`' && m[2].includes('`'))) {
      open = { ch, len: m[1].length };
    }
  }
  if (open) return false;
  // ...and no definitions: the finished chunks would show a literal "[foo]".
  return !holdsDefinition(before);
}

/**
 * A link or footnote definition. Finished chunks are separate documents, so none may be in the block, before
 * it OR after it (footnotes are listed under the list that cites them).
 */
export const holdsDefinition = (text: string) => /(?:^|\n)[ \t>*+\-0-9.)]*\[[^\]\n]*\]:/.test(text);

/**
 * Where a list that ENDS `source` starts, or -1. Text may precede it (a bubble
 * that mounted mid-reply is one group); the block before must not be a list, or
 * a blank line would merge the two into one.
 */
export function openListStart(source: string): number {
  // Complete lines, last to first, as [start, end) offsets; the line still being typed is not looked at.
  let lineEnd = source.lastIndexOf('\n');
  const lineBefore = (): [number, number] | null => {
    if (lineEnd < 0) return null;
    const end = lineEnd;
    // end===0: lastIndexOf with a negative start still looks at index 0 and would loop.
    const start = end === 0 ? 0 : source.lastIndexOf('\n', end - 1) + 1;
    lineEnd = start - 1;
    return [start, end];
  };
  // Back over blank-separated blocks that can belong to one spaced-out list: each begins with a marker or is
  // indented. `at` = the earliest of them that begins with a marker.
  let at = -1;
  let first = -1; // start of the earliest line of the block being walked
  let cut = false; // a blank line was passed, so `first` begins a block
  const endsBlock = () => {
    const head = source.slice(first, first + 40);
    if (LIST_MARKER.test(head)) { at = first; return true; }
    return head.startsWith(' ');
  };
  let l = lineBefore();
  for (; l; l = lineBefore()) {
    if (source.slice(l[0], l[1]).trim() === '') {
      if (first >= 0 && !endsBlock()) break;
      first = -1;
      cut = true;
    } else first = l[0];
  }
  if (!l && first >= 0 && endsBlock() && at === first) return at;
  if (!cut) return LIST_MARKER.test(source.slice(0, 40)) ? 0 : -1;
  if (at < 0) return -1;
  // The block just before the list: no list marker or indented line in it...
  lineEnd = at - 1;
  l = lineBefore();
  while (l && source.slice(l[0], l[1]).trim() === '') l = lineBefore();
  for (; l; l = lineBefore()) {
    const line = source.slice(l[0], l[1]);
    if (line.trim() === '') break;
    if (/^[ \t]/.test(line) || ANY_MARKER.test(line)) return -1;
  }
  return standsAloneAfter(source.slice(0, at)) ? at : -1;
}

/** `prev` with room to grow, when `source` only appends to it; null = scan from the start. */
export function resumeScan<S extends OpenScanState>(source: string, prev: S | null | undefined): S | null {
  if (!prev || !source.startsWith(prev.source)) return null;
  if (prev.bad) return prev; // a bad line is final, whatever follows it
  // Line endings were checked once; text arriving later was not.
  if (source.indexOf('\r', prev.source.length) !== -1) return { ...prev, source, bad: true };
  if (holdsDefinition(source.slice(lineStart(source, prev.source.length)))) return { ...prev, source, bad: true };
  prev.itemStarts.length = prev.itemCount;
  return { ...prev, source };
}

/**
 * Freeze whole chunks, keeping at least one chunk's worth of finished items live (as splitOpenFence
 * does with lines). The arrays are copied only when a chunk is new, never per word.
 */
export function freezeChunks(s: OpenScanState): void {
  const starts = s.itemStarts;
  const worth = (from: number, to: number) =>
    to - from >= OPEN_LIST_CHUNK_ITEMS || (to - from >= MIN_CHUNK_ITEMS && starts[to] - starts[from] >= OPEN_CHUNK_CHARS);
  let from = s.ends.length ? s.ends[s.ends.length - 1] : 0;
  let copied = false;
  for (;;) {
    let end = from + MIN_CHUNK_ITEMS;
    while (end < s.itemCount && !worth(from, end)) end++;
    const last = s.itemCount - 1;
    // The live rest must still read as a list on its own: a chunk's worth, counting the newest item.
    const left = s.itemCount - end;
    if (end >= s.itemCount || !(left >= OPEN_LIST_CHUNK_ITEMS || (left >= MIN_CHUNK_ITEMS && starts[last] - starts[end] >= OPEN_CHUNK_CHARS))) return;
    if (!copied) { s.chunks = s.chunks.slice(); s.ends = s.ends.slice(); copied = true; }
    s.chunks.push(s.source.slice(starts[from], starts[end]));
    s.ends.push(end);
    from = end;
  }
}

/** A fresh scan of `source`, or `prev` carried forward when `source` only appends to it. */
export function scanOpenList(source: string, prev?: ListScan | null): ListScan | null {
  let s = resumeScan(source, prev);
  if (s?.bad) return s;
  if (!s) {
    if (source.includes('\r')) return null;
    const at = openListStart(source);
    if (at < 0) return null;
    const first = LIST_MARKER.exec(source.slice(at, at + 40))!;
    s = {
      kind: 'list', source, at, bad: false, ordered: first[2] !== undefined, marker: first[1] ?? first[3],
      start: first[2] !== undefined ? Number(first[2]) : 1,
      itemStarts: [], itemCount: 0, scanned: at, lastKind: 'marker', offset: 0, chunks: [], ends: [],
      loose: null, blank: false, innerBlank: false, fence: null,
    };
    if (holdsDefinition(source.slice(at))) return { ...s, bad: true };
  }
  const scan = s;
  const fail = () => { scan.bad = true; return scan; };
  // Only complete lines are read; the one still being typed can change under us.
  while (true) {
    const eol = source.indexOf('\n', s.scanned);
    if (eol === -1) break;
    const line = source.slice(s.scanned, eol);
    const at = s.scanned;
    if (line.trim() === '') {
      if (!s.fence) s.blank = true;
      s.scanned = eol + 1;
      continue;
    }
    const m = LIST_MARKER.exec(line);
    if (m) {
      // Same kind of list only: another bullet character or number delimiter starts a SECOND list.
      if ((m[2] !== undefined) !== s.ordered || (m[1] ?? m[3]) !== s.marker || s.fence) return fail();
      const content = line.slice(m[0].length);
      if (LIST_ITEM_NOT_PLAIN.test(content)) return fail();
      if (s.itemCount > 0) {
        // Every item must be spaced the same way, so each chunk is drawn as the whole list would draw it.
        if (s.loose === null) {
          s.loose = s.blank;
          if (!s.loose && s.innerBlank) return fail();
        } else if (s.loose !== s.blank) return fail();
      }
      s.blank = false;
      s.itemStarts.push(at);
      s.itemCount++;
      s.offset = m[0].length;
      s.lastKind = 'marker';
    } else if (line[0] === ' ') {
      // Deeper than the item's content: part of the item. Anything shallower is read differently by markdown.
      const indent = /^ */.exec(line)![0].length;
      // In a tight list, more of an item after a blank line makes the whole list spaced-out.
      if (indent < s.offset || line[indent] === '\t' || (s.blank && s.loose === false)) return fail();
      if (s.blank && s.loose === null) s.innerBlank = true;
      const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.slice(s.offset));
      if (mark && s.fence) {
        if (mark[1][0] === s.fence.ch && mark[1].length >= s.fence.len && mark[2].trim() === '') s.fence = null;
      } else if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) {
        s.fence = { ch: mark[1][0], len: mark[1].length };
      }
      s.blank = false;
      s.lastKind = 'indented';
    } else if (LAZY_START.test(line) && s.lastKind !== 'indented' && !s.blank && !s.fence) {
      s.lastKind = 'lazy';
    } else if (s.blank && !s.fence && line[0] !== '\t' && !ANY_MARKER.test(line)) {
      // Text or another block under a blank line: the list is over. What follows is drawn with the live tail,
      // and the finished items stay as they are.
      break;
    } else {
      return fail();
    }
    s.scanned = eol + 1;
  }
  freezeChunks(s);
  return s;
}

export interface OpenListSplit {
  /** Everything before the list (empty when the text starts with it). */
  prefix: string;
  ordered: boolean;
  /** The first item's number: the real `<ol start>` of the whole list. */
  start: number;
  /** Finished items, in chunks; each is a complete list on its own. */
  chunks: string[];
  /** The newest items plus the line being typed, still a list on its own. */
  tail: string;
  scan: ListScan;
}

/**
 * Cut a message piece that is ONE list (one kind of marker, plain paragraph items, spaced all alike)
 * into finished chunks and a small live tail, or null when it is not that or is still short.
 *
 * Re-drawing a long list per word stalls the renderer. An item is final once the next marker
 * arrives. `prev` makes the cost the new text only.
 */
export function splitOpenList(whole: string, prev?: ListScan | null): OpenListSplit | null {
  return listSplitOf(whole, scanOpenList(whole, prev));
}

/**
 * Whether the line still being typed may turn out to belong to the list. Only its OWN marker: "**Note:**"
 * under a "-" list must not redraw the whole list.
 */
function mayBeNextItem(rest: string, scan: ListScan): boolean {
  if (/^[ \t]/.test(rest)) return true;
  if (!scan.ordered) return rest[0] === scan.marker && /^.(?:[ \t]|$)/.test(rest);
  const number = /^\d{1,9}/.exec(rest)?.[0];
  if (!number) return false;
  const after = rest.slice(number.length);
  return after === '' || (after[0] === scan.marker && /^.(?:[ \t]|$)/.test(after));
}

/** The split for a scan already made (so a caller can keep the scan, even a bad one, for the next update). */
export function listSplitOf(whole: string, scan: ListScan | null): OpenListSplit | null {
  if (!scan || scan.bad || scan.chunks.length === 0) return null;
  // A tight list, a blank line, and the start of what may be another item: that would space the whole list out.
  if (scan.loose === false && scan.blank && mayBeNextItem(whole.slice(scan.scanned), scan)) return null;
  const tailAt = scan.itemStarts[scan.ends[scan.ends.length - 1]];
  return { prefix: whole.slice(0, scan.at), ordered: scan.ordered, start: scan.start, chunks: scan.chunks, tail: whole.slice(tailAt), scan };
}
