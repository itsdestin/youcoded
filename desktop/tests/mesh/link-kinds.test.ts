// Guard: every frame kind in the Mesh has an entry in KIND_HEALS (link.ts) saying whether it is durable and what repairs a loss of it. A new `KIND_...` constant without an entry fails here, so nobody adds a
// durable kind whose loss (the outbox is memory only; a relay or keeper can say "stored" and lose it) has no repair.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KIND_HEALS } from '../../src/main/mesh/link';

const ROOT = path.join(__dirname, '..', '..', 'src', 'main', 'mesh');
function files(dir: string): string[] { return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [path.join(dir, e.name)] : [])); }
/** Frame kinds are the string values of `const KIND_X = '...'` outside control/entries.ts (those are entry kinds INSIDE a ctl.entries frame) and store/. */
function frameKinds(): string[] {
  const out: string[] = [];
  for (const f of files(ROOT)) {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    if (rel === 'control/entries.ts' || rel.startsWith('store/')) continue;
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\bconst KIND_[A-Z_]+ = '([^']+)'/g)) out.push(m[1]);
  }
  return out;
}

describe('every frame kind says what heals its loss', () => {
  it('has an entry in KIND_HEALS (with a non-empty repair) for every frame kind in the source', () => {
    const kinds = new Set(frameKinds());
    expect(kinds.size).toBeGreaterThan(15);                                   // the scan found the kinds (a changed naming would otherwise pass vacuously)
    const missing = [...kinds].filter((k) => !KIND_HEALS[k]);
    expect(missing).toEqual([]);
    for (const k of Object.keys(KIND_HEALS)) expect(KIND_HEALS[k].heal.length).toBeGreaterThan(3);
  });
  it('lists no kind that no longer exists', () => {
    const kinds = new Set(frameKinds());
    expect(Object.keys(KIND_HEALS).filter((k) => !kinds.has(k))).toEqual([]);
  });
});
