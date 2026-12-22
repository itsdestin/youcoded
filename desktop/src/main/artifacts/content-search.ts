// Project-wide content search for the Files tab, using bundled ripgrep (--json for line numbers). The query is
// literal, case-insensitive text. Spawn guards mirror grep.ts: explicit cwd, resolveRgPath (a path inside asar throws
// ENOTDIR), try/catch around spawn.
import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { SENSITIVE_SEGMENTS, SENSITIVE_BASENAMES, SENSITIVE_SUBPATHS } from '../../shared/artifacts/editable-path-policy';
import { resolveRgPath } from '../harness/tools/grep';
import { PHONE_DENY_SEARCH_GLOBS } from '../harness/tools/credential-paths';

export interface ContentHit {
  path: string;
  /** 1-indexed. */
  line: number;
  /** Trimmed and capped. */
  text: string;
}

export interface ContentSearchResult {
  ok: boolean;
  hits: ContentHit[];
  truncated: boolean;
  error?: string;
}

export const MAX_HITS = 200;
const MAX_PER_FILE = 20;
/** Kill rather than buffer unbounded output. */
const MAX_OUTPUT_CHARS = 1_000_000;
/** rg --json prints the whole matched line; a longer one (data export, minified script) is skipped, not counted. */
const MAX_LINE_CHARS = 64 * 1024;
/** So a hung mount cannot hang the UI. */
const TIMEOUT_MS = 5000;
const SNIPPET_MAX_CHARS = 200;

// Globs from the shared editable-path-policy sets, so search cannot drift from reads.
const SENSITIVE_GLOBS: readonly string[] = [
  ...[...SENSITIVE_SEGMENTS].map((seg) => `!${seg}`),
  ...[...SENSITIVE_BASENAMES].map((base) => `!${base}`),
  '!.env', '!.env.*', '!.envrc',
  ...SENSITIVE_SUBPATHS.map((sub) => `!**${sub}**`),
];

/** One line of rg --json; null for non-match events and bad lines. */
export function parseRgJsonLine(line: string): ContentHit | null {
  if (!line) return null;
  let evt: any;
  try {
    evt = JSON.parse(line);
  } catch {
    return null;
  }
  if (evt?.type !== 'match') return null;
  const path = evt.data?.path?.text;
  const lineNumber = evt.data?.line_number;
  const text = evt.data?.lines?.text;
  if (typeof path !== 'string' || typeof lineNumber !== 'number' || typeof text !== 'string') return null;
  return {
    // Match the path form of artifact records.
    path: path.replace(/\\/g, '/').replace(/^\.\//, ''),
    line: lineNumber,
    text: text.trim().slice(0, SNIPPET_MAX_CHARS),
  };
}

export function searchProjectContent(projectRoot: string, query: string, opts?: { refusePrivate?: boolean }): Promise<ContentSearchResult> {
  const q = query.trim();
  if (!q) return Promise.resolve({ ok: true, hits: [], truncated: false });

  const rgArgs = [
    '--no-config', '--hidden', '--json',
    // Deny globs must also match ID_RSA / X.KEY on a case-insensitive disk.
    ...(opts?.refusePrivate ? ['--glob-case-insensitive'] : []),
    '-F', '-i',                          // literal, case-insensitive
    '--max-count', String(MAX_PER_FILE),
    // .gitignore covers git projects; these cover the rest.
    '--glob', '!.git', '--glob', '!.youcoded', '--glob', '!node_modules',
    // --hidden would otherwise print lines from files every read path refuses, including to a phone.
    ...SENSITIVE_GLOBS.flatMap((g) => ['--glob', g]),
    // A phone's search also skips the phone deny list.
    ...(opts?.refusePrivate ? PHONE_DENY_SEARCH_GLOBS.flatMap((g) => ['--glob', g]) : []),
    '--', q, '.',
  ];

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(resolveRgPath(), rgArgs, { cwd: projectRoot, windowsHide: true });
    } catch (e: any) {
      // The renderer shows this verbatim.
      resolve({ ok: false, hits: [], truncated: false, error: `could not start ripgrep (${e?.message ?? e})` });
      return;
    }

    const hits: ContentHit[] = [];
    let truncated = false;
    let kept = 0;
    let buffer = '';
    // Inside an over-long line: drop everything up to its newline.
    let skipping = false;
    // A chunk can end mid-character.
    const decoder = new StringDecoder('utf8');
    let settled = false;

    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(error ? { ok: false, hits, truncated, error } : { ok: true, hits, truncated });
    };
    const timer = setTimeout(() => {
      truncated = true;
      child.kill('SIGKILL');
      finish();
    }, TIMEOUT_MS);

    child.stdout.on('data', (d: Buffer) => {
      let text = decoder.write(d);
      if (skipping) {
        const end = text.indexOf('\n');
        if (end === -1) return;
        text = text.slice(end + 1);
        skipping = false;
      }
      buffer += text;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.length > MAX_LINE_CHARS) { truncated = true; continue; }
        kept += line.length;
        const hit = parseRgJsonLine(line);
        if (hit) {
          if (hits.length >= MAX_HITS) {
            truncated = true;
            child.kill('SIGKILL');
            finish();
            return;
          }
          hits.push(hit);
        }
      }
      if (buffer.length > MAX_LINE_CHARS) {
        buffer = '';
        skipping = true;
        truncated = true;
      }
      if (kept > MAX_OUTPUT_CHARS) {
        truncated = true;
        child.kill('SIGKILL');
        finish();
      }
    });
    child.on('error', (e: any) => finish(`ripgrep failed to run (${e?.message ?? e})`));
    child.on('close', (code) => {
      const tail = parseRgJsonLine(buffer);
      if (tail && hits.length < MAX_HITS) hits.push(tail);
      // rg exits 2 on any error even with matches: fail only when there are none.
      if (code !== null && code !== 0 && code !== 1 && hits.length === 0) finish(`ripgrep exited with code ${code}`);
      else finish();
    });
  });
}
