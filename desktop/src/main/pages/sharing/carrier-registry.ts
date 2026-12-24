// "Everyone, in the marketplace": a pull request into the marketplace repo's `pages/<id>/` folder
// (pages sharing task 7, design 3.2). Reuses forkPublish (fork, branch, upload, PR) and adds the two
// things a page needs on top: the exact two-file layout, and waiting honestly for the listing.
//
// WHY the app never claims success early: a PR is only a request. The popup may say "In the marketplace"
// only after the PR is merged AND the listing's own meta.json carries the content id we just built. Until
// then the result says "submitted" (and a rejected PR carries CI's own comment). The sharer's private
// link, if any, is removed only after "live" (see `mayRemovePrivateLink`), so a rejected PR strands nobody.
import { forkPublish, extractPRNumber, type ForkPublishArgs, type ForkPublishResult } from '../../github-fork-publish';
import { GITHUB_AUTH_ERROR_CODE, type GithubClient } from '../../github-client';
import { deriveMeta, parsePackage, ID_RE } from './package-format';

export const REGISTRY_REPO = 'itsdestin/wecoded-marketplace';
const REGISTRY_BASE_BRANCH = 'master';
/** WHY these two (review 1, finding 8): any GitHub user can comment on a public PR. Only a comment written by the
 *  marketplace's own workflow (it comments as this bot) AND starting with the checker's marker is shown as the
 *  marketplace's reason. The marketplace's check-pr.mjs puts the same marker first in every comment it writes. */
const CHECKER_LOGIN = 'github-actions[bot]';
export const CHECKER_MARKER = '<!-- youcoded-page-check -->';
const POLL_TIMEOUT_MS = 2 * 60_000;
const POLL_INTERVAL_MS = 5_000;

export type RegistryErrorCode = 'NO_GITHUB' | 'PUBLISH_FAILED';
export class RegistryError extends Error {
  constructor(readonly code: RegistryErrorCode, message: string) { super(message); this.name = 'RegistryError'; }
}

export interface RegistryDeps {
  client: Pick<GithubClient, 'api' | 'fetchAuthedLogin'>;
  /** Plain GET of a raw file (raw.githubusercontent.com). */
  fetchRaw: (url: string) => Promise<{ status: number; text: string }>;
  /** Injectable for tests: the fork pipeline (default: the real forkPublish). */
  fork?: (args: ForkPublishArgs) => Promise<ForkPublishResult>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** The two files of a listing. meta.json is derived here AND re-derived by CI, which refuses any difference. */
export function listingFiles(input: { id: string; bytes: Uint8Array; owner: string; contentId?: string }) {
  const result = parsePackage(input.bytes);
  // WHY (review 1, finding 10a): `id` becomes a repository path. It must be the package's own id (which passed the id
  // pattern), and the content id the caller thinks it is sending must be the bytes' own.
  if (!ID_RE.test(input.id) || input.id !== result.pkg.id) throw new RegistryError('PUBLISH_FAILED', 'This page does not match what was prepared.');
  if (input.contentId !== undefined && input.contentId !== result.contentId) throw new RegistryError('PUBLISH_FAILED', 'This page does not match what was prepared.');
  const meta = deriveMeta(result, input.owner);
  return {
    meta,
    files: [
      { repoPath: `pages/${input.id}/package.page`, contentBase64: Buffer.from(input.bytes).toString('base64') },
      { repoPath: `pages/${input.id}/meta.json`, contentBase64: Buffer.from(JSON.stringify(meta, null, 2) + '\n').toString('base64') },
    ],
  };
}

export type PrState =
  | { state: 'merged'; mergeSha?: string }
  | { state: 'open' }
  | { state: 'rejected'; reason: string };

/** One look at the PR. A closed-unmerged PR carries the last comment (CI's reason), never an invented cause. */
export async function checkPr(deps: RegistryDeps, prNumber: number): Promise<PrState> {
  const pr = await deps.client.api('GET', `/repos/${REGISTRY_REPO}/pulls/${prNumber}`);
  if (pr.status !== 200) return { state: 'open' };
  if (pr.json?.merged === true) return { state: 'merged', ...(typeof pr.json.merge_commit_sha === 'string' ? { mergeSha: pr.json.merge_commit_sha } : {}) };
  if (pr.json?.state === 'closed') {
    const c = await deps.client.api('GET', `/repos/${REGISTRY_REPO}/issues/${prNumber}/comments`).catch(() => null); // benign: without CI's comment the rejection still shows the plain default sentence
    const mine = Array.isArray(c?.json)
      ? (c!.json as any[]).filter((x) => x && x.user?.login === CHECKER_LOGIN && typeof x.body === 'string' && x.body.startsWith(CHECKER_MARKER))
      : [];
    const reason = mine.length ? mine[mine.length - 1].body.slice(CHECKER_MARKER.length).trim().slice(0, 500) : '';
    return { state: 'rejected', reason: reason || 'The marketplace did not accept it.' };
  }
  // A PR CI left open for a person ("needs-human") is still open; the comment it left is worth showing.
  return { state: 'open' };
}

export async function waitForMerge(deps: RegistryDeps, prNumber: number, opts: { timeoutMs?: number; intervalMs?: number } = {}): Promise<PrState> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const timeout = opts.timeoutMs ?? POLL_TIMEOUT_MS;
  const interval = opts.intervalMs ?? POLL_INTERVAL_MS;
  const start = now();
  for (;;) {
    // WHY caught: the pull request already exists, so a lost connection here means "still waiting", never "could not submit".
    const s = await checkPr(deps, prNumber).catch((): PrState => ({ state: 'open' }));
    if (s.state !== 'open') return s;
    if (now() - start >= timeout) return s;
    await sleep(interval);
  }
}

/** Is the listing live, with exactly the content just built? Reads the repo's own meta.json. */
export async function listingIsLive(deps: RegistryDeps, id: string, contentId: string, mergeSha?: string): Promise<boolean> {
  // WHY the merge commit when known (review 1, finding 20): raw.githubusercontent.com caches a branch URL for minutes, so
  // a just-merged listing usually read as "submitted". A commit URL has never been fetched, so it is always fresh.
  const ref = mergeSha && /^[0-9a-f]{40}$/.test(mergeSha) ? mergeSha : REGISTRY_BASE_BRANCH;
  if (!ID_RE.test(id)) return false;
  try {
    const r = await deps.fetchRaw(`https://raw.githubusercontent.com/${REGISTRY_REPO}/${ref}/pages/${id}/meta.json`);
    if (r.status !== 200) return false;
    return JSON.parse(r.text)?.contentId === contentId;
  } catch { return false; } // benign: an unreadable listing just means "not live yet", never success
}

export type PublicPublishResult =
  | { status: 'live'; prUrl: string; listingUrl: string; version: number; contentId: string }
  /** Merged is not seen yet (CI still running, or it needs a person). Never reported as success. */
  | { status: 'submitted'; prUrl: string; version: number; contentId: string }
  | { status: 'rejected'; prUrl: string; reason: string };

/** First publish and "Publish changes" are the same call: an existing `pages/<id>/` is modified by the PR. */
export async function publishPublic(deps: RegistryDeps, input: { id: string; name: string; bytes: Uint8Array; contentId: string; version: number }): Promise<PublicPublishResult> {
  let owner: string;
  try { owner = await deps.client.fetchAuthedLogin(); }
  catch (e) {
    if ((e as { syncErrorCode?: string } | null)?.syncErrorCode === GITHUB_AUTH_ERROR_CODE) throw new RegistryError('NO_GITHUB', 'GitHub is not connected, or its sign-in expired.');
    throw new RegistryError('PUBLISH_FAILED', 'GitHub could not be reached.');
  }
  const { files } = listingFiles({ id: input.id, bytes: input.bytes, owner, contentId: input.contentId });
  const run = deps.fork ?? ((a: ForkPublishArgs) => forkPublish(a));
  let pr: ForkPublishResult;
  try {
    pr = await run({
      upstreamRepo: REGISTRY_REPO,
      baseBranch: REGISTRY_BASE_BRANCH,
      branchName: `page/${input.id}`,
      files,
      prTitle: `[Page] ${input.name}`,
      // WHY plain text: CI reads the diff, never this body; it is only there for a person reading the PR.
      prBody: (username) => `Page submitted from YouCoded by ${username}.\n\nVersion ${input.version}. By opening this pull request the author certifies the contribution under the Apache 2.0 licence, as for plugins.`,
      client: deps.client as GithubClient,
    });
  } catch (e) {
    if ((e as { syncErrorCode?: string } | null)?.syncErrorCode === GITHUB_AUTH_ERROR_CODE) throw new RegistryError('NO_GITHUB', 'GitHub is not connected, or its sign-in expired.');
    // forkPublish's own messages are written by us and never contain the token (github-client hygiene).
    throw new RegistryError('PUBLISH_FAILED', e instanceof Error ? e.message : 'The page could not be submitted.');
  }
  const state = await waitForMerge(deps, pr.prNumber);
  if (state.state === 'rejected') return { status: 'rejected', prUrl: pr.prUrl, reason: state.reason };
  if (state.state === 'open') return { status: 'submitted', prUrl: pr.prUrl, version: input.version, contentId: input.contentId };
  // Merged. The catalog and raw files can lag a moment: a few looks before saying "submitted".
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < 4; i++) {
    if (await listingIsLive(deps, input.id, input.contentId, state.mergeSha)) {
      return { status: 'live', prUrl: pr.prUrl, listingUrl: listingPageUrl(input.id), version: input.version, contentId: input.contentId };
    }
    await sleep(2_000);
  }
  return { status: 'submitted', prUrl: pr.prUrl, version: input.version, contentId: input.contentId };
}

const listingPageUrl = (id: string) => `https://github.com/${REGISTRY_REPO}/tree/${REGISTRY_BASE_BRANCH}/pages/${id}`;

/** A page submitted earlier, looked at again: live, still waiting, or null when it was rejected (send it again). */
export async function lookAtSubmitted(deps: RegistryDeps, input: { id: string; prUrl: string; version: number; contentId: string }): Promise<PublicPublishResult | null> {
  // WHY caught: as in waitForMerge, a lost connection leaves it "submitted", which is what was last known.
  const s = await checkPr(deps, extractPRNumber(input.prUrl)).catch((): PrState => ({ state: 'open' }));
  if (s.state === 'rejected') return null;
  const { prUrl, version, contentId } = input;
  if (s.state === 'merged' && await listingIsLive(deps, input.id, contentId, s.mergeSha)) return { status: 'live', prUrl, listingUrl: listingPageUrl(input.id), version, contentId };
  return { status: 'submitted', prUrl, version, contentId };
}

/** The sharer's private link may be removed (design 3.2 step 4) only once the listing is confirmed live. */
export const mayRemovePrivateLink = (r: PublicPublishResult): boolean => r.status === 'live';
