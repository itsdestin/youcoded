// IO shell for Conversation Store records (Phase 2a design §1). All disk access
// for records lives HERE; every DECISION (what a merge resolves to, what a
// conflict copy folds to) lives in store-core.ts (pure). This is the same
// pure-core / IO-shell split used by local-theme-synthesizer.ts.
//
// Records are one-file-per-conversation so the sync engine's generic
// conflict-copy policy stays out of our way (design decision 6) — and the
// healer below cleans up the rare record-level conflict copies it does produce.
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
  /** `at`: when the value was really set, for one that arrives from another device (default: now). */
  setFlag(provider: string, id: string, flag: string, value: boolean, at?: string): Promise<void>;
  setTitle(provider: string, id: string, title: string): Promise<void>;
  setNote(provider: string, id: string, note: string, at?: string): Promise<void>;
  remove(provider: string, id: string): Promise<boolean>;
  root(): string;
}

// The activity/metadata fields a caller can supply. `lastActive` decides how
// the merge RANKS the two sides (omit it for metadata-only upserts so they
// never masquerade as fresh activity) — but caller-provided metadata fields
// (projectName / originalPath / title / transcriptRef) are LOCAL TRUTH and
// always land regardless of merge ranking: the merge exists for cross-device
// convergence, not for arguing with the caller. `lastActive`/`device` are
// activity-coupled and stay merge-decided (a caller with newer activity lands
// them via the merge anyway).
export interface UpsertInput {
  id: string;
  provider: string;
  projectName?: string;
  originalPath?: string;
  title?: string;
  lastActive?: string;   // ISO — REQUIRED for activity updates; omitted for metadata-only
  device?: string;
  transcriptRef?: string;
  // Portable model reference (store-core.ts). An explicit local observation
  // lands post-merge without fabricating activity. Cross-device mergeRecords
  // ranking is unchanged. noteModelUsed must never seed a model-only record.
  lastUsedModel?: PortableModelRef;
}

// Epoch sentinel for lastActive on metadata-only seeds. Date.parse maps it to 0,
// so a seed always LOSES a "newest wins" merge against any real turn — a flag
// set before the first turn can never fabricate activity that outranks it.
const EPOCH = '1970-01-01T00:00:00.000Z';

// Quarantine marker the healer appends when it atomically CLAIMS a conflict
// copy (see heal()). Files carrying it are healer-private intermediates.
const HEALING_MARKER = '.healing-';
// '<id>.json.damaged-<uuid>': a canonical's unreadable bytes, set aside before
// a write replaced them (see mutateRecord). Kept, never read as a record.
const DAMAGED_MARKER = '.damaged-';

function originalConflictName(name: string): string {
  // WHY: device labels can contain the marker. Only a suffix after the record
  // extension is a healer claim, and discovery must agree with healing.
  if (isConflictCopyName(name)) return name;
  const h = name.lastIndexOf('.json' + HEALING_MARKER);
  return h < 0 ? name : name.slice(0, h + 5);
}

// SECURITY (review fix 1): `provider` and `id` become path segments, and this
// store sits near IPC/remote surfaces, so raw strings could traverse out of the
// store root ('../../escape'). Allowlist charset — letters, digits, dot,
// underscore, hyphen — contains no separators and no NUL; '.' and '..' are
// rejected exactly. CC ids are UUIDs, which pass untouched. Same house pattern
// as the artifacts GET/SAVE root-escape refusal.
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
// Windows reserved device names pass the charset check but map to DEVICES on
// older Windows ('con.json' → the console). Mirrors the module-private
// WINDOWS_RESERVED in sync-spaces/guards.ts:5 — keep the two in sync.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const isSafeSegment = (s: string) =>
  SAFE_SEGMENT_RE.test(s) && s !== '.' && s !== '..' && !WINDOWS_RESERVED.test(s);

export function createConversationStore(conversationsRoot: string): ConversationStore {
  const rootResolved = path.resolve(conversationsRoot);

  // Resolve <root>/<provider>, refusing anything that escapes the root.
  // The resolve+startsWith check is defense-in-depth behind the charset guard —
  // both must hold for a path to be used.
  function providerDir(provider: string): string {
    const dir = path.resolve(rootResolved, provider);
    if (!isSafeSegment(provider) || !dir.startsWith(rootResolved + path.sep)) {
      throw new Error(`conversation-store: invalid provider '${provider}'`);
    }
    return dir;
  }

  // Resolve <root>/<provider>/<id>.json with the same escape refusal for id.
  function recordPath(provider: string, id: string): string {
    const dir = providerDir(provider);
    const target = path.resolve(dir, `${id}.json`);
    if (!isSafeSegment(id) || !target.startsWith(dir + path.sep)) {
      throw new Error(`conversation-store: invalid conversation id '${id}'`);
    }
    return target;
  }

  // Build a full record from a partial. Missing string fields default to '' so
  // a record on disk never carries undefined. `lastActive` defaults to EPOCH
  // (see above) so metadata-only partials don't outrank real activity, and
  // `createdAt` is anchored to the supplied activity when present, else "now"
  // (a fresh conversation is born when we first see it).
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
      // Conditional: an absent lastUsedModel must leave the key OFF the fresh
      // record (matches parseRecord's absent-key convention), not `undefined`.
      ...(p.lastUsedModel ? { lastUsedModel: p.lastUsedModel } : {}),
    };
  }

  // Read-modify-write one record file atomically. The callback sees the parsed
  // on-disk record (null when absent) and returns the record to persist.
  //
  // mutateFileUnderLock gives read-modify-write atomicity under a mkdir lock:
  // the dev instance and the built app both point at the same ~/YouCoded, so
  // cross-process interleaving is a NORMAL state (same reasoning as the artifact
  // central index — a read-outside-then-write loses updates).
  async function mutateRecord(
    provider: string,
    id: string,
    fn: (onDisk: ConversationRecord | null) => ConversationRecord,
  ): Promise<ConversationRecord> {
    // recordPath validates provider + id and THROWS on traversal — this is the
    // single chokepoint every write path funnels through (review fix 1).
    const target = recordPath(provider, id);
    // mutateFileUnderLock also mkdirs the parent, but doing it here keeps the
    // "provider dir created on demand" guarantee obvious at the call site.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let result: ConversationRecord | undefined;
    // The mutate callback is SYNCHRONOUS (see cas-write.ts) — we compute the
    // next record and stringify it in one shot; the lock is held across the
    // whole read+compute+write.
    const committed = await mutateFileUnderLock(target, (onDisk) => {
      let existing = onDisk ? parseRecord(onDisk) : null;
      if (existing && (existing.id !== id || existing.provider !== provider)) existing = null;
      // WHY: bytes we cannot read as THIS record are evidence, not something to
      // overwrite — but refusing the write would freeze the conversation's
      // title/flags forever. Keep them in a sibling list() never reads as a
      // record, then continue as if the canonical were absent. Blank = nothing
      // to keep. Written inside the lock, before the replacement lands.
      if (!existing && onDisk !== null && onDisk.trim() !== '') {
        fs.writeFileSync(`${target}${DAMAGED_MARKER}${randomUUID()}`, onDisk);
      }
      result = fn(existing);
      return JSON.stringify(result, null, 2);
    });
    // mutateFileUnderLock returns false (and skips the write) when it can't
    // acquire the lock within its timeout. Throwing surfaces the rare
    // contention failure instead of silently returning a bogus record.
    if (!committed || !result) {
      throw new Error(`conversation-store: could not write ${provider}/${id} (lock timeout)`);
    }
    return result;
  }

  // Heal engine conflict copies for ONE record id: atomically CLAIM each copy
  // via quarantine-rename, fold the claimed content field-level into the
  // canonical record, then delete the quarantine files. Runs opportunistically
  // on the read paths (get/list) and before an upsert.
  //
  // WHY quarantine-rename (review fix 2): deleting a copy by its ORIGINAL name
  // races the sync engine — between our read and our unlink, another process's
  // heal can remove the copy and the engine can write NEW conflict content at
  // the very same name (its free-name probe sees the name free; the date suffix
  // is day-granular). Our unlink would then destroy unfolded data. Renaming to
  // '<copy>.healing-<pid>-<nonce>' gives every claim a private name,
  // including recovery of an old claim. Cleanup cannot delete a recreated copy;
  // the bytes actually claimed are revalidated before folding.
  // WHY a one-second listing memo (2026-09-26): heal runs before EVERY get/
  // upsert and lists the whole provider directory to look for conflict copies.
  // The launch repair does ~900 gets in a row on a big history — ~900 listings
  // of ~2,600 names. Listings made within a second of each other share one.
  // Heal is opportunistic already ("the next read retries"): a copy the sync
  // engine drops in during that second is healed by a later read, never lost.
  // Any change THIS store makes to the directory (claim, cleanup, remove)
  // forgets the listing at once, so a retry always sees its own claims.
  const LISTING_TTL_MS = 1000;
  const listings = new Map<string, { at: number; names: Promise<string[]> }>();
  function recentListing(dir: string): Promise<string[]> {
    const hit = listings.get(dir);
    if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.names;
    const names = fs.promises.readdir(dir);
    listings.set(dir, { at: Date.now(), names });
    // A failed listing is not remembered — the next heal asks again.
    names.catch(() => { if (listings.get(dir)?.names === names) listings.delete(dir); });
    return names;
  }

  async function heal(provider: string, id: string): Promise<void> {
    const dir = providerDir(provider);
    let names: string[];
    // The provider dir may not exist yet — nothing to heal.
    // WHY async (2026-09-26): listing a ~2,600-record directory synchronously
    // on each call was measured freezing the whole app ~0.85 s during the
    // launch repair (every window stalls).
    try { names = await recentListing(dir); } catch { return; }
    const baseName = `${id}.json`;

    const validated: { path: string; record: ConversationRecord }[] = [];
    for (const n of names) {
      // Recover old claims regardless of age/PID, without piling up suffixes.
      const original = originalConflictName(n);
      if (!isConflictCopyName(original) || extractConflictBase(original) !== baseName) continue;
      const full = path.join(dir, n);
      // WHY: read/parse failure is not proof of disposable data. Preflight
      // leaves unreadable or rejected claims in place; it does not prove the
      // bytes we actually claim, which are checked again after the rename.
      let peek: ConversationRecord | null;
      try { peek = parseRecord(await fs.promises.readFile(full, 'utf8')); } catch { continue; }
      if (!peek || peek.id !== id || peek.provider !== provider) continue;
      const quarantine = path.join(dir, original) + HEALING_MARKER + process.pid + '-' + randomUUID();
      // Our own rename changes the directory: a remembered listing is now wrong.
      listings.delete(dir);
      try { fs.renameSync(full, quarantine); } catch { continue; }
      // Another live healer may reclaim this private path. Never restore over
      // an original name that the sync engine may have recreated meanwhile.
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
        // WHY: remove() and the healer share this canonical lock. A removal
        // that ran while we waited deleted our claims; never seed from records
        // captured before the lock. Re-read bytes before selecting the fold.
        const current: ConversationRecord[] = [];
        for (const { path: q } of validated) {
          let record: ConversationRecord | null;
          try { record = parseRecord(fs.readFileSync(q, 'utf8')); } catch { continue; }
          if (!record || record.id !== id || record.provider !== provider) continue;
          current.push(record);
          folded.push(q);
        }
        if (current.length === 0) throw claimGone;
        // Fold over ORIGINAL inputs, including copies-only seeding.
        return foldConflictCopies(existing ?? current[0], existing ? current : current.slice(1));
      });
    } catch (e) {
      if (e === claimGone) return;
      throw e;
    }
    // Only successfully incorporated private paths are disposable. Failed
    // commits leave the claims as evidence; failed unlinks retry later.
    listings.delete(dir);
    for (const q of folded) {
      try { fs.unlinkSync(q); } catch { /* retained or reclaimed — retry later */ }
    }
  }

  return {
    root: () => conversationsRoot,

    async upsert(partial) {
      // Validate FIRST so a traversal id/provider throws before any disk work
      // (heal would otherwise silently no-op on a bad provider).
      recordPath(partial.provider, partial.id);
      // Fold away any conflict copies first so we merge into the true canonical.
      await heal(partial.provider, partial.id);
      const incoming = toRecord(partial);
      return mutateRecord(partial.provider, partial.id, (existing) => {
        if (!existing) return incoming;
        // Overlay the provided fields onto the existing record so mergeRecords
        // can rank the two sides by activity (lastActive is `incoming`'s —
        // EPOCH when the caller omitted it, so metadata-only never outranks).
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
        // Review fix 3 — LOCAL TRUTH: the merge ranks by activity, so a
        // metadata-only upsert (EPOCH lastActive) loses wholesale and every
        // provided field would silently vanish. Re-apply the caller's explicit
        // metadata POST-merge: these fields are facts the caller just observed,
        // not cross-device claims to arbitrate. lastActive/device deliberately
        // stay merge-decided (activity-coupled); title lands only when it's a
        // REAL name — non-empty AND not the literal 'Untitled' placeholder
        // (same rule as store-core's realTitle). Callers normally normalize
        // placeholders away, but the store is self-defending: a placeholder
        // must never clobber a real title.
        return {
          ...merged,
          // WHY: noteModelUsed writes without lastActive; the EPOCH overlay
          // loses to existing activity but this explicit local model must land.
          ...(partial.lastUsedModel !== undefined && { lastUsedModel: partial.lastUsedModel }),
          ...(partial.projectName !== undefined && { projectName: partial.projectName }),
          ...(partial.originalPath !== undefined && { originalPath: partial.originalPath }),
          ...(partial.transcriptRef !== undefined && { transcriptRef: partial.transcriptRef }),
          ...(partial.title && partial.title !== 'Untitled' ? { title: partial.title } : null),
        };
      });
    },

    async get(provider, id) {
      // Fail-soft reads (review fix 1): an invalid name can't address a record
      // — answer "not found", don't throw (reads promise to degrade, not break).
      if (!isSafeSegment(provider) || !isSafeSegment(id)) return null;
      // Heal-on-read is OPPORTUNISTIC (review fix 4): a contended/stale lock on
      // the canonical must not reject the read — serve the un-healed canonical
      // and let the next read retry (claimed quarantine files survive a failed
      // fold, so nothing is lost).
      try { await heal(provider, id); } catch { /* heal retries on next read */ }
      try {
        return parseRecord(await fs.promises.readFile(recordPath(provider, id), 'utf8'));
      } catch {
        // Missing file → null. (A corrupt file is handled by parseRecord
        // returning null above; either way we never delete on a read.)
        return null;
      }
    },

    async list(provider) {
      // Fail-soft reads: invalid provider → empty listing, never a throw.
      if (!isSafeSegment(provider)) return [];
      let dir: string;
      try { dir = providerDir(provider); } catch { return []; }
      let names: string[];
      // No provider dir → no conversations.
      // WHY async here and below (2026-09-26): list() runs on every Resume open
      // and every materialize sweep; ~2,600 synchronous record reads held the
      // main thread (and so every window) for their whole duration.
      try { names = await fs.promises.readdir(dir); } catch { return []; }
      // Heal any conflict copies (and stale quarantine files) found in this
      // listing pass, then read clean. Heal failures are swallowed per fix 4 —
      // a stuck lock on ONE record must not empty the whole list.
      for (const n of names) {
        // A stale quarantine name maps back to its original conflict-copy name.
        const original = originalConflictName(n);
        if (isConflictCopyName(original)) {
          const base = extractConflictBase(original);
          if (base) {
            try { await heal(provider, base.replace(/\.json$/, '')); }
            catch { /* opportunistic — next list retries */ }
          }
        }
      }
      // Re-read the dir (heal may have deleted copies) — guarded like the
      // first read: a dir that vanished mid-list yields [] not a crash.
      let finalNames: string[];
      try { finalNames = await fs.promises.readdir(dir); } catch { return []; }
      const wanted = finalNames.filter((n) => n.endsWith('.json') && !isConflictCopyName(n));
      // Bounded parallel reads (32 open at once — well under any descriptor
      // limit), kept in directory order so callers see the same sequence.
      const read = new Array<ConversationRecord | null>(wanted.length).fill(null);
      let next = 0;
      const worker = async () => {
        while (next < wanted.length) {
          const i = next++;
          try {
            // A corrupt record damages exactly ONE conversation, never the list.
            read[i] = parseRecord(await fs.promises.readFile(path.join(dir, wanted[i]), 'utf8'));
          } catch { /* unreadable file — skip */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(32, wanted.length) }, worker));
      return read.filter((r): r is ConversationRecord => r !== null);
    },

    async setFlag(provider, id, flag, value, at) {
      await mutateRecord(provider, id, (existing) => {
        // Seed a flag-only record when the conversation isn't on disk yet — a
        // flag can legitimately be set before the first turn is recorded.
        const base = existing ?? toRecord({ id, provider });
        const flags: Record<string, FlagState> = {
          ...base.flags,
          // Fresh updatedAt so this flag wins any future merge against an older
          // value for the same key.
          [flag]: { value, updatedAt: at ?? new Date().toISOString() },
        };
        return { ...base, flags };
      });
    },

    async setTitle(provider, id, title) {
      // Empty title is a no-op — never overwrite a real name with nothing, and
      // never seed an empty-titled record just to store "".
      if (!title) return;
      await mutateRecord(provider, id, (existing) => {
        const base = existing ?? toRecord({ id, provider });
        return { ...base, title };
      });
    },

    /**
     * Delete a record outright. Returns true if anything was removed.
     *
     * The ONLY destructive operation on this store, added 2026-07-18 for the
     * native phantom-record cleanup — nothing else deletes records, and nothing
     * else should without a comparably narrow justification. The deletion syncs
     * (the transport stages the whole tree), which is the point: the junk must
     * clear on every device, not just the one that noticed.
     *
     * WHY it also sweeps conflict copies and quarantine files: heal() seeds a
     * canonical FROM a conflict copy when none exists ("Without one (only
     * conflict copies exist): seed from the first copy"). Deleting the canonical
     * alone would let the very next get()/list() resurrect the record from a
     * surviving copy — the delete would look successful and silently undo itself.
     */
    async remove(provider, id) {
      if (!isSafeSegment(provider) || !isSafeSegment(id)) return false;
      let dir: string;
      try { dir = providerDir(provider); } catch { return false; }
      try { await fs.promises.access(dir); } catch { return false; }
      let removed = false;
      // WHY: a healer may have claimed a copy and be awaiting this same lock.
      // Delete the canonical and every currently present claim together; its
      // in-lock revalidation then refuses to recreate the removed record.
      const committed = await mutateFileUnderLock(recordPath(provider, id), () => {
        let names: string[];
        try { names = fs.readdirSync(dir); } catch { return null; }
        const baseName = `${id}.json`;
        const targets = names.filter((n) => {
          if (n === baseName) return true;
          const original = originalConflictName(n);
          return isConflictCopyName(original) && extractConflictBase(original) === baseName;
        });
        listings.delete(dir);
        for (const n of targets) {
          try { fs.unlinkSync(path.join(dir, n)); removed = true; }
          catch { /* already gone / raced another remover — treat as removed by someone */ }
        }
        return null; // no replacement record
      });
      if (!committed) throw new Error(`conversation-store: could not remove ${provider}/${id} (lock timeout)`);
      return removed;
    },

    async setNote(provider, id, note, at) {
      // Unlike setTitle, an EMPTY note is a valid value — clearing a note. So we
      // do not early-return on '' (that's how a user erases a note).
      await mutateRecord(provider, id, (existing) => {
        const base = existing ?? toRecord({ id, provider });
        return { ...base, note, noteUpdatedAt: at ?? new Date().toISOString() };
      });
    },
  };
}
