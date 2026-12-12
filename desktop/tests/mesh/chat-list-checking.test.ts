// A takeover whose signer was never introduced into the set is held (parked) for ever and its lines get no version row. The chat list must still show the chat, in the
// `checking` state, and still count the lines this device holds: nothing a device holds is ever absent from the list. Real decide, real signed entries.
import { describe, expect, it } from 'vitest';
import { identityFromSecrets } from '../../src/main/mesh/crypto/identity';
import { encodeEntry } from '../../src/main/mesh/crypto/roster';
import { decide, type DecideRoster } from '../../src/main/mesh/control/decide';
import { makeEntry, readStored } from '../../src/main/mesh/control/entries';
import type { ParsedEntry } from '../../src/main/mesh/control/fold';
import { listChats } from '../../src/main/mesh/chat-read';

const CHAT = 'claude-code:parked-chat';
const [A, X] = [identityFromSecrets(Buffer.alloc(32, 1), Buffer.alloc(32, 51)), identityFromSecrets(Buffer.alloc(32, 9), Buffer.alloc(32, 59))];
const hex = (b: Buffer): string => b.toString('hex');
const parse = (e: ReturnType<typeof makeEntry>): ParsedEntry => { const { entry, body } = readStored(encodeEntry(e)); return { entry, idHex: hex(entry.id), seenHex: entry.seen.map(hex), body }; };

describe('the chat list never hides what a device holds', () => {
  it('a parked takeover (its signer was never introduced) leaves the chat listed as `checking`, with its lines counted', async () => {
    const claim = parse(makeEntry(A, CHAT, { kind: 'claim', host: A.deviceId, ranHere: A.deviceId, head: { segment: 0, lines: 6, hash: 'ab'.repeat(32) } }, [], 1));
    const takeover = parse(makeEntry(X, CHAT, { kind: 'takeover', parent: [claim.idHex], to: X.deviceId, segment: 0, atLines: 6, atHash: 'ab'.repeat(32), reason: 'host-offline' }, [Buffer.from(claim.idHex, 'hex')], 2));
    const roster: DecideRoster = { devices: () => [hex(A.deviceId)], isKnown: (d) => d === hex(A.deviceId), isRemoved: () => false, removalsOf: () => [] };
    const dec = decide(CHAT, [claim, takeover], roster);
    expect(dec.parked).toEqual([takeover.idHex]);                              // held, never applied
    expect(Object.values(dec.versions).filter((v) => v.tail).length).toBe(0);  // and it has no version row of its own

    // this device holds 6 lines of the chat (A's copy)
    const wire = Buffer.alloc(16, 7); const local = Buffer.alloc(16, 8);
    const rep = {
      versions: () => [wire],
      describe: () => ({ chatId: CHAT, runtime: 'claude-code', writer: A.deviceId }),
      localId: async () => local, status: async () => ({ state: 'in-sync' }), peerView: () => [], peerAcks: () => [],
    };
    const store = { summary: async () => ({ lines: 6, conversationLines: 6, replyEnds: 1, title: null, cwd: null, model: null, lastAppendMs: 5 }), head: async () => ({ lines: 6, hash: 'ab'.repeat(32), evictedLines: 0 }) };
    const rows = await listChats({
      control: { decision: async () => dec, chats: async () => [CHAT] },
      rep: rep as never, store: store as never, roster: { activeDevices: () => [{ deviceId: A.deviceId, name: 'A' }] } as never, self: A.deviceId,
    });
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ chatId: CHAT, state: 'checking', lines: 6, deleted: false });
    expect(rows[0].versions[0].lines).toBe(6);
  });

  it('a chat known only from control entries (nothing copied here yet) is listed too, with no lines', async () => {
    const claim = parse(makeEntry(A, CHAT, { kind: 'claim', host: A.deviceId, ranHere: A.deviceId, head: { segment: 0, lines: 6, hash: 'ab'.repeat(32) } }, [], 1));
    const roster: DecideRoster = { devices: () => [hex(A.deviceId)], isKnown: () => true, isRemoved: () => false, removalsOf: () => [] };
    const dec = decide(CHAT, [claim], roster);
    const rows = await listChats({
      control: { decision: async () => dec, chats: async () => [CHAT] },
      rep: { versions: () => [] } as never, store: {} as never, roster: { activeDevices: () => [{ deviceId: A.deviceId, name: 'A' }] } as never, self: Buffer.alloc(16, 5),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ chatId: CHAT, state: 'ok', lines: 0, hostDevice: hex(A.deviceId), hostDeviceName: 'A' });
  });

  it('of two copies the one announced as longer is the main row on every device, whatever each device holds so far', async () => {
    const claim = parse(makeEntry(A, CHAT, { kind: 'claim', host: A.deviceId, ranHere: A.deviceId, head: { segment: 0, lines: 6, hash: 'ab'.repeat(32) } }, [], 1));
    const roster: DecideRoster = { devices: () => [hex(A.deviceId)], isKnown: () => true, isRemoved: () => false, removalsOf: () => [] };
    const dec = decide(CHAT, [claim], roster);
    const w1 = Buffer.alloc(16, 1); const w2 = Buffer.alloc(16, 2);
    // this device holds 4 lines of copy 1 (announced 4) and 3 lines of copy 2, which a peer announces as 20: copy 2 is the longer one even though fewer lines are held here
    const held: Record<string, number> = { [hex(w1)]: 4, [hex(w2)]: 3 }; const peer: Record<string, number> = { [hex(w1)]: 4, [hex(w2)]: 20 };
    const rep = {
      versions: () => [w1, w2], describe: () => ({ chatId: CHAT, runtime: 'claude-code', writer: A.deviceId }),
      localId: async (w: Buffer) => w, status: async () => ({ state: 'in-sync' }), peerView: (w: Buffer) => [{ peer: 'p', lines: peer[hex(w)] }], peerAcks: () => [],
    };
    const store = { summary: async (l: Buffer) => ({ lines: held[hex(l)], conversationLines: held[hex(l)], replyEnds: 1, title: null, cwd: null, model: null, lastAppendMs: 5 }), head: async () => ({ lines: 1, hash: 'ab'.repeat(32), evictedLines: 0 }) };
    const rows = await listChats({ control: { decision: async () => dec, chats: async () => [CHAT] }, rep: rep as never, store: store as never, roster: { activeDevices: () => [{ deviceId: A.deviceId, name: 'A' }] } as never, self: A.deviceId });
    expect(rows[0].versions.map((v) => v.version)).toEqual([hex(w2), hex(w1)]);
  });
});
