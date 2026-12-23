import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

/**
* A device needs the password even on your own private network. A source scan across main, renderer and
* Kotlin, because a behavioural test cannot prove nobody reintroduced the bypass elsewhere.
*/
const ROOTS = ['src', '../app/src/main/kotlin'];
const EXT = /\.(ts|tsx|kt)$/;
const BANNED = /trustTailscale|isTailscaleIp|Skip password on Tailscale/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === 'build') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.test(entry)) out.push(p);
  }
  return out;
}

it('no code anywhere lets an address stand in for the password', () => {
  // fileURLToPath, not `.pathname`: on Windows that is `/D:/a/…` and the join gives ENOENT.
  const base = fileURLToPath(new URL('..', import.meta.url));
  const offenders: string[] = [];
  for (const root of ROOTS) {
    for (const file of walk(join(base, root))) {
      const text = readFileSync(file, 'utf8');
      if (BANNED.test(text)) offenders.push(file.slice(base.length));
    }
  }
  expect(offenders).toEqual([]);
});
