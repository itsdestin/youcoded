// Project View seeds Home on first use only, the same rule as the new-chat folder list.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProjectsIndex } from '../../src/main/artifacts/projects-index';

const file = () => path.join(os.homedir(), '.claude', 'youcoded-folders.json');
let before: string | null;
beforeEach(() => { before = fs.existsSync(file()) ? fs.readFileSync(file(), 'utf8') : null; fs.mkdirSync(path.dirname(file()), { recursive: true }); });
afterEach(() => { if (before === null) fs.rmSync(file(), { force: true }); else fs.writeFileSync(file(), before); });

const names = async () => (await listProjectsIndex()).projects.map((p) => p.path);

describe('the Home project', () => {
  it('is offered when nothing was ever saved', async () => {
    fs.rmSync(file(), { force: true });
    expect(await names()).toHaveLength(1);
  });

  it('stays gone once the person emptied the list', async () => {
    fs.writeFileSync(file(), '[]');
    expect(await names()).toEqual([]);
  });
});
