// Git can be installed after YouCoded starts (first-run setup does it). Asking about a page's .sh program must not fix
// the answer for the session, nor the answer the assistant's own command tool remembers.
import { describe, it, expect, vi } from 'vitest';

const detectShell = vi.fn(() => ({ cmd: 'powershell.exe', args: [], label: 'PowerShell' }));
const getShell = vi.fn(() => detectShell());
vi.mock('../src/main/harness/tools/bash', () => ({ detectShell: () => detectShell(), getShell: () => getShell() }));

import { interpreterFor } from '../src/main/pages/page-interpreter';

describe('a .sh page program on Windows', () => {
  it('finds Git Bash installed after the first look, without touching the shell the chat tool remembers', () => {
    expect(interpreterFor('a.sh', 'win32')).toBeNull();
    detectShell.mockReturnValue({ cmd: 'C:/Program Files/Git/bin/bash.exe', args: [], label: 'bash (Git Bash)' });
    expect(interpreterFor('a.sh', 'win32')?.command).toBe('C:/Program Files/Git/bin/bash.exe');
    expect(getShell).not.toHaveBeenCalled();
  });
});
