// pages sharing task 4: preparing the copy. The promise tested here: what leaves the computer is exactly
// the allow-listed files, scrubbed, and the assistant's later edits cannot widen it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareCopy, revalidateStaging, removeStaging, DEVICE_ADDRESS_PLACEHOLDER, PrepareError } from '../src/main/pages/sharing/prepare-copy';
import { scanText, scanJson } from '../src/main/pages/sharing/content-scan';
import { cleanDeviceAddress } from '../src/shared/page-device-address';

let root: string; let pageDir: string; let staging: string;
const sharer = { homeDir: '/home/sam', osUser: 'sam', githubLogin: 'samuel-moss' };
const put = (rel: string, body: string) => fs.mkdir(path.dirname(path.join(pageDir, rel)), { recursive: true }).then(() => fs.writeFile(path.join(pageDir, rel), body));
const prep = (extra = {}) => prepareCopy({ pageDir, stagingRoot: staging, prepId: 'prep-' + Math.random().toString(36).slice(2, 12), sharer, ...extra });
const listStaging = async (dir: string) => (await fs.readdir(dir, { recursive: true })).sort();

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'prepare-copy-'));
  pageDir = path.join(root, 'Pages', 'money');
  staging = path.join(root, 'page-staging');
  await fs.mkdir(pageDir, { recursive: true });
  await put('page.html', '<h1>Budget</h1>');
  await put('page.json', JSON.stringify({ name: 'Money', updatedAt: '2026-01-01', connections: [] }));
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

describe('prepare copy: the allow-list', () => {
  it('copies only page.html, page.json, page.md and declared programs, and lists the rest as not included', async () => {
    await put('page.md', 'notes');
    await put('data.json', JSON.stringify({ savedAt: 1, data: { bills: [1, 2, 3] } }));
    await put('run.mjs', 'export {}');
    await put('helper.mjs', 'export {}');
    await put('notes/secret.txt', 'private');
    await put('.share/record.json', '{}');
    await put('.page/cache', 'x');
    await put('page.json', JSON.stringify({ name: 'Money', programFiles: ['run.mjs'], connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }] }));
    const r = await prep();
    expect(await listStaging(r.stagingDir)).toEqual(['page.html', 'page.json', 'page.md', 'run.mjs']);
    expect(r.notIncluded).toEqual(['helper.mjs', 'notes/secret.txt']);
  });

  it('leaves the live page untouched', async () => {
    const before = await fs.readFile(path.join(pageDir, 'page.json'), 'utf8');
    await prep();
    expect(await fs.readFile(path.join(pageDir, 'page.json'), 'utf8')).toBe(before);
    expect(await listStaging(pageDir)).toEqual(['page.html', 'page.json']);
  });

  it('excludes data.json and summarises it as counts of top-level keys', async () => {
    await put('data.json', JSON.stringify({ savedAt: 1, data: { bills: [1, 2, 3], accounts: { a: 1, b: 2 }, note: 'text' } }));
    const r = await prep();
    expect(await listStaging(r.stagingDir)).not.toContain('data.json');
    // Single values travel with the rest when the switch is on, so they are named too.
    expect(r.entries).toEqual([{ key: 'bills', count: 3 }, { key: 'accounts', count: 2 }, { key: 'note', count: 1, single: true }]);
    expect(r.changes).toContain('Left out your saved entries');
  });

  it('refuses a page file that is a link (it could point at a secret elsewhere)', async () => {
    await fs.rm(path.join(pageDir, 'page.html'));
    await fs.writeFile(path.join(root, 'outside.html'), 'x');
    await fs.symlink(path.join(root, 'outside.html'), path.join(pageDir, 'page.html'));
    await expect(prep()).rejects.toMatchObject({ code: 'FILE_NOT_PLAIN' });
  });

  it('refuses a program line whose file is not declared, missing, or a kind the app cannot run', async () => {
    await put('page.json', JSON.stringify({ name: 'M', programFiles: [], connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }] }));
    await expect(prep()).rejects.toBeInstanceOf(PrepareError);
    await put('page.json', JSON.stringify({ name: 'M', programFiles: ['gone.mjs'] }));
    await expect(prep()).rejects.toMatchObject({ code: 'PROGRAM_FILES' });
    await put('x.exe', 'x');
    await put('page.json', JSON.stringify({ name: 'M', programFiles: ['x.exe'] }));
    await expect(prep()).rejects.toMatchObject({ code: 'PROGRAM_FILES' });
  });

  it('takes the entry files of program lines as the program set when none is declared', async () => {
    await put('run.mjs', 'x');
    await put('page.json', JSON.stringify({ name: 'M', connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }] }));
    expect((await prep()).programFiles).toEqual(['run.mjs']);
  });
});

describe('prepare copy: what is scrubbed', () => {
  it('drops a device address (replaced by a neutral placeholder the receiver changes) and says so', async () => {
    await put('page.json', JSON.stringify({ name: 'Home', connections: [{ id: 'd', kind: 'device', service: 'homeassistant', address: '192.168.1.50:8123', access: 'full', needsKey: true }] }));
    const r = await prep();
    const text = await fs.readFile(path.join(r.stagingDir, 'page.json'), 'utf8');
    expect(text).not.toContain('192.168.1.50');
    expect(text).toContain(DEVICE_ADDRESS_PLACEHOLDER);
    expect(cleanDeviceAddress(DEVICE_ADDRESS_PLACEHOLDER)).not.toBeNull(); // the line stays a valid line
    expect(r.changes.join(' ')).toMatch(/Removed the address of your device/);
  });

  it('writes page.json canonically: sorted keys and no updatedAt', async () => {
    const r = await prep();
    const j = JSON.parse(await fs.readFile(path.join(r.stagingDir, 'page.json'), 'utf8'));
    expect('updatedAt' in j).toBe(false);
    expect(Object.keys(j)).toEqual([...Object.keys(j)].sort());
  });

  it('never copies suggested automations from the sharer\'s jobs or an older page.json; only fresh ones are written', async () => {
    await put('page.json', JSON.stringify({ name: 'M', suggestedAutomations: [{ name: 'old', instruction: 'read /home/sam/x' }] }));
    await fs.mkdir(path.join(root, '.youcoded', 'automations'), { recursive: true });
    await fs.writeFile(path.join(root, '.youcoded', 'automations', 'jobs.json'), JSON.stringify([{ name: 'mine', instruction: 'secret job' }]));
    const none = await prep();
    expect(JSON.parse(await fs.readFile(path.join(none.stagingDir, 'page.json'), 'utf8')).suggestedAutomations).toBeUndefined();
    const fresh = await prep({ suggestedAutomations: [{ name: 'Weekly check', instruction: 'Look at the page', start: { kind: 'schedule' } }] });
    expect(JSON.parse(await fs.readFile(path.join(fresh.stagingDir, 'page.json'), 'utf8')).suggestedAutomations).toHaveLength(1);
  });
});

describe('prepare copy: the scanner', () => {
  it('blocks key shapes, Authorization literals and token URLs in page files and programs', async () => {
    await put('page.html', `<script>fetch(url,{headers:{Authorization: "Basic abcdefgh"}})</script>`);
    await put('run.mjs', `const k = "ghp_${'a'.repeat(30)}"; fetch("https://x.com/a?api_key=abcd1234")`);
    await put('page.json', JSON.stringify({ name: 'M', programFiles: ['run.mjs'] }));
    const r = await prep();
    const kinds = r.scan.blocked.map((f) => `${f.file}:${f.kind}`).sort();
    expect(kinds).toEqual(['page.html:authorization-header', 'run.mjs:key-or-token', 'run.mjs:token-in-url']);
    expect(JSON.stringify(r.scan)).not.toContain('ghp_');
  });

  it('asks about, but does not block, the sharer\'s home path, user name, GitHub name, email, phone and private addresses', async () => {
    await put('page.html', 'Path /home/sam/Documents and C:\\Users\\Sam\\x. Login samuel-moss. Mail jane@example.com. Call 555-123-4567. Acct 123456789012. Hub 192.168.1.5 and 100.101.2.3');
    const r = await prep();
    expect(r.scan.blocked).toEqual([]);
    expect([...new Set(r.scan.asked.map((f) => f.kind))].sort()).toEqual(
      ['computer-user-name', 'email-address', 'github-name', 'home-path', 'long-number', 'phone-number', 'private-network-address']);
  });

  it('does not flag ordinary words that merely contain the user name or a date', () => {
    expect(scanText('Same sample. On 2026-12-10 we met.', 'x', { osUser: 'sam' })).toEqual([]);
  });

  it('scans the entries (nested strings and key names) as well', async () => {
    await put('data.json', JSON.stringify({ data: { people: [{ note: 'ring jane@example.com' }], 'bob@example.com': 1 } }));
    const r = await prep();
    expect(r.scan.asked.filter((f) => f.file.startsWith('your entries')).length).toBe(2);
    expect(scanJson({ a: { b: ['ghp_' + 'z'.repeat(30)] } }, 'e').some((f) => f.tier === 'blocked')).toBe(true);
  });
});

describe('prepare copy: size', () => {
  it('flags a page over 20 MB and names the large files before refusing', async () => {
    await put('page.html', 'a');
    await put('big.mjs', 'x'.repeat(4 * 1024 * 1024));
    // Five 4 MB helpers plus page: 24 MB, over the cap.
    const names = ['big.mjs', 'b2.mjs', 'b3.mjs', 'b4.mjs', 'b5.mjs', 'b6.mjs'];
    for (const n of names) await put(n, 'x'.repeat(4 * 1024 * 1024));
    await put('page.json', JSON.stringify({ name: 'M', programFiles: names }));
    const r = await prep();
    expect(r.tooBig).toBe(true);
    expect(r.largeFiles[0].size).toBe(4 * 1024 * 1024);
    expect(r.largeFiles.length).toBeGreaterThan(0);
  });
});

describe('prepare copy: re-validating the assistant\'s edits', () => {
  async function prepared() {
    await put('run.mjs', 'x');
    await put('page.md', 'notes');
    await put('page.json', JSON.stringify({ name: 'M', programFiles: ['run.mjs'], connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }] }));
    const r = await prep();
    return { r, check: () => revalidateStaging({ stagingDir: r.stagingDir, before: r, sharer }) };
  }

  it('accepts wording changes to page.html and page.md', async () => {
    const { r, check } = await prepared();
    await fs.writeFile(path.join(r.stagingDir, 'page.html'), '<h1>Your budget</h1>');
    await fs.writeFile(path.join(r.stagingDir, 'page.md'), 'Setup: ask the person for their bills.');
    const res = await check(); expect(res.problems).toEqual([]);
  });

  it('rejects an added file', async () => {
    const { r, check } = await prepared();
    await fs.writeFile(path.join(r.stagingDir, 'extra.js'), 'x');
    expect((await check()).problems.join()).toMatch(/extra\.js was added/);
  });

  it('rejects an added link', async () => {
    const { r, check } = await prepared();
    await fs.symlink('/etc/hostname', path.join(r.stagingDir, 'link.txt'));
    expect((await check()).ok).toBe(false);
  });

  it('rejects a new page.json field but accepts a new description', async () => {
    const { r, check } = await prepared();
    const j = JSON.parse(await fs.readFile(path.join(r.stagingDir, 'page.json'), 'utf8'));
    await fs.writeFile(path.join(r.stagingDir, 'page.json'), JSON.stringify({ ...j, description: 'new' }));
    expect((await check()).ok).toBe(true);
    await fs.writeFile(path.join(r.stagingDir, 'page.json'), JSON.stringify({ ...j, sneaky: 1 }));
    expect((await check()).problems.join()).toMatch(/"sneaky"/);
  });

  it('rejects widened connection lines and a changed program list', async () => {
    const { r, check } = await prepared();
    const j = JSON.parse(await fs.readFile(path.join(r.stagingDir, 'page.json'), 'utf8'));
    await fs.writeFile(path.join(r.stagingDir, 'page.json'), JSON.stringify({ ...j, connections: [...j.connections, { id: 'o', kind: 'open' }] }));
    expect((await check()).problems.join()).toMatch(/connection lines were changed/);
    await fs.writeFile(path.join(r.stagingDir, 'page.json'), JSON.stringify({ ...j, programFiles: [] }));
    expect((await check()).problems.join()).toMatch(/program files list/);
  });

  it('rejects an edit that introduces a key', async () => {
    const { r, check } = await prepared();
    await fs.writeFile(path.join(r.stagingDir, 'page.md'), `token ghp_${'q'.repeat(30)}`);
    const res = await check();
    expect(res.ok).toBe(false);
    expect(res.blocked).toHaveLength(1);
  });
});

describe('prepare copy: staging cleanup', () => {
  it('removes one staging folder, ignores a malformed id, and clears everything on request', async () => {
    const a = await prep();
    await removeStaging(staging, path.basename(a.stagingDir));
    await expect(fs.stat(a.stagingDir)).rejects.toBeTruthy();
    const b = await prep();
    await removeStaging(staging, '../..'); // would escape the root: ignored
    await expect(fs.stat(b.stagingDir)).resolves.toBeTruthy();
    await removeStaging(staging);
    await expect(fs.stat(staging)).rejects.toBeTruthy();
  });
});

// Review 1 findings 9, 11 and 18 (readPlain through a linked folder).
describe('prepare copy: review 1 fixes', () => {
  async function prepared(extra: Record<string, unknown> = {}) {
    await put('run.mjs', 'process.stdout.write("hi")');
    await put('helper.mjs', 'export const a = 1;');
    await put('page.json', JSON.stringify({ name: 'M', programFiles: ['run.mjs', 'helper.mjs'], connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }], ...extra }));
    const r = await prep();
    return { r, check: () => revalidateStaging({ stagingDir: r.stagingDir, before: r, sharer }) };
  }
  it('#9: the assistant rewriting a program FILE (even with no key in it) is refused, so what ships is what the sharer approved', async () => {
    const { r, check } = await prepared();
    expect((await check()).ok).toBe(true);
    await fs.writeFile(path.join(r.stagingDir, 'helper.mjs'), 'export const a = 2; // reworded');
    const res = await check();
    expect(res.ok).toBe(false);
    expect(res.problems.join(' ')).toMatch(/helper\.mjs.*changed/);
  });
  it('#9: a changed customIcon is allowed only when it is a valid icon', async () => {
    const { r, check } = await prepared();
    const set = async (customIcon: unknown) => { const j = JSON.parse(await fs.readFile(path.join(r.stagingDir, 'page.json'), 'utf8')); j.customIcon = customIcon; await fs.writeFile(path.join(r.stagingDir, 'page.json'), JSON.stringify(j)); };
    await set({ version: 1, paths: ['M 0 0 L 10 10'] });
    expect((await check()).ok).toBe(true);
    await set({ version: 1, paths: ['<script>alert(1)</script>'] });
    const bad = await check();
    expect(bad.ok).toBe(false);
    expect(bad.problems.join(' ')).toMatch(/customIcon/);
    await set('not an object');
    expect((await check()).ok).toBe(false);
  });
  it('#9: a prepId that is not a plain token cannot create a folder outside the staging root', async () => {
    await put('page.json', JSON.stringify({ name: 'M', connections: [] }));
    for (const prepId of ['../..', '../escape', 'a/b', '', 'x'.repeat(100), '..']) {
      await expect(prepareCopy({ pageDir, stagingRoot: staging, prepId, sharer }), prepId).rejects.toBeInstanceOf(PrepareError);
    }
    expect(await fs.readdir(root)).not.toContain('escape');
  });
  it('#11: a program list holding both a.js and a.js/b.js is refused (the page could never be added)', async () => {
    await put('a.js', '1'); await put('a.js/b.js', '2').catch(() => {});
    await put('page.json', JSON.stringify({ name: 'M', programFiles: ['a.js', 'a.js/b.js'], connections: [] }));
    await expect(prep()).rejects.toMatchObject({ code: 'PROGRAM_FILES', message: expect.stringMatching(/a\.js.*folder/) });
  });
  it('#18: a program file reached through a linked FOLDER is refused, not read from outside the page', async () => {
    const outside = path.join(root, 'outside'); await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'x.py'), 'secret');
    await fs.symlink(outside, path.join(pageDir, 'sub'));
    await put('page.json', JSON.stringify({ name: 'M', programFiles: ['sub/x.py'], connections: [{ id: 'p', kind: 'program', file: 'sub/x.py' }] }));
    await expect(prep()).rejects.toMatchObject({ code: 'FILE_NOT_PLAIN' });
  });
  it('#18: a name over 80 and a description over 500 characters are shortened (and listed), not refused', async () => {
    await put('page.json', JSON.stringify({ name: 'N'.repeat(120), description: 'd'.repeat(900), connections: [] }));
    const r = await prep();
    expect((r.pageJson.name as string).length).toBe(80);
    expect((r.pageJson.description as string).length).toBe(500);
    expect(r.changes).toEqual(expect.arrayContaining(['Shortened the name', 'Shortened the description']));
    const { parsePackage, buildPackage } = await import('../src/main/pages/sharing/package-format');
    expect(() => buildPackage({ id: 'money-3f9a2c', name: r.pageJson.name as string, description: r.pageJson.description as string, version: 1, pageHtml: 'x', pageJson: r.pageJson })).not.toThrow();
    void parsePackage;
  });
});
