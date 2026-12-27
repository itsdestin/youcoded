// A world of in-process devices for the project-files tests: each has its own folder, the REAL GitTransport inside the REAL carrier, and a
// controllable network that reorders, delays, duplicates and (for live frames only) drops messages. Durable frames are never lost, as at the real
// relay (it holds them until acknowledged); they can still be late, duplicated and out of order.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { decode, encode, type CborValue } from '../../../src/main/mesh/crypto/cbor';
import { MeshFilesTransport } from '../../../src/main/mesh/files/transport';
import type { FilesEvent, MeshProject, ProjectOptions } from '../../../src/main/mesh/files/project';
import type { SyncSpace } from '../../../src/main/sync-spaces/types';
import { tmp } from '../helpers';

export function rng(seed: number) {
  let a = seed >>> 0;
  const f = (): number => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return Object.assign(f, { int: (n: number) => Math.floor(f() * n), pick: <T>(a: T[]): T => a[Math.floor(f() * a.length)], chance: (p: number) => f() < p });
}

export interface Msg { to: string; from: string; kind: string; body: Buffer; durable: boolean; ready: number; ack?: () => void }
export interface Dev { name: string; hex: string; root: string; space: SyncSpace; transport: MeshFilesTransport; project: MeshProject; events: FilesEvent[]; log: string[] }

export class FilesWorld {
  readonly devs = new Map<string, Dev>();
  queue: Msg[] = [];
  tick = 0;
  readonly r: ReturnType<typeof rng>;
  /** which devices can talk to which (default: everyone) */
  links = new Map<string, Set<string>>();
  /** devices that are not connected to the relay right now: nothing is sent to them, and a live frame addressed to one is lost (as at the real relay) */
  readonly offline = new Set<string>();
  /** how many durable (relay-stored) sends project files made: it must stay zero, a project's content never goes into the relay */
  durableSent = 0;
  private readonly base: string;
  constructor(readonly names: string[], readonly opts: { seed?: number; projectId?: string; extra?: Partial<ProjectOptions>; foldsNames?: boolean; maxFileBytes?: number; gateDurable?: boolean; autoLarge?: boolean } = {}) {
    this.r = rng(opts.seed ?? 1);
    this.base = tmp('files-world-');
  }
  hexOf(name: string): string { return Buffer.alloc(16, this.names.indexOf(name) + 1).toString('hex'); }
  nameOf(hex: string): string { return this.names.find((n) => this.hexOf(n) === hex)!; }

  /** Create (or re-create, after a "crash") a device on its existing folder. */
  async device(name: string, extra: Partial<ProjectOptions> = {}): Promise<Dev> {
    this.devs.get(name)?.transport.stop();   // a restart: the earlier one is gone, and so are its timers
    const root = path.join(this.base, name, 'work');
    fs.mkdirSync(root, { recursive: true });
    const events: FilesEvent[] = []; const log: string[] = [];
    const space: SyncSpace = { id: `project:${this.opts.projectId ?? 'p1'}`, kind: 'project', root };
    const self = this.hexOf(name);
    const link = {
      sendLive: (a: { group: string; kind: string; body: CborValue; to?: Buffer }): boolean => { this.enqueue(self, a, false); return true; },
      sendDurable: async (a: { group: string; kind: string; body: CborValue; to?: Buffer }): Promise<{ counter: number }> => {
        this.durableSent++;
        // gateDurable: like a link whose durable send resolves only once the other device has TAKEN the frame (the super-host path's acknowledged offer)
        if (this.opts.gateDurable) return new Promise((resolve) => { this.enqueue(self, a, true, () => resolve({ counter: 1 })); });
        this.enqueue(self, a, true); return { counter: 1 };
      },
    };
    const transport = new MeshFilesTransport({
      deviceName: name, selfId: self, link,
      peers: () => this.names.filter((n) => n !== name && (this.links.get(name)?.has(n) ?? true)).map((n) => this.hexOf(n)),
      online: (h) => !this.offline.has(this.nameOf(h)),
      onEvent: (e) => events.push(e), log: (m) => log.push(m), pumpOnFrame: false,
      foldsNames: this.opts.foldsNames ?? false, maxFileBytes: this.opts.maxFileBytes, autoLarge: this.opts.autoLarge, counterDir: path.join(this.base, name, 'app'),
    });
    const project = transport.register(space, { projectId: this.opts.projectId ?? 'p1', extra: { now: () => this.tick * 2000, ackMinMs: 0, ...this.opts.extra, ...extra } });
    await project.init();
    // WHY a hello, like the service makes right after it registers a folder: a project goes only to devices that have said they hold it
    await project.hello();
    const d: Dev = { name, hex: self, root, space, transport, project, events, log };
    this.devs.set(name, d);
    return d;
  }
  events(name: string): FilesEvent[] { return this.devs.get(name)!.events; }
  async all(): Promise<void> { for (const n of this.names) await this.device(n); }

  private enqueue(from: string, a: { group: string; kind: string; body: CborValue; to?: Buffer }, durable: boolean, ack?: () => void): void {
    const targets = a.to ? [a.to.toString('hex')] : this.names.map((n) => this.hexOf(n)).filter((h) => h !== from);
    for (const to of targets) this.queue.push({ to, from, kind: a.kind, body: encode(a.body), durable, ready: this.tick + this.r.int(3), ack });
  }

  /** Deliver a random subset in random order. Live frames may be dropped. */
  async deliver(o: { pDeliver?: number; pDropLive?: number; pDup?: number } = {}): Promise<number> {
    const { pDeliver = 1, pDropLive = 0, pDup = 0 } = o;
    const ready = this.queue.filter((m) => m.ready <= this.tick); this.queue = this.queue.filter((m) => m.ready > this.tick);
    for (let i = ready.length - 1; i > 0; i--) { const j = this.r.int(i + 1); [ready[i], ready[j]] = [ready[j], ready[i]]; }
    let n = 0;
    for (const m of ready) {
      if (!m.durable && this.r.chance(pDropLive)) continue;
      if (!this.r.chance(pDeliver)) { this.queue.push(m); continue; }
      if (this.r.chance(pDup)) this.queue.push({ ...m, ready: this.tick + 1 + this.r.int(3) });
      const dev = this.devs.get(this.nameOf(m.to));
      if (!dev) { if (m.durable) this.queue.push(m); continue; } // a device that is not running: the relay holds durable frames for it, live ones are lost
      if (!m.durable && this.offline.has(this.nameOf(m.to))) continue; // not connected: a live frame is lost
      await dev.transport.handleFrame({ header: { kind: m.kind, from: Buffer.from(m.from, 'hex') }, body: decode(m.body) });
      m.ack?.(); n++;
    }
    return n;
  }

  /** Hand every ready frame over WITHOUT waiting for one to finish before the next starts (a receiver that is busy must not hold up the others). Resolves when all were handled. */
  async deliverConcurrent(): Promise<void> {
    const ready = this.queue.filter((m) => m.ready <= this.tick); this.queue = this.queue.filter((m) => m.ready > this.tick);
    await Promise.all(ready.map(async (m) => {
      const dev = this.devs.get(this.nameOf(m.to));
      if (!dev) { if (m.durable) this.queue.push(m); return; }
      await dev.transport.handleFrame({ header: { kind: m.kind, from: Buffer.from(m.from, 'hex') }, body: decode(m.body) });
      m.ack?.();
    }));
  }

  async step(o: { net?: Parameters<FilesWorld['deliver']>[0]; only?: string[] } = {}): Promise<{ sent: number; updated: boolean }> {
    this.tick++;
    await this.deliver(o.net);
    let sent = 0; let updated = false;
    for (const n of (o.only ?? this.names).filter((x) => this.devs.has(x))) { const r = await this.devs.get(n)!.project.pump(); sent += r.sent; updated ||= r.updated; }
    return { sent, updated };
  }

  /** Run with no new writes until nothing moves. Returns rounds used, or null if it never settled. */
  async quiesce(o: { cap?: number; net?: Parameters<FilesWorld['deliver']>[0] } = {}): Promise<number | null> {
    let quiet = 0;
    for (let i = 0; i < (o.cap ?? 60); i++) {
      const r = await this.step({ net: o.net });
      const hs = (await this.heads()).filter((_, i) => this.devs.has(this.names[i])); const same = hs.every((h) => h === hs[0]);
      if (!r.sent && !r.updated && this.queue.every((m) => !this.devs.has(this.nameOf(m.to))) && same) quiet++; else quiet = 0;
      if (quiet >= 3) return i + 1;
    }
    return null;
  }
  async heads(): Promise<Array<string | null>> { return Promise.all(this.names.map((n) => this.devs.get(n)?.project.head() ?? Promise.resolve(null))); }

  // ---- folder helpers ----------------------------------------------------------------------------------------------------------
  write(name: string, rel: string, text: string): void { const p = path.join(this.devs.get(name)!.root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
  read(name: string, rel: string): string | null { try { return fs.readFileSync(path.join(this.devs.get(name)!.root, rel), 'utf8'); } catch { return null; } }
  rm(name: string, rel: string): void { fs.rmSync(path.join(this.devs.get(name)!.root, rel)); }
  files(name: string): string[] { return listFiles(this.devs.get(name)!.root); }
  git(name: string, args: string[]): string {
    const d = this.devs.get(name)!;
    return execFileSync('git', args, { env: { PATH: process.env.PATH!, GIT_DIR: path.join(d.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: d.root, HOME: process.env.HOME!, GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8' }).trim();
  }
}

export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (rel === '' && e.name === '.youcoded') continue; const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r); } };
  walk(root, ''); return out.sort();
}
