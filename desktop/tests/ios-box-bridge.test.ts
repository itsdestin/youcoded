// The iPhone's bridge to "the box" (ios/runtime/box/bridge.ts) when iOS cuts the page's connections.
// WHY (Destin's iPhone, build 23): every Claude Code chat ended the moment the app was left, because a cut connection
// was taken as the box ending. The box is only paused; these pin that a cut is waited out and nothing is done twice.
// A stand-in page (plain WebSocket clients) plays the box's side; the real box is checked by ios/runtime/box/desk/rig.mjs.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

// WHY loaded by a path held in a variable, with the few types it needs written here: the file lives outside desktop/,
// and the type check of tests/ cannot find its `ws` package from there (the iPhone build bundles it with esbuild).
interface BoxBridge {
  port: number; token: string; ready: Promise<unknown>;
  isUp(): boolean;
  exec(file: string, args: string[]): Promise<{ stdout: string }>;
  close(): void;
  cutPageConnections(alsoThreads?: boolean): void;
}
const BRIDGE = path.resolve(__dirname, '../../ios/runtime/box/bridge.ts');
const loadBridge = async () => (await import(/* @vite-ignore */ BRIDGE)) as { startBoxBridge: (o: { home: string; awayMs?: number }) => Promise<BoxBridge> };

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (test: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await wait(10); } return false; };
const opened = (ws: WebSocket) => new Promise<WebSocket>((ok, no) => { ws.once('open', () => ok(ws)); ws.once('error', no); });

let bridge: BoxBridge | null = null; let home = '';
const start = async (awayMs?: number) => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'box-bridge-'));
  bridge = await (await loadBridge()).startBoxBridge({ home, awayMs });
  return bridge;
};
afterEach(() => { bridge?.close(); bridge = null; if (home) fs.rmSync(home, { recursive: true, force: true }); });

/** The page's control line: answers every `exec` with the file name it was asked to run. */
async function page(b: BoxBridge, back = false) {
  const asked: any[] = [];
  const ws = await opened(new WebSocket(`ws://127.0.0.1:${b.port}/ctl?token=${b.token}`));
  ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); asked.push(m); if (m.op === 'exec') ws.send(JSON.stringify({ id: m.id, code: 0, stdout: m.file, stderr: '' })); });
  ws.send(JSON.stringify(back ? { back: true } : { ready: true, claude: '1.0.0' }));
  return { ws, asked };
}

/** One request on the shared folder's wire (page/box-fs.mjs): 4 bytes head length, JSON head, then data. */
const fsAsk = (ws: WebSocket, head: Record<string, unknown>, data?: Buffer) => {
  const h = Buffer.from(JSON.stringify(head)); const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
  ws.send(Buffer.concat(data ? [len, h, data] : [len, h]));
};
const fsAnswers = (ws: WebSocket) => {
  const got: any[] = [];
  ws.on('message', (raw: Buffer) => { const n = raw.readUInt32BE(0); got.push(JSON.parse(raw.subarray(4, 4 + n).toString())); });
  return got;
};

describe('the box bridge when the page\'s connections are cut (leaving the app)', () => {
  it('a request made while the control line is cut waits and runs when the page dials back', async () => {
    const b = await start();
    const first = await page(b);
    await b.ready;
    expect((await b.exec('one', [])).stdout).toBe('one');
    b.cutPageConnections();
    await until(() => first.ws.readyState === WebSocket.CLOSED);
    expect(b.isUp()).toBe(true);
    const held = b.exec('two', []);
    await wait(50);
    await page(b, true);
    expect((await held).stdout).toBe('two');
  });

  it('a page that never dials back is taken as gone: waiting requests fail and the box is no longer up', async () => {
    const b = await start(150);
    await page(b);
    await b.ready;
    b.cutPageConnections();
    // WHY no sleep here (test-waits.test.ts): the request waits for the away page either way, and `await held` below is the real
    // signal that it was refused once the page stays away past the limit.
    const held = b.exec('never', []).then(() => 'ran', (e: Error) => e.message);
    expect(await held).toBe('the box closed');
    expect(b.isUp()).toBe(false);
    await expect(b.exec('after', [])).rejects.toThrow('the box is not running');
  });

  it('a session keeps its thread\'s end through a cut, and each side gets what the other sent meanwhile', async () => {
    const b = await start();
    const p = await page(b);
    await b.ready;
    const host = await opened(new WebSocket(`ws://127.0.0.1:${b.port}/pty-host?token=${b.token}&id=s1`));
    const hostGot: string[] = []; host.on('message', (d) => hostGot.push(d.toString()));
    host.send('spawn');
    await until(() => p.asked.some((m) => m.op === 'pty' && m.id === 's1'));
    const box = await opened(new WebSocket(`ws://127.0.0.1:${b.port}/pty-box?token=${b.token}&id=s1`));
    const boxGot: string[] = []; box.on('message', (d) => boxGot.push(d.toString()));
    await until(() => boxGot.includes('spawn'));
    b.cutPageConnections();
    await until(() => box.readyState === WebSocket.CLOSED);
    host.send('typed while cut');
    // settle: a wrongly closed thread end would close within a few ticks
    await wait(50);
    expect(host.readyState).toBe(WebSocket.OPEN);
    // Listening before it opens: what waited for this end is sent the moment it connects.
    const box2 = new WebSocket(`ws://127.0.0.1:${b.port}/pty-box?token=${b.token}&id=s1&again=1`);
    const box2Got: string[] = []; box2.on('message', (d) => box2Got.push(d.toString()));
    await opened(box2);
    box2.send('printed after');
    expect(await until(() => box2Got.includes('typed while cut') && hostGot.includes('printed after'))).toBe(true);
    // The session ending while the page is away: dialling its end again is refused with "hang the program up".
    host.close();
    await wait(50);
    const late = new WebSocket(`ws://127.0.0.1:${b.port}/pty-box?token=${b.token}&id=s1&again=1`);
    const code = await new Promise<number>((ok) => late.on('close', (c) => ok(c)));
    expect(code).toBe(4001);
  });

  it('the shared folder keeps open files through a cut and does not do a repeated request twice', async () => {
    const b = await start();
    await page(b);
    await b.ready;
    const url = `ws://127.0.0.1:${b.port}/fs?token=${b.token}&m=mount1`;
    const a = await opened(new WebSocket(url)); const got = fsAnswers(a);
    fsAsk(a, { id: 1, op: 'create', path: '/held.txt', mode: 0o644 });
    await until(() => got.length === 1);
    const h = got[0].ok as number;
    fsAsk(a, { id: 2, op: 'write', h, offset: 0 }, Buffer.from('before\n'));
    await until(() => got.length === 2);
    b.cutPageConnections();
    await until(() => a.readyState === WebSocket.CLOSED);
    const c = await opened(new WebSocket(url)); const got2 = fsAnswers(c);
    // Sent again after the cut, as the page does with anything unanswered: the same answer, not "already exists".
    fsAsk(c, { id: 1, op: 'create', path: '/held.txt', mode: 0o644 });
    fsAsk(c, { id: 3, op: 'write', h, offset: 7 }, Buffer.from('after\n'));
    await until(() => got2.length === 2);
    expect(got2.find((m) => m.id === 1)).toEqual({ id: 1, ok: h });
    expect(got2.find((m) => m.id === 3)?.err).toBeUndefined();
    expect(fs.readFileSync(path.join(home, 'held.txt'), 'utf8')).toBe('before\nafter\n');
  });
});
