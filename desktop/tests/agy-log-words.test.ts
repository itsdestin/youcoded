// The app's log goes with every bug report. What agy or the system said about a failure (a sign-in link, a folder, somebody's words) stays out
// of it: every Antigravity log line names the kind of failure through one function.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcpRpcError, AgyProcessError } from '../src/main/agy/acp-types';
import { failureKind } from '../src/main/agy/helpers';
import { AgyCreateError } from '../src/main/agy/manager';
import { AgyCommandError } from '../src/main/agy/plugin-runner';

const LINK = 'Please visit the URL to log in: https://accounts.google.com/?code=abc';

describe('what an Antigravity failure says in the log', () => {
  it.each([
    [new AcpRpcError(-32000, LINK), 'agy answered -32000'],
    [new AgyProcessError(LINK, 'exited', LINK), 'exited'],
    [new AgyCreateError('not-installed', LINK, LINK), 'AgyCreateError not-installed'],
    [new AgyCommandError('plugin install', { code: 1, stdout: LINK, stderr: LINK }), 'agy plugin install ended with 1'],
    [Object.assign(new Error(`ENOSPC: ${LINK}`), { code: 'ENOSPC' }), 'Error ENOSPC'],
    [Object.assign(new Error('x'), { code: LINK }), 'Error'],
    [new TypeError(LINK), 'TypeError'],
    [LINK, 'unknown'],
  ])('%s', (error, said) => { expect(failureKind(error)).toBe(said); });

  it('no Antigravity log line carries anything else about an error', () => {
    const main = path.join(__dirname, '../src/main');
    const agy = fs.readdirSync(path.join(main, 'agy')).map((f) => path.join(main, 'agy', f));
    const raw: string[] = []; let failures = 0;
    for (const file of [...agy, path.join(main, 'ipc-handlers.ts')]) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (!/\blog\?*\.?\(/.test(line) || !/\bagy\b|antigravity/i.test(line)) return;
        if (/failureKind\(/.test(line)) failures += 1;
        if (/String\((?:e|err|error|again)\b|\.message\b|\bstderr\b|\bstdout\b|firstLine\(|agentWords\(/.test(line)) raw.push(`${path.basename(file)}:${i + 1}`);
      });
    }
    expect(raw).toEqual([]);
    expect(failures).toBeGreaterThan(20); // the scan really reads the lines
  });
});
