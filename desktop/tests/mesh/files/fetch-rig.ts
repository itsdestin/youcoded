// A rig for "copy this chat's project to this device": a holder device with a REAL project (real git, real carrier) and a client device, joined by an
// in-memory live lane that encodes and decodes every body like the wire does, and can drop frames by rule.
import fs from 'fs';
import { vi } from 'vitest';
import path from 'path';
import { decode, encode, type CborValue } from '../../../src/main/mesh/crypto/cbor';
import { FetchClient, FetchHolder, type FetchFrame, type HeldProject } from '../../../src/main/mesh/files/fetch';
import { FilesWorld } from './world';
import type { BulkPace } from '../../../src/main/mesh/bulk-pace';
import { tmp } from '../helpers';

export const A_HEX = Buffer.alloc(16, 1).toString('hex');
export const B_HEX = Buffer.alloc(16, 2).toString('hex');
export const CHAT = 'native:chat-one';

export interface Rig {
  world: FilesWorld; holder: FetchHolder; client: FetchClient; folderA: string; homeA: string; homeB: string;
  /** return true to lose a live frame */
  drop: Array<(kind: string, from: string, to: string, body: any) => boolean>;
  sent: Array<{ kind: string; from: string; to: string }>;
  /** return true to say "no room" to a bulk send (the relay's allowance used up); bulk sends are listed in `bulk` */
  noRoom: Array<(kind: string) => boolean>; bulk: string[]; /** bulk sends the link accepted, by kind; refused ones are only in `bulk` */ bulkTaken: string[];
  members: Set<string>;
  /** set it to pace the client's copy to a pretend link (bulk-pace.ts); unset: no limit */
  pace?: (deviceHex: string) => BulkPace;
  /** is the other device on a same-wifi link right now? (the client's link answers `directTo` from this) */
  direct: { on: boolean };
  chats: Map<string, HeldProject | 'no-such-chat' | 'no-project' | 'not-shared'>;
}

// WHY these two are ceilings, not expectations (E-load fix, 2026-12-17): the holder answers a question only after REAL git and real folder walks, and a full-suite run on a busy computer
// (1100 s, 270 files) lost four tests because the old budgets (2 tries x 400 ms to answer a question, 20 s to prepare a copy) ran out before git finished: the asker gave up with "no-answer" while
// the holder was still working. A repeat that arrives while the holder works is answered the moment it is done, so a long ceiling costs nothing when the work is quick. A test that proves the
// give-up itself ("a stranger gets nothing") passes its own small `askTries` through `clientOpts`.
const ASK_TRIES = 400; const PREPARE_MS = 300_000;
export async function rig(o: { homeA?: (base: string) => string; maxFileBytes?: number; extraA?: Record<string, unknown>; holderOpts?: Partial<ConstructorParameters<typeof FetchHolder>[0]>; holderPort?: Partial<ConstructorParameters<typeof FetchHolder>[0]['port']>; clientOpts?: Partial<ConstructorParameters<typeof FetchClient>[0]> } = {}): Promise<Rig> {
  const world = new FilesWorld(['A', 'B'], { maxFileBytes: o.maxFileBytes });
  const a = await world.device('A', o.extraA as never);
  const homeA = o.homeA ? o.homeA(path.dirname(path.dirname(a.root))) : tmp('homeA-'); const homeB = tmp('homeB-');
  const r = { world, drop: [], sent: [], noRoom: [], bulk: [], bulkTaken: [], direct: { on: false }, members: new Set([A_HEX, B_HEX]), chats: new Map(), folderA: a.root, homeA, homeB } as unknown as Rig;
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
    link: { sendLive: (a2) => { if (a2.bulk) { r.bulk.push(a2.kind); if (r.noRoom.some((f) => f(a2.kind))) return false; r.bulkTaken.push(a2.kind); } return deliver(A_HEX, a2.to!.toString('hex'), a2.kind, a2.body); }, roomInMs: () => 20 }, isMember: (h) => r.members.has(h), home: homeA, ...o.holderOpts,
    port: { projectOfChat: async (c) => r.chats.get(c) ?? 'no-such-chat', projectById: (id) => [...r.chats.values()].find((v): v is HeldProject => typeof v !== 'string' && v.id === id) ?? null,
      allProjects: () => [...r.chats.values()].filter((v): v is HeldProject => typeof v !== 'string'),
      unsharedOfChat: async () => 'no-project', share: async () => { throw new Error('not shared in this rig'); }, keep: async () => undefined, unshare: async () => undefined, ...o.holderPort },
  });
  r.client = new FetchClient({ link: { sendLive: (a2) => { if (a2.bulk) { r.bulk.push(a2.kind); if (r.noRoom.some((f) => f(a2.kind))) return false; r.bulkTaken.push(a2.kind); } return deliver(B_HEX, a2.to!.toString('hex'), a2.kind, a2.body); }, roomInMs: () => 20, directTo: () => r.direct.on, pace: (_way, hex) => r.pace?.(hex) as BulkPace }, askWaitMs: 400, askTries: ASK_TRIES, pieceWaitMs: 300, pieceTries: 4, prepareMs: PREPARE_MS, chunkBytes: 256 * 1024, ...o.clientOpts });
  fs.mkdirSync(path.join(a.root), { recursive: true });
  return r;
}

// ---- the downloading device ---------------------------------------------------------------------------------------------------
import { MeshProject } from '../../../src/main/mesh/files/project';
import { ProjectFetcher, type FetchEvent, type FetcherPort } from '../../../src/main/mesh/files/fetcher';
import { ProjectIds } from '../../../src/main/mesh/files/project-ids';

export interface JobRig extends Rig { fetcher: ProjectFetcher; ids: ProjectIds; events: FetchEvent[]; registered: Array<{ folder: string; project: string }>; newFetcher: () => ProjectFetcher; /** folders this device already syncs as projects */ synced: string[]; journal: string; port: FetcherPort; free: { n: number | null } }
export async function jobRig(o: Parameters<typeof rig>[0] = {}, over: Partial<FetcherPort> = {}, fo: Partial<ConstructorParameters<typeof ProjectFetcher>[0]> = {}): Promise<JobRig> {
  const r = (await rig(o)) as JobRig;
  const state = tmp('stateB-'); r.journal = path.join(state, 'fetch-jobs.json'); r.ids = new ProjectIds(path.join(state, 'ids.json'));
  r.events = []; r.registered = []; r.synced = []; r.free = { n: null };
  r.port = {
    chatFolder: async () => r.folderA,
    holders: async () => ({ online: [A_HEX], offlineCount: 0 }),
    isOnline: async () => true, nameOf: () => 'Desktop',
    tempProject: (root, projectId) => new MeshProject({ space: { id: `project:${projectId}`, kind: 'project', root }, projectId, unpacking: true, deviceName: 'B', selfId: B_HEX, group: 'x', peers: () => [], link: { sendLive: () => false } }),
    syncedFolders: () => r.synced,
    registerSync: async (folder, project) => { r.registered.push({ folder, project }); r.synced.push(folder); },   // as the service: a copied project is a synced one
    ...over,
  };
  // a second fetcher on the same journal and disk is "the app after a restart" (resume tests)
  r.newFetcher = () => new ProjectFetcher({ port: r.port, client: r.client, ids: r.ids, home: r.homeB, selfHex: B_HEX, journal: r.journal, emit: (e) => r.events.push(e), freeBytes: async () => r.free.n ?? 1e12, folderIsHere: async (p) => p !== r.folderA && (await import('../../../src/main/mesh/project-here')).projectFolderIsHere(p), retryMs: 50, ...fo });
  r.fetcher = r.newFetcher();
  return r;
}
/** Wait on real state. WHY no budget of its own (E-load fix): the work waited on is real git and real files, so how long it takes depends on the machine's load; a hand-picked 8 s or 20 s here lost to a busy machine. The test's own timeout is the only limit, and the failure still names what was waited for. `ms` is kept for callers and is only a floor. */
export async function until(f: () => boolean, ms = 8000): Promise<void> { await vi.waitFor(() => { if (!f()) throw new Error('timed out waiting'); }, { timeout: Math.max(ms, 100_000), interval: 10 }); }
