// The reporter plugin's own files, run the way Antigravity runs them, and the recorded hook payloads put through them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AgyReportChannel, type AgyReport } from '../../src/main/agy/report-channel';
import { reporterFiles } from '../../src/main/agy/reporter-plugin';
import { recordedHooks, type AgyHookRecording } from './agy-replay';

/** A short private folder: a Unix socket path must stay under about 100 characters. */
export const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agyr-'));
export const removeDir = (dir: string): void => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
export const channelIn = (dir: string, log?: (message: string) => void): AgyReportChannel =>
  new AgyReportChannel(process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 'r.sock'), process.execPath, log);

export function writePlugin(dir: string): string {
  for (const [name, text] of Object.entries(reporterFiles(process.platform))) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

export interface HookRun { code: number | null; stdout: string; stderr: string }
/** Run a program with `input` on stdin; `env` is all it gets besides PATH. */
export function runWith(file: string, args: string[], cwd: string, env: Record<string, string>, input: string): Promise<HookRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env: { PATH: process.env.PATH, ...env } });
    const out: HookRun = { code: null, stdout: '', stderr: '' };
    child.stdout.on('data', (c) => { out.stdout += c; });
    child.stderr.on('data', (c) => { out.stderr += c; });
    child.stdin.on('error', () => { /* benign: the hook may finish without reading its input */ });
    child.on('error', reject);
    child.on('close', (code) => resolve({ ...out, code }));
    child.stdin.end(input);
  });
}

/** What the app receives for a hook recording: every recorded payload of the plugin's events, through the real script and channel. */
export async function recordedReports(name: AgyHookRecording): Promise<Array<{ at: number; report: AgyReport }>> {
  const dir = writePlugin(tempDir());
  const channel = channelIn(dir);
  const got: Array<{ at: number; report: AgyReport }> = [];
  let at = 0;
  const line = (await channel.open((report) => got.push({ at, report })))!;
  try {
    for (const hook of recordedHooks(name)) {
      if (!(hook.hookEventName in JSON.parse(reporterFiles('linux')['hooks.json']).youcoded)) continue;
      at = hook.at;
      await runWith(process.execPath, ['report.cjs'], dir, line.env, JSON.stringify(hook));
      // WHY a probe: the script is done once its line is written; this one, sent after it, arriving means that one was read too.
      await channelDrained(channel);
    }
    return got;
  } finally { channel.stop(); removeDir(dir); }
}

/** Resolves once everything sent to the channel before this call has been read. */
export async function channelDrained(channel: AgyReportChannel): Promise<void> {
  let seen!: () => void;
  const arrived = new Promise<void>((resolve) => { seen = resolve; });
  const probe = (await channel.open(() => seen()))!;
  const { connect } = await import('node:net');
  connect(probe.env.YC_AGY_REPORT_SOCKET).end(`${JSON.stringify({ v: 1, token: probe.env.YC_AGY_REPORT_TOKEN, event: 'Stop', root: 'probe', conversation: 'probe' })}\n`);
  await arrived;
  probe.close();
}
