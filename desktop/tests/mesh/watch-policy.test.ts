// The watching rules that need no devices: the peer allow-list, the one list of watcher limits, per-chat capabilities, peer ids, hostile frame bodies.
import { describe, expect, it } from 'vitest';
import { REMOTE_SCREEN_CAPABILITIES } from '../../src/shared/capabilities';
import { capabilitiesForChat, ChatCapabilityStore, checkPeerCall, K, limitSentence, NEVER_FOR_PEERS, parseBody, PEER_AUDIENCE_BASE, PeerRegistry, WATCHER_LIMITS } from '../../src/main/mesh/watch';

describe('peer allow-list fails closed', () => {
  it('every channel the design names as never-for-peers is refused, and so is anything unknown or inherited from Object', () => {
    for (const c of [...NEVER_FOR_PEERS, 'made-up:channel', 'toString', '__proto__', 'constructor']) expect(checkPeerCall(c, {})).toEqual({ ok: false, refusal: 'not-for-peers' });
  });
  it('send-text is rebuilt from the closed schema', () => {
    expect(checkPeerCall('session:claude-control', { kind: 'send-text', text: 'hi', sendId: 'a1' })).toEqual({ ok: true, payload: { kind: 'send-text', text: 'hi', sendId: 'a1' } });
  });
});

describe('the watcher limits list', () => {
  it('has the two limits that remain and one sentence for each (picture paste and file drop are full parity now)', () => {
    expect(WATCHER_LIMITS.map((l) => l.key)).toEqual(['assistantBrowser', 'office']);
    expect(WATCHER_LIMITS.map((l) => limitSentence(l.key)).join(' ')).not.toMatch(/image|paste|drag/i);
    expect(limitSentence('office')).toBe('Office documents is not currently supported from a remote client.');
  });
  const own = { office: true, imagePaste: true, fileDrop: true };
  const win = { ...REMOTE_SCREEN_CAPABILITIES, assistantBrowser: true, git: true };
  it('a chat hosted elsewhere loses every limit key but keeps the window\'s other abilities; a local chat keeps all', () => {
    const away = capabilitiesForChat(win, own, { hostedHere: false });
    for (const l of WATCHER_LIMITS) expect(away[l.key]).toBe(false);
    expect(away.git).toBe(true);
    const here = capabilitiesForChat(win, own, { hostedHere: true });
    for (const l of WATCHER_LIMITS) expect(here[l.key]).toBe(true);
  });
  it('the store tells subscribers only about real changes, per chat', () => {
    const s = new ChatCapabilityStore(() => win, () => own);
    let n = 0; const off = s.subscribe(() => n++);
    expect(s.get('c1').imagePaste).toBe(true);
    s.set('c1', { hostedHere: false }); s.set('c1', { hostedHere: false });
    expect(n).toBe(1);
    expect(s.get('c1').imagePaste).toBe(true);   // watching a chat no longer takes the picture paste away
    expect(s.get('c1').office).toBe(false);
    expect(s.get('c2').imagePaste).toBe(true);
    off(); s.set('c1', { hostedHere: true }); expect(n).toBe(1);
  });
});

describe('peer context', () => {
  it('each paired device gets its own audience id, far from the window and phone ranges, stable across calls', () => {
    const r = new PeerRegistry((d) => `dev-${d}`);
    const a = r.context('aa'); const b = r.context('bb');
    expect(a.audienceId).toBe(PEER_AUDIENCE_BASE);
    expect(b.audienceId).toBe(PEER_AUDIENCE_BASE - 1);
    expect(r.context('aa')).toEqual(a);
    expect(a).toMatchObject({ door: 'remote', peer: true, name: 'dev-aa' });
  });
});

describe('hostile frame bodies', () => {
  it.each([
    [K.call, { callId: 'bad id with spaces', version: 'v', hostEntry: 'h', bootId: 'b', afterBeat: 0, channel: 'c', json: '{}' }],
    [K.live, { version: 'v', hostEntry: 'h', n: -1, type: 't', json: '{}' }],
    [K.result, { callId: 'x', ok: 'yes' }],
    ['watch-unknown', {}],
  ])('%s is refused as malformed', (kind, body) => {
    expect(() => parseBody(kind, body)).toThrow();
  });
  it('a newer build: an unknown field is dropped, and an unknown "no" reason reads as this build being the old one', () => {
    expect(parseBody(K.call, { callId: 'x', version: 'v', hostEntry: 'h', bootId: 'b', afterBeat: 0, channel: 'c', json: '{}', extra: 1 })).not.toHaveProperty('extra');
    expect(parseBody(K.no, { version: 'v', reason: 'because' })).toMatchObject({ reason: 'too-old' });
  });
});
