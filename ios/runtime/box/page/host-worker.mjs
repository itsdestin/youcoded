// host-worker.mjs — the box itself: a small Linux computer on a background thread of a hidden page (host.html),
// running the real Claude Code for the app's backend. ../bridge.ts has the design and the wire formats.
//
// It starts the box, shares the app's home folder into it, makes sure Claude Code and the few tools it insists on
// are installed, then dials the backend's door and does what it is asked: run a command, or start a program on a
// terminal and carry its typing and output.
//
// Query: relay, token   the app's internet relay (box-net.mjs)
//        bridge, btoken the backend's door (../bridge.ts)
//        home           the app's home folder, shown to the box at the same path
//        mem, diskMB    the box's memory (MB) and the size of its lasting disk
import { createKernel, checkSupport, loadKernelModule, bundledBoot, openDataDisk } from './uk/web.mjs';
import { remoteFs } from './box-fs.mjs';
import { relayNet } from './box-net.mjs';

const q = new URLSearchParams(self.location.search);
const door = (path, id) => `ws://127.0.0.1:${q.get('bridge')}/${path}?token=${q.get('btoken')}${id ? '&id=' + encodeURIComponent(id) : ''}`;
const home = q.get('home');
const t0 = performance.now();
const secs = () => Math.round((performance.now() - t0) / 100) / 10;

const ctl = new WebSocket(door('ctl'));
await new Promise((ok, no) => { ctl.onopen = ok; ctl.onerror = () => no(new Error('the backend\'s door is closed')); });
const tell = (o) => { if (ctl.readyState === 1) ctl.send(JSON.stringify(o)); self.postMessage(o); };
const log = (line) => tell({ log: `[box ${secs()}s] ${line}` });

// Where the box's own Claude Code is installed: on the box's lasting disk, NOT in the shared home, so the 200 MB
// program is read at disk speed and the phone's backups never carry it.
const BOX_HOME = '/home/user';
const PATH = `${BOX_HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/kw/bin`;

let vm;
try {
  const support = await checkSupport();
  if (!support.ok) throw new Error('this iPhone cannot run the box: ' + support.problems.join('; '));
  const kernel = await loadKernelModule(new URL('uk/unkernel.wasm', self.location.href));
  // The lasting disk (the page's private storage) keeps Claude Code and installed tools between launches and updates.
  const disk = await openDataDisk({ template: bundledBoot(kernel).datadisk, backend: 'opfs', size: Number(q.get('diskMB') || 4096) * 1048576 });
  vm = await createKernel({ kernel, distro: new URL('distro/alpine', self.location.href).href, net: relayNet(q.get('relay'), q.get('token')), disks: [disk], memoryMiB: Number(q.get('mem') || 1280) });
  log(`started (lasting disk: ${disk.persistent === true})`);
  await vm.mount(home, await remoteFs(door('fs')));
  log('home folder shared');
  const sh = async (script, ms) => {
    const r = await vm.exec('sh', ['-c', script], { env: { HOME: BOX_HOME, PATH }, signal: AbortSignal.timeout(ms) });
    return { code: r.exitCode, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  };
  // WHY these tools: Claude Code refuses to run any command without bash, and reaches for git and curl constantly;
  // the app's hook scripts are Node programs. Installed once, then kept on the lasting disk.
  const tools = await sh('command -v bash git curl node >/dev/null 2>&1 && echo had || { sudo apk add --no-cache bash git curl nodejs >/dev/null 2>&1; command -v bash git curl node >/dev/null 2>&1 && echo added || echo failed; }', 300000);
  log(`tools: ${tools.out || tools.err}`);
  // The engine's `claude` downloads Anthropic's own release on first use and puts it in ~/.local/bin (box-side home).
  const cc = await sh('claude --version 2>&1 | tail -n 1', 600000);
  log(`claude: ${cc.out}`);
  tell({ ready: true, claude: /^\d+\.\d+\.\d+/.test(cc.out) ? cc.out.split(' ')[0] : null, tools: tools.out, startS: secs() });
} catch (e) {
  tell({ failed: String(e && e.message || e) });
  throw e;
}

ctl.onmessage = (e) => {
  let m; try { m = JSON.parse(e.data); } catch { return; }
  if (m.op === 'exec') runOnce(m);
  else if (m.op === 'pty') terminal(m.id);
};
// The backend went away: nothing can reach the box any more, so it stops instead of running on unseen.
ctl.onclose = () => { self.postMessage({ closed: true }); vm.exec('sync', [], { signal: AbortSignal.timeout(10000) }).catch(() => { /* benign: going down */ }).finally(() => self.close()); };

/** One command, collected. HOME is the shared home unless the caller says otherwise. */
async function runOnce(m) {
  try {
    const r = await vm.exec(m.file, m.args || [], { cwd: m.cwd, env: { HOME: home, PATH, ...(m.env || {}) }, signal: AbortSignal.timeout(m.timeoutMs || 30000) });
    tell({ id: m.id, code: r.exitCode, stdout: r.stdout, stderr: r.stderr });
  } catch (e) { tell({ id: m.id, err: String(e && e.message || e) }); }
}

/** One program on a terminal, for one session (../node-pty-box.ts is the other end and has the wire format). */
function terminal(id) {
  const ws = new WebSocket(door('pty-box', id)); ws.binaryType = 'arraybuffer';
  let pty = null; let paused = false; let wake = null; const early = [];
  const say = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const act = (m) => {
    if (m.t === 'resize') pty.resize(m.cols, m.rows);
    else if (m.t === 'kill') pty.kill(m.signal || 'SIGHUP');
    else if (m.t === 'pause') paused = true;
    else if (m.t === 'resume') { paused = false; if (wake) { wake(); wake = null; } }
  };
  const start = async (m) => {
    try {
      pty = await vm.spawn(m.file, m.args || [], { cols: m.cols, rows: m.rows, cwd: m.cwd, env: m.env, term: 'xterm-256color' });
    } catch (e) { say({ t: 'error', message: `Could not start ${m.file}: ${String(e && e.message || e)}` }); ws.close(); return; }
    say({ t: 'spawned', pid: pty.pid });
    for (const x of early) typeof x === 'string' ? act(JSON.parse(x)) : pty.write(new Uint8Array(x));
    early.length = 0;
    const reader = pty.output.getReader();
    try {
      for (;;) {
        // WHY wait here while paused: not reading is what makes the box hold the program back (the engine's own
        // flow control), which is the brake pty-worker.js asks for when the screen cannot keep up.
        if (paused) await new Promise((r) => { wake = r; });
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length && ws.readyState === 1) ws.send(value);
      }
    } catch { /* the session failed; `ended` below says how */ }
    const how = await pty.ended.catch((e) => ({ type: 'lost', message: String(e && e.message || e) }));
    say({ t: 'exit', code: how.type === 'exit' ? how.code : 1, signal: how.type === 'signal' ? how.signal : 0 });
    ws.close();
  };
  ws.onmessage = (e) => {
    if (!pty) {
      if (typeof e.data === 'string') { const m = JSON.parse(e.data); if (m.t === 'spawn') { start(m); return; } }
      early.push(e.data); return;
    }
    if (typeof e.data === 'string') act(JSON.parse(e.data)); else pty.write(new Uint8Array(e.data));
  };
  // The backend's end closed (session ended, or the app is going away): the program is hung up, as a closed
  // terminal window would do.
  ws.onclose = () => { if (wake) wake(); if (pty && pty.exitCode === null) pty.close().catch(() => { /* benign: already gone */ }); };
}
