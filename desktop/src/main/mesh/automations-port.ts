// What the automations engine needs from the Mesh so that one device runs each due time: who is on, the synced record of each automation (it
// carries the claim), a claim the server is known to hold, and one question to another device. The rules of who runs live in the engine
// (automations/mesh-runs.ts); nothing here decides anything.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { meshSwitch } from './config';
import { asMap, asText, type CborValue } from './crypto/cbor';
import { toHex } from './crypto/bytes';
import { encodeEntry } from './crypto/roster';
import { AUTOMATION_PREFIX } from './control/settings';
import { mergeUsed, readUsed, writeUsed, type Used } from '../automations/mesh-history';
import type { LinkFrame } from './link';
import type { MeshService } from './service';

export const GROUP_AUTOMATION = 'mesh.automation';
const KIND_ASK = 'auto.ask';
const KIND_ANSWER = 'auto.answer';
export const isAutomationKind = (kind: string): boolean => kind === KIND_ASK || kind === KIND_ANSWER;
/** An answer may be lost: the same question is sent this many times, this far apart. The engine answers a repeat the same way. */
const TRIES = 3;
const TRY_MS = 3_000;
const STORED_MS = 10_000;
/** A claim further ahead than this comes from a wrong clock (the engine's own slack). */
const AHEAD_MS = 5 * 60_000;
/** There while this device is in a set with others, so that is known when the Mesh cannot start. */
const inSetFile = (userData: string): string => path.join(userData, 'mesh', 'in-a-set');

export interface MeshAnswer { ok: boolean; reason?: string; data?: string; parts?: number }
export interface MeshPeers {
  self: string; devices: { id: string; name: string; phone: boolean }[]; superHost: string | null; online: string[]; cloudCaching: boolean;
  /** Which connection to the server this is; null when there is none. A new number after every drop. */
  link: number | null;
  /** The server's time, when it has said. */
  serverNow?: number;
}
export interface AutomationMesh {
  peers(): Promise<MeshPeers | null>;
  records(): Promise<{ caughtUp: boolean; self?: string; list: { id: string; fields: Record<string, string | boolean> }[] }>;
  write(id: string, fields: Record<string, string | boolean>): Promise<boolean>;
  ask(device: string, body: string): Promise<MeshAnswer | null>;
  answerWith(fn: Answerer): void;
  /** Once after this device left its set or was removed ('left'), or had the Mesh switched off while in one ('off'). */
  leftSet(): Promise<'left' | 'off' | false>;
}
type Answerer = (from: string, body: string) => Promise<MeshAnswer>;

const NOT_RUNNING: MeshPeers = { self: '', devices: [], superHost: null, online: [], cloudCaching: true, link: null };

/** The app's own engine, which registers once and may do so before the Mesh has started. */
let appAnswer: Answerer | null = null;
let connections = 0;
const connectionOf = new WeakMap<object, number>();

export class AutomationsPort implements AutomationMesh {
  #answer: Answerer | null = null;
  readonly #waiting = new Map<string, (a: MeshAnswer) => void>();
  /** What each request was answered: one sent again because the answer was slow is not acted on again. */
  readonly #asked = new Map<string, Promise<MeshAnswer>>();
  readonly #used = new Map<string, { newest: string; all: Used }>();
  constructor(private readonly svc: MeshService) {}

  answerWith(fn: Answerer): void { this.#answer = fn; }

  private carrier() { return this.svc.deviceOwner.pathCarrier ?? this.svc.deviceOwner.base; }
  private linkNumber(): number | null {
    const c = this.carrier(); if (!c) return null;
    if (!connectionOf.has(c)) { connectionOf.set(c, ++connections); c.onConnected(() => connectionOf.set(c, ++connections)); }
    return c.connected ? connectionOf.get(c)! : null;
  }
  private within<T>(p: Promise<T>, ms: number, late: T): Promise<T> {
    return new Promise((resolve) => {
      const t = this.svc.clock.setTimeout(() => resolve(late), ms);
      p.then((v) => { t.cancel(); resolve(v); }, () => { t.cancel(); resolve(late); /* benign: refused or failed reads as not done */ });
    });
  }

  async peers(): Promise<MeshPeers | null> {
    const svc = this.svc; const members = svc.roster.activeDevices(); const self = svc.status().deviceId;
    // ('erased': the server let the whole set go, so nothing is shared any more and each device keeps its own on)
    const others = members.length >= 2 && svc.isMember(self) && svc.status().relay !== 'erased';
    const mark = inSetFile(svc.o.userData);
    // (a device that left keeps the mark until `leftSet` has been asked)
    if (!others) { if (!(await this.wasLeft())) await fs.promises.rm(mark, { force: true }); return null; }
    await fs.promises.writeFile(mark, this.setName());
    // no records yet (still starting): nothing could be read or claimed
    if (!svc.chatOwner.records) return NOT_RUNNING;
    const link = this.linkNumber();
    const online = link === null ? [] : await svc.devicesOnline();
    const serverNow = svc.deviceOwner.serverTime();
    return {
      ...(serverNow === null ? {} : { serverNow }),
      self, superHost: svc.superHostId(), online, cloudCaching: await svc.cloudCaching(),
      devices: members.map((d) => ({ id: toHex(d.deviceId), name: d.name, phone: d.platform === 'android' || d.platform === 'ios' })),
      link: this.linkNumber() === link ? link : null,
    };
  }

  private setName(): string { const id = this.svc.deviceOwner.k.setId as Buffer | undefined; return id ? toHex(id) : ''; }
  /** Was in a set with others and is not in that set now. Still in it, with the others gone, is not leaving. */
  private async wasLeft(): Promise<boolean> {
    if (this.svc.status().relay === 'erased') return false;
    const was = await fs.promises.readFile(inSetFile(this.svc.o.userData), 'utf8').catch(() => null /* benign: never in a set with others */);
    return was !== null && !(this.svc.isMember(this.svc.status().deviceId) && was === this.setName());
  }
  async leftSet(): Promise<'left' | false> {
    if (!(await this.wasLeft())) return false;
    await fs.promises.rm(inSetFile(this.svc.o.userData), { force: true });
    return 'left';
  }

  async records(): Promise<{ caughtUp: boolean; self?: string; list: { id: string; fields: Record<string, string | boolean> }[] }> {
    const log = this.svc.chatOwner.records; const link = this.svc.link;
    const caughtUp = !!log && !!link && this.linkNumber() !== null && await this.within(link.caughtUp(log.group), STORED_MS, false);
    const list = (await this.svc.recordSettings()).filter((r) => r.key.startsWith(AUTOMATION_PREFIX)).map(async (r) => ({ id: r.key.slice(AUTOMATION_PREFIX.length), fields: await this.usedByAll(r.key, await this.claimedByNow(r.key, r.settings)) }));
    return { caughtUp, self: this.svc.status().deviceId, list: await Promise.all(list) };
  }
  /** `claimed` as this device reads it: the largest claim that is not ahead of its clock. WHY not the record's largest: one device with a clock far ahead would outrank every later claim, for good. */
  private async claimedByNow(key: string, settings: Record<string, string | boolean>): Promise<Record<string, string | boolean>> {
    const limit = this.svc.now() + AHEAD_MS;
    if (!(Number(settings.claimed ?? 0) > limit)) return settings;
    const { claimed: _ahead, ...rest } = settings;
    let best = 0;
    for (const e of await this.svc.chatOwner.records!.entries(key)) {
      const b = e.body;
      if (b?.kind === 'setting' && b.known && b.field === 'claimed' && Number(b.value) <= limit) best = Math.max(best, Number(b.value));
    }
    return best ? { ...rest, claimed: String(best) } : rest;
  }

  /** WHY every entry and not the newest: a device that had not heard of another's figure writes the field without it. */
  private async usedByAll(key: string, settings: Record<string, string | boolean>): Promise<Record<string, string | boolean>> {
    if (!settings.used) return settings;
    let have = this.#used.get(key);
    if (have?.newest !== settings.used) { // (walked again only when something was written)
      let all: Used = have?.all ?? {};
      for (const e of await this.svc.chatOwner.records!.entries(key)) {
        const b = e.body;
        if (b?.kind === 'setting' && b.known && b.field === 'used') all = mergeUsed(all, readUsed(b.value, this.svc.now()));
      }
      this.#used.set(key, have = { newest: String(settings.used), all });
    }
    return { ...settings, used: writeUsed(have.all) };
  }

  async write(id: string, fields: Record<string, string | boolean>): Promise<boolean> {
    const key = AUTOMATION_PREFIX + id; const log = this.svc.chatOwner.records; const link = this.svc.link;
    if (!log || !link) return false;
    try { for (const [field, value] of Object.entries(fields)) await this.svc.setSetting(key, field, value); }
    catch { return false; /* benign: a field or value the record cannot hold is not saved, and the caller is told */ }
    // with the server keeping nothing there is no receipt to wait for; the entries still go to the devices that are on
    if (!(await this.svc.cloudCaching())) return false;
    // The entries behind these fields, sent once more and waited for: the outbox says when the server has them. One message, so a claim arrives whole.
    const newest = new Map<string, Buffer>();
    for (const e of await log.entries(key)) {
      const b = e.body;
      if (b?.kind === 'setting' && b.known && b.value === fields[b.field]) newest.set(b.field, Buffer.from(encodeEntry(e.entry)));
    }
    if (!newest.size) return false;
    return this.within(link.sendDurable({ group: log.group, kind: 'ctl.entries', body: { entries: [...newest.values()] } }).then(() => true), STORED_MS, false);
  }

  async ask(device: string, body: string): Promise<MeshAnswer | null> {
    if (!this.svc.isMember(device)) return null;
    const id = randomBytes(12).toString('hex');
    for (let i = 0; i < TRIES; i++) {
      const answer = new Promise<MeshAnswer | null>((resolve) => {
        const t = this.svc.clock.setTimeout(() => { this.#waiting.delete(`${device}|${id}`); resolve(null); }, TRY_MS);
        this.#waiting.set(`${device}|${id}`, (a) => { t.cancel(); this.#waiting.delete(`${device}|${id}`); resolve(a); });
      });
      this.svc.link?.sendLive({ group: GROUP_AUTOMATION, kind: KIND_ASK, body: { id, body }, to: Buffer.from(device, 'hex') });
      const a = await answer;
      if (a) return a;
    }
    return null;
  }

  async onFrame(f: LinkFrame): Promise<void> {
    const m = asMap(f.body as CborValue, f.header.kind); const id = asText(m.id, 'id', 64);
    if (f.header.kind === KIND_ANSWER) {
      this.#waiting.get(`${toHex(f.header.from)}|${id}`)?.({ ok: m.ok === true, ...(m.reason === undefined ? {} : { reason: asText(m.reason, 'reason', 1000) }), ...(m.data === undefined ? {} : { data: asText(m.data, 'data', 800_000), parts: Number(m.parts) || 1 }) });
      return;
    }
    const fn = this.#answer ?? appAnswer; if (!fn) return;
    const body = asText(m.body, 'body', 4000);
    // WHY not awaited: answering reads and writes the records, whose entries arrive on the very queue this frame came from
    const from = toHex(f.header.from);
    let done = this.#asked.get(`${from}|${id}`);
    if (!done) {
      done = fn(from, body);
      this.#asked.set(`${from}|${id}`, done);
      this.svc.clock.setTimeout(() => this.#asked.delete(`${from}|${id}`), TRY_MS * (TRIES + 1));
    }
    void done.then((a) => {
      this.svc.link?.sendLive({ group: GROUP_AUTOMATION, kind: KIND_ANSWER, body: { id, ok: a.ok, ...(a.reason ? { reason: a.reason.slice(0, 1000) } : {}), ...(a.data === undefined ? {} : { data: a.data, parts: a.parts ?? 1 }) }, to: Buffer.from(f.header.from) });
    }, (cause) => this.svc.o.log('automation-answer-failed', { reason: cause instanceof Error ? cause.name : 'error' }));
  }
}

/** The engine's view on a real device: `running` is the Mesh when it is on. */
/** `app`: resolves when the app starts the Mesh. WHY waited for: the engine starts first, and would take a device in a set for one on its own. */
export function appAutomationMesh(running: () => MeshService | null, app: Promise<{ userData: string; packaged?: boolean }>): AutomationMesh {
  // Not running: null only when the person has it off or this device is in no set; otherwise the engine must not run on its own.
  const without = async (): Promise<MeshPeers | null> => {
    const at = await app;
    if (running()) return running()!.automations.peers();
    if (!(await meshSwitch(at)).on) return null;
    return fs.promises.access(inSetFile(at.userData)).then(() => NOT_RUNNING, () => null /* benign: never in a set with others */);
  };
  return {
    peers: async () => { const svc = running(); return svc ? svc.automations.peers() : without(); },
    records: async () => (await running()?.automations.records()) ?? { caughtUp: false, list: [] },
    write: async (id, fields) => (await running()?.automations.write(id, fields)) ?? false,
    ask: async (device, body) => (await running()?.automations.ask(device, body)) ?? null,
    answerWith: (fn) => { appAnswer = fn; },
    leftSet: async () => {
      const at = await app; const svc = running();
      if (svc) return svc.automations.leftSet();
      if ((await meshSwitch(at)).on) return false;
      // switched off while in a set: the others go on running them
      return fs.promises.rm(inSetFile(at.userData)).then(() => 'off' as const, () => false as const /* benign: never in a set with others */);
    },
  };
}
