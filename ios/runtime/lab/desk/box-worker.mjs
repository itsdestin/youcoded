
// Test 2c: the Linux box inside a real web page, its internet carried by a local relay (the stand-in for the app).
import { createKernel, checkSupport } from '/uk/web.mjs';
const say = (o) => self.postMessage(o);
const q = new URLSearchParams(self.location.search);
const t0 = performance.now(); const secs = (t) => Math.round((performance.now() - t) / 100) / 10;

/** The box's TCP connections and name lookups, each carried to the relay over one WebSocket. */
const relay = {
  connect(addr, ev) {
    const ws = new WebSocket(`ws://${location.host}/tcp?host=${encodeURIComponent(addr.host)}&port=${addr.port}`);
    ws.binaryType = 'arraybuffer';
    let open = false, closed = false, paused = false; const early = []; const held = [];
    const close = (err) => { if (closed) return; closed = true; ev.onClose(err); };
    ws.onmessage = (m) => {
      if (typeof m.data === 'string') { if (m.data === 'open') { open = true; ev.onConnect(); for (const d of early) ws.send(d); early.length = 0; } else if (m.data === 'end') ev.onEnd(); else if (m.data.startsWith('error:')) close(new Error(m.data.slice(6))); return; }
      const d = new Uint8Array(m.data); if (paused) held.push(d); else ev.onData(d);
    };
    ws.onclose = () => close(null);
    ws.onerror = () => close(new Error('relay connection failed'));
    return {
      write(d) { const c = d.slice(); if (open) ws.send(c); else early.push(c); },
      end() { if (open && ws.readyState === 1) ws.send('end'); },
      destroy() { closed = true; try { ws.close(); } catch {} },
      pause() { paused = true; },
      resume() { paused = false; while (held.length && !paused) ev.onData(held.shift()); },
      get buffered() { return ws.bufferedAmount; },
    };
  },
  async lookup(name) {
    const r = await fetch('/lookup?name=' + encodeURIComponent(name));
    if (!r.ok) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    return r.json();
  },
};

try {
  const support = await checkSupport();
  say({ support: support.ok, problems: support.problems, isolated: self.crossOriginIsolated });
  const vm = await createKernel({ distro: '/distro/alpine', net: relay, memoryMiB: Number(q.get('mem') || 1280) });
  say({ kernelCreatedS: secs(t0) });
  const run = async (label, cmd) => {
    const t = performance.now();
    try { const r = await vm.exec('sh', ['-lc', cmd], { timeout: 900000 }); say({ label, s: secs(t), exit: r.exitCode, out: (r.stdout || '').slice(-200), err: (r.stderr || '').slice(-200) }); }
    catch (e) { say({ label, s: secs(t), failed: String(e && e.message || e).slice(0, 300) }); }
  };
  await run('uname', 'uname -m');
  await run('install claude', 'claude --version');
  await run('claude -p hi', 'claude -p hi < /dev/null');
  await run('claude -p hi again', 'claude -p hi < /dev/null');
  await run('free', "free -m | awk 'NR==2{print $3\" used, \"$5\" shared, \"$6\" cache\"}'");
  say({ jsHeapMB: null });
} catch (e) { say({ threw: String(e && e.stack || e).slice(0, 500) }); }
say({ done: true });
