// WHY: generated paraId / durableId values must stay below 0x7FFFFFFF or Word
// may report unreadable content. Force the random source to return the worst
// case (all 0xFF bytes) for the first rolls and check the ids the app added.
import { describe, it, expect, vi } from 'vitest';
import { readFile, mkdtemp, rm, copyFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import JSZip from 'jszip';

let forced = 0;
vi.mock('crypto', async (orig) => {
  const real: any = await orig();
  const randomBytes = (n: number) =>
    forced-- > 0 ? Buffer.alloc(n, 0xff) : real.randomBytes(n);
  return { ...real, randomBytes, default: { ...(real.default ?? real), randomBytes } };
});

import { addDocxComment } from '../src/main/doc-comments/docx-comments';

async function allIds(file: string): Promise<string[]> {
  const zip = await JSZip.loadAsync(await readFile(file));
  const out: string[] = [];
  for (const name of Object.keys(zip.files)) {
    if (!name.startsWith('word/') || !name.endsWith('.xml')) continue;
    const xml = await zip.file(name)!.async('string');
    for (const m of xml.matchAll(/(?:paraId|durableId)="([0-9A-Fa-f]{8})"/g)) out.push(m[1].toUpperCase());
  }
  return out;
}

describe('docx-comments generated ids stay in Word-valid range', () => {
  it('never writes a new paraId/durableId >= 0x7FFFFFFF', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'docx-ids-'));
    try {
      const target = join(dir, 'a.docx');
      await copyFile(join(__dirname, 'fixtures/doc-comments/launch-brief.docx'), target);
      const before = new Set(await allIds(target));
      forced = 3; // first rolls are the worst case
      const r = await addDocxComment({
        absolutePath: target,
        path: 'docs/a.docx',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'Marketing emails go out the same morning as the public launch.', prefix: '', suffix: '', occurrence: 0 } },
        text: 'x',
        author: 'user',
      });
      expect(r.ok).toBe(true);
      const added = (await allIds(target)).filter((id) => !before.has(id));
      expect(added.length).toBeGreaterThan(0);
      for (const id of added) expect(parseInt(id, 16)).toBeLessThan(0x7fffffff);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
