// Part of a chat waits for its rest only while the rest is really on its way; a copy nothing can complete is never a dead end.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatFacts } from '../../src/main/mesh/chat-facts';
import type { ChatRow } from '../../src/main/mesh/chat-read';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });

const copy = (state: string, moreAt = ['w']) => ({ version: 'bb', writer: 'w', mine: false, lines: 4, state, behindBy: 2, bytes: 10, heldBy: ['w'], moreAt });
const row = { chatId: 'claude-code:5d2b7a10-3c4e-4f6a-8b19-0e7c2d9a4f55', runtime: 'claude-code', state: 'ok', hostDevice: 'w', mainVersion: 'aa', project: null, flags: {}, versions: [] } as unknown as ChatRow;

const with_ = (v: ReturnType<typeof copy>, main = 'bb'): ChatRow => ({ ...row, mainVersion: main, versions: [v] } as unknown as ChatRow);
const contents = (v: ReturnType<typeof copy>): string => chatFacts([with_(v)], { self: 'me', online: new Set(['w']), names: new Map() })[0].contents;

describe('a partial copy', () => {
  it('is arriving only while a device that is on can give the rest', () => {
    expect(contents(copy('pulling'))).toBe('arriving');
    for (const state of ['stuck', 'stale', 'faulted', 'diverged']) expect(contents(copy(state)), state).toBe('here');
    expect(contents(copy('pulling', ['gone'])), 'the device with the rest is off').toBe('here');
  });
  it('cannot be resumed as another version while the rest is on its way, and can once it is not', async () => {
    W = serviceWorld(['A']); const A = await W.boot('A', { chatRoots: [{ runtime: 'claude-code', dir: '/nowhere' }] });
    await A.svc.createSet();
    vi.spyOn(A.svc, 'devicesOnline').mockResolvedValue(['w']);
    const chats = vi.spyOn(A.svc, 'chats').mockResolvedValue([with_(copy('pulling'), 'aa')]);
    expect(await A.svc.chatOwner.resumeVersion(row.chatId, 'bb')).toEqual({ ok: false, why: 'not-here' });
    for (const v of [copy('stuck'), copy('pulling', ['gone'])]) {
      chats.mockResolvedValue([with_(v, 'aa')]);
      expect(await A.svc.chatOwner.resumeVersion(row.chatId, 'bb')).toEqual({ ok: false, why: 'project-missing' });   // (past the question of what is here)
    }
  }, 60_000);
});
