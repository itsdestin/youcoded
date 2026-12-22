// youcoded-superhost: `<app binary, run as plain Node> dist/main/headless/superhost-main.js <setup|status|stop|start|pair|install-unit|uninstall-unit>`.
// The installed app has no `node`: the `youcoded-superhost` wrapper (linux/youcoded-superhost) starts the app's own binary with ELECTRON_RUN_AS_NODE=1 on this file (the app's run-as-node fuse is on, see electron-builder.yml).
// `start` is the windowless desktop backend (headless-main.ts) started as a Mesh super-host on LINUX: no window, no phone app around it.
// Everything else (pair, install-unit, uninstall-unit) is superhost-cli.ts and boots nothing.
//
// `start` REFUSES, with a named exit code and nothing created, when: the Mesh is switched off in this folder (a super-host without the Mesh does nothing), or the secret store
// cannot be opened safely (superhost-key.ts: a lost key or damaged key file; a missing OS keeper is NOT a refusal, the key file stands in). Exit code 3 means "refused on purpose": the start-at-login unit does not retry it in a loop; a locked keeper exits 1 and IS retried.
// WHY the platform words are set here and not by the caller: so a super-host can never be started as a "phone" by mistake (host-os.ts).
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import net from 'net';
import os from 'os';
import { appImageLayout, canGoBack, HEALTHY_AFTER_MS, noteWhenAskedToStop, reportUp, type AppImageLayout } from './superhost-appimage';
import { realCliEnv, runCli, superHostPaths } from './superhost-cli';
import { socketTarget } from './superhost-control';
import { holdDataFolder } from './superhost-lock';
import { troubleFrom, watchStart } from './superhost-health';

const REFUSED = 3;
const RETRY_LATER = 4;
const argv = process.argv.slice(2);
const cli = realCliEnv(__filename);

function terminalIo(): import('./superhost-pair').PairIo {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- only the pair command needs a terminal
  const rl = (require('readline') as typeof import('readline')).createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  const lines: Array<(l: string | null) => void> = []; const queue: Array<string | null> = [];
  rl.on('line', (l) => (lines.shift() ?? ((x) => queue.push(x)))(l));
  rl.on('close', () => { for (const w of lines.splice(0)) w(null); queue.push(null); });
  return {
    readLine: (prompt) => { process.stdout.write(prompt); return new Promise((res) => { if (queue.length) res(queue.shift() as string | null); else lines.push(res); }); },
    print: (l) => console.log(l),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
}

async function start(): Promise<void> {
  const p = superHostPaths(cli);
  process.env.YOUCODED_USER_DATA = p.userData;
  process.env.YOUCODED_HEADLESS_PLATFORM = 'linux';
  process.env.YOUCODED_MESH_KEEPER = '1'; // test rig only: honoured in test mode, ignored otherwise
  process.env.YOUCODED_SUPERHOST_LAUNCHER = '1'; // the key rule and the local control socket (boot-hook.ts); not a test switch
  process.env.YOUCODED_SUPERHOST_SOCKET = p.socket;
  // the electron stand-in first (every backend module imports `electron`)
  await import('./install-electron-shim');
  const shim = await import('./electron-headless');
  shim.holdSecretKey(process.env.YOUCODED_SECRET_KEY);
  shim.holdSecretStoreBackend(process.env.YOUCODED_SECRET_STORE);
  const { meshSwitch } = await import('../mesh/config');
  const sw = await meshSwitch({ userData: p.userData, packaged: false });
  if (!sw.on) { console.error('[superhost] The Mesh is switched off in this folder, so there is nothing for a super-host to do. Nothing was created.'); process.exit(REFUSED); }
  // WHY before anything is opened: never two copies on one folder, whatever started them. Not counted against the version.
  if (!(await holdDataFolder(p.userData))) { console.error('[superhost] Another copy is already running on this data.'); process.exit(RETRY_LATER); }
  const { superHostKeyGate } = await import('./superhost-key');
  const gate = await superHostKeyGate({ userData: p.userData, safeStorage: shim.safeStorage, backend: () => shim.hostSecretStoreBackend(), testMode: sw.testMode });
  // WHY its own code for "try again": the start script must not count a locked keeper as this version failing to start
  if (!gate.ok) { console.error(`[superhost] ${gate.message}`); process.exit(gate.retry ? RETRY_LATER : REFUSED); }
  // the local door the backend needs (loopback only, a random owner token nobody is given: a super-host has no phone app to hand it to)
  process.env.YOUCODED_HEADLESS_PORT = String(await freePort());
  process.env.YOUCODED_HEADLESS_TOKEN = randomBytes(32).toString('hex');
  const health = process.env.YOUCODED_SUPERHOST_UPDATES === '1' ? appImageLayout(cli.home, p.userData) : null; // only under the unit or setup
  if (health) noteWhenAskedToStop(health.appDir);
  await import('./headless-main');
  if (health) void watchHealth(p.socket, health, p.userData);
}

/** Tells the start script how this run is going: up (the control socket answers), good once it has then stayed up two minutes; and ends a run whose Mesh never starts. */
async function watchHealth(socket: string, l: AppImageLayout, userData: string): Promise<void> {
  const bySetup = process.env.YOUCODED_SUPERHOST_SETUP === '1'; // a person is waiting for this run
  const t = socketTarget(socket);
  const { meshStartTrouble } = await import('../mesh/active');
  await watchStart({
    isUp: () => t.status().then(() => true, () => false /* benign: not up yet */),
    trouble: meshStartTrouble,
    network: () => Object.values(os.networkInterfaces()).some((a) => a?.some((i) => !i.internal)),
    now: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref()),
    exit: (code) => process.exit(code),
    log: (line) => console.error(`[superhost] ${line}`),
    retryAfterMs: bySetup ? 0 : undefined,
    rescue: async () => {
      if (bySetup || (await canGoBack(l.target))) return false;
      const { startNightUpdate } = await import('./superhost-night-update');
      return startNightUpdate(userData, (what) => console.error(`[superhost] ${what}`)).then(() => true, (e: Error) => { console.error(`[superhost] Could not look for a newer version: ${e.message}`); return false; });
    },
    onUp: () => {
      void reportUp(l.appDir).catch((e: Error) => console.error(`[superhost] Could not record that it is up: ${e.message}`)).then(() => {
        // two minutes from NOW, not from the start of the process (review F1)
        setTimeout(() => { execFile('/bin/sh', [l.preStart, l.target, l.appDir, 'healthy'], (e) => { if (e) console.error(`[superhost] Could not keep this version to go back to: ${e.message}`); }); }, HEALTHY_AFTER_MS + 2000).unref();
      });
    },
  });
}

if (argv[0] === 'start') {
  // WHY a full disk and the like are not counted: they would roll back and skip a good version
  start().catch((e) => { console.error(`[superhost] Could not start: ${e instanceof Error ? e.message : String(e)}`); process.exit(troubleFrom(e) === 'other' ? RETRY_LATER : 1); });
} else {
  // WHY: a closed terminal (a dropped connection) must not end the tidy-up with a failed write
  for (const s of [process.stdout, process.stderr]) s.on('error', () => undefined /* benign: nobody is left to read it */);
  void runCli(argv, cli, terminalIo()).then((code) => process.exit(code));
}
