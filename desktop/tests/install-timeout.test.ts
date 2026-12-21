// Skill/theme installs can take longer than the 30 s default; they used to time out with a raw
// "Request skills:install timed out" while the install kept running. Source pin: every install call carries the long wait.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const src = readFileSync(join(__dirname, '..', 'src', 'renderer', 'remote-shim.ts'), 'utf8');

describe('install requests wait long enough', () => {
  it.each(['skills:install', 'skills:install-many', 'skills:update', 'marketplace:install', 'theme-marketplace:install', 'theme-marketplace:update'])('%s', (ch) => {
    const line = src.split('\n').find((l) => l.includes(`invoke('${ch}',`));
    expect(line, ch).toBeTruthy();
    expect(line).toContain('INSTALL');
  });
  it('the wait is minutes, not 30 s', () => {
    expect(src).toMatch(/INSTALL_TIMEOUT_MS = 5 \* 60_000/);
  });
});
