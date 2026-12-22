import fs from 'fs';
import path from 'path';
import os from 'os';

// Makes this run's throwaway HOME and temp folder (named in vitest.config.ts) before any worker
// starts, and removes both when the run ends.
const DAY_MS = 24 * 60 * 60 * 1000;

// A child process may still be writing when a run ends: retry, and never fail a run over a leftover.
function remove(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  catch { /* benign: the next run's sweep takes it */ }
}

/** Removes what killed runs left. Nothing older than a day belongs to a live run. */
function sweepAbandoned(root: string): void {
  for (const name of fs.readdirSync(root)) {
    if (!/^(youcoded-vitest-home-|yt)\d+$/.test(name)) continue;
    const full = path.join(root, name);
    try { if (Date.now() - fs.statSync(full).mtimeMs > DAY_MS) remove(full); }
    catch { /* benign: another run removed it first */ }
  }
}

export default function setup() {
  const testHome = process.env.YOUCODED_TEST_HOME || path.join(os.tmpdir(), `youcoded-vitest-home-${process.pid}`);
  const testTmp = process.env.YOUCODED_TEST_TMP || path.join(os.tmpdir(), `yt${process.pid}`);
  for (const root of new Set([path.dirname(testHome), path.dirname(testTmp)])) sweepAbandoned(root);
  // Pids are reused, so an older run's folder may still be here.
  remove(testHome);
  remove(testTmp);
  fs.mkdirSync(testTmp, { recursive: true });
  fs.mkdirSync(path.join(testHome, '.claude'), { recursive: true });
  // Windows shell APIs refuse a profile whose known folders are missing.
  fs.mkdirSync(path.join(testHome, 'AppData', 'Local'), { recursive: true });
  // The app runs plain `git commit`, which needs an identity; the redirected HOME hides the real one.
  fs.writeFileSync(
    path.join(testHome, '.gitconfig'),
    '[user]\n\tname = YouCoded Test\n\temail = test@youcoded.test\n',
  );
  // Returned, not exported as `teardown`: vitest ignores that name beside a default export.
  return () => { remove(testHome); remove(testTmp); };
}
