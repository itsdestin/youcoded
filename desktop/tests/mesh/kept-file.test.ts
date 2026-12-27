// The second copy of a small settings file: one damaged file changes nothing, and two damaged ones never read as "never chosen".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadKept, saveKept } from '../../src/main/mesh/kept-file';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-'));
afterEach(() => { for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f)); });
const file = path.join(dir, 'a.json');
const read = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as { on: boolean } : undefined);

describe('a kept file', () => {
  it('never written is not damaged', async () => { expect(await loadKept(file, read)).toBeNull(); });
  it('one damaged or missing copy is read from the other', async () => {
    await saveKept(file, { on: false });
    for (const bad of ['{"on":', '[1]', 'null']) { fs.writeFileSync(file, bad); expect(await loadKept(file, read)).toEqual({ value: { on: false } }); }
    fs.rmSync(file); expect(await loadKept(file, read)).toEqual({ value: { on: false } });
  });
  it('a file written before there was a spare gets one when it is read', async () => {
    fs.writeFileSync(file, '{"on":true}'); await loadKept(file, read);
    fs.writeFileSync(file, 'x'); expect(await loadKept(file, read)).toEqual({ value: { on: true } });
  });
  it('both damaged, or the only one damaged, says damaged', async () => {
    fs.writeFileSync(file, 'x'); expect(await loadKept(file, read)).toBe('damaged');
    fs.writeFileSync(`${file}.good`, ''); expect(await loadKept(file, read)).toBe('damaged');
  });
});
