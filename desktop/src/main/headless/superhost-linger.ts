// "Running while signed out" (systemd linger) is a setting of the whole account. A super-host turns it on; turning the
// super-host off turns it back off ONLY if we were the ones who turned it on (owner), and no super-host of ours is left.
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export type LingerRun = (cmd: string, args: string[]) => Promise<{ code: number; out?: string }>;
export interface LingerInput { configDir: string; user: string; run: LingerRun; /** what the caller just read of the setting */ known?: string }
/** One note per account, shared by the app's super-host and the typed one. */
const marker = (configDir: string): string => path.join(configDir, 'youcoded-superhost-linger');
const UNITS = ['youcoded-superhost.service', 'youcoded-superhost-app.service'];

/** Is running-while-signed-out off for this account? False when that cannot be told (nothing is claimed). */
export const lingerIsOff = (): Promise<boolean> => new Promise((res) => execFile('loginctl', ['show-user', os.userInfo().username, '--property=Linger', '--value'], { timeout: 10_000 }, (err, out) => res(!err && String(out).trim() === 'no')));

/** False when the computer refused. Already on: nothing is done and nothing is noted. */
export async function holdLinger(i: LingerInput): Promise<boolean> {
  const was = i.known ?? (await i.run('loginctl', ['show-user', i.user, '--property=Linger', '--value'])).out;
  if (was?.trim() === 'yes') return true;
  if ((await i.run('loginctl', ['enable-linger', i.user])).code !== 0) return false;
  await fs.promises.mkdir(i.configDir, { recursive: true });
  await fs.promises.writeFile(marker(i.configDir), '');
  return true;
}

export async function releaseLinger(i: LingerInput): Promise<void> {
  const file = marker(i.configDir);
  if (!(await fs.promises.lstat(file).then(() => true, () => false /* benign: we never turned it on */))) return;
  const wants = path.join(i.configDir, 'systemd', 'user', 'default.target.wants');
  for (const unit of UNITS) if (await fs.promises.lstat(path.join(wants, unit)).then(() => true, () => false /* benign: not enabled */)) return;
  if ((await i.run('loginctl', ['disable-linger', i.user])).code === 0) await fs.promises.rm(file, { force: true });
}
