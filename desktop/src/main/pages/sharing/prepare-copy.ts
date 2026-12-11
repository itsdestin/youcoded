// Prepare the copy of a page that will be shared (pages sharing task 4, design 3.1 steps 1, 2, 4, 5).
//
// WHY an allow-list: the package builder reads ONLY the named files (page.html, page.json, page.md and
// the programs page.json declares). It never copies the folder and then removes things, so a file the
// code does not know about cannot travel by accident. Everything else is listed as "not included".
// The person's page is never touched: files are copied into a staging folder and everything below works
// on the copy. The assistant's wording pass (step 3 of the design) edits that copy later; its edits are
// re-checked here by `revalidateStaging`, so the privacy guarantee never depends on the model behaving.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseConnections } from '../page-connections';
import { canonicalPageJson, LIMITS, PROGRAM_EXTENSIONS } from './package-format';
import { isDotPath, pathProblem } from '../../content-id';
import { scanText, scanJson, type ScanContext, type ScanFinding } from './content-scan';

/** The address written in place of a device's real one. A device line needs an address to be a valid
 *  line at all, so a neutral name stands in; the receiver changes it on the approval card (the card
 *  already lets them), and nothing real of the sharer's home network travels. */
export const DEVICE_ADDRESS_PLACEHOLDER = 'device.local';
const MAX_PROGRAM_FILE = 5 * 1024 * 1024;

export interface PrepareOptions {
  pageDir: string;
  /** `<userData>/page-staging` */
  stagingRoot: string;
  prepId: string;
  sharer: ScanContext;
  /** Written FRESH by the prepare step (never copied from jobs.json); anything else in page.json is dropped. */
  suggestedAutomations?: Array<{ name: string; instruction: string; start: unknown; permissions?: unknown[] }>;
}

export interface PrepareResult {
  stagingDir: string;
  programFiles: string[];
  /** The page.json written into the staging copy (canonical, device addresses replaced). */
  pageJson: Record<string, unknown>;
  /** Plain list for the Share popup ("Removed your entries"). */
  changes: string[];
  /** Folder contents that do not travel ("Not included"). */
  notIncluded: string[];
  /** What "Your entries" would carry: top-level keys with their sizes. data.json itself never travels. */
  entries: Array<{ key: string; count: number }>;
  /** The page's saved entries, parsed, so the caller may attach them as starterData when the switch is on. */
  entriesData: unknown;
  /** Bytes of the files that travel (starter data counted separately by the caller). */
  size: number;
  tooBig: boolean;
  /** When over the cap: the largest files, so the popup can say which are large before it refuses. */
  largeFiles: Array<{ path: string; size: number }>;
  scan: { blocked: ScanFinding[]; asked: ScanFinding[] };
}

export class PrepareError extends Error {
  constructor(readonly code: 'NO_PAGE' | 'BAD_PAGE_JSON' | 'PROGRAM_FILES' | 'FILE_NOT_PLAIN', message: string) { super(message); this.name = 'PrepareError'; }
}

async function readPlain(dir: string, rel: string): Promise<Buffer | null> {
  const full = path.join(dir, rel);
  let st;
  try { st = await fs.lstat(full); } catch { return null; }
  // WHY lstat: a link could point at a file outside the page (a secret); only regular files travel.
  if (!st.isFile()) throw new PrepareError('FILE_NOT_PLAIN', `${rel} is not a plain file`);
  return fs.readFile(full);
}

function summariseEntries(raw: Buffer | null): { entries: Array<{ key: string; count: number }>; data: unknown } {
  if (!raw) return { entries: [], data: undefined };
  let parsed: unknown;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch { return { entries: [], data: undefined }; }
  const data = parsed && typeof parsed === 'object' && 'data' in (parsed as object) ? (parsed as { data: unknown }).data : parsed;
  const entries: Array<{ key: string; count: number }> = [];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const [key, v] of Object.entries(data as Record<string, unknown>)) {
      if (Array.isArray(v)) entries.push({ key, count: v.length });
      else if (v && typeof v === 'object') entries.push({ key, count: Object.keys(v).length });
    }
  }
  return { entries, data };
}

export async function prepareCopy(opts: PrepareOptions): Promise<PrepareResult> {
  const { pageDir } = opts;
  const htmlBytes = await readPlain(pageDir, 'page.html');
  const jsonBytes = await readPlain(pageDir, 'page.json');
  if (!htmlBytes || !jsonBytes) throw new PrepareError('NO_PAGE', 'the folder is not a page');
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(jsonBytes.toString('utf8')); } catch { throw new PrepareError('BAD_PAGE_JSON', 'page.json is not JSON'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new PrepareError('BAD_PAGE_JSON', 'page.json is not an object');

  const changes: string[] = [];
  const connections = (Array.isArray(manifest.connections) ? manifest.connections : []) as Array<Record<string, unknown>>;

  // The program set: declared, then checked here. When the page has program lines but no declaration yet,
  // the entry files named by those lines are the declared set (helpers must be declared by the assistant).
  let declared: unknown = manifest.programFiles;
  if (declared === undefined) declared = connections.filter((c) => c?.kind === 'program' && typeof c.file === 'string').map((c) => c.file);
  if (!Array.isArray(declared) || declared.some((p) => typeof p !== 'string')) throw new PrepareError('PROGRAM_FILES', 'programFiles must be a list of paths');
  const programFiles = [...new Set(declared as string[])].sort();
  const programBytes: Record<string, Buffer> = {};
  for (const p of programFiles) {
    const bad = pathProblem(p);
    if (bad || isDotPath(p)) throw new PrepareError('PROGRAM_FILES', `${p}: ${bad ?? 'dot-file'}`);
    if (!PROGRAM_EXTENSIONS.some((e) => p.endsWith(e))) throw new PrepareError('PROGRAM_FILES', `${p}: the app cannot run this kind of file`);
    if (['page.html', 'page.json', 'page.md', 'data.json'].includes(p)) throw new PrepareError('PROGRAM_FILES', `${p} cannot be a program file`);
    const b = await readPlain(pageDir, p);
    if (!b) throw new PrepareError('PROGRAM_FILES', `${p} is listed but missing`);
    if (b.length > MAX_PROGRAM_FILE) throw new PrepareError('PROGRAM_FILES', `${p} is larger than 5 MB`);
    programBytes[p] = b;
  }
  for (const c of connections) {
    if (c?.kind === 'program' && !programFiles.includes(c.file as string)) throw new PrepareError('PROGRAM_FILES', 'a program line names a file that is not in programFiles');
  }

  // Device addresses never travel (a "suggestion" may be the person's own home address).
  const cleaned = connections.map((c) => {
    if (c?.kind !== 'device') return c;
    if (c.address !== undefined) changes.push(`Removed the address of your device${typeof c.service === 'string' ? ` "${c.service}"` : ''}`);
    return { ...c, address: DEVICE_ADDRESS_PLACEHOLDER };
  });
  const outJson: Record<string, unknown> = { ...manifest, connections: cleaned, programFiles };
  delete outJson.updatedAt;
  // WHY dropped then written fresh: automations are never copied from anywhere the sharer's real jobs live.
  if ('suggestedAutomations' in outJson) { delete outJson.suggestedAutomations; }
  if (opts.suggestedAutomations?.length) outJson.suggestedAutomations = opts.suggestedAutomations;

  const mdBytes = await readPlain(pageDir, 'page.md');
  const dataBytes = await readPlain(pageDir, 'data.json');
  const { entries, data } = summariseEntries(dataBytes);
  if (dataBytes) changes.push('Left out your entries');

  // Write the staging copy (fresh folder, exclusive creates).
  const stagingDir = path.join(opts.stagingRoot, opts.prepId);
  await fs.mkdir(stagingDir, { recursive: true });
  const write = async (rel: string, bytes: Buffer) => {
    const target = path.join(stagingDir, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes, { flag: 'wx' });
  };
  const jsonOut = Buffer.from(canonicalPageJson(outJson), 'utf8');
  await write('page.html', htmlBytes);
  await write('page.json', jsonOut);
  if (mdBytes) await write('page.md', mdBytes);
  for (const [p, b] of Object.entries(programBytes)) await write(p, b);

  // What stays behind, so a missing helper is visible and not silent.
  const traveling = new Set(['page.html', 'page.json', 'page.md', 'data.json', ...programFiles]);
  const notIncluded: string[] = [];
  const walk = async (rel: string) => {
    for (const e of await fs.readdir(path.join(pageDir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith('.')) continue; // .share, .page, .youcoded, .git: never listed, never travel
      if (e.isDirectory()) await walk(r);
      else if (!traveling.has(r)) notIncluded.push(r);
    }
  };
  await walk('');
  notIncluded.sort();

  // Scan everything that will travel, plus the entries if the switch is later turned on.
  const scanFindings: ScanFinding[] = [];
  const textOf = (b: Buffer) => b.toString('utf8');
  scanFindings.push(...scanText(textOf(htmlBytes), 'page.html', opts.sharer));
  scanFindings.push(...scanText(textOf(jsonOut), 'page.json', opts.sharer));
  if (mdBytes) scanFindings.push(...scanText(textOf(mdBytes), 'page.md', opts.sharer));
  for (const [p, b] of Object.entries(programBytes)) scanFindings.push(...scanText(textOf(b), p, opts.sharer));
  // Entries are scanned too (only matters when "Your entries" is switched on) and tagged by the file name.
  if (data !== undefined) scanFindings.push(...scanJson(data, 'your entries', opts.sharer));

  let size = htmlBytes.length + jsonOut.length + (mdBytes?.length ?? 0);
  for (const b of Object.values(programBytes)) size += b.length;
  const tooBig = size > LIMITS.maxDecodedTotal;
  const sizes: Array<{ path: string; size: number }> = [
    { path: 'page.html', size: htmlBytes.length }, ...(mdBytes ? [{ path: 'page.md', size: mdBytes.length }] : []),
    ...Object.entries(programBytes).map(([p, b]) => ({ path: p, size: b.length })),
  ];
  return {
    stagingDir, programFiles, pageJson: outJson, changes, notIncluded, entries, entriesData: data, size, tooBig,
    largeFiles: tooBig ? sizes.sort((a, b) => b.size - a.size).slice(0, 5) : [],
    scan: { blocked: scanFindings.filter((f) => f.tier === 'blocked'), asked: scanFindings.filter((f) => f.tier === 'asked') },
  };
}

/** Top-level page.json keys the assistant's wording pass may add or change. Anything else is a new field. */
const ASSISTANT_MAY_SET = new Set(['name', 'description', 'icon', 'customIcon', 'suggestedAutomations']);

/**
 * Re-check a staging folder after the assistant edited it (design 3.1 step 3).
 * WHY: the model improves wording only; the privacy guarantee is this deterministic check.
 * Fails when a file was added or turned into a link, a page.json key appeared, the connection lines
 * changed, the program set changed, or the scanner finds a key.
 */
export async function revalidateStaging(opts: {
  stagingDir: string; before: Pick<PrepareResult, 'programFiles' | 'pageJson'>; sharer: ScanContext;
}): Promise<{ ok: boolean; problems: string[]; blocked: ScanFinding[]; asked: ScanFinding[] }> {
  const problems: string[] = [];
  const allowed = new Set(['page.html', 'page.json', 'page.md', ...opts.before.programFiles]);
  const found: string[] = [];
  const walk = async (rel: string) => {
    for (const e of await fs.readdir(path.join(opts.stagingDir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) { problems.push(`${r} is a link`); continue; }
      if (e.isDirectory()) await walk(r); else found.push(r);
    }
  };
  await walk('');
  for (const f of found) if (!allowed.has(f)) problems.push(`${f} was added and cannot be shared`);

  let after: Record<string, unknown> | null = null;
  try { after = JSON.parse(await fs.readFile(path.join(opts.stagingDir, 'page.json'), 'utf8')); } catch { problems.push('page.json is missing or not JSON'); }
  if (after) {
    for (const k of Object.keys(after)) {
      if (!(k in opts.before.pageJson) && !ASSISTANT_MAY_SET.has(k)) problems.push(`page.json gained a "${k}" field`);
    }
    // WHY connections must be byte-equal: the sharer approved exactly these lines; wording help may not widen them.
    // (compared in canonical key order: the file on disk is canonical, the in-memory copy is not)
    if (canonicalPageJson({ c: after.connections ?? [] }) !== canonicalPageJson({ c: opts.before.pageJson.connections ?? [] })) problems.push('the connection lines were changed');
    if (JSON.stringify(after.programFiles ?? []) !== JSON.stringify(opts.before.programFiles)) problems.push('the program files list was changed');
    if (parseConnections(after.connections).length < (Array.isArray(after.connections) ? after.connections.length : 0)) problems.push('a connection line is no longer valid');
  }
  const findings: ScanFinding[] = [];
  for (const f of found.filter((x) => allowed.has(x))) {
    try { findings.push(...scanText(await fs.readFile(path.join(opts.stagingDir, f), 'utf8'), f, opts.sharer)); } catch { /* unreadable: caught above if it is a link */ } // benign: an unreadable file is already reported above when it is a link
  }
  const blocked = findings.filter((f) => f.tier === 'blocked');
  if (blocked.length) problems.push('a key or token was found');
  return { ok: problems.length === 0, problems, blocked, asked: findings.filter((f) => f.tier === 'asked') };
}

/** Remove one staging folder (when the popup closes) or all of them (app start). */
export async function removeStaging(stagingRoot: string, prepId?: string): Promise<void> {
  // WHY the id check: a prepId comes from a capability token, but never let one escape the staging root.
  if (prepId !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(prepId)) return;
  await fs.rm(prepId ? path.join(stagingRoot, prepId) : stagingRoot, { recursive: true, force: true });
}
