// "The second button took minutes to wake" (fourth live run, E3): a popup asks the same holder again every few seconds, each time with a new id. While the holder is still busy working out the first
// answer, the repeat asks must JOIN that work (one computation, every ask answered), never start the slow work again.
import { describe, expect, it, vi } from 'vitest';
import { A_HEX, CHAT, rig } from './fetch-rig';

describe('repeat asks while the holder is still working', () => {
  it('three asks with different ids run the work once and all three are answered', async () => {
    let calls = 0; let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const r = await rig({ holderPort: { projectOfChat: async (c: string) => { calls++; await gate; return r.chats.get(c) ?? 'no-such-chat'; } } });
    r.world.write('A', 'a.txt', 'hello');
    const asks = [r.client.ask(A_HEX, CHAT), r.client.ask(A_HEX, CHAT), r.client.ask(A_HEX, CHAT)];
    await vi.waitFor(() => expect(r.sent.filter((x) => x.kind === 'fetch.probe').length).toBe(3));   // all three asks have gone out
    await vi.waitFor(() => expect(calls).toBe(1));
    release();
    const got = await Promise.all(asks);
    expect(got.every((g) => g.ok)).toBe(true);
    expect(calls).toBe(1);
  });
});
