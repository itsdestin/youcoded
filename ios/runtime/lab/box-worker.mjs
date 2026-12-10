// lab/box-worker.mjs — the background thread of lab/box.html: a Linux computer inside the page, and Claude Code in it.
//
// WHY (card #89): an iPhone app may not start programs, but code run by the phone's own web engine is allowed, and
// that engine is fast. So the experiment is a whole small Linux computer running inside a hidden page ("unkernel":
// Linux built for the web engine, with a translator for ordinary phone-chip programs), with Anthropic's unmodified
// Claude Code installed in it. This file measures, on the phone: does it start, how long each step takes, and how
// much memory is in use. The same steps ran on a computer first (desk/box-worker.mjs).
//
// The box's internet: a page cannot open a plain internet connection, so each one is handed to the app over a
// WebSocket to the phone itself (YouCoded/LabRelay.swift has the wire format). Names are looked up by the app too.
import { createKernel, checkSupport, loadKernelModule, bundledBoot, openDataDisk } from './uk/web.mjs';
import { remoteFs } from './box-fs.mjs';

const say = (o) => self.postMessage(o);
const q = new URLSearchParams(self.location.search);
const port = q.get('relay'); const token = q.get('token');
const t0 = performance.now();
const secs = (t) => Math.round((performance.now() - t) / 100) / 10;
let relayErrors = 0;
let shared = null; // the shared home folder, when `home=` asks for one (box-fs.mjs)
// The first few reasons a connection ended badly, with where it was going: build 16 counted three and could not say why.
const relayWhy = [];

const relay = {
  connect(addr, ev) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    ws.binaryType = 'arraybuffer';
    let open = false, closed = false, paused = false;
    const early = []; const held = [];
    const close = (err) => { if (closed) return; closed = true; if (err) { relayErrors++; if (relayWhy.length < 5) relayWhy.push(`${addr.host}:${addr.port} ${err.message}`); } ev.onClose(err); };
    // "ack" tells the app one piece reached the box, so it reads the next from the internet (LabRelay.swift: WHY "ack").
    const deliver = (d) => { ev.onData(d); if (ws.readyState === 1) ws.send('ack'); };
    ws.onopen = () => ws.send(`open ${token} ${addr.host} ${addr.port}`);
    ws.onmessage = (m) => {
      if (typeof m.data === 'string') {
        if (m.data === 'open') { open = true; ev.onConnect(); for (const d of early) ws.send(d); early.length = 0; }
        else if (m.data === 'end') { if (paused) held.push(null); else ev.onEnd(); }
        else if (m.data.startsWith('error:')) close(new Error(m.data.slice(6)));
        return;
      }
      const d = new Uint8Array(m.data);
      if (paused) held.push(d); else deliver(d);
    };
    ws.onclose = () => close(null);
    ws.onerror = () => close(new Error('the app\'s relay did not accept the connection'));
    return {
      write(d) { const c = d.slice(); if (open) ws.send(c); else early.push(c); },
      end() { if (open && ws.readyState === 1) ws.send('end'); },
      destroy() { closed = true; try { ws.close(); } catch { /* benign: already closed */ } },
      pause() { paused = true; },
      resume() {
        paused = false;
        while (held.length && !paused) { const d = held.shift(); if (d === null) ev.onEnd(); else deliver(d); }
      },
      get buffered() { return ws.bufferedAmount; },
    };
  },
  async lookup(name) {
    const r = await fetch('lookup?name=' + encodeURIComponent(name));
    const found = r.ok ? await r.json() : [];
    if (!found.length) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    return found;
  },
};

try {
  const support = await checkSupport();
  say({ support: support.ok, problems: support.problems, isolated: self.crossOriginIsolated === true });
  // WHY a disk (`disk=1`): without one, everything the box installs lives in its memory and is gone when the page
  // closes, so Claude Code (300 MB) would be downloaded at every start and count against the page's memory. The
  // disk is kept in the page's private storage on the phone (OPFS), which only a background thread may use.
  const kernel = await loadKernelModule(new URL('uk/unkernel.wasm', self.location.href));
  const disks = [];
  if (q.get('disk')) {
    const t = performance.now();
    const disk = await openDataDisk({ template: bundledBoot(kernel).datadisk, backend: 'opfs', size: Number(q.get("diskMB") || 4096) * 1048576 });
    disks.push(disk);
    say({ diskOpenedS: secs(t), persistent: disk.persistent === true, notice: disk.notice });
  }
  const vm = await createKernel({ kernel, distro: new URL('distro/alpine', self.location.href).href, net: relay, disks, memoryMiB: Number(q.get('mem') || 1280) });
  say({ kernelCreatedS: secs(t0) });
  // WHY `home=`: the folder the app keeps Claude Code's files in is shown to the box AT THE SAME PATH and made the
  // box's home, so a file path means the same thing to the app and to Claude Code (chat history, settings, hooks).
  if (q.get('home')) {
    const t = performance.now();
    shared = await remoteFs(`ws://127.0.0.1:${port}/fs?token=${token}`);
    await vm.mount(q.get('home'), shared);
    say({ homeMountedS: secs(t), home: q.get('home') });
  }
  if (q.get('term')) { await terminal(vm); }
  else {
  const run = async (label, cmd) => {
    const t = performance.now();
    try {
      const r = await vm.exec('sh', ['-lc', cmd], { timeout: 900000 });
      say({ label, s: secs(t), exit: r.exitCode, out: (r.stdout || '').slice(-300), err: (r.stderr || '').slice(-300), relayErrors });
    } catch (e) { say({ label, s: secs(t), failed: String(e && e.message || e).slice(0, 300), relayErrors }); }
  };
  const memory = "free -m | awk 'NR==2{print $3\" used, \"$5\" shared, \"$6\" cache, \"$7\" available\"}'";
  await run('uname', 'uname -a');
  await run('sum 1..1000000', "awk 'BEGIN{s=0;for(i=1;i<=1000000;i++)s+=i;print s}'");
  await run('memory at start', memory);
  await run('internet', 'wget -q -O /dev/null https://api.anthropic.com/; echo "wget exit $?"');
  await run('install claude', 'claude --version');
  await run('memory after install', memory);
  await run('claude -p hi', 'claude -p hi < /dev/null');
  await run('claude -p hi again', 'claude -p hi < /dev/null');
  await run('memory at end', memory);
  await run('disk', 'df -h / /data 2>&1 | tail -n 2; sync');
  }
} catch (e) { say({ threw: String(e && e.stack || e).slice(0, 600) }); }
say({ totalS: secs(t0), relayErrors, relayWhy, done: true });

/** Stage 5 (`term=1`, box-term.html): a login shell in the box on a terminal the page draws. The page sends what is
 *  typed ({in}) and the terminal's size ({size}); this sends what the box prints ({out}). Returns when the shell ends.
 *  `run=` is typed for the person once the shell is up (the test starts Claude Code so nobody has to type it). */
async function terminal(vm) {
  const size = { cols: Number(q.get('cols') || 80), rows: Number(q.get('rows') || 24) };
  // WHY: the box's Linux ships only BusyBox's small shell, and Claude Code refuses to run any command without bash
  // or zsh (on the phone, build 18: every command failed with "no shell"). Install bash once (plus git and curl,
  // which Claude Code reaches for constantly); with the lasting disk the install is kept, so later starts skip it.
  const tools = await vm.exec('sh', ['-c', 'command -v bash git curl >/dev/null 2>&1 && echo had || { sudo apk add --no-cache bash git curl >/dev/null 2>&1; command -v bash git curl >/dev/null 2>&1 && echo added || echo failed; }'], { timeout: 180000 })
    .then((r) => (r.stdout || '').trim() || 'failed', (e) => 'threw: ' + String(e && e.message || e));
  say({ tools, toolsS: secs(t0) });
  // SHELL names bash because Claude Code picks its command shell from it.
  const sh = await vm.spawn(undefined, [], { ...size, term: 'xterm-256color', env: { COLORTERM: 'truecolor', LANG: 'C.UTF-8', SHELL: '/bin/bash', ...(q.get('home') ? { HOME: q.get('home') } : {}) } });
  say({ shellStartedS: secs(t0) });
  self.onmessage = (e) => {
    const m = e.data || {};
    if (typeof m.in === 'string') sh.write(m.in).catch(() => { /* benign: the shell has ended; `ended` below reports it */ });
    else if (m.size) sh.resize(m.size[0], m.size[1]);
    else if (m.stats) vm.exec('sh', ['-c', "free -m | awk 'NR==2{print $3\" used, \"$5\" shared, \"$6\" cache, \"$7\" available\"}'; df -h /data 2>/dev/null | tail -n 1"], { timeout: 20000 })
      .then((r) => say({ stats: (r.stdout || '').trim(), relayErrors, relayWhy, shared: shared && shared.stats }), (e2) => say({ statsFailed: String(e2 && e2.message || e2) }));
  };
  if (q.get('run')) await sh.write(q.get('run') + '\n');
  const reader = sh.output.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.length) self.postMessage({ out: value });
  }
  const how = await sh.ended.catch((e) => ({ failed: String(e && e.message || e) }));
  say({ shellEnded: how });
  // Everything written so far reaches the disk before the page goes away.
  await vm.exec('sync', [], { timeout: 20000 }).catch(() => { /* benign: the box is already going down */ });
}
