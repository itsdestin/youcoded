// launch-fast-settings.ts — the two tiny settings FILES that start a Claude Code chat with Fast mode on or off (`--settings <file>`; `fastMode` is a Claude Code setting).
// WHY a file and not inline JSON: quotes in an argument are unsafe on a Windows `.cmd` shim (same reason as talk-only-settings.ts). WHY two fixed files: the content never varies, so nothing per chat is written.
// WHY done here, async, BEFORE the session is created: createSession is synchronous and must not touch the disk (main-blocking-calls.test.ts).
import fs from 'fs';
import path from 'path';

export const fastSettingsPath = (userData: string, on: boolean): string => path.join(userData, on ? 'launch-fast-on.json' : 'launch-fast-off.json');

/** Make sure the file exists (written once; a start never reads a half-written one) and answer its path. */
export async function prepareFastSettings(userData: string, on: boolean): Promise<string> {
  const file = fastSettingsPath(userData, on);
  const body = JSON.stringify({ fastMode: on });
  if ((await fs.promises.readFile(file, 'utf8').catch(() => null /* benign: not written yet */)) === body) return file;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, body, 'utf8');
  await fs.promises.rename(tmp, file);
  return file;
}
