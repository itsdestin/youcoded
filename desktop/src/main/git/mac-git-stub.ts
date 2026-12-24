// A Mac without Apple's developer tools still has /usr/bin/git: a stand-in that opens Apple's install window every
// time it runs. It is treated as no Git at all, so closing that window once is respected at later launches and chats.
import fs from 'fs';
import path from 'path';

// Where the real git can live behind the stand-in. xcode_select_link points at whichever tools are chosen.
const APPLE_TOOLS = ['/Library/Developer/CommandLineTools/usr/bin/git', '/Applications/Xcode.app/Contents/Developer', '/var/db/xcode_select_link'];

// Tools do not disappear while the app runs, so a yes is kept; a no is asked again (setup may have installed them).
let toolsSeen = false;

async function exists(file: string): Promise<boolean> {
  try { await fs.promises.access(file); return true; }
  catch { return false; } // benign: not there
}

export async function gitWouldOpenInstallWindow(): Promise<boolean> {
  if (process.platform !== 'darwin' || toolsSeen) return false;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const git = path.join(dir || '.', 'git');
    if (!(await exists(git))) continue;
    if (git !== '/usr/bin/git') return false; // the person's own git comes first
    for (const tools of [process.env.DEVELOPER_DIR, ...APPLE_TOOLS]) {
      if (tools && await exists(tools)) { toolsSeen = true; return false; }
    }
    return true;
  }
  return false;
}

/** What running git with none installed throws, so callers need no second path. */
export const noGitError = () => Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
