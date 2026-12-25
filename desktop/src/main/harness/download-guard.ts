// Same-website guard for link-following downloads under a "downloads from <host> only" rule, which
// cannot see where the site will redirect. Walk hops ourselves (headers only): every hop the exact
// same website, no https downgrade, no user:pass@ or port, at most MAX_HOPS; then re-issue the real
// command with link-following OFF at the final address, so a changed answer cannot reach elsewhere.
// Another website is never requested. Network trouble just runs with links off.
import { downloadHostVerdict, sameSiteDownloadCommand, strictHostOf } from '../../shared/download-host';

export const MAX_HOPS = 10;

export type GuardOutcome =
  | { kind: 'run'; command: string }
  | { kind: 'stopped'; message: string };

type FetchLike = (url: string, init: { method: string; redirect: 'manual'; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body?: { cancel(): Promise<void> | void } | null;
}>;

// The address came from a stranger's server: keep only safe characters in messages.
const printable = (h: string) => h.replace(/[^a-z0-9.\-:[\]]/gi, '?').slice(0, 80);

export async function guardDownload(
  command: string,
  approvedHost: string,
  opts: { signal?: AbortSignal; fetchImpl?: FetchLike } = {},
): Promise<GuardOutcome> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  // Same parser as the rule; a different website than the rule's must never run unguarded.
  const v = downloadHostVerdict(command);
  if (!v || !v.ok || !v.followsRedirects || v.host !== approvedHost) {
    return { kind: 'stopped', message: 'Stopped: this download could not be limited to one website, so it was not run. Ask the person before running it.' };
  }
  const startUrl = v.url;
  // -I / --head asks with HEAD, else GET (body cancelled).
  const method = /(^|\s)(-[A-Za-z]*I[A-Za-z]*|--head)(\s|$)/.test(command) ? 'HEAD' : 'GET';
  let current = startUrl;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    let res;
    try {
      res = await fetchImpl(current, { method, redirect: 'manual', signal: opts.signal, headers: { 'User-Agent': 'curl/8', Accept: '*/*' } });
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      break; // network trouble: run with links off (below); it fails or succeeds on its own, never leaving the website
    }
    try { await res.body?.cancel(); } catch { /* body already gone */ }
    const location = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get('location') : null;
    if (!location) break; // final address
    if (hop === MAX_HOPS) {
      return { kind: 'stopped', message: `Stopped: the download was redirected more than ${MAX_HOPS} times, so it was not run.` };
    }
    let next: URL;
    try { next = new URL(location, current); } catch {
      return { kind: 'stopped', message: 'Stopped: the download was redirected to an address that could not be read, so it was not run.' };
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      return { kind: 'stopped', message: 'Stopped: the download was redirected to something that is not a web address, so it was not run.' };
    }
    if (next.hostname !== approvedHost) {
      const other = printable(next.hostname);
      return { kind: 'stopped', message: `Stopped: the download was redirected to ${other}, a different website than the one allowed (${approvedHost}). Ask before downloading from ${other}.` };
    }
    if (new URL(current).protocol === 'https:' && next.protocol === 'http:') {
      return { kind: 'stopped', message: `Stopped: ${approvedHost} redirected the download from a secure (https) to a plain (http) address, so it was not run.` };
    }
    // The strict parser must vouch for user:password@, ports and odd spellings too.
    if (strictHostOf(next.href) !== approvedHost) {
      return { kind: 'stopped', message: `Stopped: ${approvedHost} redirected the download to an address with an unusual spelling, so it was not run.` };
    }
    current = next.href;
  }
  const finalCommand = sameSiteDownloadCommand(command, current);
  if (finalCommand === null) return { kind: 'stopped', message: 'Stopped: the download could not be limited to one website, so it was not run.' };
  return { kind: 'run', command: finalCommand };
}
