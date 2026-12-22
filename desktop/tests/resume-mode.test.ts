// A reopened chat comes back in the permission mode it last had (Destin, 2026-12-21: "yes always reopen with same permissions settings").
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveResumeMode, type ResumeModeSources, type ResumeStartOpts } from '../src/main/carried-start';
import { lastTranscriptMode } from '../src/main/transcript-permission-mode';
import { claudeStartMode } from '../src/main/claude-start-mode';
import { buildSessionCreateArgs } from '../src/shared/session-create-args';
import { NativeSessionHost } from '../src/main/harness/native-session-host';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const file = (lines: (object | string)[]): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-mode-')); dirs.push(d);
  const f = path.join(d, 'c.jsonl');
  fs.writeFileSync(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return f;
};
const rec = (permissionMode: string) => ({ type: 'permission-mode', permissionMode, sessionId: 's' });

const sources = (o: { takeover?: string | null; recorded?: string | null; transcript?: string | null } = {}): ResumeModeSources => ({
  takeover: async () => (o.takeover ? { mode: o.takeover, sealed: true } : null),
  recorded: async () => o.recorded ?? null,
  transcript: async () => o.transcript ?? null,
});
const stored: (string | null)[] = [];
const deps = { setNativeMode: async (_id: string, m: string | null) => { stored.push(m); }, log: () => {} };
const claude: ResumeStartOpts = { provider: 'claude', resumeSessionId: 's', cwd: '/p', skipPermissions: false };
const run = (o: Partial<ResumeStartOpts>, s: ResumeModeSources) => resolveResumeMode({ ...claude, ...o }, s, deps);
/** What Claude Code is actually started with, and so what the badge says at once. */
const badge = (o: ResumeStartOpts) => claudeStartMode(!!o.skipPermissions, undefined, o.startMode).badge;

describe('lastTranscriptMode', () => {
  it('reads the last mode, in the badge\'s names', async () => {
    expect(await lastTranscriptMode(file([rec('plan'), rec('bypassPermissions')]))).toBe('bypass');
    expect(await lastTranscriptMode(file([rec('bypassPermissions'), { type: 'user', isSidechain: false, permissionMode: 'default' }, { type: 'assistant' }]))).toBe('normal');
    expect(await lastTranscriptMode(file([rec('acceptEdits')]))).toBe('auto-accept');
  });
  it('ignores sidechains, quoted text and broken lines', async () => {
    expect(await lastTranscriptMode(file([rec('plan'), { type: 'user', isSidechain: true, permissionMode: 'bypassPermissions' },
      { type: 'user', message: { content: '"permissionMode":"bypassPermissions"' } }, '{"permissionMode":"bypassPermissions"']))).toBe('plan');
  });
  it('finds a record far from the end of a long transcript, across read blocks', async () => {
    const filler = { type: 'assistant', text: 'é'.repeat(200_000) };
    expect(await lastTranscriptMode(file([rec('plan'), filler, filler, filler]))).toBe('plan');
  });
  it('keeps an unknown mode as itself (never walks back to an older one), and is null with none or no file', async () => {
    expect(await lastTranscriptMode(file([rec('bypassPermissions'), rec('someday')]))).toBe('someday');
    expect(await lastTranscriptMode(file([{ type: 'user' }]))).toBeNull();
    expect(await lastTranscriptMode('/nowhere/x.jsonl')).toBeNull();
  });
});

describe('resolveResumeMode', () => {
  it('each source alone, and bypass', async () => {
    expect(badge(await run({}, sources({ takeover: 'plan' })))).toBe('plan');
    expect(badge(await run({}, sources({ recorded: 'auto-accept' })))).toBe('auto-accept');
    expect(badge(await run({}, sources({ transcript: 'bypass' })))).toBe('bypass');   // Mesh off / older than the control log
    expect((await run({}, sources({ recorded: 'bypass' }))).skipPermissions).toBe(true);
  });
  it('takes takeover, then the control log, then the transcript', async () => {
    expect(badge(await run({}, sources({ takeover: 'plan', recorded: 'bypass', transcript: 'auto' })))).toBe('plan');
    expect(badge(await run({}, sources({ recorded: 'normal', transcript: 'bypass' })))).toBe('normal');
  });
  it('with no source, the start is left as the caller asked (device default)', async () => {
    const o = { ...claude, skipPermissions: true };
    expect(await resolveResumeMode(o, sources(), deps)).toBe(o);
  });
  it('a default Skip permissions value does not override the chat\'s own mode', async () => {
    const out = await run({ skipPermissions: true }, sources({ transcript: 'plan' }));
    expect(out.skipPermissions).toBe(false); expect(badge(out)).toBe('plan');
  });
  it('a choice the person made on the resume screen wins, both ways', async () => {
    expect(badge(await run({ skipPermissions: true, skipPermissionsChosen: true }, sources({ recorded: 'plan' })))).toBe('bypass');
    const off = await run({ skipPermissions: false, skipPermissionsChosen: true }, sources({ recorded: 'bypass' }));
    expect(off.skipPermissions).toBe(false); expect(off.startMode).toBeUndefined();
    expect(badge(await run({ skipPermissions: false, skipPermissionsChosen: true }, sources({ recorded: 'plan' })))).toBe('plan');
  });
  it('an unknown mode falls to the device default, not to an older source', async () => {
    const out = await run({}, sources({ recorded: 'root', transcript: 'bypass' }));
    expect(out.skipPermissions).toBe(false); expect(out.startMode).toBeUndefined();
    const none = await run({}, sources({ takeover: 'none', recorded: 'bypass' }));   // the holder's seal says it could not tell
    expect(none.skipPermissions).toBe(false);
  });
  it('a source that cannot be read leaves the start alone', async () => {
    const s = { ...sources({ transcript: 'bypass' }), recorded: async () => { throw new Error('disk'); } };
    await expect(run({}, s)).rejects.toThrow('disk');   // the caller logs it and starts the device's way
  });
  it('a new chat and a plain terminal are untouched, and nothing is read', async () => {
    const boom = async (): Promise<never> => { throw new Error('read'); };
    const s: ResumeModeSources = { takeover: boom, recorded: boom, transcript: boom };
    for (const o of [{ provider: 'claude', cwd: '/p', skipPermissions: false }, { provider: 'shell', resumeSessionId: 's' }]) expect(await resolveResumeMode(o, s, deps)).toBe(o);
  });
  it('an assistant chat takes its recorded mode, else keeps what this device saved for it', async () => {
    stored.length = 0;
    await run({ provider: 'native' }, sources({ recorded: 'full-auto' }));
    await run({ provider: 'native' }, sources({ takeover: 'ask', recorded: 'full-auto' }));
    await run({ provider: 'native' }, sources());
    await run({ provider: 'native' }, sources({ recorded: 'bypass' }));   // not a mode of this kind: preset default
    expect(stored).toEqual(['full-auto', 'ask', null]);
  });
});

describe('what reaches the main process', () => {
  it('carries "chosen" only for a Claude Code resume where the person set the switch', () => {
    const req = { name: 'n', cwd: '/p', runtime: 'claude' as const, resumeSessionId: 's', skipPermissions: false };
    expect('skipPermissionsChosen' in buildSessionCreateArgs(req)).toBe(false);
    expect(buildSessionCreateArgs({ ...req, skipPermissionsChosen: true }).skipPermissionsChosen).toBe(true);
    expect('skipPermissionsChosen' in buildSessionCreateArgs({ ...req, runtime: 'native', skipPermissionsChosen: true })).toBe(false);
  });
  it('a mode set for an assistant chat before its resume also replaces the copy kept in memory from earlier in this run', async () => {
    const host = { modeFor: new Map([['n', 'full-auto']]), modeStore: undefined };
    const set = NativeSessionHost.prototype.setStartMode as (this: typeof host, id: string, m: string | null) => Promise<void>;
    await set.call(host, 'n', 'ask'); expect(host.modeFor.get('n')).toBe('ask');
    await set.call(host, 'n', null); expect(host.modeFor.has('n')).toBe(false);
  });
});
