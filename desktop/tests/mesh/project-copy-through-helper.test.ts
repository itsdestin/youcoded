// The two-device project tests, run again with every git call going through the real helper process (src/main/proc-runner) instead of the in-process fallback the
// rest of the suite uses. WHY (run 19): the helper changed how every carrier git call is started (environment, folder, input, limits). The tests that share a project
// on one device and make it available on the other (copy the chat's project, edits both ways, restart) exercise exactly those calls, and had only ever run without the helper.
import { afterAll, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useHelperScriptForTests } from '../../src/main/proc-runner/proc-runner';

let outDir = '';
beforeAll(() => {
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-proc-helper-e2e-'));
  const root = path.join(__dirname, '..', '..');
  const src = path.join(root, 'src', 'main', 'proc-runner');
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), path.join(src, 'helper-entry.ts'), path.join(src, 'exec-core.ts'), '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--types', 'node', '--moduleResolution', 'bundler', '--ignoreConfig'], { cwd: root, stdio: 'pipe' });
  useHelperScriptForTests(path.join(outDir, 'helper-entry.js'));
}, 120_000);
afterAll(() => { useHelperScriptForTests(null); fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

import './files-fetch-service.test';
import './files-service.test';
