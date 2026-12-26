// CHAT MILESTONE rig ("a chat written on A is readable on B"): two real jailed backends, the real relay code (locally), the replicator AND the chat feed switched on
// (YOUCODED_MESH_REPLICATOR=1, YOUCODED_MESH_CHAT_FEED=1, test mode only). A Claude Code format chat file is written under process A's own home; B's chat list must show it
// with a title and the host device's name, and B's copy of the lines must be the file's bytes, within 2 seconds. Then B is stopped, the chat grows on A, B starts again
// and catches up to the same bytes.
// GATED like the other rig tests: MESH_RIG=1 npx vitest run tests/mesh-rig/chat-rig.test.ts   (optional MESH_RIG_BUILD=<dir> to reuse a compiled backend,
// MESH_RIG_WORKER=<dir> for a worker checkout that has its dependencies; MESH_RIG_REPORT=<file> receives the measured times).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cc } from '../mesh/support/store/fixtures';
import { buildBackend, planDevice, rigAvailable, sleep, startDevice, startRelay, stopDevice, type Device, type DeviceOptions, type Relay } from './rig';

const avail = rigAvailable();
const enabled = process.env.MESH_RIG === '1';
if (!enabled) console.warn('SKIPPED chat rig test: set MESH_RIG=1 to run it (compiles the backend and starts a local relay; a few minutes).');
else if (!avail.ok) console.warn(`SKIPPED chat rig test: ${avail.why}`);

const until = async (cond: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<number> => {
  const t0 = performance.now();
  for (;;) { if (await cond()) return performance.now() - t0; if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(25); }
};
const status = (d: Device) => d.control!.post<any>('/status');
const SESSION = '5d2b7a10-3c4e-4f6a-8b19-0e7c2d9a4f55';
const CHAT = `claude-code:${SESSION}`;
const report = (m: string): void => { if (process.env.MESH_RIG_REPORT) fs.appendFileSync(process.env.MESH_RIG_REPORT, m + '\n'); };
const exchange = (n: number): Buffer[] => [cc.user(`rig question ${n}`, { sessionId: SESSION }), cc.block(`m${n}a`, 'tool_use', 'tool_use', { sessionId: SESSION }), cc.toolResult(), cc.block(`m${n}b`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];

describe.skipIf(!enabled || !avail.ok)('chat rig: a chat written on A is readable on B', () => {
  let root = ''; let relay: Relay; const devs: Record<string, Device> = {}; const opts: Record<string, DeviceOptions> = {};
  let file = '';
  /** B's list row for the chat, or null. */
  const rowOn = async (d: Device): Promise<any | null> => ((await d.control!.post<any>('/chats')).chats as any[]).find((r) => r.chatId === CHAT) ?? null;
  /** The bytes a device holds of the chat's main version. */
  const bytesOn = async (d: Device): Promise<Buffer> => {
    const row = await rowOn(d); if (!row || row.versions[0].lines === 0) return Buffer.alloc(0);
    const r = await d.control!.post<any>('/chat/lines', { version: row.versions[0].version, from: 0, to: row.versions[0].lines });
    return Buffer.concat((r.lines as string[]).map((b) => Buffer.from(b, 'base64')));
  };
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(process.env.DIAG_ROOT || os.tmpdir(), 'mesh-chat-rig-'));
    const buildDir = process.env.MESH_RIG_BUILD || path.join(root, 'build');
    if (!process.env.MESH_RIG_BUILD) buildBackend(buildDir);
    relay = await startRelay(root);
    for (const n of ['A', 'B']) opts[n] = { mesh: true, relayUrl: relay.url, build: buildDir, extraEnv: { YOUCODED_MESH_REPLICATOR: '1', YOUCODED_MESH_CHAT_FEED: '1', YOUCODED_MESH_FEED_SCAN_MS: '500', YOUCODED_MESH_HEADS_MS: '1500', YOUCODED_MESH_GEN_TAKEOVER_MS: '300' } };
    for (const n of ['A', 'B']) devs[n] = planDevice(root, n, opts[n]);
    await Promise.all(['A', 'B'].map((n) => startDevice(devs[n], opts[n])));
    await devs.A.control!.post('/create-set');
    const { code } = await devs.A.control!.post<any>('/pair/open-relay');
    await devs.B.control!.post('/pair/join-relay', { code });
    await until(async () => !!(await devs.A.control!.post<any>('/pair/prompt')).prompt, 'the host prompt');
    const p = (await devs.A.control!.post<any>('/pair/prompt')).prompt;
    await devs.A.control!.post('/pair/decide', { conn: p.conn, approve: true });
    await until(async () => (await devs.B.control!.post<any>('/pair/join-status')).stage === 'await-agree', 'the new device is asked');
    await devs.B.control!.post('/pair/join-decide', { approve: true }); // its person confirms the number
    await until(async () => (await devs.B.control!.post<any>('/pair/join-status')).done === true, 'B joined');
    await until(async () => (await status(devs.B)).relay === 'ready', 'B on the relay');
    await until(async () => (await status(devs.A)).relay === 'ready', 'A on the relay'); // a device alone connects only for pairing
    // let both finish the roster exchange before the measured part, so the measurement is the chat's path and not the pairing's tail
    await until(async () => (await status(devs.A)).rosterCount >= 3 && (await status(devs.B)).rosterCount >= 3, 'both devices know both devices', 60_000);
    file = path.join(devs.A.home, '.claude', 'projects', '-synthetic-project', `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }, 480_000);
  afterAll(async () => {
    await Promise.all(Object.values(devs).map(stopDevice));
    await relay?.stop();
    if (root && process.env.MESH_RIG_KEEP !== '1') fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('a Claude Code chat file written under A shows on B with title and host, byte for byte, within 2 seconds', async () => {
    const t0 = performance.now();
    fs.writeFileSync(file, Buffer.concat([...exchange(1), ...exchange(2)]));
    const ms = await until(async () => { const r = await rowOn(devs.B); return !!r && r.title !== null && r.hostDeviceName === 'rig-A' && r.versions[0].lines === 10; }, 'B lists the chat with title and host', 30_000);
    const bytes = await bytesOn(devs.B);
    const total = performance.now() - t0;
    report(`chat first appears on B with title+host: ${ms} ms after the write; bytes read back: ${total} ms`);
    expect(bytes.equals(fs.readFileSync(file))).toBe(true);
    const row = await rowOn(devs.B);
    expect(row.title).toContain('rig question 1');
    expect(row.hostDevice).toBe((await status(devs.A)).deviceId);
    expect(total, `took ${total} ms`).toBeLessThan(2000);
    // a growing chat keeps up, too
    const t1 = performance.now(); fs.appendFileSync(file, Buffer.concat(exchange(3)));
    await until(async () => (await rowOn(devs.B))?.versions[0].lines === 15, 'B holds the new exchange', 30_000);
    expect((await bytesOn(devs.B)).equals(fs.readFileSync(file))).toBe(true);
    report(`a new exchange (5 lines) reaches B: ${performance.now() - t1} ms`);
    expect(performance.now() - t1).toBeLessThan(2000);
  }, 120_000);

  it('B stopped while A\'s chat grows, then started again: B catches up to the same bytes', async () => {
    await stopDevice(devs.B);
    for (let n = 4; n <= 8; n++) { fs.appendFileSync(file, Buffer.concat(exchange(n))); await sleep(150); }
    await until(async () => (await rowOn(devs.A))?.versions[0].lines === 40, 'A copied its own file into its store', 30_000);
    const t0 = performance.now();
    await startDevice(devs.B, opts.B);
    await until(async () => (await rowOn(devs.B))?.versions[0].lines === 40, 'B caught up', 90_000);
    const ms = performance.now() - t0;
    report(`B restarted and caught up 25 missed lines: ${ms} ms after start`);
    expect((await bytesOn(devs.B)).equals(fs.readFileSync(file))).toBe(true);
    expect((await rowOn(devs.B)).title).toContain('rig question 1'); // title and host survived the restart
    expect((await rowOn(devs.B)).hostDeviceName).toBe('rig-A');
  }, 240_000);
});
