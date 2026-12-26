import { describe, it, expect } from 'vitest';
import { buildInbox, capStrings, type ListInput, type ListSession } from '../src/main/inbox/inbox-list';
import { ccProjectSlug, nativeStoreSlug } from '../src/main/slug-encoding';
import type { SessionSummary } from '../src/shared/session-summary-types';

const sum = (o: Partial<SessionSummary> = {}): SessionSummary =>
  ({ working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ...o });
const ask = (id: string, tool = 'Bash', input: Record<string, unknown> = { command: 'ls' }, expired = false) =>
  ({ expired, event: { type: 'PermissionRequest', payload: { _requestId: id, tool_name: tool, tool_input: input } } });
const question = (id: string, q = 'Which colour?') => ask(id, 'AskUserQuestion', { questions: [{ question: q, options: [{ label: 'Red' }] }] });
const session = (id: string, o: Partial<ListSession> = {}): ListSession =>
  ({ id, conversationId: `conv-${id}`, name: `Chat ${id}`, cwd: '/p', provider: 'claude', summary: sum(), asks: [], waits: [], ...o });
const build = (o: Partial<ListInput> = {}) => buildInbox({ sessions: [], saved: [], snoozes: {}, seen: new Map(), closed: {}, now: 1000, ...o });

describe('inbox list', () => {
  it('one card per ask, keyed by request id, with its kind and title', () => {
    const s = build({ sessions: [session('a', { summary: sum({ awaitingCount: 3 }), asks: [question('q'), ask('p'), ask('pl', 'ExitPlanMode', { plan: 'x' })] })] });
    expect(s.items.map((i) => [i.id, i.kind, i.title])).toEqual([
      ['p', 'permission', 'Wants to run: ls'], ['pl', 'plan', 'Has a plan for you to approve'], ['q', 'question', 'Which colour?'],
    ]);
    expect(s.items[0].ask?.payload.tool_name).toBe('Bash');
  });

  it('an ask whose hook closed can only be opened in the chat', () => {
    const s = build({ sessions: [session('a', { asks: [{ ...question('q'), expired: true }] })] });
    expect(s.items[0]).toMatchObject({ kind: 'elsewhere', title: 'Which colour?' });
    expect(s.items[0].ask).toBeUndefined();
  });

  it('orders needs-you, then finished, then working, oldest first in each', () => {
    const s = build({
      seen: new Map([['new', 900], ['old', 100]]),
      sessions: [
        session('w', { summary: sum({ working: true }), runningTool: 'Bash' }),
        session('f', { summary: sum({ ready: true, lastMessageAt: 50 }) }),
        session('a', { summary: sum({ awaitingCount: 1 }), asks: [ask('new')] }),
        session('b', { summary: sum({ awaitingCount: 1 }), asks: [ask('old')] }),
      ],
    });
    expect(s.items.map((i) => i.id)).toEqual(['old', 'new', 'finished:f:50', 'working:w']);
    expect(s.items[3]).toMatchObject({ tool: 'Bash', title: '' });
  });

  it('working wins over ready, and a chat with an ask shows no row of its own', () => {
    const s = build({ sessions: [
      session('a', { summary: sum({ working: true, ready: true }) }),
      session('b', { summary: sum({ working: true, awaitingCount: 1 }), asks: [ask('x')] }),
    ] });
    expect(s.items.map((i) => i.id)).toEqual(['x', 'working:a']);
  });

  it('dot: waiting things, never finished or working', () => {
    expect(build({ sessions: [session('f', { summary: sum({ ready: true }) }), session('w', { summary: sum({ working: true }) })] }).dot).toBe(false);
    expect(build({ sessions: [session('a', { summary: sum({ awaitingCount: 1 }), asks: [ask('x')] })] }).dot).toBe(true);
  });

  it('snooze hides one item from the dot, never a later one from the same chat, and runs out', () => {
    const one = [session('a', { summary: sum({ awaitingCount: 1 }), asks: [ask('x')] })];
    const snoozed = build({ sessions: one, snoozes: { x: 2000 } });
    expect(snoozed.dot).toBe(false);
    expect(snoozed.items[0].snoozedUntil).toBe(2000);
    expect(build({ sessions: one, snoozes: { x: 999 } }).dot).toBe(true);
    const two = [session('a', { summary: sum({ awaitingCount: 2 }), asks: [ask('x'), ask('y')] })];
    expect(build({ sessions: two, snoozes: { x: 2000 } }).dot).toBe(true);
  });

  it('waits with no ask are open-the-chat cards; a red chat with nothing else still gets one', () => {
    const s = build({ sessions: [
      session('a', { summary: sum({ awaitingCount: 1, haltedCount: 1 }), waits: [{ id: 'prompt:1', text: 'Claude Code is asking something', at: 5 }] }),
      session('b', { summary: sum({ awaitingCount: 1, haltedCount: 1, note: 'Needs your answer', alerts: 2 }) }),
    ] });
    expect(s.items.map((i) => [i.id, i.kind, i.title])).toEqual([
      ['prompt:1', 'elsewhere', 'Claude Code is asking something'], ['wait:b:2', 'elsewhere', 'Needs your answer'],
    ]);
  });

  it('a saved question keeps its id and is marked saved', () => {
    const s = build({ saved: [{ id: 'q', conversationId: 'c1', sessionId: null, name: 'Old', cwd: '/p', provider: 'claude', kind: 'question', title: 'Which?', since: 7, payload: { tool_name: 'AskUserQuestion' } }] });
    expect(s.items[0]).toMatchObject({ id: 'q', kind: 'question', saved: true, sessionId: null, waitingSince: 7 });
    expect(s.dot).toBe(true);
  });

  it('caps long strings for the push, but not for the item asked for', () => {
    const long = 'x'.repeat(9000);
    const one = [session('a', { summary: sum({ awaitingCount: 1 }), asks: [ask('x', 'Write', { content: long })] })];
    const capped = build({ sessions: one }).items[0].ask!;
    expect(capped.truncated).toBe(true);
    expect((capped.payload.tool_input as any).content.length).toBeLessThan(5000);
    const full = build({ sessions: one, fullItemId: 'x' }).items[0].ask!;
    expect((full.payload.tool_input as any).content).toBe(long);
    expect(capStrings({ a: ['ok'] }, 10)).toEqual({ value: { a: ['ok'] }, truncated: false });
  });

  it('an amber chat ("May need you") is an open-the-chat card, even while it works', () => {
    const s = build({ sessions: [session('a', { summary: sum({ working: true, mayNeedYou: true, lastMessageAt: 40 }) })] });
    expect(s.items).toEqual([expect.objectContaining({ id: 'maybe:a:40', kind: 'elsewhere', mayNeedYou: true, sessionId: 'a' })]);
    expect(s.dot).toBe(true);
  });

  it('a chat that is already asking shows no amber card as well', () => {
    const s = build({ sessions: [session('a', { summary: sum({ awaitingCount: 1, mayNeedYou: true }), asks: [ask('x')] })] });
    expect(s.items.map((i) => i.id)).toEqual(['x']);
  });

  it('a saved ask says where its conversation is filed, so it can be reopened', () => {
    const s = build({ saved: [{ id: 'p', conversationId: 'c1', sessionId: null, name: 'Old', cwd: '/home/me/x', provider: 'claude', kind: 'permission', title: 't', since: 7, payload: { tool_name: 'Bash' }, binding: { providerId: 'p1', modelId: 'm1' } }] });
    expect(s.items[0]).toMatchObject({ projectSlug: '-home-me-x', binding: { providerId: 'p1', modelId: 'm1' } });
  });

  it.each([['claude', ccProjectSlug], ['native', nativeStoreSlug], ['antigravity', nativeStoreSlug]] as const)(
    'a saved %s ask names the folder that kind of chat is kept in', (provider, slugOf) => {
      const cwd = '/home/me/my_site v1.2';
      expect(ccProjectSlug(cwd)).not.toBe(nativeStoreSlug(cwd));
      const s = build({ saved: [{ id: 'q', conversationId: 'c1', sessionId: null, name: 'Old', cwd, provider, kind: 'question', title: 't', since: 7, payload: { tool_name: 'AskUserQuestion' } }] });
      expect(s.items[0].projectSlug).toBe(slugOf(cwd));
    });
});
