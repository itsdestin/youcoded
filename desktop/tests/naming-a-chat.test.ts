import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSessionNamer, buildNamingPrompt, type SessionNamerDeps } from '../src/main/session-namer';
import { effectiveName, emptyNamingRecord, mergeNamingRecords, type NamingRecord } from '../src/main/conversations/naming-core';
import { mayPublishAutomaticName } from '../src/main/conversations/naming-store';
import { type NamingPreferences } from '../src/main/naming-settings';
import { type TranscriptEvent } from '../src/shared/types';

// Automatic chat naming through failable fakes: what a person's chat ends up called, who owns the name, and what is
// sent to the model. Every effect is an injected fake so each one can be made to fail or to land late.
const SID = 's1';
const IDENT = { provider: 'native', storeId: 'n1' };
const AI: NamingPreferences = { mode: 'ai', model: null };
const OFF: NamingPreferences = { mode: 'off', model: null };
const T0 = '2026-09-09T10:00:00.000Z';

function rig(over: Partial<SessionNamerDeps> = {}, prefs: NamingPreferences = AI) {
  let record: NamingRecord = emptyNamingRecord(IDENT.storeId, IDENT.provider);
  const published: string[] = []; const generated: string[] = []; const asked: string[] = [];
  const settings = { current: prefs };
  const deps: SessionNamerDeps = {
    settings: () => settings.current, identify: () => IDENT, isOpen: () => true,
    readNaming: async () => record,
    mutateNaming: async (_p, _i, fn) => { record = fn(record); return record; },
    getBinding: () => ({ providerId: 'p1', modelId: 'm1' }),
    generate: async (_b, prompt) => { generated.push(prompt); return 'Generated name'; },
    askInSessionModel: (sid) => { asked.push(sid); },
    currentName: () => 'New Session', hasTitle: async () => false,
    publish: async (_sid, name) => { published.push(name); },
    ...over,
  };
  return { namer: createSessionNamer(deps), deps, published, generated, asked, settings,
    get record() { return record; }, set record(v: NamingRecord) { record = v; } };
}
type Rig = ReturnType<typeof rig>;

let turn = 0;
beforeEach(() => { turn = 0; });
const said = (text: string): TranscriptEvent => ({ type: 'user-message', sessionId: SID, uuid: `u${++turn}`, timestamp: '', data: { text } } as any);
const replied = (uuid?: string): TranscriptEvent => ({ type: 'turn-complete', sessionId: SID, uuid: uuid ?? `t${++turn}`, timestamp: '', data: {} } as any);
// The namer fires its work detached from the synchronous listener; every dependency here is a fake, so one macrotask
// turn lets all the chained promises finish.
const drain = () => new Promise<void>((r) => setTimeout(r, 0));
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const iso = (ms: number) => new Date(ms).toISOString();

/** The opening name's store write is held — before it runs (`before`) or after it has landed (`after`) — so a person's
 *  action can slip in between the write and the namer resuming. */
function heldOpening(when: 'before' | 'after', over: Partial<SessionNamerDeps> = {}) {
  const hold = gate(); const reached = gate(); let first = true;
  const h: Rig = rig({
    mutateNaming: async (_p, _i, fn) => {
      const hit = first; first = false;
      if (hit && when === 'before') { reached.open(); await hold.p; }
      h.record = fn(h.record);
      if (hit && when === 'after') { reached.open(); await hold.p; }
      return h.record;
    }, ...over });
  h.namer.noteEvent(said('opening request'));
  return { h, reached: reached.p, release: hold.open };
}
const off = (h: Rig) => { h.settings.current = OFF; h.namer.invalidateAll(); };

describe('the opening message names the chat', () => {
  it.each(['basic', 'ai'] as const)('%s mode shows a quoted name at once, without a model call or a counted reply', async (mode) => {
    const h = rig({}, { mode, model: null });
    h.namer.noteEvent(said('help me fix the chat scroll'));
    await drain();
    // "help me" is how the request was opened, not what it is about.
    expect(h.published).toEqual(['Fix the chat scroll']);
    expect(h.record).toMatchObject({ auto: 'Fix the chat scroll', replies: 0, reviewed: 0 });
    expect(h.generated).toEqual([]);
  });

  it('does nothing when Off, on blank text, or when the store identity is unknown', async () => {
    const offRig = rig({}, OFF); offRig.namer.noteEvent(said('opening request'));
    const blank = rig(); blank.namer.noteEvent(said('   '));
    const unknown = rig({ identify: () => null }); unknown.namer.noteEvent(said('opening request')); unknown.namer.noteEvent(replied());
    await drain();
    expect(offRig.record.auto).toBe('');
    for (const h of [offRig, blank, unknown]) expect(h.published).toEqual([]);
    expect(unknown.generated).toEqual([]);
  });

  it('replaces the placeholder at the first AI reply', async () => {
    const h = rig();
    h.namer.noteEvent(said('help me fix the scroll')); await drain();
    h.namer.noteEvent(replied()); await drain();
    expect(h.published).toEqual(['Fix the scroll', 'Generated name']);
    expect(h.record).toMatchObject({ auto: 'Generated name', replies: 1, reviewed: 1 });
  });

  it.each(['manual', 'auto', 'legacy'] as const)('leaves a pre-existing %s title alone', async (kind) => {
    const h = rig({ hasTitle: async () => kind === 'legacy' });
    if (kind === 'manual') h.record = { ...h.record, manual: 'Mine' };
    if (kind === 'auto') h.record = { ...h.record, auto: 'Older automatic' };
    h.namer.noteEvent(said('opening request')); await drain();
    expect(h.published).toEqual([]);
    expect(h.record.auto).toBe(kind === 'auto' ? 'Older automatic' : '');
  });

  it('publishes once for duplicate openings and for two namers sharing one store', async () => {
    const h = rig();
    const second = createSessionNamer({ ...h.deps, getBinding: () => null, generate: async () => '', currentName: () => '' });
    h.namer.noteEvent(said('opening request')); h.namer.noteEvent(said('opening request')); second.noteEvent(said('opening request'));
    await drain();
    expect(h.published).toEqual(['Opening request']);
  });
});

describe('the opening name racing with other changes', () => {
  it('an AI review replaces an opening write even when the opening publish resumes last', async () => {
    const hold = gate(); const entered = gate(); const shown: string[] = [];
    const h: Rig = rig({ publish: async (_s, name, expectedAutoAt, opening) => {
      if (opening) { entered.open(); await hold.p; }
      if (await mayPublishAutomaticName({ read: async () => h.record, hasTitle: async () => false, name, expectedAutoAt, opening, enabled: () => true })) shown.push(name);
    } });
    h.namer.noteEvent(said('fix the scroll'));
    await entered.p;
    h.namer.noteEvent(replied()); await drain();
    hold.open(); await drain();
    expect(shown).toEqual(['Generated name']);
    expect(h.record.auto).toBe('Generated name');
  });

  it('rolls back its saved opening name when an older client\'s title lands during the write, yet AI still names later', async () => {
    let legacy = '';
    const { h, reached, release } = heldOpening('before', { hasTitle: async () => !!legacy });
    await reached;
    legacy = 'Title from older client'; release(); await drain();
    expect(h.published).toEqual([]);
    expect(h.record.auto).toBe('');
    // On resume the stored title wins: no ghost automatic name.
    expect(effectiveName(JSON.parse(JSON.stringify(h.record)) as NamingRecord, legacy)).toEqual({ name: legacy, manual: false });
    h.namer.noteEvent(replied()); await drain();
    expect(h.generated).toHaveLength(1);
    expect(h.record.auto).toBe('Generated name');
  });

  it.each(['rename', 'mode off'] as const)('writes nothing when %s lands while the store write waits for its lock', async (change) => {
    const { h, reached, release } = heldOpening('before');
    await reached;
    if (change === 'rename') { h.record = { ...h.record, manual: 'Mine' }; h.namer.invalidate(SID); } else off(h);
    release(); await drain();
    expect(h.record.auto).toBe('');
    expect(h.published).toEqual([]);
  });

  // The saved opening name is rolled back when Off / an older title / a rename overtakes publication; a synced copy
  // of the old name must never come back in either merge order.
  it.each([
    { reason: 'Off', same: true }, { reason: 'Off', same: false }, { reason: 'legacy title', same: true }, { reason: 'manual rename', same: true },
  ] as const)('merges a synced opening copy after $reason races publication (same millisecond: $same)', async ({ reason, same }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(T0));
      let legacy = '';
      const { h, reached, release } = heldOpening('after', { hasTitle: async () => !!legacy });
      await reached;
      const synced = JSON.parse(JSON.stringify(h.record)) as NamingRecord;
      expect(synced).toMatchObject({ auto: 'Opening request', autoAt: T0 });
      if (reason === 'Off') off(h);
      else if (reason === 'legacy title') legacy = 'Older client title';
      else { h.record = { ...h.record, manual: 'My name', manualAt: T0 }; h.namer.invalidate(SID); }
      if (!same) vi.setSystemTime(new Date(Date.parse(T0) + 5));
      release(); await drain();
      expect(h.published).toEqual([]);
      if (reason === 'manual rename') {
        expect(h.record).toMatchObject({ auto: 'Opening request', autoAt: T0, manual: 'My name' });
      } else {
        expect(h.record.auto).toBe('');
        expect(Date.parse(h.record.autoAt)).toBeGreaterThan(Date.parse(synced.autoAt));
        if (same) expect(h.record.autoAt).toBe(iso(Date.parse(T0) + 1));
      }
      for (const merged of [mergeNamingRecords(h.record, synced), mergeNamingRecords(synced, h.record)]) {
        expect(effectiveName(merged, legacy || 'Stored fallback')).toEqual(
          reason === 'manual rename' ? { name: 'My name', manual: true } : { name: legacy || 'Stored fallback', manual: false });
      }
    } finally { vi.useRealTimers(); }
  });

  it('a later AI review gets a timestamp beyond the rollback tombstone on the same clock tick', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(T0));
      const { h, reached, release } = heldOpening('after');
      await reached;
      const syncedOpening = { ...h.record };
      off(h); release(); await drain();
      const tombstone = { ...h.record };
      expect(tombstone).toMatchObject({ auto: '', autoAt: iso(Date.parse(T0) + 1) });
      h.settings.current = AI;
      h.namer.noteEvent(replied()); await drain();
      expect(h.record.auto).toBe('Generated name');
      expect(Date.parse(h.record.autoAt)).toBeGreaterThan(Date.parse(tombstone.autoAt));
      expect(h.published).toEqual(['Generated name']);
      for (const merged of [mergeNamingRecords(h.record, tombstone), mergeNamingRecords(tombstone, h.record), mergeNamingRecords(h.record, syncedOpening)]) {
        expect(effectiveName(merged, 'Stored fallback')).toEqual({ name: 'Generated name', manual: false });
        expect(effectiveName(mergeNamingRecords(merged, { ...tombstone, manual: 'My name', manualAt: T0 }), 'Stored fallback')).toEqual({ name: 'My name', manual: true });
      }
    } finally { vi.useRealTimers(); }
  });

  // Roll back only our exact write: a newer AI name or a manual rename owns its slot independently.
  it.each([
    { owner: 'unchanged', then: { name: 'Stored fallback', manual: false }, auto: '' },
    { owner: 'newer AI', then: { name: 'Newer review', manual: false }, auto: 'Newer review' },
    { owner: 'newer AI same ms', then: { name: 'Newer review', manual: false }, auto: 'Newer review' },
    { owner: 'newer AI same name', then: { name: 'Opening request', manual: false }, auto: 'Opening request' },
    { owner: 'manual', then: { name: 'My title', manual: true }, auto: 'Opening request' },
  ])('after Off, a completed opening write is rolled back while preserving $owner ownership', async ({ owner, then, auto }) => {
    const { h, reached, release } = heldOpening('after');
    await reached;
    const saved = { ...h.record };
    off(h);
    if (owner.startsWith('newer AI')) {
      h.record = { ...h.record, auto: owner === 'newer AI same name' ? 'Opening request' : 'Newer review',
        autoAt: owner === 'newer AI same ms' ? saved.autoAt : '2099-01-01T00:00:00.000Z' };
    } else if (owner === 'manual') h.record = { ...h.record, manual: 'My title', manualAt: '2099-01-01T00:00:00.000Z' };
    release(); await drain();
    expect(h.published).toEqual([]);
    const resumed = effectiveName(JSON.parse(JSON.stringify(h.record)) as NamingRecord, 'Stored fallback');
    expect(resumed).toEqual(then);
    expect(h.record.auto).toBe(auto);
    if (owner === 'newer AI same name') expect(h.record.autoAt).toBe('2099-01-01T00:00:00.000Z');
    if (owner === 'newer AI same ms') expect(h.record.autoAt).toBe(saved.autoAt);
    if (owner === 'newer AI' || owner === 'manual') expect(effectiveName(mergeNamingRecords(saved, h.record), 'Stored fallback')).toEqual(resumed);
  });
});

describe('a name the person chose', () => {
  it('is never replaced by an automatic one, and no schedule is kept', async () => {
    const h = rig();
    h.record = { ...h.record, manual: 'Biology revision', manualAt: T0 };
    h.namer.noteEvent(said('help me with photosynthesis')); h.namer.noteEvent(replied());
    await drain();
    expect(h.published).toEqual([]);
    expect(h.generated).toEqual([]);
    expect(h.record.replies).toBe(0);
  });

  // WHY the second row: the commit re-reads ownership under the lock, so a rename from another window or device wins
  // even when this namer was never told.
  it.each([{ told: true }, { told: false }])('wins a rename that lands while the model is still thinking (namer told: $told)', async ({ told }) => {
    let answerNow = (_v: string) => {};
    const h = rig({ generate: () => new Promise<string>((r) => { answerNow = r; }) });
    h.namer.noteEvent(said('fix the scroll')); h.namer.noteEvent(replied()); await drain();
    h.record = { ...h.record, manual: 'My own name', manualAt: T0 };
    if (told) h.namer.invalidate(SID);
    answerNow('Automatic name'); await drain();
    expect(h.published).toEqual(['Fix the scroll']);
    expect(h.record).toMatchObject({ manual: 'My own name', auto: 'Fix the scroll' });
  });
});

describe('the naming modes', () => {
  it('Off generates, writes and counts nothing; turning AI on later names the chat at its next reply', async () => {
    const h = rig({}, OFF);
    h.namer.noteEvent(said('opening request'));
    for (let i = 0; i < 5; i++) h.namer.noteEvent(replied());
    await drain();
    expect(h.generated).toEqual([]);
    expect(h.published).toEqual([]);
    expect(h.record.replies).toBe(0);
    h.settings.current = AI;
    h.namer.noteEvent(replied()); await drain();
    expect(h.published).toEqual(['Generated name']);
  });

  it('Basic quotes the opening request once with no model call and never rewrites it', async () => {
    const h = rig({}, { mode: 'basic', model: null });
    h.namer.noteEvent(said('help me fix the chat scroll')); h.namer.noteEvent(replied()); await drain();
    for (let i = 0; i < 5; i++) { h.namer.noteEvent(replied()); await drain(); }
    expect(h.generated).toEqual([]);
    expect(h.published).toEqual(['Fix the chat scroll']);
  });

  it('Basic leaves an already-named chat alone, and waits rather than writing a blank name', async () => {
    const named = rig({ hasTitle: async () => true }, { mode: 'basic', model: null });
    named.namer.noteEvent(said('help me fix the chat scroll')); named.namer.noteEvent(replied());
    const early = rig({}, { mode: 'basic', model: null });
    early.namer.noteEvent(replied()); await drain();
    expect(named.published).toEqual([]);
    expect(early.published).toEqual([]);
    early.namer.noteEvent(said('now I say something')); early.namer.noteEvent(replied()); await drain();
    expect(early.published).toEqual(['I say something']);
  });
});

describe('the AI review schedule', () => {
  it('runs at completed replies 1, 3, 28 and 53', async () => {
    const fired: number[] = []; let replies = 0;
    const h = rig({ generate: async () => { fired.push(replies); return `Name ${fired.length}`; } });
    h.namer.noteEvent(said('opening'));
    for (let i = 0; i < 60; i++) { replies = i + 1; h.namer.noteEvent(replied()); await drain(); }
    expect(fired).toEqual([1, 3, 28, 53]);
  });

  it('does not spend a reply on a duplicated completion event; tool steps are not replies', async () => {
    const h = rig();
    h.namer.noteEvent(said('opening'));
    for (const type of ['tool-use', 'tool-result']) h.namer.noteEvent({ type, sessionId: SID, uuid: type, timestamp: '', data: {} } as any);
    await drain();
    expect(h.record.replies).toBe(0);
    h.namer.noteEvent(replied('same-turn')); await drain();
    h.namer.noteEvent(replied('same-turn')); await drain();
    expect(h.record.replies).toBe(1);
    expect(h.generated).toHaveLength(1);
  });

  it('counts replies landing during a slow review and makes only one model call', async () => {
    let answerNow = (_v: string) => {}; let calls = 0;
    const h = rig({ generate: () => { calls += 1; return new Promise<string>((r) => { answerNow = r; }); } });
    h.namer.noteEvent(said('opening')); h.namer.noteEvent(replied()); await drain();
    h.namer.noteEvent(replied()); h.namer.noteEvent(replied()); await drain();
    expect(h.record.replies).toBe(3);
    expect(calls).toBe(1);
    answerNow('Generated name'); await drain();
  });

  it('two completions at once never run two generations together', async () => {
    let inFlight = 0; let peak = 0; const gates: Array<() => void> = [];
    const h = rig({ generate: async () => { inFlight += 1; peak = Math.max(peak, inFlight); const g = gate(); gates.push(g.open); await g.p; inFlight -= 1; return 'Name'; } });
    h.namer.noteEvent(said('opening')); h.namer.noteEvent(replied()); h.namer.noteEvent(replied());
    await drain();
    for (const open of gates) open();
    await drain();
    expect(peak).toBe(1);
  });

  it('still reviews after completions were missed', async () => {
    const h = rig();
    h.record = { ...h.record, replies: 30, reviewed: 3 };
    h.namer.noteEvent(said('opening')); h.namer.noteEvent(replied()); await drain();
    expect(h.published).toEqual(['Opening', 'Generated name']);
  });
});

describe('when naming fails', () => {
  it.each([
    ['the provider errors', async () => { throw new Error('provider offline'); }],
    ['the model answers with blanks', async () => '   '],
  ])('leaves the name on screen alone and surfaces nothing when %s', async (_why, generate) => {
    const h = rig({ generate });
    h.namer.noteEvent(said('opening')); h.namer.noteEvent(replied()); await drain();
    expect(h.published).toEqual(['Opening']);
    expect(h.record.auto).toBe('Opening');
  });

  it('gives up after three tries and waits for the next scheduled review', async () => {
    let calls = 0;
    const h = rig({ generate: async () => { calls += 1; throw new Error('offline'); } });
    h.namer.noteEvent(said('opening'));
    for (let i = 0; i < 10; i++) { h.namer.noteEvent(replied()); await drain(); }
    expect(calls).toBe(3);
  });

  it('a failing store write does not take the turn down', async () => {
    const h = rig({ mutateNaming: async () => { throw new Error('disk full'); } });
    h.namer.noteEvent(said('opening'));
    expect(() => h.namer.noteEvent(replied())).not.toThrow();
    await drain();
    expect(h.published).toEqual([]);
  });
});

describe('which model is asked, and what it is sent', () => {
  it('prefers the separately chosen naming model over the session model', async () => {
    const seen: any[] = [];
    const h = rig({ generate: async (b) => { seen.push(b); return 'Name'; } }, { mode: 'ai', model: { providerId: 'chosen', modelId: 'chosen-model' } });
    h.namer.noteEvent(said('opening')); h.namer.noteEvent(replied()); await drain();
    expect(seen).toEqual([{ providerId: 'chosen', modelId: 'chosen-model' }]);
  });

  it('never substitutes a paid provider for a session with no model of its own; the free lane is asked once', async () => {
    const h = rig({ getBinding: () => null });
    h.namer.noteEvent(said('opening')); h.namer.noteEvent(replied()); await drain();
    expect(h.generated).toEqual([]);
    expect(h.asked).toEqual([SID]);
    // The schedule still advances, so the free lane is not asked every reply.
    expect(h.record.reviewed).toBe(1);
  });

  it('sends only the user\'s own words, cut to length, and the current name only when it is a real one', () => {
    const prompt = buildNamingPrompt({ first: 'a'.repeat(900), recent: ['dropped one', 'c', 'd', 'b'.repeat(900)], current: 'Fix chat scroll' });
    expect(prompt).toMatch(/current name.*Fix chat scroll/i);
    expect(prompt).toContain('a'.repeat(500));
    expect(prompt).not.toContain('a'.repeat(501));
    expect(prompt).toContain('b'.repeat(300));
    expect(prompt).not.toContain('b'.repeat(301));
    // Only the last three recent messages travel.
    expect(prompt).toContain('- c');
    expect(prompt).toContain('- d');
    expect(prompt).not.toContain('dropped one');
    expect(buildNamingPrompt({ first: 'hello', recent: [], current: 'New Session' })).not.toMatch(/current name/i);
  });

  it('runs the model call in the title lane, never the chat baseline', async () => {
    const { currentChatGptRequest } = await import('../src/main/providers/chatgpt-request-diagnostics');
    const seen: Array<{ sessionId: string; purpose: string } | undefined> = [];
    const h = rig({ generate: async () => { const c = currentChatGptRequest(); seen.push(c && { sessionId: c.sessionId, purpose: c.purpose }); return 'Generated name'; } });
    h.namer.noteEvent(said('help me with photosynthesis')); h.namer.noteEvent(replied()); await drain();
    expect(seen).toEqual([{ sessionId: SID, purpose: 'title' }]);
  });
});

describe('a line that arrives after its chat closed', () => {
  it('starts no naming call and remembers nothing', async () => {
    let open = true;
    const h = rig({ isOpen: () => open });
    open = false;
    h.namer.forget(SID);
    h.namer.noteEvent(said('a late opening line'));
    h.namer.noteEvent(replied());
    await drain();
    expect([h.published, h.generated, h.record.replies]).toEqual([[], [], 0]);
    open = true;
    h.namer.noteEvent(said('help me fix the chat scroll'));
    await drain();
    expect(h.published).toEqual(['Fix the chat scroll']);
  });
});
