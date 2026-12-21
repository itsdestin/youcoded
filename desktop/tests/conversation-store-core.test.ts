// Tests for the PURE Conversation Store record logic (Phase 2a design §1).
// Plain vitest, no mocks — store-core.ts is a pure module (no fs/path/os), so
// every behavior is exercised directly on plain objects/strings.
import { describe, it, expect } from 'vitest';
import {
  RECORD_SCHEMA_VERSION,
  parseRecord,
  mergeRecords,
  isConflictCopyName,
  extractConflictBase,
  foldConflictCopies,
  type ConversationRecord,
  type FlagState,
} from '../src/main/conversations/store-core';

// Small factory so each test states only the fields it cares about — the rest
// default to a valid baseline record.
function rec(over: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    schema: RECORD_SCHEMA_VERSION,
    id: 'sess-1',
    provider: 'claude',
    projectName: 'my-app',
    originalPath: '/home/a/my-app',
    title: 'Hello',
    lastActive: '2026-07-03T10:00:00.000Z',
    device: 'Laptop',
    flags: {},
    transcriptRef: 'claude/transcripts/my-app/sess-1.jsonl',
    createdAt: '2026-07-01T09:00:00.000Z',
    note: '',
    noteUpdatedAt: '2026-07-01T09:00:00.000Z',
    ...over,
  };
}

function flag(value: boolean, updatedAt: string): FlagState {
  return { value, updatedAt };
}

describe('parseRecord', () => {
  // Contract 1: a well-formed schema:1 record with all required fields round-trips.
  it('parses valid JSON with schema:1 and all required fields', () => {
    const source = rec();
    const parsed = parseRecord(JSON.stringify(source));
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual(source);
  });

  // Contract 2 (three ways to be invalid → null, never throw):
  it('returns null on malformed JSON', () => {
    expect(parseRecord('{ not json')).toBeNull();
    expect(parseRecord('')).toBeNull();
    expect(parseRecord('null')).toBeNull();
    expect(parseRecord('42')).toBeNull();
  });

  it('returns null on wrong schema version', () => {
    const wrong = JSON.stringify({ ...rec(), schema: 2 });
    expect(parseRecord(wrong)).toBeNull();
  });

  it('returns null when id/provider/lastActive is missing or invalid', () => {
    // Missing id
    expect(parseRecord(JSON.stringify({ ...rec(), id: undefined }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...rec(), id: '' }))).toBeNull();
    // Missing provider
    expect(parseRecord(JSON.stringify({ ...rec(), provider: undefined }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...rec(), provider: '' }))).toBeNull();
    // Missing / unparseable lastActive
    expect(parseRecord(JSON.stringify({ ...rec(), lastActive: undefined }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...rec(), lastActive: 'not-a-date' }))).toBeNull();
  });

  it('never throws on arbitrary garbage input', () => {
    expect(() => parseRecord('  ')).not.toThrow();
    expect(() => parseRecord('[1,2,3')).not.toThrow();
  });

  // Flags must round-trip LOSSLESSLY or not at all — a malformed FlagState
  // reaching mergeRecords would corrupt the per-flag updatedAt comparison.
  it('drops malformed flag entries but keeps well-formed ones', () => {
    const parsed = parseRecord(JSON.stringify({
      ...rec(),
      flags: {
        good: { value: true, updatedAt: '2026-07-01T00:00:00.000Z' },
        stringValue: 'yes',                    // not an object
        emptyObject: {},                       // missing both fields
        badValue: { value: 'yes', updatedAt: '2026-07-01T00:00:00.000Z' }, // non-boolean
        badUpdatedAt: { value: true, updatedAt: 42 },                      // non-string
      },
    }));
    expect(parsed).not.toBeNull();
    expect(parsed!.flags).toEqual({
      good: { value: true, updatedAt: '2026-07-01T00:00:00.000Z' },
    });
  });

  it('normalizes a non-record flags shape (array) to {}', () => {
    // Arrays are typeof 'object' — a naive object check would let one through.
    const parsed = parseRecord(JSON.stringify({ ...rec(), flags: [1, 2, 3] }));
    expect(parsed).not.toBeNull();
    expect(parsed!.flags).toEqual({});
  });

  // createdAt hygiene: garbage would parse to epoch 0 and then win every
  // "earliest claim" comparison in mergeRecords — so it must never survive parse.
  it('falls back to lastActive when createdAt is corrupt', () => {
    const parsed = parseRecord(JSON.stringify({ ...rec(), createdAt: 'not-a-date' }));
    expect(parsed).not.toBeNull();
    expect(parsed!.createdAt).toBe(rec().lastActive);
  });

  it('defaults createdAt to lastActive when absent', () => {
    const parsed = parseRecord(JSON.stringify({ ...rec(), createdAt: undefined }));
    expect(parsed).not.toBeNull();
    expect(parsed!.createdAt).toBe(rec().lastActive);
  });
});

describe('mergeRecords', () => {
  // Contract 3: incoming NEWER → activity fields (lastActive/device/title) from
  // incoming; createdAt keeps the OLDER of the two; flags merge per-flag newest-wins.
  it('takes activity fields from the newer side and keeps the older createdAt', () => {
    const base = rec({
      lastActive: '2026-07-03T10:00:00.000Z',
      device: 'Laptop',
      title: 'Old title',
      createdAt: '2026-07-01T00:00:00.000Z',
      flags: { pinned: flag(true, '2026-07-02T00:00:00.000Z') },
    });
    const incoming = rec({
      lastActive: '2026-07-04T10:00:00.000Z', // newer
      device: 'Desktop',
      title: 'New title',
      createdAt: '2026-07-05T00:00:00.000Z', // later birth claim — should NOT win
      flags: { pinned: flag(false, '2026-07-06T00:00:00.000Z') }, // newer flag
    });
    const merged = mergeRecords(base, incoming);
    expect(merged.lastActive).toBe('2026-07-04T10:00:00.000Z');
    expect(merged.device).toBe('Desktop');
    expect(merged.title).toBe('New title');
    // createdAt keeps the EARLIER of the two, not the newer side's value.
    expect(merged.createdAt).toBe('2026-07-01T00:00:00.000Z');
    // Flag merged per-flag by updatedAt (incoming's is newer).
    expect(merged.flags.pinned).toEqual(flag(false, '2026-07-06T00:00:00.000Z'));
  });

  // Contract 4: incoming OLDER → base's activity fields win, but incoming's
  // newer individual flags STILL land (field-level, not record-level).
  it('lets an older record still contribute its newer individual flags', () => {
    const base = rec({
      lastActive: '2026-07-10T10:00:00.000Z', // newer overall
      device: 'Laptop',
      title: 'Base title',
      flags: { archived: flag(false, '2026-07-01T00:00:00.000Z') },
    });
    const incoming = rec({
      lastActive: '2026-07-02T10:00:00.000Z', // older overall
      device: 'Phone',
      title: 'Incoming title',
      // This flag was updated AFTER base's copy of it — must survive the merge.
      flags: { archived: flag(true, '2026-07-09T00:00:00.000Z') },
    });
    const merged = mergeRecords(base, incoming);
    // Activity fields come from the newer (base) side.
    expect(merged.lastActive).toBe('2026-07-10T10:00:00.000Z');
    expect(merged.device).toBe('Laptop');
    expect(merged.title).toBe('Base title');
    // But the older record's newer flag still lands.
    expect(merged.flags.archived).toEqual(flag(true, '2026-07-09T00:00:00.000Z'));
  });

  it('merges disjoint flag keys from both sides', () => {
    const base = rec({ flags: { a: flag(true, '2026-07-01T00:00:00.000Z') } });
    const incoming = rec({ flags: { b: flag(true, '2026-07-02T00:00:00.000Z') } });
    const merged = mergeRecords(base, incoming);
    expect(merged.flags.a).toEqual(flag(true, '2026-07-01T00:00:00.000Z'));
    expect(merged.flags.b).toEqual(flag(true, '2026-07-02T00:00:00.000Z'));
  });

  // Contract 5: title precedence — non-empty always beats empty/'Untitled'
  // regardless of age; two non-empty → newest lastActive side wins.
  it('lets a real title beat an empty title even when the empty side is newer', () => {
    const base = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'Real title' });
    const incoming = rec({ lastActive: '2026-07-09T00:00:00.000Z', title: '' });
    // incoming is newer but has no title — the real title must survive.
    expect(mergeRecords(base, incoming).title).toBe('Real title');
    // Order-independent.
    expect(mergeRecords(incoming, base).title).toBe('Real title');
  });

  // Contract 5 (continued): the literal 'Untitled' is a legacy placeholder
  // (PITFALLS → Resume Browser: older clients wrote it into topic files) — it
  // must never shadow a real title, in either direction, regardless of age.
  it("lets a real title beat a literal 'Untitled' even when the placeholder side is newer", () => {
    const older = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'Real title' });
    const newer = rec({ lastActive: '2026-07-09T00:00:00.000Z', title: 'Untitled' });
    // (a) older side's real title beats newer side's 'Untitled'.
    expect(mergeRecords(older, newer).title).toBe('Real title');
    expect(mergeRecords(newer, older).title).toBe('Real title');
  });

  it("lets a newer real title beat an older 'Untitled'", () => {
    const older = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'Untitled' });
    const newer = rec({ lastActive: '2026-07-09T00:00:00.000Z', title: 'Real title' });
    // (b) newer real title beats older 'Untitled'.
    expect(mergeRecords(older, newer).title).toBe('Real title');
    expect(mergeRecords(newer, older).title).toBe('Real title');
  });

  it('degrades gracefully when both sides are placeholders', () => {
    // (c) both placeholder/empty → no crash; result is one of the placeholders
    // (the renderer treats '' and 'Untitled' alike as untitled, so either is fine).
    const a = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'Untitled' });
    const b = rec({ lastActive: '2026-07-09T00:00:00.000Z', title: '' });
    expect(['', 'Untitled']).toContain(mergeRecords(a, b).title);
    expect(['', 'Untitled']).toContain(mergeRecords(b, a).title);
    const c = rec({ title: 'Untitled' });
    expect(['', 'Untitled']).toContain(mergeRecords(c, c).title);
  });

  it('picks the newest side when both titles are non-empty', () => {
    const older = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'Older title' });
    const newer = rec({ lastActive: '2026-07-09T00:00:00.000Z', title: 'Newer title' });
    expect(mergeRecords(older, newer).title).toBe('Newer title');
    expect(mergeRecords(newer, older).title).toBe('Newer title');
  });

  // LOAD-BEARING convergence test: two devices merging the same pair must get
  // the SAME result even on an exact lastActive tie. Positional tie-breaking
  // ("second argument wins") makes merge(a,b) !== merge(b,a), and the healer
  // fold becomes directory-enumeration-order dependent — devices ping-pong
  // instead of converging. Ties must break on CONTENT (total order), never on
  // argument position.
  it('is commutative on an exact lastActive tie (content tiebreak)', () => {
    const same = '2026-07-05T12:00:00.000Z';
    const x = rec({
      lastActive: same,
      device: 'Laptop',
      title: 'Title from laptop',
      flags: { pinned: flag(true, same) },
    });
    const y = rec({
      lastActive: same,
      device: 'Desktop',
      title: 'Title from desktop',
      flags: { pinned: flag(false, same) }, // same updatedAt, different value
    });
    const xy = mergeRecords(x, y);
    expect(xy).toEqual(mergeRecords(y, x));
    // Pin the CONCRETE winner, not just symmetry: the two records' JSON text
    // first differs at `title` ('Title from laptop' vs 'Title from desktop',
    // 'l' > 'd'), so x sorts higher and wins the tiebreak. If a future
    // comparator change silently flips historical tie resolutions, this catches it.
    expect(xy.device).toBe('Laptop');
    expect(xy.title).toBe('Title from laptop');
    // Flag tie: '{"value":true,...}' sorts above '{"value":false,...}' ('t' > 'f').
    expect(xy.flags.pinned).toEqual(flag(true, same));
  });

  it('flag ties on equal updatedAt break by content, not argument order', () => {
    const same = '2026-07-05T12:00:00.000Z';
    const a = rec({ flags: { starred: flag(true, same) } });
    const b = rec({ flags: { starred: flag(false, same) } });
    const ab = mergeRecords(a, b).flags.starred;
    const ba = mergeRecords(b, a).flags.starred;
    expect(ab).toEqual(ba);
    // Concrete winner: '{"value":true,...}' sorts above '{"value":false,...}'
    // ('t' > 'f'), so the true-valued FlagState deterministically wins this tie.
    expect(ab).toEqual(flag(true, same));
  });

  // Task 3 (M2 plan): lastUsedModel is portable and merges like a normal
  // activity-coupled field — a real value never loses to an absent one, but
  // between two real values the side with the later turn wins.
  it('lastUsedModel survives parse and travels with the newer side on merge', () => {
    const older = rec({ lastActive: '2026-07-01T00:00:00Z', lastUsedModel: { modelId: 'a', providerType: 'openrouter', providerLabel: 'OpenRouter' } });
    const newer = rec({ lastActive: '2026-07-02T00:00:00Z' });          // no model → keeps older's
    expect(mergeRecords(older, newer).lastUsedModel?.modelId).toBe('a');
    const newer2 = rec({ lastActive: '2026-07-02T00:00:00Z', lastUsedModel: { modelId: 'b', providerType: 'local-engine', providerLabel: 'Local' } });
    expect(mergeRecords(older, newer2).lastUsedModel?.modelId).toBe('b'); // newer side wins
    expect(parseRecord(JSON.stringify(newer2))?.lastUsedModel?.modelId).toBe('b'); // whitelist parse keeps it
  });

  it('parseRecord drops a malformed lastUsedModel (missing/empty field) instead of the whole record', () => {
    const withEmptyField = rec({ lastUsedModel: { modelId: '', providerType: 'openrouter', providerLabel: 'OpenRouter' } as any });
    const parsed = parseRecord(JSON.stringify(withEmptyField));
    expect(parsed).not.toBeNull();
    expect(parsed?.lastUsedModel).toBeUndefined();
    expect(parsed?.id).toBe(withEmptyField.id); // the rest of the record survives

    const withWrongShape = { ...rec(), lastUsedModel: 'not-an-object' };
    const parsed2 = parseRecord(JSON.stringify(withWrongShape));
    expect(parsed2).not.toBeNull();
    expect(parsed2?.lastUsedModel).toBeUndefined();
  });

  it('parseRecord drops a lastUsedModel poisoned with CC\'s <synthetic> placeholder', () => {
    // Heals records written before the writer was guarded. This matters because
    // session-browser's store overlay OVERWRITES its transcript scan with the
    // record's value, so a poisoned record silently defeated the transcript-side
    // fix — 3 of 1,855 real records were in that state, and they sync to peers.
    // Filtering on parse means the first load of each one cleans it.
    const poisoned = rec({ lastUsedModel: { modelId: '<synthetic>', providerType: 'claude-code', providerLabel: 'Claude Code' } });
    const parsed = parseRecord(JSON.stringify(poisoned));
    expect(parsed).not.toBeNull();
    expect(parsed?.lastUsedModel).toBeUndefined();
    expect(parsed?.id).toBe(poisoned.id);       // the rest of the record survives

    // Discrimination: a real id on the same shape is untouched.
    const clean = rec({ lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' } });
    expect(parseRecord(JSON.stringify(clean))?.lastUsedModel?.modelId).toBe('claude-opus-5');
  });

  it('parseRecord round-trips a record with NO lastUsedModel without inventing the key', () => {
    const parsed = parseRecord(JSON.stringify(rec()));
    expect(parsed).not.toBeNull();
    expect('lastUsedModel' in (parsed as object)).toBe(false);
  });
});

describe('isConflictCopyName / extractConflictBase', () => {
  // Contract 6: real conflict-copy filenames are detected and the base recovered.
  // The REAL format (git-transport.ts conflictCopyName) uses an ISO date.
  it('detects a real conflict-copy name and extracts its canonical base', () => {
    const real = 'abc123 (from Laptop, 2026-07-03).json';
    expect(isConflictCopyName(real)).toBe(true);
    expect(extractConflictBase(real)).toBe('abc123.json');
  });

  it('also matches the task example date shape', () => {
    const name = 'abc123 (from Laptop, Jul 3).json';
    expect(isConflictCopyName(name)).toBe(true);
    expect(extractConflictBase(name)).toBe('abc123.json');
  });

  // Contract 7: a plain canonical name is NOT a conflict copy.
  it('rejects a plain canonical filename', () => {
    expect(isConflictCopyName('abc123.json')).toBe(false);
    expect(extractConflictBase('abc123.json')).toBeNull();
  });

  // The producer (guards.ts) permits ')' inside device names, so the matcher
  // must run greedily to the LAST ')' before '.json' — a first-')' stop would
  // truncate on such names and miss the copy entirely.
  it("matches device names containing ')'", () => {
    const tricky = 'abc123 (from foo)bar, 2026-07-03).json';
    expect(isConflictCopyName(tricky)).toBe(true);
    expect(extractConflictBase(tricky)).toBe('abc123.json');
  });
});

describe('foldConflictCopies', () => {
  // A real saved model must survive healing when the newest copy has none,
  // and the pick must not depend on the order copies are listed.
  it('keeps the latest-active real lastUsedModel regardless of copy order', () => {
    const model = (id: string) => ({ modelId: id, providerType: 'openrouter', providerLabel: 'OpenRouter' });
    const canonical = rec({ lastActive: '2026-07-01T00:00:00.000Z', lastUsedModel: undefined });
    const a = rec({ lastActive: '2026-07-02T00:00:00.000Z', lastUsedModel: model('x') });
    const b = rec({ lastActive: '2026-07-03T00:00:00.000Z', lastUsedModel: model('y') });
    const c = rec({ lastActive: '2026-07-04T00:00:00.000Z', lastUsedModel: undefined });
    for (const order of [[a, b, c], [c, a, b], [b, c, a], [c, b, a]]) {
      expect(foldConflictCopies(canonical, order).lastUsedModel?.modelId).toBe('y');
    }
  });

  // Contract 8: folding is order-independent. lastActive/device/flags/createdAt
  // converge via the pairwise merge's total-order picks (timestamp primary,
  // JSON-content tiebreak); title converges via the fold's SET-BASED pick over
  // the original inputs (the pairwise title heuristic is not associative).
  it('folds copies into the canonical record, order-independently', () => {
    const canonical = rec({
      id: 'sess-1',
      lastActive: '2026-07-03T00:00:00.000Z',
      title: 'Canonical',
      flags: { pinned: flag(true, '2026-07-03T00:00:00.000Z') },
    });
    const copy1 = rec({
      id: 'sess-1',
      lastActive: '2026-07-05T00:00:00.000Z', // newest activity
      device: 'Desktop',
      title: 'Copy One',
      flags: { archived: flag(true, '2026-07-05T00:00:00.000Z') },
    });
    const copy2 = rec({
      id: 'sess-1',
      lastActive: '2026-07-04T00:00:00.000Z',
      device: 'Phone',
      title: 'Copy Two',
      flags: { pinned: flag(false, '2026-07-06T00:00:00.000Z') }, // newest pinned flag
    });

    const forward = foldConflictCopies(canonical, [copy1, copy2]);
    const reversed = foldConflictCopies(canonical, [copy2, copy1]);

    // Both orders converge to the same record (associativity for these fields).
    expect(forward).toEqual(reversed);
    // And the fold matches successive pairwise merges.
    const manual = mergeRecords(mergeRecords(canonical, copy1), copy2);
    expect(forward).toEqual(manual);
    // Sanity on the winning fields: newest activity from copy1, newest flags win.
    expect(forward.lastActive).toBe('2026-07-05T00:00:00.000Z');
    expect(forward.device).toBe('Desktop');
    expect(forward.flags.pinned).toEqual(flag(false, '2026-07-06T00:00:00.000Z'));
    expect(forward.flags.archived).toEqual(flag(true, '2026-07-05T00:00:00.000Z'));
  });

  it('returns the canonical record unchanged when there are no copies', () => {
    const canonical = rec();
    expect(foldConflictCopies(canonical, [])).toEqual(canonical);
  });

  // The reviewer's counterexample — NO tie needed: once the accumulator adopts
  // a title from its first merge partner, that title rides the accumulator's
  // newest lastActive and beats a NEWER real title arriving in a later fold
  // step. Pairwise: fold [B,C] healed to 'M-title' while fold [C,B] healed to
  // 'Q-title' — two devices enumerating the same copies in different directory
  // orders would heal to different titles and re-conflict forever. The fix is
  // the fold's set-based title pick: newest REAL title among the inputs wins.
  it('heals to the newest real title regardless of copy enumeration order', () => {
    const canon = rec({ lastActive: '2026-07-05T00:00:00.000Z', title: '' });
    const b = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'M-title' });
    const c = rec({ lastActive: '2026-07-03T00:00:00.000Z', title: 'Q-title' });
    const bc = foldConflictCopies(canon, [b, c]);
    const cb = foldConflictCopies(canon, [c, b]);
    expect(bc).toEqual(cb);
    // Specifically: the newest REAL title (C at 07-03 beats B at 07-01; the
    // canonical's newer-but-empty title doesn't count).
    expect(bc.title).toBe('Q-title');
    expect(cb.title).toBe('Q-title');
  });

  // Convergence under ties: when canonical and every copy share ONE lastActive
  // (a real shape — two devices ran the same last turn's clock second), the
  // fold must still be enumeration-order independent, which requires the
  // content-based total-order tiebreak inside mergeRecords.
  it('is order-independent even when all records tie on lastActive', () => {
    const same = '2026-07-05T12:00:00.000Z';
    const canon = rec({ lastActive: same, device: 'Laptop', title: 'Canon' });
    const x = rec({ lastActive: same, device: 'Desktop', title: 'From desktop' });
    const y = rec({ lastActive: same, device: 'Phone', title: 'From phone' });
    expect(foldConflictCopies(canon, [x, y])).toEqual(foldConflictCopies(canon, [y, x]));
  });

  // Residual-corner probe: 3-way exact tie + 'Untitled' placeholder canonical +
  // real-titled copies straddling it in JSON order. When the record-level pick
  // ran over the MUTATED reduce accumulator, the fold's title override shrank
  // the accumulator's JSON and flipped a later tie comparison — device healed
  // differently per enumeration order. The fix picks the spread-source record
  // over the ORIGINAL inputs, same as the title pick.
  it('picks activity fields over the original inputs, not the mutated accumulator', () => {
    const same = '2026-07-05T12:00:00.000Z';
    const canon = rec({ lastActive: same, title: 'Untitled', device: 'C-dev' });
    const alpha = rec({ lastActive: same, title: 'Alpha', device: 'B-dev' });
    const delta = rec({ lastActive: same, title: 'Delta', device: 'A-dev' });
    const fwd = foldConflictCopies(canon, [alpha, delta]);
    const rev = foldConflictCopies(canon, [delta, alpha]);
    expect(fwd).toEqual(rev);
    // Concrete winners under the total order (records' JSON first differs at
    // `title`): 'Untitled' > 'Delta' > 'Alpha', so the canonical is the
    // spread-source max → device 'C-dev'; the title pick considers only the
    // REAL-titled inputs, where 'Delta' beats 'Alpha' on the same tiebreak.
    expect(fwd.device).toBe('C-dev');
    expect(fwd.title).toBe('Delta');
  });
});

describe('note field', () => {
  const base = (over: any = {}) => ({
    schema: 1, id: 'x', provider: 'claude', projectName: '', originalPath: '',
    title: '', lastActive: '2026-07-13T00:00:00.000Z', device: '', flags: {},
    transcriptRef: '', createdAt: '2026-07-13T00:00:00.000Z',
    note: '', noteUpdatedAt: '2026-07-13T00:00:00.000Z', ...over,
  });
  it('parses default note when absent', () => {
    const r = parseRecord(JSON.stringify({ ...base(), note: undefined, noteUpdatedAt: undefined }));
    expect(r?.note).toBe('');
  });
  it('merges the note with the newest noteUpdatedAt, independent of activity', () => {
    // a has the newer TURN but the OLDER note; b's newer note must still win.
    const a = base({ lastActive: '2026-07-13T09:00:00.000Z',
                     note: 'old', noteUpdatedAt: '2026-07-13T01:00:00.000Z' });
    const b = base({ lastActive: '2026-07-13T02:00:00.000Z',
                     note: 'new', noteUpdatedAt: '2026-07-13T05:00:00.000Z' });
    expect(mergeRecords(a, b).note).toBe('new');
  });
});
