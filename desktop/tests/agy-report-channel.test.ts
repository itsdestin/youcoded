import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyReportChannel, type AgyReport } from '../src/main/agy/report-channel';
import { reporterFiles } from '../src/main/agy/reporter-plugin';
import { channelDrained, channelIn, removeDir, runWith, tempDir, writePlugin } from './helpers/agy-reports';

// The line from Antigravity's hooks to one chat: who may use it, and what the script does in and outside a YouCoded chat.
const undo: Array<() => void> = [];
afterEach(() => { for (const f of undo.splice(0).reverse()) f(); });

function setup(): { dir: string; channel: AgyReportChannel } {
  const dir = tempDir();
  const channel = channelIn(dir);
  undo.push(() => removeDir(dir), () => channel.stop());
  return { dir, channel };
}
const send = (socket: string, bytes: string) => new Promise<void>((resolve) => {
  const c = net.connect(socket);
  c.on('error', () => { /* benign: the channel cut the sender off, which is what one test wants */ });
  c.on('close', () => resolve());
  c.on('data', () => undefined);
  c.end(bytes);
});
const stop = (token: string, over: Record<string, unknown> = {}) => `${JSON.stringify({ v: 1, token, event: 'Stop', root: 'R', conversation: 'R', idle: true, ...over })}\n`;

describe('AgyReportChannel', () => {
  it('gives a report only to the chat whose secret it carries', async () => {
    const { channel } = setup();
    const a: AgyReport[] = []; const b: AgyReport[] = [];
    const lineA = (await channel.open((r) => a.push(r)))!;
    const lineB = (await channel.open((r) => b.push(r)))!;
    const socket = lineA.env.YC_AGY_REPORT_SOCKET;
    expect(lineA.env.YC_AGY_REPORT_TOKEN).not.toBe(lineB.env.YC_AGY_REPORT_TOKEN);
    await send(socket, stop(lineA.env.YC_AGY_REPORT_TOKEN));
    await send(socket, stop('guessed'));
    await send(socket, 'not json\n');
    await send(socket, '[]\n');
    await send(socket, stop(lineA.env.YC_AGY_REPORT_TOKEN, { event: 'Approve' }));
    await send(socket, stop(lineA.env.YC_AGY_REPORT_TOKEN, { event: 'PreToolUse', call: { id: 'c', name: 'run_command' } })); // not listened to
    await send(socket, stop(lineA.env.YC_AGY_REPORT_TOKEN, { event: 'PostToolUse' })); // names no tool call
    await channelDrained(channel);
    expect(a).toEqual([{ event: 'Stop', root: 'R', conversation: 'R', idle: true }]);
    expect(b).toEqual([]);
  });

  it('hears nothing more once a chat has closed its line', async () => {
    const { channel } = setup();
    const got: AgyReport[] = [];
    const line = (await channel.open((r) => got.push(r)))!;
    line.close();
    await send(line.env.YC_AGY_REPORT_SOCKET, stop(line.env.YC_AGY_REPORT_TOKEN));
    await channelDrained(channel);
    expect(got).toEqual([]);
  });

  it('cuts off a sender that sends too much, and keeps working', async () => {
    const { channel } = setup();
    const got: AgyReport[] = [];
    const line = (await channel.open((r) => got.push(r)))!;
    await send(line.env.YC_AGY_REPORT_SOCKET, stop(line.env.YC_AGY_REPORT_TOKEN, { result: 'x'.repeat(600_000) }));
    await send(line.env.YC_AGY_REPORT_SOCKET, stop(line.env.YC_AGY_REPORT_TOKEN));
    await channelDrained(channel);
    expect(got).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('is private to this user, and comes back if its file is cleaned away', async () => {
    const { channel } = setup();
    const socket = (await channel.open(() => undefined))!.env.YC_AGY_REPORT_SOCKET;
    expect(fs.statSync(socket).mode & 0o077).toBe(0);
    fs.unlinkSync(socket);
    const got: AgyReport[] = [];
    const line = (await channel.open((r) => got.push(r)))!;
    await send(socket, stop(line.env.YC_AGY_REPORT_TOKEN));
    await channelDrained(channel);
    expect(got).toHaveLength(1);
  });

  it('keeps working when handling one report fails', async () => {
    const { dir } = setup();
    const logs: string[] = [];
    const channel = channelIn(dir, (m) => logs.push(m));
    undo.push(() => channel.stop());
    let seen = 0;
    const line = (await channel.open(() => { seen++; throw new Error('a fault of ours'); }))!;
    await send(line.env.YC_AGY_REPORT_SOCKET, stop(line.env.YC_AGY_REPORT_TOKEN));
    await send(line.env.YC_AGY_REPORT_SOCKET, stop(line.env.YC_AGY_REPORT_TOKEN));
    await channelDrained(channel);
    expect(seen).toBe(2);
    expect(logs).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')('a failure to listen gives null, and the next chat can still listen', async () => {
    const { dir } = setup();
    const inFile = path.join(dir, 'sub', 'r.sock');
    fs.writeFileSync(path.join(dir, 'sub'), ''); // a file where the folder should be
    const channel = new AgyReportChannel(inFile, process.execPath);
    undo.push(() => channel.stop());
    expect(await channel.open(() => undefined)).toBeNull();
    fs.unlinkSync(path.join(dir, 'sub'));
    fs.mkdirSync(path.join(dir, 'sub'), { mode: 0o700 });
    expect(await channel.open(() => undefined)).not.toBeNull();
  });

  it('answers null when it cannot listen', async () => {
    const { channel } = setup();
    channel.stop();
    expect(await channel.open(() => undefined)).toBeNull();
  });
});

describe('the reporter script', () => {
  const payload = (over: Record<string, unknown> = {}) => JSON.stringify({
    hookEventName: 'PostToolUse', conversationId: 'child', rootConversationId: 'root', transcriptPath: '/secret/place', modelName: 'm',
    toolCall: { id: 'c1', name: 'write_file', args: { TargetFile: 'a.txt', Content: 'y'.repeat(50_000) } }, result: 'z'.repeat(5_000_000), ...over,
  });
  /** The report that arrives, or undefined when the script sent none. */
  async function report(input: string): Promise<AgyReport | undefined> {
    const { dir, channel } = setup();
    writePlugin(dir);
    const got: AgyReport[] = [];
    const line = (await channel.open((r) => got.push(r)))!;
    expect(await runWith(process.execPath, ['report.cjs'], dir, line.env, input)).toEqual({ code: 0, stdout: '{}', stderr: '' });
    await channelDrained(channel);
    return got[0];
  }

  it('shortens long text so a report always fits, and leaves out what the app does not use', async () => {
    const got = (await report(payload()))!;
    expect(got.result!.length).toBeLessThan(8_100);
    expect(got.result).toMatch(/shortened by YouCoded/);
    expect(String(got.call!.args.Content).length).toBeLessThan(4_100);
    expect(JSON.stringify(got)).not.toMatch(/secret|modelName/);
  });

  it('keeps much more of a sub-agent\'s own report', async () => {
    const got = (await report(payload({ toolCall: { id: 'c1', name: 'send_message', args: { Recipient: 'root', Message: 'm'.repeat(30_000) } }, result: 'sent' })))!;
    expect(got.call!.args.Message).toHaveLength(30_000);
  });

  it('says nothing about the main agent\'s ordinary steps, which the chat already shows', async () => {
    expect(await report(payload({ conversationId: 'root', result: 'x' }))).toBeUndefined();
  });

  it.each([['broken input', '{nope'], ['no input', '']])('prints {} and exits 0 on %s', async (_name, input) => {
    expect(await report(input)).toBeUndefined();
  });

  it('works in a home folder that declares its JavaScript as modules', async () => {
    const { dir: home, channel } = setup();
    fs.writeFileSync(path.join(home, 'package.json'), '{"type":"module"}');
    const dir = path.join(home, '.gemini', 'plugin');
    fs.mkdirSync(dir, { recursive: true });
    writePlugin(dir);
    const got: AgyReport[] = [];
    const line = (await channel.open((r) => got.push(r)))!;
    const script = Object.keys(reporterFiles('linux')).find((name) => name.startsWith('report.'))!;
    expect(await runWith(process.execPath, [script], dir, line.env, payload())).toEqual({ code: 0, stdout: '{}', stderr: '' });
    await channelDrained(channel);
    expect(got).toHaveLength(1);
  });

  it('prints {} and exits 0 when the app is gone', async () => {
    const dir = writePlugin(tempDir());
    undo.push(() => removeDir(dir));
    const env = { YC_AGY_REPORT_SOCKET: path.join(dir, 'gone.sock'), YC_AGY_REPORT_TOKEN: 't' };
    expect(await runWith(process.execPath, ['report.cjs'], dir, env, payload())).toEqual({ code: 0, stdout: '{}', stderr: '' });
  });
});

describe.skipIf(process.platform === 'win32')('the hook command, as Antigravity runs it (sh -c in the plugin folder)', () => {
  const command = JSON.parse(reporterFiles('linux')['hooks.json']).youcoded.Stop[0].command as string;

  it('outside a YouCoded chat prints {} and starts no program', async () => {
    const dir = writePlugin(tempDir());
    undo.push(() => removeDir(dir));
    const started = path.join(dir, 'started');
    fs.writeFileSync(path.join(dir, 'report.cjs'), `require('fs').writeFileSync(${JSON.stringify(started)}, '')`);
    expect(await runWith('sh', ['-c', command], dir, { YC_AGY_REPORT_RUNTIME: process.execPath }, '{}')).toEqual({ code: 0, stdout: '{}\n', stderr: '' });
    expect(fs.existsSync(started)).toBe(false);
  });

  it('inside one prints only {} and the report arrives', async () => {
    const { dir, channel } = setup();
    writePlugin(dir);
    let arrived!: (r: AgyReport) => void;
    const got = new Promise<AgyReport>((resolve) => { arrived = resolve; });
    const line = (await channel.open((r) => arrived(r)))!;
    const input = JSON.stringify({ hookEventName: 'Stop', conversationId: 'C', rootConversationId: 'R', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
    expect(await runWith('sh', ['-c', command], dir, line.env, input)).toEqual({ code: 0, stdout: '{}\n', stderr: '' });
    expect(await got).toEqual({ event: 'Stop', root: 'R', conversation: 'C', idle: true, reason: 'NO_TOOL_CALL' });
  });
});
