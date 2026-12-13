// The "a new message from the person exists" proof the Full Auto gate relies on (card 267, design §4).
// humanUserUuid is a NEW record fact; turnUserUuid (what Stop confirmation reads) must stay exactly as it was.
import { describe, it, expect } from 'vitest';
import { SessionRecords } from '../src/main/session-record';
import { isHumanUserMessage } from '../src/main/media/human-message';
import { parseTranscriptLine } from '../src/main/transcript-watcher';

const S = 's1';
const um = (uuid: string, data: Record<string, unknown>) => ({ type: 'user-message', sessionId: S, uuid, timestamp: 1, data: { text: 'hello', ...data } });

// One fixture per row kind the transcript can carry.
const FIXTURES: Array<[string, any, boolean]> = [
  ['a typed message', um('h1', {}), true],
  ['a typed message with attached files', um('h2', { attachedFiles: ['/a.png'] }), true],
  ['a native specialist report (injected)', um('n1', { injected: 'specialist-report', injectedMeta: { kind: 'specialist-report' } }), false],
  ['a native shell-complete notice (injected)', um('n2', { injected: 'shell-complete' }), false],
  ['a slash command', um('c1', { slashCommand: true }), false],
  ['a sub-agent stamped message', um('a1', { parentAgentToolUseId: 'tu1' }), false],
  ['a Claude Code task-notification wrapped as text', um('t1', { text: '<task-notification><task-id>x</task-id></task-notification>' }), false],
  ['a Claude Code system-reminder wrapped as text', um('t2', { text: '<system-reminder>hi</system-reminder>' }), false],
  ['a row the watcher marked as a task-notification origin, with plain text', um('o1', { originKind: 'task-notification' }), false],
  ['a row the watcher marked as a peer session origin', um('o2', { originKind: 'peer' }), false],
  ['a row from the app composer (the queue)', um('o3', { originKind: 'composer' }), true],
  ['a Claude Code meta row', um('m1', { isMeta: true }), false],
  ['an empty message', um('e1', { text: '' }), false],
  ['a message with no uuid', { type: 'user-message', sessionId: S, timestamp: 1, data: { text: 'x' } }, false],
  ['a background-task event (Claude Code task notice)', { type: 'background-task', sessionId: S, uuid: 'b1', timestamp: 1, data: { text: 'done' } }, false],
  ['a skill-invoked event', { type: 'skill-invoked', sessionId: S, uuid: 's1', timestamp: 1, data: { text: 'x' } }, false],
  ['an assistant message', { type: 'assistant-text', sessionId: S, uuid: 'x1', timestamp: 1, data: { text: 'x' } }, false],
];

describe('isHumanUserMessage: exact test with a fixture per row kind', () => {
  for (const [name, ev, expected] of FIXTURES) it(`${expected ? 'counts' : 'does not count'}: ${name}`, () => expect(isHumanUserMessage(ev)).toBe(expected));
});

describe('the record folds humanUserUuid', () => {
  const rec = () => { const r = new SessionRecords(); r.begin(S); return r; };
  it('a real message sets it; an injected notice does not', () => {
    const r = rec();
    r.note(S, 'transcript:event', um('h1', {}));
    expect(r.facts(S)!.humanUserUuid).toBe('h1');
    r.note(S, 'transcript:event', um('n1', { injected: 'specialist-report' }));
    expect(r.facts(S)!.humanUserUuid).toBe('h1');
  });
  it('an injected notice alone never sets it', () => {
    const r = rec();
    r.note(S, 'transcript:event', um('n1', { injected: 'shell-complete' }));
    expect(r.facts(S)!.humanUserUuid).toBeUndefined();
  });
  it('a restart (a new record) starts closed', () => {
    const a = rec(); a.note(S, 'transcript:event', um('h1', {}));
    expect(rec().facts(S)!.humanUserUuid).toBeUndefined();
  });
  it('events while a replay is running never set it; after replay-complete they do', () => {
    const r = rec();
    r.beginReplay(S);
    r.note(S, 'transcript:event', um('old1', {}));
    expect(r.facts(S)!.humanUserUuid).toBeUndefined();
    r.note(S, 'transcript:event', { type: 'replay-complete', sessionId: S, uuid: 'rc', timestamp: 2, data: {} });
    r.note(S, 'transcript:event', um('new1', {}));
    expect(r.facts(S)!.humanUserUuid).toBe('new1');
  });
  it('turnUserUuid is untouched: a notice-opened turn still carries the notice uuid, and Stop still confirms it', () => {
    const r = rec();
    r.note(S, 'transcript:event', um('n1', { injected: 'specialist-report' }));
    expect(r.facts(S)).toMatchObject({ working: true, turnUserUuid: 'n1' });
    r.note(S, 'session:live', { sessionId: S, kind: 'stop-confirmed', id: 'r1', userUuid: 'n1', at: 5 });
    expect(r.facts(S)!.working).toBe(false);
  });
});

describe('the last hook event\'s permission_mode and the media-ask fact', () => {
  const rec = () => { const r = new SessionRecords(); r.begin(S); return r; };
  it('remembers the newest permission_mode a hook carried', () => {
    const r = rec();
    expect(r.hookPermissionModeOf(S)).toBeNull();
    r.note(S, 'hook:event', { type: 'PreToolUse', sessionId: S, payload: { permission_mode: 'bypassPermissions' }, timestamp: 1 });
    expect(r.hookPermissionModeOf(S)).toBe('bypassPermissions');
    r.note(S, 'hook:event', { type: 'PreToolUse', sessionId: S, payload: { permission_mode: 'default' }, timestamp: 2 });
    expect(r.hookPermissionModeOf(S)).toBe('default');
    r.note(S, 'hook:event', { type: 'PostToolUse', sessionId: S, payload: {}, timestamp: 3 });
    expect(r.hookPermissionModeOf(S)).toBe('default'); // an event with no mode changes nothing
  });
  it('keeps an open media ask for a late screen, and a null clears it', () => {
    const r = rec();
    const ask = { id: 'ma_1', kind: 'approve', media: 'picture', prompt: 'a cat', at: 1 };
    r.note(S, 'session:live', { sessionId: S, kind: 'media-ask', ask });
    expect(r.mediaAskOf(S)).toEqual(ask);
    expect(r.liveFill(S)).toContainEqual({ type: 'session:live', payload: { sessionId: S, kind: 'media-ask', ask } });
    r.note(S, 'session:live', { sessionId: S, kind: 'media-ask', ask: null });
    expect(r.mediaAskOf(S)).toBeNull();
    expect(r.liveFill(S).some((p: any) => p.payload.kind === 'media-ask')).toBe(false);
  });
});

describe('the transcript watcher stamps where a user row came from', () => {
  const line = (origin: unknown) => JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', ...(origin ? { origin } : {}), message: { role: 'user', content: 'please carry on' } });
  const first = (l: string) => parseTranscriptLine(l, S).find((e: any) => e.type === 'user-message') as any;
  it('a plain typed row carries no origin and counts', () => { const e = first(line(undefined)); expect(e.data.originKind).toBeUndefined(); expect(isHumanUserMessage(e)).toBe(true); });
  it('origin human counts', () => expect(isHumanUserMessage(first(line({ kind: 'human' })))).toBe(true));
  it('a task-notification origin does not count even when its text carries no wrapper tag', () => {
    const e = first(line({ kind: 'task-notification' })); expect(e.data.originKind).toBe('task-notification'); expect(isHumanUserMessage(e)).toBe(false);
  });
  it('a peer origin does not count', () => expect(isHumanUserMessage(first(line({ kind: 'peer' })))).toBe(false));
});
