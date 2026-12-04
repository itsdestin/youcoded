// The chat a window shows for a chat that runs on ANOTHER device must look exactly like the same chat run locally: the proxy's open answer plus the pushes since it, applied by the
// ordinary fill and reducers, give the same transcript as a local session's own open (mesh-remote-chats.ts, state/session-fill.ts). Also pins the watch-state data store and the one
// capabilities function a later screen will call.
import { beforeEach, describe, expect, it } from 'vitest';
import { RemoteChats } from '../src/main/mesh-remote-chats';
import { AudienceFills } from '../src/main/audience-fill';
import { SessionRecords } from '../src/main/session-record';
import { openSession, type OpenReply, type Push } from '../src/main/session-open';
import { parseTranscriptLine } from '../src/main/transcript-watcher';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { applyOpenReply, type OpenOk } from '../src/renderer/state/session-fill';
import { applyWatchState, chatCapabilities, getWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { WATCHER_LIMITS } from '../src/shared/watch-limits';
import { playInto } from './helpers/fill-harness';
import { newState, screenOf, SID } from './helpers/fill-scenarios';

const line = (role: 'user' | 'assistant', text: string, n: number): string => role === 'user'
  ? JSON.stringify({ type: 'user', uuid: `u${n}`, promptId: `p${n}`, timestamp: new Date(1_700_000_000_000 + n).toISOString(), message: { role: 'user', content: text } })
  : JSON.stringify({ type: 'assistant', uuid: `a${n}`, timestamp: new Date(1_700_000_000_000 + n).toISOString(), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const eventsOf = (l: string) => parseTranscriptLine(l, SID);

async function snapshot(records: SessionRecords): Promise<OpenReply> {
  return openSession({ records, knows: () => true, native: () => null, page: async () => ({ events: [], cursor: null, hasMore: false }) }, { sessionId: SID, fresh: true });
}
function fillBlank(reply: OpenReply, extra: Push[] = []) {
  const st = { value: newState() };
  applyOpenReply({ dispatch: (a) => { st.value = chatReducer(st.value, a); }, flush: () => {}, play: (p) => playInto(st, p) }, SID, reply as OpenOk, { acceptPage: true });
  playInto(st, extra);
  return screenOf(st.value)!.timeline;
}

/** A proxy that only does what RemoteChats needs: it is told the fill and the pushes by the test. */
function fakeProxy() {
  let l: { onOpen?(r: OpenReply): void; onPush?(p: Push): void; onState?(s: string): void } = {};
  const proxy = { hostDevice: 'ab', version: 'cd', state: 'connecting', subscribe: (x: typeof l) => { l = x; return () => { l = {}; }; }, close: () => undefined, ask: () => undefined, hostSessionId: SID };
  return { proxy: proxy as never, fill: (r: OpenReply) => { proxy.state = 'live'; l.onOpen?.(r); }, push: (p: Push) => l.onPush?.(p) };
}

describe('a watched chat draws like a local one', () => {
  it('the proxy path (fill from the host + pushes since, through RemoteChats.open) gives the same transcript as a local open', async () => {
    const hostRecords = new SessionRecords(); hostRecords.begin(SID);
    const lines = [line('user', 'hello', 1), line('assistant', 'hi there', 2), line('user', 'and more?', 3), line('assistant', 'yes, more', 4)];
    for (const l of lines.slice(0, 2)) for (const e of eventsOf(l)) hostRecords.note(SID, 'transcript:event', e);
    const first = JSON.parse(JSON.stringify({ ...(await snapshot(hostRecords) as object), hostSessionId: SID })) as OpenReply;   // as it crosses the link: plain JSON
    // the host goes on: two more events, which reach the watcher as pushes
    const live: Push[] = [];
    for (const l of lines.slice(2)) for (const e of eventsOf(l)) { hostRecords.note(SID, 'transcript:event', e); live.push({ type: 'transcript:event', payload: JSON.parse(JSON.stringify(e)) }); }

    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 1 });
    const fp = fakeProxy();
    const shown = rc.show(fp.proxy, { windowId: 1 });
    fp.fill(first);
    expect(await shown).toMatchObject({ ok: true, sessionId: SID });
    for (const p of live) fp.push(p);
    const viaProxy = fillBlank(rc.open(SID, 1));
    const local = fillBlank(await snapshot(hostRecords));
    expect(viaProxy).toEqual(local);
    expect(viaProxy.length).toBeGreaterThanOrEqual(4);
  });
});

describe('watch state data and capabilities', () => {
  beforeEach(() => resetWatchStates());
  const caps = { assistantBrowser: true } as never; const own = { office: true, imagePaste: true, fileDrop: true };
  it('a local chat has no watch state and keeps every capability', () => {
    expect(getWatchState('x')).toBeUndefined();
    expect(chatCapabilities('x', caps, own)).toMatchObject({ assistantBrowser: true, office: true, imagePaste: true, fileDrop: true, typeHere: true });
  });
  it('a watched chat loses exactly the listed limits; typing needs a live host that has not said no', () => {
    applyWatchState({ sessionId: 'x', hostDevice: 'ab', version: 'cd', state: 'live', typingRefused: false });
    const c = chatCapabilities('x', caps, own);
    for (const l of WATCHER_LIMITS) expect(c[l.key]).toBe(false);
    expect(c.typeHere).toBe(true);
    applyWatchState({ sessionId: 'x', hostDevice: 'ab', version: 'cd', state: 'live', typingRefused: true });
    expect(chatCapabilities('x', caps, own).typeHere).toBe(false);
    applyWatchState({ sessionId: 'x', hostDevice: 'ab', version: 'cd', state: 'host-offline', typingRefused: false });
    expect(chatCapabilities('x', caps, own).typeHere).toBe(false);
    applyWatchState({ sessionId: 'x', hostDevice: 'ab', version: 'cd', state: 'closed', typingRefused: false });
    expect(getWatchState('x')).toBeUndefined();
  });
});
