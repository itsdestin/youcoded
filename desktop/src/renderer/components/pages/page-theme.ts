// Theme delivery for a framed page. The frame is opaque-origin and inherits nothing, so the
// host copies a FIXED list of tokens (not every :root property, which would expose host
// internals) into the document and again by postMessage on change, without rebuilding it.

import { PAGES_SOLID_ATTR } from '../../themes/look-overrides';
import { PAGE_KIT_JS } from './page-kit';
import { PAGE_AUTOMATION_MESSAGE, PAGE_AUTOMATION_RESULT_MESSAGE, PAGE_AUTOMATIONS_STATE_MESSAGE } from './page-automations-host';
import { MAX_PAGE_PROGRAM_INPUT, MAX_PAGE_SESSION_PROMPT, PAGE_CHATS_REFUSED, PAGE_INBOX_REFUSED, PAGE_PROGRAM_REFUSED, PAGE_SESSION_HIDDEN_CHARS, PAGE_SESSION_REFUSED } from '../../../shared/pages-types';

const PAGE_THEME_TOKENS: readonly string[] = [
  'canvas', 'panel', 'inset', 'well',
  'accent', 'on-accent',
  'fg', 'fg-2', 'fg-dim', 'fg-muted', 'fg-faint',
  'edge', 'edge-dim',
  'link', 'link-hover',
  'destructive', 'destructive-fg', 'on-destructive',
  // The theme's contrast-safe warning amber.
  'warning-fg',
  // A chat's tags name a tag colour slot; the page paints var(--tag-amber).
  'tag-red', 'tag-orange', 'tag-amber', 'tag-green', 'tag-teal', 'tag-blue', 'tag-indigo', 'tag-purple', 'tag-pink', 'tag-gray',
  'radius', 'radius-sm', 'radius-md', 'radius-lg', 'radius-xl', 'radius-full',
  'font-sans', 'font-mono',
];

export const PAGE_THEME_MESSAGE = 'youcoded:theme';
export const PAGE_DATA_SET_MESSAGE = 'youcoded:data:set';
/** The frame has focus, so the host never sees Esc. */
export const PAGE_ESC_MESSAGE = 'youcoded:esc';
/** Host → page: saved data changed underneath (sync, another window); fires `youcoded.onData`. */
export const PAGE_DATA_MESSAGE = 'youcoded:data';
/** Page → host: a pop-up or download the sandbox drops (page-blocked.tsx says so). */
export const PAGE_BLOCKED_MESSAGE = 'youcoded:blocked';
/** Copy: `{ id, text }` → `{ id, result: { ok } }`. The frame may not write the clipboard itself. */
export const PAGE_COPY_MESSAGE = 'youcoded:copy';
export const PAGE_COPY_RESULT_MESSAGE = 'youcoded:copy:result';
/** The longest text a page may put on the clipboard. */
export const MAX_PAGE_COPY = 1_000_000;
/** Carried by every copy request from the bootstrap, which sends one only after a press inside the page.
 *  WHY: copying is for a press inside the page, and the bootstrap is where that press is seen. */
export const PAGE_COPY_KEY = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join('');
/** Host → page: the refresh button. */
export const PAGE_REFRESH_MESSAGE = 'youcoded:refresh';
export const PAGE_LISTENS_REFRESH_MESSAGE = 'youcoded:listens-refresh';
/** Page → host: `youcoded.fetch`, with its own request id. */
export const PAGE_FETCH_MESSAGE = 'youcoded:fetch';
export const PAGE_FETCH_RESULT_MESSAGE = 'youcoded:fetch:result';
/** Plaid request and result. A refusal is a normal answer, not a thrown error. */
/** A page's files (pages-finish step 2): one request kind, one answer kind. */
export const PAGE_FILES_MESSAGE = 'youcoded:files';
export const PAGE_FILES_RESULT_MESSAGE = 'youcoded:files:result';
export const PAGE_PLAID_MESSAGE = 'youcoded:plaid';
export const PAGE_PLAID_RESULT_MESSAGE = 'youcoded:plaid:result';
/** Live socket: open/send/close by the page's own socket id; one event kind back. */
export const PAGE_SOCKET_OPEN_MESSAGE = 'youcoded:socket:open';
export const PAGE_SOCKET_SEND_MESSAGE = 'youcoded:socket:send';
export const PAGE_SOCKET_CLOSE_MESSAGE = 'youcoded:socket:close';
export const PAGE_SOCKET_EVENT_MESSAGE = 'youcoded:socket:event';
/** Camera video: start/stop/ack; state and pictures (ImageBitmap, transferred) back. */
export const PAGE_VIDEO_START_MESSAGE = 'youcoded:video:start';
export const PAGE_VIDEO_STOP_MESSAGE = 'youcoded:video:stop';
export const PAGE_VIDEO_ACK_MESSAGE = 'youcoded:video:ack';
export const PAGE_VIDEO_EVENT_MESSAGE = 'youcoded:video:event';
/** Page → host: `{ url }` — open this address in the browser (pages-finish step 1). The
 *  host decides whether to open it at once or ask first (shared/page-open-rule.ts); the
 *  page hears nothing back, so it cannot tell which. */
export const PAGE_OPEN_MESSAGE = 'youcoded:open';
/**
 * Start session: `{ id, prompt, project? }` → `{ id, result: { ok } }` once the window is
 * open (the person still presses Start).
 */
export const PAGE_SESSION_START_MESSAGE = 'youcoded:session:start';
export const PAGE_SESSION_START_RESULT_MESSAGE = 'youcoded:session:start:result';
/** Chats: `{ id, request: { op, … } }` → `{ id, result: { ok, … } }`. */
export const PAGE_CHATS_MESSAGE = 'youcoded:chats';
export const PAGE_CHATS_RESULT_MESSAGE = 'youcoded:chats:result';
export const PAGE_INBOX_MESSAGE = 'youcoded:inbox';
export const PAGE_INBOX_RESULT_MESSAGE = 'youcoded:inbox:result';
/** Programs: `{ id, file, input }` → `{ id, result }`. */
export const PAGE_PROGRAM_MESSAGE = 'youcoded:program';
export const PAGE_PROGRAM_RESULT_MESSAGE = 'youcoded:program:result';
const PAGE_THEME_STYLE_ID = 'youcoded-theme';

/**
 * EXACTLY the condition under which globals.css and float-chrome.css make `.screen-pane`
 * see-through, so a transparent page always sits on glass. The frame cannot see host attributes.
 */
export function paneIsGlass(root: HTMLElement = document.documentElement, body: HTMLElement = document.body): boolean {
  const style = body.getAttribute('data-chrome-style');
  // The Appearance switch "Show theme background behind pages" is mirrored onto <html> as
  // PAGES_SOLID_ATTR (present = off), so observers already watching see it change.
  return root.hasAttribute('data-wallpaper') && !root.hasAttribute(PAGES_SOLID_ATTR) && (style === 'floating' || style === 'float');
}


export const PAGE_SEE_THROUGH_ATTR = 'data-yc-see-through';

/** The theme as one `:root` rule. Unset tokens are skipped so a page's `var(--x, …)` fallback applies. */
export function readThemeCss(root: HTMLElement = document.documentElement, seeThrough = false): string {
  const cs = getComputedStyle(root);
  const lines: string[] = [];
  for (const t of PAGE_THEME_TOKENS) {
    const v = cs.getPropertyValue(`--${t}`).trim();
    if (v) lines.push(`--${t}: ${v};`);
  }
  // Glass density, only for a see-through page drawing the app's card recipe.
  if (seeThrough) {
    const op = Number.parseFloat(cs.getPropertyValue('--panels-opacity'));
    lines.push(`--panels-opacity: ${Number.isFinite(op) ? op : 1};`);
  }
  // So native controls inside the frame follow the theme.
  const scheme = cs.getPropertyValue('color-scheme').trim() || cs.colorScheme;
  if (scheme) lines.push(`color-scheme: ${scheme};`);
  return `:root { ${lines.join(' ')} }`;
}

/**
 * Runs INSIDE the page (stringified, so dependency-free): applies posted themes and defines
 * `window.youcoded`, with saved data baked in before the page's scripts run. WHY the guards:
 * only the host may post to it (`e.source !== parent` is dropped), and answers must match this
 * bootstrap's own request ids, so a forged result resolves nothing.
 */
/** What a page's approved files lines allow, for its `youcoded.files`. */
interface FilesAbility { levels: string[]; read: boolean; write: boolean }

function bootstrap(dataJson: string, devicesJson = '{}', canStartSession = false, chatsAccess: 'none' | 'lookup' | 'full' = 'none', programFiles: readonly string[] = [], files: FilesAbility | null = null, inboxAllowed = false): string {
  return `(function(){
  var ID = ${JSON.stringify(PAGE_THEME_STYLE_ID)};
  var THEME = ${JSON.stringify(PAGE_THEME_MESSAGE)};
  var SET = ${JSON.stringify(PAGE_DATA_SET_MESSAGE)};
  var ESC = ${JSON.stringify(PAGE_ESC_MESSAGE)};
  var DATA = ${JSON.stringify(PAGE_DATA_MESSAGE)};
  var REFRESH = ${JSON.stringify(PAGE_REFRESH_MESSAGE)};
  var LISTENS = ${JSON.stringify(PAGE_LISTENS_REFRESH_MESSAGE)};
  var FETCH = ${JSON.stringify(PAGE_FETCH_MESSAGE)};
  var RESULT = ${JSON.stringify(PAGE_FETCH_RESULT_MESSAGE)};
  var FILES = ${JSON.stringify(PAGE_FILES_MESSAGE)};
  var FILES_RESULT = ${JSON.stringify(PAGE_FILES_RESULT_MESSAGE)};
  var FILE_ABILITY = ${JSON.stringify(files)};
  var PLAID = ${JSON.stringify(PAGE_PLAID_MESSAGE)};
  var PLAID_RESULT = ${JSON.stringify(PAGE_PLAID_RESULT_MESSAGE)};
  var S_OPEN = ${JSON.stringify(PAGE_SOCKET_OPEN_MESSAGE)};
  var S_SEND = ${JSON.stringify(PAGE_SOCKET_SEND_MESSAGE)};
  var S_CLOSE = ${JSON.stringify(PAGE_SOCKET_CLOSE_MESSAGE)};
  var S_EVENT = ${JSON.stringify(PAGE_SOCKET_EVENT_MESSAGE)};
  var V_START = ${JSON.stringify(PAGE_VIDEO_START_MESSAGE)};
  var V_STOP = ${JSON.stringify(PAGE_VIDEO_STOP_MESSAGE)};
  var V_ACK = ${JSON.stringify(PAGE_VIDEO_ACK_MESSAGE)};
  var V_EVENT = ${JSON.stringify(PAGE_VIDEO_EVENT_MESSAGE)};
  var OPEN = ${JSON.stringify(PAGE_OPEN_MESSAGE)};
  var BLOCKED = ${JSON.stringify(PAGE_BLOCKED_MESSAGE)};
  var COPY = ${JSON.stringify(PAGE_COPY_MESSAGE)};
  var COPY_RESULT = ${JSON.stringify(PAGE_COPY_RESULT_MESSAGE)};
  var COPY_KEY = ${JSON.stringify(PAGE_COPY_KEY)};
  // Out of the page before any of its own code runs, so nothing there can read the key; and the parent window and the
  // press flag are taken now, before the page can stand something else in their place.
  try { document.currentScript.remove(); } catch (e) {}
  var hostWindow = parent;
  var pressed = function () { return false; };
  try {
    var userPress = window.navigator.userActivation;
    var flag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(userPress), 'isActive');
    pressed = flag && flag.get ? flag.get.bind(userPress) : function () { return userPress.isActive; };
  } catch (e) {}
  var SESSION = ${JSON.stringify(PAGE_SESSION_START_MESSAGE)};
  var SESSION_RESULT = ${JSON.stringify(PAGE_SESSION_START_RESULT_MESSAGE)};
  var MAX_PROMPT = ${MAX_PAGE_SESSION_PROMPT};
  var HIDDEN = new RegExp(${JSON.stringify(PAGE_SESSION_HIDDEN_CHARS.source)}, 'u');
  var REFUSED = ${JSON.stringify(PAGE_SESSION_REFUSED)};
  var CHATS = ${JSON.stringify(PAGE_CHATS_MESSAGE)};
  var CHATS_RESULT = ${JSON.stringify(PAGE_CHATS_RESULT_MESSAGE)};
  var CHATS_REFUSED = ${JSON.stringify(PAGE_CHATS_REFUSED)};
  var INBOX = ${JSON.stringify(PAGE_INBOX_MESSAGE)};
  var INBOX_RESULT = ${JSON.stringify(PAGE_INBOX_RESULT_MESSAGE)};
  var INBOX_REFUSED = ${JSON.stringify(PAGE_INBOX_REFUSED)};
  var PROGRAM = ${JSON.stringify(PAGE_PROGRAM_MESSAGE)};
  var PROGRAM_RESULT = ${JSON.stringify(PAGE_PROGRAM_RESULT_MESSAGE)};
  var PROGRAM_REFUSED = ${JSON.stringify(PAGE_PROGRAM_REFUSED)};
  var PROGRAM_FILES = ${JSON.stringify(programFiles)};
  var MAX_PROGRAM_INPUT = ${MAX_PAGE_PROGRAM_INPUT};
  var videos = {};
  var videoSeq = 0;
  var sockets = {};
  var socketSeq = 0;
  var subs = [];
  var refreshSubs = [];
  var waiting = {};
  var seq = 0;
  function call(list, arg) {
    for (var i = 0; i < list.length; i++) { try { list[i](arg); } catch (err) {} }
  }
  window.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    // WHY wait one tick: a page's own Escape handler (closing its pop-up) may be registered after this one, so it has not run yet.
    // If it called preventDefault (or stopped the key before it got here) the page used the key, and the app must not ALSO leave the
    // view (ux review 2, U1). A page that ignores Escape still leaves as before.
    setTimeout(function () {
      if (e.defaultPrevented) return;
      try { parent.postMessage({ type: ESC }, '*'); } catch (err) {}
    }, 0);
  });
  // Opening a website (pages-finish step 1). The frame no longer has popups at all,
  // so links and window.open come here and the APP decides: open at once for a site
  // the person already allowed, otherwise "Open this website?". Only http(s) and
  // mailto: travel; the host checks every address again.
  function askOpen(url) {
    if (url === undefined || url === null || String(url) === '') return;
    try { parent.postMessage({ type: OPEN, url: new URL(String(url), document.baseURI).href }, '*'); } catch (e) {}
  }
  try { window.open = function (url) { askOpen(url); return null; }; } catch (e) {}
  // Pop-ups and downloads the sandbox drops without a word: answered as before, but the app is told.
  function blocked(kind, text) {
    try { parent.postMessage({ type: BLOCKED, kind: kind, text: String(text === undefined || text === null ? '' : text).slice(0, 200) }, '*'); } catch (e) {}
  }
  try {
    window.alert = function (t) { blocked('alert', t); };
    window.confirm = function (t) { blocked('confirm', t); return false; };
    window.prompt = function (t) { blocked('prompt', t); return null; };
    window.print = function () { blocked('print', ''); };
  } catch (e) {}
  // A script error otherwise leaves a page blank or dead with nothing said: the app is told the first one.
  var crashed = false;
  function crash(what) {
    var text = String(what || '');
    if (crashed || !text || text.indexOf('ResizeObserver loop') >= 0) return;
    crashed = true;
    blocked('error', text);
  }
  window.addEventListener('error', function (e) { if (e && e.message) crash(e.message); });
  window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason; crash(r && r.message ? r.message : r); });
  // The frame is not allowed the clipboard, so a page's usual Copy call asks the app, which copies only after a press.
  try {
    var nav = window.navigator;
    var writeText = function (text) {
      return new Promise(function (resolve, reject) {
        if (!pressed()) { reject(new Error('Copying works only when the person presses something on the page.')); return; }
        var id = 'w' + (++seq);
        waiting[id] = { resolve: resolve, reject: reject, copy: true };
        try { hostWindow.postMessage({ type: COPY, id: id, text: String(text), key: COPY_KEY }, '*'); }
        catch (e) { delete waiting[id]; reject(new Error('This page could not reach YouCoded.')); }
      });
    };
    if (!nav.clipboard) Object.defineProperty(nav, 'clipboard', { value: {}, configurable: true });
    Object.defineProperty(nav.clipboard, 'writeText', { value: writeText, configurable: true, writable: true });
  } catch (e) {}
  try {
    // A download link the page builds and clicks without adding it: its click never reaches the window.
    var nativeClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (!this.isConnected && this.hasAttribute('download')) blocked('download', this.getAttribute('download'));
      return nativeClick.call(this);
    };
  } catch (e) {}
  // A link the page did not handle itself: never followed inside the frame (that
  // would replace the page, and the address could carry what the page knows).
  // Bubble phase on window, so a page that handles its own clicks (preventDefault)
  // keeps them; a page that stops the click entirely is caught by the app's
  // frame-navigation guard instead.
  window.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0) return;
    var link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!link) return;
    var href = link.href;
    if (!/^(https?:|mailto:)/i.test(href)) {
      if (link.hasAttribute('download')) { e.preventDefault(); blocked('download', link.getAttribute('download')); }
      return;
    }
    e.preventDefault();
    askOpen(href);
  });
  window.youcoded = {
    data: ${dataJson},
    /** Ask the app to open an address in the browser. */
    open: function (url) { askOpen(url); },
    // Home-device deck, Q-address: the page suggested an address but the
    // person may have allowed another, so the page asks here where its device
    // is. Only ALLOWED devices appear; a page waiting for a yes sees none.
    devices: ${devicesJson},
    save: function (data) { window.youcoded.data = data; try { parent.postMessage({ type: SET, data: data }, '*'); } catch (e) {} },
    onData: function (cb) { if (typeof cb === 'function') subs.push(cb); },
    onRefresh: function (cb) { if (typeof cb !== 'function') return; refreshSubs.push(cb); try { parent.postMessage({ type: LISTENS }, '*'); } catch (e) {} },
    // A live connection to the page's approved home device. The host owns the
    // real one; this is a handle. Every 'open' is a fresh connection: wait for
    // the device's own "logged in" reply in onMessages before subscribing, and
    // subscribe again after every 'open'. send() is refused unless 'open'.
    socket: function (url, opts) {
      var o = opts || {};
      var id = 's' + (++socketSeq);
      var rec = { state: 'connecting', onState: o.onState, onMessages: o.onMessages };
      sockets[id] = rec;
      try { parent.postMessage({ type: S_OPEN, id: id, url: String(url) }, '*'); }
      catch (e) { rec.state = 'closed'; delete sockets[id]; }
      return {
        send: function (text) {
          if (rec.state !== 'open' || typeof text !== 'string') return false;
          try { parent.postMessage({ type: S_SEND, id: id, text: text }, '*'); return true; } catch (e) { return false; }
        },
        close: function () {
          if (!sockets[id]) return;
          delete sockets[id];
          rec.state = 'closed';
          try { parent.postMessage({ type: S_CLOSE, id: id }, '*'); } catch (e) {}
        }
      };
    },
    // Live camera video, played by the app: the page names a device connection and
    // a camera, and gets PICTURES (ImageBitmaps) — never an address or a stream.
    // onFrame(bitmap, ack): draw it on a canvas, then call ack() to ask for the next.
    // onState('starting' | 'playing' | 'stopped', why). stop() ends it.
    video: function (connection, target, opts) {
      var o = opts || {};
      var id = 'v' + (++videoSeq);
      var rec = { state: 'starting', onFrame: o.onFrame, onState: o.onState };
      videos[id] = rec;
      try { parent.postMessage({ type: V_START, id: id, connection: String(connection), target: String(target) }, '*'); }
      catch (e) { rec.state = 'stopped'; delete videos[id]; }
      return {
        stop: function () {
          if (!videos[id]) return;
          delete videos[id];
          rec.state = 'stopped';
          try { parent.postMessage({ type: V_STOP, id: id }, '*'); } catch (e) {}
        }
      };
    },
    // Bank balances through Plaid, done by the app (main/pages/plaid.ts). Ask for
    // { op: 'status' | 'connect' | 'accounts' (live?) | 'reconnect' | 'remove' (itemId) }.
    // Always resolves with { ok, op, items } or { ok: false, op, code, message }.
    plaid: function (request) {
      return new Promise(function (resolve) {
        var id = 'p' + (++seq);
        waiting[id] = { resolve: resolve, reject: resolve, plaid: true };
        try { parent.postMessage({ type: PLAID, id: id, request: request }, '*'); }
        catch (e) { delete waiting[id]; resolve({ ok: false, op: request && request.op, code: 'UNAVAILABLE', message: 'This page could not reach YouCoded.' }); }
      });
    },
    fetch: function (url, opts) {
      return new Promise(function (resolve, reject) {
        var o = opts || {};
        var id = 'f' + (++seq);
        waiting[id] = { resolve: resolve, reject: reject };
        try {
          parent.postMessage({
            type: FETCH, id: id, url: String(url),
            method: o.method, headers: o.headers, body: o.body, as: o.as, socket: o.socket
          }, '*');
        } catch (e) {
          delete waiting[id];
          reject(new Error('This page could not reach YouCoded.'));
        }
      });
    }
  };
  // Page start session (spec 2026-10-14, §2). WHY only when declared: a page
  // feature-detects it (typeof … === 'function') and keeps its own fallback —
  // Frontier Lab's copy box — on an app or a manifest without it. Always
  // resolves { ok }; an empty or runaway message never reaches the host. The
  // host checks all of this again, because page code can post on its own.
  // A refusal carries a plain reason for the page's author (review F1/F2).
  if (${canStartSession ? 'true' : 'false'}) {
    window.youcoded.startSession = function (opts) {
      return new Promise(function (resolve) {
        var o = opts || {};
        var prompt = o.prompt;
        var no = function (reason) { resolve({ ok: false, reason: reason }); };
        // WHY a real click (review F2, Destin chose no rate limits): only a
        // press inside the page may open the window, so a page cannot open it
        // on a timer or reopen it straight after Cancel — the same "you press
        // it yourself" the Start button already asks for. The browser sets
        // this; page code cannot fake it. An engine without it counts as no click.
        var ua = window.navigator && window.navigator.userActivation;
        if (!ua || !ua.isActive) { no(REFUSED.noClick); return; }
        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) { no(REFUSED.badMessage); return; }
        if (HIDDEN.test(prompt)) { no(REFUSED.hidden); return; }
        var id = 'n' + (++seq);
        waiting[id] = { resolve: resolve, reject: resolve, session: true };
        var msg = { type: SESSION, id: id, prompt: prompt };
        if (typeof o.project === 'string' && o.project) msg.project = o.project;
        try { parent.postMessage(msg, '*'); }
        catch (e) { delete waiting[id]; no(REFUSED.closed); }
      });
    };
  }
  // Page chats (spec 2026-10-16). WHY only when approved: a page feature-detects it (youcoded.chats) and keeps its
  // own fallback on an app or a manifest without it. Always resolves { ok, ... }; the host checks the approval,
  // the scope and the click again, because page code can post on its own. Reading and opening need a lookup
  // line; setTag / setNote / setMark exist only with access "full".
  if (${chatsAccess === 'none' ? 'false' : 'true'}) {
    var chatCall = function (request, needsClick) {
      return new Promise(function (resolve) {
        var no = function (reason) { resolve({ ok: false, reason: reason }); };
        if (needsClick) {
          // WHY a real click: a page cannot open a chat on a timer (the same rule as startSession).
          var ua = window.navigator && window.navigator.userActivation;
          if (!ua || !ua.isActive) { no(CHATS_REFUSED.noClick); return; }
        }
        var id = 'c' + (++seq);
        waiting[id] = { resolve: resolve, reject: resolve, chats: true };
        try { parent.postMessage({ type: CHATS, id: id, request: request }, '*'); }
        catch (e) { delete waiting[id]; no(CHATS_REFUSED.closed); }
      });
    };
    window.youcoded.chats = {
      list: function () { return chatCall({ op: 'list' }, false); },
      resume: function (chat) { return chatCall({ op: 'resume', chat: String(chat) }, true); }
    };
    if (${chatsAccess === 'full' ? 'true' : 'false'}) {
      window.youcoded.chats.setTag = function (chat, tag, on) { return chatCall({ op: 'setTag', chat: String(chat), tag: String(tag), on: !!on }, false); };
      window.youcoded.chats.setNote = function (chat, text) { return chatCall({ op: 'setNote', chat: String(chat), text: String(text) }, false); };
      window.youcoded.chats.setMark = function (chat, mark, on) { return chatCall({ op: 'setMark', chat: String(chat), mark: String(mark), on: !!on }, false); };
    }
  }
  // What is waiting on the Inbox: read only, and only when approved, so a page can feature-detect it.
  if (${inboxAllowed ? 'true' : 'false'}) {
    window.youcoded.inbox = {
      list: function () {
        return new Promise(function (resolve) {
          var id = 'i' + (++seq);
          waiting[id] = { resolve: resolve, reject: resolve, inbox: true };
          try { parent.postMessage({ type: INBOX, id: id }, '*'); }
          catch (e) { delete waiting[id]; resolve({ ok: false, reason: INBOX_REFUSED.closed }); }
        });
      }
    };
  }
  // Automations linked to this page (pages-finish step 4). A page can start one (by its name or id), send an
  // event, and read their states. A button marked data-yc-automation="Name" does all of it by itself: a
  // press starts it, it shows a spinner while it runs and the orange dot while it waits for the person,
  // and it greys out with the reason at its daily limit. The app checks the link to this page on every call.
  var AUTO = ${JSON.stringify(PAGE_AUTOMATION_MESSAGE)};
  var AUTO_RESULT = ${JSON.stringify(PAGE_AUTOMATION_RESULT_MESSAGE)};
  var AUTO_STATE = ${JSON.stringify(PAGE_AUTOMATIONS_STATE_MESSAGE)};
  var jobStates = [];
  var jobListeners = [];
  var jobSeq = 0;
  var jobAsked = false;
  // WHY asked for only when the page uses it (a marked button, or a call below): a page with no
  // automations sends the app nothing extra. After that the app sends every change by itself.
  function jobAsk() { if (!jobAsked) { jobAsked = true; jobCall({ op: 'list' }); } }
  function jobCall(body) {
    return new Promise(function (resolve) {
      // Its own numbering ('a…'), so these calls never shift the ids of the page's other requests.
      var id = 'a' + (++jobSeq);
      body.type = AUTO; body.id = id;
      waiting[id] = { resolve: resolve, reject: resolve, automation: true };
      try { parent.postMessage(body, '*'); }
      catch (e) { delete waiting[id]; resolve({ ok: false, message: 'The page was closed.' }); }
    });
  }
  function jobFind(key) {
    for (var i = 0; i < jobStates.length; i++) if (jobStates[i].id === key || jobStates[i].name === key) return jobStates[i];
    return null;
  }
  function jobPaint() {
    var els = document.querySelectorAll('[data-yc-automation]');
    for (var i = 0; i < els.length; i++) {
      var job = jobFind(els[i].getAttribute('data-yc-automation'));
      var state = job ? job.state : 'idle';
      els[i].setAttribute('data-yc-run', state);
      // Greyed while it cannot be started; the reason is the button's hover text.
      els[i].disabled = state === 'limit' || state === 'running';
      if (job && job.message) els[i].title = job.message; else els[i].removeAttribute('title');
    }
  }
  window.youcoded.automations = {
    list: function () { jobAsk(); return jobStates.slice(); },
    run: function (job) { return jobCall({ op: 'run', job: String(job) }); },
    event: function (name, data) {
      var text = data === undefined ? undefined : (typeof data === 'string' ? data : JSON.stringify(data));
      return jobCall({ op: 'event', event: String(name), data: text });
    },
    onChange: function (cb) { if (typeof cb === 'function') { jobListeners.push(cb); jobAsk(); } }
  };
  // WHY the check: a page shown without a real document (a test frame) has nothing to listen on.
  if (document.addEventListener) document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-yc-automation]') : null;
    if (!el || el.disabled) return;
    window.youcoded.automations.run(el.getAttribute('data-yc-automation'));
  });
  var jobMarked = function () { if (document.querySelector && document.querySelector('[data-yc-automation]')) jobAsk(); };
  if (document.readyState === 'loading' && document.addEventListener) document.addEventListener('DOMContentLoaded', jobMarked);
  else jobMarked();
  // Page programs (spec 2026-10-16): only the files with an approved line. The host and main check again, and
  // main also checks that the file is still the one that was approved.
  if (PROGRAM_FILES.length) {
    window.youcoded.program = {
      run: function (file, input) {
        return new Promise(function (resolve) {
          var no = function (reason) { resolve({ ok: false, reason: reason }); };
          if (typeof file !== 'string' || PROGRAM_FILES.indexOf(file) < 0) { no(PROGRAM_REFUSED.notAllowed); return; }
          var text = input === undefined ? '' : input;
          if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_PROGRAM_INPUT) { no(PROGRAM_REFUSED.badRequest); return; }
          var id = 'g' + (++seq);
          waiting[id] = { resolve: resolve, reject: resolve, program: true };
          try { parent.postMessage({ type: PROGRAM, id: id, file: file, input: text }, '*'); }
          catch (e) { delete waiting[id]; no(PROGRAM_REFUSED.closed); }
        });
      }
    };
  }
  // A page's files (pages-finish step 2). WHY only the calls its approved lines allow: a page
  // feature-detects them. Every call resolves { ok, ... }, never throws; the host and main check
  // the approval, level and access again on every call, because page code can post on its own.
  // Contents travel as text, or as base64 for bytes (turned back into a Uint8Array here).
  if (FILE_ABILITY) {
    var toBase64 = function (data) {
      var bytes = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
      if (!bytes) return null;
      var s = '';
      for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    };
    var payload = function (data) {
      if (typeof data === 'string') return { data: data, encoding: 'text' };
      var b = toBase64(data);
      return b === null ? null : { data: b, encoding: 'base64' };
    };
    var fileCall = function (request, needsClick) {
      return new Promise(function (resolve) {
        var no = function (message) { resolve({ ok: false, code: 'BAD_REQUEST', message: message }); };
        if (needsClick) {
          // WHY a real click: an Open or Save window never appears on a timer.
          var ua = window.navigator && window.navigator.userActivation;
          if (!ua || !ua.isActive) { no('Open and Save windows open only when the person presses something on the page.'); return; }
        }
        var id = 'l' + (++seq);
        waiting[id] = { resolve: resolve, reject: resolve, files: true, bytes: request.as === 'base64' };
        try { parent.postMessage({ type: FILES, id: id, request: request }, '*'); }
        catch (e) { delete waiting[id]; no('This page could not reach YouCoded.'); }
      });
    };
    var withData = function (request, data) {
      var p = payload(data);
      if (!p) return Promise.resolve({ ok: false, code: 'BAD_REQUEST', message: 'Contents must be text, a Uint8Array or an ArrayBuffer.' });
      request.data = p.data; request.encoding = p.encoding;
      return fileCall(request, false);
    };
    var encodingOf = function (o) { return o && o.as === 'bytes' ? 'base64' : 'text'; };
    window.youcoded.files = {
      pick: function (o) { o = o || {}; return fileCall({ op: 'pick', types: o.types, multiple: !!o.multiple }, true); },
      read: function (handle, o) { return fileCall({ op: 'read', handle: String(handle), as: encodingOf(o) }, false); }
    };
    var F = window.youcoded.files;
    if (FILE_ABILITY.write) {
      F.save = function (handle, data) { return withData({ op: 'save', handle: String(handle) }, data); };
      F.saveAs = function (o) {
        o = o || {};
        var p = payload(o.data === undefined ? '' : o.data);
        if (!p) return Promise.resolve({ ok: false, code: 'BAD_REQUEST', message: 'Contents must be text, a Uint8Array or an ArrayBuffer.' });
        return fileCall({ op: 'saveAs', suggestedName: String(o.suggestedName || 'Untitled'), types: o.types, data: p.data, encoding: p.encoding }, true);
      };
    }
    if (FILE_ABILITY.levels.indexOf('remember') >= 0) F.recent = function () { return fileCall({ op: 'recent' }, false); };
    if (FILE_ABILITY.levels.indexOf('folder') >= 0 || FILE_ABILITY.levels.indexOf('all') >= 0) {
      F.list = function (p) { return fileCall({ op: 'list', path: String(p || '') }, false); };
      F.readPath = function (p, o) { return fileCall({ op: 'readPath', path: String(p), as: encodingOf(o) }, false); };
      if (FILE_ABILITY.write) {
        F.writePath = function (p, data, o) { return withData({ op: 'writePath', path: String(p), replace: !!(o && o.replace) }, data); };
        F.remove = function (p) { return fileCall({ op: 'remove', path: String(p) }, false); };
        F.makeFolder = function (p) { return fileCall({ op: 'makeFolder', path: String(p) }, false); };
      }
    }
  }
  window.addEventListener('message', function (e) {
    if (e.source !== parent) return;
    var d = e && e.data;
    if (!d) return;
    if (d.type === THEME && typeof d.css === 'string') {
      var el = document.getElementById(ID);
      if (!el) { el = document.createElement('style'); el.id = ID; document.head.appendChild(el); }
      el.textContent = d.css;
      // The host says whether the app's pane behind this page is glass (and the
      // person has not switched it off): the page turns see-through with it, live.
      document.documentElement.toggleAttribute(${JSON.stringify(PAGE_SEE_THROUGH_ATTR)}, d.seeThrough === true);
      return;
    }
    if (d.type === S_EVENT && typeof d.id === 'string') {
      // Matched by this page's own id: a forged event for an id it never made resolves nothing.
      var sr = sockets[d.id];
      if (!sr) return;
      if (d.kind === 'state' && typeof d.state === 'string') {
        sr.state = d.state;
        if (d.state === 'closed') delete sockets[d.id];
        if (typeof sr.onState === 'function') { try { sr.onState(d.state, typeof d.why === 'string' ? d.why : undefined); } catch (err) {} }
      } else if (d.kind === 'messages' && Array.isArray(d.texts) && typeof sr.onMessages === 'function') {
        try { sr.onMessages(d.texts.filter(function (t) { return typeof t === 'string'; })); } catch (err) {}
      }
      return;
    }
    if (d.type === V_EVENT && typeof d.id === 'string') {
      // Matched by this page's own id: a forged event for an id it never made resolves nothing.
      var vr = videos[d.id];
      if (!vr) { if (d.bitmap && typeof d.bitmap.close === 'function') { try { d.bitmap.close(); } catch (err) {} } return; }
      if (d.kind === 'state' && typeof d.state === 'string') {
        vr.state = d.state;
        if (d.state === 'stopped') delete videos[d.id];
        if (typeof vr.onState === 'function') { try { vr.onState(d.state, typeof d.why === 'string' ? d.why : undefined); } catch (err) {} }
      } else if (d.kind === 'frame' && d.bitmap) {
        var vn = d.n, finished = false;
        var release = function () { if (finished) return; finished = true; try { parent.postMessage({ type: V_ACK, id: d.id, n: vn }, '*'); } catch (err) {} };
        if (typeof vr.onFrame === 'function') { try { vr.onFrame(d.bitmap, release); } catch (err) { release(); } }
        else { try { d.bitmap.close(); } catch (err) {} release(); }
      }
      return;
    }
    if (d.type === COPY_RESULT) {
      var cp = waiting[d.id];
      if (!cp || !cp.copy) return;
      delete waiting[d.id];
      if (d.result && d.result.ok === true) cp.resolve(); else cp.reject(new Error('The text could not be copied.'));
      return;
    }
    if (d.type === DATA) { window.youcoded.data = d.data; call(subs, d.data); return; }
    if (d.type === REFRESH) { call(refreshSubs); return; }
    if (d.type === SESSION_RESULT) {
      // Matched by this page's own id, like every other answer.
      var sp = waiting[d.id];
      if (!sp || !sp.session) return;
      delete waiting[d.id];
      var ok = !!(d.result && d.result.ok === true);
      sp.resolve(ok ? { ok: true } : { ok: false, reason: d.result && typeof d.result.reason === 'string' ? d.result.reason : REFUSED.closed });
      return;
    }
    if (d.type === AUTO_STATE && Array.isArray(d.jobs)) {
      jobStates = d.jobs;
      jobPaint();
      for (var ji = 0; ji < jobListeners.length; ji++) { try { jobListeners[ji](jobStates.slice()); } catch (err) { /* one listener's error is not another's */ } }
      return;
    }
    if (d.type === AUTO_RESULT) {
      var jw = waiting[d.id];
      if (!jw || !jw.automation) return;
      delete waiting[d.id];
      jw.resolve(d.result && typeof d.result === 'object' && typeof d.result.ok === 'boolean' ? d.result : { ok: false, message: 'The automation could not be started.' });
      return;
    }
    if (d.type === CHATS_RESULT || d.type === PROGRAM_RESULT) {
      // Matched by this page's own id AND by kind, so a forged answer cannot settle a different call.
      var cw = waiting[d.id];
      if (!cw || !(d.type === CHATS_RESULT ? cw.chats : cw.program)) return;
      delete waiting[d.id];
      cw.resolve(d.result && typeof d.result === 'object' && typeof d.result.ok === 'boolean' ? d.result : { ok: false, reason: CHATS_REFUSED.badRequest });
      return;
    }
    if (d.type === INBOX_RESULT) {
      var iw = waiting[d.id];
      if (!iw || !iw.inbox) return;
      delete waiting[d.id];
      iw.resolve(d.result && typeof d.result === 'object' && typeof d.result.ok === 'boolean' ? d.result : { ok: false, reason: INBOX_REFUSED.unavailable });
      return;
    }
    if (d.type === FILES_RESULT) {
      var fw = waiting[d.id];
      if (!fw || !fw.files) return;
      delete waiting[d.id];
      var fr = d.result && typeof d.result === 'object' && typeof d.result.ok === 'boolean' ? d.result : { ok: false, code: 'FAILED', message: 'The file could not be used.' };
      if (fr.ok && fw.bytes && typeof fr.data === 'string') {
        try {
          var bin = atob(fr.data), out = new Uint8Array(bin.length);
          for (var j = 0; j < bin.length; j++) out[j] = bin.charCodeAt(j);
          fr = Object.assign({}, fr, { data: out });
        } catch (err) { fr = { ok: false, code: 'FAILED', message: 'The file could not be read.' }; }
      }
      fw.resolve(fr);
      return;
    }
    if (d.type === PLAID_RESULT) {
      var pp = waiting[d.id];
      if (!pp || !pp.plaid) return;
      delete waiting[d.id];
      pp.resolve(d.result);
      return;
    }
    if (d.type === RESULT) {
      var p = waiting[d.id];
      // A fetch answer never settles a startSession call (it would resolve with a fetch's shape).
      if (!p || p.session || p.chats || p.program || p.files || p.copy) return;
      delete waiting[d.id];
      var r = d.result;
      if (r && r.ok) p.resolve({ status: r.status, headers: r.headers, body: r.body });
      else p.reject(new Error((r && r.message) || 'The request was refused.'));
    }
  });
})();`;
}

/**
 * The frame's policy, built from what the page may reach. `connect-src 'none'` on every page:
 * `youcoded.fetch` is the only door. webrtc 'block' and no DNS prefetch close the routes
 * connect-src misses. 'unsafe-inline' is fine: the page's own code is what is sandboxed.
 */
function pageCsp(connections: readonly { kind: string }[]): string {
  // An open page may show remote pictures, video and fonts, but opens no socket.
  const open = connections.some((c) => c.kind === 'open');
  // Device clips arrive as data: links; only device connections can fetch them.
  const device = connections.some((c) => c.kind === 'device');
  return [
    "default-src 'none'",
    "connect-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src data: blob:${open ? ' https:' : ''}`,
    `font-src data:${open ? ' https:' : ''}`,
    ...(open || device ? [`media-src ${[device ? 'data:' : '', open ? 'https:' : ''].filter(Boolean).join(' ')}`] : []),
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "webrtc 'block'",
  ].join('; ');
}

/** Their content is text: a `<head>` inside them is not a tag. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'noscript', 'iframe']);
const WRAPPER_ELEMENTS = new Set(['html', 'head', 'body']);

interface WrapperTag { name: string; close: boolean; start: number; end: number; attrs: string }

/** Finds the real `<html>`, `<head>`, `<body>` tags, skipping comments and raw text. */
function scanWrappers(html: string): { tags: WrapperTag[]; doctypeEnd: number } {
  const lower = html.toLowerCase();
  const tags: WrapperTag[] = [];
  let doctypeEnd = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (lower.startsWith('<!', lt) || lower.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2);
      const stop = end < 0 ? html.length : end + 1;
      // Only a leading doctype is dropped.
      if (lower.startsWith('<!doctype', lt) && html.slice(0, lt).trim() === '') doctypeEnd = stop;
      i = stop;
      continue;
    }
    const m = /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(lt, lt + 40));
    if (!m) { i = lt + 1; continue; }
    const close = m[1] === '/';
    const name = m[2];
    let j = lt + m[0].length;
    let quote = '';
    let gt = -1;
    for (; j < html.length; j++) {
      const ch = html[j];
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') { gt = j; break; }
    }
    const tagEnd = gt < 0 ? html.length : gt + 1;
    if (WRAPPER_ELEMENTS.has(name)) {
      // An unterminated tag's attributes would swallow the page, so drop them.
      const attrs = close || gt < 0 ? '' : html.slice(lt + m[0].length, gt).replace(/\/\s*$/, '').trim();
      tags.push({ name, close, start: lt, end: tagEnd, attrs });
    }
    i = tagEnd;
    if (!close && RAW_TEXT_ELEMENTS.has(name)) {
      const end = lower.indexOf(`</${name}`, i);
      i = end < 0 ? html.length : end; // the close tag is scanned normally
    }
  }
  return { tags, doctypeEnd };
}

/** [from, to) minus the author's wrapper tags and leading doctype. */
function excise(html: string, from: number, to: number, cuts: readonly { start: number; end: number }[]): string {
  let out = '';
  let pos = from;
  for (const c of cuts) {
    if (c.end <= from || c.start >= to) continue;
    const s = Math.max(c.start, from);
    if (s > pos) out += html.slice(pos, s);
    pos = Math.max(pos, Math.min(c.end, to));
  }
  return out + html.slice(pos, to);
}

/**
 * The author's head, body and html/body attributes. A head exists only with a real end;
 * otherwise all is body, and the author's styles still win by order.
 */
function splitAuthorDocument(html: string): { head: string; body: string; htmlAttrs: string; bodyAttrs: string } {
  const { tags, doctypeEnd } = scanWrappers(html);
  const first = (name: string, close: boolean) => tags.find((t) => t.name === name && t.close === close) ?? null;
  const htmlOpen = first('html', false);
  const headOpen = first('head', false);
  const headClose = first('head', true);
  const bodyOpen = first('body', false);

  let headFrom = -1, headTo = -1, regionFrom = -1, regionTo = -1;
  if (headOpen) {
    const endsAt = headClose && headClose.start >= headOpen.end ? headClose
      : bodyOpen && bodyOpen.start >= headOpen.end ? bodyOpen
      : null;
    if (endsAt) {
      headFrom = headOpen.end;
      headTo = endsAt.start;
      regionFrom = headOpen.start;
      regionTo = endsAt === headClose ? endsAt.end : endsAt.start;
    }
  }

  const cuts = tags.map((t) => ({ start: t.start, end: t.end }));
  if (doctypeEnd > 0) cuts.unshift({ start: 0, end: doctypeEnd });
  cuts.sort((a, b) => a.start - b.start);

  const head = headFrom >= 0 ? excise(html, headFrom, headTo, cuts) : '';
  const body = regionFrom >= 0
    ? excise(html, 0, regionFrom, cuts) + excise(html, regionTo, html.length, cuts)
    : excise(html, 0, html.length, cuts);
  return {
    head,
    body,
    htmlAttrs: htmlOpen?.attrs ? ` ${htmlOpen.attrs}` : '',
    bodyAttrs: bodyOpen?.attrs ? ` ${bodyOpen.attrs}` : '',
  };
}

/**
 * OUR shell with the author's document inside, never an injection into theirs: a commented-out
 * `<head>` must not swallow the policy and bootstrap. Our head comes first; an author CSP can
 * only narrow ours.
 */
export function prepareHostedDocument(
  html: string,
  themeCss: string,
  kitCss: string,
  data: unknown = null,
  connections: readonly { kind: string; id?: string; address?: string; approved?: boolean; access?: string; file?: string; level?: string }[] = [],
  seeThrough = false,
): string {
  // `</script>` inside the data would end the script early.
  const dataJson = JSON.stringify(data ?? null).replace(/<\//g, '<\\/');
  // `http://<address>` per allowed device; main still refuses anything else.
  const devices: Record<string, string> = {};
  for (const c of connections) if (c.kind === 'device' && c.approved && c.id && c.address) devices[c.id] = `http://${c.address}`;
  const devicesJson = JSON.stringify(devices).replace(/<\//g, '<\\/');
  // Only an APPROVED line gives the page its call, with the approved access.
  const chatsLine = connections.find((c) => c.kind === 'chats' && c.approved);
  const chatsAccess: 'none' | 'lookup' | 'full' = !chatsLine ? 'none' : chatsLine.access === 'full' ? 'full' : 'lookup';
  const programFiles = connections.flatMap((c) => (c.kind === 'program' && c.approved && typeof c.file === 'string' ? [c.file] : []));
  const fileLines = connections.filter((c) => c.kind === 'files' && c.approved);
  const files: FilesAbility | null = fileLines.length === 0 ? null : {
    levels: [...new Set(fileLines.map((c) => String(c.level)))],
    read: fileLines.some((c) => c.access !== 'write'),
    write: fileLines.some((c) => c.access !== 'read'),
  };
  const ours =
    `<meta http-equiv="Content-Security-Policy" content="${pageCsp(connections)}">` +
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    `<style id="${PAGE_THEME_STYLE_ID}">${themeCss}</style>` +
    `<style id="youcoded-kit">${kitCss}</style>` +
    // Only an APPROVED session line gives the page startSession. A page waiting
    // for a yes is never framed anyway; this keeps the bootstrap honest alone.
    `<script>${bootstrap(dataJson, devicesJson, connections.some((c) => c.kind === 'session' && c.approved), chatsAccess, programFiles, files, connections.some((c) => c.kind === 'inbox' && c.approved))}</script>` +
    // Before the author's head: the kit's dropdown must register its listeners first, so no
    // browser-native list appears.
    `<script id="youcoded-kit-js">${PAGE_KIT_JS}</script>`;
  const a = splitAuthorDocument(html);
  // Baked in so the page never flashes opaque.
  const see = seeThrough ? ` ${PAGE_SEE_THROUGH_ATTR}` : '';
  return `<!doctype html><html${a.htmlAttrs}${see}><head>${ours}${a.head}</head><body${a.bodyAttrs}>${a.body}</body></html>`;
}

/**
 * Watches attributes on <html>/<body>, so reloads, sliders and the switch all count, not only
 * theme switches.
 */
export function watchThemeCss(onChange: (css: string, seeThrough: boolean) => void): () => void {
  const read = () => {
    const see = paneIsGlass();
    return { css: readThemeCss(document.documentElement, see), see };
  };
  let last = read();
  const check = () => {
    const next = read();
    if (next.css !== last.css || next.see !== last.see) { last = next; onChange(next.css, next.see); }
  };
  const mo = new MutationObserver(check);
  mo.observe(document.documentElement, { attributes: true });
  mo.observe(document.body, { attributes: true });
  return () => mo.disconnect();
}
