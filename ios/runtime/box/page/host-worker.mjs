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
import { createKernel, checkSupport, loadKernelModule, bundledBoot, openDataDisk, webCpuBlocker } from './uk/web.mjs';
import { remoteFs } from './box-fs.mjs';
import { relayNet } from './box-net.mjs';

const q = new URLSearchParams(self.location.search);
const door = (path, id, root) => `ws://127.0.0.1:${q.get('bridge')}/${path}?token=${q.get('btoken')}${id ? '&id=' + encodeURIComponent(id) : ''}${root ? '&root=' + encodeURIComponent(root) : ''}`;
const home = q.get('home');
const t0 = performance.now();
const secs = () => Math.round((performance.now() - t0) / 100) / 10;

// The control line. WHY it is dialled again when cut (../bridge.ts, LEAVING THE APP): iOS cuts this page's
// connections when the app leaves the screen, but the box and its programs are only paused. Stopping the box here,
// as the first version did, ended every chat each time the phone was locked.
/** How long the backend's door is dialled again after a cut before the box stops (nobody could reach it any more). */
const REDIAL_MS = 22000;
let ctl = null; const unsent = [];
const dialCtl = () => new Promise((ok, no) => {
  const s = new WebSocket(door('ctl'));
  s.onopen = () => { ctl = s; ok(); };
  s.onerror = () => no(new Error('the backend\'s door is closed'));
  s.onmessage = (e) => onControl(e);
  s.onclose = () => { if (ctl === s) { ctl = null; redialCtl(); } };
});
let redialling = false;
async function redialCtl() {
  if (redialling) return; redialling = true;
  const until = performance.now() + REDIAL_MS;
  self.postMessage({ log: `[box ${secs()}s] the line to the app was cut; dialling again` });
  while (!ctl && performance.now() < until) {
    try { await dialCtl(); } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
  redialling = false;
  if (!ctl) {
    // The backend is gone: nothing can reach the box any more, so it stops instead of running on unseen.
    self.postMessage({ closed: true });
    vm.exec('sync', [], { signal: AbortSignal.timeout(10000) }).catch(() => { /* benign: going down */ }).finally(() => self.close());
    return;
  }
  ctl.send(JSON.stringify({ back: true }));
  for (const text of unsent.splice(0)) ctl.send(text);
  log(`the line to the app is back; ${terminals.size} session(s) dial again`);
  for (const t of terminals.values()) t.dial(true);
  // The phone may have slept for hours: the box's clock stood still meanwhile.
  syncClock('back on screen');
  checkRelay();
}
/** After a pause: does the app's internet relay still answer? WHY: iOS may have taken its listening port while the
 *  app was off screen, and the box would then have no internet. Not known to happen; if it does, the app is asked
 *  to open the same port again (BoxHost.swift reads `relayDead`), and the log says so either way. */
function checkRelay() {
  if (!q.get('relay')) return;
  const s = new WebSocket(`ws://127.0.0.1:${q.get('relay')}/`);
  let said = false;
  const say = (ok) => { if (said) return; said = true; if (ok) log('the internet relay answers'); else { log('the internet relay does not answer; asking the app to open it again'); self.postMessage({ relayDead: true }); } };
  s.onopen = () => { say(true); s.close(); };
  s.onerror = () => say(false);
  setTimeout(() => { if (!said) { say(false); try { s.close(); } catch { /* benign */ } } }, 3000);
}
await dialCtl();
// WHY answers (anything with an `id`) go to the backend only: the page's messages are also written to the app's
// box log, and an answer can hold private text (`claude auth status` prints the account's email address).
// An answer worked out while the line is cut waits for it; a log line is only written to the app's box log.
const tell = (o) => {
  const text = JSON.stringify(o);
  if (ctl && ctl.readyState === 1) ctl.send(text); else if (o.id) unsent.push(text);
  if (!o.id) self.postMessage(o);
};
const log = (line) => tell({ log: `[box ${secs()}s] ${line}` });
/** Sessions whose program is running, by id (see `terminal`). */
const terminals = new Map();

// Where the box's own Claude Code is installed: on the box's lasting disk, NOT in the shared home, so the 200 MB
// program is read at disk speed and the phone's backups never carry it.
const BOX_HOME = '/home/user';
const PATH = `${BOX_HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/kw/bin`;

// The same socket file's connections are also taken on a port inside the box, this many above the tunnel's own:
// the box's small shell tools can dial a port but not a socket file (see FAST_NODE).
const TUNNEL_TCP_OFFSET = 50;
/** The port, inside the box, that carries the app's hook messages (the hooks tunnel is opened on 5100, ../register.ts). */
const HOOK_TCP_PORT = 5100 + TUNNEL_TCP_OFFSET;

// A stand-in for `node`, first on the box's PATH. Everything is handed straight to the real Node EXCEPT the app's
// fire-and-forget hook script (desktop/hook-scripts/relay.js), whose whole job it does itself with shell tools.
// WHY (measured on Destin's iPhone, 2026-12-12): starting Node costs 0.43 s in the box, and Claude Code runs that
// script at every message, every tool call and every stop; a one-word answer spent 3.7 of its 11 seconds there.
// The shell does the same in about a hundredth of that. It must stay in step with relay.js: add the app's session
// id (and Claude Code's process id) to the message, send it with one newline, never fail, never print.
// relay-blocking.js (permission prompts, where a person is the slow part) still runs in the real Node.
const FAST_NODE = `#!/bin/sh
case "$1" in
  */relay.js)
    if [ $# -eq 1 ]; then
      [ -n "$CLAUDE_DESKTOP_PIPE" ] || exit 0
      in=$(cat)
      sid=$(printf %s "$CLAUDE_DESKTOP_SESSION_ID" | tr -cd 'A-Za-z0-9_.:-')
      pid=$(printf %s "$CLAUDE_PID" | tr -cd '0-9')
      add=""
      if [ -n "$sid" ]; then add="\\"_desktop_session_id\\":\\"$sid\\""; [ -n "$pid" ] && add="$add,\\"_claude_pid\\":\\"$pid\\""; fi
      if [ -n "$add" ]; then
        printf '%s\\n' "$in" | sed -e "1s/^[[:space:]]*{[[:space:]]*}[[:space:]]*\$/{$add}/" -e t -e "1s/^[[:space:]]*{/{$add,/" | nc -w 5 127.0.0.1 ${HOOK_TCP_PORT} >/dev/null 2>&1
      else
        printf '%s\\n' "$in" | nc -w 5 127.0.0.1 ${HOOK_TCP_PORT} >/dev/null 2>&1
      fi
      exit 0
    fi;;
esac
exec /usr/bin/node "$@"
`;


/** Puts the name SharedArrayBuffer back from a WebAssembly shared memory, only if a second thread can change a
 *  number in it that this thread then reads. Returns why not, or null when it worked. */
async function lendSharedMemory() {
  try {
    const buf = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer;
    const SAB = buf.constructor;
    if (SAB.name !== 'SharedArrayBuffer') return 'WebAssembly gave no shared memory';
    const w = new Worker(new URL('shared-probe.js', self.location.href));
    const seen = await new Promise((done) => {
      const t = setTimeout(() => done('a second thread did not answer'), 4000);
      w.onmessage = () => { clearTimeout(t); done(null); };
      w.onerror = (e) => { clearTimeout(t); done('a second thread failed: ' + (e.message || 'no detail')); };
      try { w.postMessage(buf); } catch (e) { clearTimeout(t); done('memory could not be handed to a second thread: ' + e); }
    });
    w.terminate();
    if (seen) return seen;
    if (Atomics.load(new Int32Array(buf), 0) !== 7) return 'the second thread got a copy, not the same memory';
    self.SharedArrayBuffer = SAB;
    return null;
  } catch (e) { return 'check failed: ' + e; }
}

/** A note in the page's private storage saying "a several-processor start is under way". Found still there at the
 *  next start, it means that start never finished. `done()` removes it. */
async function smpTrial(build) {
  try {
    const dir = await navigator.storage.getDirectory();
    // WHY the note carries the app's build number: a note left by one build stopped every later build from ever
    // trying again, also after the engine itself was replaced (Destin's phone, 2026-12-12). One try per build.
    const note = 'smp-trying-' + (build || '0');
    let failedBefore = false;
    try { await dir.getFileHandle(note); failedBefore = true; } catch { /* benign: no note means no unfinished try */ }
    if (!failedBefore) await dir.getFileHandle(note, { create: true });
    return { failedBefore, done: () => dir.removeEntry(note).catch(() => { /* benign: already gone */ }) };
  } catch { return { failedBefore: false, done: async () => {} }; }
}

let vm;
try {
  const support = await checkSupport();
  if (!support.ok) throw new Error('this iPhone cannot run the box: ' + support.problems.join('; '));
  // WHY several processors (2026-12-11, first real task on Destin's iPhone: a 20-second test run took 13 minutes to
  // start; the box had one processor): the engine can give the box more, each on a thread of the page. `cpus` in
  // the address says how many; what the box really got is logged below (the engine falls back to one by itself).
  let cpus = Math.max(1, Math.min(8, Number(q.get('cpus') || 1)));
  // WHY this detour (Destin's iPhone, build 41: "isolated=true sharedMemory=undefined", so one processor): a page
  // inside an iPhone app is not given the name SharedArrayBuffer even when isolated, but the same thing can still be
  // made through WebAssembly (measured on his phone the same day). The engine only looks for the name, so it is put
  // back, after proving a second thread really sees the same memory. Any doubt leaves one processor, as before.
  if (cpus > 1 && typeof SharedArrayBuffer === 'undefined') {
    const why = await lendSharedMemory();
    log(why ? `several processors not tried: ${why}` : 'shared memory reached through WebAssembly');
    if (why) cpus = 1;
  }
  // A start with several processors that never finished is not tried a second time: a box that cannot start means
  // no Claude Code at all, which is far worse than a slow one. The note is cleared once the box is ready.
  const smpNote = cpus > 1 ? await smpTrial(q.get('build')) : null;
  if (smpNote && smpNote.failedBefore) { log('several processors: the last try did not finish starting, so one is used'); cpus = 1; }
  const kernel = await loadKernelModule(new URL('uk/unkernel.wasm', self.location.href), cpus > 1 ? { smp: true } : undefined);
  // The lasting disk (the page's private storage) keeps Claude Code and installed tools between launches and updates.
  const disk = await openDataDisk({ template: bundledBoot(kernel).datadisk, backend: 'opfs', size: Number(q.get('diskMB') || 4096) * 1048576 });
  vm = await createKernel({ kernel, distro: new URL('distro/alpine', self.location.href).href, net: relayNet(q.get('relay'), q.get('token')), disks: [disk], memoryMiB: Number(q.get('mem') || 1280), ...(cpus > 1 ? { cpus } : {}) });
  const st = (() => { try { return vm.stats(); } catch { return {}; } })();
  // Why fewer processors than asked, in the engine's own words and with what this thread has (Destin's iPhone gave
  // "1 of 4 asked, not-isolated" on build 38 although the page itself was isolated).
  if (st.cpuLimit) log(`processors refused: ${(() => { try { return webCpuBlocker(); } catch (e) { return 'check failed: ' + e; } })() ?? 'no reason given'}; here: isolated=${self.crossOriginIsolated === true} sharedMemory=${typeof SharedArrayBuffer} workers=${typeof Worker} waitAsync=${typeof Atomics.waitAsync}`);
  log(`started (lasting disk: ${disk.persistent === true}; processors: ${st.cpus ?? '?'}${st.cpuLimit ? ' of ' + st.cpuLimit.requested + ' asked, ' + st.cpuLimit.reason : ''})`);
  // WHY the kernel's own last words are logged when sharing the home folder fails: with four processors the kernel
  // "exited" at this step on Destin's phone (2026-12-11 and 12, two engine releases) and nothing said why.
  let said = '';
  try { vm.onOutput((bytes) => { said = (said + new TextDecoder().decode(bytes)).slice(-3000); }); } catch { /* benign: diagnostics only */ }
  try { await vm.mount(home, await remoteFs(door('fs'), log)); }
  catch (e) {
    const end = await Promise.race([vm.exited, new Promise((r) => setTimeout(() => r(null), 2000))]).catch((x) => ({ error: String(x) }));
    log(`kernel ended: ${JSON.stringify(end)}`);
    log(`kernel said: ${said.replace(/\s+/g, ' ').slice(-1500) || '(nothing)'}`);
    throw e;
  }
  log('home folder shared');
  await syncClock('start');
  const sh = async (script, ms) => {
    const r = await vm.exec('sh', ['-c', script], { env: { HOME: BOX_HOME, PATH }, signal: AbortSignal.timeout(ms) });
    return { code: r.exitCode, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  };
  // WHY these tools: Claude Code refuses to run any command without bash, and reaches for git and curl constantly;
  // the app's hook scripts are Node programs. Installed once, then kept on the lasting disk.
  // WHY npm and python3 too (2026-12-11, first real task on Destin's iPhone): without the system's own npm, the
  // engine's stand-in fetched a second Node into the SHARED home (the phone's Documents, backed up and slow); and
  // Claude Code reaches for Python constantly, which was simply missing. `/usr/bin/npm`, not `command -v npm`: the
  // stand-in is also called npm. npm is in Alpine's "community" list, which the box does not have turned on.
  // Progress for setup's card (Destin, 2026-12-13, picked on deck claude-install-progress: one line naming the stage over
  // setup's gradient bar, with MB while downloading). Only sent on a first start: a box that already has its tools and
  // Claude Code is ready in under a second and says nothing.
  const progress = (p) => tell({ progress: p });
  const firstStart = (await sh('[ -x "$HOME/.local/bin/claude" ] && [ -x /usr/bin/npm ] && echo had', 20000)).out !== 'had';
  if (firstStart) progress({ stage: 'ready' });
  // WHY the tools step is counted (Destin, 2026-12-14: "getting ready still takes a very long time and it isn't transparent
  // what's going on"): it is the longest stage (~50 s on his phone) and printed nothing. apk prints "(n/N) Installing x" as it
  // goes, so its output is kept in a file and counted. Overlapping it with Claude Code's download was tried and measured
  // SLOWER (73 s against 43 s on the desk engine: the two downloads slow each other, and installing afterwards is extra),
  // so they stay one after the other. Bundling the tools in the app was dropped for licence reasons (docs/ios-runtime.md).
  const TOOL_LIST = 'bash git curl nodejs npm python3 py3-pip';
  const HAVE_TOOLS = 'command -v bash git curl node python3 >/dev/null 2>&1 && [ -x /usr/bin/npm ]';
  const haveTools = (await sh(`${HAVE_TOOLS} && echo had`, 20000)).out === 'had';
  let toolsWatch = null;
  const COMMUNITY = 'grep -q /community /etc/apk/repositories || sed -n "s#/main\\$#/community#p" /etc/apk/repositories | head -n 1 | sudo tee -a /etc/apk/repositories >/dev/null';
  const toolsScript = `${HAVE_TOOLS} && echo had || { ${COMMUNITY}; sudo apk add --no-cache ${TOOL_LIST} >/tmp/apk-tools.log 2>&1 || { sleep 3; sudo apk add --no-cache ${TOOL_LIST} >/tmp/apk-tools.log 2>&1; }; ${HAVE_TOOLS} && echo added || echo failed; }`;
  if (!haveTools) {
    progress({ stage: 'tools' });
    // apk prints "(n/N) Installing name" for each package, so the count and the total both come from its own log; no
    // separate dry run (that cost ~8 s of the wait, measured on the desk engine).
    let busy = false;
    toolsWatch = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        const last = (await sh("grep -o '^([0-9]*/[0-9]*)' /tmp/apk-tools.log 2>/dev/null | tail -n 1 | tr -d '()'", 5000)).out;
        const m = /^(\d+)\/(\d+)$/.exec(last);
        if (m) progress({ stage: 'tools', toolsDone: Number(m[1]), toolsTotal: Number(m[2]) });
      } catch { /* benign: the next tick tries again */ } finally { busy = false; }
    }, 1000);
  }
  const tools = haveTools ? { out: 'had', err: '' } : await sh(toolsScript, 1800000).catch((e) => ({ out: 'failed', err: String(e && e.message || e) }));
  if (toolsWatch) clearInterval(toolsWatch);
  log(`tools: ${tools.out || tools.err}`);
  // WHY this stops the start (pre-merge review, 2026-12-16): Claude Code refuses to work without bash, so a box whose
  // tools never arrived used to report itself ready and then end every chat with no reason. A box that only lacks an
  // extra (Python, say) still starts. apk's own last words go to setup's "Show details".
  if (tools.out === 'failed' && (await sh('command -v bash git curl node >/dev/null 2>&1 && echo had', 20000)).out !== 'had') {
    const said = (await sh('tail -c 400 /tmp/apk-tools.log', 5000).catch(() => ({ out: '' }))).out;
    throw new Error(`Claude Code's tools could not be installed in the box (${(said + ' ' + tools.err).replace(/\s+/g, ' ').trim() || 'nothing printed'})`);
  }
  // The engine's `claude` downloads Anthropic's own release on first use and puts it in ~/.local/bin (box-side home).
  // WHY up to three tries and the box's own words kept (first outside tester, TestFlight build 50, 2026-12-13): his
  // phone's first download of Claude Code ended without a version and setup said only "could not be installed in the
  // box"; the reason (a dropped download, no space, a refused address) was thrown away with `tail -n 1`. A dropped
  // download leaves nothing behind (the engine's installer cleans up), so trying again is safe; what it printed
  // travels to the backend as `claudeError`, which setup's "Show details" shows.
  const VERSION = /^\d+\.\d+\.\d+/;
  let cc = { code: null, out: '', err: '' };
  // WHY the download is measured from the file it is written to: the engine's installer prints nothing while it
  // downloads, but it unpacks as it goes into ~/.local/share/claude/versions/<version>.kw-part.<n>, whose finished size
  // Anthropic's release manifest gives. A failed read just leaves the bar where it was.
  let watch = null;
  if (firstStart) {
    // The manifest is spread over many lines: joined first, then the one platform's entry, then its "size".
    const total = Number((await sh('v=$(curl -fsSL https://downloads.claude.ai/claude-code-releases/latest) && curl -fsSL "https://downloads.claude.ai/claude-code-releases/$v/manifest.json" | tr -d "\\n " | grep -o \'"linux-arm64-musl":{[^}]*}\' | grep -o \'"size":[0-9]*\' | grep -o \'[0-9]*$\'', 20000).catch(() => ({ out: '' }))).out) || 0;
    // The compressed download's own size (what "X of N MB" means to a person); the bar's ratio is of the unpacked
    // program, which is what the file being measured grows to.
    const mb = Math.round((Number((await sh('v=$(curl -fsSL https://downloads.claude.ai/claude-code-releases/latest) && curl -fsSIL "https://downloads.claude.ai/claude-code-releases/$v/linux-arm64-musl/claude.zst" | grep -i "^content-length" | tail -n 1 | tr -dc 0-9', 20000).catch(() => ({ out: '' }))).out) || 0) / 1e6) || undefined;
    progress({ stage: 'download', ratio: 0, mb });
    if (total > 0) {
      let busy = false;
      watch = setInterval(async () => {
        if (busy) return; busy = true;
        try {
          const got = Number((await sh('stat -c %s $HOME/.local/share/claude/versions/*.kw-part.* 2>/dev/null | head -n 1', 5000)).out) || 0;
          if (got > 0) progress({ stage: 'download', ratio: Math.min(1, got / total), mb });
        } catch { /* benign: the next tick tries again */ } finally { busy = false; }
      }, 1000);
    }
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    // 40 minutes: 110 MB on a slow connection takes well over ten; a download that stops moving is ended by register.ts.
    cc = await sh('claude --version 2>&1', 2400000).catch((e) => ({ code: null, out: '', err: String(e && e.message || e) }));
    const last = cc.out.split('\n').pop() || '';
    log(`claude (try ${attempt}): ${last || cc.err || '(nothing printed)'}`);
    if (VERSION.test(last)) { cc.out = last; break; }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
  if (watch) clearInterval(watch);
  // WHY an "opener": when Claude Code wants a web page opened (its sign-in above all), it runs the program named in
  // BROWSER. This one hands the address to the app (over the socket ../register.ts opens), which opens it on the phone.
  const OPENER = '#!/bin/sh\nexec node -e \'const c=require("net").createConnection("/tmp/youcoded-open.sock",()=>c.end(process.argv[1]+"\\n"));c.on("error",()=>process.exit(1))\' "$1"\n';
  await vm.exec('sh', ['-c', 'mkdir -p "$HOME/.local/bin" && printf %s "$CODE" > "$HOME/.local/bin/yc-open" && chmod +x "$HOME/.local/bin/yc-open"'], { env: { HOME: BOX_HOME, PATH, CODE: OPENER }, signal: AbortSignal.timeout(20000) });
  // The quick stand-in for `node` (FAST_NODE above). Written at every start, so a newer app replaces an older one's.
  await vm.exec('sh', ['-c', 'printf %s "$CODE" > "$HOME/.local/bin/node" && chmod +x "$HOME/.local/bin/node"'], { env: { HOME: BOX_HOME, PATH, CODE: FAST_NODE }, signal: AbortSignal.timeout(20000) });
  if (smpNote && !smpNote.failedBefore) await smpNote.done();
  const claude = VERSION.test(cc.out) ? cc.out.split(' ')[0] : null;
  tell({ ready: true, claude, ...(claude ? {} : { claudeError: `exit ${cc.code}: ${(cc.out + ' ' + cc.err).replace(/\s+/g, ' ').trim().slice(-400) || 'nothing printed'}` }), tools: tools.out, startS: secs() });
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

function onControl(e) {
  let m; try { m = JSON.parse(e.data); } catch { return; }
  if (m.op === 'exec') runOnce(m);
  else if (m.op === 'pty') terminal(m.id);
  else if (m.op === 'tunnel') tunnel(m);
  else if (m.op === 'dial') dial(m);
  else if (m.op === 'mount') share(m);
}

/** One command, collected. HOME is the shared home unless the caller says otherwise. */
/** One more real folder of the phone, shown in the box at its own path (a session's folder outside home). */
async function share(m) {
  try {
    await vm.exec('sudo', ['mkdir', '-p', m.path], { signal: AbortSignal.timeout(15000) });
    await vm.mount(m.path, await remoteFs(door('fs', '', m.path), log));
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
const [sock,port,tcp]=process.argv.slice(2);
let up=null,next=1;const conns=new Map();
const frame=(id,t,d)=>{const h=Buffer.alloc(9);h.writeUInt32BE(id,0);h[4]=t;h.writeUInt32BE(d?d.length:0,5);return d?Buffer.concat([h,d]):h};
net.createServer((u)=>{up=u;let buf=Buffer.alloc(0);
u.on('data',(x)=>{buf=Buffer.concat([buf,x]);while(buf.length>=9){const len=buf.readUInt32BE(5);if(buf.length<9+len)break;
const c=conns.get(buf.readUInt32BE(0)),t=buf[4],d=buf.subarray(9,9+len);buf=buf.subarray(9+len);if(!c)continue;if(t===1)c.write(d);else c.end();}});
u.on('close',()=>{if(up===u)up=null;for(const c of conns.values())c.destroy();conns.clear();});u.on('error',()=>{});}).listen(+port,'127.0.0.1');
try{fs.unlinkSync(sock)}catch{}
const on=(c)=>{if(!up){c.destroy();return;}const id=next++;conns.set(id,c);up.write(frame(id,0));
c.on('data',(d)=>{if(up)up.write(frame(id,1,d));});c.on('end',()=>{if(up)up.write(frame(id,2));});
c.on('close',()=>{conns.delete(id);});c.on('error',()=>{});};
net.createServer({allowHalfOpen:true},on).listen(sock);
if(tcp)net.createServer({allowHalfOpen:true},on).listen(+tcp,'127.0.0.1');`;


/** Connections programs in the box make to a socket file there, carried to the backend (../bridge.ts, `tunnel`). */
async function tunnel(m) {
  let line;
  try {
    const r = await vm.exec('sh', ['-c', 'printf %s "$CODE" > "$HOME/.yc-forward.js" && (nohup /usr/bin/node "$HOME/.yc-forward.js" "$SOCK" "$PORT" "$TCP" >/dev/null 2>&1 &) ; i=0; while [ ! -S "$SOCK" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done; [ -S "$SOCK" ]'],
      { env: { HOME: BOX_HOME, PATH, CODE: FORWARDER, SOCK: m.listen, PORT: String(m.port), TCP: String(m.port + TUNNEL_TCP_OFFSET) }, signal: AbortSignal.timeout(45000) });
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
    // What the script says before the backend's end is connected waits; `done` = the script has said all it will.
    // `said` keeps everything it said, to say it again on a new connection (below).
    const c = { ws: null, early: [], said: [], done: false, answered: false, tries: 0 }; open.set(id, c);
    const connect = () => {
      const ws = new WebSocket(door('tunnel', m.name)); ws.binaryType = 'arraybuffer'; c.ws = ws;
      ws.onopen = () => { for (const d of c.early) ws.send(d); c.early.length = 0; if (c.done) ws.close(); };
      ws.onmessage = (e) => { c.answered = true; put(id, 1, typeof e.data === 'string' ? new TextEncoder().encode(e.data) : new Uint8Array(e.data)); };
      ws.onclose = (e) => {
        // WHY a cut connection (code 1006, no goodbye) is dialled again: a hook script that is waiting for an answer
        // (a permission prompt on screen) lost its line when the app left the screen. Ending it there made Claude
        // Code fall back to its own prompt. The script's message is sent again, so the app asks again.
        if (e.code === 1006 && !c.answered && c.tries < 40 && open.get(id) === c) {
          c.tries++; c.early = c.said.slice();
          setTimeout(connect, 300);
          return;
        }
        // The backend finished with this connection (it answered, or had nothing to say): the script's socket is closed.
        open.delete(id); put(id, 2);
      };
    };
    connect();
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
        if (kind === 1) { c.said.push(data); if (c.ws.readyState === 1) c.ws.send(data); else c.early.push(data); }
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
  // WHY kept: what the backend sends while the box is still connecting (slower with several processors) used to
  // arrive before anything listened for it and was lost: sign-in then waited for a request that never came.
  const early = []; let hungUp = false;
  ws.onmessage = (e) => { early.push(e.data); };
  ws.onclose = () => { hungUp = true; };
  await new Promise((ok) => { ws.onopen = ok; ws.onerror = ok; });
  let conn;
  try { conn = await vm.connect(m.port); } catch (e) { log(`dial ${m.port} failed: ${String(e && e.message || e)}`); ws.close(); return; }
  const writer = conn.writable.getWriter();
  const pass = (d) => { writer.write(typeof d === 'string' ? new TextEncoder().encode(d) : new Uint8Array(d)).catch(() => { /* benign: the program closed first */ }); };
  for (const d of early) pass(d);
  ws.onmessage = (e) => pass(e.data);
  ws.onclose = () => { writer.close().catch(() => { /* benign */ }); };
  if (hungUp) ws.onclose();
  const reader = conn.readable.getReader();
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; if (ws.readyState === 1) ws.send(value); } } catch { /* the program's side broke off */ }
  if (ws.readyState === 1) ws.close();
}

/** One program on a terminal, for one session (../node-pty-box.ts is the other end and has the wire format).
 *  WHY the program outlives its connection: iOS cuts the connection when the app leaves the screen; the program is
 *  only paused. Its output waits in `unsent`, the connection is dialled again (`dial(true)`, from the control line
 *  coming back), and the session carries on. It is hung up only when the backend's end is really gone. */
function terminal(id) {
  let ws = null; let pty = null; let paused = false; let wake = null; const early = []; const unsent = [];
  let size = null; let over = false;
  const out = (x) => { if (ws && ws.readyState === 1) ws.send(x); else unsent.push(x); };
  const say = (o) => out(JSON.stringify(o));
  const hangUp = () => { terminals.delete(id); if (wake) wake(); if (pty && pty.exitCode === null) pty.close().catch(() => { /* benign: already gone */ }); };
  const act = (m) => {
    if (m.t === 'resize') { size = { cols: m.cols, rows: m.rows }; pty.resize(m.cols, m.rows); }
    else if (m.t === 'kill') pty.kill(m.signal || 'SIGHUP');
    else if (m.t === 'pause') paused = true;
    else if (m.t === 'resume') { paused = false; if (wake) { wake(); wake = null; } }
  };
  const start = async (m) => {
    size = { cols: m.cols, rows: m.rows };
    try {
      await syncClock('session start');
      pty = await vm.spawn(m.file, m.args || [], { cols: m.cols, rows: m.rows, cwd: m.cwd, env: m.env, term: 'xterm-256color' });
    } catch (e) { say({ t: 'error', message: `Could not start ${m.file}: ${String(e && e.message || e)}` }); over = true; terminals.delete(id); if (ws) ws.close(); return; }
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
        if (value && value.length) out(value);
      }
    } catch { /* the session failed; `ended` below says how */ }
    const how = await pty.ended.catch((e) => ({ type: 'lost', message: String(e && e.message || e) }));
    say({ t: 'exit', code: how.type === 'exit' ? how.code : 1, signal: how.type === 'signal' ? how.signal : 0 });
    over = true; terminals.delete(id);
    if (ws && ws.readyState === 1) ws.close();
  };
  const dial = (again) => {
    const s = new WebSocket(door('pty-box', id) + (again ? '&again=1' : '')); s.binaryType = 'arraybuffer'; ws = s;
    s.onopen = () => {
      for (const x of unsent.splice(0)) s.send(x);
      if (over) { s.close(); return; }
      // Back after a cut: output sent into the cut connection is lost, so the program is made to draw its screen
      // again (a terminal program redraws when its window changes size).
      if (again && pty && size && size.rows > 2) { pty.resize(size.cols, size.rows - 1); setTimeout(() => { if (pty && pty.exitCode === null) pty.resize(size.cols, size.rows); }, 150); }
    };
    s.onmessage = (e) => {
      if (!pty) {
        if (typeof e.data === 'string') { const m = JSON.parse(e.data); if (m.t === 'spawn') { start(m); return; } }
        early.push(e.data); return;
      }
      if (typeof e.data === 'string') act(JSON.parse(e.data)); else pty.write(new Uint8Array(e.data));
    };
    s.onclose = (e) => {
      if (ws !== s) return;
      ws = null;
      // Cut with no goodbye (1006) while the program runs: wait for the control line to come back and dial again.
      // Anything else is the backend's end closing (session ended, or it ended while we were away: 4001): the
      // program is hung up, as a closed terminal window would do.
      if (e.code === 1006 && !over && pty) return;
      hangUp();
    };
  };
  terminals.set(id, { dial });
  dial(false);
}
