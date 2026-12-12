// A set of one (design 4.3 A, step 1): a device with the Mesh on that is paired with nothing works as its own set (its chats are in the store, listed, hosted by itself), so pairing later is an
// ordinary join and every chat is listed exactly once on both devices.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService } from '../../src/main/mesh/service';
import { serviceWorld } from './service-world';
import { JoinWorld, until } from './join-world';
import { listFiles, tmp } from './helpers';

let W: ReturnType<typeof serviceWorld> | null = null;
let J: JoinWorld | null = null;
const svcs: MeshService[] = [];
afterEach(async () => { await W?.stopAll(); W = null; await J?.close(); J = null; for (const s of svcs.splice(0)) await s.stop().catch(() => undefined /* benign (test cleanup) */); });

const IDS = ['0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10', '7d2c91aa-3b4e-4c55-8a10-5f6e7d8c9b01', '5e5e5e5e-1111-4222-8333-444455556666', '3a3a3a3a-aaaa-4bbb-8ccc-dddddddddddd'];
const exchange = (n: number, sid: string): Buffer[] => [cc.user(`question ${n}`, { sessionId: sid }), cc.block(`m${n}`, 'end_turn', 'text', { sessionId: sid }), cc.turnDuration()];
const chatPath = (dir: string, id: string): string => { const d = path.join(dir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id}.jsonl`); };
const summarize = async (svc: MeshService): Promise<Record<string, { host: string; logical: number; lines: number }>> => {
  const out: Record<string, { host: string; logical: number; lines: number }> = {};
  for (const r of await svc.chats()) { if (out[r.chatId]) throw new Error(`chat listed twice: ${r.chatId}`); out[r.chatId] = { host: r.hostDevice, logical: r.logicalVersions.length, lines: r.lines }; }
  return out;
};

describe('a device with nobody paired is its own set', () => {
  it('starts as a set of one by itself, lists its three chats hosted by itself (no relay, no other device), and with the option off nothing is created', async () => {
    const mk = (dir: string, extra: Partial<ConstructorParameters<typeof MeshService>[0]>): MeshService => {
      const claude = path.join(dir, 'home', '.claude', 'projects'); fs.mkdirSync(claude, { recursive: true });
      const s = new MeshService({ userData: dir, sealer: insecureTestSealer({ testMode: true }), testMode: true, deviceName: 'X', platform: 'linux', log: () => undefined, replicator: true, chatRoots: [{ runtime: 'claude-code', dir: claude }], feedWatch: false, ...extra });
      svcs.push(s); return s;
    };
    // option OFF (the default): not in a set, no chat store, nothing created beside the identity
    const d0 = tmp('solo-off-'); const off = mk(d0, {}); await off.start();
    expect(off.inSet()).toBe(false);
    expect(fs.existsSync(path.join(d0, 'mesh', 'store')), 'no chat store without a set').toBe(false);
    expect(listFiles(path.join(d0, 'mesh')).some((f) => f.startsWith('new-chat') || f.startsWith('aside'))).toBe(false);
    // not in test mode: the option does nothing
    const dn = tmp('solo-notest-'); const notest = mk(dn, { testMode: false, replicator: false, setOfOne: true }); await notest.start();
    expect(notest.inSet()).toBe(false);
    // option ON
    const d1 = tmp('solo-on-'); const claude = path.join(d1, 'home', '.claude', 'projects');
    for (const [i, id] of IDS.slice(0, 3).entries()) { fs.mkdirSync(path.join(claude, '-synthetic-project'), { recursive: true }); fs.writeFileSync(chatPath(claude, id), Buffer.concat([...exchange(i, id), ...exchange(i + 10, id)])); }
    const on = mk(d1, { setOfOne: true }); await on.start();
    expect(on.inSet()).toBe(true);
    expect(on.status().rosterCount).toBe(1);
    await until(async () => { await on.chatFeedPoke(); return (await on.chats()).length === 3; }, 'three chats listed', 30_000);
    const me = on.status().deviceId;
    for (const r of await on.chats()) { expect(r.hostDevice, 'hosted by itself').toBe(me); expect(r.lines).toBe(6); expect(r.logicalVersions.length).toBe(1); }
  }, 120_000);

  it('a set of one that is busy for 10,000 virtual seconds keeps no durable frame in memory', async () => {
    W = serviceWorld(['X']);
    const X = await W.boot('X', { setOfOne: true });
    for (let k = 0; k < 20; k++) {
      fs.writeFileSync(chatPath(X.claudeDir, IDS[k % 3]), Buffer.concat(Array.from({ length: k + 1 }, (_, i) => exchange(i, IDS[k % 3])).flat()));
      await X.svc.chatFeedPoke(); await W.elapse(500_000, 50_000);
    }
    expect(X.svc.outboxFrames()).toBe(0);
  }, 240_000);

  it('X alone with three chats, then paired with a fresh Y: each chat is listed exactly once on both, hosted by X, same lines', async () => {
    W = serviceWorld(['X', 'Y']);
    const X = await W.boot('X', { setOfOne: true });
    expect(X.svc.inSet(), 'a set of one without any createSet call').toBe(true);
    for (const [i, id] of IDS.slice(0, 3).entries()) fs.writeFileSync(chatPath(X.claudeDir, id), Buffer.concat([...exchange(i, id), ...exchange(i + 10, id)]));
    await X.svc.chatFeedPoke();
    await W.until(async () => Object.keys(await summarize(X.svc)).length === 3, 'X lists three chats', 20_000);
    const xHex = X.svc.status().deviceId;
    for (const v of Object.values(await summarize(X.svc))) expect(v).toEqual({ host: xHex, logical: 1, lines: 6 });
    const Y = await W.boot('Y');
    await W.pair('X', 'Y');
    await W.until(async () => Object.keys(await summarize(Y.svc)).length === 3 && Object.values(await summarize(Y.svc)).every((v) => v.lines === 6), 'Y lists the three chats with all lines', 60_000);
    for (const d of [X, Y]) {
      const s = await summarize(d.svc);                                    // (throws if a chat is listed twice)
      expect(Object.keys(s).sort()).toEqual(IDS.slice(0, 3).map((id) => `claude-code:${id}`).sort());
      for (const v of Object.values(s)) expect(v).toEqual({ host: xHex, logical: 1, lines: 6 });
    }
  }, 300_000);

  it('X (a set of one) with three chats and Y (also a set of one) with two, one of them the SAME chat: after pairing every chat is listed exactly once on both, none lost, the shared one is not doubled', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true }); await J.boot('Y', { setOfOne: true });
    const x = J.devs.get('X')!; const y = J.devs.get('Y')!;
    expect(J.get('X').inSet() && J.get('Y').inSet()).toBe(true);
    const shared = exchange(1, IDS[0]);
    fs.writeFileSync(chatPath(x.claudeDir, IDS[0]), Buffer.concat(shared));
    fs.writeFileSync(chatPath(x.claudeDir, IDS[1]), Buffer.concat(exchange(2, IDS[1])));
    fs.writeFileSync(chatPath(x.claudeDir, IDS[2]), Buffer.concat(exchange(3, IDS[2])));
    fs.writeFileSync(chatPath(y.claudeDir, IDS[0]), Buffer.concat(shared));
    fs.writeFileSync(chatPath(y.claudeDir, IDS[3]), Buffer.concat(exchange(4, IDS[3])));
    await J.get('X').chatFeedPoke(); await J.get('Y').chatFeedPoke();
    expect(Object.keys(await summarize(J.get('X'))).length).toBe(3);
    expect(Object.keys(await summarize(J.get('Y'))).length).toBe(2);
    await J.pair('X', 'Y');
    const want = IDS.map((id) => `claude-code:${id}`).sort();
    await until(async () => { for (const n of ['X', 'Y']) { const s = await summarize(J!.get(n)); if (Object.keys(s).sort().join() !== want.join()) return false; if (Object.values(s).some((v) => v.lines === 0)) return false; } return true; }, 'both list all four chats', 60_000);
    for (const n of ['X', 'Y']) {
      const s = await summarize(J.get(n));
      for (const id of want) expect(s[id].logical, `${n}: ${id} is one version`).toBe(1);
    }
  }, 180_000);
});

describe('a set of one joins another set the ordinary way (no second question), its chats come along once each', () => {
  it('X alone with three chats enters the code of a two-device set (A+C): X is not asked, and every chat is listed exactly once on all three devices, with every line', async () => {
    J = await new JoinWorld().init();
    await J.boot('A'); await J.boot('C'); await J.boot('X', { setOfOne: true });
    await J.makeSet('A', 'C');
    await until(() => J!.get('A').status().pendingDevices.length === 0, 'A and C paired');
    const x = J.devs.get('X')!; const a = J.devs.get('A')!;
    for (const [i, id] of IDS.slice(0, 3).entries()) fs.writeFileSync(chatPath(x.claudeDir, id), Buffer.concat([...exchange(i, id), ...exchange(i + 10, id)]));
    fs.writeFileSync(chatPath(a.claudeDir, IDS[3]), Buffer.concat(exchange(9, IDS[3])));
    await J.get('X').chatFeedPoke(); await J.get('A').chatFeedPoke();
    expect(J.get('X').isSetOfOne()).toBe(true);
    let asked = false;
    await J.pair('A', 'X', { onJoinPrompt: () => { asked = true; } });
    expect(asked).toBe(false);
    const want = IDS.map((id) => `claude-code:${id}`).sort();
    await until(async () => { for (const n of ['A', 'C', 'X']) { const s = await summarize(J!.get(n)); if (Object.keys(s).sort().join() !== want.join() || Object.values(s).some((v) => v.lines === 0)) return false; } return true; }, 'all three list all four chats with their lines', 90_000);
    for (const n of ['A', 'C', 'X']) for (const v of Object.values(await summarize(J.get(n)))) expect(v.logical).toBe(1);
  }, 240_000);

  it('a set of one that HOSTS and is joined by a two-device set: the joining set is asked (a real set keeps its confirmation)', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true }); await J.boot('B'); await J.boot('C');
    await J.makeSet('B', 'C');
    await until(() => J!.get('B').status().pendingDevices.length === 0, 'B and C paired');
    let asked = false;
    await J.pair('X', 'B', { onJoinPrompt: () => { asked = true; } });
    expect(asked).toBe(true);
  }, 120_000);

  it('hand-over from the offline stand-in to a real relay in the same process: lines written before, during and after reach the paired device once each, and nothing is listed twice', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true, relayUrl: undefined });
    const x = J.devs.get('X')!; const X = J.get('X');
    expect(X.inSet()).toBe(true);
    const f1 = chatPath(x.claudeDir, IDS[0]); const f2 = chatPath(x.claudeDir, IDS[1]);
    fs.writeFileSync(f1, Buffer.concat(exchange(1, IDS[0]))); fs.writeFileSync(f2, Buffer.concat(exchange(2, IDS[1])));
    await X.chatFeedPoke();                                                          // BEFORE: written while only the stand-in exists
    const grow = (f: string, id: string, n: number): void => fs.appendFileSync(f, Buffer.concat(exchange(n, id)));
    const handOver = X.openRelay(J.relay.url);                                        // the real carrier replaces the stand-in ...
    grow(f1, IDS[0], 3);                                                             // DURING: while the live parts restart
    await handOver;
    await J.ready('X');
    grow(f1, IDS[0], 4); grow(f2, IDS[1], 5);                                        // AFTER
    await X.chatFeedPoke();
    await J.boot('Y');
    await J.pair('X', 'Y');
    await until(async () => { const s = await summarize(J!.get('Y')); return Object.keys(s).length === 2 && s[`claude-code:${IDS[0]}`].lines === 9 && s[`claude-code:${IDS[1]}`].lines === 6; }, 'Y holds both chats with every line', 90_000);
    for (const n of ['X', 'Y']) {
      const rows = await J.get(n).chats();
      expect(rows.length, `${n}: two chats, none twice`).toBe(2);
      for (const r of rows) {
        expect(r.versions.length, `${n} ${r.chatId}: one version`).toBe(1);
        const file = r.chatId.endsWith(IDS[0]) ? f1 : f2;
        const bytes = Buffer.concat(await J.get(n).chatLines(r.versions[0].version, 0, r.lines));
        expect(bytes.equals(fs.readFileSync(file)), `${n} ${r.chatId}: the lines are exactly the file's: none lost, none doubled`).toBe(true);
      }
    }
  }, 240_000);

  it('a set of one opens no relay connection even when a relay address is known; asking for the relay connects it once, and asking again changes nothing', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true });                                           // the address is known, nobody is paired
    const X = J.get('X');
    await until(() => X.inSet(), 'X made its own set');
    await X.chatFeedPoke();
    expect(X.isSetOfOne()).toBe(true); expect(X.status().relay).toBe('none'); expect(J.relay.connects).toBe(0);
    await Promise.all([X.openRelay(), X.openRelay()]);                                 // two asks at once share one restart
    expect(X.status().relay).toBe('ready');
    const connects = J.relay.connects; await X.openRelay(); expect(J.relay.connects).toBe(connects);
  }, 120_000);

  it('a set of one with chats that asks for the relay and then pairs hands every chat to the other device exactly once', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true });
    const x = J.devs.get('X')!; const X = J.get('X');
    const f1 = chatPath(x.claudeDir, IDS[0]); const f2 = chatPath(x.claudeDir, IDS[1]);
    fs.writeFileSync(f1, Buffer.concat([...exchange(1, IDS[0]), ...exchange(2, IDS[0])])); fs.writeFileSync(f2, Buffer.concat(exchange(3, IDS[1])));
    await X.chatFeedPoke();
    expect(J.relay.connects).toBe(0);
    await J.boot('Y');
    await J.pair('X', 'Y');                                                          // "Add a device" asks for the relay first
    await until(async () => { const s = await summarize(J!.get('Y')); return Object.keys(s).length === 2 && s[`claude-code:${IDS[0]}`].lines === 6 && s[`claude-code:${IDS[1]}`].lines === 3; }, 'Y holds both chats with every line', 60_000);
    for (const n of ['X', 'Y']) { const rows = await J.get(n).chats(); expect(rows.length, `${n}: two chats, none twice`).toBe(2); for (const r of rows) expect(r.versions.length, `${n}: one version`).toBe(1); }
  }, 240_000);

  it('a kill between asking for the relay and pairing leaves a set of one that starts without the relay again, and pairing afterwards still delivers every chat once', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true });
    const x = J.devs.get('X')!;
    fs.writeFileSync(chatPath(x.claudeDir, IDS[0]), Buffer.concat([...exchange(1, IDS[0]), ...exchange(2, IDS[0])]));
    await J.get('X').chatFeedPoke();
    await J.get('X').openRelay(); await J.ready('X');
    await J.stop('X');                                                               // the app is closed before anyone paired
    const before = J.relay.connects;
    await J.boot('X', { setOfOne: true });
    const X = J.get('X');
    await until(() => X.inSet(), 'X is back in its set');
    expect(X.isSetOfOne()).toBe(true); expect(X.status().relay).toBe('none'); expect(J.relay.connects).toBe(before);
    fs.appendFileSync(chatPath(x.claudeDir, IDS[0]), Buffer.concat(exchange(4, IDS[0])));
    await X.chatFeedPoke();
    await J.boot('Y');
    await J.pair('X', 'Y');
    await until(async () => { const s = await summarize(J!.get('Y')); return Object.keys(s).length === 1 && s[`claude-code:${IDS[0]}`].lines === 9; }, 'Y holds the chat with every line', 60_000);
    for (const n of ['X', 'Y']) { const rows = await J.get(n).chats(); expect(rows.length).toBe(1); expect(rows[0].versions.length).toBe(1); }
  }, 240_000);

  it('asking for the relay while the chat feed is saving loses nothing: no rolled-back state, and after a restart every chat is there once with every line', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true });
    const x = J.devs.get('X')!; const X = J.get('X');
    for (const [i, id] of IDS.slice(0, 3).entries()) fs.writeFileSync(chatPath(x.claudeDir, id), Buffer.concat([...exchange(i, id), ...exchange(i + 10, id)]));
    const saving = X.chatFeedPoke().catch(() => undefined /* benign (test): the feed may be stopped by the restart that this test starts on purpose */);
    await X.openRelay();                                                             // restarts the live parts while the saves above are running
    await saving; await J.ready('X');
    await X.chatFeedPoke();
    const lines = async (n: string): Promise<Record<string, number>> => Object.fromEntries(Object.entries(await summarize(J!.get(n))).map(([k, v]) => [k, v.lines]));
    const before = await lines('X');
    expect(Object.keys(before).length).toBe(3);
    await J.stop('X'); await J.boot('X', { setOfOne: true });
    await until(async () => JSON.stringify(await lines('X')) === JSON.stringify(before), 'the same chats with the same lines after a restart', 30_000);
    expect(J.logs.filter((l) => l.includes('rolled-back'))).toEqual([]);
  }, 240_000);

  it('a set of one closes the relay again after an invitation that is closed without anyone joining, and after a join that fails; a real pairing keeps it open', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true, relayIdleMs: 150 });
    const X = J.get('X');
    await until(() => X.inSet(), 'X made its own set');
    await X.openRelay(); expect(X.status().relay).toBe('ready');
    await X.openPairingViaRelay(); X.closeInvite();                                  // "Add a device" opened and cancelled
    await until(() => X.status().relay === 'none', 'the relay closed again for a device that is alone', 30_000);
    expect(X.isSetOfOne()).toBe(true);
    // a failed join: a code that matches no meeting
    await X.openRelay(); await expect(X.joinWithCode('AAAAAAAAAAAAAAAA-AAAAAAAAAAAAAAAA')).rejects.toBeDefined().catch(() => undefined);
    await until(() => X.status().relay === 'none', 'the relay closed again after the failed join', 30_000);
    // the control: while an invitation is open the relay stays up well past the idle time
    await X.openRelay(); await X.openPairingViaRelay();
    const t0 = performance.now(); await until(() => performance.now() - t0 > 600, 'longer than the idle time', 5_000);
    expect(X.status().relay).toBe('ready');
    X.closeInvite();
    // and a real pairing keeps working through it
    await J.boot('Y'); await J.pair('X', 'Y');
    expect(J.get('X').status().relay).toBe('ready');
  }, 240_000);
});

describe('Add a device just before the idle close', () => {
  it('opening, cancelling and opening again at any moment around the idle close always ends with a ready relay and a code', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true, relayIdleMs: 150 });
    const X = J.get('X');
    await until(() => X.inSet(), 'X made its own set');
    // each round waits a different time after the cancel (well inside the window, and right at the instant the idle close would have fired), then asks again
    for (const wait of [20, 90, 140, 148, 152, 160, 200]) {
      await X.openRelay(); const first = await X.openPairingViaRelay(); X.closeInvite();
      const t0 = performance.now(); await until(() => performance.now() - t0 >= wait, 'the wait after the cancel', 5_000);
      await X.openRelay(); const again = await X.openPairingViaRelay();
      expect(again.code, `wait ${wait}`).toBeTruthy(); expect(first.code).toBeTruthy();
      expect(X.status().relay).toBe('ready'); X.closeInvite();
    }
  }, 120_000);
  it('an invitation that takes longer to make than the idle time is not closed under the person', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true, relayIdleMs: 100 });
    const X = J.get('X');
    await until(() => X.inSet(), 'X made its own set');
    const real = (X as unknown as { refreshHoldings(): Promise<void> }).refreshHoldings;
    vi.spyOn(X as unknown as { refreshHoldings(): Promise<void> }, 'refreshHoldings').mockImplementation(async function (this: unknown) { const t0 = performance.now(); await until(() => performance.now() - t0 > 450, 'a slow start of the invitation', 5_000); return real.call(this); });
    await X.openRelay();
    const made = await X.openPairingViaRelay();
    expect(made.code).toBeTruthy(); expect(X.status().relay).toBe('ready');
  }, 60_000);
});

describe('an ask while a restart is already running', () => {
  it('waits for the restart and ends with a ready relay (the service is marked stopped while it runs, so a naive ask returned at once)', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true, relayIdleMs: 100 });
    const X = J.get('X');
    await until(() => X.inSet(), 'X made its own set');
    await X.openRelay(); expect(X.status().relay).toBe('ready');
    let release: () => void = () => undefined; const hold = new Promise<void>((r) => { release = r; });
    let slow = false;
    const real = (X as unknown as { shutdownLive(): Promise<void> }).shutdownLive;
    vi.spyOn(X as unknown as { shutdownLive(): Promise<void> }, 'shutdownLive').mockImplementation(async function (this: unknown) { if (slow) { slow = false; await hold; } return real.call(this); });
    slow = true;                                                     // the idle close below stops the live parts slowly
    await until(() => !slow && X.status().relay !== 'ready' || X.status().relay === 'none', 'the idle close is under way', 10_000).catch(() => undefined);
    const ask = X.openRelay().then(() => X.openPairingViaRelay());
    release();
    expect((await ask).code).toBeTruthy(); expect(X.status().relay).toBe('ready');
  }, 60_000);
});

describe('the idle close of the relay and a second ask', () => {
  it('an ask that arrives while the idle close is running waits for it and ends with the relay open, and two restarts never run at once', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true, relayIdleMs: 100 });
    const X = J.get('X');
    await until(() => X.inSet(), 'X made its own set');
    let running = 0; let most = 0; let hold: { p: Promise<void>; go(): void } | null = null;
    const real = (X as unknown as { restartLive(): Promise<void> }).restartLive;
    vi.spyOn(X as unknown as { restartLive(): Promise<void> }, 'restartLive').mockImplementation(async function (this: unknown) { running++; most = Math.max(most, running); try { if (hold) await hold.p; return await real.call(this); } finally { running--; } });
    for (let round = 0; round < 4; round++) {
      await X.openRelay(); expect(X.status().relay).toBe('ready');
      let go = (): void => undefined; hold = { p: new Promise<void>((r) => { go = r; }), go: () => go() };
      await until(() => running > 0, 'the idle close started', 30_000);           // it is closing right now (held open by the test)
      const asks = Promise.all([X.openRelay(), X.openRelay()]);                    // two asks land in the middle of it
      hold.go(); hold = null; await asks;
      expect(X.status().relay).toBe('ready');
    }
    expect(most).toBe(1);
  }, 240_000);
});

describe('a set of one over a long time and a failing restart', () => {
  it('keeps no durable frame in memory while it has nobody to deliver to, and every chat still arrives once after pairing', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true });
    const x = J.devs.get('X')!; const X = J.get('X');
    fs.writeFileSync(chatPath(x.claudeDir, IDS[0]), Buffer.concat(exchange(1, IDS[0])));
    await X.chatFeedPoke();
    const outbox = (): number => X.outboxFrames();
    for (let i = 2; i < 40; i++) { fs.appendFileSync(chatPath(x.claudeDir, IDS[0]), Buffer.concat(exchange(i, IDS[0]))); await X.chatFeedPoke(); }
    expect(outbox()).toBeLessThanOrEqual(0);
    await J.boot('Y'); await J.pair('X', 'Y');
    await until(async () => (await summarize(J!.get('Y')))[`claude-code:${IDS[0]}`]?.lines === 39 * 3, 'Y holds every line', 60_000);
    expect(Object.keys(await summarize(J!.get('Y'))).length).toBe(1);
  }, 240_000);

  it('a restart that fails leaves nothing recorded, so the next ask works; a stop during a restart stays a stop', async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true });
    const X = J.get('X'); await until(() => X.inSet(), 'X in its set');
    const priv = X as unknown as { restartLive: () => Promise<void> };
    const orig = priv.restartLive.bind(X);
    priv.restartLive = () => Promise.reject(new Error('the restart failed'));
    await expect(X.openRelay()).rejects.toThrow('the restart failed');
    priv.restartLive = orig;
    await X.openRelay(); expect(X.status().relay).toBe('ready');                    // the failed ask was not remembered
    // a stop that arrives while a restart is waiting to run
    await X.stop(); const connects = J.relay.connects;
    await expect(priv.restartLive()).resolves.toBeUndefined();
    expect(J.relay.connects).toBe(connects); expect(X.status().relay).toBe('stopped');
  }, 120_000);
});
