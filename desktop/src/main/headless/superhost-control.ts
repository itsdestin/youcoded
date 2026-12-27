// The super-host's small local control surface: a Unix socket in the owner's own folder, so `youcoded-superhost pair` (run in a terminal, over SSH on a Pi)
// can talk to the running windowless backend. It exists only for PAIRING without a screen (design 5.10: "pairing without a screen").
//
// SAFETY: a Unix socket is reachable only through the file system: the folder is made 0700 and the socket 0600, so only this user (and root) can connect; there is no
// network port and no token to leak. It answers exactly seven things and nothing else: `claude` (could a Claude chat run here), `status` (is this device in a set), `join <code>` (type the code a screen
// device shows), `join-status` (the matching number to compare, and whether it finished), `join-confirm` (the number matched, or not), `make-super-host` (turn the role on for THIS box, the same as its button), `stop-super-host` (give it up, the same as "Stop being super-host") and `quit`. It cannot remove devices, send, read chats or add a device to any list: the
// approval ("Add this device?" with the same matching number) is made on the device that has a screen. One JSON object per line, request lines capped.
// NOTHING HERE LOGS a code, a number or a reply body.
import fs from 'fs';
import net from 'net';
import path from 'path';
import { moveHost } from '../mesh/move-bridge';
import type { MeshService } from '../mesh/service';

/** What pairing needs from a device; the in-process service and the socket client both provide it (superhost-pair.ts). */
export interface PairTarget {
  /** `alone`: in a set, but a set of only this device (what a fresh box starts as). Pairing joins it to another device's set. */
  status(): Promise<{ /** Other devices' projects this super-host cannot copy right now. */ waiting?: Array<{ name: string; reason: string }>; /** The set's statement names THIS device (false after `stop`, even once it runs again). */ holds?: boolean; inSet: boolean; alone: boolean; keeper: boolean; canPair?: boolean; /** The OTHER device that is the super-host, by name (null = none). */ holder?: string | null; /** Connected to the other devices right now. */ online?: boolean; deviceId: string }>;
  /** Could a Claude chat run on this device? `refusal` is the same answer a chat move to this device gets (null = yes, or not known). */
  claude(): Promise<{ refusal: string | null }>;
  join(code: string): Promise<{ ok: boolean; error?: string }>;
  joinStatus(): Promise<{ stage: string; sas?: string; hostName?: string; done: boolean; failed?: string }>;
  joinDecide(yes: boolean): Promise<void>;
  /** Turn the super-host role on for this device (the same call as the button on the Devices screen). */
  makeSuperHost(): Promise<{ ok: boolean; reason?: string }>;
  /** Give the role up for this device, so the set has no super-host. */
  stopSuperHost(): Promise<{ ok: boolean }>;
  /** Ask the running super-host to shut down cleanly. */
  quit(): Promise<{ ok: boolean }>;
}

const MAX_LINE = 4096;

/** Run one command against a service (the server's whole behaviour; also what the tests call directly). */
export function serviceTarget(svc: MeshService, onQuit: () => void = () => undefined): PairTarget {
  // The rule `youcoded-superhost pair` applies before it asks, held here too: only a device that is alone joins another set.
  const taken = (): boolean => svc.status().inSet && !svc.isSetOfOne();
  return {
    status: async () => { const s = svc.status(); return { waiting: svc.superHostWaitingProjects(), holds: svc.superHostId() === s.deviceId, inSet: s.inSet, alone: s.inSet && svc.isSetOfOne(), keeper: s.keeper, canPair: svc.hasRelayServer(), holder: svc.superHostElsewhere(), online: s.relay === 'ready', deviceId: s.deviceId }; },
    // WHY the move's own question: setup must not invent a second idea of "signed in"
    claude: async () => ({ refusal: (await moveHost()?.signInRefusal?.('claude-code')) ?? null }),
    join: async (code) => {
      if (taken()) return { ok: false, error: 'already-in-a-set' };
      try { await svc.joinWithCode(code); return { ok: true }; }
      // a fixed phrase per cause, never the thrown text (a wrong code must not be echoed back anywhere)
      catch (e) { return { ok: false, error: e instanceof Error && /invalid-code/.test(e.message) ? 'invalid-code' : e instanceof Error && /already in a set/.test(e.message) ? 'already-in-a-set' : 'could-not-join' }; }
    },
    joinStatus: async () => svc.joinStatus(),
    joinDecide: async (yes) => { svc.joinDecide(yes && !taken()); },
    makeSuperHost: async () => { const r = await svc.makeSuperHost(); return r.ok ? { ok: true } : { ok: false, reason: r.reason }; },
    stopSuperHost: async () => ({ ok: (await svc.stopSuperHost()).ok }),
    // WHY a short delay: the answer reaches the terminal before the process starts closing the socket it is answering on
    quit: async () => { setTimeout(onQuit, 100).unref(); return { ok: true }; },
  };
}

const CALL_MS = 30_000;
const STATUS_MS = 3_000;

export async function startControlSocket(svc: MeshService, sockPath: string, onQuit?: () => void): Promise<{ close(): Promise<void> }> {
  const dir = path.dirname(sockPath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dir, 0o700);
  // a socket left by a killed run is removed; anything else at that path is NOT ours to delete
  const st = await fs.promises.lstat(sockPath).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; /* nothing there: the normal first start */ throw e; });
  if (st) {
    if (!st.isSocket()) throw new Error('control-path-not-a-socket');
    // WHY asked first (review): unlinking a socket that another running super-host still answers on would silently take its control line away. Only a socket nobody answers on is left over from a killed run.
    if (await somethingAnswers(sockPath)) throw new Error('control-socket-in-use');
    await fs.promises.unlink(sockPath);
  }
  const target = serviceTarget(svc, onQuit);
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf.length > MAX_LINE && !buf.includes('\n')) { c.destroy(); return; }
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.length > MAX_LINE) { c.destroy(); return; } // WHY per line too: the check above lets any length through once the chunk holds a line break
        void answer(target, line).then((r) => c.write(JSON.stringify(r) + '\n'));
      }
    });
    c.on('error', () => c.destroy()); // benign: a client that vanished mid-line
  });
  const oldMask = process.umask(0o177); // the socket file is created 0600 from its first moment
  try { await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(sockPath, res); }); }
  finally { process.umask(oldMask); }
  return { close: () => new Promise<void>((r) => server.close(() => { fs.promises.unlink(sockPath).catch(() => undefined /* benign: already gone */).finally(r); })) };
}

/** Does a program accept a connection at this socket path right now? A refusal, a missing file or a silence of 2 seconds all count as "no" for a stale file, EXCEPT that a socket which accepts is yes. */
function somethingAnswers(sockPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(sockPath);
    const done = (yes: boolean): void => { clearTimeout(t); c.destroy(); resolve(yes); };
    const t = setTimeout(() => done(false), 2_000);
    c.once('connect', () => done(true));
    c.once('error', () => done(false)); // benign: refused or gone means nobody is listening
  });
}

async function answer(t: PairTarget, line: string): Promise<Record<string, unknown>> {
  let q: { cmd?: unknown; code?: unknown; yes?: unknown };
  try { q = JSON.parse(line) as typeof q; } catch { return { ok: false, error: 'bad-request' }; }
  if (q.cmd === 'status') return { ok: true, ...(await t.status()) };
  if (q.cmd === 'join') return typeof q.code === 'string' && q.code.length <= 64 ? { ...(await t.join(q.code)) } : { ok: false, error: 'bad-request' };
  if (q.cmd === 'join-status') return { ok: true, ...(await t.joinStatus()) };
  if (q.cmd === 'join-confirm') { await t.joinDecide(q.yes === true); return { ok: true }; }
  if (q.cmd === 'make-super-host') return { ...(await t.makeSuperHost()) };
  if (q.cmd === 'stop-super-host') return { ...(await t.stopSuperHost()) };
  if (q.cmd === 'claude') return { ok: true, ...(await t.claude()) };
  if (q.cmd === 'quit') return { ...(await t.quit()) };
  return { ok: false, error: 'unknown-command' };
}

/** The same three calls, over the socket (what `youcoded-superhost pair` uses against a running backend). */
export function socketTarget(sockPath: string): PairTarget {
  // WHY a time limit on every call (review): a socket that accepts and never answers must not hang setup or status; a status look is quick, the others get longer
  const call = (req: object, ms = CALL_MS): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const c = net.connect(sockPath);
    const timer = setTimeout(() => { c.destroy(); reject(new Error('superhost-not-responding')); }, ms); timer.unref?.();
    c.on('close', () => clearTimeout(timer));
    let buf = '';
    c.on('connect', () => c.write(JSON.stringify(req) + '\n'));
    c.on('data', (d) => { buf += d.toString('utf8'); const i = buf.indexOf('\n'); if (i >= 0) { c.end(); try { resolve(JSON.parse(buf.slice(0, i)) as Record<string, unknown>); } catch (e) { reject(e); } } });
    c.on('error', () => reject(new Error('superhost-not-running')));
  });
  return {
    status: async () => (await call({ cmd: 'status' }, STATUS_MS)) as unknown as Awaited<ReturnType<PairTarget['status']>>,
    join: async (code) => (await call({ cmd: 'join', code })) as unknown as Awaited<ReturnType<PairTarget['join']>>,
    joinStatus: async () => (await call({ cmd: 'join-status' })) as unknown as Awaited<ReturnType<PairTarget['joinStatus']>>,
    joinDecide: async (yes) => { await call({ cmd: 'join-confirm', yes }); },
    makeSuperHost: async () => (await call({ cmd: 'make-super-host' })) as unknown as Awaited<ReturnType<PairTarget['makeSuperHost']>>,
    stopSuperHost: async () => (await call({ cmd: 'stop-super-host' })) as unknown as Awaited<ReturnType<PairTarget['stopSuperHost']>>,
    claude: async () => (await call({ cmd: 'claude' })) as unknown as Awaited<ReturnType<PairTarget['claude']>>,
    quit: async () => (await call({ cmd: 'quit' })) as unknown as Awaited<ReturnType<PairTarget['quit']>>,
  };
}
