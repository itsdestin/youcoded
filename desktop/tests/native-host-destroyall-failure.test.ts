import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';

// WHY: one chat whose transcript cannot be saved at quit must not stop the rest of the quit cleanup.
describe('NativeSessionHost.destroyAll with a failing session save', () => {
  let root = '';
  afterEach(() => { vi.restoreAllMocks(); if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });
  it('still destroys other chats, flushes the store and closes MCP', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-host-quit-'));
    const home = new NativeHome(root), store = new SessionStore(home);
    const mcpDestroyAll = vi.fn(async () => {});
    const host = new NativeSessionHost(store, async () => new MockLanguageModelV4({}), async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null,
      undefined, undefined, undefined, undefined, undefined, { destroyAll: mcpDestroyAll, acquire: async () => ({ servers: [], release: async () => {} }) } as any, home);
    for (const id of ['a', 'b', 'c']) {
      await host.create({ sessionId: id, cwd: root, binding: { providerId: 'openrouter', modelId: 'offline-mock' } });
    }
    const realDispose = store.dispose.bind(store);
    vi.spyOn(store, 'dispose').mockImplementation(async (id: string) => {
      if (id === 'a') throw new Error('disk full');
      return realDispose(id);
    });
    const flush = vi.spyOn(store, 'flushAll');
    await expect(host.destroyAll()).resolves.toBeUndefined();
    expect(host.isNative('b')).toBe(false);
    expect(host.isNative('c')).toBe(false);
    expect(flush).toHaveBeenCalled();
    expect(mcpDestroyAll).toHaveBeenCalled();
  });
});
