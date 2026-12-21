import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readArtifactText } from '../../src/main/artifacts/read-service';

// WHY: a Latin-1 file opened as text then saved would permanently lose its bytes,
// so it must come back as binary (read-only) with no text content.
describe('readArtifactText with non-UTF-8 text', () => {
  it('treats Latin-1 bytes as binary, and valid UTF-8 as text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rs-nonutf8-'));
    try {
      mkdirSync(join(root, '.youcoded'));
      writeFileSync(join(root, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
      writeFileSync(join(root, 'ok.txt'), 'café', 'utf8');
      const bad: any = await readArtifactText(root, 'latin.txt', { full: true } as any);
      expect(bad.ok).toBe(true);
      expect(bad.binary).toBe(true);
      expect(bad.content).toBeNull();
      const good: any = await readArtifactText(root, 'ok.txt', { full: true } as any);
      expect(good.binary).toBe(false);
      expect(good.content).toBe('café');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
