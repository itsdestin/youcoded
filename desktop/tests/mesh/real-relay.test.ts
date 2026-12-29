// The app's own service, link and relay client against the Worker's own relay code, in the Workers runtime on this computer (miniflare, no network):
// pair, send, receive, the 90-day erase, pair again. Needs the Worker repo with its modules installed (beside youcoded, or MESH_WORKER_DIR); skipped otherwise.
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import type { MeshService } from '../../src/main/mesh/service';
import { serviceWorld } from './service-world';

const workerDir = process.env.MESH_WORKER_DIR ?? path.join(__dirname, '..', '..', '..', '..', 'wecoded-marketplace', 'worker');
const have = fs.existsSync(path.join(workerDir, 'node_modules', 'miniflare'));
const why = `THE APP-AGAINST-REAL-RELAY TEST DID NOT RUN: no Worker repo with node_modules at ${workerDir} (set MESH_WORKER_DIR to wecoded-marketplace/worker)`;
if (!have) { process.stderr.write(`\n*** ${why} ***\n\n`); it.skip(why, () => undefined); }

/** The Worker's mesh routes and room object, plus one test-only door that lets 91 days pass for a room. */
const ENTRY = `
import { handleMeshRelayRequest, handleMeshMeetRequest } from './mesh/routes';
import { MeshRelayRoom } from './mesh/relay-room';
export class Room extends MeshRelayRoom {
  async fetch(req) {
    if (new URL(req.url).pathname !== '/test/idle') return super.fetch(req);
    this.now = () => Date.now() + 91 * 86400000;
    await this.alarm();
    this.now = () => Date.now();
    return new Response('ok');
  }
}
export default { async fetch(req, env) {
  const ok = { limit: async () => ({ success: true }) };
  const u = new URL(req.url);
  if (u.pathname.startsWith('/test/idle/')) return env.MESH_RELAY.get(env.MESH_RELAY.idFromName(u.pathname.slice(11))).fetch('https://x/test/idle');
  const e = { ...env, MESH_RATE_LIMITER: ok, MESH_CREATE_LIMITER: ok };
  return (await handleMeshRelayRequest(req, e)) ?? (await handleMeshMeetRequest(req, e)) ?? new Response('no', { status: 404 });
} };
`;

/** Each statement of a migration file (a trigger's body keeps its own semicolons). */
function statements(sql: string): string[] {
  const out: string[] = []; let cur = '';
  for (const line of sql.split(/\r?\n/).map((l) => l.replace(/--.*$/, '').trim()).filter(Boolean)) {
    cur += `${line} `;
    if (line.endsWith(';') && (!/CREATE TRIGGER/.test(cur) || line === 'END;')) { out.push(cur); cur = ''; }
  }
  return out;
}

describe.skipIf(!have)('mesh: the real app against the real relay', () => {
  let mf: any; let url = ''; let db: any;
  let W: ReturnType<typeof serviceWorld>;
  beforeAll(async () => {
    const need = createRequire(path.join(workerDir, 'package.json'));
    const toml = fs.readFileSync(path.join(workerDir, 'wrangler.toml'), 'utf8');
    const built = await need('esbuild').build({ stdin: { contents: ENTRY, resolveDir: path.join(workerDir, 'src') }, bundle: true, format: 'esm', write: false, external: ['cloudflare:*', 'node:*'] });
    const { Miniflare, convertV4MiniflareOptions } = need('miniflare');
    mf = new Miniflare(convertV4MiniflareOptions({
      modules: true, script: built.outputFiles[0].text, host: '127.0.0.1', port: 0,
      compatibilityDate: /compatibility_date\s*=\s*"([^"]+)"/.exec(toml)![1],
      durableObjects: { MESH_RELAY: { className: 'Room', useSQLite: true } }, d1Databases: ['DB'],
      bindings: { MESH_RELAY_ENABLED: '1', MESH_RELAY_MODE: 'open', MESH_CHALLENGE_SECRET: 'test-only-mesh-challenge-secret' },
    }));
    url = `ws://${(await mf.ready).host}`;
    db = await mf.getD1Database('DB');
    const dir = path.join(workerDir, 'migrations');
    for (const f of fs.readdirSync(dir).filter((n) => /_mesh_/.test(n)).sort()) for (const s of statements(fs.readFileSync(path.join(dir, f), 'utf8'))) await db.prepare(s).run();
  }, 60_000);
  // WHY after each test too: the shared clean-up removes the folders right after a test, and Windows refuses while a device still holds its store open
  afterEach(async () => { await W?.stopAll(); });
  afterAll(async () => { await mf?.dispose(); });

  const until = <T>(f: () => T | Promise<T>): Promise<T> => vi.waitFor(async () => { const v = await f(); expect(v).toBeTruthy(); return v; }, { timeout: 30_000, interval: 50 });
  const rooms = async (table: string): Promise<string[]> => (await db.prepare(`SELECT room FROM ${table}`).all()).results.map((r: { room: string }) => r.room);

  /** "Add a device" on one screen, the code typed on the other, and both people confirm the number. */
  async function pairOnScreens(host: MeshService, joiner: MeshService): Promise<void> {
    const h = new MeshDevicesUi(host); const j = new MeshDevicesUi(joiner);
    expect(await h.addOpen()).toEqual({ ok: true });
    const code = (await h.state()).hosting!.code;
    expect(await j.join(code)).toEqual({ ok: true });
    const asked = (await until(() => host.pairingPrompt()))!;
    expect(await h.addDecide(true, { id: asked.conn, number: asked.sas })).toEqual({ ok: true });
    const q = (await until(() => joiner.joinPrompt()))!;
    expect(j.joinDecide(true, q.sas ?? '')).toEqual({ ok: true });
    await until(() => joiner.inSet() && host.status().activeDevices.length === 2 && joiner.status().relay === 'ready');
  }

  it('pairs, delivers, is erased after 90 idle days, says "pair again", and pairs again', async () => {
    W = serviceWorld(['A', 'B'], { real: true });
    const boot = (n: string) => W.boot(n, { carrier: undefined, relayUrl: url });
    let A = await boot('A'); let B = await boot('B');
    await A.svc.createSet();
    await pairOnScreens(A.svc, B.svc);
    await A.svc.sendNote('hello');
    await until(() => B.svc.inbox.some((m) => m.text === 'hello'));
    const [first] = await rooms('mesh_rooms');

    await W.stopAll();
    await new Promise((r) => setTimeout(r, 500));   // the relay sees both sockets go
    await mf.dispatchFetch(`http://relay/test/idle/${first}`);
    expect(await rooms('mesh_rooms')).toEqual([]);
    expect(await rooms('mesh_erased')).toEqual([first]);

    A = await boot('A'); B = await boot('B');
    for (const d of [A, B]) {
      await until(() => d.svc.status().relay === 'erased');
      expect((await new MeshDevicesUi(d.svc).state()).pairAgain).toBe('away');
    }
    await pairOnScreens(B.svc, A.svc);
    await B.svc.sendNote('again');
    await until(() => A.svc.inbox.some((m) => m.text === 'again'));
    const now = await rooms('mesh_rooms');
    expect(now).toHaveLength(1);
    expect(now[0]).not.toBe(first);
  }, 120_000);
});
