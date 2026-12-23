// One friends connection serves the computer and every paired screen, so a phone may never take it down or make an
// incognito computer visible.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ incognito: false, ops: { presenceConnect: vi.fn(async () => ({ ok: true })), presenceDisconnect: vi.fn(() => ({ ok: true })), listFriends: vi.fn(async () => ({ ok: true, value: [] })) } }));
vi.mock('../src/main/social-handlers', () => ({ getSocialOps: () => h.ops }));
vi.mock('../src/main/prefs-service', async (orig) => ({ ...(await orig<object>()), getIncognito: () => h.incognito }));
import { findChannel, serveRemoteChannel } from '../src/main/ipc/channel-table';

const phone = (name: string, payload?: unknown) => serveRemoteChannel(findChannel(name)!, payload, { door: 'remote' } as any);
beforeEach(() => { vi.clearAllMocks(); h.incognito = false; });

describe('friends from a paired phone', () => {
  it('reads the friends list', async () => { expect(await phone('social:list-friends')).toEqual({ reply: true, payload: { ok: true, value: [] } }); });

  it('is told its disconnect worked, and the computer stays connected', async () => {
    expect(await phone('social:presence-disconnect')).toEqual({ reply: true, payload: { ok: true } });
    expect(h.ops.presenceDisconnect).not.toHaveBeenCalled();
  });

  it('stays hidden when the computer is incognito, whatever the phone thought', async () => {
    h.incognito = true;
    await phone('social:presence-connect', { hidden: false });
    expect(h.ops.presenceConnect).toHaveBeenLastCalledWith({ hidden: true });
    h.incognito = false;
    await phone('social:presence-connect', { hidden: true });
    expect(h.ops.presenceConnect).toHaveBeenLastCalledWith({ hidden: true });
    await phone('social:presence-connect', undefined);
    expect(h.ops.presenceConnect).toHaveBeenLastCalledWith({ hidden: false });
  });
});
