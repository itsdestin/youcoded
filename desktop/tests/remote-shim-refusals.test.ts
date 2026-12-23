// @vitest-environment jsdom
// How the shim refuses: a host failure rejects, an unbridged channel is announced in plain words, the
// phone's bridge refuses as "on the phone", voice exists only there. Needs jsdom.
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  REJECT_ON_NOT_OK,
  responseOutcome,
  applyResponse,
  markConnectedForNotices,
} from '../src/renderer/remote-shim';
import { REMOTE_UNSUPPORTED_EVENT } from '../src/renderer/remote-unsupported';
import { TABLE_ERROR_FLAG } from '../src/shared/backend-contract';
import { bridgeSource } from './helpers/bridge-source';

// Each section starts with isolateGlobals(): they install fakes on globalThis and do not all remove
// them, so globals are restored and the loaded shim dropped after each.
const ISOLATED_GLOBALS = ['WebSocket', 'window', 'location', 'localStorage', 'document', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'claude'];
function isolateGlobals() {
  let saved: [string, PropertyDescriptor | undefined][] = [];
  beforeAll(() => { saved = ISOLATED_GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]); });
  afterAll(() => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    vi.resetModules();
  });
}

describe('remote-shim — rejecting failures', () => {
  isolateGlobals();

  // The shim RESOLVES an `{ ok:false }` answer for any channel not on this list, handing the caller a
  // failure dressed as success. Sources are CRLF-normalised: on Windows `indexOf('\n}\n')` returns -1 and
  // the scan silently widens to the whole file.
  const read = (rel: string) =>
    fs.readFileSync(path.join(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');
  const shim = bridgeSource('shim');
  const server = read('../src/main/remote-server.ts');

  /** Every channel remote-server can answer `{ ok:false, error }` to: a `case`
   *  whose body reaches the `{ ok: false, error: … }` responder before the next
   *  case begins. Derived, not hand-listed, so it tracks the server. */
  function channelsThatCanAnswerNotOk(): Set<string> {
    const out = new Set<string>();
    // WHY: grouped switch labels share one refusal body; each must be counted.
    const caseRe = /(?:^\s*case '[^']+':(?:\s*case '[^']+':)* \{)/gm;
    const starts: Array<[string[], number]> = [];
    let m: RegExpExecArray | null;
    while ((m = caseRe.exec(server)) !== null)
      starts.push([[...m[0].matchAll(/case '([^']+)'/g)].map(label => label[1]), m.index]);
    for (let i = 0; i < starts.length; i++) {
      const body = server.slice(starts[i][1], starts[i + 1]?.[1] ?? server.length);
      if (body.includes('{ ok: false, error:'))
        for (const channel of starts[i][0]) out.add(channel);
    }
    // session:create's `{ ok:false }` comes from the entry's phone guard and soft failure answer.
    if (/IPC\.SESSION_CREATE[\s\S]*?remoteGuard[\s\S]*?ok: false[\s\S]*?remoteOnError[\s\S]*?ok: false/.test(read('../src/main/ipc/session.ts'))) out.add('session:create');
    // handoff:* answer through remoteOnError; a table handler that throws answers { ok:false, error } for
    // ANY channel.
    const handoffEntries = read('../src/main/ipc/handoff.ts');
    if (/phoneFailure = [^\n]*ok: false/.test(handoffEntries) && /remoteOnError: phoneFailure/.test(handoffEntries))
      for (const a of ['begin', 'status', 'wait', 'retry', 'saved-copy', 'force', 'cancel', 'create-params']) out.add(`handoff:${a}`);
    const nativeEntries = read('../src/main/ipc/native.ts');
    for (const [c, constant] of [['native:get-step-guard', 'NATIVE_GET_STEP_GUARD'], ['native:set-step-guard', 'NATIVE_SET_STEP_GUARD'],
      ['native:get-spend-pause', 'NATIVE_GET_SPEND_PAUSE'], ['native:set-spend-pause', 'NATIVE_SET_SPEND_PAUSE'],
      ['native:get-context-preferences', 'NATIVE_GET_CONTEXT_PREFERENCES'], ['native:set-context-preferences', 'NATIVE_SET_CONTEXT_PREFERENCES']])
      if (nativeEntries.includes(`IPC.${constant}`)) out.add(c);
    // Engine and model-manager channels: a throwing table handler answers { ok:false, error } with the
    // failure marker, so each can still fail on the phone's door.
    const engineEntries = read('../src/main/ipc/engine.ts') + read('../src/main/ipc/models.ts') + read('../src/main/ipc/claude-code.ts');
    for (const [c, constant] of [['claude-code:install', 'CLAUDE_CODE_INSTALL'], ['engine:run-in-terminal', 'ENGINE_RUN_IN_TERMINAL'],
      ['engine:set-config', 'ENGINE_SET_CONFIG'], ['engine:prereqs', 'ENGINE_PREREQS'], ['models:settings', 'MODELS_SETTINGS'],
      ['models:set-settings', 'MODELS_SET_SETTINGS'], ['models:add-vision', 'MODELS_ADD_VISION'],
      ['models:add-folder', 'MODELS_ADD_FOLDER'], ['models:remove-folder', 'MODELS_REMOVE_FOLDER'],
      ['models:set-download-folder', 'MODELS_SET_DOWNLOAD_FOLDER']])
      if (engineEntries.includes(`name: IPC.${constant},`)) out.add(c);
    // Host-administration entries carry `refusal: hostAdminRefusal`; doc-comment watch, theme and command
    // lists and favourites can throw into the same failure answer.
    const adminEntries = read('../src/main/ipc/remote-admin.ts');
    for (const [c, constant] of [['remote:set-password', 'REMOTE_SET_PASSWORD'], ['remote:set-config', 'REMOTE_SET_CONFIG'],
      ['remote:devices:rename', 'REMOTE_DEVICES_RENAME'], ['remote:devices:unpair', 'REMOTE_DEVICES_UNPAIR']])
      if (new RegExp(`name: IPC\\.${constant}, kind: 'handle', remoteAllowed: false, refusal: hostAdminRefusal`).test(adminEntries)) out.add(c);
    if (read('../src/main/ipc/doc-comments.ts').includes('IPC.DOC_COMMENTS_WATCH')) { out.add('docComments:watch'); out.add('docComments:unwatch'); }
    if (read('../src/main/ipc/appearance.ts').includes('name: IPC.THEME_LIST')) out.add('theme:list');
    if (read('../src/main/ipc/appearance.ts').includes('name: IPC.APPEARANCE_GET_FAVORITE_THEMES')) out.add('appearance:get-favorite-themes');
    if (read('../src/main/ipc/ui.ts').includes('name: IPC.COMMANDS_LIST')) out.add('commands:list');
    // refresh-catalog's table handler throws before the runtime exists.
    if (/name: IPC\.PROVIDER_REFRESH_CATALOG[\s\S]*?throw new Error/.test(read('../src/main/ipc/provider.ts'))) out.add('provider:refresh-catalog');
    return out;
  }

  describe('the shim rejects a failure instead of resolving it', () => {
    // Sanity: if the scan below silently found nothing, the subset check would
    // pass vacuously and prove nothing at all.
    it('the remote-server scan actually resolves known channels', () => {
      const canFail = channelsThatCanAnswerNotOk();
      expect(canFail.has('models:set-settings')).toBe(true);
      expect(canFail.has('engine:set-config')).toBe(true);
      // A channel that responds with no try/catch is genuinely not in the set.
      expect(canFail.has('platform:get')).toBe(false);
    });

    // The membership itself. Pinned exactly: this is the assertion that goes red
    // when someone tidies an entry away, which is the failure mode this guards.
    it('lists every channel of this feature whose success shape is a plain object', () => {
      expect([...REJECT_ON_NOT_OK].sort()).toEqual([
        'appearance:get-favorite-themes',
        // Success is { success, error? }, so a phone's { ok:false } refusal must reject or Settings reads it as
        // installed.
        'claude-code:install',
        'commands:list',
        // A failed doc-comments watch must reject, never resolve as "subscribed, no changes yet".
        'docComments:unwatch',
        'docComments:watch',
        'engine:prereqs',
        'engine:run-in-terminal',
        'engine:set-config',
        'handoff:begin',
        'handoff:cancel',
        'handoff:force',
        'handoff:retry',
        'handoff:saved-copy',
        'handoff:status',
        'handoff:wait',
        'models:add-folder',
        'models:add-vision',
        'models:remove-folder',
        'models:set-download-folder',
        'models:set-settings',
        'models:settings',
        'native:get-context-preferences',
        'native:get-spend-pause',
        'native:get-step-guard',
        'native:set-context-preferences',
        'native:set-spend-pause',
        'native:set-step-guard',
        // Success is { added, failed }, so a failure must reject, never read as "up to date".
        'provider:refresh-catalog',
        // The host refuses both, and an unlisted refusal would read as a successful Unpair.
        'remote:devices:rename',
        'remote:devices:unpair',
        // Host administration is refused over the remote socket. Without these the refusal
        // resolves as a value and the phone shows a success tick for a change that never
        // happened — the false success this whole file exists to prevent.
        'remote:set-config',
        'remote:set-password',
        'session:create',
        // Reads a phone loads at start: success is an ARRAY, so an unrejected failure renders as an empty list.
        'theme:list',
      ]);
    });

    // A channel here that the server can never answer `{ ok:false }` to would be
    // dead weight pretending to protect something.
    it('every listed channel is one remote-server can actually fail', () => {
      const canFail = channelsThatCanAnswerNotOk();
      expect([...REJECT_ON_NOT_OK].filter((ch) => !canFail.has(ch))).toEqual([]);
    });

    // The BEHAVIOUR, not just the list. Membership alone left the real hole open:
    // making the dispatcher stop consulting the set at all kept every test green.
    it('turns a listed channel\u2019s failure into a rejection, and leaves others alone', () => {
      // A refused save must reach the dialog's error line…
      expect(responseOutcome('models:set-settings', { ok: false, error: 'nope' })).toBe('failure');
      expect(responseOutcome('engine:set-config', { ok: false, error: 'nope' })).toBe('failure');
      // …while a channel that MEANS { ok:false } as data keeps its answer. This is
      // why the list exists rather than a blanket rule.
      expect(responseOutcome('sync:force', { ok: false, error: 'nope' })).toBe('value');
      // A real answer is never mistaken for a failure.
      expect(responseOutcome('models:settings', { contextLength: 8_192, keepLoaded: true })).toBe('value');
      // And "the host does not implement this" stays its own case, so the user
      // gets the plain-language notice rather than a raw error string.
      expect(responseOutcome('models:settings', { ok: false, unsupported: true })).toBe('unsupported');
    });

    // The table's error flag, not a per-channel list, makes the shim reject, so a channel moved into the
    // table never hands its caller a failure object.
    it('rejects ANY channel\u2019s reply carrying the table\u2019s error flag, listed or not', () => {
      const reply = { ok: false, error: 'disk trouble', [TABLE_ERROR_FLAG]: true };
      expect(REJECT_ON_NOT_OK.has('defaults:set')).toBe(false);
      expect(responseOutcome('defaults:set', reply)).toBe('failure');
      expect(responseOutcome('sync:force', reply)).toBe('failure');
      // No flag = an ordinary answer, and "unsupported" still wins over the flag.
      expect(responseOutcome('defaults:set', { ok: false, error: 'x' })).toBe('value');
      expect(responseOutcome('defaults:set', { ...reply, unsupported: true })).toBe('unsupported');
      const resolve = vi.fn(); const reject = vi.fn();
      applyResponse({ resolve, reject }, 'defaults:set', reply);
      expect(reject).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk trouble' }));
      expect(resolve).not.toHaveBeenCalled();
    });

    it('rejects startup errors but keeps admission denials as retryable data', () => {
      const resolve = vi.fn(); const reject = vi.fn();
      applyResponse({ resolve, reject }, 'session:create', { ok: false, error: 'Saved data could not be read.' });
      expect(reject).toHaveBeenCalledWith(expect.objectContaining({ message: 'Saved data could not be read.' }));
      expect(resolve).not.toHaveBeenCalled();
      expect(responseOutcome('session:create', { status: 'lease-denied', device: 'Laptop' })).toBe('value');
    });

    // The BEHAVIOUR of settling a caller, not a source string. A text pin caught
    // "stopped calling it" and missed "calls it and ignores the answer" — and
    // ignoring the answer IS the original bug.
    it('brands an explicitly unsupported direct-control channel as definitely undispatched', () => {
      const resolve = vi.fn(); const reject = vi.fn();
      applyResponse({ resolve, reject }, 'session:claude-control', { unsupported: true });
      expect(resolve).not.toHaveBeenCalled();
      expect(reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'REMOTE_UNSUPPORTED', channel: 'session:claude-control' }));
    });

    it('a listed channel\u2019s failure REJECTS the caller, with the host\u2019s reason', () => {
      const resolve = vi.fn(); const reject = vi.fn();
      applyResponse({ resolve, reject }, 'models:set-settings', { ok: false, error: 'Context length must be at least 1024 tokens.' });
      expect(resolve).not.toHaveBeenCalled();
      expect(reject).toHaveBeenCalledTimes(1);
      expect(reject.mock.calls[0][0].message).toBe('Context length must be at least 1024 tokens.');
    });

    it('an ordinary answer still reaches the caller as a value', () => {
      const resolve = vi.fn(); const reject = vi.fn();
      const settings = { contextLength: 8_192, keepLoaded: true };
      applyResponse({ resolve, reject }, 'models:settings', settings);
      expect(reject).not.toHaveBeenCalled();
      expect(resolve).toHaveBeenCalledWith(settings);
    });

    it('an unlisted channel\u2019s { ok:false } is still DATA, not an error', () => {
      const resolve = vi.fn(); const reject = vi.fn();
      applyResponse({ resolve, reject }, 'sync:force', { ok: false, error: 'nope' });
      expect(reject).not.toHaveBeenCalled();
      expect(resolve).toHaveBeenCalledWith({ ok: false, error: 'nope' });
    });

    it('“the host does not implement this” rejects AND announces it in plain words', () => {
      // Both halves in one test on purpose: the announcement is deduped per
      // feature for the life of the module, so only the FIRST call for a feature
      // can observe it.
      const seen: any[] = [];
      const onNotice = (e: any) => seen.push(e.detail);
      window.addEventListener(REMOTE_UNSUPPORTED_EVENT, onNotice);
      // The first seconds of a connection are the app's own mount fetches and are silent, so step past that
      // window (only the clock is faked).
      vi.useFakeTimers({ toFake: ['Date'] });
      markConnectedForNotices();
      vi.setSystemTime(Date.now() + 10_000);
      try {
        const resolve = vi.fn(); const reject = vi.fn();
        applyResponse({ resolve, reject }, 'models:settings', { ok: false, unsupported: true });
        expect(resolve).not.toHaveBeenCalled();
        expect(reject.mock.calls[0][0].message).toBe('remote-unsupported: models:settings');
        // On a phone the rejection is invisible and this sentence is what the user reads: it names the FEATURE,
        // never the channel id.
        expect(seen).toHaveLength(1);
        expect(seen[0].message).toBe("The local model manager isn't available via remote access yet.");
      } finally {
        vi.useRealTimers();
        window.removeEventListener(REMOTE_UNSUPPORTED_EVENT, onNotice);
      }
    });

    it('refuses Office without a toast, because its own pane says the same sentence', () => {
      const seen: any[] = [];
      const onNotice = (e: any) => seen.push(e.detail);
      window.addEventListener(REMOTE_UNSUPPORTED_EVENT, onNotice);
      vi.useFakeTimers({ toFake: ['Date'] });
      markConnectedForNotices();
      vi.setSystemTime(Date.now() + 10_000);
      try {
        const resolve = vi.fn(); const reject = vi.fn();
        applyResponse({ resolve, reject }, 'office:open', { ok: false, unsupported: true });
        expect(reject.mock.calls[0][0].message).toBe('remote-unsupported: office:open');
        expect(seen).toEqual([]);
      } finally {
        vi.useRealTimers();
        window.removeEventListener(REMOTE_UNSUPPORTED_EVENT, onNotice);
      }
    });

    // …and the dispatcher must not settle a caller behind applyResponse's back.
    // A `entry.resolve(payload); return;` placed before the call would leave every
    // assertion above green while the bug ran in production.
    it('applyResponse is the ONLY place a response settles a caller', () => {
      const body = shim.slice(shim.indexOf('export function applyResponse'));
      const inApplyResponse = body.slice(0, body.indexOf('\n}\n'));
      const settlesEverywhere = [...shim.matchAll(/entry\.(resolve|reject)\(/g)].length;
      const settlesInApplyResponse = [...inApplyResponse.matchAll(/entry\.(resolve|reject)\(/g)].length;
      // The ones outside are connection-drop paths: switching servers (two) and failRequestsCutOffByDrop (one).
      const outside = shim.split('\n').filter((l) => /entry\.(resolve|reject)\(/.test(l) && !inApplyResponse.includes(l));
      expect(settlesInApplyResponse).toBe(3);
      expect(settlesEverywhere - settlesInApplyResponse).toBe(3);
      expect(outside.every((l) => l.includes('Server switched') || l.includes('Lost the connection before the computer answered.'))).toBe(true);
    });

    // And each is a REQUEST the shim makes — a push channel has no caller to
    // reject, so an entry for one would never fire.
    it('every listed channel is invoked by the shim', () => {
      expect([...REJECT_ON_NOT_OK].filter((ch) => !shim.includes(`invoke('${ch}'`))).toEqual([]);
    });
  });
});

// The server answers unbridged channels {ok:false, unsupported:true}; the shim announces it, since call
// sites mostly don't check and would render an empty panel.
describe('remote-shim — unsupported channels', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }

  describe('remote-shim unsupported-channel reporting', () => {
    let shim: typeof import('../src/renderer/remote-shim');
    let events: any[];
    let ws: FakeWebSocket;
    let listener: (e: any) => void;
    let unsupportedEvent: string;

    beforeEach(async () => {
      vi.resetModules();
      FakeWebSocket.instances = [];
      events = [];
      // jsdom supplies window, location, localStorage, CustomEvent and a real
      // event target; only the socket needs replacing.
      (globalThis as any).WebSocket = FakeWebSocket;
      // This jsdom setup exposes no Storage, so stub it the way the sibling
      // remote-shim test does.
      (globalThis as any).localStorage = {
        _s: {} as Record<string, string>,
        getItem(k: string) { return this._s[k] ?? null; },
        setItem(k: string, v: string) { this._s[k] = v; },
        removeItem(k: string) { delete this._s[k]; },
      };
      shim = await import('../src/renderer/remote-shim');
      const { REMOTE_UNSUPPORTED_EVENT } = await import('../src/renderer/remote-unsupported');
      // Keep a handle so afterEach removes it: jsdom's window persists, and a leaked listener pushes into the
      // current array and looks like broken dedupe.
      listener = (e: any) => events.push(e.detail);
      window.addEventListener(REMOTE_UNSUPPORTED_EVENT, listener);
      unsupportedEvent = REMOTE_UNSUPPORTED_EVENT;

      const connectPromise = shim.connect('pw', false);
      ws = FakeWebSocket.instances[0];
      ws.open();
      ws.receive({ type: 'auth:ok', token: 'tok', platform: 'browser' });
      await connectPromise;
      shim.installShim();
      // Step past the boot-quiet window: these are about what a PERSON ran into. Only the clock is faked.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 10_000);
    });
    afterEach(() => {
      vi.useRealTimers();
      window.removeEventListener(unsupportedEvent, listener);
      delete (globalThis as any).WebSocket;
    });

    it('says nothing during the app\u2019s own mount fetches', async () => {
      // The complaint, in one test: "i just get spammed with a bunch of random x/y/z isnt
      // available via remote access yet the second i connect."
      vi.setSystemTime(Date.now() - 10_000); // back inside the quiet window
      await callUnsupported(() => (window as any).claude.social.listFriends());
      expect(events).toHaveLength(0);
    });

    /** Issue a call and answer it with the server's unsupported response. */
    async function callUnsupported(fn: () => Promise<any>) {
      const p = fn();
      const msg = JSON.parse(ws.sent[ws.sent.length - 1]);
      ws.receive({
        type: `${msg.type}:response`,
        id: msg.id,
        payload: { ok: false, error: `nope (${msg.type})`, unsupported: true },
      });
      // The call REJECTS for unsupported channels, so capture rather than await
      // bare — see the "rejects" test below for why rejecting is the fix.
      const settled = await p.then(
        (result: any) => ({ result, error: null as Error | null }),
        (error: Error) => ({ result: undefined, error }),
      );
      return { ...settled, channel: msg.type };
    }

    it('announces an unsupported channel in plain language', async () => {
      await callUnsupported(() => (window as any).claude.social.listFriends());
      expect(events).toHaveLength(1);
      expect(events[0].feature).toBe('Friends and challenges');
      expect(events[0].message).toBe("Friends and challenges isn't available via remote access yet.");
    });

    // Must REJECT: resolving hands the caller a failure object where it expects a list, so
    // `.catch(() => [])` never runs and iterating it blanks the screen.
    it('rejects so callers fall back through their existing .catch()', async () => {
      const { result, error } = await callUnsupported(() =>
        (window as any).claude.social.listFriends(),
      );
      expect(result).toBeUndefined();
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain('social:list-friends');
    });

    // The regression in its real shape: the marketplace call site must end up
    // with an ARRAY, because the very next thing it does is iterate.
    it('lets a .catch(() => []) call site recover an iterable', async () => {
      const p = (window as any).claude.theme.marketplace.list().catch(() => []);
      const msg = JSON.parse(ws.sent[ws.sent.length - 1]);
      ws.receive({
        type: `${msg.type}:response`,
        id: msg.id,
        payload: { ok: false, error: 'nope', unsupported: true },
      });
      const themes = await p;
      expect(Array.isArray(themes)).toBe(true);
      // The operation that actually threw on the phone.
      expect(() => { for (const _t of themes) { /* iterate */ } }).not.toThrow();
    });

    // A screen may ask on a loop; announcing per response would keep a toast on screen.
    it('announces a feature only once no matter how often it is called', async () => {
      for (let i = 0; i < 5; i++) {
        await callUnsupported(() => (window as any).claude.social.listFriends());
      }
      expect(events).toHaveLength(1);
    });

    it('still announces a DIFFERENT feature', async () => {
      await callUnsupported(() => (window as any).claude.social.listFriends());
      await callUnsupported(() => (window as any).claude.artifacts.get('p', 'a'));
      expect(events.map(e => e.feature)).toEqual(['Friends and challenges', 'Project files']);
    });

    it('says nothing for a normal successful response', async () => {
      const p = (window as any).claude.skills.list();
      const msg = JSON.parse(ws.sent[ws.sent.length - 1]);
      ws.receive({ type: `${msg.type}:response`, id: msg.id, payload: [] });
      await p;
      expect(events).toHaveLength(0);
    });
  });
});

describe('remote-shim — phone refusals', () => {
  isolateGlobals();

  /**
  * The phone's OWN bridge as a refusing host: a refusal reads "on the phone", and the two channels asked
  * for automatically (transcript:page at launch, syncspaces:status) are refused quietly, never sent.
  */

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }

  /** `file:` + no remote target is how the shim recognises the phone's own bridge. */
  function setProtocol(protocol: 'file:' | 'http:') {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol, search: '', host: 'localhost:5173', href: `${protocol}//localhost/` },
    });
  }

  async function loadShim() {
    vi.resetModules();
    FakeWebSocket.instances = [];
    (globalThis as any).WebSocket = FakeWebSocket;
    (globalThis as any).localStorage = {
      _s: {} as Record<string, string>,
      getItem(k: string) { return this._s[k] ?? null; },
      setItem(k: string, v: string) { this._s[k] = v; },
      removeItem(k: string) { delete this._s[k]; },
    };
    delete (window as any).claude;
    return import('../src/renderer/remote-shim');
  }

  async function connectPhone() {
    setProtocol('file:');
    const shim = await loadShim();
    const connecting = shim.connect('android-local', false);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.receive({ type: 'auth:ok', token: 'tok', platform: 'android' });
    await connecting;
    shim.installShim();
    return ws;
  }

  const settle = (p: Promise<unknown>) => p.then(
    (result) => ({ result, error: null as Error | null }),
    (error: Error) => ({ result: undefined, error }),
  );

  describe('remote-shim on the phone\'s own bridge', () => {
    const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
    const notices: any[] = [];
    const listener = (e: Event) => notices.push((e as CustomEvent).detail);

    beforeEach(() => {
      notices.length = 0;
      delete (window as any).claude;
      window.addEventListener(REMOTE_UNSUPPORTED_EVENT, listener);
    });
    afterEach(() => {
      vi.useRealTimers();
      window.removeEventListener(REMOTE_UNSUPPORTED_EVENT, listener);
      Object.defineProperty(window, 'location', realLocation);
      delete (globalThis as any).WebSocket;
      delete (window as any).claude;
    });

    it('a refusal from the phone says "on the phone", not "via remote access"', async () => {
      const ws = await connectPhone();
      // Nothing is announced in the first seconds after a connection, so move past that window.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 10_000);
      const p = (window as any).claude.syncSpaces.enable(true);
      const msg = JSON.parse(ws.sent[ws.sent.length - 1]);
      expect(msg.type).toBe('syncspaces:enable');
      // Exactly what SessionService.kt's catch-all now answers.
      ws.receive({
        type: 'syncspaces:enable:response',
        id: msg.id,
        payload: { ok: false, unsupported: true, error: 'not-implemented-on-mobile (no handler for syncspaces:enable)' },
      });
      const { error } = await settle(p);
      expect(error?.message).toBe('remote-unsupported: syncspaces:enable');
      expect(notices).toHaveLength(1);
      expect(notices[0].message).toBe("Syncing across your devices isn't available on the phone yet.");
    });

    // The phone's own bridge is the desktop backend, so these are sent to it like any other.
    it('sends transcript:page and syncspaces:status to the phone\'s own backend', async () => {
      const ws = await connectPhone();
      void (window as any).claude.syncSpaces.status().catch(() => {});
      void (window as any).claude.detach.requestTranscriptPage({ sessionId: 's1' }).catch(() => {});
      const types = ws.sent.map((m) => JSON.parse(m).type);
      expect(types).toContain('syncspaces:status');
      expect(types).toContain('transcript:page');
      expect(notices).toHaveLength(0);
    });

    it('still sends both to a desktop over remote access', async () => {
      setProtocol('http:');
      const shim = await loadShim();
      const connecting = shim.connect('pw', false);
      const ws = FakeWebSocket.instances[0];
      ws.open();
      ws.receive({ type: 'auth:ok', token: 'tok', platform: 'desktop' });
      await connecting;
      shim.installShim();
      void (window as any).claude.syncSpaces.status().catch(() => {});
      void (window as any).claude.detach.requestTranscriptPage({ sessionId: 's1' }).catch(() => {});
      const types = ws.sent.map((s) => JSON.parse(s).type);
      expect(types).toContain('syncspaces:status');
      expect(types).toContain('transcript:page');
    });
  });
});

// Voice typing is withheld from the remote-browser client. The namespace is installed only for the
// Android app on its own bridge (`file:` page AND no remote target; `!targetUrl` alone also matches a
// browser tab), and every method refuses at call time once a target is set, because pairing does not
// rebuild `window.claude`.
describe('remote-shim — voice gate', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }

  /** Point jsdom's `location.protocol` at a scheme. The shim reads it directly,
   *  and jsdom's own location is read-only, so replace the whole object — the
   *  shim only ever reads `protocol` and `search` off it. */
  function setProtocol(protocol: 'file:' | 'http:') {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol, search: '', host: 'localhost:5173', href: `${protocol}//localhost/` },
    });
  }

  /** connectToHost() awaits a dynamic import before it opens its socket, so the
   *  fake instance does not exist on the next line. Wait for it. */
  async function waitForSocket(count: number): Promise<FakeWebSocket> {
    // Bounded by TIME, not event-loop turns, which under load take less than one dynamic import. There is
    // no event to wait on.
    const deadline = Date.now() + 10_000;
    while (FakeWebSocket.instances.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1));
    }
    if (FakeWebSocket.instances.length < count) throw new Error('no socket was opened');
    return FakeWebSocket.instances[count - 1];
  }

  async function loadShim() {
    vi.resetModules();
    FakeWebSocket.instances = [];
    (globalThis as any).WebSocket = FakeWebSocket;
    (globalThis as any).localStorage = {
      _s: {} as Record<string, string>,
      getItem(k: string) { return this._s[k] ?? null; },
      setItem(k: string, v: string) { this._s[k] = v; },
      removeItem(k: string) { delete this._s[k]; },
    };
    delete (window as any).claude;
    return import('../src/renderer/remote-shim');
  }

  describe('remote-shim voice gate', () => {
    const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!;

    beforeEach(() => { delete (window as any).claude; });
    afterEach(() => {
      Object.defineProperty(window, 'location', realLocation);
      delete (globalThis as any).WebSocket;
      delete (window as any).claude;
    });

    it('installs the voice namespace on the Android app (file:// with no remote target)', async () => {
      setProtocol('file:');
      const shim = await loadShim();
      shim.installShim();
      expect((window as any).claude.voice).toBeDefined();
      // The whole shared shape, so a missing member can't pass as "present".
      for (const m of ['status', 'download', 'start', 'stop', 'cancel', 'onEvent']) {
        expect(typeof (window as any).claude.voice[m], `voice.${m}`).toBe('function');
      }
    });

    it('installs NO voice namespace in a plain browser tab (http:// with no remote target)', async () => {
      setProtocol('http:');
      const shim = await loadShim();
      shim.installShim();
      // The mic button is drawn from `supported`, which is `!!window.claude.voice`.
      expect((window as any).claude.voice).toBeUndefined();
      // Sanity: the shim really did install, so `undefined` above means "gated
      // out" rather than "installShim never ran".
      expect((window as any).claude.session).toBeDefined();
    });

    it('the phone-only members stay off the shim (Android owns the microphone)', async () => {
      setProtocol('file:');
      const shim = await loadShim();
      shim.installShim();
      // Absent ON PURPOSE — the exception recorded in .claude/rules/ipc-bridge.md.
      // The composer tests for them before opening a microphone itself.
      expect((window as any).claude.voice.sendAudio).toBeUndefined();
      expect((window as any).claude.voice.micAccess).toBeUndefined();
    });

    // The mid-session pairing case. `connectToHost` sets the remote target and
    // flips the connection mode; it never rebuilds `window.claude`, so the bridge
    // the composer captured at mount is still the Android one.
    describe('after pairing to a remote desktop mid-session', () => {
      let shim: typeof import('../src/renderer/remote-shim');
      let voice: any;

      beforeEach(async () => {
        setProtocol('file:');
        shim = await loadShim();
        shim.installShim();
        voice = (window as any).claude.voice;
        const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw');
        const ws = await waitForSocket(1);
        ws.open();
        ws.receive({ type: 'auth:ok', token: 'tok', platform: 'desktop' });
        await pairing;
        // The namespace object is the same one — that IS the hazard being tested.
        expect((window as any).claude.voice).toBe(voice);
      });

      it('status() answers unavailable with the reason, instead of asking the desktop', async () => {
        const before = FakeWebSocket.instances[FakeWebSocket.instances.length - 1].sent.length;
        const readiness = await voice.status();
        expect(readiness.state).toBe('unavailable');
        // The sentence must address the reader who can actually see it — a PHONE paired
        // to a desktop, not a browser — and tell them what to do about it.
        expect(readiness.reason).toMatch(/connected to another computer/);
        expect(readiness.reason).toMatch(/Disconnect/);
        expect(readiness.reason).not.toMatch(/encrypted/);
        // Nothing went over the wire: the refusal is local, so a desktop with no
        // voice:* handlers is never asked a question it cannot answer.
        expect(FakeWebSocket.instances[FakeWebSocket.instances.length - 1].sent.length).toBe(before);
      });

      it('start() refuses rather than opening a microphone', async () => {
        const before = FakeWebSocket.instances[FakeWebSocket.instances.length - 1].sent.length;
        await expect(voice.start()).rejects.toThrow(/connected to another computer/);
        expect(FakeWebSocket.instances[FakeWebSocket.instances.length - 1].sent.length).toBe(before);
      });

      it('download() refuses too', async () => {
        await expect(voice.download()).rejects.toThrow(/connected to another computer/);
      });

      // Turning the phone's own microphone OFF is never refused (#117): pairing mid-sentence left it open.
      it('stop() and cancel() still reach the phone, so a mic left open by pairing can be closed', async () => {
        const calls: string[] = [];
        (window as any).YouCodedHost = { invoke: (_id: string, type: string) => { calls.push(type); } };
        try {
          void voice.stop();
          void voice.cancel();
          expect(calls).toEqual(['voice:stop', 'voice:cancel']);
        } finally {
          delete (window as any).YouCodedHost;
        }
      });

      it('onEvent() hears nothing from the computer, and does hear the phone itself', async () => {
        const seen: unknown[] = [];
        const off = voice.onEvent((e: unknown) => seen.push(e));
        const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
        ws.receive({ type: 'voice:event', payload: { type: 'final', text: 'from the computer' } });
        expect(seen).toEqual([]);
        // The phone's own recogniser answers through the app, not the socket.
        (window as any).__youcodedHost.event('voice:event', JSON.stringify({ type: 'final', text: 'from the phone' }));
        expect(seen).toEqual([{ type: 'final', text: 'from the phone' }]);
        expect(() => off()).not.toThrow();
      });
    });

    // Back on the phone after a computer that could not be reached: if the phone's own assistant is slow to
    // answer that sign-in, it is asked again, not left at a dead screen.
    it('retries the phone’s own assistant when the first sign-in after a failed pairing gets nowhere', async () => {
      setProtocol('file:');
      const shim = await loadShim();
      shim.installShim();
      const pairing = shim.connectToHost('desk.tail1234.ts.net', 9900, 'pw').catch(() => 'refused');
      const computer = await waitForSocket(1);
      computer.onclose?.({ code: 1006, reason: '' });
      await pairing;
      const local = await waitForSocket(2);
      local.open();
      local.onclose?.({ code: 1006, reason: '' });
      const again = await waitForSocket(3);
      expect(again.url).toMatch(/^ws:\/\/localhost:/);
    });

    // On the phone with no target the calls really reach the Android app, so the refusal tests cannot pass
    // with a namespace that always refuses.
    it('on the phone the calls actually reach the Android app', async () => {
      const calls: Array<{ id: string; type: string; payload: unknown }> = [];
      (window as any).YouCodedHost = { invoke: (id: string, type: string, json: string) => calls.push({ id, type, payload: JSON.parse(json) }) };
      try {
        setProtocol('file:');
        const shim = await loadShim();
        const connecting = shim.connect('android-local', false);
        const ws = FakeWebSocket.instances[0];
        ws.open();
        ws.receive({ type: 'auth:ok', token: 'tok', platform: 'android' });
        await connecting;
        shim.installShim();
        const voice = (window as any).claude.voice;
        const sentBefore = ws.sent.length;

        const p = voice.status();
        expect(calls.map((c) => c.type)).toEqual(['voice:status']);
        (window as any).__youcodedHost.reply(calls[0].id, JSON.stringify({ state: 'ready', engine: 'android' }));
        expect(await p).toEqual({ state: 'ready', engine: 'android' });
        expect(ws.sent.length).toBe(sentBefore);

        // ...and the app's push events reach an onEvent subscriber.
        const seen: any[] = [];
        voice.onEvent((e: any) => seen.push(e));
        (window as any).__youcodedHost.event('voice:event', JSON.stringify({ type: 'partial', committed: 'Hello.', tail: 'there' }));
        expect(seen).toEqual([{ type: 'partial', committed: 'Hello.', tail: 'there' }]);
      } finally {
        delete (window as any).YouCodedHost;
      }
    });
  });
});
