// WebFetch: guardedFetch → Readability → Markdown → shared truncation. Input is {url}.
// No summarizing model: the result IS the extracted markdown.
// DOM provider is linkedom: Readability breaks on domino's non-iterable NodeLists.
import { z } from 'zod';
// Loaded on the first WebFetch, not at app start. Plain require() because the callers are
// synchronous. turndown ships no type declarations.
type TurndownCtor = new (opts: { headingStyle: 'atx'; codeBlockStyle: 'fenced' }) => { turndown(html: string): string };
let linkedomLib: typeof import('linkedom') | undefined;
let readabilityLib: typeof import('@mozilla/readability') | undefined;
let turndownLib: TurndownCtor | undefined;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- deferred load, see WHY above
const parseHTML: typeof import('linkedom').parseHTML = (html, ...rest) => (linkedomLib ??= require('linkedom') as typeof import('linkedom')).parseHTML(html, ...rest);
// eslint-disable-next-line @typescript-eslint/no-require-imports -- deferred load, see WHY above
const loadReadability = () => (readabilityLib ??= require('@mozilla/readability') as typeof import('@mozilla/readability')).Readability;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- deferred load, see WHY above
const loadTurndown = (): TurndownCtor => (turndownLib ??= require('turndown') as TurndownCtor);
import { defineTool } from './registry';
import { guardedFetch, readBodyCapped, NetGuardError, type GuardedFetchOpts, type HostDecision } from './net-guard';
import type { ToolResultPayload } from './types';
import { siteKeyFor } from '../../../shared/site-key';
import { formatBytes } from '../../../shared/format-bytes';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

// Test seam: unit tests inject lookup/fetch; production uses the real ones.
let testHooks: Pick<GuardedFetchOpts, 'lookup' | 'fetchImpl'> = {};
export function __setWebFetchTestHooks(h: typeof testHooks): void { testHooks = h; }

const inputSchema = z.object({
  url: z.string().describe('The URL to fetch (http/https only)'),
}).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped

const TEXT_TYPES = /^(text\/(plain|markdown|csv|xml)|application\/(json|xml|rss\+xml|atom\+xml))/;

// --- Pre-parse complexity guard (CRITICAL: main-thread DoS defense) ----------
// parseHTML → Readability → turndown run SYNCHRONOUSLY on the Electron main loop, and
// Readability is roughly quadratic in DOM depth: a 54KB page can freeze every window for
// seconds. The byte cap does not bound it, and try/catch cannot stop a synchronous hang.
//
// Two stages, in this order:
//   1. tagCountTooHigh(raw) — before any parse (parsing 5MB of bare '<' alone takes seconds).
//   2. domTooDeep(document) — walks the tree the REAL parser built. Never estimate depth from
//      raw HTML: hand-written scans disagree with the parser and get bypassed.
// The limits bound the worst case, not typical parse time (real articles nest ~8-60).
const MAX_DEPTH = 150;
const MAX_TAGS = 15_000;

/** Case-insensitive indexOf for a short ASCII lowercase needle.
 *  Never index into `html.toLowerCase()` with offsets from `html`: 'İ' lowercases to two
 *  UTF-16 units, shifting every later offset, which hides markup from the scans below. */
function indexOfFold(haystack: string, needle: string, from: number): number {
  const hn = haystack.length, nn = needle.length;
  outer: for (let i = from; i + nn <= hn; i++) {
    for (let j = 0; j < nn; j++) {
      const a = haystack.charCodeAt(i + j);
      const b = needle.charCodeAt(j); // needle is always already-lowercase ASCII
      if (a === b) continue;
      const folded = a >= 65 && a <= 90 ? a + 32 : a; // fold ASCII A-Z to a-z only
      if (folded !== b) continue outer;
    }
    return i;
  }
  return -1;
}

/** Case-insensitive startsWith for a short ASCII needle; same rule as indexOfFold. */
function foldStartsWith(haystack: string, needle: string, at: number): boolean {
  const nn = needle.length;
  if (at + nn > haystack.length) return false;
  for (let j = 0; j < nn; j++) {
    const a = haystack.charCodeAt(at + j);
    const b = needle.charCodeAt(j); // needle is always already-lowercase ASCII
    if (a === b) continue;
    const folded = a >= 65 && a <= 90 ? a + 32 : a;
    if (folded !== b) return false;
  }
  return true;
}

/** Runs BEFORE parseHTML. Counts every '<', so it only ever over-counts real tags: it may
 *  refuse a page the parser could handle, never pass one that builds too many. */
function tagCountTooHigh(rawHtml: string): boolean {
  return (rawHtml.match(/</g) || []).length > MAX_TAGS;
}

/** True when the parsed DOM nests deeper than MAX_DEPTH.
 *  Walks `document.children`, not documentElement: unwrapped input puts top-level siblings
 *  outside it, and Readability searches the whole document. Iterative, because a recursive
 *  walk would overflow on the very input this exists to catch. */
function domTooDeep(document: Document): boolean {
  const stack: Array<{ el: Element; depth: number }> = [];
  for (const el of Array.from(document.children) as Element[]) stack.push({ el, depth: 1 });
  while (stack.length) {
    const { el, depth } = stack.pop()!;
    if (depth > MAX_DEPTH) return true;
    for (const child of Array.from(el.children) as Element[]) stack.push({ el: child, depth: depth + 1 });
  }
  return false;
}

/** Tag-strip to readable text: the fallback for exactly the input the guard rejected, so it
 *  must stay linear. No regexes (/<[^>]*>/g backtracks for seconds on unterminated '<'), the
 *  cursor only moves forward, and no lowercased copy of `html` (see indexOfFold). */
export function stripToText(html: string): string {
  const n = html.length;
  const parts: string[] = [];
  let i = 0;
  let textStart = 0;
  while (i < n) {
    if (html.charCodeAt(i) !== 60 /* '<' */) { i++; continue; }
    if (i > textStart) parts.push(html.slice(textStart, i));
    const isScript = foldStartsWith(html, '<script', i);
    if (isScript || foldStartsWith(html, '<style', i)) {
      const closer = isScript ? '</script>' : '</style>';
      const closeIdx = indexOfFold(html, closer, i);
      // Unclosed block: drop the rest. Retrying from i+1 would be quadratic.
      i = closeIdx === -1 ? n : closeIdx + closer.length;
    } else {
      const gt = html.indexOf('>', i);
      // Unterminated tag: drop the rest rather than re-scanning for '>'.
      i = gt === -1 ? n : gt + 1;
    }
    parts.push(' ');
    textStart = i;
  }
  if (n > textStart) parts.push(html.slice(textStart, n));
  return parts.join('')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** stripToText's script/style removal alone, keeping other markup: the denominator for the
 *  JS-render density check. Same linear scan and no-lowercased-copy rule. */
function withoutScriptAndStyle(html: string): string {
  const n = html.length;
  const parts: string[] = [];
  let i = 0;
  let textStart = 0;
  while (i < n) {
    const isTag = html.charCodeAt(i) === 60 && (foldStartsWith(html, '<script', i) || foldStartsWith(html, '<style', i));
    if (!isTag) { i++; continue; }
    if (i > textStart) parts.push(html.slice(textStart, i));
    const closer = foldStartsWith(html, '<script', i) ? '</script>' : '</style>';
    const closeIdx = indexOfFold(html, closer, i);
    i = closeIdx === -1 ? n : closeIdx + closer.length;
    textStart = i;
  }
  if (n > textStart) parts.push(html.slice(textStart, n));
  return parts.join('');
}

// How much raw HTML the too-complex fallback turns into text: usefulness, not safety.
const FALLBACK_CHAR_CAP = 200_000;

/** For the too-complex path only; the density check needs the full text. */
function stripToTextCapped(html: string): { text: string; truncated: boolean } {
  const capped = html.length > FALLBACK_CHAR_CAP;
  return { text: stripToText(capped ? html.slice(0, FALLBACK_CHAR_CAP) : html), truncated: capped };
}

/** The degraded result shared by both guard stages. `raw` is the fetched HTML: the rejected
 *  document is never processed further. */
function tooComplexResult(header: string, hash: string, raw: string, truncated: boolean): ToolResultPayload {
  // Capped, so tag soup does not return megabytes of unreadable text.
  const { text: fallbackText, truncated: fallbackCapped } = stripToTextCapped(raw);
  // Only one `bounds` fits a result. When the 5MB cap fired, this 200KB cap fired too and is
  // the one that limits what the model reads; bodyCapNote states the 5MB fact in prose.
  const bounds = fallbackCapped
    ? {
        shown: FALLBACK_CHAR_CAP,
        total: raw.length,
        unit: 'chars' as const,
        // Same string as WebFetchTool.moreHint.
        moreHint: 'fetch a more specific URL, or a narrower section of the page',
      }
    : undefined;
  const bodyCapNote = truncated
    ? '\n\n[The response body itself was cut off at the 5MB fetch cap before this extraction ran — the live page may be larger than what was received.]'
    : '';
  // No extraction ran, so the fragment cannot be checked: say that, not "no such anchor".
  const fragmentNote = hash
    ? `\n\n[This page could not be parsed for structured extraction, so whether "#${hash}" exists could not be checked.]`
    : '';
  return {
    text: `${header}\n\n[This page is too large or deeply nested for structured extraction, so this is a simplified extraction: plain text with no headings, links, or code formatting.]\n\n${fallbackText}${fragmentNote}${bodyCapNote}`,
    bounds,
  };
}

// --- JS-rendered-page disclosure ----------------------------------------------
// A client-rendered page extracts cleanly with content missing. Extraction-coverage ratio
// cannot tell these pages apart, so detect a framework marker plus low text density.

/** Markers of a client-rendered app shell. */
const JS_APP_MARKERS = /__VP_HASH_MAP__|__NEXT_DATA__|__NUXT__|__remixContext|__sveltekit|window\.__INITIAL_STATE__/;
const EMPTY_ROOT = /<div id="(?:root|app|__next)"\s*>\s*<\/div>/i;
/** Visible text / bytes (script and style excluded) below which a page is mostly scaffolding.
 *  Pinned by the two fixtures: vitest-config.html ~7% (must flag), asyncio.html ~19%.
 *  If real app shells slip over it, raise this; never lower it. */
const TEXT_DENSITY_FLOOR = 0.10;

// --- Empty-extraction honesty -------------------------------------------------
// An empty body reads as a confident short page. These are separate from the JS-render
// thresholds (calibrated against fixtures) and ask only: did extraction come back thin
// although the raw page carried real text?
/** Extraction below this many characters is "near-empty". */
const MIN_EXTRACTED_CHARS = 40;
/** Below this much stripped raw text, "the page itself is short" is a supported claim. */
const SUBSTANTIAL_PAGE_CHARS = 500;

/** Takes already-stripped text so execute() does not strip twice. */
function jsRenderDensity(html: string, strippedText: string): boolean {
  const hasMarker = JS_APP_MARKERS.test(html) || EMPTY_ROOT.test(html);
  if (!hasMarker) return false;
  const denominator = withoutScriptAndStyle(html).length;
  return strippedText.length / Math.max(denominator, 1) < TEXT_DENSITY_FLOOR;
}

/** True when the HTML looks like an app shell filled in by JavaScript. What is missing
 *  cannot be known, so callers word the disclosure non-committally.
 *  Script/style bytes are excluded from the denominator: a hydration blob would otherwise
 *  flag a complete server-rendered page. */
export function looksJsRendered(html: string): boolean {
  return jsRenderDensity(html, stripToText(html));
}

// --- URL fragment resolution --------------------------------------------------

// Asks the parsed DOM rather than scanning raw HTML. The lookup (findAnchor) MUST run before
// Readability, which moves and deletes nodes: afterwards a dropped anchor looks absent.

/** Escapes a value for a double-quoted CSS attribute selector. The fragment is
 *  attacker-controlled. */
function escapeAttrSelectorValue(value: string): string {
  return value.replace(/[\\"]/g, '\\$&');
}

/** Exact id / a[name] match, then case-insensitive values, then case-insensitive attribute
 *  NAMES. MUST run before the document is handed to Readability. */
function findAnchor(document: Document, fragment: string): { exactCase: boolean } | null {
  if (document.getElementById(fragment)) return { exactCase: true };
  if (document.querySelector(`a[name="${escapeAttrSelectorValue(fragment)}"]`)) return { exactCase: true };
  const lowerFragment = fragment.toLowerCase();
  // Array.from: linkedom's NodeList does not type-check as iterable here.
  for (const el of Array.from(document.querySelectorAll('[id]'))) {
    const id = el.getAttribute('id');
    if (id && id.toLowerCase() === lowerFragment) return { exactCase: false };
  }
  for (const a of Array.from(document.querySelectorAll('a[name]'))) {
    const name = a.getAttribute('name');
    if (name && name.toLowerCase() === lowerFragment) return { exactCase: false };
  }
  // linkedom does not lowercase attribute NAMES, so `<h2 ID="x">` or `<a NAME="x">` misses every
  // selector above. Last resort because it walks every element.
  for (const el of Array.from(document.querySelectorAll('*'))) {
    for (const attrName of el.getAttributeNames()) {
      const lowerAttrName = attrName.toLowerCase();
      const isIdAttr = lowerAttrName === 'id';
      const isAnchorNameAttr = lowerAttrName === 'name' && el.tagName?.toLowerCase() === 'a';
      if (!isIdAttr && !isAnchorNameAttr) continue;
      const value = el.getAttribute(attrName);
      if (!value) continue;
      if (value === fragment) return { exactCase: true };
      if (value.toLowerCase() === lowerFragment) return { exactCase: false };
    }
  }
  return null;
}

/** Decides found / dropped / absent from findAnchor's result and the extracted markdown.
 *  Matches anchor hrefs, not heading text: VitePress puts `[​](#slug)` inside the heading.
 *  `bodyTruncated`: "no such anchor" must not be claimed about bytes never read. */
function classifyFragment(
  anchor: { exactCase: boolean } | null,
  markdown: string,
  fragment: string,
  bodyTruncated: boolean,
):
  | { kind: 'found'; section: string; exactCase: boolean }
  | { kind: 'dropped'; exactCase: boolean }
  | { kind: 'absent'; bodyTruncated: boolean } {
  if (anchor === null) return { kind: 'absent', bodyTruncated };
  // Renderers lowercase slugs, so this half compares lowercase.
  const frag = fragment.toLowerCase();
  const lines = markdown.split('\n');
  const start = lines.findIndex(
    (l) => /^#{1,6} /.test(l) && (l.toLowerCase().includes(`(#${frag})`) || slugify(l) === frag),
  );
  if (start === -1) return { kind: 'dropped', exactCase: anchor.exactCase };
  const level = (lines[start].match(/^#+/) ?? ['#'])[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6}) /);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return { kind: 'found', section: lines.slice(start, end).join('\n').trim(), exactCase: anchor.exactCase };
}

/** Parses and resolves in one call, for tests. execute() reuses its one document instead. */
export function resolveFragment(
  rawHtml: string,
  markdown: string,
  fragment: string,
  bodyTruncated = false,
):
  | { kind: 'found'; section: string; exactCase: boolean }
  | { kind: 'dropped'; exactCase: boolean }
  | { kind: 'absent'; bodyTruncated: boolean } {
  const { document } = parseHTML(rawHtml);
  return classifyFragment(findAnchor(document, fragment), markdown, fragment, bodyTruncated);
}

/** Heading text → slug, with any trailing anchor link removed first. */
function slugify(heading: string): string {
  return heading
    .replace(/^#+\s*/, '')
    .replace(/\[.*?\]\(#.*?\)\s*$/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Readability + turndown on an already-parsed document, which it MUTATES. */
function htmlToMarkdown(document: Document, rawHtml: string): { title: string | null; markdown: string } {
  // linkedom satisfies Readability's DOM contract but not its types.
  const article = new (loadReadability())(document as unknown as Document).parse();
  const turndown = new (loadTurndown())({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  if (article?.content) return { title: article.title ?? null, markdown: turndown.turndown(article.content) };
  // No article (dashboard, index page): fall back to the body. The try is load-bearing:
  // after a parse empties the document, linkedom's `body` getter THROWS, so `?.` is not enough.
  let body = rawHtml;
  try {
    body = document.body?.innerHTML ?? rawHtml;
  } catch {
    /* document was emptied by the parse — rawHtml is the honest source left. */
  }
  let title: string | null = null;
  try {
    title = document.title || null;
  } catch {
    /* same reason as above; a missing title is not worth failing the fetch. */
  }
  return { title, markdown: turndown.turndown(body) };
}

export const WebFetchTool = defineTool<z.infer<typeof inputSchema>>({
  name: 'WebFetch',
  untrusted: 'WebFetch',
  description:
    'Fetch a web page and return its main content as Markdown. Only public http/https URLs — private and local addresses are blocked. Large pages are truncated.',
  // Compact form for small local models (simplified presentation).
  shortDescription: 'Fetch a public web page (http/https) and return its main content as Markdown.',
  inputSchema,
  // Copied by hand into each `bounds.moreHint` below: those literals cannot reference
  // WebFetchTool while it is still being built.
  moreHint: 'fetch a more specific URL, or a narrower section of the page',
  // The person is asked about a WEBSITE: a remembered "Always allow" stores the site key, not
  // one page's address. An unreadable address can only ever match itself.
  permissionSubject: (args) => siteKeyFor(args.url) ?? args.url,
  async execute(args, ctx) {
    let res: Response, finalUrl: string;
    try {
      ({ res, finalUrl } = await guardedFetch(args.url, {
        signal: ctx.signal,
        // The person approved the first address's site. A redirect to a DIFFERENT website must be
        // asked about too: stop, name it, and the next WebFetch of it goes through the question.
        allowHost: (_h, hop, hopUrl): HostDecision => {
          if (hop === 0) return { ok: true };
          const asked = siteKeyFor(args.url);
          const now = siteKeyFor(hopUrl.toString());
          return !asked || now === asked ? { ok: true }
            : { ok: false, message: `${asked} redirected to a different website (${now}). Fetch ${hopUrl.toString()} directly if you want to visit it; the person is asked about each new website.` };
        },
        ...testHooks,
      }));
    } catch (err) {
      if (err instanceof NetGuardError) return { text: `WebFetch blocked: ${err.message}`, isError: true };
      throw err; // defineTool's catch turns it into an actionable error result
    }
    if (!res.ok) {
      return { text: `WebFetch failed: ${finalUrl} answered HTTP ${res.status}${res.statusText ? ` (${res.statusText})` : ''}.`, isError: true };
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    let isHtml = contentType.startsWith('text/html') || contentType.startsWith('application/xhtml');
    const isText = TEXT_TYPES.test(contentType);
    // Some servers omit content-type: sniff the body below. A declared non-text type is refused
    // before downloading.
    const noContentType = contentType.trim() === '';
    if (!isHtml && !isText && !noContentType) {
      return { text: `WebFetch can only read HTML and text content; ${finalUrl} is ${contentType || 'an unknown binary type'}.`, isError: true };
    }
    // readBodyCapped always decodes UTF-8, so shift_jis / latin-1 pages garble.
    const { text: raw, truncated } = await readBodyCapped(res, MAX_BODY_BYTES);
    // No content-type: accept only a body that starts like HTML.
    if (noContentType) {
      if (/^\s*<(?:!doctype\s+html\b|html\b)/i.test(raw)) {
        isHtml = true;
      } else {
        return { text: `WebFetch can only read HTML and text content; ${finalUrl} is ${contentType || 'an unknown binary type'}.`, isError: true };
      }
    }
    const header = `Source: ${finalUrl}`;
    if (!isHtml) {
      return {
        text: `${header}\n\n${raw}`,
        // `total` is null: how much lay past the 5MB cap is unknown. `shown` is raw.length in chars,
        // the unit the 30,000-char pipeline cap also uses (both bounds render on one line).
        bounds: truncated
          ? { shown: raw.length, total: null, unit: 'chars' as const, moreHint: 'fetch a more specific URL, or a narrower section of the page' }
          : undefined,
      };
    }
    // Used by the too-complex fallback and the normal path.
    const hash = (() => { try { return new URL(finalUrl).hash.replace(/^#/, ''); } catch { return ''; } })();
    // Guard stage 1 (breadth), before any parse. Degrades to tag-stripped text, not an error.
    if (tagCountTooHigh(raw)) {
      return tooComplexResult(header, hash, raw, truncated);
    }
    // The one parse: depth check, then fragment lookup, then Readability (which mutates it).
    const { document } = parseHTML(raw);
    // Guard stage 2 (depth), before Readability.
    if (domTooDeep(document)) {
      return tooComplexResult(header, hash, raw, truncated);
    }
    const anchorMatch = hash ? findAnchor(document, hash) : null;
    const { title, markdown } = htmlToMarkdown(document, raw);
    // Shared by the density check and jsNote.
    const strippedRaw = stripToText(raw);
    const jsRendered = jsRenderDensity(raw, strippedRaw);
    // `markdown`, not `body`: a #fragment slice is short on purpose.
    const trimmedMarkdown = markdown.trim();
    const extractedIsThin = trimmedMarkdown.length < MIN_EXTRACTED_CHARS;
    const pageHadSubstantialText = strippedRaw.length >= SUBSTANTIAL_PAGE_CHARS;
    // State what was observed, never guess what is missing. When nothing came back, say so and
    // name a next step.
    const jsNote = jsRendered
      ? `\n\n[This page is a JavaScript-rendered app${extractedIsThin ? ', and extraction found no readable content at all' : ''}. The server sent ${formatBytes(strippedRaw.length)} of text; content that loads in a browser is not included. ${
          extractedIsThin
            ? 'This tool cannot run that JavaScript, so there is nothing more to extract from this URL — try WebSearch for this topic, or look for an API endpoint or a server-rendered mirror of the page.'
            : 'If a section you expected is absent, it is likely rendered client-side.'
        }]`
      : '';
    // Thin extraction the JS heuristic did not explain.
    const emptyExtractionNote = jsRendered || !extractedIsThin
      ? ''
      : pageHadSubstantialText
        // Real text existed but was not extracted and nothing explains it: say "unclear".
        ? `\n\n[Extraction returned almost no content (${trimmedMarkdown.length} characters), even though the page's raw HTML carried about ${formatBytes(strippedRaw.length, { kbDecimals: 0 })} of text overall. It isn't clear why — this page doesn't show the signs of client-rendered content this tool checks for, so don't assume that's the cause. Try WebSearch for this topic, or refetch with a specific #section if the page has one.]`
        // The raw page is small too.
        : `\n\n[This page's extracted content is short (${trimmedMarkdown.length} characters), and the page's raw HTML did not contain much more text either (${strippedRaw.length} characters total) — this looks like a genuinely short or mostly-empty page, not a fetch problem.]`;
    // A #fragment asks about ONE section: answer it, and say when we cannot.
    let fragmentNote = '';
    let body = markdown;
    if (hash) {
      const f = classifyFragment(anchorMatch, markdown, hash, truncated);
      if (f.kind === 'found') {
        body = f.section;
        const caseNote = f.exactCase ? '' : ' (matched case-insensitively — the served id differs in case from the fragment)';
        fragmentNote = `\n\n[Showing the "#${hash}" section only${caseNote}. Refetch without the fragment for the whole page.]`;
      } else if (f.kind === 'dropped') {
        const caseNote = f.exactCase ? '' : ' (case-insensitive match)';
        fragmentNote = `\n\n[The page has an anchor named "#${hash}"${caseNote}, but article extraction did not keep that section. The full text above is what was extracted.]`;
      } else {
        // On a truncated body, "no such anchor" may only cover what was examined.
        fragmentNote = f.bodyTruncated
          ? `\n\n[No anchor named "#${hash}" was found in the portion of this page that was fetched. The body was truncated at 5MB, so a later part of the page may still contain it.]`
          : `\n\n[The HTML served for this URL contains no anchor named "#${hash}".]`;
      }
    }
    const resultText = `${header}${title ? `\nTitle: ${title}` : ''}\n\n${body}${fragmentNote}${jsNote}${emptyExtractionNote}`;
    // `shown` counts the extracted markdown, not the fetched bytes: claiming 5MB shown would tell
    // the model it saw content it never got. `total` is unknown; bodyCapNote states the 5MB cap.
    const bodyCapNote = truncated
      ? '\n\n[The response body itself was cut off at the 5MB fetch cap before extraction ran — the live page may be larger than what was extracted.]'
      : '';
    return {
      text: `${resultText}${bodyCapNote}`,
      bounds: truncated
        ? { shown: resultText.length, total: null, unit: 'chars' as const, moreHint: 'fetch a more specific URL, or a narrower section of the page' }
        : undefined,
    };
  },
});
