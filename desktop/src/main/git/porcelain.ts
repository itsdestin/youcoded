// Pure parsers for git plumbing output: strings in, no I/O or electron imports.
import type { StructuredPatchHunk } from '../../shared/types';
import type { GitFileCounts, GitLogEntry } from '../../shared/git-types';

export interface PorcelainEntry {
  path: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  kind: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
  // Lets Discard restore a renamed file's old path; only set for rename/copy lines.
  origPath?: string;
  /** Conflicted, and both sides have a version: git can write such a conflict into the file as markers. */
  markers?: true;
}

// git status --porcelain=v2 -z --branch. NUL-delimited record shapes:
//   # branch.head <name>          (name is "(detached)" when detached)
//   1 XY ... <path>               (ordinary change; X=index, Y=worktree, "." = unchanged)
//   2 XY ... <path>\0<origPath>   (rename/copy; two NUL records)
//   u XY ... <path>               (unmerged/conflicted — mid-merge)
//   ? <path>                      (untracked)
export function parsePorcelainV2(text: string): { branch: string | null; files: PorcelainEntry[] } {
  let branch: string | null = null;
  const files: PorcelainEntry[] = [];
  // A rename source is its own record: consume it even if it looks like a status entry.
  const records = text.split('\0');
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.startsWith('# branch.head ')) {
      const name = line.slice('# branch.head '.length).trim();
      branch = name === '(detached)' ? null : name;
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4);
      // The path follows a fixed number of space-separated fields.
      const fieldCount = line.startsWith('2 ') ? 9 : 8;
      const p = line.split(' ').slice(fieldCount).join(' ');
      const origPath = line.startsWith('2 ') ? records[++i] : undefined;
      const staged = xy[0] !== '.';
      const unstaged = xy[1] !== '.';
      const kind =
        xy.includes('R') ? 'renamed'
        : xy.includes('A') ? 'added'
        : xy.includes('D') ? 'deleted'
        : 'modified';
      files.push(origPath !== undefined ? { path: p, staged, unstaged, untracked: false, kind, origPath } : { path: p, staged, unstaged, untracked: false, kind });
    } else if (line.startsWith('u ')) {
      // Unmerged lines have 10 fields before the path. staged:false on purpose: git
      // cannot commit them, so they must not inflate the staged count.
      const p = line.split(' ').slice(10).join(' ');
      const xy = line.slice(2, 4);
      files.push({ path: p, staged: false, unstaged: true, untracked: false, kind: 'conflicted', ...(xy === 'UU' || xy === 'AA' ? { markers: true as const } : {}) });
    } else if (line.startsWith('? ')) {
      files.push({ path: line.slice(2), staged: false, unstaged: true, untracked: true, kind: 'untracked' });
    }
  }
  return { branch, files };
}

interface NumstatRecord {
  path: string;
  renamedFrom?: string;
  added: number;
  removed: number;
  binary: boolean;
}

// git diff --cached --name-status -z -M: what a commit would take, without looking at untracked files.
// Records are `status\0path\0`, a rename `R100\0old\0new\0`.
export function parseCachedNameStatus(text: string): { stagedCount: number; unmerged: string[] } {
  const records = text.split('\0');
  let stagedCount = 0;
  const unmerged: string[] = [];
  for (let i = 0; i + 1 < records.length; i += 2) {
    const status = records[i][0];
    if (status === 'R' || status === 'C') i += 1;
    if (status === 'U') unmerged.push(records[i + 1]); else stagedCount += 1;
  }
  return { stagedCount, unmerged };
}

// In --numstat -z an empty path field signals a rename (counts\t\0old\0new\0). Log parsing
// shares this reader so rename records are never mistaken for commit headers.
function readNumstat(records: string[], index: number): { entry: NumstatRecord; next: number } | null {
  const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(records[index]);
  if (!match) return null;
  const [, a, r, field] = match;
  const renamedFrom = field === '' ? records[++index] : undefined;
  const p = field === '' ? records[++index] : field;
  if (!p || (field === '' && !renamedFrom)) return null;
  return {
    entry: { path: p, renamedFrom, added: parseInt(a, 10) || 0, removed: parseInt(r, 10) || 0, binary: a === '-' || r === '-' },
    next: index + 1,
  };
}

// git diff --numstat -z; keys are the destination paths for renames/copies.
export function parseNumstat(text: string): Map<string, { added: number; removed: number; binary: boolean }> {
  const out = new Map<string, { added: number; removed: number; binary: boolean }>();
  const records = text.split('\0');
  for (let i = 0; i < records.length;) {
    const row = readNumstat(records, i);
    if (!row) { i++; continue; }
    const { path, added, removed, binary } = row.entry;
    out.set(path, { added, removed, binary });
    i = row.next;
  }
  return out;
}

// LOG_FORMAT emits NUL-separated metadata after an empty record: only NUL is safe in
// paths and subjects.
export function parseLogRecords(text: string): GitLogEntry[] {
  const records = text.split('\0');
  const out: GitLogEntry[] = [];
  for (let i = 0; i < records.length;) {
    if (records[i] === '' && /^[0-9a-f]{4,40}$/.test(records[i + 1] ?? '') && i + 3 < records.length) {
      const sha = records[i + 1];
      out.push({ sha, shortSha: sha.slice(0, 7), subject: records[i + 2], authorDate: records[i + 3],
        pathAtCommit: undefined, renamedFrom: undefined, counts: null });
      i += 4;
      continue;
    }
    // Git inserts a newline between the pretty header and the numstat row;
    // strip it only from the count prefix, never from a path field.
    records[i] = records[i].replace(/^\n/, '');
    const row = readNumstat(records, i);
    if (!row) { i++; continue; }
    const current = out[out.length - 1];
    if (current && current.pathAtCommit === undefined) {
      const { path, renamedFrom, added, removed, binary } = row.entry;
      current.pathAtCommit = path;
      current.renamedFrom = renamedFrom;
      current.counts = binary ? null : { added, removed };
    }
    i = row.next;
  }
  return out;
}

// Unified diff -> StructuredPatchHunk[] (absolute file line numbers, the shape
// UnifiedDiff.tsx already renders for tool cards). "@@ -a[,b] +c[,d] @@".
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseUnifiedDiff(text: string): { hunks: StructuredPatchHunk[]; binary: boolean } {
  const hunks: StructuredPatchHunk[] = [];
  let binary = false;
  let current: StructuredPatchHunk | null = null;
  for (const line of text.split('\n')) {
    const m = HUNK_RE.exec(line);
    if (m) {
      current = {
        oldStart: parseInt(m[1], 10),
        oldLines: m[2] !== undefined ? parseInt(m[2], 10) : 1,
        newStart: parseInt(m[3], 10),
        newLines: m[4] !== undefined ? parseInt(m[4], 10) : 1,
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (/^Binary files .* differ$/.test(line)) { binary = true; continue; }
    if (current && (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-'))) {
      // "\ No newline at end of file" starts with backslash and is skipped.
      current.lines.push(line);
    } else if (line.startsWith('diff ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      current = null; // next file section header — stop appending to the old hunk
    }
  }
  return { hunks, binary };
}

export function countsFromHunks(hunks: StructuredPatchHunk[]): GitFileCounts {
  let added = 0;
  let removed = 0;
  for (const h of hunks) for (const l of h.lines) {
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  return { added, removed };
}

// An untracked file has no diff vs HEAD; render it as one all-additions hunk.
export function synthesizeAddHunk(content: string): StructuredPatchHunk {
  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop(); // trailing terminator, not a line
  return { oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((l) => '+' + l) };
}
