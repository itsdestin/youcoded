// Shared setup for remote-file-download.test.ts: real folders and files under os.tmpdir(), a real
// HTTP server in front of the real download route handler, and a fake "phone" socket for the WS host.
// The caller must vi.mock('electron') (hoisted per test file) before importing this.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { RemoteDownloads } from '../../src/main/remote-download';
import { RemoteServer } from '../../src/main/remote-server';
import { INDEX_SCHEMA_VERSION, SIDECAR_SCHEMA_VERSION } from '../../src/shared/artifacts/types';

// Windows CI cannot always create symlinks and has no mkfifo; those cases skip there.
export const canSymlink = (() => {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dl-symlink-probe-'));
  try {
    fs.writeFileSync(path.join(probeDir, 'target'), 'x');
    fs.symlinkSync('target', path.join(probeDir, 'link'), 'file');
    return true;
  } catch { return false; }
  finally { try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch { /* best effort */ } }
})();
export const posix = process.platform !== 'win32';
// WHY two spellings: NTFS forbids `"` and control characters in a file name.
export const ODD_NAME = posix ? 'odd"; \r\nname 🎉.txt' : 'odd; name 🎉.txt';
export const phone = { deviceId: 'phone-1', socketId: 'sock-1' };
export const BIG_BYTES = 60 * 1024 * 1024;

export const closeServer = (srv: http.Server) => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); });

export function serveWith(dl: RemoteDownloads): Promise<{ server: http.Server; origin: string }> {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (dl.handleHttpRequest(req, res)) return;
      // What the real host does for everything else: the app's index page.
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>YouCoded</title>');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, origin: `http://127.0.0.1:${(srv.address() as { port: number }).port}` }));
  });
}

/** An http.get left UNREAD so the stream stays live on the host. */
export function openStream(url: string): Promise<{ res: http.IncomingMessage; req: http.ClientRequest }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => resolve({ res, req }));
    req.on('error', reject);
  });
}

/** A project sidecar listing the given artifacts (internal ones by relative path, external by absolute). */
export function writeSidecar(dir: string, artifacts: Array<{ id: string; path: string; kind?: 'internal' | 'external'; absolutePath?: string | null }>): void {
  fs.mkdirSync(path.join(dir, '.youcoded'), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, '.youcoded', 'artifacts.json'), JSON.stringify({
    $schema: SIDECAR_SCHEMA_VERSION, projectId: 'p', name: 'p', createdAt: now, updatedAt: now,
    artifacts: artifacts.map((a) => ({
      kind: 'internal', absolutePath: null, lastModified: now, status: 'active',
      versions: [{ id: 'v1', kind: 'create', at: now, sessionId: 's1' }], comments: [], tags: [], ...a,
    })),
    manualExcludes: [], manualIncludes: [],
  }));
}

export async function createRig() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dl-root-')));
  const stray = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dl-stray-')));
  const secretDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dl-secret-')));
  fs.writeFileSync(path.join(root, 'notes.md'), 'x'.repeat(5000));
  fs.writeFileSync(path.join(root, 'page.html'), '<script>alert(1)</script>');
  fs.writeFileSync(path.join(root, ODD_NAME), 'odd name');
  const big = fs.openSync(path.join(root, 'big.bin'), 'w');   // sparse 60 MB
  fs.writeSync(big, 'BEGIN');
  fs.ftruncateSync(big, BIG_BYTES);
  fs.closeSync(big);
  fs.mkdirSync(path.join(secretDir, '.ssh'));
  fs.writeFileSync(path.join(secretDir, '.ssh', 'id_rsa'), 'PRIVATE');
  // A folder the host does NOT know, holding one tracked artifact and one unlisted file.
  fs.mkdirSync(path.join(stray, 'notes'));
  fs.writeFileSync(path.join(stray, 'notes', 'tracked.md'), 'tracked by a session');
  fs.writeFileSync(path.join(stray, 'unlisted.md'), 'nobody listed me');
  writeSidecar(stray, [{ id: 'art-1', path: 'notes/tracked.md' }]);
  // `root` is a central-index project: one of the two root sources the download policy shares with read-binary.
  const home = process.env.HOME!;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'youcoded-projects-index.json'), JSON.stringify({
    $schema: INDEX_SCHEMA_VERSION,
    projects: [{ id: 'proj-dl', name: 'dl', path: root, lastIndexed: new Date().toISOString(), lastSession: null, contentTypes: [], stats: { artifactCount: 0 } }],
  }));

  const clock = { t: Date.now() };
  const revoked = new Set<string>();
  const makeDownloads = (opts: Partial<ConstructorParameters<typeof RemoteDownloads>[0]> = {}) =>
    new RemoteDownloads({ isDeviceRevoked: (id) => revoked.has(id), now: () => clock.t, ...opts });
  const downloads = makeDownloads();
  const shared = await serveWith(downloads);

  /** Mint and return the ABSOLUTE url on the given server (default: the shared one). */
  async function mint(absolutePath: string, extra: Record<string, unknown> = {}, dl = downloads, who = phone, origin = shared.origin) {
    const res: any = await dl.mint({ absolutePath, ...extra }, who);
    return res.ok ? { ...res, url: origin + res.url } : res;
  }

  /** A fresh instance with its OWN server: a token is only known to the instance that minted it. */
  async function ownServer(opts: Partial<ConstructorParameters<typeof RemoteDownloads>[0]> = {}) {
    const dl = makeDownloads(opts);
    const s = await serveWith(dl);
    return { dl, origin: s.origin, close: () => closeServer(s.server), mint: (p: string, who = phone) => mint(p, {}, dl, who, s.origin) };
  }

  /** The real WS host with one paired phone socket; `ask` sends artifacts:download and returns the reply. */
  function wsPhone(sessions: unknown[] = []) {
    const sessionManager: any = Object.assign(new EventEmitter(), { listSessions: vi.fn(() => sessions), createSession: vi.fn(), destroySession: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn() });
    const hookRelay: any = Object.assign(new EventEmitter(), { respond: vi.fn(() => true) });
    const config: any = { enabled: false, port: 9900, passwordHash: null, toSafeObject: () => ({}) };
    const host: any = new RemoteServer(sessionManager, hookRelay, config);
    const paired = host.devices.pair('Test phone');
    const frames: any[] = [];
    const ws: any = Object.assign(new EventEmitter(), { readyState: 1, send: (raw: string) => frames.push(JSON.parse(raw)), close: vi.fn() });
    host.clients.add({ id: 'sock-ws-1', ws, deviceId: paired.deviceId, ip: '127.0.0.1', connectedAt: Date.now() });
    const client = [...host.clients][0];
    let n = 0;
    const ask = async (payload: unknown) => {
      const id = `r${++n}`;
      await host.handleMessage(client, JSON.stringify({ type: 'artifacts:download', id, payload }));
      return frames.find((f) => f.id === id)?.payload;
    };
    return { host, paired, ask };
  }

  return {
    root, stray, secretDir, clock, revoked, downloads, origin: shared.origin,
    makeDownloads, mint, ownServer, wsPhone,
    async dispose() {
      await closeServer(shared.server);
      for (const dir of [root, stray, secretDir]) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
export type DownloadRig = Awaited<ReturnType<typeof createRig>>;
