// Network and FUSE folders can refuse chmod: the permissions were only being kept, so the save still happens.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finishCopy } from '../../src/main/office/office-commands';

describe('finishing an Office save', () => {
  it('goes through where the folder refuses to set permissions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-finish-'));
    const file = path.join(dir, 'a.docx');
    fs.writeFileSync(file, 'PK\x03\x04rest');
    const probe = await fs.promises.open(file, 'r');
    const chmod = vi.spyOn(Object.getPrototypeOf(probe), 'chmod').mockRejectedValue(Object.assign(new Error('not supported'), { code: 'ENOTSUP' }));
    await probe.close();
    try {
      await expect(finishCopy(file, { mode: 0o100644, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 })).resolves.toBeUndefined();
      expect(chmod).toHaveBeenCalled();
    } finally {
      chmod.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
