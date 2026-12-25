// "Sign in again" repairs the same Drive connection, and a phone never runs the install
// script. Stand-in `rclone` and `bash` on PATH: no real login, config or install.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { authGdrive, checkGdriveRemote, installRclone } from '../src/main/sync-setup-handlers';
import { setRunningOnPhone } from '../src/main/backup-platform';

let dir: string;
let log: string;
const realPath = process.env.PATH;

// The stand-in keeps its "remotes" in a text file, one name per line. `config create`/`update` succeed unless
// STUB_FAIL is set; `config delete` removes a line. A signed-in remote (listed in $STUB_REMOTES.tokens)
// shows a token; a half-made one does not, as real rclone leaves it.
const RCLONE = `#!/bin/sh
echo "$@" >> "$STUB_LOG"
case "$1" in
  listremotes) [ -n "$STUB_NOLIST" ] && { echo "config is locked" >&2; exit 1; }; while read -r n; do [ -n "$n" ] && echo "$n:"; done < "$STUB_REMOTES"; exit 0 ;;
  config)
    case "$2" in
      show) echo "type = drive"; grep -qx "$3" "$STUB_REMOTES.tokens" && echo 'token = {"access_token":"x"}'; exit 0 ;;
      create) echo "$3" >> "$STUB_REMOTES"
        # A sign-in waiting on a browser tab nobody finishes (once).
        if [ -f "$STUB_REMOTES.hang" ]; then rm "$STUB_REMOTES.hang"; exec sleep 30; fi
        [ -n "$STUB_FAIL" ] && { echo "sign-in failed" >&2; exit 1; }; echo "$3" >> "$STUB_REMOTES.tokens"; exit 0 ;;
      update) [ -n "$STUB_FAIL" ] && { echo "sign-in failed" >&2; exit 1; }; exit 0 ;;
      delete) grep -vx "$3" "$STUB_REMOTES" > "$STUB_REMOTES.new"; mv "$STUB_REMOTES.new" "$STUB_REMOTES"; exit 0 ;;
    esac ;;
esac
exit 0
`;

const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
const remotes = () => fs.readFileSync(path.join(dir, 'remotes'), 'utf8').split('\n').filter(Boolean);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdrive-stub-'));
  log = path.join(dir, 'calls.log');
  fs.mkdirSync(path.join(dir, 'bin'));
  for (const name of ['rclone', 'bash']) {
    fs.writeFileSync(path.join(dir, 'bin', name), name === 'rclone' ? RCLONE : '#!/bin/sh\necho "bash $@" >> "$STUB_LOG"\nexit 0\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(dir, 'remotes'), 'gdrive\n');
  fs.writeFileSync(path.join(dir, 'remotes.tokens'), 'gdrive\n');
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${realPath}`;
  process.env.STUB_LOG = log;
  process.env.STUB_REMOTES = path.join(dir, 'remotes');
  delete process.env.STUB_FAIL; delete process.env.STUB_NOLIST;
});
afterEach(() => {
  process.env.PATH = realPath;
  delete process.env.STUB_LOG; delete process.env.STUB_REMOTES; delete process.env.STUB_FAIL;
  setRunningOnPhone(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// Not on Windows: the stand-in is a shell script, and Windows starts only a real `rclone.exe`.
describe.skipIf(process.platform === 'win32')('authGdrive', () => {
  it('a second account is saved against the connection just made, not the first one', async () => {
    const r = await authGdrive();
    expect(r).toMatchObject({ success: true, remoteName: 'gdrive2' });
    expect(lines()).toContain('config create gdrive2 drive');
  });

  it('a failed or abandoned new sign-in leaves nothing behind', async () => {
    process.env.STUB_FAIL = '1';
    const r = await authGdrive();
    expect(r.success).toBe(false);
    expect(remotes()).toEqual(['gdrive']);
  });

  // Without the list there is no telling whether 'gdrive' is free: creating it would overwrite a working one.
  it.each([undefined, 'gdrive'])('touches nothing when the existing connections cannot be read (repairing: %s)', async (name) => {
    process.env.STUB_NOLIST = '1';
    process.env.STUB_FAIL = '1';
    const r = await authGdrive(name);
    expect(r.success).toBe(false);
    expect(lines().filter(l => /^config (create|update|delete)/.test(l))).toEqual([]);
    expect(remotes()).toEqual(['gdrive']);
  });

  it('a half-made connection with no token (app quit mid-sign-in) does not count as connected', async () => {
    fs.writeFileSync(path.join(dir, 'remotes'), 'gdrive\nwork\n');
    fs.writeFileSync(path.join(dir, 'remotes.tokens'), 'work\n');
    expect(await checkGdriveRemote()).toEqual({ configured: true, remoteName: 'work' });
    fs.writeFileSync(path.join(dir, 'remotes.tokens'), '');
    expect(await checkGdriveRemote()).toEqual({ configured: false, remoteName: null });
  });

  it('starting again stops the sign-in still waiting, and its half-made connection goes first', async () => {
    fs.writeFileSync(path.join(dir, 'remotes.hang'), '');
    const abandoned = authGdrive();
    await vi.waitFor(() => expect(lines()).toContain('config create gdrive2 drive'));
    const again = await authGdrive();
    expect(await abandoned).toMatchObject({ success: false, error: "Google sign-in wasn't finished." });
    expect(again).toEqual({ success: true, remoteName: 'gdrive2' });
    expect(remotes()).toEqual(['gdrive', 'gdrive2']);
  }, 15_000);

  it('a failure reads as one sentence, with rclone\'s own words kept as details', async () => {
    process.env.STUB_FAIL = '1';
    expect(await authGdrive()).toMatchObject({ error: "Google sign-in wasn't finished.", details: 'sign-in failed\n' });
  });

  it('re-authorises the SAME connection when told which one — never creates gdrive2', async () => {
    const r = await authGdrive('gdrive');
    expect(r).toEqual({ success: true, remoteName: 'gdrive' });
    expect(lines()).toContain('config update gdrive');
    expect(lines().some((l) => l.startsWith('config create'))).toBe(false);
    expect(remotes()).toEqual(['gdrive']);
  });

  it('a failed re-authorisation leaves the connection exactly as it was', async () => {
    process.env.STUB_FAIL = '1';
    const r = await authGdrive('gdrive');
    expect(r.success).toBe(false);
    expect(r.remoteName).toBe('gdrive');
    expect(remotes()).toEqual(['gdrive']);
    expect(lines().some((l) => l.startsWith('config delete'))).toBe(false);
  });

  it('when the connection is gone entirely, makes it again under the SAME name', async () => {
    fs.writeFileSync(path.join(dir, 'remotes'), 'other\n');
    const r = await authGdrive('gdrive');
    expect(r.success).toBe(true);
    expect(lines()).toContain('config create gdrive drive');
    expect(lines().some((l) => l.includes('gdrive2'))).toBe(false);
  });

  it('and if that fresh sign-in fails, removes the empty connection it just made', async () => {
    fs.writeFileSync(path.join(dir, 'remotes'), 'other\n');
    process.env.STUB_FAIL = '1';
    const r = await authGdrive('gdrive');
    expect(r.success).toBe(false);
    expect(remotes()).toEqual(['other']);
  });

  it('refuses a name that is not a plain connection name (it becomes a command argument)', async () => {
    const r = await authGdrive('--config=/etc/passwd');
    expect(r.success).toBe(false);
    expect(lines()).toEqual([]);
  });
});

describe('installRclone on a phone', () => {
  it('refuses instead of running the install script, and says it in plain words', async () => {
    setRunningOnPhone(true);
    const r = await installRclone();
    expect(r.success).toBe(false);
    expect(r.error).toBe("Google Drive backup isn't available on this phone.");
    expect(lines()).toEqual([]); // neither bash nor curl was started
  });
});
