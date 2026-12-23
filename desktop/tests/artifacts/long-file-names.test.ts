// A file name near the file system's 255-byte limit can still be written: the temporary copy gets a shorter name.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { casWrite, sweepStaleTmp, tmpPathFor, CAS_REPLACE_ANY } from '../../src/main/artifacts/cas-write';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-long-name-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

// 240 bytes, plain and with three-byte characters.
const names = [`${'a'.repeat(237)}.md`, `${'字'.repeat(79)}.md`];

describe('long file names', () => {
  it.each(names)('can be written through the temporary-file route (%#)', async (name) => {
    const target = path.join(dir, name);
    expect((await casWrite(target, CAS_REPLACE_ANY, 'words')).committed).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('words');
    expect(Buffer.byteLength(path.basename(tmpPathFor(target)))).toBeLessThanOrEqual(255);
  });

  it.each([...names, 'short.md'])('still sweeps up an old temporary file left behind (%#)', async (name) => {
    const orphan = tmpPathFor(path.join(dir, name));
    fs.writeFileSync(orphan, 'x');
    fs.utimesSync(orphan, new Date(0), new Date(0));
    await sweepStaleTmp(dir, name);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it('leaves a short name\'s temporary file named after it, as before', () => {
    expect(path.basename(tmpPathFor(path.join(dir, 'foo.json')))).toMatch(new RegExp(`^foo\\.json\\.${process.pid}\\.\\d+\\.tmp$`));
  });
});
