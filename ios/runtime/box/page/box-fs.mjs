// box-fs.mjs — the box's view of a folder that lives OUTSIDE the box (on the phone: the app's home folder).
// WHY: the app's backend reads what Claude Code writes (chat history, settings, sign-in) straight off its own disk.
// Sharing that one folder with the box means none of those readers has to change. The engine asks this object for
// each file operation; each is sent over one WebSocket to whoever owns the real folder (desk/fs-server.mjs on a
// computer; the app's backend on the phone) and answered by id.
// Wire: one binary message each way = 4 bytes (length of the JSON head) + JSON head + raw bytes (file data, if any).
//   ask:    { id, op, ...arguments }       answer: { id, ok: value } or { id, err: 'ENOENT' }

/** Opens the connection and returns the file system object the engine mounts (see unkernel's `Fs`). */
export async function remoteFs(url) {
  const ws = new WebSocket(url); ws.binaryType = 'arraybuffer';
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('shared folder: cannot connect')); });
  const waiting = new Map(); let next = 1; const enc = new TextEncoder(); const dec = new TextDecoder();
  const stats = { calls: 0, ms: 0, bytesIn: 0, bytesOut: 0 };
  // WHY: a dropped connection must fail every waiting operation, or the box would hang on a file read forever.
  const drop = () => { for (const w of waiting.values()) w.no(fail('EIO')); waiting.clear(); };
  ws.onclose = drop; ws.onerror = drop;
  ws.onmessage = (e) => {
    const all = new Uint8Array(e.data); const n = new DataView(e.data).getUint32(0);
    const head = JSON.parse(dec.decode(all.subarray(4, 4 + n))); const w = waiting.get(head.id); if (!w) return;
    waiting.delete(head.id); stats.ms += performance.now() - w.at; stats.bytesIn += all.length - 4 - n;
    if (head.err) w.no(fail(head.err)); else w.ok(head.data ? all.subarray(4 + n) : head.ok);
  };
  const fail = (code) => Object.assign(new Error(code), { code });
  const ask = (op, args, data) => new Promise((ok, no) => {
    if (ws.readyState !== 1) return no(fail('EIO'));
    const id = next++; const head = enc.encode(JSON.stringify({ id, op, ...args }));
    const out = new Uint8Array(4 + head.length + (data ? data.length : 0));
    new DataView(out.buffer).setUint32(0, head.length); out.set(head, 4); if (data) out.set(data, 4 + head.length);
    waiting.set(id, { ok, no, at: performance.now() }); stats.calls++; stats.bytesOut += data ? data.length : 0; ws.send(out);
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
    close: () => ws.close(),
  };
}
