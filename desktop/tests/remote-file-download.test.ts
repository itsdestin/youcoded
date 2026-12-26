// Downloading a file from the computer to a phone over remote access: the phone asks for a short-lived
// link, then saves the file with a plain HTTP GET (never shown, resumable). Everything here goes through
// the real route handler on a real loopback server and real files; the phone is Node's own fetch.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), on: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: vi.fn(() => []) }),
  shell: { openExternal: vi.fn() },
  webContents: { getAllWebContents: vi.fn(() => []) },
}));

import { DOWNLOAD_TOKEN_TTL_MS, MAX_LIVE_STREAMS_PER_SOCKET, MAX_TOKENS_PER_DEVICE } from '../src/main/remote-download';
import { BIG_BYTES, ODD_NAME, canSymlink, createRig, openStream, phone, posix, serveWith, writeSidecar, type DownloadRig } from './helpers/remote-download-host';

let rig: DownloadRig;
const f = (name: string) => path.join(rig.root, name);
const secretFile = () => path.join(rig.secretDir, '.ssh', 'id_rsa');
const get = async (url: string, headers: Record<string, string> = {}) => {
  const res = await fetch(url, { headers });
  return { res, body: Buffer.from(await res.arrayBuffer()) };
};

beforeAll(async () => { rig = await createRig(); });
afterAll(async () => { await rig.dispose(); });
beforeEach(() => { rig.revoked.clear(); });

describe('asking for a link', () => {
  it('a file in a known folder gets a relative link with its name and size', async () => {
    const res: any = await rig.downloads.mint({ absolutePath: f('notes.md') }, phone);
    expect(res).toMatchObject({ ok: true, name: 'notes.md', sizeBytes: 5000 });
    expect(res.url).toMatch(/^\/download\/[A-Za-z0-9_-]{43}\/notes\.md$/);
  });

  // WHY each code: the phone's notice names the real cause and must never guess one.
  it('every refusal carries its own cause', async () => {
    const dir = f('a-folder');
    fs.mkdirSync(dir);
    const zeroIno = rig.makeDownloads({ statForMint: async (fh) => Object.assign(await fh.stat({ bigint: true }), { ino: 0n }) });
    const cases: Array<[string, Promise<any>, string | null]> = [
      ['outside every folder', rig.mint(path.join(rig.stray, 'unlisted.md')), 'outside-roots'],
      ['a private key', rig.mint(secretFile()), 'sensitive'],
      ['a missing file', rig.mint(f('gone.md')), 'orphan'],
      ['no path', rig.mint('' as any), null],
      ['a folder', rig.mint(dir), posix ? 'not-a-file' : null],
      ['a file with no stable identity', rig.mint(f('notes.md'), {}, zeroIno), 'not-allowed'],
    ];
    for (const [what, run, error] of cases) {
      const got = await run;
      expect(got.ok, what).toBe(false);
      if (error) expect(got.error, what).toBe(error);
    }
    fs.rmdirSync(dir);
  });

  it.skipIf(!canSymlink)('a link under a known folder that leads to a secret is refused on the real path', async () => {
    const link = f('looks-fine.txt');
    fs.symlinkSync(secretFile(), link);
    try { expect(await rig.mint(link)).toMatchObject({ ok: false, error: 'sensitive' }); } finally { fs.unlinkSync(link); }
  });

  it.skipIf(!posix)('a pipe is refused as not-a-file, and one swapped in after the link was made answers 404 at once', async () => {
    const fifo = f('a-pipe');
    execFileSync('mkfifo', [fifo]);
    try { expect(await rig.mint(fifo)).toMatchObject({ ok: false, error: 'not-a-file' }); } finally { fs.unlinkSync(fifo); }

    const file = f('pipe-swap.txt');
    fs.writeFileSync(file, 'ordinary');
    const { url } = await rig.mint(file);
    fs.unlinkSync(file);
    execFileSync('mkfifo', [file]);
    let status: number | null = null;
    const pending = fetch(url).then(async (r) => { status = r.status; await r.arrayBuffer(); }).catch(() => {});
    try {
      // WHY: opening a pipe would wait for a writer on a shared file thread and stall every file read.
      await vi.waitFor(() => expect(status).toBe(404));
    } finally {
      try { fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch { /* no reader waiting */ }
      await pending;
      fs.unlinkSync(file);
    }
  });

  it('a file the project records as its own is allowed even in a folder the computer does not show, and only that file', async () => {
    const tracked = await rig.mint(path.join(rig.stray, 'notes', 'tracked.md'), { projectRoot: rig.stray, artifactId: 'art-1' });
    expect(tracked.ok).toBe(true);
    const { res, body } = await get(tracked.url);
    expect(res.status).toBe(200);
    expect(body.toString()).toBe('tracked by a session');
    expect(await rig.mint(path.join(rig.stray, 'unlisted.md'), { projectRoot: rig.stray, artifactId: 'art-1' })).toMatchObject({ ok: false, error: 'outside-roots' });
  });

  it('a record pointing out with ../ is judged at its real location: a trusted one downloads, a refused one does not', async () => {
    // A project under HOME (only those vouch for ../ records).
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(process.env.HOME!, 'yc-dl-dotdot-')));
    try {
      fs.writeFileSync(path.join(proj, 'here.md'), 'judged');
      writeSidecar(proj, [
        { id: 'ok', path: 'here.md', kind: 'external', absolutePath: 'sub/../here.md' },
        { id: 'far', path: 'unlisted.md', kind: 'external', absolutePath: path.relative(proj, path.join(rig.stray, 'unlisted.md')) },
      ]);
      const ok = await rig.mint(path.join(proj, 'here.md'), { projectRoot: proj, artifactId: 'ok' });
      expect(ok.ok).toBe(true);
      expect((await get(ok.url)).body.toString()).toBe('judged');
      expect((await rig.mint(path.join(rig.stray, 'unlisted.md'), { projectRoot: proj, artifactId: 'far' })).ok).toBe(false);
    } finally { fs.rmSync(proj, { recursive: true, force: true, maxRetries: 3 }); }
  });

  it("the Android app's own page gets its own key file through the link it was given; a paired screen gets no link", async () => {
    fs.writeFileSync(f('own.pem'), 'MINE');
    expect(await rig.mint(f('own.pem'))).toMatchObject({ ok: false, error: 'kept-on-computer' });
    const link = await rig.mint(f('own.pem'), { owner: true });
    const got = await get(link.url);
    expect(got.res.status).toBe(200);
    expect(got.body.toString()).toBe('MINE');
    fs.rmSync(f('own.pem'));
  });

  it("through the computer: an open chat's folder downloads its files; an unknown folder's record grants nothing", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dl-session-')));
    try {
      fs.writeFileSync(path.join(dir, 'todo.md'), 'from a live session');
      fs.writeFileSync(path.join(dir, 'untracked.md'), 'never recorded');
      writeSidecar(dir, [{ id: 'rec-todo', path: 'todo.md' }]);
      const { ask } = rig.wsPhone([{ id: 's-live', name: 'live', cwd: dir, status: 'active' }]);
      expect(await ask({ absolutePath: path.join(dir, 'untracked.md') })).toMatchObject({ ok: true });
      // The phone cannot name its own folders.
      expect(await ask({ absolutePath: path.join(rig.stray, 'notes', 'tracked.md'), chatRoots: [rig.stray] })).toMatchObject({ ok: false, error: 'outside-roots' });
      expect(await ask({ absolutePath: path.join(dir, 'todo.md'), projectRoot: dir, artifactId: 'rec-todo' })).toMatchObject({ ok: true, name: 'todo.md' });
      // A record in a folder the computer never showed is ignored; the path alone decides.
      expect(await ask({ absolutePath: path.join(rig.stray, 'notes', 'tracked.md'), projectRoot: rig.stray, artifactId: 'art-1' })).toMatchObject({ ok: false, error: 'outside-roots' });
      // A malformed record is ignored too, and the file still downloads on its own merits.
      expect(await ask({ absolutePath: f('notes.md'), projectRoot: 42, artifactId: 'x' })).toMatchObject({ ok: true });
    } finally { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

describe('what the phone receives', () => {
  it('an .html file is only ever saved: attachment, no sniffing, no caching, body intact', async () => {
    const { res, body } = await get((await rig.mint(f('page.html'))).url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="page\.html"; filename\*=UTF-8''page\.html$/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(body.toString()).toBe('<script>alert(1)</script>');
    // What a download manager needs to resume later.
    const full = await get((await rig.mint(f('notes.md'))).url);
    expect(full.res.headers.get('accept-ranges')).toBe('bytes');
    expect(full.res.headers.get('content-length')).toBe('5000');
    expect(full.res.headers.get('etag')).toMatch(/^"\d+-\d+-5000-\d+"$/);
    expect(new Date(full.res.headers.get('last-modified')!).getTime()).toBeGreaterThan(0);
  });

  it('odd file names cannot break out of the header and the real name rides percent-encoded', async () => {
    // WHY two spellings: `*` is illegal in an NTFS name; the quote, space and parentheses still prove the encoding everywhere.
    const quotedName = posix ? "Destin's (1)*.txt" : "Destin's (1).txt";
    fs.writeFileSync(f(quotedName), 'q');
    const odd = await get((await rig.mint(f(ODD_NAME))).url);
    const cd = odd.res.headers.get('content-disposition')!;
    expect(cd).not.toMatch(/[\r\n]/);
    expect(/filename="([^"]*)"/.exec(cd)![1]).not.toMatch(/["\\\u0000-\u001f\u007f-￿]/);
    expect(cd).toContain(`filename*=UTF-8''${encodeURIComponent(ODD_NAME)}`);
    expect(odd.body.toString()).toBe('odd name');
    const quoted = await get((await rig.mint(f(quotedName))).url);
    expect(quoted.res.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent(quotedName).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`);
  });

  it('a 60 MB file downloads whole', async () => {
    const { url, sizeBytes } = await rig.mint(f('big.bin'));
    expect(sizeBytes).toBe(BIG_BYTES);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    let received = 0;
    for await (const chunk of res.body as any) received += (chunk as Uint8Array).byteLength;
    expect(received).toBe(BIG_BYTES);
  });

  it('a paused download resumes byte-exact, and every stale or odd resume gets the whole file or a refusal, never a wrong slice', async () => {
    const { url } = await rig.mint(f('notes.md'));
    const first = await get(url, { Range: 'bytes=0-1999' });
    expect(first.res.status).toBe(206);
    expect(first.res.headers.get('content-range')).toBe('bytes 0-1999/5000');
    const etag = first.res.headers.get('etag')!;
    const rest = await get(url, { Range: 'bytes=2000-', 'If-Range': etag });
    expect(rest.res.status).toBe(206);
    expect(rest.res.headers.get('content-range')).toBe('bytes 2000-4999/5000');
    expect(Buffer.concat([first.body, rest.body]).equals(fs.readFileSync(f('notes.md')))).toBe(true);
    // Suffix range: the last 100 bytes.
    expect((await get(url, { Range: 'bytes=-100' })).res.headers.get('content-range')).toBe('bytes 4900-4999/5000');

    const lastModified = first.res.headers.get('last-modified')!;
    // Only the ETag counts for If-Range (a date has one-second resolution); an inverted range is ignored.
    for (const headers of [{ Range: 'bytes=2000-', 'If-Range': '"not-the-etag"' }, { Range: 'bytes=2000-', 'If-Range': lastModified }, { Range: 'bytes=5-3' }] as Array<Record<string, string>>) {
      const got = await get(url, headers);
      expect([got.res.status, got.body.length], JSON.stringify(headers)).toEqual([200, 5000]);
    }
    const unsat = await get(url, { Range: 'bytes=5000-' });
    expect(unsat.res.status).toBe(416);
    expect(unsat.res.headers.get('content-range')).toBe('bytes */5000');

    // A resume against a different version of the file is refused, never stitched.
    const stale = await get(url, { Range: 'bytes=10-', 'If-Match': '"an-older-version"' });
    expect([stale.res.status, stale.body.length]).toEqual([412, 0]);
    expect((await get(url, { Range: 'bytes=10-', 'If-Match': etag })).res.status).toBe(206);
  });
});

describe('how long a link lives', () => {
  it('an unknown or malformed link answers an empty 404 while other paths still reach the app', async () => {
    for (const p of [`/download/${'A'.repeat(43)}/x.bin`, `/download/${'A'.repeat(43)}/a/b`]) {
      const { res, body } = await get(rig.origin + p);
      expect([res.status, body.length], p).toEqual([404, 0]);
    }
    const page = await fetch(`${rig.origin}/downloads-are-not-this`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('YouCoded');
  });

  it('a link dies after five idle minutes, every successful GET renews it, and a failed request does not', async () => {
    const { url } = await rig.mint(f('notes.md'));
    rig.clock.t += DOWNLOAD_TOKEN_TTL_MS - 60_000;
    expect((await get(url)).res.status).toBe(200);          // renews
    rig.clock.t += DOWNLOAD_TOKEN_TTL_MS - 60_000;          // 8 min since mint, 4 since the GET
    expect((await get(url)).res.status).toBe(200);
    rig.clock.t += DOWNLOAD_TOKEN_TTL_MS - 1000;
    expect((await get(url, { Range: 'bytes=99999-' })).res.status).toBe(416);   // refused: no renewal
    rig.clock.t += 2000;
    const dead = await get(url);
    expect([dead.res.status, dead.body.length]).toEqual([404, 0]);
  });

  it('a link stays alive five minutes after a transfer ENDS, so a long download that drops can resume', async () => {
    const s = await rig.ownServer();
    try {
      const minted = await s.mint(f('big.bin'), { deviceId: 'phone-long', socketId: 'sock-long' });
      const stream = await openStream(minted.url);
      expect(s.dl.liveStreams('sock-long')).toBe(1);
      rig.clock.t += DOWNLOAD_TOKEN_TTL_MS - 1000;
      stream.req.destroy();                                  // the network drops
      await vi.waitFor(() => expect(s.dl.liveStreams('sock-long')).toBe(0));
      rig.clock.t += 2000;
      expect((await get(minted.url, { Range: 'bytes=0-9' })).res.status).toBe(206);
    } finally { await s.close(); }
  });

  it('removing a device kills its links and ends a download already streaming; a host restart kills every link', async () => {
    const { url } = await rig.mint(f('notes.md'));
    rig.revoked.add(phone.deviceId);
    expect((await get(url)).res.status).toBe(404);
    rig.revoked.clear();
    const { url: url2 } = await rig.mint(f('notes.md'));
    rig.downloads.revokeDevice(phone.deviceId);
    expect((await get(url2)).res.status).toBe(404);

    const restarted = await rig.ownServer();
    const s = await rig.ownServer();
    try {
      const who = { deviceId: 'phone-removed', socketId: 'sock-removed' };
      const minted = await s.mint(f('big.bin'), who);
      const stream = await openStream(minted.url);
      let ended = false;
      stream.res.on('close', () => { ended = true; });
      stream.res.on('error', () => { /* the host hung up, which is the point */ });
      // WHY resume: an unread 60 MB response sits paused and 'close' never fires until it is consumed.
      stream.res.resume();
      s.dl.revokeDevice(who.deviceId);
      await vi.waitFor(() => { expect(s.dl.liveStreams(who.socketId)).toBe(0); expect(ended).toBe(true); });

      // Tokens live in memory: a new instance is what a restarted host has.
      expect((await get(minted.url.replace(s.origin, restarted.origin))).res.status).toBe(404);
      expect((await get((await restarted.mint(f('notes.md'))).url)).res.status).toBe(200);
    } finally { await s.close(); await restarted.close(); }
  });

  it('one device holds at most MAX_TOKENS_PER_DEVICE links, the oldest goes first, and a link mid-download is never the one dropped', async () => {
    const who = { deviceId: 'phone-cap', socketId: 'sock-cap' };
    const urls: string[] = [];
    for (let i = 0; i <= MAX_TOKENS_PER_DEVICE; i++) urls.push((await rig.mint(f('notes.md'), {}, rig.downloads, who)).url);
    expect((await get(urls[0])).res.status).toBe(404);
    for (const u of [urls[1], urls[MAX_TOKENS_PER_DEVICE]]) expect((await get(u, { Range: 'bytes=0-0' })).res.status).toBe(206);

    const s = await rig.ownServer();
    try {
      const busy = { deviceId: 'phone-batch', socketId: 'sock-batch' };
      const first = await s.mint(f('big.bin'), busy);
      const stream = await openStream(first.url);
      for (let i = 0; i < MAX_TOKENS_PER_DEVICE; i++) expect((await s.mint(f('notes.md'), busy)).ok).toBe(true);
      expect((await get(first.url, { Range: 'bytes=0-0' })).res.status).toBe(206);
      stream.req.destroy();
    } finally { await s.close(); }
  });
});

describe('a file or folder changed under a link', () => {
  it('a file replaced after the link was made (different inode) answers 404', async () => {
    const file = f('replace-me.txt');
    fs.writeFileSync(file, 'first');
    const { url } = await rig.mint(file);
    // WHY write-then-rename: unlink-then-write can hand the SAME inode straight back, and the guard then sees no change.
    fs.writeFileSync(f('replace-me.new'), 'second, a different inode at the same path');
    fs.renameSync(f('replace-me.new'), file);
    const { res, body } = await get(url);
    expect([res.status, body.length]).toEqual([404, 0]);
  });

  for (const noFollow of [true, false]) {
    it.skipIf(!canSymlink)(`a file swapped for a link to a secret after the link was made answers 404 (O_NOFOLLOW ${noFollow ? 'on' : 'off: identity compare alone'})`, async () => {
      const s = await rig.ownServer({ noFollow });
      const file = f(`swap-${noFollow}.txt`);
      fs.writeFileSync(file, 'harmless');
      const minted = await s.mint(file);
      expect(minted.ok).toBe(true);
      fs.unlinkSync(file);
      fs.symlinkSync(secretFile(), file);
      try {
        const { res, body } = await get(minted.url);
        expect([res.status, body.length]).toEqual([404, 0]);
      } finally { fs.unlinkSync(file); await s.close(); }
    });
  }

  it.skipIf(!canSymlink)('a folder on the path swapped for a link after the link was made answers 404 even when the file has the same inode', async () => {
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dl-elsewhere-')));
    try {
      // Two targets: the private-path check alone refuses the secret folder; the re-resolved path must also differ for a merely unlisted one.
      for (const [i, target] of [path.join(rig.secretDir, '.ssh'), elsewhere].entries()) {
        const dir = f(`hl-${i}`);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'data.txt'), 'data');
        const { url } = await rig.mint(path.join(dir, 'data.txt'));
        const twin = path.join(target, 'data.txt');
        fs.linkSync(path.join(dir, 'data.txt'), twin);
        fs.renameSync(dir, `${dir}-gone`);
        fs.symlinkSync(target, dir);
        try {
          const { res, body } = await get(url);
          expect([res.status, body.length], target).toEqual([404, 0]);
        } finally { fs.unlinkSync(dir); fs.unlinkSync(twin); fs.rmSync(`${dir}-gone`, { recursive: true, force: true }); }
      }
    } finally { await fs.promises.rm(elsewhere, { recursive: true, force: true, maxRetries: 5 }); }
  });

  // WHY shared-name.txt, not id_rsa: a file NAMED id_rsa is refused by the phone deny list before the swap guard is reached.
  it.skipIf(!canSymlink)('a folder swapped for a link while the link is being made is refused, even if swapped back before the check', async () => {
    fs.writeFileSync(path.join(rig.secretDir, '.ssh', 'shared-name.txt'), 'PRIVATE');
    const cases: Array<[string, boolean]> = [['swapdir', false], ['swapback', true]];
    for (const [name, swapBack] of cases) {
      // Swap-and-swap-back is only caught where the kernel can say which path a handle really opened (Linux).
      if (swapBack && process.platform !== 'linux') continue;
      const dir = f(name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'shared-name.txt'), 'a harmless file that shares a name');
      const dl = rig.makeDownloads({
        beforePinForTest: async () => { fs.renameSync(dir, `${dir}-real`); fs.symlinkSync(path.join(rig.secretDir, '.ssh'), dir); },
        ...(swapBack ? { afterOpenForTest: async () => { fs.unlinkSync(dir); fs.renameSync(`${dir}-real`, dir); } } : {}),
      });
      try {
        expect(await dl.mint({ absolutePath: path.join(dir, 'shared-name.txt') }, phone), name).toMatchObject({ ok: false, error: 'not-allowed' });
      } finally {
        try { fs.unlinkSync(dir); } catch { /* already a folder again */ }
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}-real`, { recursive: true, force: true });
      }
    }
  });

  it('a file cut short during a download ends the connection instead of leaving the phone waiting', async () => {
    const file = f('shrinks.bin');
    const fd = fs.openSync(file, 'w');
    fs.ftruncateSync(fd, 32 * 1024 * 1024);
    fs.closeSync(fd);
    const stream = await openStream((await rig.mint(file)).url);
    expect(stream.res.statusCode).toBe(200);
    fs.truncateSync(file, 10);
    let ended: 'complete' | 'cut-off' | null = null;
    stream.res.on('end', () => { ended = 'complete'; });
    stream.res.on('close', () => { if (!stream.res.complete) ended = 'cut-off'; });
    stream.res.on('error', () => { ended = 'cut-off'; });
    stream.res.resume();
    try { await vi.waitFor(() => expect(ended).toBe('cut-off')); } finally { stream.req.destroy(); fs.unlinkSync(file); }
  });
});

describe('streams in flight', () => {
  it('two open streams per socket: a third mint is busy, a third GET is a retryable 503, and a hang-up frees the slot', async () => {
    const who = { deviceId: 'phone-2', socketId: 'sock-busy' };
    const a = await rig.mint(f('big.bin'), {}, rig.downloads, who);
    const b = await rig.mint(f('big.bin'), {}, rig.downloads, who);
    const s1 = await openStream(a.url);
    const s2 = await openStream(b.url);
    expect([s1.res.statusCode, s2.res.statusCode]).toEqual([200, 200]);
    expect(rig.downloads.liveStreams(who.socketId)).toBe(MAX_LIVE_STREAMS_PER_SOCKET);
    expect(await rig.downloads.mint({ absolutePath: f('big.bin') }, who)).toMatchObject({ ok: false, error: 'busy' });
    const over = await fetch(a.url);
    // WHY 503 not 429: download managers retry a 503 and give up on other 4xx.
    expect(over.status).toBe(503);
    expect(over.headers.get('retry-after')).toBe('5');
    s1.req.destroy();
    await vi.waitFor(() => expect(rig.downloads.liveStreams(who.socketId)).toBe(1));
    expect(((await rig.downloads.mint({ absolutePath: f('big.bin') }, who)) as any).ok).toBe(true);
    s2.req.destroy();
    await vi.waitFor(() => expect(rig.downloads.liveStreams(who.socketId)).toBe(0));
    // Another socket of the same device is another budget: two tabs are two sockets.
    expect(((await rig.downloads.mint({ absolutePath: f('big.bin') }, { deviceId: 'phone-2', socketId: 'sock-other' })) as any).ok).toBe(true);
  });

  it('a burst of GETs cannot beat the cap, and a hang-up while the file is still opening frees its slot and closes its handle', async () => {
    let releaseOpen!: () => void;
    const gate = new Promise<void>((r) => { releaseOpen = r; });
    const opened: fs.promises.FileHandle[] = [];
    let openCalls = 0;
    const s = await rig.ownServer({
      openForServe: async (p, flags) => { openCalls++; await gate; const fh = await fs.promises.open(p, flags); opened.push(fh); return fh; },
    });
    const who = { deviceId: 'phone-burst', socketId: 'sock-burst' };
    const minted = await s.mint(f('notes.md'), who);
    const reqs = Array.from({ length: 5 }, () => {
      const entry: { req: http.ClientRequest; status: number | null } = { req: null as any, status: null };
      entry.req = http.get(minted.url, { agent: false }, (res) => { entry.status = res.statusCode!; res.resume(); });
      entry.req.on('error', () => { /* the hang-up below */ });
      return entry;
    });
    try {
      await vi.waitFor(() => { expect(reqs.filter((r) => r.status === 503)).toHaveLength(3); expect(openCalls).toBe(2); });
      expect(s.dl.liveStreams(who.socketId)).toBe(2);
      const waiting = reqs.filter((r) => r.status === null);
      waiting[0].req.destroy();
      await vi.waitFor(() => expect(s.dl.liveStreams(who.socketId)).toBe(1));
      releaseOpen();
      await vi.waitFor(() => {
        expect(opened).toHaveLength(2);
        expect(opened.every((h) => h.fd === -1)).toBe(true);
        expect(s.dl.liveStreams(who.socketId)).toBe(0);
      });
      await vi.waitFor(() => expect(waiting[1].status).toBe(200));
    } finally {
      releaseOpen();
      for (const r of reqs) r.req.destroy();
      await s.close();
    }
  });

  it('a stream the phone stops reading is ended after the idle timeout, freeing its slot', async () => {
    const s = await rig.ownServer({ idleTimeoutMs: 300 });
    try {
      const stream = await openStream((await s.mint(f('big.bin'), { deviceId: 'phone-idle', socketId: 'sock-idle' })).url);
      expect(s.dl.liveStreams('sock-idle')).toBe(1);
      await vi.waitFor(() => expect(s.dl.liveStreams('sock-idle')).toBe(0));
      stream.req.destroy();
    } finally { await s.close(); }
  });

  it("a finished download leaves the connection to the server's own keep-alive timeout", async () => {
    const dl = rig.makeDownloads();
    const { server: srv, origin } = await serveWith(dl);
    srv.keepAliveTimeout = 300;
    const minted: any = await dl.mint({ absolutePath: f('notes.md') }, { deviceId: 'phone-ka', socketId: 'sock-ka' });
    // WHY a raw socket: Node's client closes an idle keep-alive connection itself, which hid the bug; only the SERVER's timer is under test.
    const sock = net.connect(Number(new URL(origin).port), '127.0.0.1');
    let received = '';
    let closed = false;
    sock.on('data', (d) => { received += d.toString('latin1'); });
    sock.on('close', () => { closed = true; });
    sock.on('error', () => { /* the server hanging up is the expected end */ });
    try {
      sock.write(`GET ${minted.url} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\nRange: bytes=0-9\r\n\r\n`);
      await vi.waitFor(() => expect(received).toMatch(/^HTTP\/1\.1 206[\s\S]*\r\n\r\nx{10}$/));
      await vi.waitFor(() => expect(closed).toBe(true));
    } finally {
      sock.destroy();
      await new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); });
    }
  });
});

describe('through the computer', () => {
  it('artifacts:download mints for the calling device, the host serves it, and unpairing the device kills the link', async () => {
    const { host, paired, ask } = rig.wsPhone();
    const reply = await ask({ absolutePath: f('notes.md') });
    expect(reply).toMatchObject({ ok: true, name: 'notes.md', sizeBytes: 5000 });
    expect(reply.url).toMatch(/^\/download\//);
    const { server, origin } = await serveWith(host.downloads);
    try {
      expect((await fetch(origin + reply.url)).status).toBe(200);
      expect(host.unpairDevice(paired.deviceId)).toBe(true);
      const after = await get(origin + reply.url);
      expect([after.res.status, after.body.length]).toEqual([404, 0]);
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });
});
