// pages sharing task 16: the service behind the pageshare:* channels, with a fake GitHub and fake windows (no network,
// no real gist, no real pull request, no real dialog). The promises: share then add round-trips; every handle belongs
// to the window or phone that got it; a phone never opens a window on the computer; a page from someone else is not
// published as the person's own; answers are plain sentences, never a transport error or a token.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PageCatalog } from '../src/main/pages/sharing/page-catalog';
import { PageSharingService, type SharingDeps, type Caller } from '../src/main/pages/sharing/sharing-service';
import { PageVersions } from '../src/main/pages/page-versions';
import { readRecord, writeRecord, pageTrust, notesMayReachAssistant, resolveRecord } from '../src/main/pages/sharing/share-record';
import { parsePackage } from '../src/main/pages/sharing/package-format';

const SECRET_TOKEN = 'ghp_TOPSECRETTOKEN0123456789abcdef';
const win1: Caller = { owner: 'window:1', remote: false, sender: { id: 1 } };
const win2: Caller = { owner: 'window:2', remote: false, sender: { id: 2 } };
const phone: Caller = { owner: 'client:abc', remote: true };

let root: string; let pagesDir: string; let userData: string;
let gists: Map<string, { files: Record<string, string>; rev: number }>; let calls: string[]; let prs: string[];
let opts: { authDead?: boolean; noToken?: boolean; offline?: boolean; merged?: boolean; liveContentId?: string; closed?: boolean; keepGists?: boolean; during?: () => Promise<void>; saving?: () => Promise<void> };
let dialogs: { opened: number; saved: number; savePath: string | null; openPath: string | null };
let clock = 0; let pushed: unknown[][]; let svc: PageSharingService; let pageDirs: Map<string, string>;

function fakeClient() {
  let n = 0;
  return {
    getToken: async () => (opts.noToken ? null : { token: SECRET_TOKEN, source: 'app' as const }),
    fetchAuthedLogin: async () => 'sam',
    async api(method: string, p: string, body?: any) {
      calls.push(`${method} ${p}`);
      if (opts.offline) throw new Error(`Could not reach GitHub (ECONNRESET ${SECRET_TOKEN})`);
      if (method === 'POST' && p === '/gists') {
        const id = String(++n).padStart(32, 'a');
        const g = { files: {} as Record<string, string>, rev: 1 };
        for (const [k, f] of Object.entries<any>(body.files)) g.files[k] = f.content;
        gists.set(id, g);
        return { status: 201, json: { id, owner: { login: 'sam' } } };
      }
      if (method === 'GET' && /\/pulls\/9$/.test(p)) return { status: 200, json: { merged: !!opts.merged, state: opts.merged || opts.closed ? 'closed' : 'open' } };
      const m = /^\/gists\/([0-9a-f]+)$/.exec(p); const g = m ? gists.get(m[1]) : undefined;
      if (method === 'PATCH') await opts.during?.();
      if (method === 'PATCH') { if (!g) return { status: 404, json: {} }; for (const [k, f] of Object.entries<any>(body.files)) { if (f === null) delete g.files[k]; else g.files[k] = f.content; } g.rev++; return { status: 200, json: {} }; }
      if (method === 'DELETE' && opts.keepGists) return { status: 500, json: {} };
      if (method === 'DELETE') { if (!g) return { status: 404, json: {} }; gists.delete(m![1]); return { status: 204, json: null }; }
      if (method === 'GET' && g) {
        const files: Record<string, any> = {};
        for (const k of Object.keys(g.files)) files[k] = { raw_url: `https://gist.githubusercontent.com/sam/${m![1]}/raw/${g.rev}/${k}` };
        return { status: 200, json: { id: m![1], owner: { login: 'sam' }, files, history: [{ version: `r${g.rev}` }] } };
      }
      return { status: 404, json: {} };
    },
  };
}
const fetchFn = (async (url: string) => {
  // The stranger's-gist listing is read through the capped reader (fetch), so the fake serves it from the same store as the client.
  const list = /^https:\/\/api\.github\.com\/gists\/([0-9a-f]+)$/.exec(url);
  if (list) {
    const g = gists.get(list[1]); if (!g) return new Response('{}', { status: 404 });
    const files: Record<string, any> = {};
    for (const k of Object.keys(g.files)) files[k] = { raw_url: `https://gist.githubusercontent.com/sam/${list[1]}/raw/${g.rev}/${k}` };
    return new Response(JSON.stringify({ id: list[1], owner: { login: 'sam' }, files, history: [{ version: `r${g.rev}` }] }), { status: 200 });
  }
  const m = /gist\.githubusercontent\.com\/sam\/(\w+)\/raw\/\d+\/([^/]+)$/.exec(url);
  if (m) { const g = gists.get(m[1]); return g ? new Response(g.files[m[2]], { status: 200 }) : new Response('', { status: 404 }); }
  if (/raw\.githubusercontent\.com\/.+\/pages\/[^/]+\/meta\.json$/.test(url) && opts.liveContentId) return new Response(JSON.stringify({ contentId: opts.liveContentId }), { status: 200 });
  return new Response('', { status: 404 });
}) as unknown as typeof fetch;

async function makePage(name: string, files: Record<string, string> = {}) {
  const dir = path.join(pagesDir, name); await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'page.html'), files['page.html'] ?? '<h1>Budget</h1>');
  await fs.writeFile(path.join(dir, 'page.json'), files['page.json'] ?? JSON.stringify({ name: 'Budget', connections: [] }));
  for (const [k, v] of Object.entries(files)) if (!['page.html', 'page.json'].includes(k)) await fs.writeFile(path.join(dir, k), v);
  pageDirs.set(`personal:${name}`, dir);
  return dir;
}
function make(over: Partial<SharingDeps> = {}) {
  return new PageSharingService({
    pages: { pageDir: async (id) => pageDirs.get(id) ?? null, listIds: async () => [...pageDirs.keys()], versions: new PageVersions({ root: () => userData, pageDir: async (id) => pageDirs.get(id) ?? null }) },
    userDataDir: () => userData, personalPagesDir: () => pagesDir,
    projectPagesDir: async (name) => (name === 'Work' ? path.join(root, 'Work', 'Pages') : null),
    github: () => fakeClient() as any, fetchFn, appVersion: '1.3.0',
    sharer: () => ({ homeDir: '/home/sam', osUser: 'sam', githubLogin: 'sam' }),
    dialogs: {
      showOpen: async () => { dialogs.opened++; return dialogs.openPath ? [dialogs.openPath] : null; },
      showSave: async () => { dialogs.saved++; await opts.saving?.(); return dialogs.savePath; },
    },
    automationModel: () => ({ name: 'S', runsOn: { runtime: 'claude', modelId: 'sonnet' }, subscription: true }),
    broadcastUpdates: (l) => pushed.push(l),
    fork: async (a) => { prs.push(a.files.map((f) => f.repoPath).join(',')); return { prUrl: 'https://github.com/itsdestin/wecoded-marketplace/pull/9', prNumber: 9, username: 'sam' } as any; },
    // A fake clock: waiting for the pull request advances it instead of really waiting (a real clock would poll for 2 minutes).
    registrySleep: async (ms) => { clock += ms; }, now: () => clock, ...over,
  });
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'sharing-svc-')); pagesDir = path.join(root, 'Personal', 'Pages'); userData = path.join(root, 'userData');
  await fs.mkdir(pagesDir, { recursive: true });
  clock = 0; gists = new Map(); calls = []; prs = []; opts = {}; pushed = []; pageDirs = new Map();
  dialogs = { opened: 0, saved: 0, savePath: null, openPath: null };
  svc = make();
});
afterEach(() => { svc.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

async function prepare(c: Caller = win1, page = 'personal:budget') {
  const r = await svc.prepare(c, page); if (!r.ok) throw new Error(r.message); return r;
}

describe('prepare', () => {
  it('copies to staging and describes what changed, without touching the page', async () => {
    const dir = await makePage('budget', { 'data.json': '{"savedAt":1,"data":{"bills":[1,2]}}' });
    const r = await prepare();
    expect(r.entries).toEqual([{ key: 'bills', count: 2 }]);
    expect(r.scan).toEqual({ blocked: 0, asked: 0 });
    expect(r.askedItems).toEqual([]);
    expect((await fs.readdir(dir)).sort()).toEqual(['data.json', 'page.html', 'page.json']);
    expect((await fs.readdir(path.join(userData, 'page-staging', r.prepId))).sort()).toEqual(['page.html', 'page.json']);
  });
  it('says so when the page is gone', async () => {
    expect(await svc.prepare(win1, 'personal:nope')).toMatchObject({ ok: false, code: 'NO_PAGE' });
  });
  it('discard removes the staging copy, and only for the window that prepared it', async () => {
    await makePage('budget');
    const r = await prepare();
    await svc.discard(win2, r.prepId);
    await fs.stat(path.join(userData, 'page-staging', r.prepId));
    await svc.discard(win1, r.prepId);
    await expect(fs.stat(path.join(userData, 'page-staging', r.prepId))).rejects.toBeTruthy();
  });
  it('start() clears staging left by a crash', async () => {
    await fs.mkdir(path.join(userData, 'page-staging', 'old-one-xxxxxxxx'), { recursive: true });
    await svc.start();
    expect(await fs.readdir(path.join(userData, 'page-staging')).catch(() => [])).toEqual([]);
  });
});

describe('every handle belongs to the caller that was given it', () => {
  it('another window or a phone cannot publish, download or save someone else\'s prepared page', async () => {
    await makePage('budget');
    const r = await prepare();
    for (const other of [win2, phone]) {
      expect(await svc.publish(other, { prepId: r.prepId, who: 'private', includeEntries: false })).toMatchObject({ ok: false, code: 'PREP_UNKNOWN' });
      expect(await svc.packageBytes(other, r.prepId)).toMatchObject({ ok: false, code: 'PREP_UNKNOWN' });
    }
    expect(gists.size).toBe(0);
  });
  it('a file token minted for one window is useless to another and to a phone, and a phone cannot use the computer\'s window to pick one', async () => {
    const dir = await makePage('budget'); const r = await prepare();
    const b = await svc.packageBytes(win1, r.prepId); if (!b.ok) throw new Error('b');
    dialogs.openPath = path.join(root, 'in.page'); await fs.writeFile(dialogs.openPath, Buffer.from(b.base64, 'base64'));
    const chosen = await svc.chooseFile(win1); if (!chosen.ok) throw new Error('c');
    for (const other of [win2, phone]) expect(await svc.inspect(other, { fileToken: chosen.fileToken })).toMatchObject({ ok: false, code: 'FILE_TOKEN_UNKNOWN' });
    expect(await svc.inspect(win1, { fileToken: chosen.fileToken })).toMatchObject({ ok: true, name: 'Budget' });
    void dir;
  });
  it('an inspection belongs to its caller: another window cannot add it', async () => {
    await makePage('budget'); const r = await prepare();
    const b = await svc.packageBytes(win1, r.prepId); if (!b.ok) throw new Error('b');
    const up = await svc.upload(phone, b.base64); if (!up.ok) throw new Error('u');
    const ins = await svc.inspect(phone, { fileToken: up.fileToken }); if (!ins.ok) throw new Error('i');
    expect(await svc.add(win1, { inspectId: ins.inspectId, mode: 'add' })).toMatchObject({ ok: false, code: 'INSPECTION_EXPIRED' });
    expect(await svc.add(phone, { inspectId: ins.inspectId, mode: 'add' })).toMatchObject({ ok: true });
  });
});

describe('a phone never opens a window on the computer', () => {
  it('choose-file and save-file answer a phone without touching the dialogs', async () => {
    await makePage('budget'); const r = await prepare(phone);
    expect(await svc.chooseFile(phone)).toMatchObject({ ok: false, code: 'USE_UPLOAD' });
    expect(await svc.saveFile(phone, r.prepId)).toMatchObject({ ok: false, code: 'USE_PACKAGE_BYTES' });
    expect(dialogs).toMatchObject({ opened: 0, saved: 0 });
  });
  it('the phone gets the package as bytes it can save itself, named with the version', async () => {
    await makePage('budget'); const r = await prepare(phone);
    const b = await svc.packageBytes(phone, r.prepId);
    expect(b).toMatchObject({ ok: true, version: 1, fileName: 'budget-v1.page' });
    expect(parsePackage(Buffer.from((b as any).base64, 'base64')).pkg.name).toBe('Budget');
  });
  it('a computer window saves through its own Save window, and a cancel saves nothing', async () => {
    await makePage('budget'); const r = await prepare();
    expect(await svc.saveFile(win1, r.prepId)).toMatchObject({ ok: false, code: 'CANCELLED' });
    dialogs.savePath = path.join(root, 'out.page');
    expect(await svc.saveFile(win1, r.prepId)).toMatchObject({ ok: true, fileName: 'out.page' });
    expect(parsePackage(await fs.readFile(dialogs.savePath)).pkg.name).toBe('Budget');
  });
  it('a phone can park only a few uploads at once: the oldest goes when a fifth arrives', async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 5; i++) { const u: any = await svc.upload(phone, Buffer.from(`page ${i}`).toString('base64')); tokens.push(u.fileToken); }
    expect(svc.fileTokens.get(tokens[0], phone.owner)).toBeNull();
    for (const t of tokens.slice(1)) expect(svc.fileTokens.get(t, phone.owner)).not.toBeNull();
  });
  it('an upload that is far too big or empty is refused before any inspection', async () => {
    expect(await svc.upload(phone, '')).toMatchObject({ ok: false });
    expect(await svc.upload(phone, 'A'.repeat(40 * 1024 * 1024))).toMatchObject({ ok: false, code: 'TOO_BIG' });
  });
});

describe('publish: only people I send it to', () => {
  it('makes a secret link, records it last, and the same content again changes nothing', async () => {
    const dir = await makePage('budget'); const r = await prepare();
    const a = await svc.publish(win1, { prepId: r.prepId, who: 'private', includeEntries: false });
    expect(a).toMatchObject({ ok: true, mode: 'private', version: 1, unchanged: false });
    const rec = await readRecord(dir);
    expect(rec).toMatchObject({ origin: 'local', source: null, share: { mode: 'link', version: 1, link: { url: expect.stringContaining('https://gist.github.com/sam/') } } });
    const before = calls.length;
    const again = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(again).toMatchObject({ ok: true, unchanged: true, version: 1 });
    expect(calls.slice(before).filter((c) => c.startsWith('PATCH') || c.startsWith('POST'))).toEqual([]);
  });
  it('a changed page updates the SAME link and moves the number on', async () => {
    const dir = await makePage('budget'); const a: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget v2</h1>');
    const b: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(b).toMatchObject({ ok: true, version: 2, url: a.url, unchanged: false });
    expect(gists.size).toBe(1);
  });
  it('sharing then adding round-trips on a second computer: same content id, nothing approved', async () => {
    await makePage('budget'); const a: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    const ins = await svc.inspect(phone, { link: a.url }); if (!ins.ok) throw new Error(ins.message);
    expect(ins).toMatchObject({ name: 'Budget', author: 'sam', notReviewed: true, contentId: a.contentId });
    const added = await svc.add(phone, { inspectId: ins.inspectId, mode: 'add' });
    expect(added).toMatchObject({ ok: true });
    expect(await readRecord(path.join(pagesDir, (added as any).slug))).toMatchObject({ origin: 'link', source: { kind: 'gist', owner: 'sam' } });
  });
  it('no GitHub token: a plain sentence and nothing created', async () => {
    await makePage('budget'); opts.noToken = true;
    expect(await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false })).toMatchObject({ ok: false, code: 'NO_GITHUB' });
    expect(gists.size).toBe(0);
  });
  it('an offline GitHub gives a plain sentence and never the token', async () => {
    await makePage('budget'); const r = await prepare(); opts.offline = true;
    const a = await svc.publish(win1, { prepId: r.prepId, who: 'private', includeEntries: false });
    expect(a).toMatchObject({ ok: false });
    expect(JSON.stringify(a)).not.toContain(SECRET_TOKEN);
  });
  it('prepare hands back the asked items themselves (kind, file, line, short excerpt), not only a count', async () => {
    await makePage('budget', { 'page.html': '<html><body>Mail dana.smith@example.com</body></html>' });
    const r = await prepare();
    expect(r.scan.asked).toBeGreaterThan(0);
    expect(r.askedItems).toEqual([expect.objectContaining({ kind: 'email-address', file: 'page.html', line: 1, excerpt: expect.stringContaining('dana.smith@example.com') })]);
  });
  it('a key in the page blocks sharing (there is no share anyway)', async () => {
    await makePage('budget', { 'page.html': '<script>const k = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA"</script>' });
    const r = await prepare();
    expect(r.scan.blocked).toBeGreaterThan(0);
    expect(await svc.publish(win1, { prepId: r.prepId, who: 'private', includeEntries: false })).toMatchObject({ ok: false, code: 'SECRET_FOUND' });
    expect(gists.size).toBe(0);
  });
  it('an edit of the staging copy that adds a file is stopped at publish', async () => {
    await makePage('budget'); const r = await prepare();
    await fs.writeFile(path.join(userData, 'page-staging', r.prepId, 'extra.txt'), 'x');
    expect(await svc.publish(win1, { prepId: r.prepId, who: 'private', includeEntries: false })).toMatchObject({ ok: false, code: 'BLOCKED' });
  });
  it('entries travel only when the switch is on', async () => {
    await makePage('budget', { 'data.json': '{"savedAt":1,"data":{"bills":[1,2]}}' });
    const off = await svc.packageBytes(win1, (await prepare()).prepId);
    expect(parsePackage(Buffer.from((off as any).base64, 'base64')).pkg.starterData).toBeUndefined();
    const on: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: true });
    const ins: any = await svc.inspect(phone, { link: on.url });
    expect(ins.hasStarterData).toBe(true);
  });
  it('a page added from someone else is not published as the person\'s own', async () => {
    const dir = await makePage('budget');
    await writeRecord(dir, { v: 1, packageId: 'theirs-aaaaaa', origin: 'link', source: { kind: 'gist', id: 'b'.repeat(32), owner: 'them' }, contentId: 'sha256:x' });
    expect(await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false })).toMatchObject({ ok: false, code: 'NOT_YOURS' });
    expect(gists.size).toBe(0);
  });
});

describe('staged inspections are bounded (review 1 #19)', () => {
  it('keeps at most four at once, dropping the oldest', async () => {
    await makePage('budget');
    const pb: any = await svc.packageBytes(win1, (await prepare()).prepId);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const up: any = await svc.upload(phone, pb.base64);
      const ins: any = await svc.inspect(phone, { fileToken: up.fileToken });
      ids.push(ins.inspectId);
    }
    expect(await svc.add(phone, { inspectId: ids[0], mode: 'add' })).toMatchObject({ ok: false, code: 'INSPECTION_EXPIRED' });
    expect(await svc.add(phone, { inspectId: ids[4], mode: 'add' })).toMatchObject({ ok: true });
  });
});

describe('state: what the page\'s Sharing row says', () => {
  it('a page never shared reads "none"; an unknown page is "no longer in your library"', async () => {
    await makePage('budget');
    expect(await svc.state('personal:budget')).toEqual({ ok: true, mode: 'none', unpublished: false, installs: null });
    expect(await svc.state('personal:nope')).toMatchObject({ ok: false, code: 'NO_PAGE' });
  });
  it('a page that came from someone else says notYours, so no Share button is offered for it', async () => {
    const dir = await makePage('budget');
    await fs.mkdir(path.join(dir, '.share'), { recursive: true });
    await fs.writeFile(path.join(dir, '.share', 'record.json'), '{"v":1,"packa'); // unreadable record: counts as someone else's, as publish does
    expect(await svc.state('personal:budget')).toMatchObject({ ok: true, mode: 'none', notYours: true });
  });
  it('after a private share it carries the link, and a later edit reads as unpublished until shared again', async () => {
    const dir = await makePage('budget');
    const a: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(await svc.state('personal:budget')).toMatchObject({ ok: true, mode: 'link', url: a.url, version: 1, unpublished: false, installs: null });
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget v2</h1>');
    expect(await svc.state('personal:budget')).toMatchObject({ mode: 'link', unpublished: true });
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(await svc.state('personal:budget')).toMatchObject({ mode: 'link', version: 2, unpublished: false });
  });
  it('a public page carries its listing address and the install count when the marketplace can give one, else null (never a made-up number)', async () => {
    await makePage('budget');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    expect(await svc.state('personal:budget')).toMatchObject({ ok: true, mode: 'public', installs: null, url: expect.stringContaining('github.com') });
    svc.stop(); svc = make({ listingInstalls: async () => 12 });
    expect(await svc.state('personal:budget')).toMatchObject({ mode: 'public', installs: 12 });
    svc.stop(); svc = make({ listingInstalls: async () => { throw new Error('offline'); } });
    expect(await svc.state('personal:budget')).toMatchObject({ mode: 'public', installs: null });
  });
});

describe('publish: an unreadable record (review 1 #13)', () => {
  it('a half-synced record is not "mine": the page is not published as the person\'s own', async () => {
    const dir = await makePage('budget');
    await fs.mkdir(path.join(dir, '.share'), { recursive: true });
    await fs.writeFile(path.join(dir, '.share', 'record.json'), '{"v":1,"packa');
    expect(await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false })).toMatchObject({ ok: false, code: 'NOT_YOURS' });
    expect(gists.size).toBe(0);
  });
});

describe('publish: everyone, in the marketplace', () => {
  it('submits the two listing files and says "submitted" until the listing is live (never early success)', async () => {
    const dir = await makePage('budget');
    const a: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    expect(a).toMatchObject({ ok: true, mode: 'public', status: 'submitted', unchanged: false });
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatch(/^pages\/budget-[0-9a-f]{6}\/package\.page,pages\/budget-[0-9a-f]{6}\/meta\.json$/);
    expect((await readRecord(dir))?.share).toMatchObject({ mode: 'public', listing: { id: expect.stringMatching(/^budget-/) } });
  });
  it('keeps the private link until the listing is confirmed live', async () => {
    const dir = await makePage('budget');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(gists.size).toBe(1);
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    expect(gists.size).toBe(1); // submitted, not live: the old link still works
    expect((await readRecord(dir))?.share?.link).toBeTruthy();
  });
});

describe('publish: sharing again while the marketplace has not taken it yet', () => {
  const everyone = async () => svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false }) as Promise<any>;
  it('once the pull request is merged it reads as live and the old private link ends', async () => {
    const dir = await makePage('budget');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    const bytes: any = await svc.packageBytes(win1, (await prepare()).prepId);
    await everyone();
    opts.merged = true; opts.liveContentId = parsePackage(Buffer.from(bytes.base64, 'base64')).contentId;
    expect(await everyone()).toMatchObject({ ok: true, status: 'live', listingUrl: expect.stringContaining('/pages/budget-') });
    expect(prs).toHaveLength(1);
    expect(gists.size).toBe(0);
    expect((await readRecord(dir))?.share).toMatchObject({ mode: 'public', listing: { url: expect.stringContaining('/pages/budget-') } });
    expect((await readRecord(dir))?.share?.link).toBeUndefined();
  });
  it('a private link whose gist could not be removed stays in the record', async () => {
    const dir = await makePage('budget');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    const bytes: any = await svc.packageBytes(win1, (await prepare()).prepId);
    opts.merged = true; opts.liveContentId = parsePackage(Buffer.from(bytes.base64, 'base64')).contentId;
    opts.keepGists = true;
    expect(await everyone()).toMatchObject({ ok: true, status: 'live' });
    expect((await readRecord(dir))?.share?.link).toBeTruthy();
  });
});

describe('publish: the record may change while GitHub is answering', () => {
  it('keeps what was written in the meantime', async () => {
    const dir = await makePage('budget');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget v2</h1>');
    opts.during = async () => { const r = (await readRecord(dir))!; await writeRecord(dir, { ...r, notes: 'declined' }); };
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(await readRecord(dir)).toMatchObject({ notes: 'declined', share: { version: 2 } });
  });
});

describe('publish: two devices at once, and a Save window left open', () => {
  it('sharing the same page from two devices makes one link', async () => {
    await makePage('budget');
    const a = (await prepare()).prepId; const b = (await prepare(phone)).prepId;
    const [x, y] = await Promise.all([svc.publish(win1, { prepId: a, who: 'private', includeEntries: false }), svc.publish(phone, { prepId: b, who: 'private', includeEntries: false })]) as any[];
    expect(calls.filter((c) => c === 'POST /gists')).toHaveLength(1);
    expect(y.url).toBe(x.url);
  });
  it('a file saved after the page was shared elsewhere keeps the share', async () => {
    const dir = await makePage('budget');
    const prepId = (await prepare()).prepId;
    dialogs.savePath = path.join(root, 'budget.page');
    opts.saving = async () => { await svc.publish(phone, { prepId: (await prepare(phone)).prepId, who: 'private', includeEntries: false }); };
    await svc.saveFile(win1, prepId);
    expect((await readRecord(dir))?.share?.link).toBeTruthy();
  });
});

describe('listing: what the listing page draws (task 22)', () => {
  const row = (over: Record<string, unknown> = {}) => ({ id: 'x', name: 'Budget', description: 'Bills.', owner: 'sam', version: 2, contentId: 'sha256:' + 'a'.repeat(64), sourceCommit: 'c'.repeat(40), minApp: '1.0.0', icon: 'money', programs: false, connections: [], fileHashes: { 'package.page': 'b'.repeat(64) }, ...over });
  async function published(catalog?: any) {
    await makePage('budget');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    svc.stop(); svc = make(catalog ? { catalog } : {});
  }
  it('is null (so the screen opens the web address) when there is no catalog, the page is not public, or the marketplace does not know it', async () => {
    await published();
    expect(await svc.listing('personal:budget')).toEqual({ ok: true, listing: null });
    await published({ lookup: async () => null, installs: async () => 5, read: async () => ({ ok: false }) });
    expect(await svc.listing('personal:budget')).toEqual({ ok: true, listing: null });
    expect(await svc.listing('personal:nope')).toMatchObject({ ok: false, code: 'NO_PAGE' });
  });
  it('carries the marketplace\'s own words, the install count when known, and the original\'s name only when that page is listed', async () => {
    await published({ lookup: async (id: string) => (id === 'base-abcdef' ? row({ id, name: 'Budget basics' }) : row({ id, basedOnId: 'base-abcdef' })), installs: async () => 12, read: async () => ({ ok: true, pages: [], offline: false }) });
    expect(await svc.listing('personal:budget')).toMatchObject({ ok: true, listing: { name: 'Budget', owner: 'sam', installs: 12, forkedFrom: 'Budget basics' } });
    await published({ lookup: async (id: string) => (id === 'base-abcdef' ? null : row({ id, basedOnId: 'base-abcdef' })), installs: async () => { throw new Error('offline'); }, read: async () => ({ ok: false }) });
    const r: any = await svc.listing('personal:budget');
    expect(r.listing.installs).toBeNull();
    expect(r.listing.forkedFrom).toBeUndefined();
  });
});

describe('publish: everyone, while the marketplace takes no pages', () => {
  it('says so and opens no pull request', async () => {
    await makePage('budget');
    svc.stop();
    svc = make({ catalog: new PageCatalog({ fetchFn: (async () => new Response('Not found', { status: 404 })) as typeof fetch, cacheDir: path.join(root, 'cache') }) });
    const r = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    expect(r).toMatchObject({ ok: false, code: 'NO_PAGES_MARKET' });
    expect(prs).toEqual([]);
  });
});

describe('publish: everyone, once the listing is live', () => {
  it('says "live", clears the private link from the record and deletes the old link\'s gist (the only place the app deletes one)', async () => {
    const dir = await makePage('budget');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(gists.size).toBe(1);
    const bytes: any = await svc.packageBytes(win1, (await prepare()).prepId);
    opts.merged = true; opts.liveContentId = parsePackage(Buffer.from(bytes.base64, 'base64')).contentId;
    const a: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    expect(a).toMatchObject({ ok: true, status: 'live', listingUrl: expect.stringContaining('/pages/budget-') });
    expect(gists.size).toBe(0);
    expect((await readRecord(dir))?.share).toMatchObject({ mode: 'public', listing: { id: expect.stringMatching(/^budget-/) } });
    expect((await readRecord(dir))?.share?.link).toBeUndefined();
  });
  it('the same content published again is "nothing new" with no second pull request', async () => {
    await makePage('budget');
    const bytes: any = await svc.packageBytes(win1, (await prepare()).prepId);
    opts.merged = true; opts.liveContentId = parsePackage(Buffer.from(bytes.base64, 'base64')).contentId;
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    const again: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'everyone', includeEntries: false });
    expect(again).toMatchObject({ ok: true, unchanged: true, status: 'live' });
    expect(prs).toHaveLength(1);
  });
});

describe('publishing again', () => {
  const share = async (who: 'private' | 'everyone') => svc.publish(win1, { prepId: (await prepare()).prepId, who, includeEntries: false }) as Promise<any>;
  it('a lost connection while looking at a waiting request says "submitted", not that something went wrong', async () => {
    await makePage('budget');
    await share('everyone');
    opts.offline = true;
    expect(await share('everyone')).toMatchObject({ ok: true, status: 'submitted', unchanged: true });
  });
  it('a rejected request is sent again', async () => {
    await makePage('budget');
    await share('everyone');
    opts.closed = true;
    await share('everyone');
    expect(prs).toHaveLength(2);
  });
  it('a link the person deleted on GitHub does not stop them sharing by link again', async () => {
    const dir = await makePage('budget'); await share('private');
    gists.clear(); calls = [];
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget v2</h1>');
    const b = await share('private');
    expect(b).toMatchObject({ ok: true, version: 2 });
    expect(calls).toContain('POST /gists');
    expect(gists.size).toBe(1);
  });
});

describe('add from a project, by name', () => {
  it('writes into the named project\'s Pages folder, and an unknown project is refused', async () => {
    await makePage('budget'); const r = await prepare(); const b: any = await svc.packageBytes(win1, r.prepId);
    const ins: any = await svc.inspect(win1, { fileToken: ((await svc.upload(win1, b.base64)) as any).fileToken });
    expect(await svc.add(win1, { inspectId: ins.inspectId, mode: 'add', projectName: 'Nope' })).toMatchObject({ ok: false, code: 'NO_LIBRARY' });
    await fs.mkdir(path.join(root, 'Work', 'Pages'), { recursive: true });
    const done: any = await svc.add(win1, { inspectId: ins.inspectId, mode: 'add', projectName: 'Work' });
    expect(done).toMatchObject({ ok: true, pageId: expect.stringMatching(/^project:Work:/) });
  });
  it('a request that tries to carry a path is refused (no request carries a path)', async () => {
    expect(await svc.inspect(win1, { path: '/etc/passwd' } as any)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await svc.inspect(win1, { link: 'x', path: '/etc/passwd' } as any)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });
});

describe('updates through the service', () => {
  it('a plugin change looks at the pages that came from it: a plugin that is gone marks the page gone, and the page stays in the library', async () => {
    const dir = await makePage('budget');
    await writeRecord(dir, { v: 1, packageId: 'budget-aaaaaa', origin: 'catalog', source: { kind: 'plugin', pluginId: 'money-plan', part: 'budget' }, contentId: 'sha256:x' });
    await svc.pluginsChanged();
    expect(svc.updates()).toEqual([]); // gone is not an update: no banner
    expect(await fs.stat(path.join(dir, 'page.html'))).toBeTruthy();
    expect((await readRecord(dir))?.source).toMatchObject({ kind: 'plugin', pluginId: 'money-plan' });
  });
  it('"later" hides nothing in the list but needs no page folder to answer', async () => {
    expect(await svc.updateApply(win1, { pageId: 'personal:budget', choice: 'later' })).toMatchObject({ ok: false, code: 'NO_PAGE' });
    await makePage('budget');
    expect(await svc.updateApply(win1, { pageId: 'personal:budget', choice: 'later' })).toEqual({ ok: true });
  });
  it('a choice that is not one is refused, and a page with no record cannot be updated', async () => {
    await makePage('budget');
    expect(await svc.updateApply(win1, { pageId: 'personal:budget', choice: 'nonsense' as any })).toMatchObject({ ok: false, code: 'BAD_CHOICE' });
    expect(await svc.updateApply(win1, { pageId: 'personal:budget', choice: 'update' })).toMatchObject({ ok: false, code: 'NO_RECORD' });
  });
  const listed = (id: string, contentId: string) => ({ read: async () => ({ ok: true, offline: false, pages: [{ id, contentId }] }), lookup: async () => null, installs: async () => null }) as any;
  async function fromMarketplace(catalog: any) {
    const dir = await makePage('budget');
    await writeRecord(dir, { v: 1, packageId: 'budget-aaaaaa', origin: 'catalog', source: { kind: 'catalog', id: 'budget-aaaaaa' }, contentId: 'sha256:' + '1'.repeat(64) });
    svc.stop(); svc = make({ catalog });
    await (svc as any).checker.run();
    return dir;
  }
  it('a page added from the marketplace is offered the newer version the marketplace lists', async () => {
    await fromMarketplace(listed('budget-aaaaaa', 'sha256:' + '2'.repeat(64)));
    expect(svc.updates()).toEqual([expect.objectContaining({ pageId: 'personal:budget', contentId: 'sha256:' + '2'.repeat(64) })]);
  });
  it('a marketplace that cannot be reached offers nothing and breaks nothing', async () => {
    await fromMarketplace({ read: async () => ({ ok: false }), lookup: async () => null, installs: async () => null });
    expect(svc.updates()).toEqual([]);
  });
  it('adding while the marketplace cannot be reached says that, not that the page is not listed', async () => {
    svc.stop(); svc = make({ catalog: { read: async () => ({ ok: false }), lookup: async () => null, installs: async () => null } as any });
    expect(await svc.inspect(win1, { listingId: 'budget-aaaaaa' })).toMatchObject({ ok: false, code: 'LINK_OFFLINE', message: 'The marketplace could not be reached.' });
  });
  it('after "Keep mine" the offer is gone as soon as the press returns', async () => {
    await fromMarketplace(listed('budget-aaaaaa', 'sha256:' + '2'.repeat(64)));
    await svc.updateApply(win1, { pageId: 'personal:budget', choice: 'keep-mine', contentId: 'sha256:' + '2'.repeat(64) });
    expect(svc.updates()).toEqual([]);
  });
  it('update, replace and keep-my-changes work end to end from a link', async () => {
    // person A shares v1, B adds it, A shares v2, B updates
    const dirA = await makePage('budget'); const a: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    const ins: any = await svc.inspect(phone, { link: a.url }); const added: any = await svc.add(phone, { inspectId: ins.inspectId, mode: 'add' });
    pageDirs.set(added.pageId, path.join(pagesDir, added.slug));
    await fs.writeFile(path.join(dirA, 'page.html'), '<h1>Budget v2</h1>');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    // the person edits their copy, so keep-changes is the offer
    await fs.writeFile(path.join(pagesDir, added.slug, 'page.html'), '<h1>mine</h1>');
    expect(await svc.updateApply(phone, { pageId: added.pageId, choice: 'update' })).toMatchObject({ ok: false, code: 'CHANGED' });
    await (svc as any).checker.run();
    expect(svc.updates()).toHaveLength(1);
    const kc: any = await svc.updateApply(phone, { pageId: added.pageId, choice: 'keep-changes' });
    expect(kc).toMatchObject({ ok: true, chatMessage: expect.stringContaining('Re-apply the changes I had made') });
    expect(svc.updates()).toEqual([]); // the new version is in: the banner does not offer it again
    expect(await svc.keepChanges(phone, { pageId: added.pageId, action: 'pending' })).toMatchObject({ ok: true, pending: true });
    expect((await svc.keepChanges(phone, { pageId: added.pageId, action: 'check' }) as any).checks.ok).toBe(true);
    expect(await svc.keepChanges(phone, { pageId: added.pageId, action: 'put-back' })).toEqual({ ok: true });
    expect(await fs.readFile(path.join(pagesDir, added.slug, 'page.html'), 'utf8')).toBe('<h1>mine</h1>');
    expect(svc.updates()).toHaveLength(1); // put back: the newer version is on offer again
    expect(await svc.updateApply(phone, { pageId: added.pageId, choice: 'replace' })).toMatchObject({ ok: true, displayVersion: 2 });
    expect(await fs.readFile(path.join(pagesDir, added.slug, 'page.html'), 'utf8')).toBe('<h1>Budget v2</h1>');
  });

  it('two update actions on one page at once do not both run: the second is told to wait', async () => {
    const dirA = await makePage('budget'); const a: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    const ins: any = await svc.inspect(phone, { link: a.url }); const added: any = await svc.add(phone, { inspectId: ins.inspectId, mode: 'add' });
    pageDirs.set(added.pageId, path.join(pagesDir, added.slug));
    await fs.writeFile(path.join(dirA, 'page.html'), '<h1>Budget v2</h1>');
    await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    const [x, y]: any[] = await Promise.all([svc.updateApply(phone, { pageId: added.pageId, choice: 'update' }), svc.updateApply(win1, { pageId: added.pageId, choice: 'update' })]);
    expect([x.ok, y.ok].sort()).toEqual([false, true]);
    expect([x, y].find((r) => !r.ok)).toMatchObject({ code: 'SYNCING' });
  });
});

// Two-install proof defects (2026-12-11): saving as a file used to mint a new random page id every time.
describe('saving as a file keeps one identity for the page', () => {
  const saveBytes = async (c: Caller = phone) => { const b: any = await svc.packageBytes(c, (await prepare(c)).prepId); if (!b.ok) throw new Error(b.message); return { ...b, pkg: parsePackage(Buffer.from(b.base64, 'base64')) }; };
  it('two saves of unchanged content give the same id and the same version', async () => {
    await makePage('budget');
    const a = await saveBytes(); const b = await saveBytes();
    expect(b.pkg.pkg.id).toBe(a.pkg.pkg.id);
    expect([a.version, b.version]).toEqual([1, 1]);
    expect(b.fileName).toBe(a.fileName);
  });
  it('a save after a change keeps the id and takes the next version; going back gets the old number', async () => {
    const dir = await makePage('budget');
    const a = await saveBytes();
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget v2</h1>');
    const b = await saveBytes();
    expect(b.pkg.pkg.id).toBe(a.pkg.pkg.id); expect(b.version).toBe(2);
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget</h1>');
    expect((await saveBytes()).version).toBe(1);
  });
  it('the computer\'s Save window path remembers it too', async () => {
    await makePage('budget'); dialogs.savePath = path.join(root, 'a.page');
    await svc.saveFile(win1, (await prepare()).prepId);
    const first = parsePackage(await fs.readFile(dialogs.savePath)).pkg.id;
    dialogs.savePath = path.join(root, 'b.page');
    await svc.saveFile(win1, (await prepare()).prepId);
    expect(parsePackage(await fs.readFile(dialogs.savePath)).pkg.id).toBe(first);
  });
  it('a page only ever saved as a file still reads "not shared", is still the person\'s own, and is not foreign', async () => {
    const dir = await makePage('budget'); await saveBytes();
    expect(await svc.state('personal:budget')).toEqual({ ok: true, mode: 'none', unpublished: false, installs: null });
    expect(await pageTrust(dir)).toEqual({ foreign: false, setHash: false });
    expect(await notesMayReachAssistant(dir, Buffer.from('x'))).toBe(true);
    expect(await readRecord(dir)).toMatchObject({ origin: 'local', source: null });
  });
  it('a later private share keeps the same id and the version history', async () => {
    const dir = await makePage('budget'); const a = await saveBytes();
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget v2</h1>'); await saveBytes();
    const p: any = await svc.publish(win1, { prepId: (await prepare()).prepId, who: 'private', includeEntries: false });
    expect(p).toMatchObject({ ok: true, version: 2 });
    expect((await readRecord(dir))?.packageId).toBe(a.pkg.pkg.id);
  });
  it('the record survives the record resolver when it only holds an id and history', async () => {
    const dir = await makePage('budget'); await saveBytes();
    const rec = await readRecord(dir);
    const r = await resolveRecord(dir, rec!.contentId, { packageId: 'other' });
    expect(r.record?.packageId).toBe(rec!.packageId); expect(r.record?.packaged).toEqual(rec!.packaged);
  });
  it('a second install adding the file then a changed file, and the same file again, is told it already has the page', async () => {
    const dir = await makePage('budget');
    const f1 = await saveBytes();
    const root2 = mkdtempSync(path.join(tmpdir(), 'sharing-svc2-'));
    try {
      const pages2 = path.join(root2, 'Personal', 'Pages'); await fs.mkdir(pages2, { recursive: true });
      const ids2 = new Map<string, string>();
      const svc2 = new PageSharingService({
        pages: { pageDir: async (id: string) => ids2.get(id) ?? null, listIds: async () => [...ids2.keys()], versions: new PageVersions({ root: () => path.join(root2, 'ud'), pageDir: async (id) => ids2.get(id) ?? null }) },
        userDataDir: () => path.join(root2, 'ud'), personalPagesDir: () => pages2, projectPagesDir: async () => null,
        github: () => null, fetchFn, appVersion: '1.3.0', sharer: () => ({ homeDir: '/home/x', osUser: 'x', githubLogin: 'x' }),
        dialogs: { showOpen: async () => null, showSave: async () => null },
        automationModel: () => ({ name: 'S', runsOn: { runtime: 'claude', modelId: 'sonnet' }, subscription: true }),
        broadcastUpdates: () => {}, fork: async () => { throw new Error('no'); }, registrySleep: async () => {}, now: () => 0,
      } as any);
      const insp = async (b64: string) => { const r: any = await svc2.inspect(phone, { bytes: Buffer.from(b64, 'base64') } as any); if (!r.ok) throw new Error(r.message); return r; };
      const first = await insp(f1.base64);
      expect(first.existing).toBeUndefined();
      const added: any = await svc2.add(phone, { inspectId: first.inspectId, mode: 'add' });
      expect(added.ok).toBe(true); ids2.set(added.pageId, path.join(pages2, added.slug));
      expect((await insp(f1.base64)).existing).toMatchObject({ relation: 'same-content' });
      await fs.writeFile(path.join(dir, 'page.html'), '<h1>Budget v2</h1>');
      const f2 = await saveBytes();
      expect((await insp(f2.base64)).existing).toMatchObject({ relation: 'newer' });
    } finally { rmSync(root2, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

// Share, step 3 "Save as a file" needs no GitHub sign-in and no link.
describe('save as a file with no GitHub at all', () => {
  it('prepare, package bytes and the Save window all work with no client, no token, and no link on the page', async () => {
    const noGit = make({ github: () => null });
    try {
      const dir = await makePage('budget');
      const r: any = await noGit.prepare(win1, 'personal:budget'); expect(r.ok).toBe(true);
      expect(await noGit.packageBytes(phone, (await noGit.prepare(phone, 'personal:budget') as any).prepId)).toMatchObject({ ok: true, version: 1 });
      dialogs.savePath = path.join(root, 'nogit.page');
      expect(await noGit.saveFile(win1, r.prepId)).toMatchObject({ ok: true, fileName: 'nogit.page' });
      expect(parsePackage(await fs.readFile(dialogs.savePath)).pkg.name).toBe('Budget');
      expect((await readRecord(dir))?.share).toBeUndefined(); // no link was needed, none was made
      expect(gists.size).toBe(0);
    } finally { noGit.stop(); }
  });
});
