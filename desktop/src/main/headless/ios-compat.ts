// ios-compat.ts — fills the gaps between the Node the backend is written for and the Node an iPhone can run.
//
// The iPhone's Node is nodejs-mobile's Node 18 with no JIT: no WebAssembly (so no built-in fetch),
// no ICU, missing globals and newer library methods. Every fill is "only if missing".
// MUST be the first import of ios-main.ts: later imports use these at load.
import nodeCrypto from 'crypto';
import { Blob as NodeBlob } from 'buffer';
import { iosFetch } from './ios-fetch';

type AnyRecord = Record<string, unknown>;
const g = globalThis as unknown as AnyRecord;

/** Define a method only where the runtime lacks it; non-enumerable, like the real ones. */
function fill(target: object, name: string, value: unknown): void {
  if (name in target) return;
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
}

/** True when this runtime's own `fetch` cannot work: no WebAssembly means undici's HTTP parser cannot load. */
export function builtinFetchIsBroken(): boolean {
  return typeof g.WebAssembly === 'undefined';
}

// ── Unicode property escapes (`\p{…}`) ───────────────────────────────────────────────────────────────────────────────
// Without ICU, V8 throws on `\p{…}`, and some libraries build one as they load. The build
// (ios/runtime/build-backend.mjs) supplies ranges as __YC_UNICODE_TABLES__ and turns literals
// into `new RegExp(...)` calls so this can rewrite them.

/** Property name → the body of a character class (ranges as `\u{…}` escapes), e.g. `Cc` → `\u{0}-\u{1F}\u{7F}-\u{9F}`. */
export type UnicodeTables = Record<string, string>;
declare const __YC_UNICODE_TABLES__: UnicodeTables | undefined;

export function unicodePropertiesWork(): boolean {
  try { new RegExp('\\p{L}', 'u'); return true; } catch { return false; }
}

/** Replace every `\p{Name}` / `\P{Name}` in a pattern with plain ranges. A name with no table is left alone, so V8
 *  reports it exactly as it would have (never a silently wrong match). */
export function rewriteUnicodeProperties(pattern: string, tables: UnicodeTables): string {
  if (pattern.indexOf('\\p{') < 0 && pattern.indexOf('\\P{') < 0) return pattern;
  let out = '';
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      const next = pattern[i + 1];
      if ((next === 'p' || next === 'P') && pattern[i + 2] === '{') {
        const end = pattern.indexOf('}', i + 3);
        const body = end > 0 ? tables[pattern.slice(i + 3, end)] : undefined;
        if (body !== undefined && end > 0) {
          if (next === 'p') out += inClass ? body : `[${body}]`;
          // `\P` inside a class has no plain spelling: left for V8 to refuse loudly.
          else if (!inClass) out += `[^${body}]`;
          else { out += pattern.slice(i, end + 1); }
          i = end;
          continue;
        }
      }
      out += c + (next ?? '');
      i++;
      continue;
    }
    if (c === '[' && !inClass) inClass = true;
    else if (c === ']' && inClass) inClass = false;
    out += c;
  }
  return out;
}

export function installRegExpPropertyFallback(tables: UnicodeTables, force = false): void {
  if (!force && unicodePropertiesWork()) return;
  const Native = RegExp as RegExpConstructor & { __ycPatched?: boolean };
  if (Native.__ycPatched) return;
  const Patched = function RegExp(this: unknown, pattern: unknown, flags?: string): RegExp {
    const p = typeof pattern === 'string' ? rewriteUnicodeProperties(pattern, tables) : pattern;
    // `new.target` keeps subclasses (and `Reflect.construct`) working; a plain call behaves like RegExp(...).
    return new.target
      ? Reflect.construct(Native, flags === undefined ? [p] : [p, flags], new.target === Patched ? Native : new.target) as RegExp
      : (flags === undefined ? (Native as (p: unknown) => RegExp)(p) : (Native as (p: unknown, f: string) => RegExp)(p, flags));
  } as unknown as RegExpConstructor & { __ycPatched?: boolean };
  // Same prototype object, so `x instanceof RegExp`, literals and every method are untouched.
  (Patched as unknown as { prototype: RegExp }).prototype = Native.prototype;
  Object.setPrototypeOf(Patched, Native);
  Patched.__ycPatched = true;
  Object.defineProperty(Native.prototype, 'constructor', { value: Patched, writable: true, configurable: true });
  (globalThis as unknown as { RegExp: RegExpConstructor }).RegExp = Patched;
}

/** Touching `Headers` loads undici, which compiles WebAssembly and logs an unhandled rejection.
 *  Load it once with a never-finishing stand-in, then remove the stand-in. */
function quietBuiltinFetchLoad(): void {
  const never = () => new Promise<never>(() => {});
  g.WebAssembly = { compile: never, instantiate: never, Module: class {}, Instance: class {} };
  try { void new Headers(); } catch { /* benign: this only pre-loads a library to keep one line out of the log; fetch itself is ios-fetch.ts */ } finally { delete g.WebAssembly; }
}

/** The backend shares the app's process: an uncaught error is only logged, and `process.exit`
 *  prints a line the app watches for (BackendRunner.swift) and holds the thread.
 *  Call once, from the iPhone entry only. */
export function installInProcessGuards(): void {
  process.on('uncaughtException', (e) => console.error('[ios] uncaught exception:', e));
  // Refuse SIGTERM/SIGINT/SIGHUP handlers: the signal is meant for the app, and a handler would hit
  // the exit guard and leave a half-alive app that ignores being closed.
  if (process.env.YOUCODED_IN_PROCESS === '1' || (process.platform as string) === 'ios') {
    const on = process.on.bind(process);
    process.on = ((event: string, listener: (...a: unknown[]) => void) => (event === 'SIGTERM' || event === 'SIGINT' || event === 'SIGHUP' ? process : on(event as never, listener as never))) as typeof process.on;
  }
  // A laptop run of this entry exits normally.
  if (process.env.YOUCODED_IN_PROCESS !== '1' && (process.platform as string) !== 'ios') return;
  const hold = (code?: number | string | null): never => {
    try { require('fs').writeSync(1, `YOUCODED_HEADLESS_EXIT ${code ?? 0}\n`); } catch { /* benign: if the line cannot be written the app's own start timeout still shows the same screen */ }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    throw new Error('unreachable');
  };
  process.exit = hold as typeof process.exit;
  (process as unknown as { reallyExit: unknown }).reallyExit = hold;
}

export function fatalTextDecoderWorks(): boolean {
  try { void new TextDecoder('utf-8', { fatal: true }); return true; } catch { return false; }
}

/** "ascii", "latin1" and "windows-1252" name one encoding. */
export function westernTextDecoderWorks(): boolean {
  try { void new TextDecoder('ascii'); return true; } catch { return false; }
}

const WESTERN_LABELS = new Set(['ascii', 'us-ascii', 'latin1', 'l1', 'iso-8859-1', 'iso8859-1', 'iso_8859-1', 'cp1252', 'windows-1252', 'x-cp1252', 'ansi_x3.4-1968']);
/** Bytes 0x80–0x9F in that encoding; every other byte is the character with the same number. */
const WESTERN_HIGH = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ';

/** Without ICU, `fatal: true` and `ascii` throw (the shell and `tar` use them). Strict UTF-8 is
 *  emulated by re-encoding and comparing bytes; the Western encoding has its own table. */
export function installTextDecoderFills(force = false): void {
  const Native = g.TextDecoder as typeof TextDecoder & { __ycPatched?: boolean };
  if (Native.__ycPatched) return;
  const needStrict = force || !fatalTextDecoderWorks();
  const needWestern = force || !westernTextDecoderWorks();
  if (!needStrict && !needWestern) return;
  const norm = (label?: string) => (label === undefined ? 'utf-8' : String(label).trim().toLowerCase());
  const isUtf8 = (l: string) => /^(utf-?8|unicode-1-1-utf-8)$/.test(l);
  const toBuffer = (input: NonNullable<Parameters<TextDecoder['decode']>[0]>) => (ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : Buffer.from(input as ArrayBuffer));
  class Patched extends Native {
    private readonly strict: boolean;
    private readonly western: boolean;
    constructor(label?: string, options?: TextDecoderOptions) {
      const l = norm(label);
      const western = needWestern && WESTERN_LABELS.has(l);
      const strict = needStrict && !!options?.fatal && isUtf8(l);
      // The base decoder must be given a form the platform can build.
      super(western ? 'utf-8' : label, strict || western ? { ...options, fatal: false } : options);
      this.strict = strict;
      this.western = western;
    }
    get fatal(): boolean { return this.strict || super.fatal; }
    get encoding(): string { return this.western ? 'windows-1252' : super.encoding; }
    decode(input?: Parameters<TextDecoder['decode']>[0], options?: TextDecodeOptions): string {
      if (this.western) {
        if (input === undefined) return '';
        return toBuffer(input).toString('latin1').replace(/[\x80-\x9F]/g, (c) => WESTERN_HIGH[c.charCodeAt(0) - 0x80]);
      }
      const text = super.decode(input, options);
      // A stream chunk can end mid-character, so only whole inputs are judged.
      if (!this.strict || options?.stream || input === undefined) return text;
      const bytes = toBuffer(input);
      // The decoder drops a leading byte-order mark (unless told not to); set it aside before comparing.
      const bom = !this.ignoreBOM && bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
      if (!Buffer.from(text, 'utf8').equals(bom ? bytes.subarray(3) : bytes)) {
        throw Object.assign(new TypeError('The encoded data was not valid for encoding utf-8'), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
      }
      return text;
    }
  }
  Object.defineProperty(Patched, 'name', { value: 'TextDecoder' });
  (Patched as unknown as { __ycPatched: boolean }).__ycPatched = true;
  g.TextDecoder = Patched;
}

export function installIosCompat(opts: { forceFetch?: boolean } = {}): void {
  // Regular expressions first: later modules build `\p{…}` as they load.
  installRegExpPropertyFallback(typeof __YC_UNICODE_TABLES__ === 'undefined' ? {} : __YC_UNICODE_TABLES__);

  installTextDecoderFills();

  // fetch is replaced only when broken, so a laptop run behaves like the desktop.
  if (opts.forceFetch || builtinFetchIsBroken()) {
    g.fetch = iosFetch;
  }
  if (builtinFetchIsBroken()) quietBuiltinFetchLoad();

  // Node 18 has Web Crypto only as require('crypto').webcrypto.
  if (typeof g.crypto === 'undefined') {
    Object.defineProperty(g, 'crypto', { value: nodeCrypto.webcrypto, writable: true, configurable: true });
  }
  if (typeof g.Blob === 'undefined') g.Blob = NodeBlob;
  if (typeof g.File === 'undefined') {
    const B = g.Blob as typeof Blob;
    g.File = class File extends B {
      readonly name: string;
      readonly lastModified: number;
      readonly webkitRelativePath = '';
      constructor(bits: BlobPart[], name: string, options: FilePropertyBag = {}) {
        super(bits, options);
        this.name = String(name);
        this.lastModified = options.lastModified ?? Date.now();
      }
      get [Symbol.toStringTag](): string { return 'File'; }
    };
  }
  const AS = AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal };
  if (typeof AS.any !== 'function') {
    AS.any = (signals: AbortSignal[]): AbortSignal => {
      const controller = new AbortController();
      const list = Array.from(signals);
      const stop = (s: AbortSignal) => {
        controller.abort(s.reason);
        for (const other of list) other.removeEventListener('abort', handlers.get(other)!);
      };
      const handlers = new Map<AbortSignal, () => void>();
      for (const s of list) {
        if (s.aborted) { controller.abort(s.reason); return controller.signal; }
      }
      for (const s of list) {
        const h = () => stop(s);
        handlers.set(s, h);
        s.addEventListener('abort', h, { once: true });
      }
      return controller.signal;
    };
  }

  // Library methods newer than Node 18's V8.
  fill(Array.prototype, 'toSorted', function <T>(this: T[], cmp?: (a: T, b: T) => number): T[] { return [...this].sort(cmp); });
  fill(Array.prototype, 'toReversed', function <T>(this: T[]): T[] { return [...this].reverse(); });
  fill(Array.prototype, 'toSpliced', function <T>(this: T[], ...args: [number, number, ...T[]]): T[] { const c = [...this]; c.splice(...args); return c; });
  fill(Array.prototype, 'with', function <T>(this: T[], index: number, value: T): T[] {
    const i = index < 0 ? this.length + index : index;
    if (i < 0 || i >= this.length) throw new RangeError('Invalid index');
    const c = [...this]; c[i] = value; return c;
  });
  fill(Array, 'fromAsync', async function <T, U>(items: AsyncIterable<T> | Iterable<T | Promise<T>>, mapFn?: (v: T, i: number) => U | Promise<U>): Promise<Array<T | U>> {
    const out: Array<T | U> = [];
    let i = 0;
    for await (const v of items as AsyncIterable<T>) out.push(mapFn ? await mapFn(v, i++) : v);
    return out;
  });
  fill(Object, 'groupBy', function <T>(items: Iterable<T>, keyFn: (v: T, i: number) => PropertyKey): Record<PropertyKey, T[]> {
    const out = Object.create(null) as Record<PropertyKey, T[]>;
    let i = 0;
    for (const v of items) { const k = keyFn(v, i++); (out[k] ??= []).push(v); }
    return out;
  });
  fill(Map, 'groupBy', function <K, T>(items: Iterable<T>, keyFn: (v: T, i: number) => K): Map<K, T[]> {
    const out = new Map<K, T[]>();
    let i = 0;
    for (const v of items) { const k = keyFn(v, i++); const list = out.get(k); if (list) list.push(v); else out.set(k, [v]); }
    return out;
  });
  fill(Promise, 'withResolvers', function <T>(): { promise: Promise<T>; resolve: (v: T | PromiseLike<T>) => void; reject: (e?: unknown) => void } {
    let resolve!: (v: T | PromiseLike<T>) => void;
    let reject!: (e?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  });
  fill(String.prototype, 'isWellFormed', function (this: string): boolean {
    return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(String(this));
  });
  fill(String.prototype, 'toWellFormed', function (this: string): string {
    return String(this).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
  });
  const setFills: Record<string, (this: Set<unknown>, other: Set<unknown>) => unknown> = {
    union(other) { const r = new Set(this); for (const v of other) r.add(v); return r; },
    intersection(other) { const r = new Set<unknown>(); for (const v of this) if (other.has(v)) r.add(v); return r; },
    difference(other) { const r = new Set(this); for (const v of other) r.delete(v); return r; },
    symmetricDifference(other) { const r = new Set(this); for (const v of other) { if (r.has(v)) r.delete(v); else r.add(v); } return r; },
    isSubsetOf(other) { for (const v of this) if (!other.has(v)) return false; return true; },
    isSupersetOf(other) { for (const v of other) if (!this.has(v)) return false; return true; },
    isDisjointFrom(other) { for (const v of this) if (other.has(v)) return false; return true; },
  };
  for (const [name, fn] of Object.entries(setFills)) fill(Set.prototype, name, fn);
}
