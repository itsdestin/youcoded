// Chat keys wired to sessions (card 267, design §5): native = session id; Claude Code = the first conversation id seen,
// with an alias written (and awaited) on /clear so spend follows the chat across the rotation and a later resume.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MediaLedger } from '../src/main/media/ledger';
import { ChatKeys } from '../src/main/media/chat-keys';

let home: string;
beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'media-keys-')); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });
const ledger = async () => { const l = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null }); await l.init(); return l; };
const keys = (l: MediaLedger, native: string[] = []) => new ChatKeys({ ledger: l, ownsLastingId: (id) => native.includes(id), warn: () => {} });
async function spend(l: MediaLedger, chat: string, usd: number) {
  const r = await l.reserve(chat, usd, 'a'); if (!r.ok) throw new Error('refused');
  await l.markSent(chat, r.chargeId); await l.settle(chat, r.chargeId, usd);
}

describe('chat keys', () => {
  it('a native chat is its own session id', async () => {
    expect(keys(await ledger(), ['n1']).keyOf('n1')).toBe('n1');
  });
  it('a Claude Code chat has NO key before its first SessionStart (the call refuses)', async () => {
    expect(keys(await ledger()).keyOf('d1')).toBeNull();
  });
  it('the first conversation id seen becomes the key', async () => {
    const k = keys(await ledger());
    await k.onSessionStart('d1', 'claude-A', 'startup', true);
    expect(k.keyOf('d1')).toBe('claude-A');
  });
  it('start, spend, /clear, spend, quit, resume the post-clear id: one entry with both', async () => {
    const l = await ledger();
    const k = keys(l);
    await k.onSessionStart('d1', 'A', 'startup', true);
    await spend(l, k.keyOf('d1')!, 1);
    await k.onSessionStart('d1', 'B', 'clear', true); // /clear rotates the Claude id
    expect(k.keyOf('d1')).toBe('A'); // the chat keeps its key
    await spend(l, k.keyOf('d1')!, 2);
    // quit; a new app run resumes the post-clear conversation B
    const l2 = await ledger(); const k2 = keys(l2);
    await k2.onSpawn('d9', 'B');
    expect(k2.keyOf('d9')).toBe('A');
    expect(l2.view('A').spentUsd).toBeCloseTo(3);
  });
  it('an in-session /resume onto another conversation does not inherit', async () => {
    const l = await ledger(); const k = keys(l);
    await k.onSessionStart('d1', 'A', 'startup', true);
    await k.onSessionStart('d1', 'Z', 'resume', false);
    expect(k.keyOf('d1')).toBe('A'); // old key stays for this process
    expect(l.aliases()).not.toHaveProperty('Z');
  });
  it('a missing source aliases only when the new transcript is empty, else warns and does not alias', async () => {
    const l = await ledger(); const warn = vi.fn();
    const k = new ChatKeys({ ledger: l, ownsLastingId: () => false, warn });
    await k.onSessionStart('d1', 'A', 'startup', true);
    await k.onSessionStart('d1', 'B', undefined, true);
    expect(l.aliases().B).toBe('A');
    await k.onSessionStart('d1', 'C', undefined, false);
    expect(l.aliases()).not.toHaveProperty('C');
    expect(warn).toHaveBeenCalled();
  });
  it('a resume at spawn looks up aliases[id] ?? id', async () => {
    const l = await ledger(); await l.setAlias('B', 'A');
    const k = keys(l);
    await k.onSpawn('d1', 'B'); expect(k.keyOf('d1')).toBe('A');
    await k.onSpawn('d2', 'Q'); expect(k.keyOf('d2')).toBe('Q');
  });
  it('forget drops the in-memory key', async () => {
    const k = keys(await ledger()); await k.onSessionStart('d1', 'A', 'startup', true);
    k.forget('d1'); expect(k.keyOf('d1')).toBeNull();
  });
});

describe('SessionStart updates for one session run one at a time, in arrival order', () => {
  it('two /clear events never write their aliases at the same time', async () => {
    const l = await ledger(); const k = keys(l);
    await k.onSessionStart('d1', 'A', 'startup', true);
    let live = 0, peak = 0;
    const real = l.setAlias.bind(l);
    vi.spyOn(l, 'setAlias').mockImplementation(async (...a: Parameters<typeof real>) => { peak = Math.max(peak, ++live); await new Promise((r) => setTimeout(r, 20)); try { return await real(...a); } finally { live--; } });
    await Promise.all([k.onSessionStart('d1', 'B', 'clear', true), k.onSessionStart('d1', 'C', 'clear', true)]);
    expect(peak).toBe(1); expect(k.keyOf('d1')).toBe('A');
  });
  it('a slow transcript check on the first event cannot let the second event become the key', async () => {
    const l = await ledger(); const k = keys(l);
    const slow = async () => { await new Promise((r) => setTimeout(r, 30)); return true; };
    await Promise.all([k.onSessionStart('d1', 'A', 'startup', slow), k.onSessionStart('d1', 'B', 'clear', async () => true)]);
    expect(k.keyOf('d1')).toBe('A'); expect(l.aliases()['B']).toBe('A');
  });
});

// Which conversations own their id is decided in ipc-handlers.ts from the provider. An Antigravity chat reopens under the same id
// (session-manager.ts), so that id is its key: without one, cloud Read aloud refused it for good.
describe('chats whose session id is their lasting id', () => {
  it('has a key at once, the same one after the chat is closed and opened again, and is found by it', async () => {
    const k = keys(await ledger(), ['agy-1']);
    expect(k.keyOf('agy-1')).toBe('agy-1');
    k.forget('agy-1');
    expect(k.keyOf('agy-1')).toBe('agy-1');
    expect(k.sessionsOf('agy-1')).toEqual(['agy-1']);
  });
  it('a chat with neither a lasting id nor a SessionStart still has none', async () => {
    expect(keys(await ledger()).keyOf('cc-1')).toBeNull();
  });
});
