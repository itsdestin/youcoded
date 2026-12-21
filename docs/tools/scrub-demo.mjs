// Replaces a household name and private-network addresses in the built demo's sample home.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function scrub(text) {
  return text
    .replace(/\b[A-Z][a-z]+ Household\b/g, 'Demo Household')
    .replace(/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g, '100.64.0.50');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const file = join(dir, name);
    const before = readFileSync(file, 'utf8');
    const after = scrub(before);
    if (after !== before) { writeFileSync(file, after); console.log(`scrubbed ${name}`); }
  }
}
