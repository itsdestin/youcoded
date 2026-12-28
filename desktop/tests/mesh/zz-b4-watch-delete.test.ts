import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { it } from 'vitest';

it('prints what a deleted watched folder reports (probe, not to join)', () => {
  console.log(execFileSync(process.execPath, [path.join(__dirname, 'zz-b4-watch-delete.cjs')], { encoding: 'utf8', timeout: 60_000 }));
}, 90_000);
