// @vitest-environment jsdom
// What the phone / browser copy of the app refuses, or handles differently, when it talks to a computer
// (src/renderer/remote-shim.ts): a host failure is a failure, an unbridged feature is announced once, the phone's own
// bridge refuses as "on the phone", and voice typing exists only on that bridge. Needs jsdom (window events).
import { describe, expect, it, vi } from 'vitest';
import { bridgeSource } from './helpers/bridge-source';
import fs from 'node:fs';
import path from 'node:path';
import { isolateGlobals } from './helpers/remote-shim-rig';
import { openPage, type Page } from './helpers/remote-browser-rig';
import { closeJsdomPage } from './helpers/remote-browser-jsdom';
import { REJECT_ON_NOT_OK, responseOutcome, applyResponse, markConnectedForNotices } from '../src/renderer/remote-shim';
import { REMOTE_UNSUPPORTED_EVENT, remoteUnsupportedMessage } from '../src/renderer/remote-unsupported';
import { TABLE_ERROR_FLAG } from '../src/shared/backend-contract';

isolateGlobals();
closeJsdomPage();

// WHY .replace(): sources are checked out with CRLF on Windows; the scans look for LF-anchored shapes.
// Shared request calls live in bridge-methods.ts; bridgeSource reads them as the shim sends them.
const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');
const shimSrc = bridgeSource('shim');
const claude = () => (window as any).claude;
const settle = (p: Promise<unknown>) => p.then((result) => ({ result, error: null as Error | null }), (error: Error) => ({ result: undefined, error }));
const fakeCaller = () => ({ resolve: vi.fn(), reject: vi.fn() });

// Every channel whose host failure must reach the caller as a rejection. Hand-listed on purpose, independent of the
// shim's own list: a failed host action shown to the phone as success would say it worked when nothing happened.
const FAILS_REJECT = [
  'appearance:get-favorite-themes', 'claude-code:install', 'commands:list', 'docComments:unwatch', 'docComments:watch',
  'engine:prereqs', 'engine:run-in-terminal', 'engine:set-config',
  'handoff:begin', 'handoff:cancel', 'handoff:force', 'handoff:retry', 'handoff:saved-copy',
  'handoff:status', 'handoff:wait', 'models:add-vision', 'models:set-settings', 'models:settings',
  'models:add-folder', 'models:remove-folder', 'models:set-download-folder',
  'native:get-auto-check', 'native:get-context-preferences', 'native:get-spend-pause', 'native:get-step-guard', 'native:set-auto-check', 'native:set-context-preferences', 'native:set-spend-pause', 'native:set-step-guard',
  'provider:refresh-catalog', 'remote:devices:rename', 'remote:devices:unpair', 'remote:set-config', 'remote:set-password',
  'session:create', 'theme:list',
];

/** Every channel remote-server can answer `{ ok:false, error }` to — derived from the host's source, so it tracks it. */
function channelsThatCanAnswerNotOk(): Set<string> {
  const server = read('../src/main/remote-server.ts');
  const out = new Set<string>();
  // WHY: grouped switch labels share one refusal body; each must be counted.
  const caseRe = /(?:^\s*case '[^']+':(?:\s*case '[^']+':)* \{)/gm;
  const starts: Array<[string[], number]> = [];
  let m: RegExpExecArray | null;
  while ((m = caseRe.exec(server)) !== null) starts.push([[...m[0].matchAll(/case '([^']+)'/g)].map((l) => l[1]), m.index]);
  starts.forEach(([labels, at], i) => {
    if (server.slice(at, starts[i + 1]?.[1] ?? server.length).includes('{ ok: false, error:')) labels.forEach((c) => out.add(c));
  });
  // WHY: channels that moved into the handler table answer { ok:false, error } for ANY throwing handler (the table's
  // generic failure answer); this lists each by the file and entry that declares it.
  const tableEntries: Array<[string, RegExp, string[]]> = [
    ['../src/main/ipc/session.ts', /IPC\.SESSION_CREATE[\s\S]*?remoteGuard[\s\S]*?ok: false[\s\S]*?remoteOnError[\s\S]*?ok: false/, ['session:create']],
    ['../src/main/ipc/handoff.ts', /phoneFailure = [^\n]*ok: false[\s\S]*remoteOnError: phoneFailure/,
      ['begin', 'status', 'wait', 'retry', 'saved-copy', 'force', 'cancel'].map((a) => `handoff:${a}`)],
    ['../src/main/ipc/doc-comments.ts', /IPC\.DOC_COMMENTS_WATCH/, ['docComments:watch', 'docComments:unwatch']],
    ['../src/main/ipc/appearance.ts', /name: IPC\.THEME_LIST/, ['theme:list']],
    ['../src/main/ipc/appearance.ts', /name: IPC\.APPEARANCE_GET_FAVORITE_THEMES/, ['appearance:get-favorite-themes']],
    ['../src/main/ipc/ui.ts', /name: IPC\.COMMANDS_LIST/, ['commands:list']],
    ['../src/main/ipc/provider.ts', /name: IPC\.PROVIDER_REFRESH_CATALOG[\s\S]*?throw new Error/, ['provider:refresh-catalog']],
  ];
  const native = read('../src/main/ipc/native.ts');
  for (const [c, k] of [['native:get-step-guard', 'NATIVE_GET_STEP_GUARD'], ['native:set-step-guard', 'NATIVE_SET_STEP_GUARD'],
    ['native:get-spend-pause', 'NATIVE_GET_SPEND_PAUSE'], ['native:set-spend-pause', 'NATIVE_SET_SPEND_PAUSE'],
    ['native:get-auto-check', 'NATIVE_GET_AUTO_CHECK'], ['native:set-auto-check', 'NATIVE_SET_AUTO_CHECK'],
    ['native:get-context-preferences', 'NATIVE_GET_CONTEXT_PREFERENCES'], ['native:set-context-preferences', 'NATIVE_SET_CONTEXT_PREFERENCES']])
    if (native.includes(`IPC.${k}`)) out.add(c);
  for (const [file, re, channels] of tableEntries) if (re.test(read(file))) channels.forEach((c) => out.add(c));
  const engine = read('../src/main/ipc/engine.ts') + read('../src/main/ipc/models.ts') + read('../src/main/ipc/claude-code.ts');
  for (const [c, k] of [['claude-code:install', 'CLAUDE_CODE_INSTALL'], ['engine:run-in-terminal', 'ENGINE_RUN_IN_TERMINAL'], ['engine:set-config', 'ENGINE_SET_CONFIG'],
    ['engine:prereqs', 'ENGINE_PREREQS'], ['models:settings', 'MODELS_SETTINGS'], ['models:set-settings', 'MODELS_SET_SETTINGS'], ['models:add-vision', 'MODELS_ADD_VISION'], ['models:undo-last-change', 'MODELS_UNDO_LAST_CHANGE'], ['models:speed-test', 'MODELS_SPEED_TEST'],
    ['models:add-folder', 'MODELS_ADD_FOLDER'], ['models:remove-folder', 'MODELS_REMOVE_FOLDER'], ['models:set-download-folder', 'MODELS_SET_DOWNLOAD_FOLDER']])
    if (engine.includes(`name: IPC.${k},`)) out.add(c);
  // The four host-administration refusals carry `refusal: hostAdminRefusal` ({ ok:false, error }).
  const admin = read('../src/main/ipc/remote-admin.ts');
  for (const [c, k] of [['remote:set-password', 'REMOTE_SET_PASSWORD'], ['remote:set-config', 'REMOTE_SET_CONFIG'], ['remote:devices:rename', 'REMOTE_DEVICES_RENAME'], ['remote:devices:unpair', 'REMOTE_DEVICES_UNPAIR']])
    if (new RegExp(`name: IPC\\.${k}, kind: 'handle', remoteAllowed: false, refusal: hostAdminRefusal`).test(admin)) out.add(c);
  return out;
}

describe('a host failure reaches the screen as a failure, not as a value that looks like success', () => {
  it('rejects every listed channel, keeps real answers and data-style { ok:false } as values, and rejects any table error', () => {
    for (const channel of FAILS_REJECT) {
      const c = fakeCaller();
      applyResponse(c, channel, { ok: false, error: 'host said no' });
      expect(c.resolve, channel).not.toHaveBeenCalled();
      expect(c.reject, channel).toHaveBeenCalledTimes(1);
    }
    // The host's own reason is what the caller (and so the dialog's error line) gets.
    const refused = fakeCaller();
    applyResponse(refused, 'models:set-settings', { ok: false, error: 'Context length too small.' });
    expect(refused.reject.mock.calls[0][0].message).toBe('Context length too small.');

    // A real answer is a value; a channel that MEANS { ok:false } as data keeps its answer (why the list exists).
    const settings = { contextLength: 8_192, keepLoaded: true };
    const ok = fakeCaller(); applyResponse(ok, 'models:settings', settings);
    expect(ok.reject).not.toHaveBeenCalled(); expect(ok.resolve).toHaveBeenCalledWith(settings);
    const data = fakeCaller(); applyResponse(data, 'sync:force', { ok: false, error: 'nope' });
    expect(data.reject).not.toHaveBeenCalled(); expect(data.resolve).toHaveBeenCalledWith({ ok: false, error: 'nope' });

    // The table's error flag rejects ANY channel; "unsupported" still wins over it; without the flag it is data.
    const tableError = { ok: false, error: 'disk trouble', [TABLE_ERROR_FLAG]: true };
    expect(REJECT_ON_NOT_OK.has('defaults:set')).toBe(false);
    expect(responseOutcome('defaults:set', tableError)).toBe('failure');
    expect(responseOutcome('sync:force', tableError)).toBe('failure');
    expect(responseOutcome('defaults:set', { ok: false, error: 'x' })).toBe('value');
    expect(responseOutcome('defaults:set', { ...tableError, unsupported: true })).toBe('unsupported');
    const flagged = fakeCaller(); applyResponse(flagged, 'defaults:set', tableError);
    expect(flagged.reject).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk trouble' }));
    expect(flagged.resolve).not.toHaveBeenCalled();

    // Starting a session: a startup error rejects, but "another device holds it" is retryable data.
    const start = fakeCaller(); applyResponse(start, 'session:create', { ok: false, error: 'Saved data could not be read.' });
    expect(start.reject).toHaveBeenCalledTimes(1);
    expect(responseOutcome('session:create', { status: 'lease-denied', device: 'Laptop' })).toBe('value');

    // A direct-control channel the host does not bridge is branded as definitely not delivered.
    const control = fakeCaller(); applyResponse(control, 'session:claude-control', { unsupported: true });
    expect(control.resolve).not.toHaveBeenCalled();
    expect(control.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'REMOTE_UNSUPPORTED', channel: 'session:claude-control' }));
  });

  it('the list agrees with the host and the shim: every entry can really fail, is really asked for, and only applyResponse settles', () => {
    const canFail = channelsThatCanAnswerNotOk();
    // The scan finds real channels (an empty scan would make the subset check pass vacuously) and not a plain read.
    expect(canFail.has('models:set-settings')).toBe(true);
    expect(canFail.has('engine:set-config')).toBe(true);
    expect(canFail.has('platform:get')).toBe(false);
    expect([...REJECT_ON_NOT_OK].filter((ch) => !canFail.has(ch))).toEqual([]);
    // A push channel has no caller to reject, so an entry for one would never fire.
    expect([...REJECT_ON_NOT_OK].filter((ch) => !shimSrc.includes(`invoke('${ch}'`))).toEqual([]);

    // Settling a caller behind applyResponse's back (`entry.resolve(payload); return;`) would keep every behaviour
    // check green while the bug ran: only the connection-drop paths may settle outside it.
    const body = shimSrc.slice(shimSrc.indexOf('export function applyResponse'));
    const inApply = body.slice(0, body.indexOf('\n}\n'));
    const settleLines = (text: string) => text.split('\n').filter((l) => /entry\.(resolve|reject)\(/.test(l));
    const outside = settleLines(shimSrc).filter((l) => !inApply.includes(l));
    expect(settleLines(inApply)).toHaveLength(3);
    expect(outside).toHaveLength(3);
    expect(outside.every((l) => l.includes('Server switched') || l.includes('Lost the connection before the computer answered.'))).toBe(true);
  });
});

describe('a feature the computer does not bridge is announced once, after the first quiet seconds', () => {
  async function connected() {
    const page = await openPage({ globals: {}, fake: ['Date'] });
    const ws = await page.signIn({ platform: 'browser' }, false);
    const notices: any[] = [];
    window.addEventListener(REMOTE_UNSUPPORTED_EVENT, (e) => notices.push((e as CustomEvent).detail));
    return { page, ws, notices };
  }
  /** A call the host answers with its "unsupported" response. */
  async function callUnsupported(ws: Page['latest'] extends () => infer S ? S : never, fn: () => Promise<any>) {
    const p = fn();
    const msg = ws.frames().at(-1);
    ws.receive({ type: `${msg.type}:response`, id: msg.id, payload: { ok: false, error: `nope (${msg.type})`, unsupported: true } });
    return { ...(await settle(p)), channel: msg.type as string };
  }

  it('stays silent through the app\'s own mount fetches, then names the feature (not the channel) once however often it is asked', async () => {
    const { ws, notices } = await connected();
    // Inside the first seconds of a connection the app's own fetches ask for everything; announcing them greeted a new
    // phone with a list of what does not work.
    await callUnsupported(ws, () => claude().social.listFriends());
    expect(notices).toHaveLength(0);

    vi.setSystemTime(Date.now() + 10_000);
    // A panel polled every second must not put a toast on screen permanently.
    for (let i = 0; i < 5; i++) await callUnsupported(ws, () => claude().artifacts.get('p', 'a'));
    expect(notices).toHaveLength(1);
    expect(notices[0].feature).not.toContain('artifacts:');
    // A different feature is announced on its own, under a different name.
    await callUnsupported(ws, () => claude().theme.marketplace.list());
    expect(notices).toHaveLength(2);
    expect(notices[1].feature).not.toBe(notices[0].feature);
  });

  it('rejects, so a caller\'s .catch(() => []) fallback still iterates; a normal answer announces nothing', async () => {
    const { ws, notices } = await connected();
    vi.setSystemTime(Date.now() + 10_000);
    // Resolving {ok:false,unsupported:true} used to hand callers the wrong shape; on a phone that blanked the screen.
    const rejected = await callUnsupported(ws, () => claude().social.listFriends());
    expect(rejected.result).toBeUndefined();
    expect(rejected.error).toBeInstanceOf(Error);
    expect(rejected.error!.message).toContain('social:list-friends');

    const p = claude().theme.marketplace.list().catch(() => []);
    const msg = ws.frames().at(-1);
    ws.receive({ type: `${msg.type}:response`, id: msg.id, payload: { ok: false, error: 'nope', unsupported: true } });
    const themes = await p;
    expect(Array.isArray(themes)).toBe(true);
    expect(() => { for (const _t of themes) { /* iterate */ } }).not.toThrow();

    const before = notices.length;
    const q = claude().skills.list();
    const ask = ws.frames().at(-1);
    ws.receive({ type: `${ask.type}:response`, id: ask.id, payload: [] });
    await q;
    expect(notices).toHaveLength(before);
  });

  it('applyResponse rejects with the channel and announces by feature; Office is refused without a notice (its pane says it)', async () => {
    const { notices } = await connected();
    markConnectedForNotices();
    vi.setSystemTime(Date.now() + 10_000);
    const settings = fakeCaller();
    applyResponse(settings, 'models:settings', { ok: false, unsupported: true });
    expect(settings.resolve).not.toHaveBeenCalled();
    expect(settings.reject.mock.calls[0][0].message).toBe('remote-unsupported: models:settings');
    expect(notices).toHaveLength(1);
    expect(notices[0].feature).not.toContain('models:settings');

    const office = fakeCaller();
    applyResponse(office, 'office:open', { ok: false, unsupported: true });
    expect(office.reject.mock.calls[0][0].message).toBe('remote-unsupported: office:open');
    expect(notices).toHaveLength(1);
  });
});

describe('on the Android app\'s own bridge', () => {
  async function onPhone() {
    const page = await openPage({ protocol: 'file:', host: 'localhost:5173', fake: ['Date'] });
    const ws = await page.signIn({ platform: 'android' });
    const notices: any[] = [];
    window.addEventListener(REMOTE_UNSUPPORTED_EVENT, (e) => notices.push((e as CustomEvent).detail));
    return { page, ws, notices };
  }

  it('asks the computer for paired devices; a refusal from the phone is announced once and rejects', async () => {
    const { ws, notices } = await onPhone();
    // WHY: if the phone stopped asking (or dropped the answer) the Remote access screen would claim nothing is paired.
    const list = claude().remote.devices.list();
    const asked = ws.frames().at(-1);
    expect(asked.type).toBe('remote:devices:list');
    const devices = [{ deviceId: 'd1', name: 'My phone' }];
    ws.receive({ type: 'remote:devices:list:response', id: asked.id, payload: { devices } });
    expect(await list).toEqual(devices);

    // Past the quiet seconds: this is a tap the person made, answered the way the phone's backend answers.
    vi.setSystemTime(Date.now() + 10_000);
    const p = claude().syncSpaces.enable(true);
    const msg = ws.frames().at(-1);
    expect(msg.type).toBe('syncspaces:enable');
    expect(msg.payload).toEqual({ enabled: true });
    ws.receive({ type: 'syncspaces:enable:response', id: msg.id, payload: { ok: false, unsupported: true, error: 'not-implemented-on-mobile' } });
    expect((await settle(p)).error?.message).toBe('remote-unsupported: syncspaces:enable');
    expect(notices).toHaveLength(1);
    // WHY: "via remote access" read at someone using no remote access is a lie about their setup, so the phone's notice
    // must differ from the one a remote desktop gets.
    expect(notices[0].message).not.toBe(remoteUnsupportedMessage('syncspaces:enable', 'remote'));
  });

  it.each([['file:', 'android', 'the phone\'s own backend'], ['http:', 'desktop', 'a desktop over remote access']])(
    'sends transcript:page and syncspaces:status on a %s page (%s): %s', async (protocol, platform) => {
      // WHY: the phone's bridge is now the desktop backend itself, so nothing is refused quietly any more.
      const page = await openPage({ protocol, host: 'localhost:5173' });
      const ws = await page.signIn({ platform });
      void claude().syncSpaces.status().catch(() => {});
      void claude().detach.requestTranscriptPage({ sessionId: 's1' }).catch(() => {});
      expect(ws.types()).toEqual(expect.arrayContaining(['syncspaces:status', 'transcript:page']));
    });
});

describe('the assistant\'s Browser with the connection down', () => {
  it('a button says so at once and is not replayed later', async () => {
    const page = await openPage({ protocol: 'http:', host: 'localhost:5173' });
    const ws = await page.signIn({ platform: 'desktop' });
    const sent = ws.sent.length;
    ws.readyState = 3;
    await expect(claude().browser.open('s', { nav: 'back' })).rejects.toThrow(/connection is unavailable/);
    expect(ws.sent).toHaveLength(sent);
  });
});

describe('voice typing exists only on the Android app\'s own bridge', () => {
  it('the Android page gets the whole voice shape (minus the phone-only members); a plain browser tab gets none', async () => {
    await openPage({ protocol: 'file:', host: 'localhost:5173' });
    for (const m of ['status', 'download', 'start', 'stop', 'cancel', 'onEvent']) expect(typeof claude().voice[m], `voice.${m}`).toBe('function');
    // Absent ON PURPOSE (.claude/rules/ipc-bridge.md): the composer tests for them before opening a microphone itself.
    expect(claude().voice.sendAudio).toBeUndefined();
    expect(claude().voice.micAccess).toBeUndefined();

    await openPage({ protocol: 'http:', host: 'localhost:5173' });
    // The mic button is drawn from `!!window.claude.voice`. The shim did install, so undefined means "gated out".
    expect(claude().voice).toBeUndefined();
    expect(claude().session).toBeDefined();
  });

  it('after pairing to a desktop mid-session the phone\'s own engine still listens, and the computer is sent nothing', async () => {
    // WHY: pairing does not rebuild window.claude, so the composer keeps the object it captured at mount.
    const page = await openPage({ protocol: 'file:', host: 'localhost:5173' });
    const voice = claude().voice;
    const pairing = page.shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
    await vi.waitFor(() => expect(page.Sock.instances).toHaveLength(1));
    const ws = page.latest();
    ws.open();
    ws.receive({ type: 'auth:ok', token: 'tok', platform: 'desktop' });
    await pairing;
    expect(claude().voice).toBe(voice);
    const sent = ws.sent.length;
    const calls: string[] = [];
    (window as any).YouCodedHost = { invoke: (_id: string, type: string) => { calls.push(type); } };
    try {
      void voice.status(); void voice.start(); void voice.stop(); void voice.cancel();
      expect(calls).toEqual(['voice:status', 'voice:start', 'voice:stop', 'voice:cancel']);
    } finally { delete (window as any).YouCodedHost; }

    // The words come from the phone; the computer cannot put any in the message box.
    const seen: unknown[] = [];
    const off = voice.onEvent((e: unknown) => seen.push(e));
    ws.receive({ type: 'voice:event', payload: { type: 'final', text: 'hello' } });
    expect(seen).toEqual([]);
    (window as any).__youcodedHost.event('voice:event', JSON.stringify({ type: 'final', text: 'hello' }));
    expect(seen).toEqual([{ type: 'final', text: 'hello' }]);
    off();
    expect(ws.sent).toHaveLength(sent);
  });

  it('on the phone the calls reach the Android app through its host object, never the socket', async () => {
    // Without this the refusal test above could pass with a namespace that refuses ALWAYS.
    const calls: Array<{ id: string; type: string }> = [];
    const page = await openPage({ protocol: 'file:', host: 'localhost:5173', globals: { YouCodedHost: { invoke: (id: string, type: string) => calls.push({ id, type }) } } });
    const ws = await page.signIn({ platform: 'android' });
    const sent = ws.sent.length;
    const p = claude().voice.status();
    expect(calls.map((c) => c.type)).toEqual(['voice:status']);
    (window as any).__youcodedHost.reply(calls[0].id, JSON.stringify({ state: 'ready', engine: 'android' }));
    expect(await p).toEqual({ state: 'ready', engine: 'android' });
    expect(ws.sent).toHaveLength(sent);

    const seen: any[] = [];
    claude().voice.onEvent((e: any) => seen.push(e));
    (window as any).__youcodedHost.event('voice:event', JSON.stringify({ type: 'partial', committed: 'Hello.', tail: 'there' }));
    expect(seen).toEqual([{ type: 'partial', committed: 'Hello.', tail: 'there' }]);
  });
});
