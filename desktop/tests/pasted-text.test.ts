import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { savePastedText } from '../src/main/pasted-text';
import { MAX_UPLOAD_BYTES } from '../src/shared/upload-limits';
import { isPastedTextPath } from '../src/shared/pasted-text';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pasted-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('savePastedText', () => {
  it('writes the words, newlines and all, under a name the app picks', async () => {
    const file = await savePastedText('one\n\ttwo\n', dir);
    expect(file && isPastedTextPath(file)).toBe(true);
    expect(fs.readFileSync(file!, 'utf8')).toBe('one\n\ttwo\n');
  });
  it('refuses what is not text, or too big', async () => {
    expect(await savePastedText(42, dir)).toBeNull();
    expect(await savePastedText('', dir)).toBeNull();
    expect(await savePastedText('x'.repeat(MAX_UPLOAD_BYTES + 1), dir)).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
