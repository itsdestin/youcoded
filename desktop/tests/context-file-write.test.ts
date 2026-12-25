// Saving an instruction file: what reaches the disk. The home folder is a temporary one.
import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = vi.hoisted(() => {
  const f = require('fs'), p = require('path'), o = require('os');
  return f.mkdtempSync(p.join(o.tmpdir(), 'context-write-')) as string;
});
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const homedir = () => `${root}/home`;
  return { ...real, default: { ...real, homedir }, homedir };
});
import { readContextFile, writeContextFile } from '../src/main/project-context';

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('writeContextFile', () => {
  it.skipIf(process.platform === 'win32')('writes through a linked CLAUDE.md, keeping the link and the mode', async () => {
    const project = path.join(root, 'project');
    fs.mkdirSync(project, { recursive: true });
    const real = path.join(root, 'shared-rules.md');
    fs.writeFileSync(real, 'old', { mode: 0o600 });
    const link = path.join(project, 'CLAUDE.md');
    fs.symlinkSync(real, link);
    expect(await writeContextFile(project, link, 'new text')).toEqual({ ok: true });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf8')).toBe('new text');
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(root).filter((n) => n.includes('.tmp.'))).toEqual([]);
  });
});

// A new project has no instructions file: "Add instructions" may write that one, and nothing else new.
describe('a project’s first instructions file', () => {
  const fresh = () => {
    const project = fs.mkdtempSync(path.join(root, 'fresh-'));
    return { project, file: path.join(project, 'CLAUDE.md') };
  };

  it('reads as empty before it exists, and saving creates it', async () => {
    const { project, file } = fresh();
    expect(await readContextFile(project, file)).toEqual({ ok: true, content: '' });
    expect(await writeContextFile(project, file, 'Always cite page numbers.')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('Always cite page numbers.');
  });

  it('refuses any other new file, and a project folder that is not there', async () => {
    const { project } = fresh();
    for (const other of [path.join(project, 'AGENTS.md'), path.join(project, 'notes.md'), path.join(root, 'CLAUDE.md')]) {
      expect(await writeContextFile(project, other, 'x')).toEqual({ ok: false, error: 'not-a-context-file' });
      expect(fs.existsSync(other)).toBe(false);
    }
    const gone = path.join(root, 'never-made');
    expect((await writeContextFile(gone, path.join(gone, 'CLAUDE.md'), 'x')).ok).toBe(false);
    expect(fs.existsSync(gone)).toBe(false);
  });
});

it.skipIf(process.platform === 'win32')('says when an instruction file is a link to a password file, so no draft of it is kept', async () => {
  const project = fs.mkdtempSync(path.join(root, 'linked-'));
  fs.writeFileSync(path.join(project, '.env'), 'K=1');
  const file = path.join(project, 'CLAUDE.md');
  fs.symlinkSync(path.join(project, '.env'), file);
  expect(await readContextFile(project, file)).toEqual({ ok: true, content: 'K=1', secret: true });
});
