// @vitest-environment node
// The project page's "N files" is this walk. Its list reads the disk, so this has to as well: an answer remembered
// from a moment when the folder was gone or half filled is a "0 files" above a full list.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { projectAllFiles } from '../../src/main/artifacts/projects-index';

let base: string;
let root: string;
const fill = (dir: string) => {
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'f1.md'), 'a');
  fs.writeFileSync(path.join(dir, 'sub', 's1.md'), 'b');
};
const count = async () => (await projectAllFiles(root)).files.length;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'count-'));
  root = path.join(base, 'c4');
  fill(root);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

it('counts a folder that was moved away and put back straight after', async () => {
  const away = path.join(base, 'outside');
  fs.renameSync(root, away);
  expect(await count()).toBe(0);
  fs.renameSync(away, root);
  expect(await count()).toBe(2);
});

it('counts files that arrive right after an empty count', async () => {
  fs.rmSync(root, { recursive: true });
  fs.mkdirSync(root);
  expect(await count()).toBe(0);
  fill(root);
  expect(await count()).toBe(2);
});
