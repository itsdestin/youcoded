import { delay } from './latency';

// Workbench fake: what an unimplemented channel does, and the ?fail= and ?stall= switches.

const warned = new Set<string>();

/** Applies the latency knob to a hand-written channel's result. Non-promise
 *  returns pass through untouched — `on.*` registrars hand back an unsubscribe
 *  function synchronously and delaying it would break every caller's cleanup,
 *  and `native.supported` is a plain boolean, not a call. */
function withLatency(fn: (...a: any[]) => any) {
  return (...args: unknown[]) => {
    const out = fn(...args);
    return out instanceof Promise ? out.then((v) => delay(v)) : out;
  };
}

/** Wraps a namespace so unimplemented members warn once and resolve empty,
 *  instead of throwing "not a function". This is what keeps a few-hundred
 *  channel surface from becoming a stubbing project (spec §3.2).
 *
 *  WHY THE TARGET IS A FUNCTION: an unknown member of the bridge may be either a
 *  NAMESPACE (`claude.session.list()`) or a BARE CALLABLE
 *  (`claude.getIncognito()`), and nothing about the property access
 *  distinguishes them — by the time you know, you have already had to return
 *  something. A plain object target makes every bare callable throw "is not a
 *  function", which is how `window.claude?.getIncognito is not a function` took
 *  the whole app down at boot even though six other top-level callables were
 *  hand-written. A callable target satisfies both shapes, so the failure mode
 *  cannot come back for the seventh. */
export function withCatchAll(namespace: string, impl: Record<string, unknown>): Record<string, unknown> {
  // Memoized so a given member is always the SAME function object. Minting a
  // fresh wrapper per property read would break `off(handler)` unsubscribes and
  // silently defeat every React dependency array that holds one.
  const cache = new Map<string, unknown>();

  // Named for readable stack traces. Its own properties (name/length/prototype)
  // are deliberately NOT consulted below — `hasOwnProperty(impl)` is the check,
  // not `in target`, or `claude.session.name` would return "" instead of a stub.
  const target = function workbenchChannel() {} as unknown as Record<string, unknown>;

  return new Proxy(target, {
    get(_target, prop) {
      // Symbols and `then` must be undefined. If a namespace answers `then`
      // with a function it looks thenable, so `await claude.session` hangs
      // forever instead of resolving to the object — a hang with no error, in
      // the one place nobody would think to look.
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      const key = prop as string;

      if (Object.prototype.hasOwnProperty.call(impl, key)) {
        const value = impl[key];
        // A nested hand-written namespace (`theme.marketplace = { list }`) gets
        // the same catch-all as a top-level one, so the members it does NOT
        // implement still resolve `[]` rather than being undefined — the
        // synchronous-throw-inside-Promise.all bug mock-shim.test.ts pins.
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          if (!cache.has(key)) cache.set(key, withCatchAll(`${namespace}.${key}`, value as Record<string, unknown>));
          return cache.get(key);
        }
        if (typeof value !== 'function') return value;
        if (!cache.has(key)) cache.set(key, withLatency(value as (...a: any[]) => any));
        return cache.get(key);
      }

      // Subscription registrars must return an unsubscribe function
      // SYNCHRONOUSLY, not a promise. Two shapes qualify, and missing the
      // second one is what produced `cleanupDir is not a function` at boot:
      //
      //   1. everything in the `on` namespace  (claude.on.sessionCreated)
      //   2. any `on[A-Z]…` member of ANY namespace — claude.detach.onDirectoryUpdated,
      //      claude.theme.onReload, claude.window.onFullscreenChanged, …
      //
      // Callers routinely do `const cleanup = ns.onThing(cb)` inside a
      // useEffect and return it, so handing back a Promise makes React call a
      // Promise as the cleanup and take the whole app down via
      // RootErrorBoundary. `on[A-Z]` is a consistent convention in preload.ts
      // (verified 2026-07-29: onDirectoryUpdated, onReload, onInstallProgress,
      // onFullscreenChanged, onLeaderChanged, …).
      if (namespace === 'on' || /^on[A-Z]/.test(key)) {
        if (!cache.has(key)) cache.set(key, () => () => {});
        return cache.get(key);
      }

      // An unknown member may itself be a NESTED NAMESPACE, not a leaf channel:
      // `claude.theme.marketplace.list()`, `claude.skills.getFeatured`. Returning
      // a plain function makes `.list` undefined, and calling it throws
      // SYNCHRONOUSLY — before any `.catch()` in the caller's expression is
      // attached. That is how one unimplemented nested channel rejected the
      // whole marketplace load and left theme favourites empty, which showed up
      // as "the Appearance panel only offers one theme". Recursing keeps the
      // member callable AND indexable to any depth.
      if (!cache.has(key)) {
        cache.set(key, withCatchAll(`${namespace}.${key}`, {}));
      }
      return cache.get(key);
    },

    // Reached when the member is used as a bare callable rather than a
    // namespace — `claude.getIncognito()`, or `claude.theme.marketplace()`.
    apply(_target, _thisArg, args: unknown[]) {
      if (!warned.has(namespace)) {
        warned.add(namespace);
        console.warn(`[workbench] unimplemented channel ${namespace}`, args);
      }
      return delay([] as unknown);
    },

    // The trap must delegate to `impl`, NOT to the function target: the default
    // would report `name`, `length` and `prototype` as present. It still answers
    // honestly for real members, which is the point — a trap returning true for
    // everything makes `'x' in claude.y` lie.
    has(_target, prop) {
      return Object.prototype.hasOwnProperty.call(impl, prop);
    },
  });
}

// Namespaces the renderer reaches for. Derived from the typed contract in
// renderer/hooks/useIpc.ts (21 namespaces) plus the untyped `theme` namespace
// that theme-context.tsx uses.
export const NAMESPACES = [
  'session', 'skills', 'on', 'dialog', 'shell', 'terminal', 'update', 'remote',
  'account', 'social', 'marketplaceApi', 'detach', 'defaults', 'analytics', 'dev',
  'performance', 'app', 'native', 'providers', 'engine', 'models', 'theme',
  'commands', 'tags', 'artifacts', 'firstRun', 'clipboard', 'window', 'voice',
  // Sign in with ChatGPT (design 2026-09-04) — real on all five surfaces since
  // the backend design of 2026-09-05; typed by shared/chatgpt-types.ts.
  'chatgpt',
  // Antigravity's Google sign-in (antigravity:* in main).
  'antigravity',
  // YouCoded Pages (Phase 1 shell) — no real backend yet, registered in mock-only.ts.
  'pages',
  // Web search keys (Tavily / Exa). Real channels (search:* in main); the fake
  // was missing, which left Assistant settings → Web search an empty page in
  // the workbench (UX review 1, U1).
  'search',
  // Document comments (T5) — real on all five surfaces (T1-T4); hand-written
  // here so the workbench shows every seeded comment state (open/replied/
  // resolved/Word/Excel) without a main process.
  'docComments',
  // The Browser (2026-10-13) — real on desktop (browser:* in main); fixture
  // scenes behind ?browser= (browser-mock.ts).
  'browser',
  // Media making (card 267): the real answer/info/read channels, answered here from two fixture files (fixtures/media/media-mock.ts).
  'media',
];

/** `?fail=<ns.method>[,…]` — those channels REJECT from the first call.
 *
 *  WHY (error-state review, 2026-09-11): a read the app makes when it starts (the skills
 *  list, the installed plugins, the tag registry) cannot be failed by a shot's `eval`, which
 *  runs after boot — so its "couldn't load" state was unreachable in the workbench. Applied
 *  to the hand-written table BEFORE withCatchAll wraps it, so a failing member replaces the
 *  fixture (or the catch-all's `[]`) and every sibling keeps answering. Nested paths work:
 *  `theme.marketplace.list`. The copies along the path keep the store-backed originals intact. */
export function applyFailSwitch(impls: Record<string, Record<string, unknown>>): void {
  const raw = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('fail') : null;
  if (!raw) return;
  for (const path of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const parts = path.split('.');
    if (parts.length < 2) continue;
    let parent: Record<string, unknown> = impls;
    for (const key of parts.slice(0, -1)) {
      const current = parent[key];
      const copy = current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {};
      parent[key] = copy;
      parent = copy;
    }
    parent[parts[parts.length - 1]] = async () => { throw new Error(`Mock failure (${path})`); };
  }
}

/** `?stall=session.browse` — the stall twin of `?fail=`: each named channel never
 *  answers, so a spinner's long-wait state (Resume's "still loading", 2026-09-26)
 *  can be photographed. Same nested-path rules as applyFailSwitch. */
export function applyStallSwitch(impls: Record<string, Record<string, unknown>>): void {
  const raw = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('stall') : null;
  if (!raw) return;
  for (const path of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const parts = path.split('.');
    if (parts.length < 2) continue;
    let parent: Record<string, unknown> = impls;
    for (const key of parts.slice(0, -1)) {
      const current = parent[key];
      const copy = current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {};
      parent[key] = copy;
      parent = copy;
    }
    parent[parts[parts.length - 1]] = () => new Promise(() => {});
  }
}
