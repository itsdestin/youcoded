// Skill/theme installs can outlast the 30 s default, so every install call carries the long wait.
import { describe, it, expect } from 'vitest';
import { bridgeSource } from './helpers/bridge-source';

const src = bridgeSource('shim');

describe('install requests wait long enough', () => {
  it.each(['skills:install', 'skills:update', 'marketplace:install', 'theme-marketplace:install', 'theme-marketplace:update'])('%s', (ch) => {
    const line = src.split('\n').find((l) => l.includes(`invoke('${ch}',`));
    expect(line, ch).toBeTruthy();
    expect(line).toContain('INSTALL');
  });
  it('the wait is minutes, not 30 s', () => {
    expect(src).toMatch(/INSTALL_TIMEOUT_MS = 5 \* 60_000/);
  });
});
