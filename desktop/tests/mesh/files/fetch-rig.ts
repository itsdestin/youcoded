// A rig for "copy this chat's project to this device": a holder device with a REAL project (real git, real carrier) and a client device, joined by an
// in-memory live lane that encodes and decodes every body like the wire does, and can drop frames by rule.
import fs from 'fs';
import path from 'path';
import { decode, encode, type CborValue } from '../../../src/main/mesh/crypto/cbor';
import { FetchClient, FetchHolder, type FetchFrame, type HeldProject } from '../../../src/main/mesh/files/fetch';
import { FilesWorld } from './world';
import { tmp } from '../helpers';

export const A_HEX = Buffer.alloc(16, 1).toString('hex');
export const B_HEX = Buffer.alloc(16, 2).toString('hex');
export const CHAT = 'native:chat-one';

export interface Rig {
  world: FilesWorld; holder: FetchHolder; client: FetchClient; folderA: string; homeA: string; homeB: string;
  /** return true to lose a live frame */
  drop: Array<(kind: string, from: string, to: string, body: any) => boolean>;
  sent: Array<{ kind: string; from: string; to: string }>;
  members: Set<string>;
  chats: Map<string, HeldProject | 'no-such-chat' | 'no-project' | 'not-shared'>;
}

export async function rig(o: { maxFileBytes?: number; holderOpts?: Partial<ConstructorParameters<typeof FetchHolder>[0]>; clientOpts?: Partial<ConstructorParameters<typeof FetchClient>[0]> } = {}): Promise<Rig> {
  const world = new FilesWorld(['A', 'B'], { maxFileBytes: o.maxFileBytes });
  const a = await world.device('A');
  const homeA = tmp('homeA-'); const homeB = tmp('homeB-');
  const r = { world, drop: [], sent: [], members: new Set([A_HEX, B_HEX]), chats: new Map(), folderA: a.root, homeA, homeB } as unknown as Rig;
  r.chats.set(CHAT, { id: 'p1', project: a.project, folder: a.root, name: path.basename(a.root) });
  const deliver = (from: string, to: string, kind: string, body: CborValue): boolean => {
    r.sent.push({ kind, from, to });
    const wire = decode(encode(body));
    if (r.drop.some((d) => d(kind, from, to, wire))) return true;      // a lost live frame: the sender is told "sent"
    const f: FetchFrame = { header: { kind, from: Buffer.from(from, 'hex') }, body: wire };
    setImmediate(() => { void (to === A_HEX ? r.holder.onFrame(f) : Promise.resolve(r.client.onFrame(f))).catch(() => undefined); });
    return true;
  };
  r.holder = new FetchHolder({
    link: { sendLive: (a2) => deliver(A_HEX, a2.to!.toString('hex'), a2.kind, a2.body) }, isMember: (h) => r.members.has(h), home: homeA, ...o.holderOpts,
    port: { projectOfChat: async (c) => r.chats.get(c) ?? 'no-such-chat', projectById: (id) => [...r.chats.values()].find((v): v is HeldProject => typeof v !== 'string' && v.id === id) ?? null },
  });
  r.client = new FetchClient({ link: { sendLive: (a2) => deliver(B_HEX, a2.to!.toString('hex'), a2.kind, a2.body) }, askWaitMs: 400, askTries: 2, pieceWaitMs: 300, pieceTries: 4, prepareMs: 20_000, ...o.clientOpts });
  fs.mkdirSync(path.join(a.root), { recursive: true });
  return r;
}
