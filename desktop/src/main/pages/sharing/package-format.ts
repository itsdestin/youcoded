// The shared-page package: build, parse and validate (pages sharing task 3, design section 2).
//
// One file, gzip of one UTF-8 JSON document, the same bytes whatever carries it (a gist, a registry
// folder, a saved file). Deliberately not zip: no entry paths, symlinks or nested archives to validate.
// WHY pure (no electron, no fs): one code path validates every carrier, and the CI twin
// (wecoded-marketplace/scripts/pages/validate-package.mjs) is tested against the same fixtures
// (tests/fixtures/pages-sharing/package-cases.json). One difference by design: only this app-side
// validator runs the real connection parser, because CI cannot import app code.
import { gunzipSync, gzipSync } from 'node:zlib';
import { contentId, isDotPath, pathProblem } from '../../content-id';
import { parseConnections } from '../page-connections';
import { PAGE_SESSION_HIDDEN_CHARS } from '../../../shared/pages-types';

export const LIMITS = {
  maxFiles: 200,
  maxInflatedJson: 28 * 1024 * 1024, // 20 MB of bytes is about 27 MB as base64
  maxDecodedTotal: 20 * 1024 * 1024,
  maxPageHtml: 5 * 1024 * 1024,
  maxStarterData: 1024 * 1024,
  maxStarterDepth: 20,
  /** Containers in the whole package JSON, and in page.json. Real packages hold a few hundred. */
  maxJsonNodes: 2_000_000,
  maxPageJsonNodes: 200_000,
  maxName: 80,
  maxDescription: 500,
} as const;
export const PROGRAM_EXTENSIONS = ['.mjs', '.js', '.cjs', '.py', '.sh'] as const;
const SUPPORTED_FORMAT_VERSION = 1;
const RESERVED_WORDS = ['youcoded', 'wecoded', 'official'];
export const ID_RE = /^[a-z0-9][a-z0-9-]{0,56}-[a-z0-9]{6}$/;

export type PackageErrorCode =
  | 'BAD_FORMAT' | 'NEEDS_NEWER_APP' | 'BAD_ID' | 'TOO_MANY_FILES' | 'BAD_PATH' | 'CASE_TWIN' | 'BAD_FILE'
  | 'SIZE_MISMATCH' | 'TOO_BIG' | 'HTML_TOO_BIG' | 'BAD_FILE_SET' | 'PROGRAM_FILES' | 'PROGRAM_TYPE'
  | 'STARTER_DEEP' | 'STARTER_TOO_BIG' | 'CONTENT_ID_MISMATCH' | 'CONNECTIONS_LOST';

export class PackageError extends Error {
  constructor(readonly code: PackageErrorCode, message: string) { super(message); this.name = 'PackageError'; }
}
const fail = (code: PackageErrorCode, msg: string): never => { throw new PackageError(code, msg); };

export interface PackageFile { path: string; bytes: Buffer }
export interface PackageDoc {
  format: 'youcoded-page'; formatVersion: 1; id: string; name: string; description?: string; version: number;
  contentId: string; minApp?: string;
  basedOn?: { id: string; version: number; contentId: string };
  files: { path: string; size: number; encoding: 'utf8' | 'base64'; data: string }[];
  starterData?: unknown; createdAt?: string;
}
export interface ValidatedPackage { pkg: PackageDoc; files: PackageFile[]; contentId: string; pageJson: Record<string, unknown> }

/**
 * A path that is also a folder of another path (a.js and a.js/b.js), compared case-insensitively. Such a set passes
 * every other rule yet can never be written to disk, so a listing nobody can install would reach the marketplace
 * (review 1, finding 11). Returns the offending file path, or null.
 */
export function pathCollision(paths: readonly string[]): string | null {
  const files = new Set<string>(); const dirs = new Set<string>();
  for (const p of paths) {
    const lower = p.toLowerCase();
    if (dirs.has(lower)) return p;
    const parts = lower.split('/');
    for (let i = 1; i < parts.length; i++) { const anc = parts.slice(0, i).join('/'); if (files.has(anc)) return p; dirs.add(anc); }
    files.add(lower);
  }
  return null;
}

/** Highest nesting of [ and { in JSON text, ignoring brackets inside strings. Runs BEFORE JSON.parse. */
export function jsonDepth(text: string): number { return jsonShape(text).depth; }

/**
 * Depth AND number of containers ([ and {) in JSON text, one pass, before JSON.parse.
 * WHY the count (review 1, finding 14): depth alone let 27 MB of "[]," through, which cost 0.9 s and 640 MB to parse.
 * Stops counting past `maxNodes` so a hostile text is refused without walking all of it.
 */
export function jsonShape(text: string, maxNodes = Infinity): { depth: number; nodes: number } {
  let depth = 0, max = 0, nodes = 0, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') { if (++depth > max) max = depth; if (++nodes > maxNodes) return { depth: max, nodes }; }
    else if (c === '}' || c === ']') depth--;
  }
  return { depth: max, nodes };
}

const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])])) : v;

/** page.json as it travels: keys sorted, `updatedAt` removed.
 *  WHY: readManifest folds sync conflict copies by an `updatedAt` stamp, so that field can move
 *  without any real change; leaving it in would bump the version on every save. */
export function canonicalPageJson(obj: Record<string, unknown>): string {
  const { updatedAt: _drop, ...rest } = obj;
  return JSON.stringify(sortKeys(rest), null, 2) + '\n';
}

const semver = (v: string) => String(v).split('.').map((n) => parseInt(n, 10) || 0);
function appAtLeast(appVersion: string, minApp: string): boolean {
  const a = semver(appVersion), m = semver(minApp);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (m[i] || 0)) return (a[i] || 0) > (m[i] || 0);
  return true;
}

function decodeFile(f: PackageDoc['files'][number], state: { total: number }): Buffer {
  if (f.encoding !== 'utf8' && f.encoding !== 'base64') fail('BAD_FILE', `file ${f.path}: unknown encoding`);
  if (!Number.isInteger(f.size) || f.size < 0) fail('SIZE_MISMATCH', `file ${f.path}: bad size`);
  // WHY check the declared size first: refuse before allocating a huge buffer.
  if (state.total + f.size > LIMITS.maxDecodedTotal) fail('TOO_BIG', 'package is larger than 20 MB');
  if (typeof f.data !== 'string') fail('BAD_FILE', `file ${f.path}: no data`);
  const bytes = f.encoding === 'utf8' ? Buffer.from(f.data, 'utf8') : Buffer.from(f.data, 'base64');
  if (f.encoding === 'base64' && bytes.toString('base64') !== f.data) fail('BAD_FILE', `file ${f.path}: not canonical base64`);
  if (bytes.length !== f.size) fail('SIZE_MISMATCH', `file ${f.path}: size says ${f.size}, data is ${bytes.length}`);
  state.total += bytes.length;
  if (state.total > LIMITS.maxDecodedTotal) fail('TOO_BIG', 'package is larger than 20 MB');
  return bytes;
}

/** Validate a package's gzip bytes; throws PackageError or returns the decoded files. */
/** True when any string, or key, anywhere inside the value holds a hidden or text-direction character. Iterative, so a deep value cannot overflow the stack
 *  (the shape was already capped by jsonShape before this runs). */
function hasHiddenText(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === 'string') { if (PAGE_SESSION_HIDDEN_CHARS.test(v)) return true; }
    else if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (PAGE_SESSION_HIDDEN_CHARS.test(k)) return true; stack.push(x); }
  }
  return false;
}

export function parsePackage(gz: Uint8Array, opts: { appVersion?: string } = {}): ValidatedPackage {
  let text = '';
  try {
    // WHY maxOutputLength: counts while inflating, so a gzip bomb stops at the cap, not in memory.
    text = gunzipSync(Buffer.from(gz), { maxOutputLength: LIMITS.maxInflatedJson + 1 }).toString('utf8');
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') fail('TOO_BIG', 'package inflates past the allowed size');
    fail('BAD_FORMAT', 'not a gzip file');
  }
  if (Buffer.byteLength(text) > LIMITS.maxInflatedJson) fail('TOO_BIG', 'package inflates past the allowed size');
  // starterData is the only free-form part: its depth is capped on the raw text before any object exists.
  const shape = jsonShape(text, LIMITS.maxJsonNodes);
  if (shape.depth > LIMITS.maxStarterDepth + 1) fail('STARTER_DEEP', 'starter data nests too deeply');
  if (shape.nodes > LIMITS.maxJsonNodes) fail('TOO_BIG', 'package holds too many nested values');
  let pkg: PackageDoc;
  try { pkg = JSON.parse(text) as PackageDoc; } catch { return fail('BAD_FORMAT', 'not JSON'); }
  if (!pkg || typeof pkg !== 'object' || pkg.format !== 'youcoded-page') fail('BAD_FORMAT', 'not a youcoded page');
  if (pkg.formatVersion !== SUPPORTED_FORMAT_VERSION) fail('BAD_FORMAT', 'unknown format version');
  // WHY a bad minApp is refused (review 1, finding 22): appAtLeast read an unparsable one as 0.0.0 and let it through.
  if (pkg.minApp !== undefined && (typeof pkg.minApp !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(pkg.minApp))) fail('BAD_FORMAT', 'minApp is not a version');
  if (opts.appVersion !== undefined && typeof pkg.minApp === 'string' && !appAtLeast(opts.appVersion, pkg.minApp)) fail('NEEDS_NEWER_APP', `needs app ${pkg.minApp}`);
  if (typeof pkg.id !== 'string' || !ID_RE.test(pkg.id)) fail('BAD_ID', 'id is not a lowercase slug ending in 6 random characters');
  if (typeof pkg.name !== 'string' || !pkg.name.trim()) fail('BAD_FORMAT', 'no name');
  // WHY hidden characters are refused in everything a stranger's text is drawn from (review 3, finding 10): a right-to-left override reorders the
  // words next to a name in popups and listings, and a name of zero-width spaces draws as nothing. The marketplace twin keeps the same rule and the
  // same character set (a test compares them). The cost: a name with an emoji joined by a zero-width joiner is refused too, as in page chats.
  if (PAGE_SESSION_HIDDEN_CHARS.test(pkg.name)) fail('BAD_FORMAT', 'name holds hidden or text-direction characters');
  if (typeof pkg.description === 'string' && PAGE_SESSION_HIDDEN_CHARS.test(pkg.description)) fail('BAD_FORMAT', 'description holds hidden or text-direction characters');
  // WHY the caps (review 1, finding 18): name and description flow to the record, the popup and the assistant.
  if (pkg.name.length > LIMITS.maxName) fail('BAD_FORMAT', 'name is too long');
  if (pkg.description !== undefined && (typeof pkg.description !== 'string' || pkg.description.length > LIMITS.maxDescription)) fail('BAD_FORMAT', 'description is too long');
  if (!Number.isInteger(pkg.version) || pkg.version < 1) fail('BAD_FORMAT', 'bad version');
  if (!Array.isArray(pkg.files)) fail('BAD_FORMAT', 'no files');
  // WHY before decoding anything: a million tiny entries must not allocate a million buffers.
  if (pkg.files.length > LIMITS.maxFiles) fail('TOO_MANY_FILES', 'more than 200 files');

  const seen = new Set<string>();
  const state = { total: 0 };
  const files: PackageFile[] = [];
  for (const f of pkg.files) {
    if (!f || typeof f !== 'object') fail('BAD_FILE', 'bad file entry');
    const bad = pathProblem(f.path);
    if (bad) fail('BAD_PATH', `${bad}: ${JSON.stringify(f.path)}`);
    if (PAGE_SESSION_HIDDEN_CHARS.test(f.path)) fail('BAD_PATH', `hidden characters in a file name: ${JSON.stringify(f.path)}`);
    if (isDotPath(f.path)) fail('BAD_PATH', `dot-file: ${f.path}`);
    const lower = f.path.toLowerCase();
    if (seen.has(lower)) fail('CASE_TWIN', `two paths equal ignoring case: ${f.path}`);
    seen.add(lower);
    files.push({ path: f.path, bytes: decodeFile(f, state) });
  }
  const clash = pathCollision(files.map((f) => f.path));
  if (clash) fail('BAD_PATH', `a path is also a folder of another file: ${clash}`);
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  if (!byPath.has('page.html')) fail('BAD_FILE_SET', 'no page.html');
  if (!byPath.has('page.json')) fail('BAD_FILE_SET', 'no page.json');
  if (byPath.get('page.html')!.length > LIMITS.maxPageHtml) fail('HTML_TOO_BIG', 'page.html over 5 MB');

  // WHY page.json gets the same pre-scan (review 1, finding 14): it travels as a string inside the package, so the
  // package-level scan never saw its structure.
  const pageJsonText = byPath.get('page.json')!.toString('utf8');
  const pageShape = jsonShape(pageJsonText, LIMITS.maxPageJsonNodes);
  if (pageShape.depth > LIMITS.maxStarterDepth + 1 || pageShape.nodes > LIMITS.maxPageJsonNodes) fail('BAD_FORMAT', 'page.json is nested too deeply or holds too many values');
  let pageJson: Record<string, unknown>;
  try { pageJson = JSON.parse(pageJsonText); } catch { return fail('BAD_FORMAT', 'page.json is not JSON'); }
  if (!pageJson || typeof pageJson !== 'object' || Array.isArray(pageJson)) fail('BAD_FORMAT', 'page.json is not an object');
  if ('updatedAt' in pageJson) fail('BAD_FORMAT', 'page.json carries updatedAt (not canonical)');
  // WHY every string in page.json, not a list of fields: the page's name and the connection sentences are all drawn from it, and a new field would otherwise be a gap.
  if (hasHiddenText(pageJson)) fail('BAD_FORMAT', 'page.json holds hidden or text-direction characters');

  const programFiles = pageJson.programFiles === undefined ? [] : pageJson.programFiles;
  if (!Array.isArray(programFiles) || programFiles.some((p) => typeof p !== 'string')) fail('PROGRAM_FILES', 'programFiles must be a list of paths');
  for (const p of programFiles as string[]) {
    if (!byPath.has(p)) fail('PROGRAM_FILES', `programFiles names a missing file: ${p}`);
    if (!PROGRAM_EXTENSIONS.some((e) => p.endsWith(e))) fail('PROGRAM_TYPE', `the app cannot run ${p}`);
  }
  // WHY exact set: nothing beyond page.html / page.json / page.md and the declared programs may travel.
  const allowed = new Set(['page.html', 'page.json', 'page.md', ...(programFiles as string[])]);
  for (const f of files) if (!allowed.has(f.path)) fail('BAD_FILE_SET', `file not allowed in a package: ${f.path}`);

  const connections = pageJson.connections === undefined ? [] : pageJson.connections;
  if (!Array.isArray(connections)) fail('BAD_FORMAT', 'connections must be a list');
  for (const c of connections as Array<Record<string, unknown>>) {
    if (!c || typeof c !== 'object' || typeof c.kind !== 'string') fail('BAD_FORMAT', 'a connection has no kind');
    if (c.kind === 'program' && !(programFiles as string[]).includes(c.file as string)) fail('PROGRAM_FILES', 'a program connection names a file that is not in programFiles');
  }
  // WHY: a page that silently loses connection lines is not what the sharer approved (design 2.6).
  if (parseConnections(connections).length < (connections as unknown[]).length) fail('CONNECTIONS_LOST', 'a connection line is not valid and would be dropped');

  if (pkg.starterData !== undefined && Buffer.byteLength(JSON.stringify(pkg.starterData)) > LIMITS.maxStarterData) fail('STARTER_TOO_BIG', 'starter data over 1 MB');

  const computed = contentId(files);
  if (pkg.contentId !== computed) fail('CONTENT_ID_MISMATCH', 'declared contentId differs from the files');
  return { pkg, files, contentId: computed, pageJson };
}

/** Lower-case, NFKC, letters and digits only: spaced-out and fullwidth lookalikes collapse. */
const foldName = (s: string) => String(s).normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Reserved or lookalike id/name (design T8). A reason, or null. */
export function reservedProblem(pkg: { id: string; name: string }): string | null {
  const slug = pkg.id.replace(/-[a-z0-9]{6}$/, '');
  for (const w of RESERVED_WORDS) {
    if (foldName(slug).startsWith(w)) return `id starts with the reserved word "${w}"`;
    if (foldName(pkg.name).startsWith(w)) return `name starts with the reserved word "${w}"`;
  }
  return null;
}

export interface BuildInput {
  id: string; name: string; description?: string; version: number; minApp?: string;
  basedOn?: PackageDoc['basedOn'];
  /** The files that travel. page.json is passed as an object and written canonically. */
  pageHtml: string | Buffer; pageJson: Record<string, unknown>; pageMd?: string | Buffer;
  /** Program entry and helper files, by path (must equal pageJson.programFiles). */
  programs?: Record<string, string | Buffer>;
  starterData?: unknown;
  createdAt?: string;
}

/** Build the package bytes. Reads nothing from disk: the caller hands over exactly the allow-listed files. */
export function buildPackage(input: BuildInput): { bytes: Buffer; contentId: string; files: PackageFile[]; pkg: PackageDoc } {
  const files: PackageFile[] = [
    { path: 'page.html', bytes: Buffer.from(input.pageHtml) },
    { path: 'page.json', bytes: Buffer.from(canonicalPageJson(input.pageJson), 'utf8') },
  ];
  if (input.pageMd !== undefined) files.push({ path: 'page.md', bytes: Buffer.from(input.pageMd) });
  for (const [p, b] of Object.entries(input.programs ?? {})) files.push({ path: p, bytes: Buffer.from(b) });
  const id = contentId(files);
  const pkg: PackageDoc = {
    format: 'youcoded-page', formatVersion: 1, id: input.id, name: input.name, description: input.description ?? '',
    version: input.version, contentId: id, minApp: input.minApp ?? '1.0.0',
    ...(input.basedOn ? { basedOn: input.basedOn } : {}),
    files: files.map((f) => {
      // WHY utf8 only when it round-trips: a program or page with odd bytes must keep them exactly.
      const asText = f.bytes.toString('utf8');
      const textOk = Buffer.from(asText, 'utf8').equals(f.bytes);
      return { path: f.path, size: f.bytes.length, encoding: textOk ? 'utf8' as const : 'base64' as const, data: textOk ? asText : f.bytes.toString('base64') };
    }),
    ...(input.starterData !== undefined ? { starterData: input.starterData } : {}),
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  const bytes = gzipSync(Buffer.from(JSON.stringify(pkg), 'utf8'));
  // WHY validate our own output: a package we cannot read back must never be handed to anyone.
  parsePackage(bytes);
  return { bytes, contentId: id, files, pkg };
}

/** What a registry listing's meta.json must say for this package (CI re-derives the same). */
export function deriveMeta(result: ValidatedPackage, owner: string) {
  const { pkg, pageJson } = result;
  const kinds = new Set(((Array.isArray(pageJson.connections) ? pageJson.connections : []) as Array<{ kind: string }>).map((c) => c.kind));
  return {
    id: pkg.id, name: pkg.name, description: pkg.description ?? '', version: pkg.version,
    contentId: result.contentId, minApp: pkg.minApp ?? '1.0.0', owner, abilities: [...kinds].sort(),
    ...(pkg.basedOn ? { basedOn: pkg.basedOn } : {}),
  };
}
