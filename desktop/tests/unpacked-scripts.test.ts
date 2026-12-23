// The packaged app starts some of its own files with another Node (a chat's terminal worker, the hooks, the password helper). That Node cannot
// read app.asar, so they run from app.asar.unpacked, where electron-builder.yml decides what exists.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const DESKTOP = path.resolve(__dirname, '..');
const config = parseYaml(fs.readFileSync(path.join(DESKTOP, 'electron-builder.yml'), 'utf8')) as { extraResources: Array<{ from: string; to: string }> };
/** The scripts of ours that are started there, as they sit in the repo. (Playwright's installer brings its own package.json.) */
const OURS = ['src/main/pty-worker.js', 'hook-scripts/relay.js', 'hook-scripts/relay-blocking.js', 'scripts/askpass/askpass.cjs'];

describe('the scripts the packaged app starts from its unpacked folder', () => {
  let app: string;
  // A home folder that declares its JavaScript as modules, with the app installed inside it: where the Windows installer puts it.
  beforeAll(() => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-unpacked-home-'));
    fs.writeFileSync(path.join(home, 'package.json'), '{"type":"module"}');
    app = path.join(home, 'app.asar.unpacked');
    for (const file of OURS) {
      const to = path.join(app, file.replace('src/main', 'dist/main'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(DESKTOP, file), to);
    }
    for (const { from, to } of config.extraResources) {
      if (to === 'app.asar.unpacked/package.json') fs.copyFileSync(path.join(DESKTOP, from), path.join(app, 'package.json'));
    }
  });
  afterAll(() => fs.rmSync(path.dirname(app), { recursive: true, force: true, maxRetries: 3 }));

  it.each(OURS)('%s is read as CommonJS, whatever package.json is in a folder above the app', (file) => {
    // Without the app around it each one stops early for its own reason (no module beside it, no socket). What matters is that Node ran it.
    const { CLAUDE_DESKTOP_PIPE: _none, ...env } = process.env;
    const run = spawnSync(process.execPath, [path.join(app, file.replace('src/main', 'dist/main'))], { env, input: '{}', encoding: 'utf8' });
    expect(run.error).toBeUndefined();
    expect(run.stderr).not.toContain('ES module scope');
  });
});
