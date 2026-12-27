// Every feature channel says whether a device that only WATCHES a chat may ask the running device for it. "Allowed" is the
// Mesh's own list (main/mesh/watch/policy.ts); "stays here" is the fixture. A new channel is in neither, so this fails
// until someone decides: left unmarked, it would quietly act on the watching device, which has no such chat.
import { describe, expect, it } from 'vitest';
import { CHANNEL_TABLE } from '../src/main/ipc/channel-table';
import { PEER_CALL_CHANNELS, PEER_OPEN_CHANNEL } from '../src/main/mesh/watch/policy';
import staysHere from './fixtures/channels-not-for-watched-chats.json';

const allowed = new Set<string>([...PEER_CALL_CHANNELS, PEER_OPEN_CHANNEL]);
const local = Object.values(staysHere).flat();
const table = CHANNEL_TABLE.map((d) => d.name);

describe('what a device watching a chat may ask for', () => {
  it('every channel is decided: allowed, or listed as staying on the device that asks', () => {
    expect(table.filter((n) => !allowed.has(n) && !local.includes(n))).toEqual([]);
  });

  it('the list holds no name that is gone, allowed, or written twice', () => {
    expect(local.filter((n) => !table.includes(n) || allowed.has(n))).toEqual([]);
    expect(local.length).toBe(new Set(local).size);
  });

  it('every allowed entry says how a watching window reaches the running device', () => {
    // (session:open answers a watched chat itself, so it forwards nothing)
    expect(CHANNEL_TABLE.filter((d) => d.peerAllowed && !d.watched && d.name !== PEER_OPEN_CHANNEL).map((d) => d.name)).toEqual([]);
  });

  // Destin (remote#Q-7): a Remote access visit may not add, remove or rename devices or make a super-host.
  it('no paired device may ask for a device or super-host change on another device', () => {
    expect(CHANNEL_TABLE.filter((d) => d.peerAllowed && /^mesh:/.test(d.name) && d.name !== 'mesh:close-chat').map((d) => d.name)).toEqual([]);
  });
});
