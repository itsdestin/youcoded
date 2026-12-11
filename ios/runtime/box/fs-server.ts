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

/** One mounted folder's lasting state. WHY it outlives a connection: iOS cuts the box's connections when the app
 *  leaves the screen, while programs in the box keep their files open; the page dials again and carries on. */
export interface FsMount {
  root: string;
  open: Map<number, fs.promises.FileHandle>;
  nextHandle: number;
  /** The connection answers go to now (an answer worked out for a cut connection goes to the one that replaced it). */
  ws: FsSocket | null;
  /** Requests already taken, by id: one asked again after a cut is not done twice (a second "create" would fail
   *  with "exists"). Small answers are kept to be sent again; a big one (file data) is read again instead. */
  seen: Map<number, Promise<Buffer | null>>;
  end(): void;
}
export function newFsMount(root: string): FsMount {
  const m: FsMount = { root, open: new Map(), nextHandle: 1, ws: null, seen: new Map(), end: () => {
    for (const f of m.open.values()) f.close().catch(() => { /* benign: already closed */ });
    m.open.clear(); m.seen.clear(); m.ws = null;
  } };
  return m;
}
const SEEN_MAX = 512; const KEEP_BYTES = 16 * 1024;

/** Answer one connection's requests for a mount. `single`: the mount lives no longer than this connection. */
export function serveFs(ws: FsSocket, mount: FsMount, single = true): void {
  const { root, open } = mount;
  mount.ws = ws;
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
      const h = mount.nextHandle++; open.set(h, await P.open(real(m.path), how)); return h;
    },
    create: async (m) => { const h = mount.nextHandle++; open.set(h, await P.open(real(m.path), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, m.mode)); return h; },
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
  const answer = async (raw: Buffer): Promise<Buffer> => {
    let head: Msg; let body: Buffer | null = null; let id = 0;
    try {
      const n = raw.readUInt32BE(0); const m = JSON.parse(raw.subarray(4, 4 + n).toString()) as Msg; id = m.id;
      const op = ops[m.op]; if (!op) throw refuse('ENOSYS');
      const v = await op(m, raw.subarray(4 + n));
      if (Buffer.isBuffer(v)) { head = { id, data: true }; body = v; } else head = { id, ok: v ?? null };
    } catch (e) { head = { id, err: (e as { code?: string })?.code || 'EIO' }; }
    const h = Buffer.from(JSON.stringify(head)); const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
    return Buffer.concat(body ? [len, h, body] : [len, h]);
  };
  const send = (out: Buffer) => { try { mount.ws?.send(out); } catch { /* benign: the box's page already left */ } };
  ws.on('message', (raw: Buffer) => {
    let id = 0;
    try { id = (JSON.parse(raw.subarray(4, 4 + raw.readUInt32BE(0)).toString()) as Msg).id; } catch { /* answered as EIO below */ }
    // Asked before (the page sends unanswered requests again after a cut): the first asking's answer is the answer.
    const before = id ? mount.seen.get(id) : undefined;
    if (before) { void before.then((kept) => kept ? send(kept) : answer(raw).then(send)); return; }
    const work = answer(raw);
    if (id) {
      mount.seen.set(id, work.then((out) => (out.length <= KEEP_BYTES ? out : null)));
      if (mount.seen.size > SEEN_MAX) mount.seen.delete(mount.seen.keys().next().value as number);
    }
    void work.then(send);
  });
  ws.on('close', () => {
    if (mount.ws === ws) mount.ws = null;
    // Files the box left open are closed with a one-connection mount, so nothing stays held on the real disk. A
    // lasting mount is ended by the bridge, when the box itself is gone.
    if (single) mount.end();
  });
}
