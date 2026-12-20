// src/main/conversations/tag-registry.ts
// IO shell for the tag registry (design §"Tag registry"). One JSON file per tag
// under <personalRoot>/Tags/. All disk access lives here; all DECISIONS live in
// tag-registry-core.ts. Uses the same mkdir-lock read-modify-write primitive and
// path-traversal guards as conversation-store.ts.
import { cleanedSetting } from '../mesh/control/settings';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import {
  StoredTag, TAG_SCHEMA_VERSION, parseTag, mergeTag, foldTagConflicts, normalizeLabel,
} from './tag-registry-core';
import { emitLocalRecordChange } from './record-changes';
import {
  TagColor, TagRecord, TAG_ID_PREFIX, DEFAULT_TAG_COLOR, isTagColor,
} from '../../shared/tags';

export interface TagRegistry {
  list(): Promise<TagRecord[]>;                 // non-deleted; archived included
  create(label: string, color: TagColor): Promise<TagRecord>;
  update(id: string, patch: { label?: string; color?: TagColor; archived?: boolean }): Promise<TagRecord>;
  delete(id: string): Promise<void>;
  root(): string;
}

// Same allowlist as conversation-store: id becomes a path segment.
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const isSafeId = (s: string) => SAFE_SEGMENT_RE.test(s) && s !== '.' && s !== '..';

const nowIso = () => new Date().toISOString();

function toPublic(t: StoredTag): TagRecord {
  return { id: t.id, label: t.label, color: t.color, archived: t.archived, createdAt: t.createdAt };
}

export function createTagRegistry(tagsRoot: string): TagRegistry {
  const rootResolved = path.resolve(tagsRoot);

  function tagPath(id: string): string {
    const target = path.resolve(rootResolved, `${id}.json`);
    if (!isSafeId(id) || !target.startsWith(rootResolved + path.sep)) {
      throw new Error(`tag-registry: invalid tag id '${id}'`);
    }
    return target;
  }

  // Read every *.json under the root, parse, drop nulls (corrupt), and FOLD
  // same-id files into one converged record. The synced git transport
  // materializes divergent cross-device edits as conflict-copy files
  // ("tag_<id> (from <device>, <date>).json") that carry the SAME internal id as
  // the canonical file. Left unfolded they'd surface as DUPLICATE tags — and a
  // delete-tombstone could be RESURRECTED by an older rename copy. Grouping by
  // the internal id (not filename) and folding each group through the tested
  // foldTagConflicts (field-level newest-wins, tombstone dominates, and
  // order-independent because mergeTag is commutative + associative) converges
  // every id to one record on read. Mirrors the project-registry / conversation-
  // store fold-on-read precedent; the copy files are left in place (rare, inert).
  async function readAll(): Promise<StoredTag[]> {
    let names: string[];
    try { names = fs.readdirSync(rootResolved); } catch { return []; }
    const groups = new Map<string, StoredTag[]>();
    for (const n of names) {
      if (!n.endsWith('.json') || n.endsWith('.tmp')) continue;
      try {
        const t = parseTag(fs.readFileSync(path.join(rootResolved, n), 'utf8'));
        if (!t) continue;
        const g = groups.get(t.id);
        if (g) g.push(t); else groups.set(t.id, [t]);
      } catch { /* unreadable — skip */ }
    }
    return [...groups.values()].map(([first, ...rest]) => foldTagConflicts(first, rest));
  }

  async function writeTag(next: StoredTag): Promise<void> {
    const committed = await mutateFileUnderLock(tagPath(next.id), (onDisk) => {
      const existing = onDisk ? parseTag(onDisk) : null;
      // Merge so a concurrent cross-process edit isn't clobbered.
      const merged = existing ? mergeTag(existing, next) : next;
      return JSON.stringify(merged, null, 2);
    });
    if (!committed) throw new Error(`tag-registry: could not write ${next.id} (lock timeout)`);
  }

  return {
    root: () => tagsRoot,

    async list() {
      return (await readAll())
        .filter((t) => !t.deleted)
        .sort((a, b) => a.label.localeCompare(b.label))
        .map(toPublic);
    },

    async create(label, color) {
      const clean = label.trim();
      if (!clean) throw new Error('tag-registry: blank label');
      // Reuse an existing non-archived tag with the same normalized label
      // instead of making a duplicate.
      const existing = (await readAll()).find(
        (t) => !t.deleted && !t.archived && normalizeLabel(t.label) === normalizeLabel(clean),
      );
      if (existing) return toPublic(existing);
      const at = nowIso();
      const tag: StoredTag = {
        schema: TAG_SCHEMA_VERSION,
        id: TAG_ID_PREFIX + randomUUID(),
        label: clean, labelUpdatedAt: at,
        color: isTagColor(color) ? color : DEFAULT_TAG_COLOR, colorUpdatedAt: at,
        archived: false, archivedUpdatedAt: at,
        deleted: false, deletedUpdatedAt: at,
        createdAt: at,
      };
      await writeTag(tag);
      // WHY announced here (record-changes.ts): the Mesh keeps the tag's definition in step on every device
      emitLocalRecordChange({ kind: 'tag', id: tag.id, fields: { label: tag.label, color: tag.color, archived: false } });
      return toPublic(tag);
    },

    async update(id, patch) {
      const target = tagPath(id);
      let result: StoredTag | undefined;
      const committed = await mutateFileUnderLock(target, (onDisk) => {
        const existing = onDisk ? parseTag(onDisk) : null;
        if (!existing) throw new Error(`tag-registry: no tag '${id}'`);
        const at = nowIso();
        const next: StoredTag = { ...existing };
        if (patch.label !== undefined) {
          const clean = patch.label.trim();
          if (!clean) throw new Error('tag-registry: blank label');
          next.label = clean; next.labelUpdatedAt = at;
        }
        if (patch.color !== undefined) {
          next.color = isTagColor(patch.color) ? patch.color : DEFAULT_TAG_COLOR;
          next.colorUpdatedAt = at;
        }
        if (patch.archived !== undefined) { next.archived = patch.archived; next.archivedUpdatedAt = at; }
        result = next;
        return JSON.stringify(next, null, 2);
      });
      if (!committed || !result) throw new Error(`tag-registry: could not update ${id}`);
      emitLocalRecordChange({ kind: 'tag', id, fields: { ...(patch.label !== undefined ? { label: result.label } : {}), ...(patch.color !== undefined ? { color: result.color } : {}), ...(patch.archived !== undefined ? { archived: result.archived } : {}) } });
      return toPublic(result);
    },

    async delete(id) {
      const committed = await mutateFileUnderLock(tagPath(id), (onDisk) => {
        const existing = onDisk ? parseTag(onDisk) : null;
        if (!existing) return null; // already gone — nothing to tombstone
        const at = nowIso();
        return JSON.stringify({ ...existing, deleted: true, deletedUpdatedAt: at }, null, 2);
      });
      if (!committed) throw new Error(`tag-registry: could not delete ${id}`);
      emitLocalRecordChange({ kind: 'tag', id, fields: { deleted: true } });
    },
  };
}

/**
 * Write what the Mesh says a tag is into its file here, WITHOUT announcing it (the file is only this device's copy of the Mesh's answer). Each given field is set to exactly that value and stamped `now`, so a stale copy the old sync left behind
 * loses its merge to it (mergeTag: newest wins per field). Writes nothing, and returns false, when the file already says this. A tag the file does not have yet is created, but only once a label is known (a tag with no name would show as blank).
 */
export async function applyRemoteTag(tagsRoot: string, id: string, fields: { label?: string; color?: string; archived?: boolean; deleted?: boolean }, now: number): Promise<boolean> {
  const rootResolved = path.resolve(tagsRoot);
  const target = path.resolve(rootResolved, `${id}.json`);
  if (!isSafeId(id) || !target.startsWith(rootResolved + path.sep)) throw new Error(`tag-registry: invalid tag id '${id}'`);
  await fs.promises.mkdir(rootResolved, { recursive: true });   // async: the main process never blocks (main-blocking-calls)
  const at = new Date(now).toISOString();
  let changed = false;
  const committed = await mutateFileUnderLock(target, (onDisk) => {
    const cur = onDisk ? parseTag(onDisk) : null;
    if (!cur && typeof fields.label !== 'string') return null;
    const next: StoredTag = cur ? { ...cur } : { schema: TAG_SCHEMA_VERSION, id, label: fields.label as string, labelUpdatedAt: at, color: DEFAULT_TAG_COLOR, colorUpdatedAt: at, archived: false, archivedUpdatedAt: at, deleted: false, deletedUpdatedAt: at, createdAt: at };
    if (!cur) changed = true;
    // WHY the stored form is compared too (2026-12-19): the Mesh's copy of a label is the cleaned one; the same label must not be rewritten (and re-announced) at every start
    if (typeof fields.label === 'string' && fields.label !== next.label && fields.label !== cleanedSetting('label', next.label)) { next.label = fields.label; next.labelUpdatedAt = at; changed = true; }
    if (typeof fields.color === 'string' && isTagColor(fields.color) && fields.color !== next.color) { next.color = fields.color; next.colorUpdatedAt = at; changed = true; }
    if (typeof fields.archived === 'boolean' && fields.archived !== next.archived) { next.archived = fields.archived; next.archivedUpdatedAt = at; changed = true; }
    if (fields.deleted === true && !next.deleted) { next.deleted = true; next.deletedUpdatedAt = at; changed = true; }
    return changed ? JSON.stringify(next, null, 2) : null;
  });
  if (!committed) throw new Error(`tag-registry: could not write ${id} (lock timeout)`);
  return changed;
}

/** Every tag this device holds, as the Mesh's fields and the time each was last set (for the one-time import into the Mesh): nothing is written. Deleted tags are included (their tombstone must travel). */
export async function readTagsForImport(tagsRoot: string): Promise<Array<{ id: string; fields: Array<{ field: 'label' | 'color' | 'archived' | 'deleted'; value: string | boolean; at: number }> }>> {
  let names: string[]; try { names = await fs.promises.readdir(path.resolve(tagsRoot)); } catch { return []; }   // benign: no Tags folder means nothing to import
  const groups = new Map<string, StoredTag[]>();
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try { const t = parseTag(await fs.promises.readFile(path.join(path.resolve(tagsRoot), n), 'utf8')); if (t) (groups.get(t.id) ?? groups.set(t.id, []).get(t.id)!).push(t); } catch { /* benign: an unreadable tag file is skipped, as list() skips it */ }
  }
  const ms = (iso: string): number => { const v = Date.parse(iso); return Number.isNaN(v) ? 0 : v; };
  return [...groups.values()].map(([first, ...rest]) => foldTagConflicts(first, rest)).map((t) => ({
    id: t.id,
    fields: [
      { field: 'label' as const, value: t.label, at: ms(t.labelUpdatedAt) }, { field: 'color' as const, value: t.color, at: ms(t.colorUpdatedAt) },
      // WHY archived goes in whatever its value (2026-12-19): only true was imported, so a tag this device had UNARCHIVED after the Mesh said archived was put back by the next start. The import compares times per field (mesh-records-bridge putField).
      { field: 'archived' as const, value: t.archived, at: ms(t.archivedUpdatedAt) },
      ...(t.deleted ? [{ field: 'deleted' as const, value: true, at: ms(t.deletedUpdatedAt) }] : []),
    ],
  }));
}
