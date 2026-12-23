// Is this computer online? One definition for every caller: offline only if BOTH of two unrelated hosts
// fail. A real HTTPS request, not DNS: DNS can fail behind a proxy or VPN while the internet works. Any
// reply counts as online. No electron import (the phone runs this in Node); main.ts injects `net.fetch`.
import { NO_INTERNET_MESSAGE } from '../shared/no-internet';

/** Past this a host counts as unreachable. */
const NETWORK_PROBE_TIMEOUT_MS = 5000;

/** Unrelated companies, so one outage cannot read as "no internet". */
export const NETWORK_PROBE_URLS = ['https://api.github.com/', 'https://www.cloudflare.com/'] as const;

/** One request, injectable so tests never touch the network. Resolves when anything answered,
 *  rejects when nothing did. */
export type HostProbe = (url: string) => Promise<void>;

type ProbeFetch = (url: string, init: { method: string; cache: 'no-store'; signal: AbortSignal }) => Promise<unknown>;
let probeFetch: ProbeFetch = (url, init) => fetch(url, init);

/** Called once by the desktop main process with Electron's `net.fetch` (see the header). */
export function useFetchForNetworkCheck(fn: ProbeFetch): void { probeFetch = fn; }

const defaultProbe: HostProbe = async (url) => {
  await probeFetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(NETWORK_PROBE_TIMEOUT_MS) });
};

/** True when at least one of the two probes got any reply. Never throws. */
export async function checkInternet(probe: HostProbe = defaultProbe): Promise<boolean> {
  // Both are asked at once: an offline machine learns "no" after one timeout, not two in a row.
  const results = await Promise.allSettled(NETWORK_PROBE_URLS.map((u) => probe(u)));
  return results.some((r) => r.status === 'fulfilled');
}

// Words a failed download is printed with. Only these are worth asking about the connection.
const DOWNLOAD_FAILURE = /unable to access|could not resolve|couldn't connect|failed to connect|failed to (clone|download)|could not download|clone failed|fetch failed|network|enotfound|eai_again|econn|etimedout|err_|stalled/i;

/** A download's own words ("fatal: unable to access…"), or the offline sentence when offline is why. */
export async function offlineOr(error: string, online: () => Promise<boolean> = checkInternet): Promise<string> {
  if (!DOWNLOAD_FAILURE.test(error) || await online()) return error;
  console.warn('[offline] download failed with no internet:', error);
  return NO_INTERNET_MESSAGE;
}
