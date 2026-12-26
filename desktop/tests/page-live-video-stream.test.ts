// Camera video played by the app, main side: what a page may ask for, the conversation with the device,
// what is let through from its answer, and when a video must end. A scripted fake socket (fake timers
// where time matters) plus one real `ws` device that speaks Home Assistant's shape end to end.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { PageRateGate, REDACTED } from '../src/main/pages/page-fetch';
import type { DeviceSocketAccess } from '../src/main/pages/page-socket';
import { PageLiveVideos, VIDEO_LIMITS } from '../src/main/pages/page-live-video';
import type { SocketOwner } from '../src/main/pages/page-live-socket';
import type { PageSocketEvent } from '../src/shared/pages-types';
import { KEY, FakeWs, device, fakeConnect, okAccess, refused, startDevice } from './helpers/page-live-rig';

const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
const GOOD = 'a=candidate:1 1 udp 2130706431 192.168.0.60 50000 typ host';
const SDP = (...lines: string[]) => ['v=0', 'o=- 1 2 IN IP4 0.0.0.0', 's=-', 'c=IN IP4 0.0.0.0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', ...lines, ''].join('\r\n');
const call = { page: 'personal:home', frame: 'frame-1' };
const req = (over: Record<string, unknown> = {}) => ({ ...call, connection: 'ha', target: 'camera.living_room', offer: OFFER, ...over });
const answerMsg = (sdp: string) => ({ id: 1, type: 'event', event: { type: 'answer', answer: sdp } });
const candMsg = (c: unknown) => ({ id: 1, type: 'event', event: { type: 'candidate', candidate: c } });
// The key as a device would write it inside a JSON string: every character as a \uXXXX escape.
const ESCAPED = KEY.split('').map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');

function rig(access?: () => Promise<DeviceSocketAccess>) {
  const events: PageSocketEvent[] = [];
  const { wss, connect } = fakeConnect();
  const accessFn = vi.fn(access ?? (async () => okAccess(device({}, {}))));
  const videos = new PageLiveVideos({ access: accessFn, gate: new PageRateGate(), connect });
  const owner = (key = 'window:1', result: () => 'sent' | 'backed-up' | 'gone' = () => 'sent'): SocketOwner => ({ key, push: (e) => { events.push(e); return result(); } });
  /** Start a video and let the device log in: the template goes out. */
  const play = async (over: Record<string, unknown> = {}, o = owner()) => {
    const res = await videos.start(o, req(over));
    if (!res.ok) throw new Error(res.message);
    const ws: FakeWs = wss.at(-1)!;
    ws.accept(); ws.say({ type: 'auth_ok' });
    return { id: res.video, ws };
  };
  const ofKind = <K extends PageSocketEvent['kind']>(k: K) => events.filter((e): e is Extract<PageSocketEvent, { kind: K }> => e.kind === k);
  return {
    videos, events, wss, access: accessFn, owner, play,
    kinds: () => events.map((e) => e.kind),
    answers: () => ofKind('video-answer'),
    candidates: () => ofKind('video-candidate').map((e) => JSON.parse(e.candidate)),
    stopped: () => ofKind('video-stopped').at(-1),
  };
}
type Rig = ReturnType<typeof rig>;

afterEach(() => { vi.useRealTimers(); });

describe('what a page may ask a camera for', () => {
  it('is refused with no device connection, no video profile, a bad target, a big offer or an unreadable shape', async () => {
    const none = rig(async () => refused('not-approved', 'not yours'));
    expect(await none.videos.start(none.owner(), req())).toMatchObject({ ok: false, message: expect.stringContaining('not yours') });
    expect(none.wss).toHaveLength(0);

    const bare = rig(async () => okAccess(device({}, null)));
    expect((await bare.videos.start(bare.owner(), req())).ok).toBe(false);
    expect(bare.wss).toHaveLength(0);
    // A profile whose prefix does not end with a dot is dropped when the manifest is read.
    expect(device({}, { targetPrefix: 'camera' }).videoProfile).toBeUndefined();

    const r = rig();
    for (const target of ['light.kitchen', 'camera.Living', 'camera.', 'camera.front-door', 'camera.front door', `camera.${'a'.repeat(65)}`, 'camera.a","type":"auth/long_lived_access_token']) {
      expect((await r.videos.start(r.owner(), req({ target }))).ok, target).toBe(false);
    }
    for (const bad of [{ page: '' }, { frame: 7 }, { connection: '' }, { target: 5 }, { offer: '' }]) expect((await r.videos.start(r.owner(), req(bad as never))).ok).toBe(false);
    expect(r.wss).toHaveLength(0);
    expect(r.videos.count).toBe(0);
    // The edges are allowed: a 64-character name, a 32 KB offer.
    expect((await r.videos.start(r.owner(), req({ target: `camera.${'a'.repeat(64)}` }))).ok).toBe(true);
    const big = rig();
    expect((await big.videos.start(big.owner(), req({ offer: 'v'.repeat(32 * 1024 + 1) }))).ok).toBe(false);
    expect(big.access).not.toHaveBeenCalled(); // refused before anything is checked
    expect((await big.videos.start(big.owner(), req({ offer: 'v'.repeat(32 * 1024) }))).ok).toBe(true);
  });
});

describe('the conversation with the device', () => {
  it('greets first, sends the filled template only after the login reply, and sends it as the checked JSON', async () => {
    const r = rig();
    await r.videos.start(r.owner(), req({ offer: 'v=0\r\na="quoted"\\path\n{{target}} {{offer}} {{key}}' }));
    const w = r.wss[0];
    w.accept();
    expect(w.sent.map((s) => JSON.parse(s).type)).toEqual(['auth']);
    expect(JSON.parse(w.sent[0]).access_token).toBe(KEY);
    w.say({ type: 'auth_required' }); w.say({ type: 'pong' });
    expect(w.sent).toHaveLength(1);
    w.say({ type: 'auth_ok' });
    expect(w.sent.map((s) => JSON.parse(s).type)).toEqual(['auth', 'camera/webrtc/offer']);
    // Target and offer go in as JSON values and are never filled again; what went out is the re-serialised message.
    const parsed = JSON.parse(w.sent[1]);
    expect(parsed).toEqual({ id: 1, type: 'camera/webrtc/offer', entity_id: 'camera.living_room', offer: 'v=0\r\na="quoted"\\path\n{{target}} {{offer}} {{key}}' });
    expect(w.sent[1]).toBe(JSON.stringify(parsed));
    expect(w.sent[1]).not.toContain(KEY);
  });

  it('refuses a template that is a denied type or not a JSON object, sending nothing but the greeting', async () => {
    for (const send of ['auth/long_lived_access_token', 'config/core/update'].map((t) => `{"id":1,"type":"${t}","entity_id":{{target}},"offer":{{offer}}}`).concat('[{{target}},{{offer}}]')) {
      const r = rig(async () => okAccess(device({}, { send })));
      const { ws } = await r.play();
      expect(ws.sent.map((s) => JSON.parse(s).type)).toEqual(['auth']);
      expect(r.stopped()?.why).toBeTruthy();
      expect(r.videos.count).toBe(0);
      expect(ws.terminated).toBe(true);
    }
  });

  it('sends the template at once when there is no login reply to wait for', async () => {
    const r = rig(async () => okAccess(device({ socketHello: undefined, socketReady: undefined }, {})));
    await r.videos.start(r.owner(), req());
    r.wss[0].accept();
    expect(r.wss[0].sent.map((s) => JSON.parse(s).type)).toEqual(['camera/webrtc/offer']);
  });

  it('gives up within 10 s if the device never opens the socket or never logs in, and frees the slot', async () => {
    vi.useFakeTimers();
    const silent = rig();
    await silent.videos.start(silent.owner(), req());
    await vi.advanceTimersByTimeAsync(VIDEO_LIMITS.openWaitMs - 1);
    expect(silent.videos.count).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(silent.stopped()?.why).toContain('10 seconds');
    expect(silent.videos.count).toBe(0);
    expect(silent.wss[0].terminated).toBe(true);

    const mute = rig();
    await mute.videos.start(mute.owner(), req());
    mute.wss[0].accept();
    await vi.advanceTimersByTimeAsync(VIDEO_LIMITS.readyWaitMs - 1);
    expect(mute.videos.count).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(mute.stopped()?.why).toContain('did not log in');
    expect(mute.videos.count).toBe(0);
    expect(mute.wss[0].terminated).toBe(true);
  });

  it('stops at once when the device refuses the key', async () => {
    const r = rig();
    const { ws } = await r.play();
    ws.say({ type: 'auth_invalid' });
    expect(r.stopped()?.why).toBeTruthy();
    expect(r.videos.count).toBe(0);
  });

  it('hands over the answer and each candidate from the profile\'s paths, and ignores the rest', async () => {
    const r = rig();
    const { ws } = await r.play();
    ws.say({ id: 1, type: 'result', success: true, result: null });
    ws.say({ id: 1, type: 'event', event: { type: 'session', session_id: 'abc' } });
    ws.say('not json at all');
    ws.say(answerMsg(SDP(GOOD)));
    ws.say(candMsg({ candidate: 'candidate:2 1 udp 2130706431 192.168.0.61 50001 typ host', sdpMid: '0', sdpMLineIndex: 0, extra: 'dropped' }));
    ws.say(candMsg('candidate:3   1 udp 1  192.168.0.62 50002 typ   host'));
    expect(r.kinds()).toEqual(['video-answer', 'video-candidate', 'video-candidate']);
    expect(r.answers()[0].answer).toContain(GOOD);
    // Rebuilt from its fields with single spaces; only the standard fields are passed on.
    expect(r.candidates()).toEqual([
      { candidate: 'candidate:2 1 udp 2130706431 192.168.0.61 50001 typ host', sdpMid: '0', sdpMLineIndex: 0 },
      { candidate: 'candidate:3 1 udp 1 192.168.0.62 50002 typ host' },
    ]);
    ws.say(answerMsg(SDP(GOOD))); // only the first answer counts
    expect(r.answers()).toHaveLength(1);
  });

  it('stops with the device\'s own words on a reported failure, and plainly when the request itself is refused', async () => {
    const a = rig();
    (await a.play()).ws.say({ id: 1, type: 'event', event: { type: 'error', code: 'x', message: 'Camera is asleep' } });
    expect(a.stopped()?.why).toBe('Camera is asleep');
    const b = rig();
    (await b.play()).ws.say({ id: 1, type: 'result', success: false, error: { code: 'unknown_command', message: 'whatever' } });
    expect(b.stopped()?.why).toBeTruthy();
    expect(b.stopped()?.why).not.toMatch(/whatever|unknown_command/); // plain words, not the raw device message
  });

  it('never lets the key reach a page, even when the device writes it with JSON escapes', async () => {
    const plain = rig();
    (await plain.play()).ws.say({ id: 1, type: 'event', event: { type: 'error', message: `token ${KEY} rejected, Bearer ${KEY}` } });
    expect(plain.stopped()!.why).not.toContain(KEY);
    expect(plain.stopped()!.why).toContain(REDACTED);

    const inAnswer = rig();
    const a = await inAnswer.play();
    a.ws.say(answerMsg(SDP(GOOD, `a=ice-ufrag:${KEY}`)));
    a.ws.say(candMsg({ candidate: 'candidate:2 1 udp 1 192.168.0.61 50001 typ host', usernameFragment: KEY }));
    expect(JSON.stringify(inAnswer.events)).not.toContain(KEY);

    // Sent as written: the key only appears once JSON.parse has decoded the escapes.
    const esc = rig();
    (await esc.play()).ws.say(`{"id":1,"type":"event","event":{"type":"error","message":"token ${ESCAPED} rejected"}}`);
    expect(esc.stopped()!.why).not.toContain(KEY);
    expect(esc.stopped()!.why).toContain(REDACTED);

    const escAnswer = rig();
    const e = await escAnswer.play();
    e.ws.say(`{"type":"event","event":{"type":"answer","answer":${JSON.stringify(SDP(GOOD, 'a=ice-ufrag:@@')).replace('@@', ESCAPED)}}}`);
    e.ws.say(`{"type":"event","event":{"type":"candidate","candidate":{"candidate":"candidate:2 1 udp 1 192.168.0.61 50001 typ host","usernameFragment":"${ESCAPED}"}}}`);
    expect(escAnswer.kinds()).toEqual(['video-answer', 'video-candidate']);
    expect(JSON.stringify(escAnswer.events)).not.toContain(KEY);
  });
});

describe('what is let through from the device\'s answer', () => {
  // Addresses the app must never dial, in every spelling a text compare once missed.
  const BAD: Array<[string, string]> = [
    ['a hostname', 'camera.local'], ['loopback', '127.0.0.1'], ['link-local', '169.254.10.10'], ['the cloud metadata address', '169.254.169.254'],
    ['v6 loopback', '::1'], ['v6 link-local', 'fe80::1'], ['v4-mapped metadata', '::ffff:169.254.169.254'], ['v4-mapped metadata in hex', '::ffff:a9fe:a9fe'],
    ['v6 loopback written out', '0:0:0:0:0:0:0:1'], ['v6 loopback with leading zeros', '::0001'], ['v6 loopback with a zero group', '0::1'],
    ['v6 unspecified written out', '0:0:0:0:0:0:0:0'], ['v4-compatible loopback', '::127.0.0.1'], ['v4-mapped loopback written out', '0:0:0:0:0:ffff:127.0.0.1'],
    ['v4-mapped loopback in hex', '0:0:0:0:0:ffff:7f00:1'], ['v4-mapped loopback in capitals', '::FFFF:7F00:1'], ['v4-compatible metadata in hex', '::a9fe:a9fe'],
    ['AWS v6 metadata with a leading zero', 'fd00:0ec2::254'], ['AWS v6 metadata in capitals', 'FD00:EC2:0:0:0:0:0:254'], ['v6 link-local with a zone', 'fe80::1%eth0'],
    ['v6 link-local, upper end', 'febf::1'], ['v4-mapped link-local expanded', '0:0:0:0:0:ffff:a9fe:1'], ['Alibaba metadata address', '100.100.100.200'],
    ['a multicast address', '224.0.0.251'], ['v6 multicast', 'ff02::fb'], ['the broadcast address', '255.255.255.255'], ['a NAT64 form of loopback', '64:ff9b::7f00:1'],
  ];
  const line = (addr: string) => `a=candidate:1 1 udp 1 ${addr} 50000 typ host`;

  it.each(BAD)('drops %s from the answer and from a trickled candidate, keeping the good one', async (_n, addr) => {
    const r = rig();
    const { ws } = await r.play();
    ws.say(answerMsg(SDP(line(addr), GOOD)));
    expect(r.answers()[0].answer).toContain(GOOD);
    expect(r.answers()[0].answer).not.toContain(line(addr));
    ws.say(candMsg(line(addr).replace('a=', '')));
    ws.say(candMsg({ candidate: line(addr).replace('a=', '') }));
    expect(r.candidates()).toEqual([]);
  });

  it('drops malformed, upper-case-typed and multi-line candidates and keeps home-network look-alikes', async () => {
    const r = rig();
    const { ws } = await r.play();
    const fine = [line('192.168.0.60'), 'a=candidate:2 1 udp 1 fd12:3456::9 50000 typ host', 'a=candidate:3 1 udp 1 ::ffff:c0a8:3c 50000 typ host', 'a=candidate:4 1 udp 1 100.100.100.201 50000 typ host', 'a=candidate:5 1 udp 1 2001:db8::1 50000 typ host'];
    const bad = ['a=candidate:bad', 'A=CANDIDATE:1 1 udp 1 169.254.169.254 50000 TYP host'];
    ws.say(answerMsg(SDP(...bad, ...fine)));
    for (const l of fine) expect(r.answers()[0].answer).toContain(l);
    for (const l of bad) expect(r.answers()[0].answer).not.toContain(l);
    // A line break or control character hides a second, unchecked line: the whole candidate goes.
    for (const text of ['candidate:1 1 udp 1 192.168.1.2 5 typ host\r\na=candidate:2 1 udp 1 127.0.0.1 5 typ host', 'candidate:1 1 udp 1 192.168.1.2 5 typ host\na=candidate:2 1 udp 1 127.0.0.1 5 typ host', 'candidate:1 1 udp 1 192.168.1.2 5 typ host\u0000']) {
      ws.say(candMsg(text)); ws.say(candMsg({ candidate: text }));
    }
    expect(r.candidates()).toEqual([]);
  });

  it('rewrites a c= line that breaks the rule and drops a bad rtcp line, whatever its spelling, leaving a valid answer', async () => {
    const r = rig();
    const { ws } = await r.play();
    ws.say(answerMsg(['v=0', 'c=IN IP4 127.0.0.1', 'm=video 9 RTP/AVP 96', 'c=IN IP4 camera.local', 'a=rtcp:9 IN IP4 169.254.169.254', 'c=IN IP4 192.168.0.60', GOOD, 'a=remote-candidates:1 127.0.0.1 9'].join('\r\n')));
    expect(r.answers()[0].answer.split('\r\n')).toEqual(['v=0', 'c=IN IP4 0.0.0.0', 'm=video 9 RTP/AVP 96', 'c=IN IP4 0.0.0.0', 'c=IN IP4 192.168.0.60', GOOD]);
    for (const c of ['c=IN  IP4 127.0.0.1', 'c=in ip4 127.0.0.1', 'c=IN\tIP4\t169.254.169.254', 'c=IN IP4 127.0.0.1 ', 'c=IN IP4 127.0.0.1 extra', 'c=IN IP6 0:0:0:0:0:0:0:1']) {
      const q = rig();
      const p = await q.play();
      p.ws.say(answerMsg(['v=0', c, GOOD].join('\r\n')));
      const out = q.answers()[0].answer;
      expect(out).not.toMatch(/127\.0\.0\.1|169\.254|0:0:0:0:0:0:0:1/);
      expect(out.split('\r\n')[1]).toMatch(/^c=IN IP[46] (0\.0\.0\.0|::)$/);
    }
    const t = rig();
    const rt = await t.play();
    rt.ws.say(answerMsg(['v=0', 'a=rtcp:9 IN  IP4 127.0.0.1', 'a=rtcp:9 in ip4 169.254.169.254', 'a=rtcp:9 whatever 127.0.0.1', GOOD].join('\r\n')));
    expect(t.answers()[0].answer).not.toMatch(/rtcp|127\.0\.0\.1|169\.254/);
    // A bare carriage return is a line break: text after it is checked as its own line.
    const cr = rig();
    (await cr.play()).ws.say(answerMsg(`v=0\rc=IN IP4 127.0.0.1\r\n${GOOD}`));
    expect(cr.answers()[0].answer).not.toContain('127.0.0.1');
    // Exactly-right lines pass untouched.
    const ok = rig();
    const keep = ['v=0', 'c=IN IP4 192.168.0.60', 'a=rtcp:9', 'a=rtcp:9 IN IP4 192.168.0.60', 'a=rtcp-mux', GOOD];
    (await ok.play()).ws.say(answerMsg(keep.join('\r\n')));
    expect(ok.answers()[0].answer.split('\r\n')).toEqual(keep);
  });

  it('holds an answer with no usable address for 10 s: refused if nothing usable arrives, released when a candidate does', async () => {
    vi.useFakeTimers();
    const none = rig();
    const a = await none.play();
    a.ws.say(answerMsg(SDP(line('127.0.0.1'))));
    a.ws.say(candMsg('candidate:2 1 udp 1 169.254.169.254 50000 typ host'));
    expect(none.answers()).toEqual([]);
    await vi.advanceTimersByTimeAsync(VIDEO_LIMITS.candidateWaitMs + 1);
    expect(none.answers()).toEqual([]);
    expect(none.stopped()?.why).toBeTruthy();
    expect(none.videos.count).toBe(0);

    const some = rig();
    const b = await some.play();
    b.ws.say(answerMsg(SDP(line('127.0.0.1'))));
    await vi.advanceTimersByTimeAsync(5_000);
    b.ws.say(candMsg('candidate:2 1 udp 1 192.168.0.63 50000 typ host'));
    expect(some.kinds()).toEqual(['video-answer', 'video-candidate']);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(some.videos.count).toBe(1); // the wait timer was cancelled
  });
});

describe('limits, ownership and when a video must end', () => {
  const stopOf = (r: Rig, id: string, key = 'window:1', over: Record<string, unknown> = {}) => r.videos.stop(key, { ...call, ...over, video: id });

  it('allows 4 per page and 6 per app, counting a start still waiting for its checks, and takes a rate-gate slot per start', async () => {
    const r = rig();
    for (let i = 0; i < 4; i++) expect((await r.videos.start(r.owner(), req())).ok).toBe(true);
    expect(await r.videos.start(r.owner(), req())).toMatchObject({ ok: false, message: expect.stringContaining('at most 4') });
    for (let i = 0; i < 2; i++) expect((await r.videos.start(r.owner(), req({ page: 'personal:two' }))).ok).toBe(true);
    expect(await r.videos.start(r.owner(), req({ page: 'personal:three' }))).toMatchObject({ ok: false, message: expect.stringContaining('at most 6') });
    expect(r.videos.count).toBe(6);

    // WHY counted on records that exist at once: two quick starts cannot both pass.
    const waiting: Array<() => void> = [];
    const q = rig(() => new Promise((res) => { waiting.push(() => res(okAccess(device({}, {})))); }));
    const first = [0, 1, 2, 3].map(() => q.videos.start(q.owner(), req()));
    expect(await q.videos.start(q.owner(), req())).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(waiting).toHaveLength(4));
    waiting.forEach((w) => w());
    await Promise.all(first);

    const gate = { acquire: vi.fn(async () => true), release: vi.fn() };
    const g = new PageLiveVideos({ access: async () => okAccess(device({}, {})), gate, connect: fakeConnect().connect });
    await g.start({ key: 'window:1', push: () => 'sent' }, req());
    expect(gate.acquire).toHaveBeenCalledWith('personal:home');
    expect(gate.release).toHaveBeenCalledWith('personal:home');
    const denied = new PageLiveVideos({ access: async () => okAccess(device({}, {})), gate: { acquire: async () => false, release: vi.fn() }, connect: fakeConnect().connect });
    expect((await denied.start({ key: 'window:1', push: () => 'sent' }, req())).ok).toBe(false);
    expect(denied.count).toBe(0);
  });

  it('answers stop and ping only for the window and frame that started the video, and says nothing back when the page stops it', async () => {
    const r = rig();
    const { id } = await r.play();
    expect(r.videos.ping('window:2', { ...call, video: id }).ok).toBe(false);
    expect(stopOf(r, id, 'window:2').ok).toBe(false);
    expect(stopOf(r, id, 'window:1', { frame: 'other' }).ok).toBe(false);
    expect(stopOf(r, 'lv_nope').ok).toBe(false);
    expect(r.videos.ping('window:1', { ...call, video: id }).ok).toBe(true);
    expect(r.videos.count).toBe(1);
    expect(stopOf(r, id).ok).toBe(true);
    expect(r.videos.count).toBe(0);
    expect(r.wss[0].terminated).toBe(true);
    expect(r.stopped()).toBeUndefined();
  });

  it('stops a video nobody pinged for 60 s, and one at 5 minutes even if pinged', async () => {
    vi.useFakeTimers();
    const r = rig();
    const { id } = await r.play();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(r.videos.ping('window:1', { ...call, video: id }).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(r.videos.count).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.stopped()?.why).toBeTruthy();
    expect(r.videos.count).toBe(0);
    expect(r.wss[0].terminated).toBe(true);

    const m = rig();
    const k = await m.play();
    for (let t = 0; t < 4 * 60_000 + 30_000; t += 20_000) { await vi.advanceTimersByTimeAsync(20_000); m.videos.ping('window:1', { ...call, video: k.id }); }
    expect(m.videos.count).toBe(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(m.stopped()?.why).toBeTruthy();
    expect(m.videos.count).toBe(0);
    expect(m.wss[0].terminated).toBe(true);
  });

  it('closeFor stops a page\'s videos (one connection, or all) and closeOwner a window\'s', async () => {
    const r = rig();
    await r.play();
    await r.play({ page: 'personal:two' });
    r.videos.closeFor('personal:home', 'other-connection');
    expect(r.videos.count).toBe(2);
    r.videos.closeFor('personal:home', 'ha', 'key deleted');
    expect(r.videos.count).toBe(1);
    expect(r.stopped()?.why).toBe('key deleted');
    expect(r.wss[0].terminated).toBe(true);
    await r.play({ page: 'personal:home' }, r.owner('client:A'));
    r.videos.closeOwner('client:A');
    expect(r.videos.count).toBe(1);
    r.videos.closeFor('personal:two');
    expect(r.videos.count).toBe(0);
  });

  it('stops when the device closes or errors, and when its owner is gone or too slow, telling the card', async () => {
    const closed = rig();
    (await closed.play()).ws.emit('close');
    expect(closed.stopped()?.why).toBeTruthy();
    expect(closed.videos.count).toBe(0);

    const errored = rig();
    (await errored.play()).ws.emit('error', new Error(`boom ${KEY}`));
    expect(errored.stopped()?.why).not.toContain(KEY);

    const slow = rig();
    const c = await slow.play({}, slow.owner('client:B', () => 'backed-up'));
    c.ws.say(answerMsg(SDP(GOOD)));
    expect(slow.videos.count).toBe(0);
    expect(c.ws.terminated).toBe(true);
    // The card is told, or it would keep showing a frozen picture as if it were playing.
    expect(slow.events.at(-1)).toMatchObject({ kind: 'video-stopped' });

    const gone = rig();
    const g = await gone.play({}, gone.owner('window:1', () => 'gone'));
    g.ws.say(answerMsg(SDP(GOOD)));
    expect(gone.videos.count).toBe(0);
    expect(g.ws.terminated).toBe(true);
  });
});

describe('with a real Home Assistant stand-in', () => {
  it('plays the whole exchange: login, offer, filtered answer, candidate; closes the wire on stop', async () => {
    const dev = await startDevice((ws) => {
      ws.send(JSON.stringify({ type: 'auth_required' }));
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'auth') ws.send(JSON.stringify({ type: m.access_token === KEY ? 'auth_ok' : 'auth_invalid' }));
        if (m.type === 'camera/webrtc/offer') {
          ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result: null }));
          ws.send(JSON.stringify({ id: m.id, type: 'event', event: { type: 'session', session_id: 's1' } }));
          ws.send(JSON.stringify({ id: m.id, type: 'event', event: { type: 'answer', answer: SDP(GOOD, 'a=candidate:9 1 udp 1 127.0.0.1 1 typ host') } }));
          ws.send(JSON.stringify({ id: m.id, type: 'event', event: { type: 'candidate', candidate: { candidate: 'candidate:7 1 udp 1 192.168.0.65 4000 typ host', sdpMid: '0' } } }));
        }
      });
    });
    try {
      const events: PageSocketEvent[] = [];
      const videos = new PageLiveVideos({ access: async () => okAccess(device({}, {})), gate: new PageRateGate(), connect: dev.connect });
      const res = await videos.start({ key: 'window:1', push: (e) => { events.push(e); return 'sent'; } }, req());
      if (!res.ok) throw new Error(res.message);
      await vi.waitFor(() => expect(events.some((e) => e.kind === 'video-candidate')).toBe(true));
      expect(dev.received.map((t) => JSON.parse(t).type)).toEqual(['auth', 'camera/webrtc/offer']);
      expect(JSON.parse(dev.received[1])).toMatchObject({ entity_id: 'camera.living_room', offer: OFFER });
      const answer = events.find((e) => e.kind === 'video-answer') as { answer: string };
      expect(answer.answer).toContain('192.168.0.60');
      expect(answer.answer).not.toContain('127.0.0.1 1 typ');
      // The wire stays open for the video's life, then closes when the page stops it.
      expect(videos.count).toBe(1);
      const closed = new Promise<void>((resolve) => dev.server.clients.forEach((c) => c.once('close', () => resolve())));
      expect(videos.stop('window:1', { ...call, video: res.video }).ok).toBe(true);
      await closed;
      expect(videos.count).toBe(0);
    } finally { await dev.close(); }
  });
});
