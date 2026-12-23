// Its own file: the hoisted vi.mock makes HarnessSession's constructor throw, which would poison the shared suite.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';

// A throwing constructor hits the window after acquire() and before wire() registers the id.
vi.mock('../src/main/harness/harness-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/harness/harness-session')>();
  return {
    ...actual,
    HarnessSession: class {
      constructor() { throw new Error('boom — session construction failed'); }
    },
  };
});

import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';

describe('NativeSessionHost — MCP acquire/release leak guard', () => {
  it('releases the acquired MCP hold when create() throws before wire()', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-host-leak-'));
    const release = vi.fn(async () => {});
    // release() lives on the lease acquire() returns, not on the manager —
    // see McpLease in mcp-manager.ts.
    const acquire = vi.fn(async () => ({ servers: [], release }));
    const h = new NativeSessionHost(
      new SessionStore(new NativeHome(root)),
      (async () => { throw new Error('modelFactory unused in this test'); }) as any,
      async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null, undefined,
      undefined, undefined, undefined, undefined,
      { destroyAll: async () => {}, acquire },
    );

    // The ORIGINAL error must surface unchanged (docs/error-message-standards.md
    // — never wrap or reword a caught error), and the mcp hold acquired just
    // before construction must be released rather than stranded.
    await expect(
      h.create({ sessionId: 's-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } }),
    ).rejects.toThrow('boom — session construction failed');

    expect(acquire).toHaveBeenCalledWith('s-1');
    expect(release).toHaveBeenCalledTimes(1);
    // Confirms the id was never registered live — the exact condition that
    // makes the hold otherwise unreleasable (destroy() early-returns for a
    // non-live id).
    expect(h.isNative('s-1')).toBe(false);

    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
});
