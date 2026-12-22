// The Claude Code command itself: found, installed when missing, and run.
import { describe, expect, it } from 'vitest';
import { commandForExec } from '../src/main/prerequisite-installer';

// Windows runs npm's `claude.cmd` through cmd.exe, which would cut an unquoted path at the first space.
describe('commandForExec', () => {
  const npm = 'C:\\Users\\Jo Smith\\AppData\\Roaming\\npm\\claude.cmd';
  it('quotes a .cmd path for the Windows shell', () => {
    expect(commandForExec(npm, 'win32')).toEqual({ file: `"${npm}"`, shell: true });
  });
  it('leaves everything else as it is, with no shell', () => {
    expect(commandForExec('C:\\Program Files\\x\\claude.exe', 'win32')).toEqual({ file: 'C:\\Program Files\\x\\claude.exe', shell: false });
    expect(commandForExec('/home/jo smith/.local/bin/claude', 'linux')).toEqual({ file: '/home/jo smith/.local/bin/claude', shell: false });
  });
});
