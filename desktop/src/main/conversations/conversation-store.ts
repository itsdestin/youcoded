// Disk access for Conversation Store records. Merge and conflict-fold decisions live in store-core.ts (pure).
// One file per conversation, so the sync engine's conflict copies stay per record (healed below).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import {
  ConversationRecord,
  RECORD_SCHEMA_VERSION,
  parseRecord,
  mergeRecords,
  isConflictCopyName,
  extractConflictBase,
  foldConflictCopies,
  FlagState,
  PortableModelRef,
} from './store-core';

export interface ConversationStore {
  upsert(partial: UpsertInput): Promise<ConversationRecord>;
  get(provider: string, id: string): Promise<ConversationRecord | null>;
  list(provider: string): Promise<ConversationRecord[]>;
  setFlag(provider: string, id: string, flag: string, value: boolean): Promise<void>;
  setTitle(provider: string, id: string, title: string): Promise<void>;
  setNote(provider: string, id: string, note: string): Promise<void>;
  root(): string;
}

// `lastActive` decides how the merge ranks the two sides: omit it for metadata-only upserts.
// Supplied projectName / originalPath / title / transcriptRef / lastUsedModel are local truth and land
// whatever the ranking; `lastActive` and `device` stay merge-decided.
export interface UpsertInput {
  id: string;
  provider: string;
  projectName?: string;
  originalPath?: string;
  title?: string;
  lastActive?: string;   // ISO — REQUIRED for activity updates; omitted for metadata-only
  device?: string;
  transcriptRef?: string;
  // noteModelUsed must never seed a model-only record.
  lastUsedModel?: PortableModelRef;
}

// lastActive for metadata-only seeds: parses to 0, so a seed never outranks a real turn.
const EPOCH = '1970-01-01T00:00:00.000Z';

// Healer-private suffix added when it claims a conflict copy by rename (see heal()).
const HEALING_MARKER = '.healing-';
// '<id>.json.damaged-<uuid>': unreadable canonical bytes kept before a write replaces them.
const DAMAGED_MARKER = '.damaged-';

function originalConflictName(name: string): string {
  // WHY: device labels can contain the marker; only a suffix after '.json' is a healer claim.
  if (isConflictCopyName(name)) return name;
  const h = name.lastIndexOf('.json' + HEALING_MARKER);
  return h < 0 ? name : name.slice(0, h + 5);
}

// SECURITY: `provider` and `id` become path segments and are reachable from IPC/remote, so allowlist
// the charset (no separators or NUL) and reject '.' and '..'.
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
// Windows maps these names to devices ('con.json'). Keep in sync with sync-spaces/guards.ts.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const isSafeSegment = (s: string) =>
  SAFE_SEGMENT_RE.test(s) && s !== '.' && s !== '..' && !WINDOWS_RESERVED.test(s);

export function createConversationStore(conversationsRoot: string): ConversationStore {
  const rootResolved = path.resolve(conversationsRoot);

  // Resolve <root>/<provider>, refusing anything that escapes the root (both checks must hold).
  function providerDir(provider: string): string {
    const dir = path.resolve(rootResolved, provider);
    if (!isSafeSegment(provider) || !dir.startsWith(rootResolved + path.sep)) {
      throw new Error(`conversation-store: invalid provider '${provider}'`);
    }
    return dir;
  }

  // Same escape refusal for id.
  function recordPath(provider: string, id: string): string {
    const dir = providerDir(provider);
    const target = path.resolve(dir, `${id}.json`);
    if (!isSafeSegment(id) || !target.startsWith(dir + path.sep)) {
      throw new Error(`conversation-store: invalid conversation id '${id}'`);
    }
    return target;
  }

  // Missing strings default to '' so a record on disk never carries undefined.
  function toRecord(p: UpsertInput): ConversationRecord {
    const la = p.lastActive ?? EPOCH;
    return {
      schema: RECORD_SCHEMA_VERSION,
      id: p.id,
      provider: p.provider,
      projectName: p.projectName ?? '',
      originalPath: p.originalPath ?? '',
      title: p.title ?? '',
      lastActive: la,
      device: p.device ?? '',
      flags: {},
      transcriptRef: p.transcriptRef ?? '',
      createdAt: p.lastActive ?? new Date().toISOString(),
      note: '',
      noteUpdatedAt: p.lastActive ?? new Date().toISOString(),
      // An absent lastUsedModel must leave the key off (as parseRecord does), not set `undefined`.
      ...(p.lastUsedModel ? { lastUsedModel: p.lastUsedModel } : {}),
    };
  }

  // Read-modify-write one record under a lock: the dev and built apps share ~/YouCoded, so
  // cross-process interleaving is normal. `fn` gets null when the record is absent or unreadable.
  async function mutateRecord(
    provider: string,
    id: string,
    fn: (onDisk: ConversationRecord | null) => ConversationRecord,
  ): Promise<ConversationRecord> {
    // Throws on traversal; every write path goes through here.
    const target = recordPath(provider, id);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let result: ConversationRecord | undefined;
    const committed = await mutateFileUnderLock(target, (onDisk) => {
      let existing = onDisk ? parseRecord(onDisk) : null;
      if (existing && (existing.id !== id || existing.provider !== provider)) existing = null;
      // WHY: bytes we cannot read as this record are kept aside, not overwritten (refusing the write
      // would freeze title/flags forever). Written inside the lock, before the replacement lands.
      if (!existing && onDisk !== null && onDisk.trim() !== '') {
        fs.writeFileSync(`${target}${DAMAGED_MARKER}${randomUUID()}`, onDisk);
      }
      result = fn(existing);
      return JSON.stringify(result, null, 2);
    });
    // false = lock timeout, write skipped: throw rather than return a bogus record.
    if (!committed || !result) {
      throw new Error(`conversation-store: could not write ${provider}/${id} (lock timeout)`);
    }
    return result;
  }

  // Fold engine conflict copies of one id into the canonical record.
  // WHY claim by rename: the sync engine can write new content at a copy's original name between
  // our read and unlink, so deleting by that name would destroy unfolded data.
  // WHY the one-second listing memo: heal runs before every get/upsert, and relisting thousands of
  // names each time is slow. A copy that lands meanwhile is healed later; our own changes drop it.
  const LISTING_TTL_MS = 1000;
  const listings = new Map<string, { at: number; names: Promise<string[]> }>();
  function recentListing(dir: string): Promise<string[]> {
    const hit = listings.get(dir);
    if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.names;
    const names = fs.promises.readdir(dir);
    listings.set(dir, { at: Date.now(), names });
    // A failed listing is not remembered.
    names.catch(() => { if (listings.get(dir)?.names === names) listings.delete(dir); });
    return names;
  }

  async function heal(provider: string, id: string): Promise<void> {
    const dir = providerDir(provider);
    let names: string[];
    // Async: listing a large directory synchronously froze every window.
    try { names = await recentListing(dir); } catch { return; }
    const baseName = `${id}.json`;

    const validated: { path: string; record: ConversationRecord }[] = [];
    for (const n of names) {
      // Old claims are recovered regardless of age/PID, without piling up suffixes.
      const original = originalConflictName(n);
      if (!isConflictCopyName(original) || extractConflictBase(original) !== baseName) continue;
      const full = path.join(dir, n);
      // WHY: a read/parse failure does not prove the data is disposable; leave the file in place.
      // The claimed bytes are checked again after the rename.
      let peek: ConversationRecord | null;
      try { peek = parseRecord(await fs.promises.readFile(full, 'utf8')); } catch { continue; }
      if (!peek || peek.id !== id || peek.provider !== provider) continue;
      const quarantine = path.join(dir, original) + HEALING_MARKER + process.pid + '-' + randomUUID();
      // Our own rename changes the directory: a remembered listing is now wrong.
      listings.delete(dir);
      try { fs.renameSync(full, quarantine); } catch { continue; }
      // Never restore over the original name: the sync engine may have recreated it.
      let record: ConversationRecord | null;
      try { record = parseRecord(await fs.promises.readFile(quarantine, 'utf8')); } catch { continue; }
      if (!record || record.id !== id || record.provider !== provider) continue;
      validated.push({ path: quarantine, record });
    }
    if (validated.length === 0) return;
    const folded: string[] = [];
    const claimGone = new Error('conversation-store: claims removed before healing');
    try {
      await mutateRecord(provider, id, (existing) => {
        // WHY: another healer may have folded and deleted these claims while we waited for the
        // lock, so re-read them; never seed from the earlier read.
        const current: ConversationRecord[] = [];
        for (const { path: q } of validated) {
          let record: ConversationRecord | null;
          try { record = parseRecord(fs.readFileSync(q, 'utf8')); } catch { continue; }
          if (!record || record.id !== id || record.provider !== provider) continue;
          current.push(record);
          folded.push(q);
        }
        if (current.length === 0) throw claimGone;
        // Copies-only case: seed from the first and fold the rest.
        return foldConflictCopies(existing ?? current[0], existing ? current : current.slice(1));
      });
    } catch (e) {
      if (e === claimGone) return;
      throw e;
    }
    // Delete only what was folded in; a failed commit leaves the claims in place.
    listings.delete(dir);
    for (const q of folded) {
      try { fs.unlinkSync(q); } catch { /* retained or reclaimed — retry later */ }
    }
  }

  return {
    root: () => conversationsRoot,

    async upsert(partial) {
      // Validate first: heal would silently no-op on a bad provider.
      recordPath(partial.provider, partial.id);
      // Heal first so we merge into the true canonical.
      await heal(partial.provider, partial.id);
      const incoming = toRecord(partial);
      return mutateRecord(partial.provider, partial.id, (existing) => {
        if (!existing) return incoming;
        // Overlay the supplied fields; `lastActive` is EPOCH when omitted.
        const overlay: ConversationRecord = {
          ...existing,
          ...(partial.projectName !== undefined && { projectName: partial.projectName }),
          ...(partial.originalPath !== undefined && { originalPath: partial.originalPath }),
          ...(partial.title !== undefined && { title: partial.title }),
          ...(partial.device !== undefined && { device: partial.device }),
          ...(partial.transcriptRef !== undefined && { transcriptRef: partial.transcriptRef }),
          ...(partial.lastUsedModel !== undefined && { lastUsedModel: partial.lastUsedModel }),
          lastActive: incoming.lastActive,
        };
        const merged = mergeRecords(existing, overlay);
        // A metadata-only upsert loses the merge wholesale, so re-apply the caller's fields after it.
        // A blank or 'Untitled' title must never clobber a real one.
        return {
          ...merged,
          // noteModelUsed writes without lastActive.
          ...(partial.lastUsedModel !== undefined && { lastUsedModel: partial.lastUsedModel }),
          ...(partial.projectName !== undefined && { projectName: partial.projectName }),
          ...(partial.originalPath !== undefined && { originalPath: partial.originalPath }),
          ...(partial.transcriptRef !== undefined && { transcriptRef: partial.transcriptRef }),
          ...(partial.title && partial.title !== 'Untitled' ? { title: partial.title } : null),
        };
      });
    },

    async get(provider, id) {
      // Reads fail soft: an invalid name is "not found", not a throw.
      if (!isSafeSegment(provider) || !isSafeSegment(id)) return null;
      // A stuck lock must not reject the read; claimed files survive a failed fold and are retried.
      try { await heal(provider, id); } catch { /* heal retries on next read */ }
      try {
        return parseRecord(await fs.promises.readFile(recordPath(provider, id), 'utf8'));
      } catch {
        // Missing file. Never delete on a read.
        return null;
      }
    },

    async list(provider) {
      // Fail soft: invalid provider lists nothing.
      if (!isSafeSegment(provider)) return [];
      let dir: string;
      try { dir = providerDir(provider); } catch { return []; }
      let names: string[];
      // Async here and below: thousands of synchronous reads would stall every window.
      try { names = await fs.promises.readdir(dir); } catch { return []; }
      // Heal first. A stuck lock on one record must not empty the whole list.
      for (const n of names) {
        // A claimed (.healing-) name maps back to its conflict-copy name.
        const original = originalConflictName(n);
        if (isConflictCopyName(original)) {
          const base = extractConflictBase(original);
          if (base) {
            try { await heal(provider, base.replace(/\.json$/, '')); }
            catch { /* opportunistic — next list retries */ }
          }
        }
      }
      // Re-read the dir: heal may have deleted copies.
      let finalNames: string[];
      try { finalNames = await fs.promises.readdir(dir); } catch { return []; }
      const wanted = finalNames.filter((n) => n.endsWith('.json') && !isConflictCopyName(n));
      // Bounded parallel reads, kept in directory order.
      const read = new Array<ConversationRecord | null>(wanted.length).fill(null);
      let next = 0;
      const worker = async () => {
        while (next < wanted.length) {
          const i = next++;
          try {
            // A corrupt record loses one conversation, never the list.
            read[i] = parseRecord(await fs.promises.readFile(path.join(dir, wanted[i]), 'utf8'));
          } catch { /* unreadable file — skip */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(32, wanted.length) }, worker));
      return read.filter((r): r is ConversationRecord => r !== null);
    },

    async setFlag(provider, id, flag, value) {
      await mutateRecord(provider, id, (existing) => {
        // A flag can be set before the first turn is recorded.
        const base = existing ?? toRecord({ id, provider });
        const flags: Record<string, FlagState> = {
          ...base.flags,
          // Fresh updatedAt so this value wins a later merge.
          [flag]: { value, updatedAt: new Date().toISOString() },
        };
        return { ...base, flags };
      });
    },

    async setTitle(provider, id, title) {
      // Never blank a real title or seed a record just to store "".
      if (!title) return;
      await mutateRecord(provider, id, (existing) => {
        const base = existing ?? toRecord({ id, provider });
        return { ...base, title };
      });
    },

    async setNote(provider, id, note) {
      // An empty note is valid: it is how a user clears one.
      await mutateRecord(provider, id, (existing) => {
        const base = existing ?? toRecord({ id, provider });
        return { ...base, note, noteUpdatedAt: new Date().toISOString() };
      });
    },
  };
}
