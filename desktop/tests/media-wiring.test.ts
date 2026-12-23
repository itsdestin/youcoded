// media:info / media:read by session id, the native tool's gating, the doctrine flag and the session-live plumbing (card 267 task 4).
import { decidePermission } from '../src/main/harness/permission-engine';
import { rulesForMode } from '../src/shared/permission-types';
import { MEDIA_DOCTRINE } from '../src/main/media/instructions';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createMediaSupport, MEDIA_READ_REMOTE_MAX_BYTES, type MediaSupport } from '../src/main/media/wiring';
import { MediaLedger } from '../src/main/media/ledger';
import { syncMediaTools, mediaTools } from '../src/main/harness/tools/media';
import { mediaServiceFor, installMediaSupport } from '../src/main/media/service';
import { sharedDoctrine } from '../src/main/harness/prompts/shared-doctrine';
import { SessionLiveFacts } from '../src/main/session-live';
import { SessionRecords } from '../src/main/session-record';
import { CONDITIONAL_TOOL_NAMES } from '../src/shared/harness-manifest';
import { pngBytes } from './media-image-fixtures';

let home: string; let support: MediaSupport; let published: any[];
let jobsPublished: any[]; let osCalls: any[]; let savePick: string | undefined;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'media-wiring-'));
  published = []; jobsPublished = []; osCalls = []; savePick = undefined;
  const ledger = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null });
  support = createMediaSupport({
    ledger, homeDir: home, registry: { rowsOfType: () => [], keyForRow: async () => undefined, savedKey: async () => undefined },
    records: { facts: () => ({ permissionMode: null }), hookPermissionModeOf: () => null },
    os: { open: async (p) => { osCalls.push(['open', p]); return ''; }, reveal: (p) => { osCalls.push(['reveal', p]); }, pickSavePath: async (name) => { osCalls.push(['pick', name]); return savePick; } },
    publishAsk: (id, ask) => published.push({ id, ask }), publishJobs: (id, jobs) => jobsPublished.push({ id, jobs }), ownsLastingId: (id) => id.startsWith('n'), isClaude: () => false, log: () => {},
  });
  await ledger.init();
});
afterEach(async () => { installMediaSupport(null); await fs.rm(home, { recursive: true, force: true }); });

async function makeFile(chat = 'n1', name = 'p.png') {
  const f = path.join(home, name); await fs.writeFile(f, pngBytes(8, 8));
  const real = await fs.realpath(f);
  await support.ledger.recordFile('m_0123456789abcdef', { path: real, kind: 'picture', chatKey: chat, name, maker: 'Google Nano Banana 2.1', costUsd: 0.04, mime: 'image/png', width: 8, height: 8 });
  return real;
}

describe('media:info and media:read resolve in main, by session id', () => {
  it('returns the stored facts and the bytes for this chat', async () => {
    await makeFile();
    const i = await support.info('n1', 'm_0123456789abcdef');
    expect(i).toMatchObject({ ok: true, info: { name: 'p.png', maker: 'Google Nano Banana 2.1', costUsd: 0.04, width: 8, onThisComputer: true } });
    const r: any = await support.read('n1', 'm_0123456789abcdef');
    // The desktop window gets the bytes themselves (copied by Electron, no base64 text built in main).
    expect(r.ok).toBe(true); expect(r.bytes).toBeInstanceOf(Uint8Array); expect(r.bytes.length).toBe(r.sizeBytes); expect(r.base64).toBeUndefined(); expect(r.mime).toBe('image/png');
  });
  it('a phone or remote browser gets the same bytes (remote-server frames them, or turns them into text for an older page)', async () => {
    await makeFile();
    const r: any = await support.read('n1', 'm_0123456789abcdef', { remote: true });
    expect(r.ok).toBe(true); expect(r.bytes).toBeInstanceOf(Uint8Array); expect(r.bytes.length).toBe(r.sizeBytes); expect(r.base64).toBeUndefined();
  });
  it('a made sound tells its length and whether its price is only about', async () => {
    const f = path.join(home, 's.wav'); await fs.writeFile(f, Buffer.from('RIFF'));
    await support.ledger.recordFile('m_5555555555555555', { path: await fs.realpath(f), kind: 'sound', chatKey: 'n1', name: 's.wav', maker: 'OpenAI voice', costUsd: 0.013, costApproximate: true, mime: 'audio/wav', durationSec: 31.2 } as any);
    expect(await support.info('n1', 'm_5555555555555555')).toMatchObject({ ok: true, info: { kind: 'sound', durationSec: 31.2, costApproximate: true, mime: 'audio/wav', onThisComputer: true } });
  });
  it('another chat cannot read it, and a made-up id finds nothing', async () => {
    await makeFile();
    expect(await support.info('n2', 'm_0123456789abcdef')).toEqual({ ok: false, error: 'no such file' });
    expect(await support.read('n2', 'm_0123456789abcdef')).toEqual({ ok: false, error: 'no such file' });
    expect(await support.read('n1', 'm_ffffffffffffffff')).toEqual({ ok: false, error: 'no such file' });
  });
  it('an id that is not shaped like ours (a path, a traversal) is refused outright', async () => {
    for (const bad of ['../../etc/passwd', '/etc/passwd', 'm_', '', 'M_0123456789abcdef', 5 as any]) expect(await support.read('n1', bad)).toEqual({ ok: false, error: 'no such file' });
  });
  it('a file deleted since (or made on another computer) says "not on this computer"', async () => {
    const real = await makeFile(); await fs.rm(real);
    expect(await support.info('n1', 'm_0123456789abcdef')).toMatchObject({ ok: true, info: { onThisComputer: false } });
    expect(await support.read('n1', 'm_0123456789abcdef')).toEqual({ ok: false, error: 'not on this computer' });
  });
  it('a path swapped for a symlink after it was recorded is not followed', async () => {
    const real = await makeFile(); const secret = path.join(home, 'secret.txt'); await fs.writeFile(secret, 'nope');
    await fs.rm(real); await fs.symlink(secret, real);
    expect(await support.read('n1', 'm_0123456789abcdef')).toEqual({ ok: false, error: 'not on this computer' });
  });
  it('a phone gets a smaller ceiling', async () => {
    const real = await makeFile(); await fs.truncate(real, MEDIA_READ_REMOTE_MAX_BYTES + 1);
    expect(await support.read('n1', 'm_0123456789abcdef', { remote: true })).toEqual({ ok: false, error: 'too large to send here' });
    expect((await support.read('n1', 'm_0123456789abcdef') as any).ok).toBe(true);
  });
  it('read goes through one open file handle: no separate path-based stat before the read', async () => {
    await makeFile();
    const spy = vi.spyOn(fs, 'stat');
    expect((await support.read('n1', 'm_0123456789abcdef') as any).ok).toBe(true);
    expect(spy).not.toHaveBeenCalled(); spy.mockRestore();
  });
  it('a Claude Code chat with no key yet reads nothing', async () => {
    await makeFile('claude-A'); expect(await support.info('d1', 'm_0123456789abcdef')).toEqual({ ok: false, error: 'no such file' });
  });
});

describe('the phone policy for the media channels (Destin: paired phones and remote browsers are allowed)', () => {
  it('answer, info, read, Stop on a video and clear are open to a phone; open, reveal and save-as act on the computer\'s files and stay computer-only', async () => {
    const { mediaChannels } = await import('../src/main/ipc/media');
    expect(mediaChannels.map((c) => [c.name, !!c.desktopOnly])).toEqual([
      ['media:answer', false], ['media:info', false], ['media:read', false],
      ['media:open-file', true], ['media:reveal-file', true], ['media:save-as', true], ['media:stop-video', false], ['media:clear-unconfirmed', false],
      ['recording:save', false], ['recording:delete', false], ['media:prefs-get', false], ['media:prefs-set', false],
    ]);
    // the voice setting is the computer's own: a paired phone is refused (design section 11)
    expect(mediaChannels.filter((c) => c.name.startsWith('media:prefs')).map((c) => c.remoteAllowed)).toEqual([false, false]);
  });
  it('recording:save is refused to a paired phone or remote browser but works for the Android app\'s own page (the owner) and the computer', async () => {
    const { mediaChannels } = await import('../src/main/ipc/media');
    const { serveRemoteChannel } = await import('../src/main/ipc/channel-table');
    const def = mediaChannels.find((c) => c.name === 'recording:save')!;
    expect(def.remoteAllowed).toBe(false);
    const refused: any = await serveRemoteChannel(def, { sessionId: 's', wav: '' }, { door: 'remote' } as any);
    expect(refused.payload).toMatchObject({ ok: false, unsupported: true });
    const own: any = await serveRemoteChannel(def, { sessionId: 's', wav: '' }, { door: 'remote', remote: { sessionCwd: () => undefined } } as any, { owner: true });
    expect(own.payload).toEqual({ ok: false, error: 'This chat is not open on this computer.' });
  });
  it('the phone door tells media:read to apply the smaller 10 MB ceiling', async () => {
    const { mediaChannels } = await import('../src/main/ipc/media');
    const read = vi.spyOn(support, 'read').mockResolvedValue({ ok: false, error: 'x' });
    installMediaSupport(support);
    await mediaChannels.find((c) => c.name === 'media:read')!.handler({ sessionId: 's', mediaId: 'm_0123456789abcdef' }, { door: 'remote' } as any);
    expect(read).toHaveBeenCalledWith('s', 'm_0123456789abcdef', { remote: true });
  });
});

describe('the native tool', () => {
  const names = (m: Map<string, any>) => [...m.keys()];
  it('make_picture is attached and removed idempotently, and is in the conditional list', () => {
    const m = new Map<string, any>();
    syncMediaTools(m, true); syncMediaTools(m, true); expect(names(m)).toEqual(['make_picture', 'make_sound', 'make_video']);
    expect(CONDITIONAL_TOOL_NAMES).toContain('make_picture'); expect(CONDITIONAL_TOOL_NAMES).toContain('make_sound'); expect(CONDITIONAL_TOOL_NAMES).toContain('make_video');
    expect(CONDITIONAL_TOOL_NAMES).toContain('make_picture');
  });
  it('declares no permission subject (the media card is the only ask)', () => {
    expect(mediaTools()[0].permissionSubject?.({} as any)).toBeUndefined();
  });
  it('the schema is strict: no count, no unknown parameters', () => {
    const s: any = mediaTools()[0].inputSchema;
    expect(s.safeParse({ prompt: 'x' }).success).toBe(true);
    expect(s.safeParse({ prompt: 'x', count: 3 }).success).toBe(false);
    expect(s.safeParse({ prompt: 'x', maker: 'nope' }).success).toBe(false);
    expect(s.safeParse({ prompt: 'x', aspect: '16:9', maker: 'flux' }).success).toBe(true);
  });
  it('make_sound takes the text to speak, an optional maker and voice; no count, no unknown parameters', () => {
    const t = mediaTools().find((x) => x.name === 'make_sound')!; const s: any = t.inputSchema;
    expect(s.safeParse({ text: 'hello' }).success).toBe(true);
    expect(s.safeParse({ text: 'hello', maker: 'gemini-voice', voice: 'Kore' }).success).toBe(true);
    expect(s.safeParse({ text: 'hello', maker: 'nope' }).success).toBe(false);
    expect(s.safeParse({ text: 'hello', count: 2 }).success).toBe(false);
    expect(s.safeParse({}).success).toBe(false);
    expect(t.permissionSubject?.({} as any)).toBeUndefined();
    expect(t.description).toMatch(/costs real money/i);
  });
  it('make_sound hands the call to the runner as make_sound', async () => {
    const run = vi.fn(async () => ({ text: 'Saved x.wav' }));
    const ctx: any = { sessionId: 's', cwd: '/proj', binding: { providerId: 'row1' }, signal: new AbortController().signal, services: { media: { run } } };
    await mediaTools().find((x) => x.name === 'make_sound')!.execute({ text: 'hi' } as any, ctx);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ tool: 'make_sound', args: { text: 'hi' }, chatRowId: 'row1' }));
  });
  it('only OUR media tools are allowed without a second card: another server\'s make_sound / make_video still ask', () => {
    const decide = (tool: string, mode: 'ask' | 'auto-edit' | 'full-auto') => decidePermission(tool, undefined, { presetRules: [], modeRules: rulesForMode(mode), denyList: [], rememberedRules: [] }).action;
    for (const mode of ['ask', 'auto-edit', 'full-auto'] as const) for (const t of ['make_picture', 'make_sound', 'make_video']) expect(decide(t, mode), `${t} in ${mode}`).toBe('allow');
    // WHY not full-auto: that mode allows every tool by design; the point is that the app's rules name only OUR tools.
    for (const mode of ['ask', 'auto-edit'] as const) for (const t of ['mcp__x__make_sound', 'mcp__x__make_video', 'mcp__x__make_picture']) expect(decide(t, mode), `${t} in ${mode}`).toBe('ask');
  });
  it('the system prompt rules name all three tools', () => {
    expect(MEDIA_DOCTRINE).toMatch(/make_picture, make_sound or make_video/);
  });
  it('execute hands the call to the runner with the chat\'s row and cwd; with no service it says so', async () => {
    const run = vi.fn(async () => ({ text: 'Saved x', mediaId: 'm_1' }));
    const ctx: any = { sessionId: 's', cwd: '/proj', binding: { providerId: 'row1' }, signal: new AbortController().signal, services: { media: { run } } };
    const r = await mediaTools()[0].execute({ prompt: 'a cat' } as any, ctx);
    expect(r.text).toBe('Saved x');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's', tool: 'make_picture', cwd: '/proj', chatRowId: 'row1' }));
    expect((await mediaTools()[0].execute({ prompt: 'x' } as any, { ...ctx, services: {} })).isError).toBe(true);
  });
  it('the lazy service answers "not ready" until the runner is installed', async () => {
    expect((await mediaServiceFor(null).media!.run({ sessionId: 's', tool: 'make_picture', args: {}, cwd: '/' })).isError).toBe(true);
    installMediaSupport(support);
    const r = await mediaServiceFor(null).media!.run({ sessionId: 's', tool: 'make_picture', args: { prompt: 'x' }, cwd: home });
    expect(r.text).toMatch(/not ready|not available|Not done/i); // reached the real runner (no chat key for "s")
    expect(r.text).not.toMatch(/not ready yet\. Try again in a moment\./);
  });
});

describe('the instructions', () => {
  const base = { audience: 'user' as const, tools: true, batching: true, compact: false };
  it('appear only when the media tools are attached', () => {
    expect(sharedDoctrine(base)).not.toMatch(/Making pictures, sound and video/);
    expect(sharedDoctrine({ ...base, media: true })).toMatch(/clearly asked .*free ways/s);
    expect(sharedDoctrine({ ...base, compact: true, media: true })).toMatch(/Making pictures, sound and video/);
    expect(sharedDoctrine({ ...base, tools: false, media: true })).toBeTypeOf('string');
  });
});

describe('session-live plumbing', () => {
  it('publishes the media-ask fact only when the card changes and replays it to a late screen', () => {
    const records = new SessionRecords(); records.begin('s1');
    const events: any[] = [];
    const live = new SessionLiveFacts({ publish: (id, type, payload: any) => { events.push(payload); records.note(id, type, payload); }, records, isClaude: () => false });
    const ask = { id: 'ma_1', kind: 'approve', media: 'picture', prompt: 'x', at: 1 } as any;
    live.mediaAsk('s1', ask); live.mediaAsk('s1', ask);
    expect(events.filter((e) => e.kind === 'media-ask')).toHaveLength(1);
    expect(records.liveFill('s1')).toContainEqual({ type: 'session:live', payload: { sessionId: 's1', kind: 'media-ask', ask } });
    live.mediaAsk('s1', null);
    expect(records.mediaAskOf('s1')).toBeNull();
  });
  it('Stop is still confirmed for a turn opened by an injected notice, and the card is withdrawn', () => {
    const records = new SessionRecords(); records.begin('s1');
    const stopped: string[] = [];
    const live = new SessionLiveFacts({ publish: (id, type, payload) => { records.note(id, type, payload); }, records, isClaude: () => true, onStopConfirmed: (id) => stopped.push(id) });
    // the turn was opened by an app notice, not by the person
    records.note('s1', 'transcript:event', { type: 'user-message', sessionId: 's1', uuid: 'n1', timestamp: 1, data: { text: 'A helper finished', injected: 'specialist-report' } });
    expect(records.facts('s1')).toMatchObject({ working: true, turnUserUuid: 'n1' });
    expect(records.facts('s1')!.humanUserUuid).toBeUndefined();
    live.directStopTargeted('s1', 'stop-1', 'n1');
    live.directCommandFinished('s1', { kind: 'stop' } as any, { status: 'accepted', requestId: 'stop-1' } as any);
    expect(records.facts('s1')!.working).toBe(false);
    expect(stopped).toEqual(['s1']);
  });
});


describe('G3: open, reveal, save as and clear — by id, resolved in main', () => {
  it('open and reveal use the path main recorded, only for this chat\'s file', async () => {
    const real = await makeFile();
    expect(await support.openFile('n1', 'm_0123456789abcdef')).toEqual({ ok: true });
    expect(await support.revealFile('n1', 'm_0123456789abcdef')).toEqual({ ok: true });
    expect(osCalls).toEqual([['open', real], ['reveal', real]]);
    osCalls.length = 0;
    expect(await support.openFile('n2', 'm_0123456789abcdef')).toMatchObject({ ok: false });
    expect(await support.revealFile('n1', '/etc/passwd')).toMatchObject({ ok: false });
    expect(osCalls).toEqual([]);
  });
  it('a file that is gone is not opened', async () => {
    const real = await makeFile(); await fs.rm(real);
    expect(await support.openFile('n1', 'm_0123456789abcdef')).toMatchObject({ ok: false });
    expect(osCalls).toEqual([]);
  });
  it('save as asks where, copies the bytes, and a cancelled dialog writes nothing', async () => {
    const real = await makeFile();
    expect(await support.saveAs('n1', 'm_0123456789abcdef')).toEqual({ ok: true, canceled: true });
    expect(osCalls).toEqual([['pick', 'p.png']]);
    savePick = path.join(home, 'copy.png');
    expect(await support.saveAs('n1', 'm_0123456789abcdef')).toEqual({ ok: true });
    expect((await fs.readFile(savePick)).equals(await fs.readFile(real))).toBe(true);
    expect(await support.saveAs('n2', 'm_0123456789abcdef')).toMatchObject({ ok: false });
  });
  it('clear removes a may-have-been-charged charge from the total, for this chat only', async () => {
    const r = await support.ledger.reserve('n1', 0.04, 'a1'); if (!r.ok) throw new Error('reserve');
    await support.ledger.markSent('n1', r.chargeId); await support.ledger.markUnconfirmed('n1', r.chargeId);
    expect(support.ledger.view('n1').spentUsd).toBeCloseTo(0.04);
    expect(await support.clearUnconfirmed('n2', r.chargeId)).toMatchObject({ ok: false });
    expect(await support.clearUnconfirmed('n1', 'not-a-charge')).toMatchObject({ ok: false });
    expect(await support.clearUnconfirmed('n1', r.chargeId)).toEqual({ ok: true });
    expect(support.ledger.view('n1').spentUsd).toBe(0);
  });
});

describe('video jobs through the support object', () => {
  it('media:info says "making" for a video in the ledger, and what became of one that never arrived', async () => {
    await support.ledger.reserve('n1', 0.7, 'acct'); // creates the chat entry the job hangs on
    await support.ledger.putJob('n1', { id: 'm_aaaaaaaaaaaaaaaa', chargeId: 'ch_x', account: 'acct', estimate: 0.7 });
    expect(await support.info('n1', 'm_aaaaaaaaaaaaaaaa')).toMatchObject({ ok: true, info: { kind: 'video', jobState: 'making', onThisComputer: false } });
    expect(await support.info('n2', 'm_aaaaaaaaaaaaaaaa')).toEqual({ ok: false, error: 'no such file' }); // another chat cannot see it
    await support.ledger.recordFile('m_bbbbbbbbbbbbbbbb', { path: '', kind: 'video', chatKey: 'n1', name: 'v.mp4', jobState: 'unconfirmed', jobReason: 'timed-out', chargeId: 'ch_y', service: 'google' } as any);
    expect(await support.info('n1', 'm_bbbbbbbbbbbbbbbb')).toMatchObject({ ok: true, info: { jobState: 'unconfirmed', jobReason: 'timed-out', chargeId: 'ch_y', service: 'google', onThisComputer: false } });
  });
  it('a finished video reports its length', async () => {
    const f = path.join(home, 'v.mp4'); await fs.writeFile(f, 'x');
    await support.ledger.recordFile('m_cccccccccccccccc', { path: await fs.realpath(f), kind: 'video', chatKey: 'n1', name: 'v.mp4', mime: 'video/mp4', durationSec: 8 } as any);
    expect(await support.info('n1', 'm_cccccccccccccccc')).toMatchObject({ ok: true, info: { kind: 'video', durationSec: 8, onThisComputer: true } });
  });
  it('Stop refuses a video that is not being watched here, and a bad session or id', async () => {
    expect(await support.stopVideo('n1', 'm_ffffffffffffffff')).toEqual({ ok: false, error: 'no such video' });
    expect(await support.stopVideo(undefined as any, 5 as any)).toEqual({ ok: false, error: 'no such video' });
  });
  it('a chat that has a video being made is told about it when it opens', async () => {
    await support.ledger.reserve('n1', 0.7, 'acct');
    await support.ledger.putJob('n1', { id: 'm_aaaaaaaaaaaaaaaa', chargeId: 'ch_x', account: 'acct', estimate: 0.7 });
    support.republishJobs('n1');
    expect(jobsPublished).toEqual([{ id: 'n1', jobs: [{ mediaId: 'm_aaaaaaaaaaaaaaaa', state: 'making' }] }]);
  });
});

describe('the media-jobs session fact', () => {
  it('is kept in the record, replayed to a late window, and an unchanged list is no new event', () => {
    const records = new SessionRecords(); records.begin('s1');
    const events: any[] = [];
    const live = new SessionLiveFacts({ publish: (id, type, payload: any) => { events.push(payload); records.note(id, type, payload); }, records, isClaude: () => false });
    const jobs = [{ mediaId: 'm_aaaaaaaaaaaaaaaa', state: 'making' as const, progress: 0.4 }];
    live.mediaJobs('s1', jobs); live.mediaJobs('s1', [...jobs]);
    expect(events.filter((e) => e.kind === 'media-jobs')).toHaveLength(1);
    expect(records.liveFill('s1')).toContainEqual({ type: 'session:live', payload: { sessionId: 's1', kind: 'media-jobs', jobs } });
    expect(records.mediaJobsOf('s1')).toEqual(jobs);
  });
});
