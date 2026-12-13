import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SyncService } from '../src/main/sync-service';

// The no-rsync fallback (always on Windows) must refresh files already copied earlier in the
// same dated folder, not skip them.
describe('rsyncOrCp cp fallback', () => {
  it('overwrites an older destination file but keeps a newer one', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpfb-'));
    const src = path.join(root, 'src'); const dst = path.join(root, 'dst');
    fs.mkdirSync(src); fs.mkdirSync(dst);
    fs.writeFileSync(path.join(src, 'a.md'), 'new');
    fs.writeFileSync(path.join(src, 'b.md'), 'src-old');
    fs.writeFileSync(path.join(dst, 'a.md'), 'old');
    fs.writeFileSync(path.join(dst, 'b.md'), 'dst-newer');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(dst, 'a.md'), past, past);
    fs.utimesSync(path.join(src, 'b.md'), past, past);
    const orig = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const svc = new SyncService(root);
      await (svc as any).rsyncOrCp(src, dst);
    } finally {
      Object.defineProperty(process, 'platform', orig);
    }
    expect(fs.readFileSync(path.join(dst, 'a.md'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(dst, 'b.md'), 'utf8')).toBe('dst-newer');
    fs.rmSync(root, { recursive: true, force: true });
  });
});
