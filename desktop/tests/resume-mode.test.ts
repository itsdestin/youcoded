// A reopened chat comes back in the permission mode it last had (Destin, 2026-12-21: "yes always reopen with same permissions settings").
import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveResumeMode, newerRecord, type ResumeModeSources, type ResumeStartOpts } from '../src/main/carried-start';
import { lastTranscriptMode } from '../src/main/transcript-permission-mode';
import { previewResumeSkip } from '../src/main/resume-mode-sources';
import { rememberChatMode, chatModesOf, adoptChatModes, setChatModes, lastModeOf } from '../src/main/chat-modes';
import { resumeModeSources } from '../src/main/resume-mode-sources';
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

const sources = (o: { takeover?: string | null; recorded?: string | null; transcript?: string | null; at?: number; times?: { after?: number; before?: number } } = {}): ResumeModeSources => ({
  takeover: async () => (o.takeover ? { mode: o.takeover, sealed: true } : null),
  recorded: async () => (o.recorded ? { mode: o.recorded, at: o.at } : null),
  transcript: async () => (o.transcript ? { mode: o.transcript, ...o.times } : null),
});
const stored: (string | null)[] = [];
let skipOn = true;   // this device's Skip permissions switch
const deps = { setNativeMode: async (_id: string, m: string | null) => { stored.push(m); }, log: () => {}, skipAllowed: async () => skipOn };
const claude: ResumeStartOpts = { provider: 'claude', resumeSessionId: 's', cwd: '/p', skipPermissions: false };
const run = (o: Partial<ResumeStartOpts>, s: ResumeModeSources) => resolveResumeMode({ ...claude, ...o }, s, deps);
/** What Claude Code is actually started with, and so what the badge says at once. */
const badge = (o: ResumeStartOpts) => claudeStartMode(!!o.skipPermissions, undefined, o.startMode).badge;

describe('lastTranscriptMode', () => {
  it('reads the last mode, in the badge\'s names', async () => {
    expect((await lastTranscriptMode(file([rec('plan'), rec('bypassPermissions')])))?.mode).toBe('bypass');
    expect((await lastTranscriptMode(file([rec('bypassPermissions'), { type: 'user', isSidechain: false, permissionMode: 'default' }, { type: 'assistant' }])))?.mode).toBe('normal');
    expect((await lastTranscriptMode(file([rec('acceptEdits')])))?.mode).toBe('auto-accept');
  });
  it('ignores sidechains, quoted text and broken lines', async () => {
    expect((await lastTranscriptMode(file([rec('plan'), { type: 'user', isSidechain: true, permissionMode: 'bypassPermissions' },
      { type: 'user', message: { content: '"permissionMode":"bypassPermissions"' } }, '{"permissionMode":"bypassPermissions"'])))?.mode).toBe('plan');
  });
  it('finds a record far from the end of a long transcript, across read blocks', async () => {
    const filler = { type: 'assistant', text: 'é'.repeat(200_000) };
    expect((await lastTranscriptMode(file([rec('plan'), filler, filler, filler])))?.mode).toBe('plan');
  });
  it('keeps an unknown mode as itself (never walks back to an older one), and is null with none or no file', async () => {
    expect((await lastTranscriptMode(file([rec('bypassPermissions'), rec('someday')])))?.mode).toBe('someday');
    expect(await lastTranscriptMode(file([{ type: 'user' }]))).toBeNull();
    expect(await lastTranscriptMode('/nowhere/x.jsonl')).toBeNull();
  });
});

describe('a chat with Skip permissions, reopened or moved here', () => {
  afterEach(() => { skipOn = true; });
  const cases = [
    ['reopened, as recorded', sources({ recorded: 'bypass' }), {}],
    ['moved here', sources({ takeover: 'bypass' }), {}],
    ['reopened with no record', sources(), { skipPermissions: true }],
  ] as const;

  it.each(cases)('keeps it where this device allows it (%s)', async (_name, from, o) => {
    const out = await run(o, from);
    expect([out.skipPermissions, out.skipHeld]).toEqual([true, undefined]);
  });

  it.each(cases)('starts without it where the switch is off, and says so (%s)', async (_name, from, o) => {
    skipOn = false;
    const out = await run(o, from);
    expect([out.skipPermissions, out.skipHeld, badge(out) === 'bypass']).toEqual([false, true, false]);
  });
});

describe('resolveResumeMode', () => {
  it('each source alone, and bypass', async () => {
    expect(badge(await run({}, sources({ takeover: 'plan' })))).toBe('plan');
    expect(badge(await run({}, sources({ recorded: 'auto-accept' })))).toBe('auto-accept');
    expect(badge(await run({}, sources({ transcript: 'bypass' })))).toBe('bypass');   // Mesh off / older than the control log
    expect((await run({}, sources({ recorded: 'bypass' }))).skipPermissions).toBe(true);
  });
  it('a sealed takeover value wins outright', async () => {
    expect(badge(await run({}, sources({ takeover: 'plan', recorded: 'bypass', transcript: 'auto' })))).toBe('plan');
  });
  it('takes the newer of the control log and the transcript', async () => {
    const L = 1_000_000_000;
    const both = (times: { after?: number; before?: number }, recorded = 'bypass', transcript = 'normal') => run({}, sources({ recorded, transcript, at: L, times }));
    expect(badge(await both({ after: L + 3 * 60_000, before: L + 4 * 60_000 }))).toBe('normal');          // the change never reached the log
    expect(badge(await both({ after: L - 9 * 60_000, before: L - 3 * 60_000 }))).toBe('bypass');           // the log is newer
    expect(badge(await both({ after: L + 3 * 60_000, before: L + 4 * 60_000 }, 'plan', 'bypass'))).toBe('bypass');   // newer wins even when looser
  });
  it('takes the stricter when they cannot be ordered, and the default when one of them is unusable', async () => {
    const L = 1_000_000_000;
    for (const times of [{}, { after: L - 60_000, before: L + 60_000 }, { after: L - 9 * 60_000, before: L + 9 * 60_000 }]) {
      expect(badge(await run({}, sources({ recorded: 'bypass', transcript: 'auto', at: L, times })))).toBe('auto');
      expect(badge(await run({}, sources({ recorded: 'plan', transcript: 'bypass', at: L, times })))).toBe('plan');
    }
    const out = await run({ skipPermissions: false }, sources({ recorded: 'bypass', transcript: 'someday', at: L }));
    expect([out.skipPermissions, out.startMode]).toEqual([false, undefined]);
  });
  it('gives each transcript record the times it was written between', async () => {
    const t = (min: number) => `2026-01-01T00:0${min}:00.000Z`;
    const f = file([{ type: 'assistant', timestamp: t(1) }, rec('plan'), { type: 'system', timestamp: t(3) }, { type: 'cost-state' }]);
    expect(await lastTranscriptMode(f)).toEqual({ mode: 'plan', after: Date.parse(t(1)), before: Date.parse(t(3)) });
    const user = file([{ type: 'user', timestamp: t(2), permissionMode: 'default' }]);
    expect((await lastTranscriptMode(user))?.after).toBe(Date.parse(t(2)));
    const trailing = file([{ type: 'assistant', timestamp: t(1) }, rec('auto')]);
    expect(await lastTranscriptMode(trailing)).toMatchObject({ after: Date.parse(t(1)), before: fs.statSync(trailing).mtimeMs });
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

describe('the Resume screen asks what will happen', () => {
  const ui = (o: { mode?: string; talkOnly?: boolean; note?: boolean } = {}) => ({
    localFolder: async (d: string) => d, chatKeyFor: (k: string, id: string) => `${k}:${id}`,
    startPlanFor: async () => (o.talkOnly ? { talkOnly: true, note: 'n' } : o.note ? { talkOnly: false, note: 'n' } : null),
    carriedMode: async (_c: string, peek?: boolean) => { if (!peek) throw new Error('a look must never use up a takeover value'); return null; },
    settingsOf: async () => (o.mode ? { permissionMode: o.mode } : {}), settingTimesOf: async () => ({ permissionMode: 1 }),
  }) as never;
  it('answers from the same records as the launch, and null when the device default decides', async () => {
    expect(await previewResumeSkip(ui({ mode: 'bypass' }), 's', os.tmpdir())).toBe(true);
    expect(await previewResumeSkip(ui({ mode: 'plan' }), 's', os.tmpdir())).toBe(false);
    expect(await previewResumeSkip(ui(), 's', os.tmpdir())).toBeNull();
    expect(await previewResumeSkip(null, 's', os.tmpdir())).toBeNull();
    expect(await previewResumeSkip(ui({ mode: 'bypass', talkOnly: true }), 's', '/not/here')).toBe(false);
    expect(await previewResumeSkip(ui({ mode: 'bypass', note: true }), 's', os.tmpdir())).toBe(true);
  });
  // two-computer run 19r: a chat whose project is not here opens only through "Continue without project files", which never skips
  it('never says Skip is on for a chat whose project is not on this device', async () => {
    const refused = { ...(ui({ mode: 'bypass' }) as object), startPlanFor: async () => ({ refuse: true }) };
    expect(await previewResumeSkip(refused as never, 's', '/not/here')).toBe(false);
  });
});

describe('the preview gives the same answer as the launch (review F6, F7)', () => {
  it('honours the value sealed at a take-over without using it up, and reads each record once', async () => {
    let logReads = 0; const peeks: unknown[] = [];
    const ui = {
      localFolder: async (d: string) => d, chatKeyFor: (k: string, id: string) => `${k}:${id}`, startPlanFor: async () => null,
      carriedMode: async (_c: string, peek?: boolean) => { peeks.push(peek); return { mode: 'bypass', sealed: false }; },
      settingsOf: async () => { logReads += 1; return { permissionMode: 'plan' }; }, settingTimesOf: async () => ({ permissionMode: 1 }),
    };
    expect(await previewResumeSkip(ui as never, 'f7', os.tmpdir())).toBe(false);
    expect(logReads).toBe(1);
    expect(peeks).toEqual([true]);
    const sealed = { ...ui, carriedMode: async () => ({ mode: 'bypass', sealed: true }) };
    expect(await previewResumeSkip(sealed as never, 'f7', os.tmpdir())).toBe(true);
  });
  it('a transcript with no mode record is read once while it does not change', async () => {
    const f = file([{ type: 'user', timestamp: '2026-01-01T00:00:00Z' }]);
    const open = vi.spyOn(fs.promises, 'open');
    try {
      expect(await lastTranscriptMode(f)).toBeNull();
      expect(await lastTranscriptMode(f)).toBeNull();
      expect(open).toHaveBeenCalledTimes(1);
      fs.appendFileSync(f, JSON.stringify(rec('plan')) + '\n');
      expect((await lastTranscriptMode(f))?.mode).toBe('plan');
    } finally { open.mockRestore(); }
  });
});

describe('this device\'s own record of a chat\'s mode (review F4: Claude Code writes none when it is killed)', () => {
  // WHY a home of its own: the record is one file under the home folder, which other test files running at the same time also write
  const before = process.env.HOME;
  beforeAll(() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-mode-home-')); process.env.HOME = d; });
  afterAll(() => { fs.rmSync(process.env.HOME!, { recursive: true, force: true }); process.env.HOME = before; });
  const from = (id: string, transcriptPath?: string) => resumeModeSources({ ui: null, native: false, id, folder: undefined, transcriptPath, logOnly: false }, false);
  it('works with the Mesh off, and a stricter mode just before a hard close beats the older transcript', async () => {
    const t = file([{ type: 'user', timestamp: '2026-01-01T00:00:00Z', permissionMode: 'bypassPermissions' }]);
    fs.utimesSync(t, new Date('2026-01-01'), new Date('2026-01-01'));
    await rememberChatMode('hard-kill', 'plan');
    expect((await resolveResumeMode({ ...claude, resumeSessionId: 'hard-kill' }, from('hard-kill', t), deps)).startMode).toBe('plan');
  });
  it('a later transcript (the chat was used elsewhere) beats it', async () => {
    await rememberChatMode('used-elsewhere', 'plan', Date.parse('2026-01-01'));
    const t = file([{ type: 'user', timestamp: '2026-02-01T00:00:00Z', permissionMode: 'acceptEdits' }, rec('acceptEdits'), { type: 'user', timestamp: '2026-02-01T00:01:00Z' }]);
    expect((await resolveResumeMode({ ...claude, resumeSessionId: 'used-elsewhere' }, from('used-elsewhere', t), deps)).startMode).toBe('auto-accept');
  });
  it('sits beside effort and Fast mode without disturbing them, and follows a new chat to its own id', async () => {
    await rememberChatMode('tab-1', 'bypass');
    await setChatModes('tab-1', { effort: 'high' });
    await adoptChatModes('tab-1', 'conv-1');
    expect((await lastModeOf('conv-1'))?.mode).toBe('bypass');
    expect(await chatModesOf('conv-1')).toEqual({ effort: 'high' });
  });
});

describe('records that agree, and a control log that cannot be read', () => {
  it('the log and this device\'s record agreeing count from the LATER time, so an older looser transcript cannot win', () => {
    for (const [a, b] of [[10_000_000, 1000], [1000, 10_000_000]]) {
      expect(newerRecord(false, { mode: 'plan', at: a }, { mode: 'plan', at: b })).toEqual({ mode: 'plan', at: 10_000_000 });
    }
  });
  it('a control log that cannot be read is reported, and the other sources still decide', async () => {
    const t = file([rec('plan')]); const failed = vi.fn();
    const ui = { chatKeyFor: (k: string, id: string) => `${k}:${id}`, carriedMode: async () => { throw new Error('unreadable'); }, settingsOf: async () => { throw new Error('unreadable'); } };
    const from = resumeModeSources({ ui: ui as never, native: false, id: 'n2', folder: undefined, transcriptPath: t, logOnly: false, failed });
    expect((await resolveResumeMode({ ...claude, resumeSessionId: 'n2' }, from, deps)).startMode).toBe('plan');
    expect(failed).toHaveBeenCalled();
  });
});
