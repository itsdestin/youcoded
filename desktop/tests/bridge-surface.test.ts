// @vitest-environment jsdom
// The page talks to the app through ONE object, window.claude, built twice: by preload.ts for the
// computer's windows and by remote-shim.ts for phones and browsers. This test BUILDS both for real and
// checks the two things a user would feel if they drifted:
//   1. a button that works on the computer and does nothing on the phone (a call one side lacks);
//   2. a call the page can make that nothing answers (a channel with no handler).
// WHY built, not read as text: the old per-feature source scans (the retired ipc-channels test) searched the source for
// channel names, so they passed while a call was wired to the wrong place and broke on any tidy-up.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CHANNEL_TABLE } from '../src/main/ipc/channel-table';
import { IPC } from '../src/shared/backend-contract';
import { PHONE_ONLY_PUSHES, PUSHES_ANOTHER_WAY, PUSHES_NOT_FOR_PHONE } from '../src/shared/phone-pushes';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPreload, paths } from './helpers/bridge-build';

// The phone page's socket, so a test can push an event in exactly as the computer does. WHY the socket and not the
// Android app's host object (setAndroidHostEventSink): that one hands every type straight to the listeners, so it
// hid that the socket's side drops an unlisted message.
let socket: { readyState: number; onopen?: () => void; onmessage?: (e: { data: string }) => void };
let connect: (password: string) => Promise<unknown>;
let preload: ReturnType<typeof buildPreload>;
let shimPaths: string[];
const shimUsed = new Map<string, Set<string>>(); // phone call path -> message types it sent

beforeAll(async () => {
  preload = buildPreload();
  vi.stubGlobal('WebSocket', class { static OPEN = 1; static CONNECTING = 0; readyState = 0; constructor() { socket = this; } send() {} close() {} addEventListener() {} });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  const shim = await import('../src/renderer/remote-shim');
  shim.installShim();
  connect = (password) => shim.connect(password);
  shimPaths = paths((window as any).claude);
  // Try each phone call once and note what it would send. WHY through JSON.stringify: every outgoing message is
  // serialised in one place before it is sent or queued, and nothing is connected here, so this is the one point
  // that sees them all. Fake timers keep the per-request timeouts from outliving the test.
  vi.useFakeTimers();
  const real = JSON.stringify;
  let current = '';
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((v: any, ...rest: any[]) => {
    if (current && v && typeof v === 'object' && typeof v.type === 'string') (shimUsed.get(current) ?? shimUsed.set(current, new Set()).get(current)!).add(v.type);
    return (real as any)(v, ...rest);
  }) as typeof JSON.stringify);
  // Nothing is connected, so the bridge's waiting line fills up and says so on every call; that is expected here.
  const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const p of shimPaths) {
    current = p;
    const fn = p.split('.').reduce((o: any, k) => o?.[k], (window as any).claude);
    try { const r = fn(() => {}, () => {}, () => {}); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* an argument check */ }
  }
  current = '';
  spy.mockRestore();
  quiet.mockRestore();
  vi.clearAllTimers();
  vi.useRealTimers();
});

// Calls only one side has ON PURPOSE. Each needs a reason a user would accept; the list may only shrink
// (the last test fails on an entry that is no longer true).
// WHY these start out unexplained: they are the differences that existed the day this test first built both
// objects. Nothing checked them before. Each is either a real gap on the phone or a call that only makes
// sense with a window; work through them and delete entries, never add one without its reason.
const UNEXAMINED = 'difference found when this test was written; not yet examined';
const COMPUTER_ONLY: Record<string, string> = Object.fromEntries([
  'buddy.captureDesktop', 'buddy.onAttachFile', 'detach.detachLive', 'detach.dragWindowMove', 'dialog.pathForFile',
  'fireRemoteAttentionChanged', 'office.dismissPrompt', 'office.journalDone',
  'office.onJournalRequest', 'office.onUnsavedPrompt', 'office.proceedClose', 'office.setOtherUnsaved',
  'remote.authTailscale', 'remote.installTailscale', 'voice.cancel', 'voice.download', 'voice.micAccess', 'voice.onEvent',
  'voice.sendAudio', 'voice.start', 'voice.status', 'voice.stop',
].map((p) => [p, UNEXAMINED]));
const PHONE_ONLY: Record<string, string> = Object.fromEntries([
  'remote.focus',
].map((p) => [p, UNEXAMINED]));
// Differences made on purpose.
Object.assign(COMPUTER_ONLY, {
  'pages.chooseFolder': 'a page\'s folder is picked in the computer\'s own folder window',
  'pages.setFolder': 'takes the folder that window handed back',
  'voice.cancelDownload': 'voice typing exists only in the Android app, as the other voice calls do',
  'mesh.restoreFromGithub': 'restoring writes this computer\'s own files',
});
PHONE_ONLY['dialog.uploadFile'] = 'a browser file has no path on the computer, so it is uploaded';
// Channels the page may call that are answered outside the channel table (see channel-table-rules.test.ts
// for the same named exceptions on the registering side).
const ANSWERED_ELSEWHERE: Record<string, string> = {
  'remote:rehydrate': 'connection housekeeping: ipc-handlers.ts answers a computer window "not remote" by hand',
};

// Messages the phone sends that are about the connection itself, not a feature.
const PHONE_HOUSEKEEPING: Record<string, string> = {
  'ui:action': 'relayed between screens by the remote server itself; not a feature channel',
};

// Calls that ask the app something on the computer and send nothing on the phone. Most are things a phone has no
// part in (extra windows, the buddy, first-run setup, app updates, zoom); a few may be real gaps. Unexamined; may only shrink.
const PHONE_SILENT: Record<string, string> = Object.fromEntries([
  'attention.getSummary', 'attention.report', 'buddy.dismiss',
  'buddy.dragEnded', 'buddy.getStatus', 'buddy.getViewedSession', 'buddy.helperStatus', 'buddy.hide', 'buddy.installHelper',
  'buddy.mascotHit', 'buddy.moveMascot', 'buddy.openMain', 'buddy.removeHelper', 'buddy.setSession', 'buddy.show',
  'buddy.toggleChat', 'buddy.toggleChatSize', 'detach.claimPending', 'detach.detachStart', 'detach.dragAdopt',
  'detach.dragDropped', 'detach.dragEnded', 'detach.dragStarted', 'detach.dropResolve', 'detach.focusAndSwitch',
  'detach.getDirectory', 'detach.openDetached', 'dialog.saveClipboardImage', 'firstRun.cancelAuth', 'firstRun.connectLocalApp',
  'firstRun.getState', 'firstRun.localDownload', 'firstRun.localSetup', 'firstRun.resumeLocalDownload', 'firstRun.retry',
  'firstRun.skip', 'firstRun.startAuth', 'firstRun.submitApiKey', 'remote.rehydrate', 'session.ackOutput',
  'session.noteSelected', 'session.requestRepaint', 'session.sendOutcomes', 'shell.openPath',
  'shell.pictureAction', 'shell.showItemInFolder', 'update.cancel', 'update.download', 'update.getCachedDownload',
  'update.launch', 'update.restartToUpdate', 'voiceVocabulary.get', 'voiceVocabulary.save', 'zoom.get', 'zoom.reset',
  'zoom.zoomIn', 'zoom.zoomOut',
].map((p) => [p, UNEXAMINED]));
// WHY on purpose (not unexamined): a phone draws with its own graphics chip, so the host's "drawn without the chip" answer
// would be about the wrong screen; the phone answers a fixed "no" and the Reduce visual effects offer never shows there.
PHONE_SILENT['performance.drawing'] = 'the phone answers a fixed "drawing with the chip" instead of asking the host';
Object.assign(PHONE_SILENT, {
  'detach.releaseStuckDrag': 'a phone has one window, so no tab drag can be stuck',
  'dialog.openFile': 'a phone browser opens its own file picker and uploads, or lists the computer\'s files',
  'firstRun.continueWithoutGit': 'first-run setup of the computer; only the phone\'s own app asks',
  'fs.savePastedText': 'the text goes up as an upload, since a phone cannot write the computer\'s paste folder',
  'media.saveRecording': 'sends after turning the sound into text, so nothing goes out at once',
  'native.continueTurn': 'disconnected, it says so and sends nothing',
  'shell.openChangelog': 'opens the link through this screen\'s own shell.openExternal',
  'shell.openExternal': 'a browser opens the link itself, inside the click',
  'tts.ack': 'no speech sound is pushed to a phone, so there is nothing to acknowledge',
});
Object.assign(PHONE_SILENT, {
  'session.noteSendRefused': 'the computer\'s own log; a phone has none there',
  'session.terminalLooked': 'somebody at the computer looked; a visitor\'s screen is not that',
});

const DIFFERENT_CHANNEL: Record<string, string> = {
  'remote.broadcastAction': 'a window asks the app to relay (ui:action:broadcast); a phone sends the relayed message itself (ui:action)',
};
describe('window.claude — the computer and the phone are handed the same calls', () => {
  it('builds both for real (so an empty comparison cannot pass by accident)', () => {
    // Measured when written: 566 computer calls, 545 phone calls, 487 and 400 of them reaching a channel when tried.
    // The floors sit just under, so a trial that quietly stops reaching calls fails here, not nowhere.
    expect(paths(preload.api).length).toBeGreaterThan(540);
    expect(shimPaths.length).toBeGreaterThan(520);
    // Most calls reach a channel when tried; if this drops, the trial calls stopped working and the channel check is hollow.
    expect(preload.used.size).toBeGreaterThan(465);
  });

  it('every call the computer has, the phone has (or it is a named computer-only call)', () => {
    const missing = paths(preload.api).filter((p) => !shimPaths.includes(p) && !p.startsWith('window.') && !(p in COMPUTER_ONLY));
    expect(missing).toEqual([]);
  });

  it('every call the phone has, the computer has (or it is a named phone-only call)', () => {
    const have = paths(preload.api);
    const missing = shimPaths.filter((p) => !have.includes(p) && !p.startsWith('android.') && !(p in PHONE_ONLY));
    expect(missing).toEqual([]);
  });

  it('every channel a computer call uses is a real channel that something answers', () => {
    const contract = new Set<string>(Object.values(IPC));
    const answered = new Set<string>(CHANNEL_TABLE.map((c) => c.name));
    const unknown: string[] = [];
    const unanswered: string[] = [];
    for (const [call, channels] of preload.used) for (const ch of channels) {
      if (!contract.has(ch)) unknown.push(`${call} -> ${ch}`);
      else if (!answered.has(ch) && !(ch in ANSWERED_ELSEWHERE)) unanswered.push(`${call} -> ${ch}`);
    }
    expect(unknown, 'a call uses a channel the contract does not list').toEqual([]);
    expect(unanswered, 'a call uses a channel with no table entry').toEqual([]);
    // Events too: a computer-only one has no phone listener to be compared with. '() =>' marks a per-session name.
    const heard = [...preload.listens.values()].flatMap((s) => [...s]).filter((ch) => !ch.includes('() =>'));
    expect(heard).toContain(IPC.WINDOW_FULLSCREEN_CHANGED);
    expect(heard.filter((ch) => !contract.has(ch)), 'an event uses a channel the contract does not list').toEqual([]);
  });

  it('every message a phone call sends is a real channel', () => {
    expect(shimUsed.size).toBeGreaterThan(380);
    const contract = new Set<string>(Object.values(IPC));
    const unknown: string[] = [];
    for (const [call, types] of shimUsed) for (const t of types) if (!contract.has(t) && !(t in PHONE_HOUSEKEEPING)) unknown.push(`${call} -> ${t}`);
    expect(unknown).toEqual([]);
  });

  it('a call both sides have uses the same channel on both', () => {
    const differ: string[] = [];
    const silent: string[] = [];
    const speaksNow: string[] = [];
    for (const [call, channels] of preload.used) {
      const phone = shimUsed.get(call);
      if (!shimPaths.includes(call)) continue; // a call only the computer has: named above
      // WHY a silent phone call must be named: a real call swapped for a do-nothing one is exactly the
      // "button works on the computer, nothing happens on the phone" break this file exists for.
      if (!phone) { if (!(call in PHONE_SILENT)) silent.push(call); continue; }
      if (call in PHONE_SILENT) speaksNow.push(call);
      const same = phone.size === channels.size && [...channels].every((c) => phone.has(c));
      if (!same && !(call in DIFFERENT_CHANNEL)) differ.push(`${call}: computer ${[...channels]} / phone ${[...phone]}`);
    }
    expect(differ).toEqual([]);
    expect(silent, 'the computer call asks the app something; the phone call sends nothing').toEqual([]);
    expect(speaksNow, 'these now send on the phone: delete them from PHONE_SILENT').toEqual([]);
  });

  // Both directions of the same promise; the differences made on purpose live in shared/phone-pushes.ts.
  it('a message the computer\'s windows take, the phone page takes too (or it is named with a reason)', async () => {
    const connected = connect('pw');
    socket.readyState = 1;
    socket.onopen?.();
    const receive = (message: unknown) => socket.onmessage!({ data: JSON.stringify(message) });
    receive({ type: 'auth:ok', deviceId: 'd', secret: 's', platform: 'desktop' });
    await connected;
    const named = { ...PUSHES_NOT_FOR_PHONE, ...PUSHES_ANOTHER_WAY };
    const deaf: string[] = [];
    const heardNow: string[] = [];
    let checked = 0;
    for (const [call, channels] of preload.listens) {
      const fn = call.split('.').reduce((o: any, k) => o?.[k], (window as any).claude);
      for (const ch of channels) {
        if (ch.includes('() =>')) continue; // a per-session channel built from the trial argument
        const heard = vi.fn();
        if (typeof fn === 'function') { fn(heard); receive({ type: ch, payload: { sessionId: 's', id: 's', oldId: 'a', newId: 'b', payload: {} } }); }
        checked++;
        if (heard.mock.calls.length === 0) { if (!(ch in named)) deaf.push(`${call} <- ${ch}`); }
        else if (ch in named) heardNow.push(ch);
      }
    }
    expect(checked).toBeGreaterThan(65); // 78 when written; a collapse means the trial stopped reaching listeners
    expect(deaf, 'add it to PLAIN_PUSHES in remote-shim.ts, or name it in shared/phone-pushes.ts').toEqual([]);
    expect(heardNow, 'these now reach the phone: delete them from shared/phone-pushes.ts').toEqual([]);
    const listened = new Set([...preload.listens.values()].flatMap((s) => [...s]));
    expect(Object.keys(named).filter((ch) => !listened.has(ch)), 'no computer window listens for these any more').toEqual([]);
  });

  it('a message the phone page takes, a computer window takes too (or it is named with a reason)', () => {
    const shim = readFileSync(join(__dirname, '../src/renderer/remote-shim.ts'), 'utf8');
    const list = /const PLAIN_PUSHES[^\n]*\[([\s\S]*?)\n\]\);/.exec(shim)![1].replace(/\/\/.*$/gm, '');
    const route = shim.slice(shim.indexOf('function routePush('), shim.indexOf('export function connect('));
    const taken = [...list.matchAll(/'([^']+)'/g), ...route.matchAll(/case '([^']+)'/g)].map((m) => m[1]);
    expect(taken.length).toBeGreaterThan(50);
    const listened = new Set([...preload.listens.values()].flatMap((s) => [...s]));
    expect(taken.filter((ch) => !listened.has(ch) && !(ch in PHONE_ONLY_PUSHES))).toEqual([]);
    expect(Object.keys(PHONE_ONLY_PUSHES).filter((ch) => !taken.includes(ch) || listened.has(ch))).toEqual([]);
  });

  it('the exception lists are honest: each entry is still true', () => {
    const have = paths(preload.api);
    expect(Object.keys(COMPUTER_ONLY).filter((p) => !have.includes(p) || shimPaths.includes(p))).toEqual([]);
    expect(Object.keys(PHONE_ONLY).filter((p) => !shimPaths.includes(p) || have.includes(p))).toEqual([]);
    const usedChannels = new Set([...preload.used.values()].flatMap((s) => [...s]));
    const answered = new Set<string>(CHANNEL_TABLE.map((c) => c.name));
    const phoneTypes = new Set([...shimUsed.values()].flatMap((s) => [...s]));
    expect(Object.keys(PHONE_HOUSEKEEPING).filter((t) => !phoneTypes.has(t))).toEqual([]);
    expect(Object.keys(DIFFERENT_CHANNEL).filter((c) => !preload.used.has(c) || !shimUsed.has(c))).toEqual([]);
    expect(Object.keys(ANSWERED_ELSEWHERE).filter((ch) => !usedChannels.has(ch) || answered.has(ch))).toEqual([]);
  });
});
