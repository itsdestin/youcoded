// WHY (2026-10-22 freeze hunt): Node runs every async fs call on a pool of only 4 helper threads
// (libuv). On a nearly-full btrfs disk a few stalled reads/writes can occupy all 4 and queue EVERY
// other async fs call behind them, which the app sees as a freeze even though the main thread is idle.
// 16 threads leaves room for the rest to keep flowing. The pool is created lazily on the first async
// fs/dns/crypto call and its size is read ONLY then, so this must run before anything else loads:
// this file is the app's entry point (package.json "main") and does nothing before this line.
// An explicit value set by the person/launcher wins. (headless-main.ts does the same for Android.)
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';

// WHY (launch speed, 2026-11-29): before the window can open, the engine loads ~1,300 code files, and compiling
// them is a large part of the 1.4-1.7 s the owner's laptop spends before "imports done" (field log). Node's
// compile cache keeps the compiled code on disk, keyed by each file's contents, so every launch after the first
// skips most of that work (measured locally: 430 -> 265 ms for the same files). Must run before the requires
// below. A new app version simply misses the cache once. YOUCODED_COMPILE_CACHE=0 turns it off.
if (process.env.YOUCODED_COMPILE_CACHE !== '0') {
  try {
    const { enableCompileCache } = require('module') as { enableCompileCache?: (dir?: string) => unknown };
    enableCompileCache?.(require('./compile-cache-dir').compileCacheDir());
  } catch { /* benign: the cache only speeds launch up; without it the app starts exactly as before */ }
}

// WHY: a recovery helper needs a fresh Electron keychain connection, not a
// second application. Conditional require keeps normal app imports (and their
// hooks, servers, windows and state writes) entirely out of the helper process.
if (process.env.YOUCODED_KEYCHAIN_HELPER === '1') {
  require('./providers/keychain-helper');
} else if (process.argv?.includes('--super-host')) { // WHY `?.`: this is the very first code to run; it must not assume argv exists (the start-up tests run it in a bare stand-in process)
  // WHY: `YouCoded --super-host setup|status|stop|...` is the super-host's command line (headless/superhost-entry.ts); it must never open a window or start the app
  require('./headless/superhost-entry');
} else {
  require('./main');
  // Every module main.ts loads at startup has compiled by now (its requires are synchronous): save them for the next
  // launch (compile-cache-dir.ts says why this cannot wait for exit).
  require('./compile-cache-dir').saveCompileCache?.();
}
