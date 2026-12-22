// The Claude Code command itself: installed first when a chat needs it and it is missing (a resume, or a quick New
// conversation, never passes the model picker's "not installed" row), and run safely.
import { describe, expect, it, vi } from 'vitest';
import { claudeRefusal, commandForExec } from '../src/main/prerequisite-installer';

describe('claudeRefusal', () => {
  it('installs nothing when Claude Code is there', async () => {
    const install = vi.fn(async () => ({ success: true }));
    expect(await claudeRefusal(() => true, install)).toBeNull();
    expect(install).not.toHaveBeenCalled();
  });

  it('installs it when missing, and carries on', async () => {
    const install = vi.fn(async () => ({ success: true }));
    expect(await claudeRefusal(() => false, install, async () => true)).toBeNull();
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('says there is no internet instead of trying to install', async () => {
    const install = vi.fn(async () => ({ success: true }));
    expect(await claudeRefusal(() => false, install, async () => false)).toContain("no internet connection");
    expect(install).not.toHaveBeenCalled();
  });

  it('gives one plain sentence when that fails, never the installer\'s command', async () => {
    const answer = await claudeRefusal(() => false, async () => ({ success: false, error: 'Command failed: bash -c curl' }), async () => true);
    expect(answer).toBe("Claude Code couldn't be installed. Install it from Settings to see why.");
  });
});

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
