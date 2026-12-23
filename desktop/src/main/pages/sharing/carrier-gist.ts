// "Only people I send it to": a secret gist on the sharer's own GitHub (pages sharing task 6, design 3.3).
//
// A secret gist is unlisted (not in search or the owner's profile), readable by anyone with the URL and
// WITHOUT an account, and updatable by its owner with the same URL, so "updates you publish reach them".
// The package (gzip bytes) travels as base64 text split into files `package.000`, `package.001`, ... of at
// most 8 MiB, because gist files must be text and the API returns only the first 1 MB of a file inline
// (full text needs the file's raw_url, up to 10 MB each). A 20 MB page therefore needs chunks.
//
// WHY every call goes through `client.api`: the GitHub token never leaves github-client.ts. This file never
// sees it, and every error it throws is written here, never copied from a transport error, so no token or
// request detail can reach a message (a test pins it).
import crypto from 'node:crypto';
import { GITHUB_AUTH_ERROR_CODE, type GithubClient } from '../../github-client';

export const CHUNK_BYTES = 8 * 1024 * 1024;
// WHY these two caps (review 1, finding 1): the package may inflate to 28 MB; base64 of that gzip is at most about
// 37 MB = five 8 MiB chunks. A stranger's gist can list up to 300 files of 10 MB each, so the reader refuses BEFORE
// fetching anything when the listing is larger than a real package can be, and again while downloading.
export const MAX_CHUNKS = 5;
const MAX_TOTAL_B64 = 38 * 1024 * 1024;
const MANIFEST_NAME = 'manifest.json';
const MANIFEST_MAX_BYTES = 4096;
// New layout: chunks carry the revision marker in their name, so an update can write a whole new set beside the
// old one and switch readers over with ONE request (the manifest). Old layout (package.NNN) is still readable.
const LEGACY_FILE_RE = /^package\.(\d{3})$/;
const CHUNK_FILE_RE = /^package\.([0-9a-f]{12})\.(\d{3})$/;
const isPackageFile = (n: string) => LEGACY_FILE_RE.test(n) || CHUNK_FILE_RE.test(n);
const RAW_HOST = 'gist.githubusercontent.com';

export type GistErrorCode =
  | 'NO_GITHUB' | 'PUBLISH_FAILED' | 'RATE_LIMITED' | 'LINK_GONE' | 'LINK_OFFLINE' | 'LINK_BAD' | 'REVISION_CHANGED';
export class GistError extends Error {
  constructor(readonly code: GistErrorCode, message: string) { super(message); this.name = 'GistError'; }
}

export interface GistDeps {
  client: Pick<GithubClient, 'api'>;
  /** Plain GET of a raw file; the carrier checks the host before calling it. */
  fetchRaw: (url: string, opts?: { maxBytes?: number }) => Promise<{ status: number; text: string }>;
  /** Reads a gist's listing (`/gists/<id>`) anonymously through a size-capped fetcher. WHY (code review, finding 9d): the client's
   *  own reader has no size limit, and a stranger's gist listing can carry up to 300 files of inline content. Throws
   *  'response too large' past the cap. Absent in tests that fake the client. */
  readListing?: (gistId: string) => Promise<{ status: number; json: any }>;
}

/** Map anything the client can throw to a code, without ever echoing its message. */
function mapThrown(e: unknown): GistError {
  if ((e as { syncErrorCode?: string } | null)?.syncErrorCode === GITHUB_AUTH_ERROR_CODE) return new GistError('NO_GITHUB', 'GitHub is not connected, or its sign-in expired.');
  return new GistError('LINK_OFFLINE', 'GitHub could not be reached.');
}
function mapStatus(status: number, json: any, what: string): GistError {
  if (status === 404 || status === 410) return new GistError('LINK_GONE', 'This page is no longer shared.');
  if (status === 429 || (status === 403 && /rate limit/i.test(String(json?.message ?? '')))) return new GistError('RATE_LIMITED', 'GitHub is limiting requests right now.');
  if (status === 401) return new GistError('NO_GITHUB', 'GitHub is not connected, or its sign-in expired.');
  return new GistError('PUBLISH_FAILED', `GitHub refused ${what} (status ${status}).`);
}

async function call(deps: GistDeps, method: string, path: string, body?: object, opts?: { anonymous?: boolean }) {
  const m = /^\/gists\/([0-9a-f]{20,40})$/.exec(path);
  if (deps.readListing && method === 'GET' && opts?.anonymous && m) {
    try { return await deps.readListing(m[1]); }
    catch (e) { throw /too large/.test(String((e as Error)?.message)) ? new GistError('LINK_BAD', 'This link does not hold a page.') : mapThrown(e); }
  }
  try { return await deps.client.api(method, path, body, opts); } catch (e) { throw mapThrown(e); }
}

/** Short marker naming one published revision: the same content always gets the same marker. */
export const revisionMarker = (contentId: string) => crypto.createHash('sha256').update(contentId).digest('hex').slice(0, 12);

/** `chunkBytes` is only ever lowered by a test, so a multi-chunk package does not need tens of megabytes. */
export function chunkPackage(bytes: Uint8Array, contentId = '', chunkBytes = CHUNK_BYTES): Array<{ name: string; content: string }> {
  const b64 = Buffer.from(bytes).toString('base64');
  const rev = revisionMarker(contentId);
  const out: Array<{ name: string; content: string }> = [];
  for (let i = 0, n = 0; i < b64.length || n === 0; i += chunkBytes, n++) {
    out.push({ name: `package.${rev}.${String(n).padStart(3, '0')}`, content: b64.slice(i, i + chunkBytes) });
  }
  return out;
}

/** The small file that says which chunks make up the current page. Written LAST, so a reader sees either the
 *  whole old page or the whole new one. */
const manifestFile = (contentId: string, chunks: Array<{ name: string }>) =>
  ({ content: JSON.stringify({ v: 1, contentId, chunks: chunks.map((c) => c.name) }) });

export interface PublishedGist { gistId: string; url: string; owner: string; updated: boolean }

/**
 * Publish or update. First time: create with chunk 000, add the other chunks one request each; if ANY step
 * fails the gist is deleted in the same call (nothing half-published, and no link was handed out yet).
 * Update (`existing`): PATCH the same gist so the link people already hold keeps working; same content = no
 * request at all; stale chunks are removed last. A failed update never deletes the gist (it IS the link).
 */
export async function publishGist(deps: GistDeps, input: {
  name: string; bytes: Uint8Array; contentId: string;
  existing?: { gistId: string; lastContentId: string; owner: string };
  /** Test only: a smaller chunk size. */
  chunkBytes?: number;
}): Promise<PublishedGist> {
  const chunks = chunkPackage(input.bytes, input.contentId, input.chunkBytes);
  const description = `YouCoded page: ${input.name}`.slice(0, 200);
  // WHY looked up first: a link the person deleted on GitHub has no gist to update; they get a new link instead of a dead end.
  let cur: Awaited<ReturnType<typeof call>> | null = null;
  if (input.existing) {
    const { gistId, owner } = input.existing;
    const url = `https://gist.github.com/${owner}/${gistId}`;
    if (input.existing.lastContentId === input.contentId) return { gistId, url, owner, updated: false };
    // WHY read the file list first: it tells which old chunks to retire, and a failure here happens before anything
    // has been written, so the gist is untouched.
    cur = await call(deps, 'GET', `/gists/${gistId}`);
    if (cur.status !== 404 && cur.status !== 410 && (cur.status < 200 || cur.status >= 300)) throw mapStatus(cur.status, cur.json, 'the update');
  }
  if (input.existing && cur && cur.status >= 200 && cur.status < 300) {
    const { gistId, owner } = input.existing;
    const url = `https://gist.github.com/${owner}/${gistId}`;
    // WHY new chunks first, then ONE request that swaps the manifest and retires every old chunk (review 1, finding
    // 7): readers follow the manifest, so until that last request they see the complete old page, after it the
    // complete new one. A failure part way leaves only unreferenced extra files, which the next publish removes.
    for (const c of chunks) {
      const r = await call(deps, 'PATCH', `/gists/${gistId}`, { files: { [c.name]: { content: c.content } } });
      if (r.status < 200 || r.status >= 300) throw mapStatus(r.status, r.json, 'the update');
    }
    const keep = new Set(chunks.map((c) => c.name));
    const files: Record<string, { content: string } | null> = { [MANIFEST_NAME]: manifestFile(input.contentId, chunks) };
    for (const n of Object.keys(cur.json?.files ?? {})) if (isPackageFile(n) && !keep.has(n)) files[n] = null;
    const d = await call(deps, 'PATCH', `/gists/${gistId}`, { description, files });
    if (d.status < 200 || d.status >= 300) throw mapStatus(d.status, d.json, 'the update');
    return { gistId, url, owner, updated: true };
  }
  const created = await call(deps, 'POST', '/gists', { public: false, description, files: { [chunks[0].name]: { content: chunks[0].content } } });
  if (created.status !== 201 || !created.json?.id) throw mapStatus(created.status, created.json, 'the new link');
  const gistId = String(created.json.id);
  const owner = String(created.json.owner?.login ?? '');
  try {
    for (const c of chunks.slice(1)) {
      const r = await call(deps, 'PATCH', `/gists/${gistId}`, { files: { [c.name]: { content: c.content } } });
      if (r.status < 200 || r.status >= 300) throw mapStatus(r.status, r.json, 'part of the page');
    }
    // Manifest last: a gist without one is not yet readable, so nobody can read half a page.
    const m = await call(deps, 'PATCH', `/gists/${gistId}`, { files: { [MANIFEST_NAME]: manifestFile(input.contentId, chunks) } });
    if (m.status < 200 || m.status >= 300) throw mapStatus(m.status, m.json, 'part of the page');
  } catch (e) {
    // WHY delete: a gist with only some chunks must not exist; nobody has the link yet.
    await deps.client.api('DELETE', `/gists/${gistId}`).catch(() => {}); // benign: rollback of a half-made gist; the real failure is rethrown right after
    throw e;
  }
  return { gistId, url: `https://gist.github.com/${owner}/${gistId}`, owner, updated: true };
}

/** Delete a gist. Used ONLY as the side effect of publishing publicly (design 3.2 step 4): there is no
 *  in-app way to end sharing. */
export async function deleteGist(deps: GistDeps, gistId: string): Promise<boolean> {
  const r = await call(deps, 'DELETE', `/gists/${gistId}`);
  return r.status === 204 || r.status === 404;
}

type RawFn = (url: string, opts?: { maxBytes?: number }) => Promise<{ status: number; text: string }>;

/** Fetch one file of the gist through its raw_url, host-checked, refusing a body bigger than `maxBytes`. */
async function fetchGistFile(fetchRaw: RawFn, f: any, maxBytes: number): Promise<string> {
  let url: URL;
  try { url = new URL(String(f?.raw_url)); } catch { throw new GistError('LINK_BAD', 'This link does not hold a page.'); }
  // WHY the host check: raw_url comes from a response; only the gist content host may be fetched.
  if (url.protocol !== 'https:' || url.hostname !== RAW_HOST) throw new GistError('LINK_BAD', 'This link does not hold a page.');
  let r: { status: number; text: string };
  try { r = await fetchRaw(url.toString(), { maxBytes }); }
  catch (e) {
    // The fetcher stops reading at the cap and says so; that is a stranger's oversized file, not an offline network.
    if (/too large/i.test(String((e as Error)?.message))) throw new GistError('LINK_BAD', 'This link does not hold a page.');
    throw new GistError('LINK_OFFLINE', 'GitHub could not be reached.');
  }
  if (r.status !== 200) throw mapStatus(r.status, null, 'the link');
  if (r.text.length > maxBytes) throw new GistError('LINK_BAD', 'This link does not hold a page.');
  return r.text;
}

/**
 * Read a package back, anonymously (the recipient needs no account). All chunks come from ONE revision: the
 * gist is read, the manifest (if any) names the chunks, every chunk is fetched through its raw_url (which embeds
 * the commit), then the gist is read again; a different revision means the sharer updated mid-read. That is
 * retried once on its own and only then reported as "Try again", never "damaged".
 * Size is bounded BEFORE and DURING download: at most MAX_CHUNKS files, declared sizes summed against
 * MAX_TOTAL_B64, each body cut off at the chunk cap and the running total at the overall cap.
 */
export async function readGistPackage(deps: GistDeps, gistId: string): Promise<{ bytes: Buffer; revision: string; owner: string; contentId?: string }> {
  if (!/^[0-9a-f]{20,40}$/.test(gistId)) throw new GistError('LINK_BAD', 'That is not a gist id.');
  try { return await readGistOnce(deps, gistId); }
  catch (e) {
    if (e instanceof GistError && e.code === 'REVISION_CHANGED') return readGistOnce(deps, gistId);
    throw e;
  }
}

async function readGistOnce(deps: GistDeps, gistId: string): Promise<{ bytes: Buffer; revision: string; owner: string; contentId?: string }> {
  const bad = () => new GistError('LINK_BAD', 'This link does not hold a page.');
  const first = await call(deps, 'GET', `/gists/${gistId}`, undefined, { anonymous: true });
  if (first.status !== 200) throw mapStatus(first.status, first.json, 'the link');
  const revision = String(first.json?.history?.[0]?.version ?? '');
  const files = first.json?.files && typeof first.json.files === 'object' ? first.json.files as Record<string, any> : {};
  let names: string[];
  let contentId: string | undefined;
  if (files[MANIFEST_NAME]) {
    // WHY the manifest decides: only the files it names are the page, so a half-written update never mixes in.
    const text = await fetchGistFile(deps.fetchRaw, files[MANIFEST_NAME], MANIFEST_MAX_BYTES);
    let m: any;
    try { m = JSON.parse(text); } catch { throw bad(); }
    if (!m || m.v !== 1 || typeof m.contentId !== 'string' || m.contentId.length > 100 || !Array.isArray(m.chunks)) throw bad();
    if (m.chunks.length === 0 || m.chunks.length > MAX_CHUNKS) throw bad();
    names = m.chunks.map(String);
    const rev = CHUNK_FILE_RE.exec(names[0])?.[1];
    if (!rev || names.some((n, i) => n !== `package.${rev}.${String(i).padStart(3, '0')}` || !files[n])) throw bad();
    contentId = m.contentId;
  } else {
    names = Object.keys(files).filter((n) => LEGACY_FILE_RE.test(n)).sort();
    // WHY the count is checked before any fetch: a gist may list 300 files of 10 MB each.
    if (names.length > MAX_CHUNKS) throw bad();
    if (names.length === 0 || names.some((n, i) => n !== `package.${String(i).padStart(3, '0')}`)) throw bad();
  }
  // Declared sizes (from the listing, untrusted) are checked first; the body caps below do not trust them.
  let declared = 0;
  for (const n of names) {
    const sz = files[n]?.size;
    if (typeof sz === 'number') { if (sz > CHUNK_BYTES) throw bad(); declared += sz; }
  }
  if (declared > MAX_TOTAL_B64) throw bad();
  const parts: string[] = [];
  let total = 0;
  for (const n of names) {
    const text = await fetchGistFile(deps.fetchRaw, files[n], CHUNK_BYTES);
    total += text.length;
    if (total > MAX_TOTAL_B64) throw bad();
    parts.push(text);
  }
  const again = await call(deps, 'GET', `/gists/${gistId}`, undefined, { anonymous: true });
  if (again.status !== 200) throw mapStatus(again.status, again.json, 'the link');
  if (String(again.json?.history?.[0]?.version ?? '') !== revision) throw new GistError('REVISION_CHANGED', 'The page was just updated. Try again.');
  return { bytes: Buffer.from(parts.join(''), 'base64'), revision, owner: String(first.json?.owner?.login ?? ''), ...(contentId ? { contentId } : {}) };
}
