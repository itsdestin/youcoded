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
import { writeContextFile } from '../src/main/project-context';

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
