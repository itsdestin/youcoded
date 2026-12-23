// Draft stash, the safety net under the unsaved-changes guards. Many layout changes unmount
// the drawer without meaning "leave this file", so an unmount while dirty stashes the draft
// here and the next mount of that file restores it, with edit mode and concurrency token.
//
// Per window while the app runs (a disk copy serves the next run: draft-recovery.ts); cleared on save / cancel /
// discard / use-disk. A parked draft holds an unsaved
// mark so the refused-quit prompt lists it, until it is back in an editor (settleDraft).
import { canonicalize } from '../../../shared/artifacts/canonicalize';
import { holdUnsavedEditor } from '../../state/unsaved-editors';
import { clearRecoveryDraft, readRecoveryDraft, writeRecoveryDraft } from '../../state/draft-recovery';

export interface StashedDraft {
  draft: string;
  /** Concurrency token from when editing began: a save after restore still detects a conflict. */
  mtimeMs: number | null;
  /** The file's name (no folder), for the refused-quit prompt. */
  name?: string;
  /** Whether the file could still take the draft (the editor's own edit rules). */
  available?: () => Promise<import('../../state/unsaved-editors').DraftFileStatus>;
  /** Save the draft to its file from the refused-quit prompt. */
  save?: (o?: import('../../state/unsaved-editors').ParkedSaveOptions) => Promise<import('../../state/unsaved-editors').ParkedSaveResult>;
}

interface Parked { entry: StashedDraft; taken: boolean; release: () => void }
const stash = new Map<string, Parked>();

export function draftKey(projectRoot: string, artifactId: string): string {
  return canonicalize(projectRoot, null) + '|' + artifactId;
}

/** Journal live edits too: a crashing renderer never runs its unmount stash. */
export function rememberDraft(key: string, entry: StashedDraft): void {
  writeRecoveryDraft(`file:${key}`, { text: entry.draft, mtimeMs: entry.mtimeMs, name: entry.name });
}

export function stashDraft(key: string, entry: StashedDraft): void {
  rememberDraft(key, entry);
  const had = stash.get(key);
  if (had) { had.entry = entry; had.taken = false; return; }
  const release = holdUnsavedEditor({
    name: entry.name ?? 'A file',
    parked: {
      available: () => stash.get(key)?.entry.available?.() ?? Promise.resolve('gone' as const),
      save: (o) => stash.get(key)?.entry.save?.(o) ?? Promise.resolve({ error: "YouCoded couldn't save this file." }),
    },
    discard: () => clearDraft(key),
  });
  stash.set(key, { entry, taken: false, release });
}

/** Hand the parked draft to the editor opening its file. It stays parked until settleDraft;
 *  a second consumer meanwhile gets nothing. */
export function takeDraft(key: string): StashedDraft | undefined {
  const p = stash.get(key);
  if (!p) {
    const recovered = readRecoveryDraft(`file:${key}`);
    return recovered ? { draft: recovered.text, mtimeMs: recovered.mtimeMs ?? null, name: recovered.name } : undefined;
  }
  if (p.taken) return undefined;
  p.taken = true;
  return p.entry;
}

/** The editor applied the taken draft (drop it) — or could not (keep it parked). */
export function settleDraft(key: string, applied: boolean): void {
  const p = stash.get(key);
  if (!p || !p.taken) return;
  if (!applied) { p.taken = false; return; }
  stash.delete(key);
  p.release();
}

export function clearDraft(key: string): void {
  clearRecoveryDraft(`file:${key}`);
  const p = stash.get(key);
  stash.delete(key);
  p?.release();
}
