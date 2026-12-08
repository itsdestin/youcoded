// A /clear from a watching device waits longer than the running device does for the new conversation, so a slow clear is never shown as failed when it worked.
import { describe, expect, it } from 'vitest';
import { settle, watchWorld } from './watch-world';

const V = 'chat-1';
describe('/clear from a watching device', () => {
  it('is still waited for after the time an ordinary call gives up', async () => {
    const w = await watchWorld(['host', 'watcher']);
    w.devs.host.chat.hosted.set(V, 'claim-1');
    const p = w.devs.watcher.watching.client.watch(w.devs.host.hex, V); await settle();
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
