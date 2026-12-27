// The peer door of the channel table (a paired device of the same set, through the Mesh): exactly the channels the mesh's own allow-list names are marked `peerAllowed`
// in the table, per-session ones carry `scope: 'session'`, and serving anything else for a peer is refused by name before its handler can run.
import { describe, expect, it, vi } from 'vitest';
import { CHANNEL_TABLE, findChannel, serveRemoteChannel } from '../../src/main/ipc/channel-table';
import { PEER_CALL_CHANNELS, PEER_OPEN_CHANNEL, NEVER_FOR_PEERS } from '../../src/main/mesh/watch/policy';

// Allowed by the mesh ahead of the table that serves them (they belong to the release branch and are marked there when the two meet).
const NOT_IN_THE_TABLE_YET = ['session:limit-resume', 'native:set-effort'].filter((c) => !findChannel(c) || !findChannel(c)!.peerAllowed);

describe('the channel table\'s peer door', () => {
  it('the entries marked peerAllowed are exactly the mesh allow-list plus the snapshot channel, and each is per-session', () => {
    const marked = CHANNEL_TABLE.filter((d) => d.peerAllowed === true).map((d) => d.name).sort();
    expect(marked).toEqual([...PEER_CALL_CHANNELS.filter((c) => !NOT_IN_THE_TABLE_YET.includes(c)), PEER_OPEN_CHANNEL].sort());
    for (const d of CHANNEL_TABLE.filter((x) => x.peerAllowed)) expect(d.scope, d.name).toBe('session');
    // nothing the mesh names as never-for-peers is marked
    for (const never of NEVER_FOR_PEERS) expect(findChannel(never)?.peerAllowed ?? false, never).toBe(false);
  });

  it('serving any entry NOT marked, for a peer, is refused before its handler runs; a marked entry runs', async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const unmarked = { name: 'test:unmarked', kind: 'handle' as const, handler };
    expect(await serveRemoteChannel(unmarked as never, {}, { door: 'remote', runtime: null, peer: true, broadcast: vi.fn() } as never)).toMatchObject({ reply: true, payload: { peerRefused: true } });
    expect(handler).not.toHaveBeenCalled();
    const marked = { ...unmarked, name: 'test:marked', peerAllowed: true, scope: 'session' as const };
    expect(await serveRemoteChannel(marked as never, {}, { door: 'remote', runtime: null, peer: true, broadcast: vi.fn() } as never)).toEqual({ reply: true, payload: { ok: true } });
    // and a phone (no `peer`) is untouched by the marker
    expect(await serveRemoteChannel(unmarked as never, {}, { door: 'remote', runtime: null, broadcast: vi.fn() } as never)).toEqual({ reply: true, payload: { ok: true } });
  });

  it('every real unmarked channel refuses a peer (a sample of the ones that matter)', async () => {
    for (const name of ['settings:set', 'session:create', 'session:input', 'native:submit-admin-password']) {
      const def = findChannel(name);
      if (!def) continue;
      const out = await serveRemoteChannel(def, {}, { door: 'remote', runtime: null, peer: true, broadcast: vi.fn() } as never);
      expect(out, name).toMatchObject({ reply: true, payload: { peerRefused: true } });
    }
  });
});
