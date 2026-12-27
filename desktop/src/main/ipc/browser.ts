// The Browser's channels. The browser runs on this computer; a paired phone may watch and use its pages, while its
// window, sign-ins, saved permissions and settings stay desktopOnly. Frames go only to screens watching that
// conversation; state changes go to every window, and to the phones that asked about that conversation.
import { cleanNote } from '../../shared/declined-result';
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/backend-contract';
import type { BrowserCapture, BrowserFrame, BrowserInfo, BrowserInputEvent, BrowserSessionState, MyChromeCheck, PromptAnswer } from '../../shared/browser-types';
import { getBrowserClient } from '../assistant-browser/browser-electron';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { forwarded } from './watched';

type Sender = { id: number; isDestroyed?(): boolean; send?(channel: string, ...args: any[]): void; once?(event: string, listener: () => void): unknown };

/** One screen's picture. Each screen is paced by its OWN acks: a slow phone skips pictures, and never holds up the computer's. */
interface Watcher { sender: Sender; drawing: boolean; next: BrowserFrame | null }
/** sessionId → screens watching its picture. */
const watchers = new Map<string, Map<number, Watcher>>();
/** Conversations whose newest picture no screen has acknowledged to the worker yet. */
const unacked = new Set<string>();
/** sessionId → the picture area each screen last reported, and whose the page is laid out for. */
const sizes = new Map<string, { of: Map<number, { width: number; height: number; phone: boolean }>; now: number | null }>();
/** Phones that asked about a conversation: the only ones told its state. */
const phonesAsking = new Map<string, Map<number, Sender>>();
/** Conversations whose picture the WORKER is streaming. A window may start
 *  watching before the browser runs; the stream starts when it does. */
const streaming = new Set<string>();
/** Windows that already have our one 'destroyed' listener (so re-watching does not pile them up). */
const destroyHooked = new Set<number>();
/** The newest picture of each watched conversation: a still page sends no other to a screen that joins. */
const lastFrame = new Map<string, BrowserFrame>();
let wired = false;
/** Hears each conversation's open Browser card (or null). ipc-handlers.ts turns it into a session fact
 *  (session-live.ts browserAsk) so a phone can draw the card. */
let askListener: ((sessionId: string, prompt: BrowserSessionState['prompt']) => void) | null = null;
export function setBrowserAskListener(fn: typeof askListener): void { askListener = fn; }

function startStream(sessionId: string): void {
  if (streaming.has(sessionId)) return;
  streaming.add(sessionId);
  void getBrowserClient().command({ cmd: 'watch', sessionId }).catch(() => streaming.delete(sessionId));
}

function wire(): void {
  if (wired) return;
  wired = true;
  const client = getBrowserClient();
  client.on('state', (state: BrowserSessionState) => {
    try { askListener?.(state.sessionId, state.prompt ?? null); } catch { /* the windows' push below must still go out */ }
    if (state.run !== 'running') { streaming.delete(state.sessionId); unacked.delete(state.sessionId); lastFrame.delete(state.sessionId); }
    else if (watchers.has(state.sessionId)) startStream(state.sessionId);
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.BROWSER_STATE_CHANGED, state);
    for (const s of phonesAsking.get(state.sessionId)?.values() ?? []) s.send?.(IPC.BROWSER_STATE_CHANGED, state);
  });
  client.on('frame', (frame: BrowserFrame) => {
    const ws = watchers.get(frame.sessionId);
    if (!ws) return;
    unacked.add(frame.sessionId);
    lastFrame.set(frame.sessionId, frame);
    for (const w of ws.values()) {
      if (w.drawing) w.next = frame;
      else { w.drawing = true; if (!w.sender.isDestroyed?.()) w.sender.send?.(IPC.BROWSER_FRAME, frame); }
    }
  });
  client.on('info-changed', () => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.BROWSER_INFO_CHANGED);
    for (const s of new Map([...phonesAsking.values()].flatMap((m) => [...m])).values()) s.send?.(IPC.BROWSER_INFO_CHANGED);
  });
}

function unwatchSender(sessionId: string, senderId: number): void {
  const ws = watchers.get(sessionId);
  if (!ws) return;
  if (!ws.delete(senderId)) return;
  // Laid out for the screen that left: back to one still watching, or, after a phone, to the assistant's own size.
  const size = sizes.get(sessionId);
  if (size?.now === senderId) {
    const other = [...ws.keys()].reverse().find((id) => size.of.has(id));
    if (other !== undefined) layOutFor(sessionId, other);
    else if (size.of.get(senderId)?.phone) { size.now = null; getBrowserClient().commandIfAlive({ cmd: 'view-reset', sessionId }); }
  }
  if (!ws.size) {
    watchers.delete(sessionId);
    streaming.delete(sessionId);
    unacked.delete(sessionId);
    lastFrame.delete(sessionId);
    getBrowserClient().commandIfAlive({ cmd: 'unwatch', sessionId });
  } else if (![...ws.values()].some((w) => w.drawing) && unacked.delete(sessionId)) {
    // The screen that left was the one drawing the newest picture: nobody else would ask for another.
    getBrowserClient().commandIfAlive({ cmd: 'ack', sessionId });
  }
}

/** The page takes this screen's shape. */
function layOutFor(sessionId: string, senderId: number): void {
  const size = sizes.get(sessionId);
  const want = size?.of.get(senderId);
  if (!size || !want) return;
  size.now = senderId;
  getBrowserClient().commandIfAlive({ cmd: 'view-size', sessionId, width: want.width, height: want.height, ...(want.phone ? { phone: true } : {}) });
}

/** A screen showing the page takes its shape, but the computer's panel, which opens by itself, never from a phone
 *  watching: there a press takes it. */
function showOn(sessionId: string, senderId: number): void {
  const size = sizes.get(sessionId);
  const now = size?.now ?? null;
  if (now !== null && now !== senderId && size?.of.get(now)?.phone && watchers.get(sessionId)?.has(now) && !size.of.get(senderId)?.phone) return;
  layOutFor(sessionId, senderId);
}

/** The screen that asks: a paired phone is a window of its own here. */
const screenOf = (ctx: MainChannelCtx): Sender | undefined => ctx.remote?.browserScreen?.() ?? ctx.sender;

/** Everything kept for a screen goes when it does. Hooked once per screen. */
function hookGone(sender: Sender): void {
  if (destroyHooked.has(sender.id) || !sender.once) return;
  destroyHooked.add(sender.id);
  sender.once('destroyed', () => {
    destroyHooked.delete(sender.id);
    for (const sid of [...watchers.keys()]) unwatchSender(sid, sender.id);
    for (const [sid, m] of phonesAsking) if (m.delete(sender.id) && !m.size) phonesAsking.delete(sid);
    for (const [sid, s] of sizes) if (s.of.delete(sender.id) && !s.of.size) sizes.delete(sid);
  });
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v || v.length > 200) throw new TypeError(`${field} must be a short string`);
  return v;
}

const ANSWERS: readonly PromptAnswer[] = ['allow_chat', 'allow_always', 'once', 'no', 'done', 'cant', 'download'];
const NAVS = ['back', 'forward', 'reload', 'stop'] as const;
const TAB_ACTIONS = ['new', 'select', 'close'] as const;
const KEY_NAME = /^[\w+\-=[\];',./`\\]{1,40}$/;

function num(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 100_000) throw new TypeError(`${field} must be a number`);
  return v;
}

/** An id the Browser gave out: some start from the clock, far past what `num` allows a coordinate. */
function idOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new TypeError('id must be a whole number');
  return v;
}

/** The person's click/scroll/key on the panel's picture, checked field by field
 *  (it is forwarded to a real page). */
function inputEvent(v: any): BrowserInputEvent {
  switch (v?.type) {
    case 'click': {
      const button = v.button ?? 'left';
      if (!['left', 'right', 'middle'].includes(button)) throw new TypeError('Unknown button');
      return { type: 'click', x: num(v.x, 'x'), y: num(v.y, 'y'), clickCount: Math.min(3, Math.max(1, Math.round(num(v.clickCount ?? 1, 'clickCount')))), button };
    }
    case 'mouse':
      if (!['down', 'move', 'up'].includes(v.action)) throw new TypeError('Unknown mouse action');
      return { type: 'mouse', action: v.action, x: num(v.x, 'x'), y: num(v.y, 'y'), clickCount: Math.min(3, Math.max(1, Math.round(num(v.clickCount ?? 1, 'clickCount')))) };
    case 'wheel': return { type: 'wheel', x: num(v.x, 'x'), y: num(v.y, 'y'), dx: num(v.dx, 'dx'), dy: num(v.dy, 'dy') };
    case 'key':
      if (typeof v.key !== 'string' || !KEY_NAME.test(v.key)) throw new TypeError('Unknown key');
      return { type: 'key', key: v.key };
    case 'text':
      // A bound against nonsense only: a pasted essay or code block must arrive whole.
      if (typeof v.text !== 'string' || !v.text || v.text.length > 2_000_000) throw new TypeError('text must be a string of at most 2,000,000 characters');
      return { type: 'text', text: v.text };
    default: throw new TypeError('Unknown input');
  }
}

/** A phone needs no programs' places on this computer, and no list of the sites the person allows. */
function forScreen(ctx: MainChannelCtx, info: BrowserInfo): BrowserInfo {
  if (!ctx.remote?.browserScreen?.()) return info;
  const plain = (b: BrowserInfo['browsers'][number]) => ({ ...b, executablePath: '' });
  return { ...info, browsers: info.browsers.map(plain), chosen: info.chosen && plain(info.chosen), settings: { ...info.settings, alwaysAllowedSites: [], alwaysAllowedFormSites: [] } };
}

export const browserChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.BROWSER_STATE, kind: 'handle',
    // WHY cachedState when the worker isn't up: a panel asking about a
    // conversation must never START the browser's worker just to hear "nothing".
    handler: async (payload, ctx) => {
      wire();
      const sessionId = str(payload?.sessionId, 'sessionId');
      const phone = ctx.remote?.browserScreen?.();
      if (phone) {
        hookGone(phone);
        (phonesAsking.get(sessionId) ?? phonesAsking.set(sessionId, new Map()).get(sessionId)!).set(phone.id, phone);
      }
      const client = getBrowserClient();
      if (!client.alive) return client.cachedState(sessionId);
      return client.command<BrowserSessionState>({ cmd: 'state', sessionId });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_INFO, kind: 'handle',
    handler: async (_payload, ctx) => { wire(); return forScreen(ctx, await getBrowserClient().command<BrowserInfo>({ cmd: 'info' })); },
  }),
  defineChannel({
    name: IPC.BROWSER_WATCH, kind: 'handle',
    handler: async (payload, ctx) => {
      wire();
      const sessionId = str(payload?.sessionId, 'sessionId');
      const sender = screenOf(ctx);
      if (!sender) return false;
      let ws = watchers.get(sessionId);
      if (!ws) { ws = new Map(); watchers.set(sessionId, ws); }
      // Asking again while already watching means its picture isn't arriving: stop the stream so it starts afresh.
      if (ws.has(sender.id) && streaming.delete(sessionId)) getBrowserClient().commandIfAlive({ cmd: 'unwatch', sessionId });
      const shown = ws.has(sender.id) ? undefined : lastFrame.get(sessionId);
      ws.set(sender.id, { sender, drawing: !!shown, next: null });
      if (shown) sender.send?.(IPC.BROWSER_FRAME, shown);
      hookGone(sender);
      showOn(sessionId, sender.id);
      // Only start a picture for a browser that's already running — watching
      // must never launch a browser by itself.
      if (getBrowserClient().alive && getBrowserClient().cachedState(sessionId)?.run === 'running') startStream(sessionId);
      return true;
    },
  }),
  defineChannel({
    name: IPC.BROWSER_UNWATCH, kind: 'handle',
    handler: (payload, ctx) => {
      const sessionId = str(payload?.sessionId, 'sessionId');
      const sender = screenOf(ctx);
      if (sender) unwatchSender(sessionId, sender.id);
      return true;
    },
  }),
  defineChannel({
    name: IPC.BROWSER_FRAME_ACK, kind: 'on',
    handler: (payload, ctx) => {
      const sessionId = str(payload?.sessionId, 'sessionId');
      const w = watchers.get(sessionId)?.get(screenOf(ctx)?.id ?? NaN);
      if (!w) return;
      if (w.next) {
        const frame = w.next;
        w.next = null;
        w.sender.send?.(IPC.BROWSER_FRAME, frame);
        return;
      }
      w.drawing = false;
      // The first screen to have drawn the newest picture asks the worker for another.
      if (unacked.delete(sessionId)) getBrowserClient().commandIfAlive({ cmd: 'ack', sessionId });
    },
  }),
  defineChannel({
    // Not desktopOnly: a phone answers this card like any approval card. Answers are a fixed list (ANSWERS)
    // and the Browser checks the prompt id is the one it is waiting on.
    name: IPC.BROWSER_ANSWER, kind: 'handle',
    peerAllowed: true, scope: 'session',
    // a watched chat's question is waiting in the browser of the device running it
    watched: forwarded<{ sessionId: string; promptId: string; answer: PromptAnswer }>(({ promptId, answer }) => ({ promptId, answer }), () => false),
    handler: async (payload) => {
      const answer = payload?.answer;
      if (!ANSWERS.includes(answer)) throw new TypeError('Unknown answer');
      const client = getBrowserClient();
      if (!client.alive) return false;
      return client.command<boolean>({ cmd: 'answer', sessionId: str(payload.sessionId, 'sessionId'), promptId: str(payload.promptId, 'promptId'), answer, note: cleanNote(payload.note) });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_OPEN_WINDOW_FOR_HANDOFF, kind: 'handle', desktopOnly: true,
    handler: (payload) => getBrowserClient().command<boolean>({ cmd: 'open-window-for-handoff', sessionId: str(payload?.sessionId, 'sessionId') }),
  }),
  defineChannel({
    name: IPC.BROWSER_SET_SHOW_WINDOW, kind: 'handle', desktopOnly: true,
    handler: (payload) => {
      if (typeof payload?.show !== 'boolean') throw new TypeError('show must be true or false');
      wire();
      return getBrowserClient().command<BrowserInfo>({ cmd: 'set-show-window', show: payload.show });
    },
  }),
  defineChannel({
    // A phone may only say that it read the explainer. The rest is validated in the worker (browser-settings.ts validatePatch).
    name: IPC.BROWSER_UPDATE_SETTINGS, kind: 'handle',
    handler: async (payload, ctx) => {
      wire();
      return forScreen(ctx, await getBrowserClient().command<BrowserInfo>({ cmd: 'update-settings', patch: ctx.remote?.browserScreen?.() ? { explainerSeen: true } : payload }));
    },
  }),
  defineChannel({
    name: IPC.BROWSER_REMOVE_SITE, kind: 'handle', desktopOnly: true,
    handler: (payload) => getBrowserClient().command<BrowserInfo>({ cmd: 'remove-site', host: str(payload?.host, 'host'), form: payload?.form === true }),
  }),
  defineChannel({
    name: IPC.BROWSER_CLEAR_SIGNINS, kind: 'handle', desktopOnly: true,
    handler: () => getBrowserClient().command<BrowserInfo>({ cmd: 'clear-signins' }),
  }),
  defineChannel({
    name: IPC.BROWSER_STOP, kind: 'handle', desktopOnly: true,
    handler: async () => {
      const client = getBrowserClient();
      if (!client.alive) return true;
      return client.command<boolean>({ cmd: 'stop' });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_CLOSE_SESSION, kind: 'handle', desktopOnly: true,
    handler: async (payload) => {
      const client = getBrowserClient();
      if (!client.alive) return true;
      return client.command<boolean>({ cmd: 'close-session', sessionId: str(payload?.sessionId, 'sessionId'), forget: false });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_DOWNLOAD, kind: 'handle',
    handler: async (_payload, ctx) => { wire(); return forScreen(ctx, await getBrowserClient().command<BrowserInfo>({ cmd: 'download' })); },
  }),
  defineChannel({
    name: IPC.BROWSER_CANCEL_DOWNLOAD, kind: 'handle',
    handler: async () => {
      const client = getBrowserClient();
      if (!client.alive) return true;
      return client.command<boolean>({ cmd: 'cancel-download' });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_CHECK_MY_CHROME, kind: 'handle', desktopOnly: true,
    handler: () => getBrowserClient().command<MyChromeCheck>({ cmd: 'check-my-chrome' }),
  }),
  defineChannel({
    name: IPC.BROWSER_OPEN, kind: 'handle',
    // The person browsing from the panel: this one MAY start the browser — they asked.
    handler: (raw) => {
      wire();
      const payload = raw as { sessionId?: unknown; nav?: unknown; address?: unknown; tab?: unknown; index?: unknown; dialog?: { id?: unknown; ok?: unknown; text?: unknown; closeTab?: unknown }; pick?: { id?: unknown; index?: unknown }; cancelDownload?: unknown } | undefined;
      const sessionId = str(payload?.sessionId, 'sessionId');
      if (payload && 'dialog' in payload) {
        if (typeof payload.dialog?.ok !== 'boolean') throw new TypeError('ok must be true or false');
        const text = payload.dialog.text;
        if (text !== undefined && (typeof text !== 'string' || text.length > 100_000)) throw new TypeError('text must be a string');
        return getBrowserClient().command<{ ok: boolean; error?: string }>({ cmd: 'open', sessionId, dialog: { id: idOf(payload.dialog.id), ok: payload.dialog.ok, ...(text === undefined ? {} : { text }), ...(payload.dialog.closeTab === true ? { closeTab: true } : {}) } });
      }
      if (payload && 'cancelDownload' in payload) {
        return getBrowserClient().command<{ ok: boolean; error?: string }>({ cmd: 'open', sessionId, cancelDownload: idOf(payload.cancelDownload) });
      }
      if (payload && 'pick' in payload) {
        return getBrowserClient().command<{ ok: boolean; error?: string }>({ cmd: 'open', sessionId, pick: { id: idOf(payload.pick?.id), index: num(payload.pick?.index, 'index') } });
      }
      if (payload && 'zoom' in payload) {
        // The panel's − / + / %: a percent, or 'auto' for the default.
        const zoom = payload.zoom === 'auto' ? 'auto' : Math.round(num(payload.zoom, 'zoom'));
        return getBrowserClient().command<{ ok: boolean; error?: string }>({ cmd: 'open', sessionId, zoom });
      }
      if (payload && 'tab' in payload) {
        const tab = TAB_ACTIONS.find((t) => t === payload.tab);
        if (!tab) throw new TypeError('Unknown tab action');
        const index = tab === 'new' ? undefined : Math.round(num(payload.index, 'index'));
        return getBrowserClient().command<{ ok: boolean; error?: string }>({ cmd: 'open', sessionId, tab, index });
      }
      if (payload && 'nav' in payload) {
        const nav = NAVS.find((n) => n === payload.nav);
        if (!nav) throw new TypeError('Unknown nav');
        return getBrowserClient().command<{ ok: boolean; error?: string }>({ cmd: 'open', sessionId, nav });
      }
      const address = payload?.address;
      if (typeof address !== 'string' || address.length > 4000) throw new TypeError('address must be a string');
      return getBrowserClient().command<{ ok: boolean; error?: string }>({ cmd: 'open', sessionId, address });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_INPUT, kind: 'on',
    // Never starts the worker: input only means something to a page that's open.
    handler: (payload, ctx) => {
      const sessionId = str(payload?.sessionId, 'sessionId');
      const event = inputEvent(payload?.event);
      getBrowserClient().commandIfAlive({ cmd: 'input', sessionId, event });
      // The page follows the screen being used. AFTER the event, whose point is a place on the old layout; a pointer
      // merely passing over the picture takes nothing.
      const id = screenOf(ctx)?.id;
      if (id !== undefined && !(event.type === 'mouse' && event.action !== 'up') && sizes.get(sessionId)?.now !== id && watchers.get(sessionId)?.has(id)) layOutFor(sessionId, id);
    },
  }),
  defineChannel({
    name: IPC.BROWSER_SELECTION, kind: 'handle',
    // Copy from the panel: the page's highlighted text. Never starts the worker.
    handler: async (payload) => {
      const sessionId = str(payload?.sessionId, 'sessionId');
      const client = getBrowserClient();
      if (!client.alive) return '';
      return client.command<string>({ cmd: 'selection', sessionId });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_CAPTURE, kind: 'handle',
    // "Ask about this" and the camera. Never starts the worker: there is no page to read without it.
    handler: async (payload) => {
      const sessionId = str(payload?.sessionId, 'sessionId');
      const client = getBrowserClient();
      if (!client.alive) throw new Error('No page is open.');
      return client.command<BrowserCapture>({ cmd: 'capture', sessionId, picture: payload?.picture === true });
    },
  }),
  defineChannel({
    name: IPC.BROWSER_VIEW_SIZE, kind: 'on',
    handler: (payload, ctx) => {
      const sessionId = str(payload?.sessionId, 'sessionId');
      const want = { width: num(payload?.width, 'width'), height: num(payload?.height, 'height'), phone: !!ctx.remote?.browserScreen?.() && payload?.phone === true };
      const sender = screenOf(ctx);
      if (!sender) return;
      hookGone(sender);
      (sizes.get(sessionId) ?? sizes.set(sessionId, { of: new Map(), now: null }).get(sessionId)!).of.set(sender.id, want);
      showOn(sessionId, sender.id);
    },
  }),
];

/** Called once at startup so state pushes reach windows from the first tool call. */
export function wireBrowserPushes(): void { wire(); }
