// electron-builder.yml packs scripts/** and lists what to leave out, so a new developer script ships unless someone
// remembers. Every script is either left out there or named here.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const DESKTOP = resolve(__dirname, '..');
const SHIPPED = ['askpass', 'install-hooks.js', 'restore-artifact-archive.mjs', 'unpacked-package.json'];

/** `a{b,c}d` → `abd`, `acd`. */
function expand(glob: string): string[] {
  const m = glob.match(/^(.*?)\{([^}]*)\}(.*)$/);
  return m ? m[2].split(',').flatMap((x) => expand(m[1] + x + m[3])) : [glob];
}

it('every script is left out of the installer or on the shipped list', () => {
  const { files } = parse(readFileSync(join(DESKTOP, 'electron-builder.yml'), 'utf8')) as { files: string[] };
  const out = new Set(files.filter((f) => f.startsWith('!scripts/')).flatMap((f) => expand(f.slice('!scripts/'.length))).map((f) => f.replace(/\/\*\*$/, '')));
  const packed = readdirSync(join(DESKTOP, 'scripts')).filter((f) => !out.has(f)).sort();
  expect(packed, 'leave it out in electron-builder.yml, or add it to SHIPPED').toEqual([...SHIPPED].sort());
});
