// Full parity from a watching device (watching deck W-13): every kind of message, stop, attachments, and the controls of a waiting message, as closed named calls to the device running the chat.
// Real devices, links and router (in-memory relay, virtual clock); the host's app is a recorder behind the REAL host port (mesh/watch/host-port.ts) and the REAL upload code (upload-store.ts) in a temp folder.
// The bar: no lost message, none delivered twice, nothing applied to the wrong chat, no quiet wrong answer; a loud failure is fine.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { checkPeerCall, enc, GROUP_WATCH, K, parseBody, PUT_LIMITS, type PeerContext } from '../../src/main/mesh/watch';
import { makeHostPort } from '../../src/main/mesh/watch/host-port';
import type { MeshHostApp } from '../../src/main/mesh/watch/app-bridge';
import { attachmentAllowed } from '../../src/main/mesh/watch/attachment-paths';
import { makeMeshHostApp } from '../../src/main/mesh-host-app';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats, type WatchStateEvent } from '../../src/main/mesh-remote-chats';
import { MAX_UPLOAD_BYTES, uploadDir } from '../../src/main/upload-store';
import { findChannel } from '../../src/main/ipc/channel-table';
import { IPC } from '../../src/shared/backend-contract';
import { settle, watchWorld } from './watch-world';
import { tmp } from './helpers';
import { typedAnswerWaitMs } from '../../src/main/mesh/watch/times';

const V = 'chat-1';
const HOST_SESSION = 'host-session-1';
const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const enqueue = (sendId: string, text = 'hello', attachments: string[] = []) => ({ kind: 'enqueue', queueId: UUID_A, payload: { sendEpoch: UUID_B, sendId, originalText: text, displayContent: text, attachments } });

let savedTmp: string | undefined; let savedHome: string | undefined; let savedProfile: string | undefined;
let tmpRoot: string; let project: string;
beforeEach(() => {
  // WHY: the upload folder is under the home folder; each test has its own, so what an earlier one wrote is not counted
  savedTmp = process.env.TMPDIR; tmpRoot = tmp('parity-tmp-'); process.env.TMPDIR = tmpRoot;
  savedHome = process.env.HOME; process.env.HOME = tmpRoot;
  savedProfile = process.env.USERPROFILE; process.env.USERPROFILE = tmpRoot;   // Windows finds the home folder here, not in HOME
  project = fs.mkdtempSync(path.join(tmpRoot, 'project-'));
});
afterEach(() => { bindRemoteChats(null); if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp; process.env.HOME = savedHome; if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile; });

/** The host device: the REAL host port over a recording app whose upload code is the REAL one. `reply` scripts what the app answers per channel. */
async function world(opts: { reply?: (channel: string, payload: any) => unknown | Promise<unknown> } = {}) {
  const w = await watchWorld(['host', 'watcher']);
  const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set(V, 'claim-1');
  const appCalls: Array<{ channel: string; payload: any; peer: PeerContext }> = [];
  const real = makeMeshHostApp({ isLive: () => true, providerOf: () => 'claude', claudeIdOf: () => 'c', claudePairs: () => [], runtime: () => null, broadcast: () => undefined, cwdOf: () => project });
  const app: MeshHostApp = {
    sessionIdForChat: () => HOST_SESSION, chatIdForSession: () => 'claude-code:c',
    open: async () => ({ ok: true }),
    call: async (peer, channel, payload) => { appCalls.push({ channel, payload, peer }); return opts.reply ? opts.reply(channel, payload) : { status: 'done' }; },
    attachmentRoots: real.attachmentRoots, projectDir: real.projectDir, attachmentDenied: real.attachmentDenied, saveUpload: real.saveUpload,
  };
  const port = makeHostPort({ app: () => app, chatOfVersion: () => 'claude-code:c', hostEntryOfChat: () => host.chat.hosted.get(V) ?? null });
  host.chat.call = (peer, version, channel, payload) => port.call(peer, version, channel, payload);
  (host.chat as any).saveUpload = port.saveUpload;
  const baseOpen = host.chat.open.bind(host.chat);
  host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: HOST_SESSION } }; };
  const sent: Array<{ windowId: number; channel: string; args: unknown[] }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (windowId, channel, args) => { sent.push({ windowId, channel, args }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
  bindRemoteChats(rc);
  const proxy = watcher.watching.client.watch(host.hex, V);
  const showing = rc.show(proxy, {});   // asked before the fill arrives, as the app does (show waits for the first fill)
  await settle();
  const shown = await showing;
  expect(shown.ok).toBe(true);
  const states = (): WatchStateEvent[] => sent.filter((s) => s.channel === IPC.SESSION_WATCH_STATE).map((s) => s.args[0] as WatchStateEvent);
  /** A raw frame as a modified watcher would send it, to try replays and hostile shapes. */
  const raw = (kind: string, body: any) => watcher.link.sendLive({ group: GROUP_WATCH, kind, body: enc(body), to: Buffer.from(host.hex, 'hex') });
  const callBody = (callId: string, channel: string, payload: unknown, over: Partial<{ hostEntry: string; bootId: string; afterBeat: number }> = {}) =>
    ({ callId, version: V, hostEntry: 'claim-1', bootId: host.watching.router.bootId, afterBeat: 0, channel, json: JSON.stringify(payload), ...over });
  return { w, host, watcher, appCalls, rc, proxy, sent, states, raw, callBody, port };
}
type World = Awaited<ReturnType<typeof world>>;
const advance = async (x: World, ms: number) => { await x.w.clock.advance(ms); await settle(); };

describe('the closed calls (policy)', () => {
  it('a queue enqueue is rebuilt from a closed schema and carries attachments as plain paths', () => {
    const v = checkPeerCall('session:queue-action', { action: enqueue('s-1', 'hi', ['/tmp/a.png']) });
    expect(v).toEqual({ ok: true, payload: { action: enqueue('s-1', 'hi', ['/tmp/a.png']) } });
  });
  it.each([
    ['an extra field', { action: { ...enqueue('s-1'), extra: 1 } }],
    ['a field inside the payload', { action: { ...enqueue('s-1'), payload: { ...enqueue('s-1').payload, sessionId: 'victim' } } }],
    ['a session id from the peer', { sessionId: 'victim', action: enqueue('s-1') }],
    ['a bad queue id', { action: { ...enqueue('s-1'), queueId: 'nope' } }],
    ['control characters in the text', { action: enqueue('s-1', 'a\u001b[Zb') }],
    ['33 attachments', { action: enqueue('s-1', 'x', Array.from({ length: 33 }, (_, i) => `/a/${i}`)) }],
    
    ['an unknown action', { action: { kind: 'checkout-everything' } }],
  ])('refuses %s', (_n, payload) => { expect(checkPeerCall('session:queue-action', payload)).toMatchObject({ ok: false }); });
  it('text that starts with / or holds @ is allowed (it goes through the queue, never raw terminal input), and raw terminal input stays refused', () => {
    expect(checkPeerCall('session:queue-action', { action: enqueue('s-2', '/compact @notes.md') })).toMatchObject({ ok: true });
    expect(checkPeerCall('session:input', { sessionId: 'x', text: '\u001b' })).toEqual({ ok: false, refusal: 'not-for-peers' });
  });
  it('native send needs a send id, and the other native controls take only their own ids', () => {
    expect(checkPeerCall('native:send', { text: 'hi', attachments: [] })).toMatchObject({ ok: false });
    expect(checkPeerCall('native:send', { text: 'hi', attachments: ['/a'], sendId: 'n1' })).toEqual({ ok: true, payload: { text: 'hi', attachments: ['/a'], sendId: 'n1' } });
    expect(checkPeerCall('native:interrupt', {})).toEqual({ ok: true, payload: {} });
    expect(checkPeerCall('native:interrupt', { sessionId: 'victim' })).toMatchObject({ ok: false });
    expect(checkPeerCall('native:kill-shell', { shellId: 'sh1' })).toEqual({ ok: true, payload: { shellId: 'sh1' } });
    expect(checkPeerCall('native:kill-shell', { shellId: 'sh1', sessionId: 'victim' })).toMatchObject({ ok: false });
    expect(checkPeerCall('native:queue-remove', { queueId: 'q\u0000' })).toMatchObject({ ok: false });
  });
  it('the upload cap is the same number as a phone\'s file:upload', () => { expect(PUT_LIMITS.maxBytes).toBe(MAX_UPLOAD_BYTES); });
});

describe('attachment paths from a peer', () => {
  it('only files inside the upload folder or the chat\'s project are allowed, after symlinks are resolved', async () => {
    const up = uploadDir(); fs.mkdirSync(up, { recursive: true });
    const inUp = path.join(up, 'ok.png'); fs.writeFileSync(inUp, 'x');
    const inProj = path.join(project, 'notes.md'); fs.writeFileSync(inProj, 'x');
    const outside = path.join(tmpRoot, 'secret.txt'); fs.writeFileSync(outside, 'x');
    const roots = [up, project];
    expect(await attachmentAllowed(inUp, roots)).toBe(true);
    expect(await attachmentAllowed(inProj, roots)).toBe(true);
    expect(await attachmentAllowed(outside, roots)).toBe(false);
    // a ".." walk out of the upload folder
    expect(await attachmentAllowed(path.join(up, '..', 'secret.txt'), roots)).toBe(false);
    // a link inside the upload folder that points out
    fs.symlinkSync(outside, path.join(up, 'link.txt'));
    expect(await attachmentAllowed(path.join(up, 'link.txt'), roots)).toBe(false);
    // a folder link inside the project that points out
    fs.symlinkSync(tmpRoot, path.join(project, 'dirlink'));
    expect(await attachmentAllowed(path.join(project, 'dirlink', 'secret.txt'), roots)).toBe(false);
    // a sibling that merely shares the folder's name as a prefix
    const sibling = project + '-evil'; fs.mkdirSync(sibling); fs.writeFileSync(path.join(sibling, 'f'), 'x');
    expect(await attachmentAllowed(path.join(sibling, 'f'), roots)).toBe(false);
    // not a path, relative, NUL, missing
    for (const bad of ['', 'relative/x.png', 'ok.png', inUp + '\0', path.join(up, 'missing.png')]) expect(await attachmentAllowed(bad, roots), JSON.stringify(bad)).toBe(false);
    // no roots = nothing allowed
    expect(await attachmentAllowed(inUp, [])).toBe(false);
  });
  it('a message naming a file outside is refused by name and NOTHING reaches the host\'s own handler; one inside goes through with the HOST\'s session id', async () => {
    const x = await world();
    const outside = path.join(tmpRoot, 'secret.txt'); fs.writeFileSync(outside, 'x');
    const r = await x.rc.queueAction(HOST_SESSION, enqueue('s-out', 'see', [outside]) as any);
    expect(r).toMatchObject({ status: 'rejected', notSent: { reason: 'attachment-refused', keepText: true } });
    expect(x.appCalls).toEqual([]);
    const inside = path.join(project, 'a.md'); fs.writeFileSync(inside, 'x');
    const ok = await x.rc.queueAction(HOST_SESSION, enqueue('s-in', 'see', [inside]) as any);
    expect(ok).toMatchObject({ status: 'done' });
    expect(x.appCalls).toHaveLength(1);
    expect(x.appCalls[0].payload).toMatchObject({ sessionId: HOST_SESSION, action: { kind: 'enqueue' } });
  });
  it('a file the app never hands to another device (a credential file) is refused even inside the project', async () => {
    const x = await world();
    fs.mkdirSync(path.join(project, '.ssh')); const key = path.join(project, '.ssh', 'id_rsa'); fs.writeFileSync(key, 'x');
    const r = await x.rc.queueAction(HOST_SESSION, enqueue('s-key', 'see', [key]) as any);
    expect(r).toMatchObject({ status: 'rejected', notSent: { reason: 'attachment-refused' } });
    expect(x.appCalls).toEqual([]);
  });
});

describe('sending from a watching device', () => {
  it('a plain, an @, a / and an attachment message all go through the queue call to the host (never raw input), and the answer is the queue\'s own', async () => {
    const x = await world({ reply: (c, p) => (p.action.kind === 'enqueue' ? { status: 'queued', itemId: 'i', sendId: p.action.payload.sendId, identity: { queueId: UUID_A, sendEpoch: UUID_B } } : { status: 'identity', identity: { queueId: UUID_A, sendEpoch: UUID_B } }) });
    const pic = path.join(uploadDir(), 'p.png'); fs.mkdirSync(uploadDir(), { recursive: true }); fs.writeFileSync(pic, 'x');
    expect(await x.rc.queueAction(HOST_SESSION, { kind: 'identity' })).toMatchObject({ status: 'identity' });
    for (const [i, [text, att]] of ([['plain', []], ['look @file.ts', []], ['/compact', []], ['with picture', [pic]]] as Array<[string, string[]]>).entries()) {
      expect(await x.rc.queueAction(HOST_SESSION, enqueue(`s-${i}`, text, att) as any)).toMatchObject({ status: 'queued', sendId: `s-${i}` });
    }
    expect(x.appCalls.map((c) => c.channel)).toEqual(Array(5).fill('session:queue-action'));
    expect(x.appCalls.every((c) => c.payload.sessionId === HOST_SESSION)).toBe(true);
    expect(x.appCalls.map((c) => c.peer.name)).toEqual(Array(5).fill('watcher'));
  });
  it('the same call id delivered twice reaches the host once (the router refuses a repeat)', async () => {
    const x = await world();
    const body = x.callBody('dup-1', 'session:queue-action', { action: enqueue('s-dup') });
    x.raw(K.call, body); x.raw(K.call, body);
    await settle();
    expect(x.appCalls).toHaveLength(1);
  });
  it('a send asked again after a slow answer carries the SAME send id every time (so the host\'s queue, which keeps each send id once, delivers once)', async () => {
    let hold: (() => void) | null = null;
    const x = await world({ reply: async (_c, p) => { if (p.action.kind === 'enqueue') await new Promise<void>((r) => { hold = r; }); return { status: 'queued', itemId: 'i', sendId: 's-slow', identity: { queueId: UUID_A, sendEpoch: UUID_B } }; } });
    const first = x.rc.queueAction(HOST_SESSION, enqueue('s-slow') as any);
    await advance(x, typedAnswerWaitMs(1_000) + 100);   // a send also waits for the chat to be started (proxy.ts)
    const r1 = await first;
    expect(r1).toMatchObject({ status: 'unknown', notSent: { reason: 'no-answer', keepText: true } });
    // the host did take it in the end: the watcher is told, so the text put back in the box is known to be delivered
    (hold as unknown as () => void)(); await settle();
    expect(x.states().some((s) => s.lateDelivered?.[0] === 's-slow')).toBe(true);
    // asking again with the same id is what the renderer does (it reuses the saved send); the host sees the same id both times
    const again = x.rc.queueAction(HOST_SESSION, enqueue('s-slow') as any);
    await settle(); (hold as unknown as () => void)(); await again;
    expect(x.appCalls.map((c) => c.payload.action.payload.sendId)).toEqual(['s-slow', 's-slow']);
  });
  it('a chat that moved to another device is refused (host-changed), the text is kept, and nothing is applied anywhere', async () => {
    const x = await world();
    x.host.chat.hosted.set(V, 'claim-2');   // the chat's host entry changed under the watcher
    const r = await x.rc.queueAction(HOST_SESSION, enqueue('s-moved') as any);
    expect(r).toMatchObject({ status: 'rejected', notSent: { reason: 'host-changed', keepText: true } });
    expect(x.appCalls).toEqual([]);
  });
  it('a host that cannot be reached is a refusal with the text kept, never "unavailable" (which would type into a terminal that is not there)', async () => {
    const x = await world();
    x.host.carrier.setOnline(false);   // (the relay no longer lists it: a computer it does list is waited for instead)
    x.proxy.hostPresence(false);
    const r = await x.rc.queueAction(HOST_SESSION, enqueue('s-off') as any);
    expect(r.status).toBe('rejected');
    expect(r).toMatchObject({ notSent: { reason: 'host-offline', keepText: true } });
  });
  it('the host\'s own "unavailable" is turned into a refusal too', async () => {
    const x = await world({ reply: () => ({ status: 'unavailable' }) });
    expect(await x.rc.queueAction(HOST_SESSION, enqueue('s-u') as any)).toMatchObject({ status: 'rejected', notSent: { reason: 'host-unavailable' } });
  });
  it('a native chat: sent answers pass through; a refusal is "failed" (text kept); no answer THROWS so the screen asks the host\'s record instead of resending', async () => {
    const x = await world({ reply: (c) => ({ status: 'sent' }) });
    expect(await x.rc.nativeSend(HOST_SESSION, 'hi', [], 'n-1')).toEqual({ status: 'sent' });
    expect(x.appCalls[0]).toMatchObject({ channel: 'native:send', payload: { sessionId: HOST_SESSION, sendId: 'n-1', text: 'hi', attachments: [] } });
    x.host.chat.hosted.set(V, 'claim-9');
    expect(await x.rc.nativeSend(HOST_SESSION, 'hi', [], 'n-2')).toEqual({ status: 'failed', reason: 'not-reachable' });
    x.host.chat.hosted.set(V, 'claim-1');
    let hold: (() => void) | null = null;
    x.host.chat.call = async () => { await new Promise<void>((r) => { hold = r; }); return { status: 'sent' }; };
    const slow = x.rc.nativeSend(HOST_SESSION, 'hi', [], 'n-3').catch((e: Error) => e);
    await advance(x, typedAnswerWaitMs(1_000) + 100);   // a send also waits for the chat to be started (proxy.ts)
    expect(await slow).toBeInstanceOf(Error);
    (hold as unknown as () => void)(); await settle();
    expect(x.states().some((s) => s.lateDelivered?.[0] === 'n-3')).toBe(true);
  });
});

describe('stop and the other controls from a watching device', () => {
  it('stop (Claude Code: the queue\'s stop) and native stop reach the host with the host\'s own session id', async () => {
    const x = await world();
    expect(await x.rc.queueAction(HOST_SESSION, { kind: 'stop' })).toEqual({ status: 'done' });
    expect((await x.rc.nativeControl(HOST_SESSION, 'stop')).ok).toBe(true);
    expect(x.appCalls.map((c) => [c.channel, c.payload])).toEqual([['session:queue-action', { sessionId: HOST_SESSION, action: { kind: 'stop' } }], ['native:interrupt', { sessionId: HOST_SESSION }]]);
  });
  it('a stop that could not reach the host is a refusal the window is told about (never a quiet nothing)', async () => {
    const x = await world();
    x.host.chat.hosted.set(V, 'claim-moved');
    expect(await x.rc.nativeControl(HOST_SESSION, 'stop')).toMatchObject({ ok: false, reason: 'host-changed' });
    expect(x.states().some((s) => s.refused?.what === 'stop' && s.refused.reason === 'host-changed')).toBe(true);
    expect(await x.rc.queueAction(HOST_SESSION, { kind: 'stop' })).toMatchObject({ status: 'rejected', notSent: { reason: 'host-changed' } });
  });
  it('waiting-message remove, send-now and edit are keyed by the item\'s own id; the token carries the HOST\'s session id, never the peer\'s', async () => {
    const x = await world();
    await x.rc.queueAction(HOST_SESSION, { kind: 'remove', itemId: 'item-1' });
    await x.rc.queueAction(HOST_SESSION, { kind: 'send-now', itemId: 'item-2' });
    await x.rc.queueAction(HOST_SESSION, { kind: 'checkout', itemId: 'item-3', token: { checkoutId: 'co-1', sessionId: 'victim-session', draftRevision: 2 } });
    expect(x.appCalls.map((c) => c.payload.action)).toEqual([
      { kind: 'remove', itemId: 'item-1' }, { kind: 'send-now', itemId: 'item-2' },
      { kind: 'checkout', itemId: 'item-3', token: { checkoutId: 'co-1', sessionId: HOST_SESSION, draftRevision: 2 } },
    ]);
  });
  it('the usage-limit buttons (continue at the reset, cancel, continue now) act on the running device\'s chat', async () => {
    const x = await world({ reply: () => ({ ok: true }) });
    for (const action of ['arm', 'cancel', 'continue']) expect(await x.rc.hostCall(HOST_SESSION, 'session:limit-resume', { action })).toMatchObject({ ok: true, result: { ok: true } });
    expect(x.appCalls).toEqual(['arm', 'cancel', 'continue'].map((action) => expect.objectContaining({ channel: 'session:limit-resume', payload: { sessionId: HOST_SESSION, action } })));
    for (const bad of [{ action: 'now' }, { action: 'arm', sessionId: 'victim' }, {}]) expect(checkPeerCall('session:limit-resume', bad)).toMatchObject({ ok: false });
  });
  it('the thinking level of a built-in chat is set on the running device', async () => {
    const x = await world({ reply: () => ({ status: 'changed' }) });
    expect(await x.rc.hostCall(HOST_SESSION, 'native:set-effort', { effort: 'high' })).toMatchObject({ ok: true, result: { status: 'changed' } });
    expect(x.appCalls).toEqual([expect.objectContaining({ channel: 'native:set-effort', payload: { sessionId: HOST_SESSION, effort: 'high' } })]);
    for (const ok of ['auto', 'off', 'minimal', 'max']) expect(checkPeerCall('native:set-effort', { effort: ok })).toMatchObject({ ok: true });
    for (const bad of [{ effort: 'huge' }, { effort: 'low', sessionId: 'victim' }, {}]) expect(checkPeerCall('native:set-effort', bad)).toMatchObject({ ok: false });
  });
  it('native retry, continue, kill background command and the native queue\'s remove / send-now', async () => {
    const x = await world({ reply: () => true });
    for (const [what, payload] of [['retry', {}], ['continue', {}], ['kill-shell', { shellId: 'sh-1' }], ['queue-remove', { queueId: 'q1' }], ['queue-send-now', { queueId: 'q2' }]] as const) expect((await x.rc.nativeControl(HOST_SESSION, what, payload as any)).ok, what).toBe(true);
    expect(x.appCalls.map((c) => c.channel)).toEqual(['native:retry', 'native:continue-turn', 'native:kill-shell', 'native:queue-remove', 'native:queue-send-now']);
    expect(x.appCalls.every((c) => c.payload.sessionId === HOST_SESSION)).toBe(true);
  });
  it('"did the host get it?" is asked of the host\'s record', async () => {
    const x = await world({ reply: () => ({ epoch: 'e1', outcomes: { 'n-1': 'received' } }) });
    expect(await x.rc.sendOutcomes(HOST_SESSION, ['n-1'], 'e1')).toEqual({ epoch: 'e1', outcomes: { 'n-1': 'received' } });
    x.host.chat.hosted.set(V, 'claim-moved');
    expect(await x.rc.sendOutcomes(HOST_SESSION, ['n-1'])).toEqual({ epoch: null, outcomes: { 'n-1': 'unknown' } });
  });
});

describe('uploading an attachment to the device running the chat', () => {
  const bytesOf = (n: number): Buffer => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255));
  it('a picture goes in pieces, arrives whole, is written by the app\'s own upload code (owner-only file in the upload folder) and the HOST path comes back', async () => {
    const x = await world();
    const data = bytesOf(PUT_LIMITS.chunkBytes * 2 + 123);
    const up = x.rc.upload(HOST_SESSION, 'shot.png', data);
    await settle(); await settle(); await settle(); await settle();
    const r = await up;
    expect(r.ok).toBe(true);
    const p = (r as { path: string }).path;
    expect(path.dirname(fs.realpathSync(p))).toBe(fs.realpathSync(uploadDir()));
    expect(fs.readFileSync(p).equals(data)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    expect(p).toMatch(/shot\.png$/);
  });
  it('the path that comes back is one the host accepts as an attachment', async () => {
    const x = await world();
    const r = await x.rc.upload(HOST_SESSION, 'a.txt', Buffer.from('hello'));
    expect(r.ok).toBe(true);
    expect(await x.rc.queueAction(HOST_SESSION, enqueue('s-up', 'with file', [(r as { path: string }).path]) as any)).toMatchObject({ status: 'done' });
  });
  it('over 25 MB is refused at once with a sentence, sending nothing', async () => {
    const x = await world();
    const r = await x.rc.upload(HOST_SESSION, 'big.bin', Buffer.alloc(MAX_UPLOAD_BYTES + 1));
    expect(r).toMatchObject({ ok: false, reason: 'too-big' });
    expect((r as { message: string }).message).toMatch(/25 MB/);
    expect(x.host.framesSeen.includes(K.put)).toBe(false);
  });
  it('a file name with folders in it cannot choose where it lands', async () => {
    const x = await world();
    const r = await x.rc.upload(HOST_SESSION, '../../etc/evil.txt', Buffer.from('x'));
    expect(r.ok).toBe(true);
    expect(path.dirname(fs.realpathSync((r as { path: string }).path))).toBe(fs.realpathSync(uploadDir()));
  });
  const piece = (x: World, uploadId: string, index: number, of: number, total: number, sha: string, data: Buffer, over: object = {}) =>
    ({ uploadId, version: V, hostEntry: 'claim-1', bootId: x.host.watching.router.bootId, afterBeat: 0, name: 'f.bin', index, of, total, sha256: sha, data: data.toString('base64'), ...over });
  const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
  const filesInUploads = (): string[] => (fs.existsSync(uploadDir()) ? fs.readdirSync(uploadDir()) : []);
  it('a file whose checksum does not match is refused and nothing is written', async () => {
    const x = await world();
    const data = bytesOf(1000);
    x.raw(K.put, piece(x, 'u-bad', 0, 1, 1000, sha(bytesOf(999)), data));
    await settle();
    expect(filesInUploads()).toEqual([]);
  });
  it('a partial upload that goes quiet is dropped after the idle time and writes nothing', async () => {
    const x = await world();
    const data = bytesOf(PUT_LIMITS.chunkBytes + 10);
    x.raw(K.put, piece(x, 'u-half', 0, 2, data.length, sha(data), data.subarray(0, PUT_LIMITS.chunkBytes)));
    await settle();
    await advance(x, PUT_LIMITS.idleMs + 1000);
    // the second piece now finds no upload waiting
    x.raw(K.put, piece(x, 'u-half', 1, 2, data.length, sha(data), data.subarray(PUT_LIMITS.chunkBytes)));
    await settle();
    expect(filesInUploads()).toEqual([]);
  });
  it('a third upload at once from one device is refused; a repeated piece, a piece out of order and a piece for a moved chat are refused', async () => {
    const x = await world();
    const mk = (id: string) => { const d = bytesOf(PUT_LIMITS.chunkBytes + 1); return { d, first: piece(x, id, 0, 2, d.length, sha(d), d.subarray(0, PUT_LIMITS.chunkBytes)) }; };
    const results: Array<{ callId: string; ok: boolean; refusal?: string }> = [];
    const orig = x.watcher.watching.client.onFrame.bind(x.watcher.watching.client);
    x.watcher.watching.client.onFrame = (f) => { if (f.header.kind === K.result) { results.push(parseBody(K.result, f.body) as never); } return orig(f); };
    for (const id of ['u1', 'u2', 'u3']) { x.raw(K.put, mk(id).first); await settle(); }
    expect(results.find((r) => r.callId === 'u3:0')).toMatchObject({ ok: false, refusal: 'too-many-uploads' });
    expect(results.find((r) => r.callId === 'u1:0')).toMatchObject({ ok: true });
    x.raw(K.put, { ...mk('u1').first, name: 'again.bin' }); await settle();   // the same piece id again (a replay)
    expect(results.filter((r) => r.callId === 'u1:0').pop()).toMatchObject({ ok: false, refusal: 'repeat' });
    const d = bytesOf(PUT_LIMITS.chunkBytes + 1);
    x.raw(K.put, piece(x, 'u9', 1, 2, d.length, sha(d), d.subarray(PUT_LIMITS.chunkBytes))); await settle();   // second piece with no first
    expect(results.find((r) => r.callId === 'u9:1')).toMatchObject({ ok: false, refusal: 'out-of-order' });
    x.host.chat.hosted.set(V, 'claim-moved');
    x.raw(K.put, piece(x, 'u7', 0, 2, d.length, sha(d), d.subarray(0, PUT_LIMITS.chunkBytes))); await settle();
    expect(results.find((r) => r.callId === 'u7:0')).toMatchObject({ ok: false, refusal: 'host-changed' });
    expect(filesInUploads()).toEqual([]);
  });
  it('a chat that moves to another device in the middle of an upload ends it: refused, nothing written', async () => {
    const x = await world();
    const data = bytesOf(PUT_LIMITS.chunkBytes * 4);
    // the chat's host entry changes after the second piece has been checked
    let checks = 0; x.host.chat.hostEntryOf = () => (++checks > 2 ? 'claim-moved' : 'claim-1');
    const up = x.rc.upload(HOST_SESSION, 'mid.bin', data);
    for (let i = 0; i < 8; i++) await settle();
    const r = await up;
    expect(r).toMatchObject({ ok: false, reason: 'host-changed' });
    expect(filesInUploads()).toEqual([]);
  });
});

describe('the host\'s own handlers', () => {
  it('a native message another device sends again with the same send id is delivered ONCE (the host\'s record says it already took it)', async () => {
    const { nativeChannels } = await import('../../src/main/ipc/native');
    const { SessionRecords } = await import('../../src/main/session-record');
    const records = new SessionRecords(); records.open('ns1');
    const delivered: string[] = [];
    const runtime = { records, agy: { has: () => false }, nativeHost: { inputAdmission: () => ({ n: 1 }), inputAdmissionCurrent: () => true, claimTakenIn: () => false, startupStateFor: () => null, send: (_s: string, text: string) => { delivered.push(text); return { status: 'sent' }; } } } as never;
    const send = (nativeChannels.find((d) => d.name === IPC.NATIVE_SEND)!.handler) as (p: unknown, c: unknown) => Promise<any>;
    const ctx = { door: 'remote', peer: true, runtime };
    expect(await send({ sessionId: 'ns1', text: 'once', attachments: [], sendId: 'nn-1' }, ctx)).toEqual({ status: 'sent' });
    // asked again (a slow answer, a retry) - concurrently as well as after
    const [b, c] = await Promise.all([send({ sessionId: 'ns1', text: 'once', attachments: [], sendId: 'nn-1' }, ctx), send({ sessionId: 'ns1', text: 'once', attachments: [], sendId: 'nn-1' }, ctx)]);
    expect([b.status, c.status]).toEqual(['queued', 'queued']);
    expect(delivered).toEqual(['once']);
    // a DIFFERENT message is of course delivered
    await send({ sessionId: 'ns1', text: 'second', attachments: [], sendId: 'nn-2' }, ctx);
    expect(delivered).toEqual(['once', 'second']);
  });
  it('the window channel for an upload reads a local file or takes pasted bytes, refuses a chat that is not watched, and refuses a big file before reading it', async () => {
    const { meshChannels } = await import('../../src/main/ipc/mesh');
    const up = (meshChannels.find((d) => d.name === IPC.MESH_UPLOAD_ATTACHMENT)!.handler) as (p: unknown, c: unknown) => Promise<any>;
    expect(await up({ sessionId: 'nope', data: 'AAAA' }, {})).toMatchObject({ ok: false, reason: 'not-watching' });
    const x = await world();
    const f = path.join(tmpRoot, 'photo.jpg'); fs.writeFileSync(f, Buffer.from('jpegbytes'));
    const r = await up({ sessionId: HOST_SESSION, localPath: f }, {});
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(r.path, 'utf8')).toBe('jpegbytes');
    expect(r.path).toMatch(/photo\.jpg$/);
    const pasted = await up({ sessionId: HOST_SESSION, name: 'pasted.png', data: Buffer.from('pngbytes').toString('base64') }, {});
    expect(fs.readFileSync(pasted.path, 'utf8')).toBe('pngbytes');
    const big = path.join(tmpRoot, 'big.bin'); fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, MAX_UPLOAD_BYTES + 1);
    expect(await up({ sessionId: HOST_SESSION, localPath: big }, {})).toMatchObject({ ok: false, reason: 'too-big' });
    expect(await up({ sessionId: HOST_SESSION, localPath: path.join(tmpRoot, 'missing') }, {})).toMatchObject({ ok: false, reason: 'unreadable' });
    expect(await up({ sessionId: HOST_SESSION, localPath: 'relative.png' }, {})).toMatchObject({ ok: false, reason: 'bad-request' });
    void x;
  });
});

describe('a peer\'s @-mentions and attachments stay inside the allowed places', () => {
  const nativeText = (x: World, text: string) => x.rc.nativeSend(HOST_SESSION, text, [], `n-${Math.random().toString(36).slice(2, 8)}`);
  it('an @-mention of a file outside the upload folder and the project is refused by name for BOTH chat kinds; nothing reaches the host', async () => {
    const x = await world({ reply: () => ({ status: 'sent' }) });
    const outside = path.join(tmpRoot, 'secret.txt'); fs.writeFileSync(outside, 'x');
    for (const text of [`read @${outside} please`, `@"${outside}"`, `look (@../secret.txt)`]) {
      const q = await x.rc.queueAction(HOST_SESSION, enqueue(`s-${text.length}`, text) as any);
      expect(q, text).toMatchObject({ status: 'rejected', notSent: { reason: 'mention-refused', keepText: true } });
    }
    expect(await nativeText(x, `read @${outside}`)).toEqual({ status: 'failed', reason: 'not-allowed' });
    expect(x.appCalls).toEqual([]);
  });
  it('an @-mention inside the project, a mention of nothing that exists, and an e-mail address go through unchanged', async () => {
    const x = await world({ reply: () => ({ status: 'done' }) });
    fs.writeFileSync(path.join(project, 'notes.md'), 'x');
    for (const text of ['see @notes.md', 'see @nothing-here.md', 'mail me at a@b.com']) expect((await x.rc.queueAction(HOST_SESSION, enqueue(`s-${text.length}`, text) as any)).status, text).toBe('done');
    expect(x.appCalls).toHaveLength(3);
  });
  it('credential and dotenv files are refused as attachments AND as mentions, even inside the project', async () => {
    const x = await world();
    for (const f of ['.env', '.env.local', '.envrc']) {
      const p = path.join(project, f); fs.writeFileSync(p, 'SECRET=1');
      expect(await x.rc.queueAction(HOST_SESSION, enqueue(`a-${f}`, 'x', [p]) as any), `attach ${f}`).toMatchObject({ status: 'rejected', notSent: { reason: 'attachment-refused' } });
      expect(await x.rc.queueAction(HOST_SESSION, enqueue(`m-${f}`, `see @${p}`) as any), `mention ${f}`).toMatchObject({ status: 'rejected', notSent: { reason: 'mention-refused' } });
    }
    expect(x.appCalls).toEqual([]);
  });
  it('the host is given the RESOLVED path, not the peer\'s string; a directory is refused', async () => {
    const x = await world();
    const real = path.join(project, 'real.md'); fs.writeFileSync(real, 'x');
    fs.mkdirSync(uploadDir(), { recursive: true });
    const link = path.join(uploadDir(), 'via-link.md'); fs.symlinkSync(real, link);
    expect(await x.rc.queueAction(HOST_SESSION, enqueue('s-res', 'x', [link]) as any)).toMatchObject({ status: 'done' });
    expect(x.appCalls[0].payload.action.payload.attachments).toEqual([fs.realpathSync(real)]);
    expect(await x.rc.queueAction(HOST_SESSION, enqueue('s-dir', 'x', [project]) as any)).toMatchObject({ status: 'rejected', notSent: { reason: 'attachment-refused' } });
  });
  it('a file whose name merely starts with two dots is allowed (it is not a walk out)', async () => {
    const f = path.join(project, '..notes.txt'); fs.writeFileSync(f, 'x');
    expect(await attachmentAllowed(f, [project])).toBe(true);
  });
});

describe('uploads survive repeats and long names', () => {
  const bytesOf = (n: number): Buffer => Buffer.from(Array.from({ length: n }, (_, i) => (i * 13 + 5) & 255));
  it('a duplicated piece is answered "repeat" and the honest upload carries on to completion', async () => {
    const x = await world();
    const data = bytesOf(PUT_LIMITS.chunkBytes + 50);
    const sha = createHash('sha256').update(data).digest('hex');
    const mk = (index: number, d: Buffer, over: object = {}) => ({ uploadId: 'u-dup', version: V, hostEntry: 'claim-1', bootId: x.host.watching.router.bootId, afterBeat: 0, name: 'd.bin', index, of: 2, total: data.length, sha256: sha, data: d.toString('base64'), ...over });
    const results: Array<{ callId: string; ok: boolean; refusal?: string }> = [];
    const orig = x.watcher.watching.client.onFrame.bind(x.watcher.watching.client);
    x.watcher.watching.client.onFrame = (f) => { if (f.header.kind === K.result) results.push(parseBody(K.result, f.body) as never); return orig(f); };
    x.raw(K.put, mk(0, data.subarray(0, PUT_LIMITS.chunkBytes))); await settle();
    x.raw(K.put, mk(0, data.subarray(0, PUT_LIMITS.chunkBytes), { name: 'again.bin' })); await settle();   // the same piece id a second time
    expect(results.filter((r) => r.callId === 'u-dup:0').map((r) => r.refusal ?? 'ok')).toEqual(['ok', 'repeat']);
    x.raw(K.put, mk(1, data.subarray(PUT_LIMITS.chunkBytes))); await settle(); await settle();
    expect(results.find((r) => r.callId === 'u-dup:1')).toMatchObject({ ok: true });
    expect(fs.readdirSync(uploadDir())).toHaveLength(1);
  });
  it('an overlong or Japanese file name uploads under a shortened name (by bytes) instead of failing', async () => {
    const x = await world();
    const cjk = '資料'.repeat(100) + '.pdf';
    const r = await x.rc.upload(HOST_SESSION, cjk, Buffer.from('pdf'));
    expect(r.ok).toBe(true);
    const base = path.basename((r as { path: string }).path);
    expect(Buffer.byteLength(base)).toBeLessThanOrEqual(255);
    expect(base.endsWith('.pdf')).toBe(true);
    const long = await x.rc.upload(HOST_SESSION, 'a'.repeat(400) + '.png', Buffer.from('x'));
    expect(long.ok).toBe(true);
  });
  it('past the overall cap on bytes held for uploads in progress, a new upload is refused as busy', async () => {
    const x = await world();
    const saved = PUT_LIMITS.maxHeldBytes;
    (PUT_LIMITS as { maxHeldBytes: number }).maxHeldBytes = PUT_LIMITS.chunkBytes * 3;
    try {
      const results: Array<{ callId: string; ok: boolean; refusal?: string }> = [];
      const orig = x.watcher.watching.client.onFrame.bind(x.watcher.watching.client);
      x.watcher.watching.client.onFrame = (f) => { if (f.header.kind === K.result) results.push(parseBody(K.result, f.body) as never); return orig(f); };
      const big = bytesOf(PUT_LIMITS.chunkBytes * 2 + 1);
      const first = (id: string) => ({ uploadId: id, version: V, hostEntry: 'claim-1', bootId: x.host.watching.router.bootId, afterBeat: 0, name: 'b.bin', index: 0, of: 3, total: big.length, sha256: createHash('sha256').update(big).digest('hex'), data: big.subarray(0, PUT_LIMITS.chunkBytes).toString('base64') });
      x.raw(K.put, first('ua')); await settle(); x.raw(K.put, first('ub')); await settle();
      expect(results.find((r) => r.callId === 'ua:0')).toMatchObject({ ok: true });
      expect(results.find((r) => r.callId === 'ub:0')).toMatchObject({ ok: false, refusal: 'busy' });
    } finally { (PUT_LIMITS as { maxHeldBytes: number }).maxHeldBytes = saved; }
  });
});

describe('late answers, repeats and over-long text', () => {
  it('a LATE answer that is a refusal does not say "delivered"; a late "queued" does', async () => {
    let answer: unknown = { status: 'rejected', message: 'no' };
    let hold: (() => void) | null = null;
    const x = await world({ reply: async (_c, p) => { if (p.action.kind !== 'enqueue') return { status: 'done' }; await new Promise<void>((r) => { hold = r; }); return answer; } });
    x.rc.queueAction(HOST_SESSION, enqueue('s-late-no') as any);
    await advance(x, typedAnswerWaitMs(1_000) + 100);   // a send also waits for the chat to be started (proxy.ts) await a;
    (hold as unknown as () => void)(); await settle();
    expect(x.states().some((s) => s.lateDelivered)).toBe(false);
    answer = { status: 'queued', itemId: 'i', sendId: 's-late-yes', identity: {} };
    x.rc.queueAction(HOST_SESSION, enqueue('s-late-yes') as any);
    await advance(x, typedAnswerWaitMs(1_000) + 100);   // a send also waits for the chat to be started (proxy.ts) await b;
    (hold as unknown as () => void)(); await settle();
    expect(x.states().some((s) => s.lateDelivered?.[0] === 's-late-yes')).toBe(true);
  });
  it('a native send id reused for DIFFERENT words is refused loudly, never answered "queued"', async () => {
    const { nativeChannels } = await import('../../src/main/ipc/native');
    const { SessionRecords } = await import('../../src/main/session-record');
    const records = new SessionRecords(); records.open('ns9');
    const delivered: string[] = [];
    const runtime = { records, agy: { has: () => false }, nativeHost: { inputAdmission: () => ({ n: 1 }), inputAdmissionCurrent: () => true, claimTakenIn: () => false, startupStateFor: () => null, send: (_s: string, text: string) => { delivered.push(text); return { status: 'sent' }; } } } as never;
    const send = (nativeChannels.find((d) => d.name === IPC.NATIVE_SEND)!.handler) as (p: unknown, c: unknown) => Promise<any>;
    const ctx = { door: 'remote', peer: true, runtime };
    await send({ sessionId: 'ns9', text: 'first words', attachments: [], sendId: 'same-id' }, ctx);
    expect(await send({ sessionId: 'ns9', text: 'other words', attachments: [], sendId: 'same-id' }, ctx)).toEqual({ status: 'failed', reason: 'send-id-reused' });
    expect(await send({ sessionId: 'ns9', text: 'first words', attachments: [], sendId: 'same-id' }, ctx)).toMatchObject({ status: 'queued' });
    expect(delivered).toEqual(['first words']);
  });
  it('a message between ~145K and 262K characters is a plain "too long" refusal with the text kept (queue and native)', async () => {
    const x = await world();
    const long = 'x'.repeat(200_000);
    const r = await x.rc.queueAction(HOST_SESSION, enqueue('s-long', long) as any);
    expect(r).toMatchObject({ status: 'rejected', notSent: { reason: 'too-big', keepText: true } });
    expect((r as { message: string }).message).toMatch(/too long/);
    expect(x.appCalls).toEqual([]);
    expect(await x.rc.nativeSend(HOST_SESSION, 'y'.repeat(262_000), ['/a'.repeat(1000)], 'n-long')).toMatchObject({ status: 'failed' });
  });
});

describe('a website question of a watched chat', () => {
  it('the answer given on the watching device reaches the browser of the device running the chat', async () => {
    const x = await world({ reply: () => true });
    const answered = findChannel(IPC.BROWSER_ANSWER)!.handler({ sessionId: HOST_SESSION, promptId: 'p1', answer: 'allow_chat' }, {} as never);
    await settle();
    await expect(answered).resolves.toBe(true);
    expect(x.appCalls.map((c) => [c.channel, c.payload])).toEqual([['browser:answer', { sessionId: HOST_SESSION, promptId: 'p1', answer: 'allow_chat' }]]);
  });
  it('takes only the answers a card without a browser offers, and no session id from the peer', () => {
    for (const answer of ['allow_chat', 'allow_always', 'once', 'no', 'cant']) expect(checkPeerCall('browser:answer', { promptId: 'p1', answer })).toEqual({ ok: true, payload: { promptId: 'p1', answer } });
    for (const bad of [{ promptId: 'p1', answer: 'done' }, { promptId: 'p1', answer: 'download' }, { promptId: 'p1', answer: 'yes' }, { answer: 'no' }, { promptId: 'p1', answer: 'no', sessionId: 'victim' }]) expect(checkPeerCall('browser:answer', bad)).toMatchObject({ ok: false });
  });
});
