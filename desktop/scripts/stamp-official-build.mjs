#!/usr/bin/env node
// Marks an official build so it sends the daily check-in (src/main/official-build.ts). Release
// workflows only. Fails loudly: an unstamped release would vanish from the counts unnoticed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, '..', 'src', 'main', 'official-build.ts');
const before = 'export const OFFICIAL_BUILD: boolean = false;';
const after = 'export const OFFICIAL_BUILD: boolean = true;';

const text = fs.readFileSync(file, 'utf8');
if (text.includes(after)) {
  console.log('official-build: already stamped');
} else if (!text.includes(before)) {
  console.error(`official-build: expected "${before}" in ${file} — refusing to guess`);
  process.exit(1);
} else {
  fs.writeFileSync(file, text.replace(before, after));
  if (!fs.readFileSync(file, 'utf8').includes(after)) {
    console.error('official-build: stamp did not stick');
    process.exit(1);
  }
  console.log('official-build: stamped as an official release');
}
