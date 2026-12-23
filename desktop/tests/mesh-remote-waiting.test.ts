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
