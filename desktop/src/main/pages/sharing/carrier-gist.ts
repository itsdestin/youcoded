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
import { GITHUB_AUTH_ERROR_CODE, type GithubClient } from '../../github-client';

export const CHUNK_BYTES = 8 * 1024 * 1024;
const GIST_FILE_RE = /^package\.(\d{3})$/;
const RAW_HOST = 'gist.githubusercontent.com';

export type GistErrorCode =
  | 'NO_GITHUB' | 'PUBLISH_FAILED' | 'RATE_LIMITED' | 'LINK_GONE' | 'LINK_OFFLINE' | 'LINK_BAD' | 'REVISION_CHANGED';
export class GistError extends Error {
  constructor(readonly code: GistErrorCode, message: string) { super(message); this.name = 'GistError'; }
}

export interface GistDeps {
  client: Pick<GithubClient, 'api'>;
  /** Plain GET of a raw file; the carrier checks the host before calling it. */
  fetchRaw: (url: string) => Promise<{ status: number; text: string }>;
}

/** Map anything the client can throw to a code, without ever echoing its message. */
function mapThrown(e: unknown): GistError {
  if ((e as { syncErrorCode?: string } | null)?.syncErrorCode === GITHUB_AUTH_ERROR_CODE) return new GistError('NO_GITHUB', 'GitHub is not connected, or its sign-in expired.');
  return new GistError('LINK_OFFLINE', 'GitHub could not be reached.');
}
function mapStatus(status: number, json: any, what: string): GistError {
  if (status === 404 || status === 410) return new GistError('LINK_GONE', 'This page is no longer shared.');
  if (status === 403 && /rate limit/i.test(String(json?.message ?? ''))) return new GistError('RATE_LIMITED', 'GitHub is limiting requests right now.');
  if (status === 401) return new GistError('NO_GITHUB', 'GitHub is not connected, or its sign-in expired.');
  return new GistError('PUBLISH_FAILED', `GitHub refused ${what} (status ${status}).`);
}

async function call(deps: GistDeps, method: string, path: string, body?: object, opts?: { anonymous?: boolean }) {
  try { return await deps.client.api(method, path, body, opts); } catch (e) { throw mapThrown(e); }
}

export function chunkPackage(bytes: Uint8Array): Array<{ name: string; content: string }> {
  const b64 = Buffer.from(bytes).toString('base64');
  const out: Array<{ name: string; content: string }> = [];
  for (let i = 0, n = 0; i < b64.length || n === 0; i += CHUNK_BYTES, n++) {
    out.push({ name: `package.${String(n).padStart(3, '0')}`, content: b64.slice(i, i + CHUNK_BYTES) });
  }
  return out;
}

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
}): Promise<PublishedGist> {
  const chunks = chunkPackage(input.bytes);
  const description = `YouCoded page: ${input.name}`.slice(0, 200);
  if (input.existing) {
    const { gistId, owner } = input.existing;
    const url = `https://gist.github.com/${owner}/${gistId}`;
    if (input.existing.lastContentId === input.contentId) return { gistId, url, owner, updated: false };
    for (const c of chunks) {
      const r = await call(deps, 'PATCH', `/gists/${gistId}`, { description, files: { [c.name]: { content: c.content } } });
      if (r.status < 200 || r.status >= 300) throw mapStatus(r.status, r.json, 'the update');
    }
    // Remove chunks the new package no longer has. Needs the current file list.
    const cur = await call(deps, 'GET', `/gists/${gistId}`);
    if (cur.status >= 200 && cur.status < 300) {
      const keep = new Set(chunks.map((c) => c.name));
      const stale = Object.keys(cur.json?.files ?? {}).filter((n) => GIST_FILE_RE.test(n) && !keep.has(n));
      if (stale.length) {
        const files: Record<string, null> = {};
        for (const n of stale) files[n] = null;
        const d = await call(deps, 'PATCH', `/gists/${gistId}`, { files });
        if (d.status < 200 || d.status >= 300) throw mapStatus(d.status, d.json, 'the update');
      }
    }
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

/**
 * Read a package back, anonymously (the recipient needs no account). All chunks come from ONE revision: the
 * gist is read, every chunk fetched through its raw_url (which embeds the commit), then the gist is read again;
 * a different revision means the sharer updated mid-read, which is "Try again", never "damaged".
 */
export async function readGistPackage(deps: GistDeps, gistId: string): Promise<{ bytes: Buffer; revision: string; owner: string }> {
  if (!/^[0-9a-f]{20,40}$/.test(gistId)) throw new GistError('LINK_BAD', 'That is not a gist id.');
  const first = await call(deps, 'GET', `/gists/${gistId}`, undefined, { anonymous: true });
  if (first.status !== 200) throw mapStatus(first.status, first.json, 'the link');
  const revision = String(first.json?.history?.[0]?.version ?? '');
  const names = Object.keys(first.json?.files ?? {}).filter((n) => GIST_FILE_RE.test(n)).sort();
  if (names.length === 0 || names.some((n, i) => n !== `package.${String(i).padStart(3, '0')}`)) throw new GistError('LINK_BAD', 'This link does not hold a page.');
  let b64 = '';
  for (const n of names) {
    const f = first.json.files[n];
    let url: URL;
    try { url = new URL(String(f.raw_url)); } catch { throw new GistError('LINK_BAD', 'This link does not hold a page.'); }
    // WHY the host check: raw_url comes from a response; only the gist content host may be fetched.
    if (url.protocol !== 'https:' || url.hostname !== RAW_HOST) throw new GistError('LINK_BAD', 'This link does not hold a page.');
    let r: { status: number; text: string };
    try { r = await deps.fetchRaw(url.toString()); } catch { throw new GistError('LINK_OFFLINE', 'GitHub could not be reached.'); }
    if (r.status !== 200) throw mapStatus(r.status, null, 'the link');
    b64 += r.text;
  }
  const again = await call(deps, 'GET', `/gists/${gistId}`, undefined, { anonymous: true });
  if (again.status !== 200) throw mapStatus(again.status, again.json, 'the link');
  if (String(again.json?.history?.[0]?.version ?? '') !== revision) throw new GistError('REVISION_CHANGED', 'The page was just updated. Try again.');
  return { bytes: Buffer.from(b64, 'base64'), revision, owner: String(first.json?.owner?.login ?? '') };
}
