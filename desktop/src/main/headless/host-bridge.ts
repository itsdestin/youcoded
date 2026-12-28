// host-bridge.ts — the headless backend's line to the app that started it.
//
// Phone-only things (browser, wake lock, notifications, file picker) are asked of the app over a
// local socket, one JSON object per line: {id, method, params} → {id, result} | {id, error}.
// YOUCODED_HOST_SOCKET is "@name" (Linux abstract socket), or "tcp:<port>" on iOS, which has no
// abstract sockets; there the first line sent is the run's host token. Unset (laptop): no host.
import net from 'net';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

let socket: net.Socket | null = null;
let connecting: Promise<net.Socket | null> | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();
const HOST_CALL_TIMEOUT_MS = 60_000;

function socketPath(): string | null {
  const name = process.env.YOUCODED_HOST_SOCKET;
  if (!name) return null;
  // Node addresses a Linux abstract socket with a leading NUL byte.
  return name.startsWith('@') ? `\0${name.slice(1)}` : name;
}

function tcpPort(target: string): number | null {
  const m = /^tcp:(\d{1,5})$/.exec(target);
  return m ? Number(m[1]) : null;
}

// Read once and removed from the environment, like the owner token (headless-main.ts).
const HOST_TOKEN = process.env.YOUCODED_HOST_TOKEN ?? '';
delete process.env.YOUCODED_HOST_TOKEN;

/** The phone OS, or null on a computer. Android's Node reports "linux", so process.platform is
 *  not enough; YOUCODED_HOST_OS lets a laptop test imitate a phone. */
export function hostOs(): 'android' | 'ios' | null {
  const said = process.env.YOUCODED_HOST_OS;
  // WHY (Mesh): the Linux super-host runs this same headless backend with a port set, and is a computer, not a phone (headless/host-os.ts).
  if (process.env.YOUCODED_HEADLESS_PLATFORM === 'linux') return null;
  if (said === 'ios' || said === 'android') return said;
  if ((process.platform as string) === 'ios') return 'ios';
  return hasHost() || process.env.YOUCODED_HEADLESS_PORT ? 'android' : null;
}

/** Can this device start other programs? iOS forbids it; every feature that needs one asks this
 *  ONE question. The page sees it as `capabilities.programs`. */
export function canRunPrograms(): boolean {
  return process.env.YOUCODED_HOST_OS !== 'ios' && (process.platform as string) !== 'ios';
}

/** Can this device send and hear multicast (the home-wifi announcements)? iOS allows it only with a permission Apple
 *  grants on request, which the app does not ask for (Apple TN3179). Devices there still connect by told addresses. */
export function canMulticast(): boolean {
  return process.env.YOUCODED_HOST_OS !== 'ios' && (process.platform as string) !== 'ios';
}

function connect(): Promise<net.Socket | null> {
  if (socket) return Promise.resolve(socket);
  if (connecting) return connecting;
  const target = socketPath();
  if (!target) return Promise.resolve(null);
  connecting = new Promise((resolve) => {
    const port = tcpPort(target);
    const s = port !== null ? net.createConnection({ host: '127.0.0.1', port }) : net.createConnection(target);
    let buf = '';
    s.setEncoding('utf8');
    s.on('connect', () => {
      if (port !== null) s.write(JSON.stringify({ hello: HOST_TOKEN }) + '\n');
      socket = s; connecting = null; resolve(s);
    });
    s.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: string; event?: string; params?: unknown };
          if (msg.event) { for (const l of eventListeners) l(msg.event, msg.params); continue; }
          const p = msg.id != null ? pending.get(msg.id) : undefined;
          if (!p) continue;
          pending.delete(msg.id!);
          if (msg.error) p.reject(new Error(msg.error)); else p.resolve(msg.result);
        } catch { /* a malformed line from the host is dropped, never fatal */ }
      }
    });
    const fail = () => {
      socket = null; connecting = null;
      for (const p of pending.values()) p.reject(new Error('The app stopped answering.'));
      pending.clear();
      resolve(null);
      // iOS can cut the line while suspended; listeners must reconnect to hear "back on screen".
      if (eventListeners.size > 0) { const t = setTimeout(() => { void connect(); }, 1000); t.unref?.(); }
    };
    s.on('error', fail);
    s.on('close', fail);
  });
  return connecting;
}

/** True when an app is on the other end (a phone), false when run bare (a laptop test). */
export function hasHost(): boolean {
  return socketPath() !== null;
}

/** Ask the host app to do something only it can. Rejects when the host refuses or is gone.
 *  Some calls are long (iPhone Python runs a whole program first), hence `timeoutMs`. */
export async function hostCall<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = HOST_CALL_TIMEOUT_MS): Promise<T> {
  const s = await connect();
  if (!s) throw new Error(`No host app to handle ${method}.`);
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`The app did not answer ${method}.`)); }, timeoutMs);
    timer.unref?.();
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v as T); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    s.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

/** After an iOS pause the socket can look open and carry nothing (see pause-watch.ts). Ping:
 *  any answer, even a refusal, counts; silence drops and reconnects. */
export async function refreshHostLine(timeoutMs = 3000): Promise<'no-app' | 'answering' | 'reconnecting'> {
  if (!hasHost()) return 'no-app';
  const s = socket;
  if (!s) { void connect(); return 'reconnecting'; }
  const id = nextId++;
  const answered = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve(false); }, timeoutMs);
    timer.unref?.();
    pending.set(id, {
      resolve: () => { clearTimeout(timer); resolve(true); },
      // `fail` rejects with exactly this text when the socket died; any other rejection is the app answering.
      reject: (e) => { clearTimeout(timer); resolve(e.message !== 'The app stopped answering.'); },
    });
    try { s.write(JSON.stringify({ id, method: 'ping', params: {} }) + '\n'); } catch { /* benign: no answer will come and the timer above settles it */ }
  });
  if (answered) return 'answering';
  s.destroy();
  if (socket === s) { socket = null; void connect(); }
  return 'reconnecting';
}

/** Fire-and-forget form. */
export function hostNotify(method: string, params: Record<string, unknown> = {}): void {
  if (!hasHost()) return;
  void hostCall(method, params).catch((e) => console.warn(`[host-bridge] ${method} failed:`, e instanceof Error ? e.message : e));
}

/** After a web sign-in the phone stays on the browser; bring the app back. */
export function returnToApp(): void {
  hostNotify('bringToFront');
}

const eventListeners = new Set<(event: string, params: unknown) => void>();
/** Events the host pushes on its own (network changed, app backgrounded). */
export function onHostEvent(listener: (event: string, params: unknown) => void): () => void {
  eventListeners.add(listener);
  if (hasHost()) void connect();
  return () => { eventListeners.delete(listener); };
}
