// fs-server.ts — the app's side of the box's shared folder (the box's side is page/box-fs.mjs, which has the wire
// format). `serveFs(ws, root)` answers one WebSocket's file requests against the real folder `root`.
//
// WHY the box shares a folder at all: the backend reads what Claude Code writes (chat history, settings, sign-in)
// straight off its own disk. With Claude Code's home folder being the app's real one, none of those readers change.
import fs from 'fs';
import path from 'path';

const P = fs.promises;
type Msg = Record<string, any>;
/** The small part of a WebSocket this needs (the `ws` package's, on the backend). */
export interface FsSocket { on(ev: 'message', cb: (raw: Buffer) => void): void; on(ev: 'close', cb: () => void): void; send(data: Buffer): void }

const refuse = (code: string) => Object.assign(new Error(code), { code });

export function serveFs(ws: FsSocket, root: string): void {
  const open = new Map<number, fs.promises.FileHandle>();
  let nextHandle = 1;
  // WHY: the box may only ever name files INSIDE the shared folder. Paths arrive absolute and normalised ("/a/b");
  // anything that would climb out is refused rather than trusted.
  const real = (p: string) => {
    const r = path.join(root, p);
    if (r !== root && !r.startsWith(root + path.sep)) throw refuse('EACCES');
    return r;
  };
  const attr = (s: fs.Stats) => ({
    type: s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'symlink' : 'file', mode: s.mode & 0o7777, size: s.size,
    nlink: s.nlink, atimeMs: s.atimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, ino: String(s.ino),
  });
  const setattr = async (target: string | fs.promises.FileHandle, a: Msg) => {
    const byPath = typeof target === 'string';
    if (a.mode != null) await (byPath ? P.chmod(target, a.mode) : target.chmod(a.mode));
    if (a.size != null) await (byPath ? P.truncate(target, a.size) : target.truncate(a.size));
    if (a.atimeMs != null || a.mtimeMs != null) {
      const s = await (byPath ? P.stat(target) : target.stat());
      const at = (a.atimeMs ?? s.atimeMs) / 1000, mt = (a.mtimeMs ?? s.mtimeMs) / 1000;
      await (byPath ? P.utimes(target, at, mt) : target.utimes(at, mt));
    }
    // uid/gid are ignored on purpose: the box's user and the folder's owner are different worlds.
  };
  const handle = (m: Msg) => { const f = open.get(m.h); if (!f) throw refuse('EBADF'); return f; };
  const ops: Record<string, (m: Msg, data: Buffer) => Promise<unknown>> = {
    getattr: async (m) => attr(await P.lstat(real(m.path))),
    // WHY (Destin's iPhone, build 24: "the device is out of disk space ... 0 MB free"): with no answer here the
    // shared folder told the box it had no room at all, so npm and other installers refused to start. This is
    // the real folder's real free space.
    statfs: async () => {
      const s = await P.statfs(root);
      return { bsize: s.bsize, blocks: s.blocks, bfree: s.bfree, bavail: s.bavail, files: s.files, ffree: s.ffree };
    },
    readdir: async (m) => (await P.readdir(real(m.path), { withFileTypes: true }))
      .map((d) => ({ name: d.name, type: d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'file' })),
    open: async (m) => {
      const f = m.flags;
      // Append is done by the box naming the offset, so O_APPEND is left out: with it, the offset would be ignored.
      const how = (f.write ? (f.read ? fs.constants.O_RDWR : fs.constants.O_WRONLY) : fs.constants.O_RDONLY) | (f.truncate ? fs.constants.O_TRUNC : 0);
      const h = nextHandle++; open.set(h, await P.open(real(m.path), how)); return h;
    },
    create: async (m) => { const h = nextHandle++; open.set(h, await P.open(real(m.path), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, m.mode)); return h; },
    read: async (m) => { const b = Buffer.alloc(m.length); const { bytesRead } = await handle(m).read(b, 0, m.length, m.offset); return b.subarray(0, bytesRead); },
    write: async (m, data) => (await handle(m).write(data, 0, data.length, m.offset)).bytesWritten,
    fgetattr: async (m) => attr(await handle(m).stat()),
    fsetattr: async (m) => setattr(handle(m), m.attr),
    fsync: async (m) => handle(m).sync(),
    close: async (m) => { const f = open.get(m.h); open.delete(m.h); await f?.close(); },
    mkdir: async (m) => P.mkdir(real(m.path), { mode: m.mode }),
    symlink: async (m) => P.symlink(m.target, real(m.path)),
    readlink: async (m) => P.readlink(real(m.path)),
    remove: async (m) => (m.dir ? P.rmdir(real(m.path)) : P.unlink(real(m.path))),
    rename: async (m) => P.rename(real(m.from), real(m.to)),
    link: async (m) => P.link(real(m.target), real(m.path)),
    setattr: async (m) => setattr(real(m.path), m.attr),
  };
  ws.on('message', (raw: Buffer) => {
    void (async () => {
      let head: Msg; let body: Buffer | null = null; let id = 0;
      try {
        const n = raw.readUInt32BE(0); const m = JSON.parse(raw.subarray(4, 4 + n).toString()) as Msg; id = m.id;
        const op = ops[m.op]; if (!op) throw refuse('ENOSYS');
        const v = await op(m, raw.subarray(4 + n));
        if (Buffer.isBuffer(v)) { head = { id, data: true }; body = v; } else head = { id, ok: v ?? null };
      } catch (e) { head = { id, err: (e as { code?: string })?.code || 'EIO' }; }
      const h = Buffer.from(JSON.stringify(head)); const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
      try { ws.send(Buffer.concat(body ? [len, h, body] : [len, h])); } catch { /* benign: the box's page already left */ }
    })();
  });
  // Files the box left open are closed with its connection, so nothing stays held on the real disk.
  ws.on('close', () => { for (const f of open.values()) f.close().catch(() => { /* benign: already closed */ }); open.clear(); });
}
