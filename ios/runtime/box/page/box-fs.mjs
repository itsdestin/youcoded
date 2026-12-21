// box-fs.mjs — the box's view of a folder that lives OUTSIDE the box (on the phone: the app's home folder).
// WHY: the app's backend reads what Claude Code writes (chat history, settings, sign-in) straight off its own disk.
// Sharing that one folder with the box means none of those readers has to change. The engine asks this object for
// each file operation; each is sent over one WebSocket to whoever owns the real folder (desk/fs-server.mjs on a
// computer; the app's backend on the phone) and answered by id.
// Wire: one binary message each way = 4 bytes (length of the JSON head) + JSON head + raw bytes (file data, if any).
//   ask:    { id, op, ...arguments }       answer: { id, ok: value } or { id, err: 'ENOENT' }

/** How long a cut connection is dialled again before the folder is given up (file operations then fail). */
const REDIAL_MS = 30000;

/** Opens the connection and returns the file system object the engine mounts (see unkernel's `Fs`).
 *  `onNote(line)` is told when the connection was cut and whether it came back. */
export async function remoteFs(url, onNote = () => {}) {
  // WHY the mount names itself (`m`): iOS cuts this connection whenever the app leaves the screen, while programs
  // in the box still have files open. The other end keeps those files for this name; here the connection is dialled
  // again and every request still unanswered is sent again (the other end does none of them twice).
  const name = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const dialTo = url + (url.includes('?') ? '&' : '?') + 'm=' + name;
  const waiting = new Map(); let next = 1; const enc = new TextEncoder(); const dec = new TextDecoder();
  const stats = { calls: 0, ms: 0, bytesIn: 0, bytesOut: 0, redials: 0 };
  const fail = (code) => Object.assign(new Error(code), { code });
  let ws = null; let dead = false; let closing = false;
  // WHY: a folder that cannot be reached again must fail every waiting operation, or the box would hang on a file
  // read forever.
  const giveUp = () => { dead = true; for (const w of waiting.values()) w.no(fail('EIO')); waiting.clear(); };
  const dial = () => new Promise((ok, no) => {
    const s = new WebSocket(dialTo); s.binaryType = 'arraybuffer';
    s.onopen = () => { ws = s; ok(); };
    s.onerror = () => no(new Error('shared folder: cannot connect'));
    s.onmessage = (e) => {
      const all = new Uint8Array(e.data); const n = new DataView(e.data).getUint32(0);
      const head = JSON.parse(dec.decode(all.subarray(4, 4 + n))); const w = waiting.get(head.id); if (!w) return;
      waiting.delete(head.id); stats.ms += performance.now() - w.at; stats.bytesIn += all.length - 4 - n;
      if (head.err) w.no(fail(head.err)); else w.ok(head.data ? all.subarray(4 + n) : head.ok);
    };
    s.onclose = () => { if (ws === s) { ws = null; if (!closing && !dead) redial(); } };
  });
  let redialling = false;
  const redial = async () => {
    if (redialling) return; redialling = true;
    const until = performance.now() + REDIAL_MS;
    onNote('shared folder: connection cut, dialling again');
    while (!ws && !closing && performance.now() < until) {
      try { await dial(); } catch { await new Promise((r) => setTimeout(r, 300)); }
    }
    redialling = false;
    if (closing) return;
    if (!ws) { onNote('shared folder: could not be reached again'); giveUp(); return; }
    stats.redials++;
    onNote(`shared folder: connected again (${waiting.size} request(s) sent again)`);
    for (const w of waiting.values()) ws.send(w.out);
  };
  await dial();
  const ask = (op, args, data) => new Promise((ok, no) => {
    if (dead || closing) return no(fail('EIO'));
    const id = next++; const head = enc.encode(JSON.stringify({ id, op, ...args }));
    const out = new Uint8Array(4 + head.length + (data ? data.length : 0));
    new DataView(out.buffer).setUint32(0, head.length); out.set(head, 4); if (data) out.set(data, 4 + head.length);
    // `out` is kept until answered, so it can be sent again; while the connection is being dialled it only waits.
    waiting.set(id, { ok, no, at: performance.now(), out }); stats.calls++; stats.bytesOut += data ? data.length : 0;
    if (ws && ws.readyState === 1) ws.send(out);
  });
  const file = (h) => ({
    read: (offset, length) => ask('read', { h, offset, length }),
    write: (offset, data) => ask('write', { h, offset }, data),
    getattr: () => ask('fgetattr', { h }),
    setattr: (attr) => ask('fsetattr', { h, attr }),
    fsync: () => ask('fsync', { h }),
    close: () => ask('close', { h }),
  });
  return {
    stats,
    getattr: (path) => ask('getattr', { path }),
    statfs: () => ask('statfs', {}),
    readdir: (path) => ask('readdir', { path }),
    open: async (path, flags) => file(await ask('open', { path, flags })),
    create: async (path, mode) => file(await ask('create', { path, mode })),
    mkdir: (path, mode) => ask('mkdir', { path, mode }),
    symlink: (path, target) => ask('symlink', { path, target }),
    readlink: (path) => ask('readlink', { path }),
    remove: (path, dir) => ask('remove', { path, dir }),
    rename: (from, to) => ask('rename', { from, to }),
    link: (target, path) => ask('link', { target, path }),
    setattr: (path, attr) => ask('setattr', { path, attr }),
    close: () => { closing = true; giveUp(); if (ws) ws.close(); },
  };
}
