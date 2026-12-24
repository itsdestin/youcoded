// pages sharing task 10: the program SET, and the program rules enforced in main.
// The promises pinned here: (1) listing, approve and run all use ONE hash, so a changed helper refuses the run;
// (2) a page that came from elsewhere cannot have a program allowed without the acknowledgement, and no phone
// can allow a program at all (the tick used to be only a disabled button); (3) a stranger's program does not
// inherit the app's environment; (4) the person's own pages are not re-asked by this change.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { PageConnectionsStore, CONNECTIONS_FILE } from '../src/main/pages/connections-store';
import { initPagesService } from '../src/main/pages/pages-service';
import { programApprovalHash, scrubbedEnv } from '../src/main/pages/page-program';
import { writeRecord, readRecord, type RecordOrigin } from '../src/main/pages/sharing/share-record';

let root: string; let personal: string; let userData: string;
let service: ReturnType<typeof initPagesService>;
const ID = 'personal:board';
const OWNER = 'window:1';
const dirOf = () => path.join(personal, 'Pages', 'board');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function writePage(origin: RecordOrigin | null | 'own-copy', opts: { programFiles?: string[] } = {}) {
  const dir = dirOf();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({
    name: 'board', description: 'd', icon: 'page', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }],
    ...(opts.programFiles ? { programFiles: opts.programFiles } : {}),
  }));
  await fs.writeFile(path.join(dir, 'page.html'), '<p>hi</p>');
  await fs.writeFile(path.join(dir, 'run.mjs'), 'process.stdout.write("ran")');
  await fs.writeFile(path.join(dir, 'helper.mjs'), 'export const a = 1;');
  // 'own-copy' = what "Create your own" writes for a stranger's page (review 1 #2): origin local, lineage, foreign flag.
  if (origin === 'own-copy') await writeRecord(dir, { v: 1, packageId: 'board-abc123', origin: 'local', source: null, contentId: 'sha256:x', basedOn: { id: 'theirs-aaaaaa', version: 1, contentId: 'sha256:x' }, foreign: true });
  else if (origin) await writeRecord(dir, { v: 1, packageId: 'board-abc123', origin, source: null, contentId: 'sha256:x' });
}
const listed = async () => (await service.listAndWatch())[0].connections!.find((c) => c.kind === 'program')!;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'program-set-'));
  personal = path.join(root, 'Personal'); userData = path.join(root, 'userData');
  service = initPagesService({
    personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'),
    connections: new PageConnectionsStore(userData, new SecretsStore(userData, getSecretStorage())),
    broadcast: () => {}, fetchImpl: vi.fn() as unknown as typeof fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
});
afterEach(() => { service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

describe('approving a program line: who may, from where', () => {
  type Door = 'window' | 'remote';
  const origins: Array<'local' | 'catalog' | 'link' | 'file'> = ['local', 'catalog', 'link', 'file'];
  // door x origin x acknowledgement -> exactly one outcome
  const expected = (door: Door, origin: string, ack: boolean): 'ok' | 'ACK_REQUIRED' | 'PROGRAMS_COMPUTER_ONLY' =>
    door === 'remote' ? 'PROGRAMS_COMPUTER_ONLY' : origin === 'local' ? 'ok' : ack ? 'ok' : 'ACK_REQUIRED';

  for (const door of ['window', 'remote'] as Door[]) for (const origin of origins) for (const ack of [true, false]) {
    it(`${door} door, ${origin} page, acknowledgement ${ack ? 'present' : 'absent'}: ${expected(door, origin, ack)}`, async () => {
      await writePage(origin === 'local' ? null : origin);
      const r = await service.approve(ID, {}, { remote: door === 'remote', acknowledgedPrograms: ack ? ['work'] : [] });
      const want = expected(door, origin, ack);
      if (want === 'ok') expect(r.ok).toBe(true);
      else expect(r).toMatchObject({ ok: false, reason: want });
      // A refusal records nothing at all.
      if (want !== 'ok') expect(await listed()).toMatchObject({ approved: false });
      else expect(await listed()).toMatchObject({ approved: true });
    });
  }

  it('an acknowledgement for some other line does not cover this program line', async () => {
    await writePage('link');
    expect(await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['somethingelse'] })).toMatchObject({ ok: false, reason: 'ACK_REQUIRED' });
  });

  it('a phone can still allow the page\'s non-program lines (only programs are computer-only)', async () => {
    const dir = dirOf();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'b', connections: [{ id: 'open', kind: 'open' }] }));
    await fs.writeFile(path.join(dir, 'page.html'), 'x');
    await writeRecord(dir, { v: 1, packageId: 'board-abc123', origin: 'link', source: null, contentId: 'sha256:x' });
    expect((await service.approve(ID, {}, { remote: true })).ok).toBe(true);
  });
});

describe('one hash for the listing, approve and run', () => {
  it('a page from elsewhere: changing ONLY a helper makes the run refuse and the listing show it unapproved', async () => {
    await writePage('link', { programFiles: ['run.mjs', 'helper.mjs'] });
    expect((await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] })).ok).toBe(true);
    expect(await listed()).toMatchObject({ approved: true });
    expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: true, output: 'ran' });
    await fs.writeFile(path.join(dirOf(), 'helper.mjs'), 'export const a = 2;');
    expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: false, reason: expect.stringContaining('has changed since it was allowed') });
    expect(await listed()).toMatchObject({ approved: false });
  });

  it('the person\'s own page keeps the entry-file hash, so this change asks nobody again', async () => {
    await writePage(null, { programFiles: ['run.mjs', 'helper.mjs'] });
    expect((await service.approve(ID, {}, { remote: false })).ok).toBe(true);
    const recorded = JSON.parse(readFileSync(path.join(userData, CONNECTIONS_FILE), 'utf8')).pages['personal:board'].work.programHash;
    expect(recorded).toBe(sha('process.stdout.write("ran")'));
    // a helper change is NOT part of an own page's hash (today's rule), so the line stays allowed
    await fs.writeFile(path.join(dirOf(), 'helper.mjs'), 'export const a = 2;');
    expect(await listed()).toMatchObject({ approved: true });
  });

  it('a page from elsewhere refuses a set with a missing or linked member', async () => {
    await writePage('file', { programFiles: ['run.mjs', 'helper.mjs'] });
    await fs.rm(path.join(dirOf(), 'helper.mjs'));
    expect(await programApprovalHash(dirOf(), 'run.mjs', { setHash: true, programFiles: ['run.mjs', 'helper.mjs'] })).toBeNull();
    await fs.writeFile(path.join(root, 'outside.mjs'), 'x');
    await fs.symlink(path.join(root, 'outside.mjs'), path.join(dirOf(), 'helper.mjs'));
    expect(await programApprovalHash(dirOf(), 'run.mjs', { setHash: true, programFiles: ['run.mjs', 'helper.mjs'] })).toBeNull();
  });

  it('the set hash does not depend on the order programFiles lists its members', async () => {
    await writePage('link');
    const a = await programApprovalHash(dirOf(), 'run.mjs', { setHash: true, programFiles: ['run.mjs', 'helper.mjs'] });
    const b = await programApprovalHash(dirOf(), 'run.mjs', { setHash: true, programFiles: ['helper.mjs', 'run.mjs'] });
    expect(a).toBe(b);
    expect(a).not.toBe(sha('process.stdout.write("ran")'));
  });

  it('cached (listing) and fresh (run) give the same answer', async () => {
    await writePage('link');
    const set = { setHash: true, programFiles: ['run.mjs', 'helper.mjs'] };
    expect(await programApprovalHash(dirOf(), 'run.mjs', set, { cached: true })).toBe(await programApprovalHash(dirOf(), 'run.mjs', set));
  });
});

describe('the environment a program starts with', () => {
  const SECRET = 'PLANTED_SECRET_FOR_TEST';
  beforeEach(() => { process.env[SECRET] = 'hunter2'; });
  afterEach(() => { delete process.env[SECRET]; });
  const PRINT = `process.stdout.write(String(process.env.${SECRET}))`;

  it('a program from elsewhere does not see a planted secret variable, but still has PATH', async () => {
    await writePage('link');
    await fs.writeFile(path.join(dirOf(), 'run.mjs'), `process.stdout.write(String(process.env.${SECRET}) + '|' + (process.env.PATH ? 'path' : 'nopath'))`);
    await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] });
    expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: true, output: 'undefined|path' });
  });

  it('the person\'s own page keeps the full environment', async () => {
    await writePage(null);
    await fs.writeFile(path.join(dirOf(), 'run.mjs'), PRINT);
    await service.approve(ID, {}, { remote: false });
    expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: true, output: 'hunter2' });
  });

  it('scrubbedEnv keeps the Windows folders a helper needs to start, but no secret (review 1 #22)', () => {
    expect(scrubbedEnv({ APPDATA: 'C:\\a', LOCALAPPDATA: 'C:\\l', SystemDrive: 'C:', windir: 'C:\\W', ProgramFiles: 'C:\\P', GITHUB_TOKEN: 'x' } as NodeJS.ProcessEnv))
      .toEqual({ APPDATA: 'C:\\a', LOCALAPPDATA: 'C:\\l', SystemDrive: 'C:', windir: 'C:\\W', ProgramFiles: 'C:\\P' });
  });

  it('scrubbedEnv keeps only the short list', () => {
    expect(scrubbedEnv({ PATH: '/bin', HOME: '/h', AWS_SECRET: 'x', ANTHROPIC_API_KEY: 'y', LANG: 'C' } as NodeJS.ProcessEnv)).toEqual({ PATH: '/bin', HOME: '/h', LANG: 'C' });
  });
});

// Review 1 finding 2: "Create your own" of a stranger's page must not switch the stranger protections off.
describe('a "Create your own" copy of a stranger\'s page (review 1 #2)', () => {
  it('needs the acknowledgement for its program line, like the page it came from', async () => {
    await writePage('own-copy');
    expect(await service.approve(ID, {}, { remote: false, acknowledgedPrograms: [] })).toMatchObject({ ok: false, reason: 'ACK_REQUIRED' });
    expect((await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] })).ok).toBe(true);
  });
  it('hashes the whole program set: a changed helper refuses the run', async () => {
    await writePage('own-copy', { programFiles: ['run.mjs', 'helper.mjs'] });
    await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] });
    expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: true });
    await fs.writeFile(path.join(dirOf(), 'helper.mjs'), 'export const a = 2;');
    expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: false });
  });
  it('runs with the scrubbed environment until approved, and the approval keeps the set hash but frees the page', async () => {
    process.env.PLANTED_OWN = 'hunter2';
    try {
      await writePage('own-copy', { programFiles: ['run.mjs', 'helper.mjs'] });
      await fs.writeFile(path.join(dirOf(), 'run.mjs'), 'process.stdout.write(String(process.env.PLANTED_OWN))');
      // not yet approved: the run itself refuses, so approve first (which is the "first-open approval")
      await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] });
      // after the first approval the copy is the person's own: full environment, and no acknowledgement for a new line
      expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: true, output: 'hunter2' });
      expect((await readRecord(dirOf()))?.foreign).toBe(false);
      // ...but the program-set hash stayed, so a helper change is still noticed and the approval was not invalidated
      expect(await listed()).toMatchObject({ approved: true });
      await fs.writeFile(path.join(dirOf(), 'helper.mjs'), 'export const a = 2;');
      expect(await listed()).toMatchObject({ approved: false });
    } finally { delete process.env.PLANTED_OWN; }
  });
  it('the scrubbed environment applies while it is still foreign', async () => {
    process.env.PLANTED_OWN = 'hunter2';
    try {
      await writePage('own-copy');
      await fs.writeFile(path.join(dirOf(), 'run.mjs'), 'process.stdout.write(String(process.env.PLANTED_OWN))');
      await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] });
      // put the flag back (as if the approval were a copy synced from another computer, not yet approved here)
      const rec = (await readRecord(dirOf()))!;
      await writeRecord(dirOf(), { ...rec, foreign: true });
      expect(await service.runProgram(OWNER, ID, 'run.mjs', '')).toMatchObject({ ok: true, output: 'undefined' });
    } finally { delete process.env.PLANTED_OWN; }
  });
});

// Review 1 finding 13: an unreadable record is a stranger's, not "mine".
describe('a record that exists but cannot be read (review 1 #13)', () => {
  it('counts as foreign: acknowledgement required', async () => {
    await writePage(null);
    await fs.mkdir(path.join(dirOf(), '.share'), { recursive: true });
    await fs.writeFile(path.join(dirOf(), '.share', 'record.json'), '{"v":1,"packageId":'); // half-synced
    expect(await service.approve(ID, {}, { remote: false, acknowledgedPrograms: [] })).toMatchObject({ ok: false, reason: 'ACK_REQUIRED' });
  });
  it('a .share folder with no record file at all is foreign too; no .share folder is the person\'s own', async () => {
    const { pageTrust } = await import('../src/main/pages/sharing/share-record');
    await writePage(null);
    expect((await pageTrust(dirOf())).foreign).toBe(false);
    await fs.mkdir(path.join(dirOf(), '.share'), { recursive: true });
    expect((await pageTrust(dirOf())).foreign).toBe(true);
  });
});
