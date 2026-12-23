// The listener a sign-in waits on (ChatGPT and OpenRouter). Also bound on ::1, since "localhost" may resolve there.
// iOS can take away a suspended app's listening sockets while they look open, so `revive()` knocks on our own
// door and reopens the same port if nobody answers.
import http from 'node:http';
import net from 'node:net';

export type LoopbackHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

export interface LoopbackListener {
  close(cb?: (err?: Error) => void): unknown;
  closeAllConnections(): void;
  address(): { port: number } | string | null;
  /** True when the listener had stopped answering and was reopened. */
  revive(): Promise<boolean>;
}

type Log = (message: string, reason: string) => void;

/** Listeners that are open right now, so the phone can check all of them without knowing who owns them. */
const open = new Set<LoopbackListener>();

function bind(port: number, host: string, make: () => net.Server, log: Log): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = make();
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      // An unhandled post-bind 'error' would take the backend down.
      server.on('error', (err) => log('sign-in listener error', err instanceof Error ? err.message : String(err)));
      resolve(server);
    });
  });
}

function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => { probe.destroy(); resolve(ok); };
    probe.setTimeout(1500, () => done(false));
    probe.once('connect', () => done(true));
    probe.once('error', () => done(false));
  });
}

/** Listen on the IPv4 loopback (`port` 0 = any free one) and, when possible, on the IPv6 loopback at the same port.
 *  Rejects with the IPv4 bind error (`code: 'EADDRINUSE'` when the port is taken). */
export function listenLoopback(port: number, handler: LoopbackHandler, log: Log = () => {}): Promise<LoopbackListener> {
  return listenWith(port, () => http.createServer(handler), log);
}

/** The same listener for raw connections, passed on as they are (the iPhone's Claude Code sign-in, ios/runtime/box). */
export function listenLoopbackSockets(port: number, onSocket: (socket: net.Socket) => void, log: Log = () => {}): Promise<LoopbackListener> {
  return listenWith(port, () => {
    // A raw server cannot drop its connections and `close` waits for them: one stale
    // connection would stop `revive`, so track them.
    const live = new Set<net.Socket>();
    const server = net.createServer((socket) => { live.add(socket); socket.once('close', () => live.delete(socket)); onSocket(socket); });
    return Object.assign(server, { closeAllConnections: () => { for (const s of live) s.destroy(); } });
  }, log);
}

const dropConnections = (s: net.Server) => (s as Partial<http.Server>).closeAllConnections?.();

async function listenWith(port: number, make: () => net.Server, log: Log): Promise<LoopbackListener> {
  let servers: net.Server[] = [];
  let closed = false;
  const openBoth = async (p: number): Promise<number> => {
    const v4 = await bind(p, '127.0.0.1', make, log);
    const address = v4.address();
    const bound = typeof address === 'object' && address ? address.port : p;
    servers = [v4];
    // benign: IPv6 off or the port taken leaves the IPv4 listener, which is open
    try { servers.push(await bind(bound, '::1', make, log)); } catch { /* IPv4 alone still works */ }
    return bound;
  };
  const boundPort = await openBoth(port);
  const closeAll = (cb?: (err?: Error) => void) => {
    const old = servers; servers = [];
    let left = old.length;
    if (!left) { cb?.(); return; }
    for (const s of old) { try { s.close(() => { if (--left === 0) cb?.(); }); } catch { if (--left === 0) cb?.(); } }
  };
  const listener: LoopbackListener = {
    close(cb) { closed = true; open.delete(listener); closeAll(cb); },
    closeAllConnections() { for (const s of servers) dropConnections(s); },
    address: () => ({ port: boundPort }),
    async revive() {
      if (closed || await answers(boundPort)) return false;
      log('sign-in listener stopped answering (the app was suspended); reopening it', `port ${boundPort}`);
      for (const s of servers) dropConnections(s);
      await new Promise<void>((resolve) => closeAll(() => resolve()));
      if (closed) return false;
      await openBoth(boundPort);
      return true;
    },
  };
  open.add(listener);
  return listener;
}

/** Check every sign-in listener that is open and reopen the ones that stopped answering. Called when the phone app
 *  comes back on screen. Never throws: a sign-in that cannot be saved times out with its own message. */
export async function reviveSignInListeners(): Promise<void> {
  await Promise.all([...open].map((l) => l.revive().catch(() => false))); // benign: a listener that cannot be reopened leaves its sign-in to time out with its own message
}
