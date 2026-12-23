// Libraries with a published security fix must not slip back below it (a lockfile merge or a
// re-resolve can quietly restore an old copy). EVERY installed copy counts, nested ones too.
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');

type Floor = { lock: string; name: string; min: string };
const DESKTOP = 'desktop/package-lock.json';
const FLOORS: Floor[] = [
  { lock: DESKTOP, name: 'http-cache-semantics', min: '4.3.0' },
  { lock: DESKTOP, name: 'css-what', min: '8.1.0' },
  { lock: DESKTOP, name: 'mammoth', min: '1.12.3' },
  { lock: DESKTOP, name: 'vite', min: '8.3.7' },
  { lock: DESKTOP, name: 'hono', min: '4.13.26' },
  { lock: 'ios/runtime/package-lock.json', name: 'undici', min: '7.30.1' },
];

const num = (v: string) => v.split('-')[0].split('.').map(Number);
const atLeast = (have: string, min: string) => {
  const [a, b] = [num(have), num(min)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

describe('security fixes stay installed', () => {
  it.each(FLOORS)('$lock: $name is $min or newer', ({ lock, name, min }) => {
    const packages: Record<string, { version: string }> =
      JSON.parse(fs.readFileSync(path.join(ROOT, lock), 'utf8')).packages;
    const copies = Object.entries(packages).filter(([key]) => key.endsWith(`node_modules/${name}`));
    expect(copies.length).toBeGreaterThan(0);
    expect(copies.filter(([, p]) => !atLeast(p.version, min)).map(([key, p]) => `${key}@${p.version}`)).toEqual([]);
  });
});
