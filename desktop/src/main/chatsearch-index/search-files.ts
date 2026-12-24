// Scans the index's turns files for a query. Runs inside search-worker: tens of megabytes must not block main.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { decodeTurnLine } from './index-format';
import { turnsPath } from './index-store';
import { createContentMatcher } from './search-core';
import type { ChatsearchProvider } from '../../shared/chatsearch-refs';
import type { ContentHit, PartialContentHit } from '../../shared/content-search-types';

const LANES: ChatsearchProvider[] = ['claude', 'native', 'antigravity'];
const CHUNK_BYTES = 4 * 1024 * 1024;

/** `files`: how many turns files existed. 0 means the index was never built. */
export async function searchTurnFiles(
  dir: string,
  query: string,
  opts: { chunkBytes?: number } = {},
): Promise<{ hits: ContentHit[]; partials?: PartialContentHit[]; files: number }> {
  const matcher = createContentMatcher(query);
  let files = 0;
  if (!matcher) return { hits: [], files };
  // Words as they appear inside a JSON string, to skip parsing lines that cannot match.
  const raw = matcher.terms.map((t) => JSON.stringify(t).slice(1, -1));

  for (const provider of LANES) for (const replies of [false, true]) {
    const consider = (line: string) => {
      const lower = line.toLowerCase();
      if (!raw.some((t) => lower.includes(t))) return;
      const turn = decodeTurnLine(line);
      if (turn) matcher.add(provider, turn, replies);
    };
    // Split on \n only: a message may hold U+2028, which readline would treat as a line break.
    let pending = '';
    const decoder = new StringDecoder('utf8');
    try {
      const stream = fs.createReadStream(turnsPath(dir, provider, replies), { highWaterMark: opts.chunkBytes ?? CHUNK_BYTES });
      for await (const chunk of stream) {
        const lines = (pending + decoder.write(chunk as Buffer)).split('\n');
        pending = lines.pop() ?? '';
        lines.forEach(consider);
      }
      consider(pending + decoder.end());
      if (!replies) files++;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  const partials = matcher.partials();
  return { hits: matcher.results(), ...(partials.length ? { partials } : {}), files };
}
