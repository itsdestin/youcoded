// changelog-parser.ts — parses Keep-a-Changelog-style markdown into entries.
// Anchored on `## [X.Y.Z]` headers to survive incidental format drift.

// compareSemver lives in shared/ so the renderer can import it without main-process modules.
import { compareSemver } from '../shared/semver';
export { compareSemver };

export interface ChangelogEntry {
  version: string;
  date?: string;         // from the header line
  body: string;          // markdown between this header and the next
}

// 2-4 numeric components, so `## [1.2]` or `## [1.2.3.4]` are not dropped as preamble.
const HEADER_RE = /^##\s+\[(\d+(?:\.\d+){1,3})\](?:\s*[—–-]\s*(\S+))?/;

export function parseChangelog(markdown: string): ChangelogEntry[] {
  if (!markdown) return [];
  const lines = markdown.split('\n');
  const entries: ChangelogEntry[] = [];
  let current: { version: string; date?: string; bodyLines: string[] } | null = null;

  for (const line of lines) {
    const m = line.match(HEADER_RE);
    if (m) {
      if (current) {
        entries.push({ version: current.version, date: current.date, body: current.bodyLines.join('\n').trim() });
      }
      current = { version: m[1], date: m[2], bodyLines: [] };
      continue;
    }
    if (current) current.bodyLines.push(line);
    // else: preamble — drop it
  }
  if (current) {
    entries.push({ version: current.version, date: current.date, body: current.bodyLines.join('\n').trim() });
  }
  return entries;
}
