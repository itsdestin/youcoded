// The carrier over the REAL link layer (sealed, signed, per paired device) and the in-memory relay: a project edited on one device reaches the
// other as encrypted frames, and the relay's stored bytes never contain the files.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { KIND_TIP, tipBody } from '../../../src/main/mesh/files/wire';
import { generateIdentity, setIdFor } from '../../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../../src/main/mesh/crypto/keys';
import { MemoryHub } from '../../../src/main/mesh/carrier-memory';
import { Link } from '../../../src/main/mesh/link';
import { RosterStore } from '../../../src/main/mesh/roster-store';
import { MeshFilesTransport } from '../../../src/main/mesh/files/transport';
import type { SyncSpace } from '../../../src/main/sync-spaces/types';
import { tmp } from '../helpers';

const secret = newSetSecret();
const until = async (f: () => boolean, ms = 60_000): Promise<void> => { const t0 = performance.now(); while (!f()) { if (performance.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 100)); } };

async function twoDevices() {
  const hub = new MemoryHub();
  const ids = { A: generateIdentity(), B: generateIdentity() };
  const setId = setIdFor(ids.A.signKey);
  const entries = [makeGenesisEntry(ids.A, 'A', 'linux', 1)];
  entries.push(makeAddEntry(ids.A, { name: 'B', platform: 'linux', signKey: ids.B.signKey, agreeKey: ids.B.agreeKey }, seenForNextEntry(entries, ids.A.deviceId), 2));
  const out: Record<string, { transport: MeshFilesTransport; space: SyncSpace; root: string; link: Link }> = {};
  for (const n of ['A', 'B'] as const) {
    const dir = tmp(`rl-${n}-`); const roster = new RosterStore(dir); await roster.load(); for (const e of entries) await roster.append(e);
    const other = n === 'A' ? ids.B : ids.A; const self = ids[n];
    const root = path.join(dir, 'work'); fs.mkdirSync(root);
    const space: SyncSpace = { id: 'project:p1', kind: 'project', root };
    const holder: { t?: MeshFilesTransport } = {};
    let saved = 0;
    const link = new Link({
      identity: self, setId, carrier: hub.carrier(n), meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => saved, set: async (v) => { saved = Math.max(saved, v); } },
      onFrame: async (f) => { if (MeshFilesTransport.handles(f.header.kind)) await holder.t!.handleFrame(f); },
    });
    const transport = new MeshFilesTransport({ deviceName: n, selfId: self.deviceId.toString('hex'), link, peers: () => [other.deviceId.toString('hex')] });
    holder.t = transport; transport.register(space, { projectId: 'p1' });
    await link.start(['project:p1']);
    await transport.init(space);
    out[n] = { transport, space, root, link };
  }
  // WHY each told of the other's "I hold this project, with nothing yet" first: the service does it with a hello right after it registers a folder, and a project goes only to devices that have said they hold it
  // (this rig's link passes durable frames only, so the hello is handed over directly, as the link would deliver it)
  for (const [to, from] of [['A', 'B'], ['B', 'A']] as const) {
    await out[to].transport.handleFrame({ header: { kind: KIND_TIP, from: Buffer.from(ids[from].deviceId.toString('hex'), 'hex') }, body: tipBody({ project: 'p1', tip: '0'.repeat(40), count: 0, ack: true }) as never });
  }
  return { hub, out };
}

describe('project files over the real link', () => {
  it('an edit on A reaches B as sealed frames; the relay never holds the file contents', async () => {
    const { hub, out } = await twoDevices();
    const text = 'PROJECT-FILE-CONTENT-THAT-MUST-STAY-PRIVATE\n';
    fs.writeFileSync(path.join(out.A.root, 'note.txt'), text);
    await out.A.transport.push(out.A.space);
    await until(() => fs.existsSync(path.join(out.B.root, 'note.txt')));
    expect(fs.readFileSync(path.join(out.B.root, 'note.txt'), 'utf8')).toBe(text);
    expect(hub.stored.length).toBeGreaterThan(0);
    for (const b of hub.stored) expect(b.includes(Buffer.from('PROJECT-FILE-CONTENT'))).toBe(false);
    // and back: B edits, A follows
    fs.writeFileSync(path.join(out.B.root, 'note.txt'), text + 'second line\n');
    await out.B.transport.push(out.B.space);
    await until(() => fs.readFileSync(path.join(out.A.root, 'note.txt'), 'utf8').includes('second line'));
  }, 180_000);
  it('a device that was offline gets the durable frames when it comes back', async () => {
    const { hub, out } = await twoDevices();
    hub.members.get('B')!.setOnline(false);
    fs.writeFileSync(path.join(out.A.root, 'later.txt'), 'while you were away\n');
    await out.A.transport.push(out.A.space).catch(() => undefined);
    hub.members.get('B')!.setOnline(true);
    await out.B.link.syncAll();
    await until(() => fs.existsSync(path.join(out.B.root, 'later.txt')));
    expect(fs.readFileSync(path.join(out.B.root, 'later.txt'), 'utf8')).toBe('while you were away\n');
  }, 180_000);
});
