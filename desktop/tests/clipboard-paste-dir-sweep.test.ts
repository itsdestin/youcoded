// A pasted-image folder that is not the usual one (usual name taken by someone else) must be reused and swept.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const redrawn = Buffer.from('redrawn by us');
vi.mock('electron', () => ({
  clipboard: { read: async () => [{ types: ['image/png'], getType: async () => new Blob([png]) }] },
  dialog: {}, shell: {},
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, toPNG: () => redrawn }) },
}));

describe('clipboard:save-image fallback folder', () => {
  it('reuses the fresh folder and sweeps it', async () => {
    // Use a private scratch temp area so the real one is never touched.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-sweep-test-'));
    // WHY: spy on os.tmpdir itself, not TMPDIR — Windows reads TEMP/TMP, so an env override would leave the real
    // temp folder in play there.
    vi.spyOn(os, 'tmpdir').mockReturnValue(scratch);
    vi.resetModules();
    const { shellChannels, cleanupClipboardTemp } = await import('../src/main/ipc/shell');
    const usual = path.join(os.tmpdir(), 'claude-desktop-attachments');
    // Squat the usual name with a plain file so it can never be a private folder.
    fs.writeFileSync(usual, 'x');
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as any);
    try {
      const h: any = shellChannels.find((c: any) => c.name === 'clipboard:save-image')!;
      const a = await h.handler();
      const b = await h.handler();
      // A pasted PNG is redrawn, never saved as it came: hidden extras (location, author) stay out of the file.
      expect(fs.readFileSync(a).equals(redrawn)).toBe(true);
      expect(path.dirname(a)).toBe(path.dirname(b));
      expect(path.dirname(a)).not.toBe(usual);
      const age = (file: string, ms: number) => fs.utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
      // A picture pasted into a message that is still being written must not disappear under it.
      age(a, 2 * 3600_000);
      await cleanupClipboardTemp();
      expect(fs.existsSync(a)).toBe(true);
      age(a, 8 * 24 * 3600_000);
      await cleanupClipboardTemp();
      expect(fs.existsSync(a)).toBe(false);
      fs.rmSync(path.dirname(a), { recursive: true, force: true });
    } finally { vi.restoreAllMocks(); fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); }
  });
});
