// The Development conversation runs on Claude Code, so it passes the same checks as any new one.
import { describe, it, expect, vi } from 'vitest';

const nodeRefusal = vi.fn(async (): Promise<string | null> => null);
vi.mock('../src/main/prerequisite-installer', async (importOriginal) => ({ ...(await importOriginal<object>()), nodeRefusal: () => nodeRefusal() }));
const openDevSessionIn = vi.fn((..._a: unknown[]) => ({ id: 's' }));
vi.mock('../src/main/dev-tools', () => ({ openDevSessionIn: (...a: unknown[]) => openDevSessionIn(...a) }));

import { devChannels } from '../src/main/ipc/dev';
import { IPC } from '../src/shared/backend-contract';

const open = devChannels.find((c) => c.name === IPC.DEV_OPEN_SESSION_IN)!;
const run = (ensureClaudeCode: () => Promise<void>) =>
  (open.handler as (a: unknown, c: unknown) => unknown)({ cwd: '/w' }, { desktop: { sessionManager: { ensureClaudeCode } } });

describe('dev:open-session-in', () => {
  it('opens nothing when Claude Code is missing and cannot be installed', async () => {
    openDevSessionIn.mockClear();
    await expect(async () => run(async () => { throw new Error("Claude Code couldn't be installed."); })).rejects.toThrow("couldn't be installed");
    expect(openDevSessionIn).not.toHaveBeenCalled();
  });
  it('opens nothing without Node', async () => {
    openDevSessionIn.mockClear();
    nodeRefusal.mockResolvedValueOnce('Node.js is needed');
    await expect(async () => run(async () => {})).rejects.toThrow('Node.js is needed');
    expect(openDevSessionIn).not.toHaveBeenCalled();
  });
  it('opens it when both are there', async () => {
    openDevSessionIn.mockClear();
    await run(async () => {});
    expect(openDevSessionIn).toHaveBeenCalledTimes(1);
  });
});
