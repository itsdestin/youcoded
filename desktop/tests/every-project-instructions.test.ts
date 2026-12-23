// The every-project file (~/.claude/CLAUDE.md) in YouCoded-engine chats: order, budget, what the pop-up is told,
// and the one file the context editor may create before it exists.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { prepareProjectInstructions, renderProjectInstructionFiles } from '../src/main/harness/injection/project-instructions';

let tmp: string; let home: string; let work: string; let own: string;
const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-every-')));
  home = path.join(tmp, 'home'); work = path.join(tmp, 'work');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(work, '.git'), { recursive: true });
  own = path.join(home, '.claude', 'CLAUDE.md');
  process.env.HOME = home; process.env.USERPROFILE = home;
});
afterEach(() => {
  process.env.HOME = env.HOME; process.env.USERPROFILE = env.USERPROFILE;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  vi.resetModules();
});

const mine = (files: Awaited<ReturnType<typeof prepareProjectInstructions>>) => files.filter((f) => f.scope === 'user');

describe('the every-project file reaches YouCoded chats', () => {
  it('is read before the project file, under its own tag', async () => {
    fs.writeFileSync(own, 'MINE');
    fs.writeFileSync(path.join(work, 'CLAUDE.md'), 'PROJECT');
    const prompt = renderProjectInstructionFiles(await prepareProjectInstructions(work, 20_000))!;
    expect(prompt.indexOf(`<user-instructions source="${own}">\nMINE\n</user-instructions>`)).toBeGreaterThanOrEqual(0);
    expect(prompt.indexOf('MINE')).toBeLessThan(prompt.indexOf('PROJECT'));
    // One project file keeps the wrapper it always had.
    expect(prompt).toContain('<project-instructions source="CLAUDE.md">\nPROJECT\n</project-instructions>');
  });

  it('reaches a chat in a project with no file of its own', async () => {
    fs.writeFileSync(own, 'MINE');
    expect(renderProjectInstructionFiles(await prepareProjectInstructions(work, 20_000))).toContain('MINE');
  });

  it('yields room to the project file, says it was shortened, and stays inside the budget', async () => {
    fs.writeFileSync(own, `# Mine\n\n${'mine words\n'.repeat(400)}`);
    fs.writeFileSync(path.join(work, 'CLAUDE.md'), `# Project\n\n${'project words\n'.repeat(80)}`);
    const files = await prepareProjectInstructions(work, 450);
    expect(mine(files)[0]).toMatchObject({ truncated: true });
    expect(mine(files)[0].note).toBeTruthy();
    expect(files.find((f) => !f.scope)).toMatchObject({ truncated: false });
    expect(renderProjectInstructionFiles(files)!.length).toBeLessThanOrEqual(450 * 4);
  });

  it('is left out of evaluator fixtures, and a missing file adds nothing', async () => {
    expect(mine(await prepareProjectInstructions(work, 20_000))).toEqual([]);
    fs.writeFileSync(own, 'MINE');
    expect(mine(await prepareProjectInstructions(work, 20_000, work))).toEqual([]);
  });

  it('an empty file counts as none, so the pop-up still offers to add instructions', async () => {
    fs.writeFileSync(own, ' \n');
    expect(mine(await prepareProjectInstructions(work, 20_000))).toEqual([]);
  });

  it('an unreadable file is reported and sends nothing', async () => {
    fs.mkdirSync(own); // a folder where the file should be: reading it fails on every platform
    const files = await prepareProjectInstructions(work, 20_000);
    expect(mine(files)[0].unreadable).toBeTruthy();
    expect(renderProjectInstructionFiles(files)).toBeNull();
  });

  it('a home-folder CLAUDE.md that links to it is not loaded twice', async () => {
    fs.writeFileSync(own, 'MINE');
    fs.symlinkSync(own, path.join(home, 'CLAUDE.md'));
    const files = await prepareProjectInstructions(home, 20_000);
    expect(renderProjectInstructionFiles(files)!.match(/MINE/g)).toHaveLength(1);
  });
});

describe('“Add your instructions” may write that one file before it exists', () => {
  const load = async () => { vi.resetModules(); return import('../src/main/project-context'); };

  it('opens it empty and creates it', async () => {
    const { readContextFile, writeContextFile } = await load();
    const dir = path.dirname(own);
    expect(await readContextFile(dir, own)).toEqual({ ok: true, content: '' });
    expect(await writeContextFile(dir, own, 'Plain words.')).toEqual({ ok: true });
    expect(fs.readFileSync(own, 'utf8')).toBe('Plain words.');
  });

  it('creates no other missing file', async () => {
    const { writeContextFile } = await load();
    const other = path.join(home, '.claude', 'other.md');
    expect(await writeContextFile(path.dirname(own), other, 'x')).toMatchObject({ ok: false });
    expect(fs.existsSync(other)).toBe(false);
  });

  it('never replaces a link that points nowhere', async () => {
    const { readContextFile, writeContextFile } = await load();
    fs.symlinkSync(path.join(tmp, 'not-mounted', 'global.md'), own);
    expect(await readContextFile(path.dirname(own), own)).toMatchObject({ ok: false });
    expect(await writeContextFile(path.dirname(own), own, 'x')).toMatchObject({ ok: false });
    expect(fs.lstatSync(own).isSymbolicLink()).toBe(true);
  });
});
