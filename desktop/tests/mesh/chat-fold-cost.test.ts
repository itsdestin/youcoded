// The Resume list is rebuilt on every screen refresh of a watched chat, on the app's one main thread: folding leftover copies must cost
// about one hash per chat, never one per pair of chats (521 real chats blocked the app for 3 s at a time).
import { describe, expect, it, vi } from 'vitest';
const count = vi.hoisted(() => ({ n: 0 }));
vi.mock('node:crypto', async (orig) => { const real = await orig<typeof import('node:crypto')>(); return { ...real, createHash: (...a: Parameters<typeof real.createHash>) => { count.n++; return real.createHash(...a); } }; });
import { randomBytes } from 'node:crypto';
import { foldedChats, placedNonce } from '../../src/main/mesh/chat-fold';
import type { ChatRow } from '../../src/main/mesh/chat-read';

const row = (chatId: string, version: string): ChatRow => ({ chatId, deleted: false, versions: [{ version }] }) as unknown as ChatRow;

describe('folding leftover copies', () => {
  const chats = Array.from({ length: 600 }, (_, i) => `chat-${i}`);
  const nonces = new Map<string, Buffer>(chats.map((c) => [Buffer.from(c).toString('hex'), randomBytes(16)]));
  // the last chat is the leftover copy of an early one, made at a later generation
  nonces.set(Buffer.from('chat-599').toString('hex'), placedNonce('chat-7', 'chat-599', 3));
  const rows = chats.map((c) => row(c, Buffer.from(c).toString('hex')));
  const describeVersion = (wire: Buffer) => ({ nonce: nonces.get(wire.toString('hex')) }) as never;

  it('folds the leftover and nothing else, without hashing every pair of chats', async () => {
    count.n = 0;
    expect([...await foldedChats(rows, describeVersion, async () => false)]).toEqual(['chat-599']);
    expect(count.n).toBeLessThanOrEqual(2 * chats.length + 32);
  });
  it('keeps a leftover that must stay', async () => {
    expect((await foldedChats(rows, describeVersion, async () => true)).size).toBe(0);
  });
});
