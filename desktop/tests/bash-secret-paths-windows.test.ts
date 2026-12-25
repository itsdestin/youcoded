import { describe, it, expect, vi } from 'vitest';
// Windows paths use `\`, which a `/` glob would never match. Its own file: the vi.mock swaps `path` for
// win32 file-wide, so Linux and macOS CI catch it too.
vi.mock('path', async () => { const p: any = await vi.importActual('path'); return { ...p.win32, default: p.win32 }; });
vi.mock('os', async () => { const o: any = await vi.importActual('os'); return { ...o, homedir: () => 'C:\\Users\\me', default: { ...o, homedir: () => 'C:\\Users\\me' } }; });
import { secretPathVerdict } from '../src/main/harness/tools/bash-secret-paths';
const ctx = { cwd: 'C:\\Users\\me\\proj', home: 'C:\\Users\\me' };
describe('win glob', () => {
  it.each(['cat .env*', 'cat .e?v', 'cat .en[v]'])('%s', (cmd) => {
    expect(secretPathVerdict(cmd, ctx)?.kind).toBe('secret-maybe');
  });
  it('cat ~/.ss*/id_rsa names a private key outright', () => {
    expect(secretPathVerdict('cat ~/.ss*/id_rsa', ctx)?.kind).toBe('secret-path');
  });
  it.each(['cat *.ts', 'rm -rf *'])('%s quiet', (cmd) => { expect(secretPathVerdict(cmd, ctx)).toBeNull(); });
});
