// Streams a download to disk. WHY (performance rule 1): a video can be tens of megabytes; buffering it in
// the main process would stall everything, so bytes go socket -> file in chunks and no sync fs is used.
import fs from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MediaAbortError, MediaProviderError } from '../errors';
import { describeFailure, redact, tryJson } from './common';

/** GET `url` and write the body to `dest`. Writes `dest.part` and renames when complete, so a dropped or
 *  stopped download never leaves something that looks like a finished video. */
export async function downloadToFile(
  fetchImpl: typeof fetch, url: string, headers: Record<string, string>, dest: string, key: string, signal?: AbortSignal,
): Promise<{ bytes: number }> {
  if (signal?.aborted) throw new MediaAbortError(true);
  let res: Response;
  try { res = await fetchImpl(url, { method: 'GET', headers, signal }); } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true);
    throw new MediaProviderError('unknown', 'The video could not be downloaded.', redact(`Network error: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`, key));
  }
  if (res.status < 200 || res.status >= 300 || !res.body) {
    let text = ''; try { text = await res.text(); } catch { /* the status is what matters */ }
    throw new MediaProviderError('unknown', `The video could not be downloaded (HTTP ${res.status}).`, describeFailure(res.status, text, tryJson(text), key));
  }
  const part = `${dest}.part`;
  let bytes = 0;
  try {
    const src = Readable.fromWeb(res.body as any);
    src.on('data', (c: Buffer) => { bytes += c.length; });
    await pipeline(src, fs.createWriteStream(part, { flags: 'wx' }), { signal });
    await rename(part, dest);
  } catch (e) {
    await rm(part, { force: true }).catch(() => {});
    if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true);
    if (e instanceof MediaProviderError) throw e;
    throw new MediaProviderError('unknown', 'The video download was interrupted.', redact(`${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? e}`, key));
  }
  return { bytes };
}
