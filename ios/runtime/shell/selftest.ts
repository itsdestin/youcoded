// TEST ONLY (YOUCODED_IOS_SHELL_SELFTEST=1): runs conformance.json through the real Bash path at start
// and writes SHELL_SELFTEST PASS n/n to backend.log for CI.
import * as fs from 'fs';
import * as path from 'path';
import { spawnDetached } from '../../../desktop/src/main/harness/shell-registry';
// @ts-expect-error plain JavaScript shared with the build machine's runner
import { judge, seedFixture } from './conformance-lib.mjs';
import list from './conformance.json';

interface Case { cmd: string; out?: string; outRe?: string; errRe?: string; errEmpty?: boolean; code?: number; needsApp?: boolean; noApp?: boolean }
type Result = { stdout: string; stderr: string; exitCode: number };

function runOne(cmd: string, cwd: string): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawnDetached('built-in', ['-c', cmd], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d; });
    child.stderr.on('data', (d: Buffer) => { stderr += d; });
    child.once('close', (code: number | null) => resolve({ stdout, stderr, exitCode: code ?? -1 }));
  });
}

async function main(): Promise<void> {
  // Start after the simulator's screen tests: running alongside them once made a tap go unanswered.
  await new Promise((r) => setTimeout(r, 100_000));
  // Inside HOME so the credential rules (which are anchored there) apply; named so it cannot be mistaken for a user's folder.
  const parent = fs.mkdtempSync(path.join(process.env.HOME ?? '', '.yc-shell-selftest-'));
  const work = path.join(parent, 'work');
  seedFixture(work);
  let passed = 0;
  // Here the app IS on the other end, so the cases that say what happens without one are left out (and the ones
  // that need it, Python, are run for real: this is the only place they can be).
  const cases = (list as Case[]).filter((c) => !c.noApp);
  for (const c of cases) {
    const r = await runOne(c.cmd, work);
    const why: string | null = judge(c, r);
    if (why) console.log(`SHELL_SELFTEST FAIL ${c.cmd}: ${why}`); else passed++;
  }
  fs.rmSync(parent, { recursive: true, force: true });
  console.log(passed === cases.length ? `SHELL_SELFTEST PASS ${passed}/${cases.length}` : `SHELL_SELFTEST DONE ${passed}/${cases.length}`);
}

main().catch((e) => console.log(`SHELL_SELFTEST FAIL the self-test itself stopped: ${e?.stack ?? e}`));
