// Part of a chat is never taken for the whole of it, whatever stopped the copy (a full disk leaves it `stuck`).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatFacts } from '../../src/main/mesh/chat-facts';
import type { ChatRow } from '../../src/main/mesh/chat-read';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });

const stuck = { version: 'bb', writer: 'w', mine: false, lines: 4, state: 'stuck', behindBy: 2, bytes: 10, heldBy: ['w'] };
const row = { chatId: 'claude-code:5d2b7a10-3c4e-4f6a-8b19-0e7c2d9a4f55', runtime: 'claude-code', state: 'ok', hostDevice: 'w', mainVersion: 'aa', project: null, flags: {}, versions: [stuck] } as unknown as ChatRow;

describe('a copy that stopped part way', () => {
  it('is not shown as here while a device with the rest is on', () => {
    const [f] = chatFacts([{ ...row, mainVersion: 'bb' }], { self: 'me', online: new Set(['w']), names: new Map() });
    expect(f.contents).toBe('arriving');
  });
  it('cannot be resumed as another version', async () => {
    W = serviceWorld(['A']); const A = await W.boot('A', { chatRoots: [{ runtime: 'claude-code', dir: '/nowhere' }] });
    await A.svc.createSet();
    vi.spyOn(A.svc, 'chats').mockResolvedValue([row]);
    expect(await A.svc.chatOwner.resumeVersion(row.chatId, 'bb')).toEqual({ ok: false, why: 'not-here' });
  }, 60_000);
});
