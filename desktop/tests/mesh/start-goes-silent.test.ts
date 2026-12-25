// A running computer says "I'm starting it" again and again while it does. One that says it and then falls silent is treated like any silent one: offline once it is not on; loading while it is.
import { describe, expect, it } from 'vitest';
import { watchWorld } from './watch-world';

const V = 'ab'.repeat(32);
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

describe('a start the running computer announces', () => {
  it.each([['is waited for while it keeps saying so', false], ['and then silence ends like any silence', true]] as const)('%s', async (_name, silent) => {
    const w = await watchWorld(['host', 'watcher']);
    const { host, watcher } = w.devs;
    host.chat.hosted.set(V, 'claim-1');
    host.chat.open = ((_v: string, _wake?: boolean, _old?: boolean, _send?: boolean, starting?: () => void) => { starting?.(); return new Promise(() => {}); }) as never;
    const proxy = watcher.watching.client.watch(host.hex, V);
    await w.clock.advance(1_000); await settle();
    if (silent) { host.watching.router.stop(); watcher.carrier.setOnline(false); }   // (gone: no more beats, and not on)
    for (let i = 0; i < 30; i++) { await w.clock.advance(1_000); await settle(); }
    expect(proxy.state).toBe(silent ? 'host-offline' : 'connecting');
  }, 30_000);
});
