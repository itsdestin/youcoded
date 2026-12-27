// The join of the Mesh onto the release branch is built in packages. Each package's missing piece is tagged in the code
// and listed in mesh-join-pending.json, so none can be forgotten.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import pending from './mesh-join-pending.json';

const repo = join(__dirname, '../..');

function tagged(): string[] {
  const found = new Set<string>();
  for (const root of ['desktop/src', 'app/src/main/kotlin']) {
    for (const entry of readdirSync(join(repo, root), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(tsx?|kt)$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      for (const m of readFileSync(file, 'utf8').matchAll(/MESH-STANDIN\((P\d+)\)/g)) found.add(`${m[1]} ${relative(repo, file).replace(/\\/g, '/')}`);
    }
  }
  return [...found].sort();
}

describe('Mesh join stand-ins', () => {
  it('the list names every stand-in in the code, and no other', () => {
    expect(tagged()).toEqual([...pending.standins].sort());
  });

  it('only the listed tests are left out of the type check', () => {
    const file = join(__dirname, '../tsconfig.tests.json');
    const excluded: string[] = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8')).config.exclude;
    expect(excluded.filter((e) => e !== 'node_modules' && e !== 'dist').sort()).toEqual([...pending.pendingTests].sort());
  });

  // Expected to fail until the last package lands: then this and the test above go away with the list.
  it.fails('no stand-in and no left-out test remains', () => {
    expect([...pending.standins, ...pending.pendingTests]).toEqual([]);
  });
});
