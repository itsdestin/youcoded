// The session record (src/main/session-record.ts): the numbered ring, the epoch, the open asks, the resume rule.
import { describe, it, expect, vi } from 'vitest';
import { SessionRecords, estimateSize, RING_MAX_EVENTS, RING_MAX_BYTES, SESSION_SCOPED_PUSHES } from '../src/main/session-record';

const S = 's1';
const text = (n: number, size = 20) => ({ sessionId: S, type: 'assistant-text', uuid: `u${n}`, timestamp: n, data: { text: 'x'.repeat(size) } });
const ask = (id: string) => ({ type: 'PermissionRequest', sessionId: S, payload: { _requestId: id, tool_name: 'Bash' }, timestamp: 1 });
const hook = (type: string, id: string, extra: Record<string, unknown> = {}) => ({ type, sessionId: S, payload: { _requestId: id, ...extra }, timestamp: 1 });

function fill(r: SessionRecords, n: number, size = 20) {
  for (let i = 1; i <= n; i++) r.note(S, 'transcript:event', text(i, size));
}

describe('startup facts for late screens', () => {
  it('hands a late screen the "Started with" record, which a fill would otherwise clear', () => {
    const r = new SessionRecords(); r.begin(S);
    const context = { assembledBy: 'claude-code', skills: [{ name: 'a' }], tools: [] };
    r.note(S, 'native:session-context', { sessionId: S, context });
    fill(r, RING_MAX_EVENTS + 10);
    expect(r.liveFill(S)).toContainEqual({ type: 'native:session-context', payload: { sessionId: S, context } });
  });
  it('keeps startup state outside the trimmed transcript ring', () => {
    const r = new SessionRecords(); r.begin(S);
    const state = { phase: 'connecting', attemptId: 'attempt', hostId: 'host', generation: 1, revision: 1 };
    r.note(S, 'session:live', { sessionId: S, kind: 'native-startup', state });
    fill(r, RING_MAX_EVENTS + 10);
    expect(r.liveFill(S)).toContainEqual({ type: 'session:live', payload: { sessionId: S, kind: 'native-startup', state } });
  });
  it('replaces a failed initialization with its current ready state', () => {
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'session:live', { sessionId: S, kind: 'native-startup', state: { phase: 'connecting', attemptId: 'a', hostId: 'host', generation: 1, revision: 1 } });
    const ready = { phase: 'ready', hostId: 'host', generation: 1, revision: 2 };
    r.note(S, 'session:live', { sessionId: S, kind: 'native-startup', state: ready });
    expect(r.liveFill(S).filter((p: any) => p.payload.kind === 'native-startup')).toEqual([
      { type: 'session:live', payload: { sessionId: S, kind: 'native-startup', state: ready } },
    ]);
  });
});

describe('workflow progress for late screens', () => {
  it("hands a screen that opens mid-run each workflow's latest progress, keeping at most eight", () => {
    const r = new SessionRecords(); r.begin(S);
    const progress = (n: number) => ({ runId: `wf_${n}`, helpers: [{ agentId: 'a', label: 'build', state: 'working' }] });
    r.note(S, 'session:live', { sessionId: S, kind: 'workflow', toolUseId: 't1', progress: progress(1) });
    r.note(S, 'session:live', { sessionId: S, kind: 'workflow', toolUseId: 't1', progress: progress(2) });
    for (let i = 3; i <= 12; i++) r.note(S, 'session:live', { sessionId: S, kind: 'workflow', toolUseId: `t${i}`, progress: progress(i) });
    fill(r, RING_MAX_EVENTS + 10);
    const shown = r.liveFill(S).filter((p: any) => p.payload.kind === 'workflow').map((p: any) => p.payload.toolUseId);
    expect(shown).toEqual(['t5', 't6', 't7', 't8', 't9', 't10', 't11', 't12']);
  });
});

describe('the ring', () => {
  it('numbers events from 1 without gaps', () => {
    const r = new SessionRecords();
    fill(r, 5);
    expect(r.events(S).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(r.headSeq(S)).toBe(5);
  });

  it('never holds more than 2,000 events, and keeps the newest', () => {
    const r = new SessionRecords();
    fill(r, RING_MAX_EVENTS + 750);
    const ev = r.events(S);
    expect(ev).toHaveLength(RING_MAX_EVENTS);
    expect(ev[0].seq).toBe(751);
    expect(ev.at(-1)!.seq).toBe(RING_MAX_EVENTS + 750);
    expect(r.oldestSeq(S)).toBe(751);
  });

  it('never holds more than 2 MB, and keeps the newest', () => {
    const r = new SessionRecords();
    fill(r, 100, 100_000); // ~100 KB each: about 10 MB offered
    const ev = r.events(S);
    const bytes = ev.reduce((s, e) => s + e.bytes, 0);
    expect(bytes).toBeLessThanOrEqual(RING_MAX_BYTES);
    expect(ev.length).toBeLessThan(25);
    expect(ev.at(-1)!.seq).toBe(100);
    expect(r.stats().ringBytes).toBe(bytes); // the running total matches what is held
  });

  it('holds whichever bound is reached first (many tiny events: the count; a few huge ones: the bytes)', () => {
    const tiny = new SessionRecords();
    fill(tiny, 5000, 1);
    expect(tiny.events(S)).toHaveLength(RING_MAX_EVENTS);
    const huge = new SessionRecords();
    fill(huge, 10, 500_000);
    expect(huge.events(S).length).toBeLessThanOrEqual(4);
  });

  it('keeps a small custom bound too (the bounds are parameters, not literals in the loop)', () => {
    const r = new SessionRecords({ maxEvents: 3, maxBytes: 10_000 });
    fill(r, 10);
    expect(r.events(S).map((e) => e.seq)).toEqual([8, 9, 10]);
  });

  it('numbers an event too large to hold but does not hold it, so a client sees a gap and takes a fresh page', () => {
    const r = new SessionRecords();
    fill(r, 3);
    r.note(S, 'transcript:event', text(4, RING_MAX_BYTES + 10));
    r.note(S, 'transcript:event', text(5));
    expect(r.headSeq(S)).toBe(5);
    expect(r.events(S).map((e) => e.seq)).toEqual([1, 2, 3, 5]);
    // A client that had event 3 cannot be handed 4: it is not held.
    expect(r.resume(S, { epoch: r.epochOf(S)!, seq: 3 })).toMatchObject({ resume: 'page' });
    expect(r.resume(S, { epoch: r.epochOf(S)!, seq: 4 })).toMatchObject({ resume: 'events' });
  });
});

describe('direct-send uncertainty', () => {
  it('does not call a pending direct operation not-received', () => {
    const r = new SessionRecords(); r.begin(S);
    r.noteSendPending(S, 'send-pending');
    expect(r.sendOutcomes(S, ['send-pending', 'never'], r.epochOf(S)).outcomes)
      .toEqual({ 'send-pending': 'unknown', never: 'not-received' });
    r.noteSend(S, 'send-pending');
    expect(r.sendOutcomes(S, ['send-pending'], r.epochOf(S)).outcomes['send-pending']).toBe('received');
  });

  it('clears uncertainty only after definite pre-effect refusal', () => {
    const r = new SessionRecords(); r.begin(S);
    r.noteSendPending(S, 'refused'); r.noteSendRefused(S, 'refused');
    expect(r.sendOutcomes(S, ['refused'], r.epochOf(S)).outcomes.refused).toBe('not-received');
    r.noteSend(S, 'accepted'); r.noteSendPending(S, 'accepted'); r.noteSendRefused(S, 'accepted');
    expect(r.sendOutcomes(S, ['accepted'], r.epochOf(S)).outcomes.accepted).toBe('received');
  });

  it('never turns evicted uncertain IDs into definite non-receipt', () => {
    const r = new SessionRecords(); r.begin(S);
    for (let i = 0; i < 600; i++) r.noteSendPending(S, `uncertain-${i}`);
    expect(r.sendOutcomes(S, ['uncertain-0', 'uncertain-599'], r.epochOf(S)).outcomes)
      .toEqual({ 'uncertain-0': 'unknown', 'uncertain-599': 'unknown' });
  });
});

describe('the epoch', () => {
  it('is new for each record, and random', () => {
    const r = new SessionRecords();
    r.begin('a'); r.begin('b');
    expect(r.epochOf('a')).toMatch(/^[0-9a-f]{16}$/);
    expect(r.epochOf('a')).not.toBe(r.epochOf('b'));
  });

  it('does not change when events arrive, including a /clear or /compact', () => {
    const r = new SessionRecords();
    r.begin(S);
    const epoch = r.epochOf(S);
    fill(r, 10);
    r.note(S, 'transcript:shrink', { sessionId: S, oldSize: 100, newSize: 5 }); // /compact and /clear truncate the file
    r.note(S, 'transcript:event', { sessionId: S, type: 'context-clear', uuid: 'c', timestamp: 1, data: {} });
    r.note(S, 'transcript:event', { sessionId: S, type: 'compact-summary', uuid: 'cs', timestamp: 2, data: { summary: 's' } });
    expect(r.epochOf(S)).toBe(epoch);
    // The shrink is itself a numbered event, so a client inside the range replays it.
    expect(r.events(S).some((e) => e.type === 'transcript:shrink')).toBe(true);
  });

  it('a session created again (resumed, or the app restarted) is a new record with a new epoch, and a number restarted at 1', () => {
    const r = new SessionRecords();
    r.begin(S);
    const first = r.epochOf(S);
    fill(r, 3);
    r.drop(S);
    r.begin(S);
    expect(r.epochOf(S)).not.toBe(first);
    expect(r.headSeq(S)).toBe(0);
  });

  it('is never reused after the session ends: a late event does not bring the record back', () => {
    const r = new SessionRecords();
    fill(r, 2);
    r.drop(S);
    expect(r.note(S, 'transcript:event', text(3))).toBeNull();
    expect(r.has(S)).toBe(false);
    expect(r.facts(S)).toBeNull();
  });
});

describe('resume: events after N, or a fresh page', () => {
  const make = () => { const r = new SessionRecords({ maxEvents: 5 }); fill(r, 12); return r; }; // holds 8..12

  it('same epoch, next event still held: send what was missed', () => {
    const r = make();
    const d = r.resume(S, { epoch: r.epochOf(S)!, seq: 9 });
    expect(d).toMatchObject({ resume: 'events', headSeq: 12 });
    expect((d as any).events.map((e: any) => e.seq)).toEqual([10, 11, 12]);
  });

  it('exactly at the oldest edge is still a replay (the next event is the first one held)', () => {
    const r = make();
    expect((r.resume(S, { epoch: r.epochOf(S)!, seq: 7 }) as any).events.map((e: any) => e.seq)).toEqual([8, 9, 10, 11, 12]);
  });

  it('older than the ring reaches: a fresh page', () => {
    const r = make();
    expect(r.resume(S, { epoch: r.epochOf(S)!, seq: 6 })).toMatchObject({ resume: 'page' });
  });

  it('a different epoch, nothing, or a number from the future: a fresh page', () => {
    const r = make();
    expect(r.resume(S, { epoch: 'other', seq: 10 })).toMatchObject({ resume: 'page' });
    expect(r.resume(S, null)).toMatchObject({ resume: 'page' });
    expect(r.resume(S, { epoch: r.epochOf(S)!, seq: 99 })).toMatchObject({ resume: 'page' });
  });

  it('already at the head: nothing to send, still a replay', () => {
    const r = make();
    expect(r.resume(S, { epoch: r.epochOf(S)!, seq: 12 })).toMatchObject({ resume: 'events', events: [] });
  });

  it('a session that does not exist answers null', () => {
    expect(new SessionRecords().resume('nope', null)).toBeNull();
  });
});

describe('open asks live outside the ring', () => {
  it('survive the ring trimming away the request that raised them', () => {
    const r = new SessionRecords();
    r.note(S, 'hook:event', ask('r1'));
    fill(r, RING_MAX_EVENTS * 3);
    expect(r.events(S).some((e) => (e.payload as any)?.type === 'PermissionRequest')).toBe(false); // trimmed out of the ring
    expect(r.openAsks(S)).toHaveLength(1); // still waiting
    expect(r.facts(S)!.awaitingCount).toBe(1);
  });

  it('leave when resolved, and when they expire (except a Claude Code ask whose hook closed: its own menu may still wait)', () => {
    const r = new SessionRecords();
    r.note(S, 'hook:event', ask('a'));
    r.note(S, 'hook:event', ask('b'));
    r.note(S, 'hook:event', ask('c'));
    r.note(S, 'hook:event', ask('d'));
    r.note(S, 'hook:event', hook('PermissionResolved', 'a'));
    r.note(S, 'hook:event', hook('PermissionExpired', 'b', { _reason: 'app-timeout' }));
    r.note(S, 'hook:event', hook('PermissionExpired', 'c', { _reason: 'hook-closed' }));
    expect(r.openAsks(S).map((e: any) => e.payload._requestId).sort()).toEqual(['c', 'd']);
    r.note(S, 'hook:event', hook('PermissionExpired', 'd')); // no reason: resolved
    expect(r.openAsks(S).map((e: any) => e.payload._requestId)).toEqual(['c']);
  });

  it('hold the whole event so a card can be drawn from it', () => {
    const r = new SessionRecords();
    r.note(S, 'hook:event', ask('r1'));
    expect(r.openAsks(S)[0]).toMatchObject({ type: 'PermissionRequest', payload: { tool_name: 'Bash' } });
  });

  it('are capped per session, so a runaway producer cannot grow the set without bound', () => {
    const r = new SessionRecords();
    for (let i = 0; i < 500; i++) r.note(S, 'hook:event', ask(`r${i}`));
    expect(r.openAsks(S).length).toBeLessThanOrEqual(200);
  });

  it('never keep a password ask (only that one is waiting), in the ring or among the asks', () => {
    const r = new SessionRecords();
    r.note(S, 'hook:event', { type: 'PasswordRequest', sessionId: S, payload: { _requestId: 'pw', command: 'sudo secret-thing', toolUseId: 't' }, timestamp: 1 });
    expect(r.facts(S)!.awaitingCount).toBe(1);
    expect(r.openAsks(S)).toEqual([]);
    expect(JSON.stringify(r.events(S))).not.toContain('secret-thing');
    r.note(S, 'hook:event', hook('PasswordResolved', 'pw'));
    expect(r.facts(S)!.awaitingCount).toBe(0);
  });
});

describe('live facts and the summary', () => {
  it('read a native session\'s queue and mode from the host, never a copy of them', () => {
    const r = new SessionRecords();
    let queue = ['q1', 'q2'];
    r.setLiveSource((id) => (id === S ? { queued: queue, permissionMode: 'auto-edit' } : null));
    r.begin(S);
    expect(r.summary(S)).toMatchObject({ queuedCount: 2 });
    // sync-fix3: no screen read the summary's mode or model, so it carries neither (the fill hands a late screen the chips).
    expect(Object.keys(r.summary(S)!).sort()).toEqual(['alerts', 'attention', 'awaitingCount', 'hasHistory', 'lastMessageAt', 'queuedCount', 'started', 'working']);
    queue = [];
    expect(r.summary(S)!.queuedCount).toBe(0);
  });

  it('take the mode and the model state from their pushes when no host answers', () => {
    const r = new SessionRecords();
    r.note(S, 'native:permission-mode', { sessionId: S, mode: 'full-auto' });
    r.note(S, 'native:model-state', { sessionId: S, modelId: 'm1', state: 'loading' });
    r.note(S, 'transcript:event', { sessionId: S, type: 'assistant-text', uuid: 'a', timestamp: 1, data: { text: 'x', model: 'claude-opus' } });
    expect(r.facts(S)).toMatchObject({ permissionMode: 'full-auto', modelState: { state: 'loading', modelId: 'm1', sizeBytes: null, loadedBytes: null }, model: 'claude-opus' });
  });

  it('prefer a relayed attention that says something is wrong, else what the events say', () => {
    const r = new SessionRecords();
    r.begin(S);
    r.noteReportedAttention(S, 'stuck');
    expect(r.summary(S)!.attention).toBe('stuck');
    r.noteReportedAttention(S, 'ok');
    expect(r.summary(S)!.attention).toBe('ok');
  });

  it('cover every live session and only those', () => {
    const r = new SessionRecords();
    r.begin('a'); r.begin('b'); r.drop('a');
    expect(Object.keys(r.summaries())).toEqual(['b']);
  });

  it('survive a host that throws (a bad read costs the host\'s facts, not the summary)', () => {
    const r = new SessionRecords();
    r.setLiveSource(() => { throw new Error('boom'); });
    r.begin(S);
    expect(r.summary(S)).toMatchObject({ queuedCount: 0 });
  });
});

describe('what is carried', () => {
  it('lists the twelve session-scoped pushes', () => {
    expect([...SESSION_SCOPED_PUSHES].sort()).toEqual([
      'agy:side-update', 'hook:event', 'native:model-state', 'native:permission-mode', 'native:session-context', 'native:shell-event',
      'session:live', 'session:meta-changed', 'session:permission-mode', 'specialists:event', 'transcript:event', 'transcript:shrink',
    ]);
  });
});

describe('sizing an event without serialising it', () => {
  const bigResult = () => ({ sessionId: S, type: 'tool-result', uuid: 'big', timestamp: 1, data: { toolUseId: 't', toolResult: 'abcdefghij\n'.repeat(480_000), isError: false } }); // ~5 MB

  it('does not JSON.stringify a 5 MB tool result, and costs a tiny fraction of serialising it', () => {
    const r = new SessionRecords();
    r.begin(S);
    const ev = bigResult();
    const spy = vi.spyOn(JSON, 'stringify');
    const c0 = process.cpuUsage();
    r.note(S, 'transcript:event', ev);
    const c = process.cpuUsage(c0);
    const stringified = spy.mock.calls.length;
    spy.mockRestore();
    const s0 = process.cpuUsage();
    JSON.stringify(ev);
    const full = process.cpuUsage(s0);
    expect(stringified).toBe(0);
    // CPU time, not wall clock. Serialising 5 MB is milliseconds; the estimate reads a length.
    // WHY the Windows slack: its CPU clock moves in ~15.6 ms steps, so even a few microseconds of
    // work can read as one whole step (15000 µs failed here daily). The JSON.stringify spy above
    // still catches a serialise there; elsewhere the strict bound stands.
    const tick = process.platform === 'win32' ? 16_000 : 1000;
    expect(c.user + c.system).toBeLessThan((full.user + full.system) / 4 + tick);
  });

  it('counts a multi-MB event as oversize (numbered, not held) and keeps the ring bound', () => {
    const r = new SessionRecords();
    r.note(S, 'transcript:event', bigResult());
    expect(r.headSeq(S)).toBe(1);
    expect(r.events(S)).toHaveLength(0);
  });

  it('tracks the JSON length closely for ordinary events (within 25%)', () => {
    for (const e of [text(1, 20), text(2, 2000), ask('r1'), { type: 'tool-use', data: { toolUseId: 't', toolName: 'Bash', toolInput: { command: 'ls -la /tmp && cat x' } } }]) {
      const real = JSON.stringify(e).length;
      expect(Math.abs(estimateSize(e) - real) / real).toBeLessThan(0.25);
    }
  });

  it('gives up walking a huge object after a fixed number of nodes (bounded CPU)', () => {
    const wide = { items: Array.from({ length: 200_000 }, (_, i) => ({ i })) };
    const c0 = process.cpuUsage();
    estimateSize(wide);
    const c = process.cpuUsage(c0);
    expect(c.user + c.system).toBeLessThan(20_000); // microseconds
  });
});

describe('the summary change announcement (what a phone\'s dots wait for)', () => {
  const userMsg = (n: number) => ({ sessionId: S, type: 'user-message', uuid: `m${n}`, timestamp: n, data: { text: 'go' } });
  const streamed = (n: number) => ({ sessionId: S, type: 'assistant-text', uuid: `t${n}`, timestamp: n, data: { text: 'w', partId: 'p' } });

  function watched() {
    const r = new SessionRecords();
    const heard: string[] = [];
    r.onSummaryChange((sid) => heard.push(sid));
    r.begin(S);
    heard.length = 0;
    return { r, heard };
  }

  it('says a session appeared and says it ended', () => {
    const r = new SessionRecords();
    const heard: string[] = [];
    r.onSummaryChange((sid) => heard.push(sid));
    r.begin(S);
    expect(heard).toEqual([S]);
    r.drop(S);
    expect(heard).toEqual([S, S]);
    r.drop(S);                                  // dropping what is not there says nothing
    expect(heard).toHaveLength(2);
  });

  it('says it the moment a turn starts, a question is raised or answered, the attention flips, and a turn ends', () => {
    const { r, heard } = watched();
    r.note(S, 'transcript:event', userMsg(1));  expect(heard).toHaveLength(1);   // working + history
    r.note(S, 'hook:event', ask('a1'));          expect(heard).toHaveLength(2);   // a question waits
    r.note(S, 'hook:event', hook('PermissionResolved', 'a1')); expect(heard).toHaveLength(3);
    r.note(S, 'transcript:event', { sessionId: S, type: 'assistant-thinking', uuid: 'h1', timestamp: 5, data: { stalled: true } }); expect(heard).toHaveLength(4);
    r.noteReportedAttention(S, 'awaiting-input'); expect(heard).toHaveLength(5);  // a window's classifier
    r.note(S, 'transcript:event', { sessionId: S, type: 'turn-complete', uuid: 'c1', timestamp: 6, data: { stopReason: 'end_turn' } }); expect(heard).toHaveLength(6);
  });

  it('stays quiet for a streamed answer: thousands of events, no summary field moves', () => {
    const { r, heard } = watched();
    r.note(S, 'transcript:event', userMsg(1));
    heard.length = 0;
    for (let i = 0; i < 500; i++) r.note(S, 'transcript:event', streamed(i));
    expect(heard.length).toBeLessThanOrEqual(1);  // only the first answer text can change a field (nothing here sets a model)
  });

  it('a listener that throws never costs the session its event', () => {
    const r = new SessionRecords();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    r.onSummaryChange(() => { throw new Error('listener bug'); });
    r.begin(S);
    expect(() => r.note(S, 'transcript:event', userMsg(1))).not.toThrow();
    expect(r.events(S)).toHaveLength(1);
    warn.mockRestore();
  });
});

describe('the summary announcement also covers the queue length', () => {
  it('announces when a native session\'s queue grows though no event carried it, and stays quiet when only the mode changes (no screen reads it from the summary)', () => {
    const r = new SessionRecords();
    let queued: string[] = [];
    let mode: string | null = 'ask';
    r.setLiveSource(() => ({ queued, permissionMode: mode }));
    r.begin(S);
    const heard: string[] = [];
    r.onSummaryChange((sid) => heard.push(sid));
    r.note(S, 'transcript:event', { sessionId: S, type: 'assistant-text', uuid: 'a', timestamp: 1, data: { text: 'x', partId: 'p' } });
    heard.length = 0;
    queued = ['q1'];
    r.note(S, 'transcript:event', { sessionId: S, type: 'assistant-text', uuid: 'b', timestamp: 2, data: { text: 'y', partId: 'p' } });
    expect(heard).toHaveLength(1);
    mode = 'auto-edit';
    r.note(S, 'transcript:event', { sessionId: S, type: 'assistant-text', uuid: 'c', timestamp: 3, data: { text: 'z', partId: 'p' } });
    expect(heard).toHaveLength(1);
  });

  it('noteHistory says a resumed conversation has history, once', () => {
    const r = new SessionRecords();
    r.begin(S);
    const heard: string[] = [];
    r.onSummaryChange((sid) => heard.push(sid));
    r.noteHistory(S); r.noteHistory(S);
    expect(heard).toEqual([S]);
    expect(r.summary(S)!.hasHistory).toBe(true);
  });
});

describe('what the computer reads a session\'s screen for', () => {
  const user = { sessionId: S, type: 'user-message', uuid: 'um1', timestamp: 1, data: { text: 'go' } };
  const toolUse = (id: string, extra: Record<string, unknown> = {}) => ({ sessionId: S, type: 'tool-use', uuid: `tu-${id}`, timestamp: 1, data: { toolUseId: id, toolName: 'Bash', ...extra } });
  const toolResult = (id: string) => ({ sessionId: S, type: 'tool-result', uuid: `tr-${id}`, timestamp: 1, data: { toolUseId: id, toolResult: 'ok', isError: false } });
  const turnDone = { sessionId: S, type: 'turn-complete', uuid: 'td1', timestamp: 2, data: {} };

  it('working, a tool running, an ask waiting, started and cards open, as plain facts', () => {
    const r = new SessionRecords();
    r.begin(S);
    expect(r.screenNeed(S)).toEqual({ working: false, toolRunning: false, asking: false, started: false, cards: 0, permissionCard: false, holdsMessageBox: false });
    r.note(S, 'transcript:event', user);
    r.note(S, 'transcript:event', toolUse('t1'));
    r.note(S, 'hook:event', ask('a1'));
    expect(r.screenNeed(S)).toEqual({ working: true, toolRunning: true, asking: true, started: true, cards: 0, permissionCard: true, holdsMessageBox: true });
    r.note(S, 'hook:event', hook('PermissionResolved', 'a1'));
    r.note(S, 'transcript:event', toolResult('t1'));
    r.note(S, 'session:live', { sessionId: S, kind: 'prompt-show', promptId: 'p1', title: 'Usage Limit Reached', buttons: [] });
    expect(r.screenNeed(S)).toEqual({ working: true, toolRunning: false, asking: false, started: true, cards: 1, permissionCard: false, holdsMessageBox: false });
    r.note(S, 'transcript:event', turnDone);
    expect(r.screenNeed(S)!.working).toBe(false);
    expect(r.screenNeed('nope')).toBeNull();
  });

  it('a helper agent\'s question is counted as asking but does not hold the message box; the conversation\'s own question and a kept one do', () => {
    const r = new SessionRecords();
    r.begin(S);
    // Claude Code stamps agent_id only on a hook fired inside a helper agent.
    r.note(S, 'hook:event', hook('PermissionRequest', 'agent-ask', { tool_name: 'Bash', agent_id: 'a7b62d22a882e3052', agent_type: 'general-purpose' }));
    expect(r.screenNeed(S)).toMatchObject({ asking: true, permissionCard: true, holdsMessageBox: false });
    r.note(S, 'hook:event', hook('PermissionRequest', 'agent-empty-id', { tool_name: 'Bash', agent_id: '' }));
    expect(r.screenNeed(S)!.holdsMessageBox).toBe(true); // an empty agent_id is not proof the ask came from a helper
    r.note(S, 'hook:event', hook('PermissionResolved', 'agent-empty-id'));
    r.note(S, 'hook:event', ask('own'));
    expect(r.screenNeed(S)!.holdsMessageBox).toBe(true);
    r.note(S, 'hook:event', hook('PermissionExpired', 'own', { _reason: 'hook-closed' }));
    expect(r.screenNeed(S)).toMatchObject({ asking: true, holdsMessageBox: true }); // kept: its menu may still wait
    r.note(S, 'hook:event', hook('PermissionResolved', 'own'));
    expect(r.screenNeed(S)).toMatchObject({ asking: true, holdsMessageBox: false });
    r.note(S, 'hook:event', hook('PasswordRequest', 'pw'));
    expect(r.screenNeed(S)!.holdsMessageBox).toBe(true);
  });

  it('a helper agent\'s question holds the message box once its hook closes, and whenever a turn is running', () => {
    const r = new SessionRecords();
    r.begin(S);
    r.note(S, 'hook:event', hook('PermissionRequest', 'agent-ask', { tool_name: 'Bash', agent_id: 'a1' }));
    expect(r.screenNeed(S)!.holdsMessageBox).toBe(false); // idle, the app's hook still holds it: Claude Code draws no menu
    r.note(S, 'hook:event', hook('PermissionExpired', 'agent-ask', { _reason: 'hook-closed' }));
    expect(r.screenNeed(S)!.holdsMessageBox).toBe(true);  // kept: Claude Code now draws its menu over the box
    r.note(S, 'hook:event', hook('PermissionResolved', 'agent-ask'));
    r.note(S, 'transcript:event', { sessionId: S, type: 'user-message', uuid: 'um-h', timestamp: 3, data: { text: 'go' } });
    r.note(S, 'hook:event', hook('PermissionRequest', 'agent-ask-2', { tool_name: 'Bash', agent_id: 'a2' }));
    expect(r.screenNeed(S)).toMatchObject({ working: true, holdsMessageBox: true }); // mid-turn the helper may be a foreground one
  });

  it('a tool running is a started tool-use without its result, never a helper\'s inner tool, and the turn ending clears them all', () => {
    const r = new SessionRecords();
    r.begin(S);
    r.note(S, 'transcript:event', user);
    r.note(S, 'transcript:event', toolUse('inner', { parentAgentToolUseId: 'outer' }));
    expect(r.screenNeed(S)!.toolRunning).toBe(false);
    r.note(S, 'transcript:event', toolUse('t1'));
    r.note(S, 'transcript:event', toolUse('t2'));
    r.note(S, 'transcript:event', toolResult('t1'));
    expect(r.screenNeed(S)!.toolRunning).toBe(true);                      // t2 is still going
    r.note(S, 'transcript:event', turnDone);
    expect(r.screenNeed(S)!.toolRunning).toBe(false);
  });

  it('an ask Claude Code closed its hook on (kept) is not waiting on the person, a password ask is', () => {
    const r = new SessionRecords();
    r.begin(S);
    r.note(S, 'hook:event', ask('a1'));
    r.note(S, 'hook:event', { type: 'PermissionExpired', sessionId: S, payload: { _requestId: 'a1', _reason: 'hook-closed' }, timestamp: 2 });
    expect(r.screenNeed(S)!.asking).toBe(false);
    r.note(S, 'hook:event', { type: 'PasswordRequest', sessionId: S, payload: { _requestId: 'pw1' }, timestamp: 3 });
    expect(r.screenNeed(S)!.asking).toBe(true);
  });

  it('tells its one listener only when one of those facts changes (a streamed answer of thousands of events is silent), and when the session ends', () => {
    const r = new SessionRecords();
    r.begin(S);
    const heard: string[] = [];
    r.onScreenNeedChange((id) => heard.push(id));
    r.note(S, 'transcript:event', user);                                   // working
    expect(heard).toHaveLength(1);
    for (let i = 0; i < 300; i++) r.note(S, 'transcript:event', text(i + 10));
    expect(heard).toHaveLength(1);
    r.note(S, 'hook:event', hook('PostToolUse', 'x'));                      // the first hook: started
    expect(heard).toHaveLength(2);
    r.note(S, 'transcript:event', turnDone);
    expect(heard).toHaveLength(3);
    r.drop(S);
    expect(heard).toHaveLength(4);
    expect(r.screenNeed(S)).toBeNull();
  });
});

describe('a message that starts a turn', () => {
  it('a picture sent with no words counts, so the conversation reads as working while Claude replies', () => {
    const r = new SessionRecords();
    r.begin(S);
    r.note(S, 'transcript:event', { sessionId: S, type: 'user-message', uuid: 'p', timestamp: 1, data: { text: '', attachedFiles: ['/tmp/paste-1.png'] } });
    expect(r.screenNeed(S)!.working).toBe(true);
  });
  it('a user line with neither words nor files does not', () => {
    const r = new SessionRecords();
    r.begin(S);
    r.note(S, 'transcript:event', { sessionId: S, type: 'user-message', uuid: 'p', timestamp: 1, data: { text: '' } });
    expect(r.screenNeed(S)!.working).toBe(false);
  });
});

describe('what a summary says about "stuck"', () => {
  it('the computer\'s reading shows when nothing else is wrong, another writer\'s state wins, and the turn ending takes it back', () => {
    const r = new SessionRecords();
    r.begin(S);
    r.note(S, 'transcript:event', { sessionId: S, type: 'user-message', uuid: 'u', timestamp: 1, data: { text: 'go' } });
    r.note(S, 'session:live', { sessionId: S, kind: 'attention', state: 'stuck' });
    expect(r.summary(S)!.attention).toBe('stuck');
    r.note(S, 'transcript:event', { sessionId: S, type: 'session-error', uuid: 'e', timestamp: 2, data: {} });
    expect(r.summary(S)!.attention).toBe('error');
    r.note(S, 'session:live', { sessionId: S, kind: 'attention', state: 'stuck' });
    r.note(S, 'transcript:event', { sessionId: S, type: 'user-message', uuid: 'u2', timestamp: 3, data: { text: 'again' } });
    r.note(S, 'session:live', { sessionId: S, kind: 'attention', state: 'stuck' });
    r.note(S, 'transcript:event', { sessionId: S, type: 'turn-complete', uuid: 't', timestamp: 4, data: {} });
    expect(r.summary(S)!.attention).toBe('ok');
    expect(r.liveFill(S).some((p: any) => p.payload.kind === 'attention')).toBe(false);
  });

  it('a dot that changes because of it is announced', () => {
    const r = new SessionRecords();
    r.begin(S);
    const heard: string[] = [];
    r.onSummaryChange((id) => heard.push(id));
    r.note(S, 'session:live', { sessionId: S, kind: 'attention', state: 'stuck' });
    expect(heard).toEqual([S]);
  });
});
