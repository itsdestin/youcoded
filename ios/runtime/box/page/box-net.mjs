// box-net.mjs — the box's internet. A page cannot open a plain internet connection, so each one the box makes is
// handed to the app over a WebSocket to the phone itself (YouCoded/LabRelay.swift has the wire format and WHY).
// Names are looked up by the app too. `relayNet(port, token)` is what the engine takes as its network.
export function relayNet(port, token) {
  const net = {
    errors: 0,
    // The first few reasons a connection ended badly, with where it was going.
    why: [],
    connect(addr, ev) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
      ws.binaryType = 'arraybuffer';
      let open = false, closed = false, paused = false;
      const early = []; const held = [];
      const close = (err) => { if (closed) return; closed = true; if (err) { net.errors++; if (net.why.length < 5) net.why.push(`${addr.host}:${addr.port} ${err.message}`); } ev.onClose(err); };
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
  return net;
}
