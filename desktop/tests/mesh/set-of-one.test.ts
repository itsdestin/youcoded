// A set of one (design 4.3 A, step 1): a device with the Mesh on that is paired with nothing works as its own set (its chats are in the store, listed, hosted by itself), so pairing later is an
// ordinary join and every chat is listed exactly once on both devices.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
