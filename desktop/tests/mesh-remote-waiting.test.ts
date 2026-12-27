// What a watched chat's tab has heard is waiting on the running computer, still known after that computer goes quiet.
import { describe, expect, it } from 'vitest';
import { RemoteChats } from '../src/main/mesh-remote-chats';
import { AudienceFills } from '../src/main/audience-fill';

describe('watched waiting messages', () => {
  it('follow the running computer’s list, leaving out ones being sent or unconfirmed', async () => {
    let on: { onPush(p: unknown): void } | null = null;
    const reply = { ok: true, hostSessionId: 'host-session', before: [], after: [] };
    const proxy = { state: 'live', version: 'v1', hostDevice: 'aa', close: () => undefined, ask: () => undefined, subscribe: (l: any) => { on = l; queueMicrotask(() => l.onOpen?.(reply)); return () => undefined; } };
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 1, chatOfVersion: () => 'claude-code:c1' });
    expect((await rc.show(proxy as never, {})).ok).toBe(true);
    const queue = (rows: object[]) => on!.onPush({ type: 'session:live', payload: { sessionId: 'host-session', kind: 'queue', queue: rows } });
    queue([{ queueId: 'a', content: 'waits', timestamp: 2, attachments: ['/x.png'] }, { queueId: 'b', content: 'going', timestamp: 3, status: 'delivering' }, { queueId: 'c', content: 'unsure', timestamp: 4, status: 'uncertain' }]);
    expect(rc.waitingOf('claude-code:c1')).toEqual([{ id: 'a', content: 'waits', text: 'waits', attachments: ['/x.png'], timestamp: 2 }]);
    expect(rc.waitingOf('claude-code:other')).toEqual([]);
    queue([]);
    expect(rc.waitingOf('claude-code:c1')).toEqual([]);
  });
});

describe('the cards of a computer that left the group', () => {
  it('go from the open view, from a chat still asking and only from that computer\u2019s chats', async () => {
    let on: { onPush(p: unknown): void } | null = null;
    const live = (body: object) => ({ type: 'session:live', payload: { sessionId: 'host-session', ...body } });
    const hook = (type: string, id: string) => ({ type: 'hook:event', payload: { type, sessionId: 'host-session', payload: { _requestId: id } } });
    const reply = { ok: true, hostSessionId: 'host-session', before: [live({ kind: 'prompt-show', promptId: 'trust', title: 'Trust this folder?', buttons: [] })], after: [hook('PermissionRequest', 'r1'), hook('PermissionRequest', 'r2'), hook('PermissionResolved', 'r2')] };
    const proxy = { state: 'live', version: 'v1', hostDevice: 'aa', close: () => undefined, ask: () => undefined, subscribe: (l: any) => { on = l; queueMicrotask(() => l.onOpen?.(reply)); return () => undefined; } };
    const sent: any[] = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push([channel, args[0]]); }, isLocalSession: () => false, defaultWindowId: () => 1, chatOfVersion: () => 'claude-code:c1' });
    expect((await rc.show(proxy as never, {})).ok).toBe(true);
    on!.onPush(live({ kind: 'media-ask', ask: { id: 'm' } }));
    sent.length = 0;
    rc.dropCardsOf('bb');
    expect(sent).toEqual([]);
    rc.dropCardsOf('aa');
    expect(sent.map(([channel, p]) => [channel, p.kind ?? p.type, p.promptId ?? p.payload?._requestId ?? p.ask])).toEqual([
      ['session:live', 'prompt-dismiss', 'trust'], ['hook:event', 'PermissionExpired', 'r1'], ['session:live', 'media-ask', null]]);
    expect(rc.hasAsk('r1')).toBe(false);
    sent.length = 0;
    rc.dropCardsOf('aa');
    expect(sent).toEqual([]);
  });
});
