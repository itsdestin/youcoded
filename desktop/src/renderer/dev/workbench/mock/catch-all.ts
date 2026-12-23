import { delay } from './latency';

// Workbench fake: what an unimplemented channel does, and the ?fail= and ?stall= switches.

const warned = new Set<string>();

/** Applies the latency knob. Non-promises pass through: `on.*` registrars return an unsubscribe
 * synchronously, and `native.supported` is a boolean. */
function withLatency(fn: (...a: any[]) => any) {
  return (...args: unknown[]) => {
    const out = fn(...args);
    return out instanceof Promise ? out.then((v) => delay(v)) : out;
  };
}

/** Unimplemented members warn once and resolve empty instead of throwing.
 * 
 * The target is a FUNCTION because an unknown member may be a namespace or a bare callable
 * (`claude.getIncognito()`), and property access cannot tell which. */
export function withCatchAll(namespace: string, impl: Record<string, unknown>): Record<string, unknown> {
  // Memoized: a fresh wrapper per read would break `off(handler)` and React dependency arrays.
  const cache = new Map<string, unknown>();

  // Named for stack traces. `hasOwnProperty(impl)` is the check, not `in target`, or
  // `claude.session.name` would return "".
  const target = function workbenchChannel() {} as unknown as Record<string, unknown>;

  return new Proxy(target, {
    get(_target, prop) {
      // Symbols and `then` are undefined: a `then` function makes `await claude.session` hang forever.
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      const key = prop as string;

      if (Object.prototype.hasOwnProperty.call(impl, key)) {
        const value = impl[key];
        // A nested hand-written namespace gets the same catch-all, so its missing members resolve `[]`.
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          if (!cache.has(key)) cache.set(key, withCatchAll(`${namespace}.${key}`, value as Record<string, unknown>));
          return cache.get(key);
        }
        if (typeof value !== 'function') return value;
        if (!cache.has(key)) cache.set(key, withLatency(value as (...a: any[]) => any));
        return cache.get(key);
      }

      // Registrars must return an unsubscribe SYNCHRONOUSLY, or React calls a Promise as an effect cleanup and
      // the app crashes. That is everything under `on` and any `on[A-Z]…` member of any namespace.
      if (namespace === 'on' || /^on[A-Z]/.test(key)) {
        if (!cache.has(key)) cache.set(key, () => () => {});
        return cache.get(key);
      }

      // An unknown member may be a nested namespace (`claude.theme.marketplace.list()`), so recurse: a plain
      // function would make `.list` throw synchronously, past the caller's `.catch()`.
      if (!cache.has(key)) {
        cache.set(key, withCatchAll(`${namespace}.${key}`, {}));
      }
      return cache.get(key);
    },

    // Used as a bare callable.
    apply(_target, _thisArg, args: unknown[]) {
      if (!warned.has(namespace)) {
        warned.add(namespace);
        console.warn(`[workbench] unimplemented channel ${namespace}`, args);
      }
      return delay([] as unknown);
    },

    // Delegate `has` to `impl`, not the function target, so `'x' in claude.y` stays honest.
    has(_target, prop) {
      return Object.prototype.hasOwnProperty.call(impl, prop);
    },
  });
}

// Namespaces the renderer reaches for: useIpc.ts's contract plus `theme`.
export const NAMESPACES = [
  'session', 'skills', 'on', 'dialog', 'shell', 'terminal', 'update', 'remote',
  'account', 'social', 'marketplaceApi', 'detach', 'defaults', 'analytics', 'dev',
  'performance', 'app', 'native', 'providers', 'engine', 'models', 'theme',
  'commands', 'tags', 'artifacts', 'firstRun', 'clipboard', 'window', 'voice',
  'chatgpt',
  'alerts',
  'antigravity',
  'pages',
  'search',
  'docComments',
  'browser',
  'media',
  'usage',
];

/** `?fail=<ns.method>[,…]`: those channels reject from the first call, so "couldn't load" states of
 * startup reads are reachable. Applied before withCatchAll so siblings keep answering; nested paths work. */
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

/** `?stall=session.browse`: the named channel never answers, to photograph long-wait states. */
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
