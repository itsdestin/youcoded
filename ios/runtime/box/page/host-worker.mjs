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
const door = (path, id, root) => `ws://127.0.0.1:${q.get('bridge')}/${path}?token=${q.get('btoken')}${id ? '&id=' + encodeURIComponent(id) : ''}${root ? '&root=' + encodeURIComponent(root) : ''}`;
const home = q.get('home');
const t0 = performance.now();
const secs = () => Math.round((performance.now() - t0) / 100) / 10;

const ctl = new WebSocket(door('ctl'));
await new Promise((ok, no) => { ctl.onopen = ok; ctl.onerror = () => no(new Error('the backend\'s door is closed')); });
const tell = (o) => { if (ctl.readyState === 1) ctl.send(JSON.stringify(o)); if (!o.id) self.postMessage(o); };
// WHY answers (anything with an `id`) go to the backend only: the page's messages are also written to the app's
// box log, and an answer can hold private text (`claude auth status` prints the account's email address).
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
  await syncClock('start');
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
  // WHY an "opener": when Claude Code wants a web page opened (its sign-in above all), it runs the program named in
  // BROWSER. This one hands the address to the app (over the socket ../register.ts opens), which opens it on the phone.
  const OPENER = '#!/bin/sh\nexec node -e \'const c=require("net").createConnection("/tmp/youcoded-open.sock",()=>c.end(process.argv[1]+"\\n"));c.on("error",()=>process.exit(1))\' "$1"\n';
  await vm.exec('sh', ['-c', 'mkdir -p "$HOME/.local/bin" && printf %s "$CODE" > "$HOME/.local/bin/yc-open" && chmod +x "$HOME/.local/bin/yc-open"'], { env: { HOME: BOX_HOME, PATH, CODE: OPENER }, signal: AbortSignal.timeout(20000) });
  tell({ ready: true, claude: /^\d+\.\d+\.\d+/.test(cc.out) ? cc.out.split(' ')[0] : null, tools: tools.out, startS: secs() });
} catch (e) {
  tell({ failed: String(e && e.message || e) });
  throw e;
}

/**
 * Set the box's clock from the phone's when they disagree. WHY (Destin, 2026-12-10: "the date on all of my messages
 * seems to be stuck at december 3"): Claude Code stamps every message with the box's own clock, and nothing else
 * tells the box what time it is. The difference is logged, so the cause shows the next time it happens.
 */
async function syncClock(why) {
  try {
    const r = await vm.exec('date', ['+%s'], { signal: AbortSignal.timeout(10000) });
    const off = Math.round(Date.now() / 1000) - Number((r.stdout || '').trim());
    if (!Number.isFinite(off) || Math.abs(off) < 5) return;
    const set = await vm.exec('sudo', ['date', '-u', '-s', '@' + Math.round(Date.now() / 1000)], { signal: AbortSignal.timeout(10000) });
    log(`clock was off by ${off} s (${why}); set: ${set.exitCode === 0 ? 'ok' : (set.stderr || '').trim()}`);
  } catch (e) { log(`clock check failed (${why}): ${String(e && e.message || e)}`); }
}

ctl.onmessage = (e) => {
  let m; try { m = JSON.parse(e.data); } catch { return; }
  if (m.op === 'exec') runOnce(m);
  else if (m.op === 'pty') terminal(m.id);
  else if (m.op === 'tunnel') tunnel(m);
  else if (m.op === 'dial') dial(m);
  else if (m.op === 'mount') share(m);
};
// The backend went away: nothing can reach the box any more, so it stops instead of running on unseen.
ctl.onclose = () => { self.postMessage({ closed: true }); vm.exec('sync', [], { signal: AbortSignal.timeout(10000) }).catch(() => { /* benign: going down */ }).finally(() => self.close()); };

/** One command, collected. HOME is the shared home unless the caller says otherwise. */
/** One more real folder of the phone, shown in the box at its own path (a session's folder outside home). */
async function share(m) {
  try {
    await vm.exec('sudo', ['mkdir', '-p', m.path], { signal: AbortSignal.timeout(15000) });
    await vm.mount(m.path, await remoteFs(door('fs', '', m.path)));
    tell({ id: m.id, code: 0 });
  } catch (e) { tell({ id: m.id, code: 1, stderr: String(e && e.message || e) }); }
}

async function runOnce(m) {
  try {
    const r = await vm.exec(m.file, m.args || [], { cwd: m.cwd, env: { HOME: home, PATH, ...(m.env || {}) }, signal: AbortSignal.timeout(m.timeoutMs || 30000) });
    tell({ id: m.id, code: r.exitCode, stdout: r.stdout, stderr: r.stderr });
  } catch (e) { tell({ id: m.id, err: String(e && e.message || e) }); }
}

// The forwarder that runs INSIDE the box (a Node program; hook scripts are Node programs, so Node is there). It owns
// the socket file the hook scripts dial, and carries every such connection over ONE line that this page opens to it
// (the engine lets the page dial a port inside the box, not the other way round). Frames on that line, both ways:
//   4 bytes connection number, 1 byte kind (0 opened, 1 data, 2 finished), 4 bytes length, then the data.
const FORWARDER = `const net=require('net'),fs=require('fs');
const [sock,port]=process.argv.slice(2);
let up=null,next=1;const conns=new Map();
const frame=(id,t,d)=>{const h=Buffer.alloc(9);h.writeUInt32BE(id,0);h[4]=t;h.writeUInt32BE(d?d.length:0,5);return d?Buffer.concat([h,d]):h};
net.createServer((u)=>{up=u;let buf=Buffer.alloc(0);
u.on('data',(x)=>{buf=Buffer.concat([buf,x]);while(buf.length>=9){const len=buf.readUInt32BE(5);if(buf.length<9+len)break;
const c=conns.get(buf.readUInt32BE(0)),t=buf[4],d=buf.subarray(9,9+len);buf=buf.subarray(9+len);if(!c)continue;if(t===1)c.write(d);else c.end();}});
u.on('close',()=>{if(up===u)up=null;for(const c of conns.values())c.destroy();conns.clear();});u.on('error',()=>{});}).listen(+port,'127.0.0.1');
try{fs.unlinkSync(sock)}catch{}
net.createServer({allowHalfOpen:true},(c)=>{if(!up){c.destroy();return;}const id=next++;conns.set(id,c);up.write(frame(id,0));
c.on('data',(d)=>{if(up)up.write(frame(id,1,d));});c.on('end',()=>{if(up)up.write(frame(id,2));});
c.on('close',()=>{conns.delete(id);});c.on('error',()=>{});}).listen(sock);`;

/** Connections programs in the box make to a socket file there, carried to the backend (../bridge.ts, `tunnel`). */
async function tunnel(m) {
  let line;
  try {
    const r = await vm.exec('sh', ['-c', 'printf %s "$CODE" > "$HOME/.yc-forward.js" && (nohup node "$HOME/.yc-forward.js" "$SOCK" "$PORT" >/dev/null 2>&1 &) ; i=0; while [ ! -S "$SOCK" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done; [ -S "$SOCK" ]'],
      { env: { HOME: BOX_HOME, PATH, CODE: FORWARDER, SOCK: m.listen, PORT: String(m.port) }, signal: AbortSignal.timeout(45000) });
    if (r.exitCode !== 0) throw new Error('the forwarder did not start: ' + (r.stderr || ''));
    // WHY tries: the forwarder opens its socket file a moment before its port. On a busy machine the first dial
    // was refused, and every hook (so every permission prompt) was lost for the life of the box.
    for (let i = 0; ; i++) {
      try { line = await vm.connect(m.port); break; }
      catch (e) { if (i >= 40) throw e; await new Promise((r) => setTimeout(r, 250)); }
    }
    tell({ id: m.id, code: 0, stdout: '', stderr: '' });
  } catch (e) { tell({ id: m.id, err: String(e && e.message || e) }); return; }
  const writer = line.writable.getWriter();
  const frame = (id, kind, data) => { const out = new Uint8Array(9 + (data ? data.length : 0)); const v = new DataView(out.buffer); v.setUint32(0, id); out[4] = kind; v.setUint32(5, data ? data.length : 0); if (data) out.set(data, 9); return out; };
  const put = (id, kind, data) => { writer.write(frame(id, kind, data)).catch(() => { /* benign: the line is gone; its sockets close with it */ }); };
  const open = new Map();
  const start = (id) => {
    const ws = new WebSocket(door('tunnel', m.name)); ws.binaryType = 'arraybuffer';
    // What the script says before the backend's end is connected waits; `done` = the script has said all it will.
    const c = { ws, early: [], done: false }; open.set(id, c);
    ws.onopen = () => { for (const d of c.early) ws.send(d); c.early.length = 0; if (c.done) ws.close(); };
    ws.onmessage = (e) => put(id, 1, typeof e.data === 'string' ? new TextEncoder().encode(e.data) : new Uint8Array(e.data));
    // The backend finished with this connection (it answered, or had nothing to say): the script's socket is closed.
    ws.onclose = () => { open.delete(id); put(id, 2); };
  };
  const reader = line.readable.getReader(); let buf = new Uint8Array(0);
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      const joined = new Uint8Array(buf.length + value.length); joined.set(buf); joined.set(value, buf.length); buf = joined;
      while (buf.length >= 9) {
        const v = new DataView(buf.buffer, buf.byteOffset); const len = v.getUint32(5); if (buf.length < 9 + len) break;
        const id = v.getUint32(0), kind = buf[4], data = buf.slice(9, 9 + len); buf = buf.subarray(9 + len);
        if (kind === 0) start(id);
        const c = open.get(id); if (!c) continue;
        if (kind === 1) { if (c.ws.readyState === 1) c.ws.send(data); else c.early.push(data); }
        // A script that waits for an answer (a permission prompt) keeps its side open until the answer arrives, so
        // "finished" never cuts an answer off.
        else if (kind === 2) { c.done = true; if (c.ws.readyState === 1) c.ws.close(); }
      }
    }
  } catch { /* the line broke; reported below */ }
  log(`the "${m.name}" line to the box closed`);
  for (const c of open.values()) { try { c.ws.close(); } catch { /* benign */ } }
}

/** The other direction: the backend dials a port a program in the box listens on (Claude Code's sign-in waits on
 *  one for the browser to come back). One connection, carried over its own WebSocket. */
async function dial(m) {
  const ws = new WebSocket(door('dial', m.id)); ws.binaryType = 'arraybuffer';
  await new Promise((ok) => { ws.onopen = ok; ws.onerror = ok; });
  let conn;
  try { conn = await vm.connect(m.port); } catch { ws.close(); return; }
  const writer = conn.writable.getWriter();
  ws.onmessage = (e) => { writer.write(typeof e.data === 'string' ? new TextEncoder().encode(e.data) : new Uint8Array(e.data)).catch(() => { /* benign: the program closed first */ }); };
  ws.onclose = () => { writer.close().catch(() => { /* benign */ }); };
  const reader = conn.readable.getReader();
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; if (ws.readyState === 1) ws.send(value); } } catch { /* the program's side broke off */ }
  if (ws.readyState === 1) ws.close();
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
      await syncClock('session start');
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
