// A file the computer will not hand over is answered in words, never as raw system text.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, promises as fsPromises } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readArtifactText } from '../../src/main/artifacts/read-service';
import { describeReadError } from '../../src/renderer/components/artifact-views/read-error-copy';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'rs-refused-')); writeFileSync(join(root, 'a.txt'), 'x'); });
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const failOpen = (code: string) => vi.spyOn(fsPromises, 'open').mockRejectedValue(Object.assign(new Error(`${code}: nope`), { code }));

describe('readArtifactText when the system refuses', () => {
  it.each(['EACCES', 'EPERM'])('answers permission-denied for %s', async (code) => {
    failOpen(code);
    expect(await readArtifactText(root, 'a.txt')).toEqual({ ok: false, error: 'permission-denied' });
    expect(describeReadError('permission-denied')).toBe('This computer didn’t allow YouCoded to read this file.');
  });

  it('treats a path through what is now a file as gone', async () => {
    expect(await readArtifactText(root, 'a.txt/inside.txt')).toMatchObject({ ok: true, orphan: true, content: null });
  });
});
