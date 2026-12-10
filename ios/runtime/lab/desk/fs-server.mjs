// desk/fs-server.mjs — the owner's side of the box's shared folder (the box's side is ../box-fs.mjs, which has the
// wire format). Written to run on Node 18 with nothing but `fs`, because on the phone this same job belongs to the
// app's backend. `serveFs(ws, root)` answers one WebSocket's requests against the real folder `root`.
import fs from 'node:fs'; import path from 'node:path';
const P = fs.promises;

export function serveFs(ws, root) {
  const open = new Map(); let nextHandle = 1;
  // WHY: the box may only ever name files INSIDE the shared folder. Paths arrive absolute and normalised
  // ("/a/b"); anything that would climb out is refused rather than trusted.
  const real = (p) => { const r = path.join(root, p); if (r !== root && !r.startsWith(root + path.sep)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return r; };
  const attr = (s) => ({ type: s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'symlink' : 'file', mode: s.mode & 0o7777, size: s.size, nlink: s.nlink, atimeMs: s.atimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, ino: String(s.ino) });
  const setattr = async (target, a, isHandle) => {
    if (a.mode != null) await (isHandle ? target.chmod(a.mode) : P.chmod(target, a.mode));
    if (a.size != null) await (isHandle ? target.truncate(a.size) : P.truncate(target, a.size));
    if (a.atimeMs != null || a.mtimeMs != null) {
      const s = await (isHandle ? target.stat() : P.stat(target));
      const at = (a.atimeMs ?? s.atimeMs) / 1000, mt = (a.mtimeMs ?? s.mtimeMs) / 1000;
      await (isHandle ? target.utimes(at, mt) : P.utimes(target, at, mt));
    }
    // uid/gid are ignored on purpose: the box's user and the folder's owner are different worlds.
  };
  const ops = {
    getattr: async (m) => attr(await P.lstat(real(m.path))),
    readdir: async (m) => (await P.readdir(real(m.path), { withFileTypes: true })).map((d) => ({ name: d.name, type: d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'file' })),
    open: async (m) => {
      const f = m.flags; const how = (f.write ? (f.read ? fs.constants.O_RDWR : fs.constants.O_WRONLY) : fs.constants.O_RDONLY) | (f.truncate ? fs.constants.O_TRUNC : 0);
      // Append is done by the box naming the offset, so O_APPEND is left out: with it, Linux ignores the offset.
      const h = nextHandle++; open.set(h, await P.open(real(m.path), how)); return h;
    },
    create: async (m) => { const h = nextHandle++; open.set(h, await P.open(real(m.path), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, m.mode)); return h; },
    read: async (m) => { const b = Buffer.alloc(m.length); const { bytesRead } = await open.get(m.h).read(b, 0, m.length, m.offset); return b.subarray(0, bytesRead); },
    write: async (m, data) => (await open.get(m.h).write(data, 0, data.length, m.offset)).bytesWritten,
    fgetattr: async (m) => attr(await open.get(m.h).stat()),
    fsetattr: async (m) => setattr(open.get(m.h), m.attr, true),
    fsync: async (m) => open.get(m.h).sync(),
    close: async (m) => { const f = open.get(m.h); open.delete(m.h); await f?.close(); },
    mkdir: async (m) => P.mkdir(real(m.path), { mode: m.mode }),
    symlink: async (m) => P.symlink(m.target, real(m.path)),
    readlink: async (m) => P.readlink(real(m.path)),
    remove: async (m) => (m.dir ? P.rmdir(real(m.path)) : P.unlink(real(m.path))),
    rename: async (m) => P.rename(real(m.from), real(m.to)),
    link: async (m) => P.link(real(m.target), real(m.path)),
    setattr: async (m) => setattr(real(m.path), m.attr, false),
  };
  ws.on('message', async (raw) => {
    const n = raw.readUInt32BE(0); const m = JSON.parse(raw.subarray(4, 4 + n).toString()); const data = raw.subarray(4 + n);
    let head, body = null;
    try {
      if (!ops[m.op] || (['read', 'write', 'fgetattr', 'fsetattr', 'fsync'].includes(m.op) && !open.has(m.h))) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
      const v = await ops[m.op](m, data);
      if (Buffer.isBuffer(v)) { head = { id: m.id, data: true }; body = v; } else head = { id: m.id, ok: v ?? null };
    } catch (e) { head = { id: m.id, err: (e && e.code) || 'EIO' }; }
    const h = Buffer.from(JSON.stringify(head)); const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
    try { ws.send(Buffer.concat(body ? [len, h, body] : [len, h])); } catch { /* benign: the box's page already left */ }
  });
  // Files the box left open are closed with its connection, so nothing stays held on the real disk.
  ws.on('close', () => { for (const f of open.values()) f.close().catch(() => { /* benign: already closed */ }); open.clear(); });
}
