// A small world of REAL MeshServices over the stand-in relay (rooms, signed roster puts, meeting points), in real time, for the tests of two device sets joining.
// WHY the stand-in relay and not the in-memory hub of service-world.ts: a join moves devices from one relay ROOM to another, so rooms must exist.
// Synthetic data only; temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService, type MeshServiceOptions } from '../../src/main/mesh/service';
import { FakeRelay } from './fake-relay';
import { tmp } from './helpers';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const t0 = performance.now();
  while (!(await cond())) { if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(20); }
}

export interface JDev { name: string; dir: string; claudeDir: string; svc: MeshService }

export class JoinWorld {
  relay!: FakeRelay;
  readonly devs = new Map<string, JDev>();
  readonly logs: string[] = [];
  private readonly extra = new Map<string, Partial<MeshServiceOptions>>();
  async init(): Promise<this> { this.relay = await new FakeRelay().ready(); return this; }
  get(n: string): MeshService { return (this.devs.get(n) as JDev).svc; }
  /** Start (or restart on the same folders) one device. */
  async boot(name: string, o: Partial<MeshServiceOptions> = {}): Promise<MeshService> {
    const prev = this.devs.get(name);
    const dir = prev?.dir ?? tmp(`join-${name}-`);
    const claudeDir = path.join(dir, 'home', '.claude', 'projects');
    fs.mkdirSync(claudeDir, { recursive: true });
    if (o && Object.keys(o).length) this.extra.set(name, o); else if (!prev) this.extra.set(name, {});
    const svc = new MeshService({
      userData: dir, sealer: insecureTestSealer({ testMode: true }), testMode: true, relayUrl: this.relay.url, deviceName: name, platform: 'linux',
      log: (e, f) => this.logs.push(`${name} ${e} ${JSON.stringify(f ?? {})}`), relayBaseDelayMs: 20, genTakeoverMs: 150, headsEveryMs: 600, removeWaitMs: 3000, relayRetryMs: 100,
      replicator: true, chatRoots: [{ runtime: 'claude-code', dir: claudeDir }], feedWatch: false, feedScanMs: 3_600_000,
      // a companion says yes by itself in these tests unless a test asks otherwise ('ask' is the product behaviour; 'auto' is a test option only)
      moveConsent: 'auto',
      ...(this.extra.get(name) ?? {}),
    });
    await svc.start();
    this.devs.set(name, { name, dir, claudeDir, svc });
    return svc;
  }
  async stop(name: string): Promise<void> { await this.get(name).stop(); }
  async close(): Promise<void> {
    for (const d of this.devs.values()) await d.svc.stop().catch(() => undefined /* benign (test cleanup): a service already stopped */);
    await this.relay?.close();
  }
  async ready(name: string): Promise<void> { await until(() => this.get(name).status().relay === 'ready', `${name} on the relay`); }

  /** The host's set id as the device's own key file says (hex). */
  async setIdOf(name: string): Promise<string> { const k = await this.get(name).keys.load(); return k?.setId ? k.setId.toString('hex') : ''; }
  ids(name: string): string[] { return this.get(name).status().activeDevices.slice().sort(); }
  deviceId(name: string): string { return this.get(name).status().deviceId; }

  /** ONE ordinary set: the first creates it, the others pair in one by one (each through the host named first). */
  async makeSet(...names: string[]): Promise<void> {
    const [first, ...rest] = names;
    await this.get(first).createSet();
    await this.get(first).openRelay();   // a set of one has no relay connection until it is asked for ("Add a device")
    await this.ready(first);
    for (const n of rest) await this.pair(first, n);
    await this.settle(names);
  }
  /** Every named device holds the same active roster of the full size and is ready. */
  async settle(names: string[], ms = 30_000): Promise<void> {
    await until(() => names.every((n) => this.get(n).status().activeDevices.length === names.length && this.get(n).status().relay === 'ready'), `rosters of ${names.join(',')} complete`, ms);
  }
  /** Pair `joiner` to `host` through the relay's meeting point; both people say yes (for a device in a set, that is the two prompts of a join). */
  async pair(host: string, joiner: string, o: { hostYes?: boolean; joinYes?: boolean; waitDone?: boolean; onJoinPrompt?: (p: NonNullable<ReturnType<MeshService['joinPrompt']>>) => void } = {}): Promise<{ hostPrompt: ReturnType<MeshService['pairingPrompt']> }> {
    const H = this.get(host); const J = this.get(joiner);
    await H.openRelay();                 // what "Add a device" does first
    await this.ready(host);
    const { code } = await H.openPairingViaRelay();
    await J.joinWithCode(code);
    await until(() => !!H.pairingPrompt() || !!J.joinStatus().failed, 'the host prompt');
    const hostPrompt = H.pairingPrompt();
    if (!hostPrompt) throw new Error(`no host prompt (joiner: ${JSON.stringify(J.joinStatus())})`);
    await H.hostPairingDecide(hostPrompt.conn, o.hostYes !== false);
    if (o.hostYes === false) return { hostPrompt };
    if (hostPrompt.joining) {
      // (a joiner whose set is only itself answers by itself and is never asked: the wait ends when it has gone through instead of showing a prompt)
      await until(() => !!J.joinPrompt() || !!J.joinStatus().failed || J.joinStatus().stage === 'merging' || J.joinStatus().done, 'the joiner prompt');
      if (J.joinPrompt()) {
        if (o.onJoinPrompt) o.onJoinPrompt(J.joinPrompt()!);
        J.joinDecide(o.joinYes !== false);
        if (o.joinYes === false) return { hostPrompt };
      }
    }
    if (o.waitDone !== false) await until(() => J.joinStatus().done || !!J.joinStatus().failed, `${joiner} finished joining`);
    if (J.joinStatus().failed) throw new Error(`join failed: ${J.joinStatus().failed}`);
    return { hostPrompt };
  }
  /** The answer to a pending question, or false when there is none or it fails. */
  decideMoveSafe(n: string, yes: boolean): Promise<boolean> { return this.get(n).decideMove(yes).catch(() => false); }
  async note(from: string, text: string): Promise<void> { await this.get(from).sendNote(text); }
  inboxTexts(n: string): string[] { return this.get(n).inbox.map((i) => i.text); }
  /** Every device in `names` has heard every note in `expected` that another device sent. */
  async allHeard(names: string[], texts: Record<string, string>, ms = 30_000): Promise<void> {
    await until(() => names.every((n) => Object.entries(texts).every(([from, t]) => from === n || this.inboxTexts(n).includes(t))), `every device heard every note (${names.join(',')})`, ms);
  }
}
export const sameRoster = async (w: JoinWorld, names: string[]): Promise<void> => {
  await until(() => {
    const first = w.get(names[0]).status().rosterIds.slice().sort().join(',');
    return names.every((n) => w.get(n).status().rosterIds.slice().sort().join(',') === first);
  }, `identical roster logs on ${names.join(',')}`, 40_000);
  const ref = w.get(names[0]).status();
  for (const n of names) { expect(w.get(n).status().activeDevices.slice().sort()).toEqual(ref.activeDevices.slice().sort()); expect(w.get(n).status().removedDevices.slice().sort()).toEqual(ref.removedDevices.slice().sort()); }
};
