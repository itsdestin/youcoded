// Shared by the AgyAcpClient / AcpTranslator tests: spawn the fake `agy acp` over a recorded session and
// read the recordings back. The fake lives in tests/helpers/fake-agy-acp.mjs; the recordings are real traffic.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyAcpClient, type AgyNotification } from '../../src/main/agy/acp-client';
import type { AcpPermissionOption, AcpPermissionOutcome, AcpSessionNotification } from '../../src/main/agy/acp-types';

export const FAKE_AGY = fileURLToPath(new URL('./fake-agy-acp.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('../fixtures/agy-acp/', import.meta.url));

export function fixturePath(name: string): string { return path.join(FIXTURES, `${name}.jsonl`); }

/** Every session/update the agent sent in a recording, in order. */
export function recordedUpdates(name: string): AcpSessionNotification[] {
  return fs.readFileSync(fixturePath(name), 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l) as { dir: string; msg: { method?: string; params?: AcpSessionNotification } })
    .filter((e) => e.dir === 'in' && e.msg.method === 'session/update').map((e) => e.msg.params!);
}

export interface FakeRun {
  client: AgyAcpClient;
  notifications: AgyNotification[];
  /** Every line the client wrote, parsed — read from the fake's own log, so it is what really crossed the pipe. */
  sent(): Array<Record<string, any>>;
  dispose(): Promise<void>;
}

/** The answer for a plain Allow or Deny: one of the options agy offered, or null when it offered none of that kind. */
export function permissionOutcome(options: AcpPermissionOption[], decision: 'allow' | 'deny'): AcpPermissionOutcome | null {
  const picked = options.find((o) => o.kind === (decision === 'allow' ? 'allow_once' : 'reject_once'));
  return picked ? { outcome: 'selected', optionId: picked.optionId } : null;
}

const dirs: string[] = [];
export function removeTempDirs(): void {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** Start the fake replaying `fixture`. `env` carries the fake's AGY_FAKE_* switches. */
export function startFake(fixture: string, env: Record<string, string> = {}, clientOptions: Partial<ConstructorParameters<typeof AgyAcpClient>[0]> = {}): FakeRun {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-fake-'));
  dirs.push(dir);
  const logFile = path.join(dir, 'sent.jsonl');
  fs.writeFileSync(logFile, '');
  const client = new AgyAcpClient({
    binaryPath: process.execPath, args: [FAKE_AGY, fixturePath(fixture)], cwd: dir,
    env: { AGY_FAKE_LOG: logFile, ...env }, closeGraceMs: 5000, ...clientOptions,
  });
  const notifications: AgyNotification[] = [];
  client.on('notification', (n: AgyNotification) => notifications.push(n));
  return {
    client, notifications,
    sent: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    dispose: () => client.close(),
  };
}

/** The session/update notifications collected so far, as the translator takes them. */
export function updatesOf(run: FakeRun): AcpSessionNotification[] {
  return run.notifications.filter((n) => n.method === 'session/update').map((n) => n.params as AcpSessionNotification);
}
