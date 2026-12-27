// Node's default pool is 4 threads; a few stalled disk calls can queue all other async fs.
// The size is read once, at first use, so this must run before anything else loads.
// An explicit value wins. headless-main.ts does the same.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';

// A test build moves its home and data folders before anything reads them (test-copy.ts).
require('./test-copy').applyTestCopy();

// Node's on-disk compile cache cuts launch time; it must be enabled before the requires below.
// YOUCODED_COMPILE_CACHE=0 turns it off.
if (process.env.YOUCODED_COMPILE_CACHE !== '0') {
  try {
    const { enableCompileCache } = require('module') as { enableCompileCache?: (dir?: string) => unknown };
    enableCompileCache?.(require('./compile-cache-dir').compileCacheDir());
  } catch { /* benign: the cache only speeds launch up; without it the app starts exactly as before */ }
}

// The keychain helper is not a second app: the conditional require keeps the app's hooks,
// servers, windows and state writes out of that process.
if (process.env.YOUCODED_KEYCHAIN_HELPER === '1') {
  require('./providers/keychain-helper');
} else if (process.argv?.includes('--super-host')) { // WHY `?.`: this is the very first code to run; it must not assume argv exists (the start-up tests run it in a bare stand-in process)
  // WHY: `YouCoded --super-host setup|status|stop|...` is the super-host's command line (headless/superhost-entry.ts); it must never open a window or start the app
  require('./headless/superhost-entry');
} else if (require('./single-instance').claimInstance()) {
  require('./main');
  // Startup modules are compiled by now; save them (compile-cache-dir.ts: cannot wait for exit).
  require('./compile-cache-dir').saveCompileCache?.();
} else {
  void require('./single-instance').quitSecondCopy();
}
