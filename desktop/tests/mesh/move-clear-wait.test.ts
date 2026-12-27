// A /clear from a watching device waits longer than the running device does for the new conversation, so a slow clear is never shown as failed when it worked.
import { describe, expect, it, vi } from 'vitest';
import { settle, watchWorld } from './watch-world';

const V = 'chat-1';
describe('/clear from a watching device', () => {
  it('is still waited for after the time an ordinary call gives up', async () => {
    const w = await watchWorld(['host', 'watcher']);
    w.devs.host.chat.hosted.set(V, 'claim-1');
    const p = w.devs.watcher.watching.client.watch(w.devs.host.hex, V);
    // WHY wait for the watch to be live instead of one fixed settle: a call made before the first snapshot has arrived is (correctly) answered at once as not-sent / `connecting`, never queued. On a busy machine 25 ms is
    // not enough for the snapshot, so the test's own call was answered 'connecting' instead of being waited for. The call must be made on a live watch, however long that takes.
    await vi.waitFor(() => expect(p.state).toBe('live'), { timeout: 60_000, interval: 10 });
    const releases: Array<() => void> = [];
    w.devs.host.chat.onCall = () => new Promise((r) => { releases.push(() => r({ status: 'accepted' })); });
    const clear = p.call('session:claude-control', { kind: 'command', command: 'clear' });
    const plain = p.call('native:interrupt', {});
    let done: string | null = null; void clear.then((r) => { done = r.state; });
    await settle(); await w.clock.advance(9_000);
    expect(await plain).toMatchObject({ reason: 'no-answer' });
    expect(done).toBeNull();                                 // the clear is still being waited for
    for (const r of releases) r(); await settle();
    expect(await clear).toMatchObject({ state: 'sent' });
  });
});

describe('a send from a watching device', () => {
  // WHY: the running device may have to start the chat first and waits up to 5 s for it (main/first-start.ts); the plain 8 s limit then showed "unsure" for a message that arrived
  it('is waited for while the running device starts the chat', async () => {
    const w = await watchWorld(['host', 'watcher']);
    w.devs.host.chat.hosted.set(V, 'claim-1');
    const p = w.devs.watcher.watching.client.watch(w.devs.host.hex, V);
    await vi.waitFor(() => expect(p.state).toBe('live'), { timeout: 60_000, interval: 10 });
    let release = (): void => undefined;
    w.devs.host.chat.onCall = () => new Promise((r) => { release = () => r({ status: 'accepted' }); });
    const send = p.call('session:claude-control', { kind: 'send-text', text: 'hi', sendId: 's1' });
    let done: string | null = null; void send.then((r) => { done = r.state; });
    await settle(); await w.clock.advance(12_000);
    expect(done).toBeNull();
    release(); await settle();
    expect(await send).toMatchObject({ state: 'sent' });
  });
});
