// An assistant chat remembers, in a file on the device that runs it, which provider it runs on, so a chat that was working still starts on demand after the device restarts.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChatProviderRecordDamaged, ChatProviderRecords } from '../../src/main/mesh/chat-provider-record';
import { HandOver, ensureRunning } from '../../src/main/mesh/move-follow';
import type { MoveHostApp } from '../../src/main/mesh/move-bridge';
import { tmp } from './helpers';

const CHAT = 'native:abc';
/** A fake app that records which provider each start used and how many starts happened. */
function fakeApp() {
  const starts: Array<{ chat: string; provider: string | null }> = []; let live = false;
  const a: MoveHostApp = {
    hasSession: () => live, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async () => { live = false; return { windowId: null }; },
    // like the real app: an assistant chat with no recorded provider is refused, never guessed
    canStart: async (s) => (s.runtime === 'native' && !s.provider ? 'model-missing' : null),
    startSession: async (s) => { starts.push({ chat: s.chat, provider: s.provider }); live = true; return true; },
    alwaysAllow: async () => false,
  };
  return { a, starts };
}
const start = (records: ChatProviderRecords, a: MoveHostApp) => ensureRunning({
  app: () => a, factsOf: async (c) => ({ cwd: '/p', runtime: 'native', model: 'm', provider: await records.get(c) }),
  stillMine: async () => true, sessionIdOf: (c) => c.slice(c.indexOf(':') + 1),
}, CHAT);

describe('the provider an assistant chat runs on is kept in a file', () => {
  it('after a restart (a new object over the same folder) a message from a paired device starts the chat once, on the recorded provider', async () => {
    const dir = tmp('provider-');
    await new ChatProviderRecords(dir).set(CHAT, 'openrouter');
    const afterRestart = new ChatProviderRecords(dir);
    const { a, starts } = fakeApp();
    expect(await start(afterRestart, a)).toBe(true);
    expect(await start(afterRestart, a)).toBe(true); // a second message finds the session already running
    expect(starts).toEqual([{ chat: CHAT, provider: 'openrouter' }]);
  });
  it('a chat with no record (an old chat) is still refused', async () => {
    const { a, starts } = fakeApp();
    expect(await start(new ChatProviderRecords(tmp('provider-')), a)).toBe(false);
    expect(starts).toEqual([]);
  });
  it('a chat that moved away leaves no record behind', async () => {
    const dir = tmp('provider-'); const records = new ChatProviderRecords(dir); await records.set(CHAT, 'openrouter');
    const { a } = fakeApp();
    const h = new HandOver({ dir: tmp('handover-'), app: () => a, initiated: () => false, hold: () => undefined, release: () => undefined, openWatch: async () => true, moved: (c) => records.clear(c) });
    await h.learned(CHAT, 'bb'.repeat(16));
    expect(await records.get(CHAT)).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('a damaged record is refused loudly, never guessed', async () => {
    const dir = tmp('provider-'); const records = new ChatProviderRecords(dir); await records.set(CHAT, 'openrouter');
    const f = path.join(dir, fs.readdirSync(dir)[0]);
    for (const bad of ['{not json', JSON.stringify({ v: 1, chat: 'native:other', provider: 'openrouter' }), JSON.stringify({ v: 1, chat: CHAT, provider: '' }), JSON.stringify({ v: 2, chat: CHAT, provider: 'x' })]) {
      fs.writeFileSync(f, bad);
      await expect(records.get(CHAT)).rejects.toBeInstanceOf(ChatProviderRecordDamaged);
      const { a, starts } = fakeApp();
      await expect(start(records, a)).rejects.toBeInstanceOf(ChatProviderRecordDamaged);
      expect(starts).toEqual([]);
    }
  });
  it('holds no key or secret: only the provider id and the chat id', async () => {
    const dir = tmp('provider-'); await new ChatProviderRecords(dir).set(CHAT, 'openrouter');
    expect(JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'))).toEqual({ v: 1, chat: CHAT, provider: 'openrouter' });
  });
});
