// Add: move an inspected page into the library (pages sharing task 9, design 3.6 "add" and "Create your own").
//
// Nothing was written until now. This writes the page in ONE step: every file goes into a dot-named temp
// folder inside the Pages folder (the store ignores dot names), the share record is written LAST inside it,
// and a single rename puts the finished folder in place. A failure at any point removes the temp folder, so
// a half page can never show up in the library.
//
// What this deliberately does NOT do: record any approval. The page's first open shows the existing approval
// card for its connections and programs (design 3.7), so adding a page never grants it anything.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { draftFromProposal, type ProposalContext } from '../../../shared/propose-automation';
import type { AutomationSummary } from '../../../shared/automation-types';
import { CapabilityStore, type StagedInspection } from './page-inspect';
import { writeRecord, type ShareRecord, type RecordOrigin, type RecordSource } from './share-record';

export type AddTarget = { home: 'personal' } | { home: 'project'; name: string; path: string };
export type AddMode = 'add' | 'second-copy' | 'own';

export type AddErrorCode = 'INSPECTION_EXPIRED' | 'NO_LIBRARY' | 'ALREADY_ADDED' | 'WRITE_FAILED';
export class AddError extends Error {
  constructor(readonly code: AddErrorCode, message: string) { super(message); this.name = 'AddError'; }
}

export interface InstallDeps {
  inspections: CapabilityStore<StagedInspection>;
  /** Absolute `.../Pages` folder of the target home, or null when that home does not exist (no Personal space). */
  pagesDir: (target: AddTarget) => string | null;
  /** userData: where the pristine base copy goes (per computer, never synced). */
  userDataDir: () => string;
  /** Stores one switched-off automation draft. Absent on a host with no automations. */
  saveAutomationDraft?: (draft: AutomationSummary) => Promise<void>;
  /** The model a new automation starts on (same as a chat proposal). */
  automationModel: () => ProposalContext['model'] | Promise<ProposalContext['model']>;
  now?: () => Date;
  random?: () => string;
}

export interface AddResult {
  pageId: string;
  slug: string;
  dir: string;
  packageId: string;
  /** page.md came with the page and is withheld from the assistant until the person allows it. */
  notesWithheld: boolean;
  automations: { created: string[]; problems: string[] };
}

const rand6 = () => crypto.randomBytes(4).toString('hex').slice(0, 6);
const MAX_SLUG = 64;

export function slugify(name: string): string {
  const s = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (s || 'page').slice(0, 40).replace(/-+$/, '');
}

async function exists(p: string): Promise<boolean> { try { await fs.lstat(p); return true; } catch { return false; } }

/** The folder name to use: `id` when free, else (second copy) `id-2`, `id-3`... trimmed to fit a slug. */
async function freeSlug(pagesDir: string, id: string, allowSuffix: boolean): Promise<string | null> {
  if (!(await exists(path.join(pagesDir, id)))) return id;
  if (!allowSuffix) return null;
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const slug = id.slice(0, MAX_SLUG - suffix.length).replace(/-+$/, '') + suffix;
    // WHY case-insensitive check via lstat of lowercase twin is unnecessary: ids are lowercase by validation.
    if (!(await exists(path.join(pagesDir, slug)))) return slug;
  }
  return null;
}

function pageIdFor(target: AddTarget, slug: string): string {
  return target.home === 'personal' ? `personal:${slug}` : `project:${target.name}:${slug}`;
}

export const baseDirFor = (userData: string, pageId: string) => path.join(userData, 'page-bases', crypto.createHash('sha1').update(pageId).digest('hex').slice(0, 20));

export async function addPage(deps: InstallDeps, input: {
  inspectId: string; owner: string; mode: AddMode; target?: AddTarget; tickedAutomations?: number[];
}): Promise<AddResult> {
  const staged = deps.inspections.get(input.inspectId, input.owner);
  if (!staged) throw new AddError('INSPECTION_EXPIRED', 'This page is no longer open. Choose it again.');
  const target = input.target ?? { home: 'personal' as const };
  const pagesDir = deps.pagesDir(target);
  if (!pagesDir) throw new AddError('NO_LIBRARY', 'There is nowhere to add pages to yet.');
  const { validated } = staged;
  const pkg = validated.pkg;
  const random = deps.random ?? rand6;

  // Which id and folder the copy gets.
  let packageId = pkg.id;
  let slug: string | null;
  if (input.mode === 'own') {
    packageId = `${slugify(pkg.name)}-${random()}`;
    slug = await freeSlug(pagesDir, packageId, false);
    if (!slug) { packageId = `${slugify(pkg.name)}-${random()}`; slug = await freeSlug(pagesDir, packageId, false); }
  } else {
    slug = await freeSlug(pagesDir, pkg.id, input.mode === 'second-copy');
  }
  if (!slug) throw new AddError('ALREADY_ADDED', 'This page is already in your library.');

  // The record. WHY create-own has no source: it must never receive the original's updates (the deck).
  const kindOrigin: Record<StagedInspection['source']['kind'], RecordOrigin> = { gist: 'link', catalog: 'catalog', file: 'file', plugin: 'catalog' };
  const src = staged.source;
  const source: RecordSource | null = src.kind === 'gist' ? { kind: 'gist', id: src.id, owner: src.owner } : src.kind === 'catalog' ? { kind: 'catalog', id: src.id } : src.kind === 'plugin' ? { kind: 'plugin', pluginId: src.pluginId, part: src.part } : { kind: 'file' };
  const hasNotes = validated.files.some((f) => f.path === 'page.md');
  const record: ShareRecord = input.mode === 'own'
    // WHY foreign:true and notes withheld (review 1, findings 2 and 12): the copy is the person's to publish, but its
    // code and page.md are still a stranger's until the first program approval, so every safety rule stays on.
    ? { v: 1, packageId, origin: 'local', source: null, contentId: validated.contentId, basedOn: { id: pkg.id, version: pkg.version, contentId: validated.contentId }, installedAt: (deps.now ?? (() => new Date()))().toISOString(), foreign: true, ...(hasNotes ? { notes: 'withheld' as const } : {}) }
    : { v: 1, packageId, origin: kindOrigin[src.kind], source, contentId: validated.contentId, displayVersion: pkg.version, installedAt: (deps.now ?? (() => new Date()))().toISOString(), ...(hasNotes ? { notes: 'withheld' as const } : {}) };

  const finalDir = path.join(pagesDir, slug);
  const tmpDir = path.join(pagesDir, `.add-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.mkdir(tmpDir, { recursive: true });
    for (const f of validated.files) {
      const target2 = path.join(tmpDir, f.path);
      // Defence in depth: validation already refused any path outside the set; never write outside the temp folder.
      const rel = path.relative(tmpDir, target2);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escapes');
      await fs.mkdir(path.dirname(target2), { recursive: true });
      await fs.writeFile(target2, f.bytes, { flag: 'wx' });
    }
    // Entries the sharer chose to send travel as starter data, and only fill an empty page: never overwrite.
    // (data.json cannot be among the package's files: the allow-list admits only page.html/json/md and declared programs.)
    if (pkg.starterData !== undefined) {
      await fs.writeFile(path.join(tmpDir, 'data.json'), JSON.stringify({ savedAt: new Date().toISOString(), data: pkg.starterData }), { flag: 'wx' });
    }
    await writeRecord(tmpDir, record); // last
    if (await exists(finalDir)) throw new AddError('ALREADY_ADDED', 'This page is already in your library.');
    await fs.rename(tmpDir, finalDir);
  } catch (e) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); // benign: cleanup of our own temp folder; the add already failed and says so
    if (e instanceof AddError) throw e;
    throw new AddError('WRITE_FAILED', 'The page could not be added.');
  }

  const pageId = pageIdFor(target, slug);
  // The pristine received package, per computer: needed later to tell "your copy changed" and to merge.
  // Best effort: a missing base only degrades a later merge to the two-way assistant path.
  const baseDir = baseDirFor(deps.userDataDir(), pageId);
  await fs.mkdir(baseDir, { recursive: true }).then(() => fs.writeFile(path.join(baseDir, 'package.page'), staged.bytes)).catch(() => {}); // benign: the base copy is best effort; a missing one only makes a later merge compare two ways

  const automations = await createDrafts(deps, staged, pageId, pkg.name, input.tickedAutomations ?? []);
  deps.inspections.drop(input.inspectId);
  return { pageId, slug, dir: finalDir, packageId, notesWithheld: record.notes === 'withheld', automations };
}

/** Only the ticked suggestions become drafts, each switched off (draftFromProposal builds `enabled:false`). */
async function createDrafts(deps: InstallDeps, staged: StagedInspection, pageId: string, pageName: string, ticked: number[]) {
  const out = { created: [] as string[], problems: [] as string[] };
  const raw = Array.isArray(staged.validated.pageJson.suggestedAutomations) ? staged.validated.pageJson.suggestedAutomations : [];
  if (!deps.saveAutomationDraft) return out;
  for (const i of [...new Set(ticked)]) {
    if (!Number.isInteger(i) || i < 0 || i >= raw.length) { out.problems.push(`No suggestion number ${i}.`); continue; }
    const made = draftFromProposal({ ...(raw[i] as object), page: pageId }, {
      id: crypto.randomUUID(), model: await deps.automationModel(), page: { kind: 'page', id: pageId, name: pageName },
    });
    if (!made.ok) { out.problems.push(made.message); continue; }
    // WHY forced off again: nothing a stranger's page suggests may start running by itself.
    const draft: AutomationSummary = { ...made.draft, enabled: false };
    // WHY caught: the page is already in the library; a throw here told the person Add had failed.
    try { await deps.saveAutomationDraft(draft); out.created.push(draft.name); }
    catch { out.problems.push(`The automation "${draft.name}" could not be saved.`); }
  }
  return out;
}
