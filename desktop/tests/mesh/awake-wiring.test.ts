// The keep-awake pieces are wired where they must be (source checks: booting a whole Mesh service just to see two calls is far heavier than the lines it pins).
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/guard-scope';

const ROOT = join(__dirname, '..', '..', '..');
const boot = readSource(join(ROOT, 'desktop', 'src', 'main', 'mesh', 'boot-hook.ts'));
const service = readSource(join(ROOT, 'app', 'src', 'main', 'kotlin', 'com', 'youcoded', 'app', 'runtime', 'BackendService.kt'));

describe('keep-awake wiring', () => {
  it('boot-hook starts the reply hold with the move host answer and stores its stop function', () => {
    expect(boot).toMatch(/stopAwake = startReplyAwake\(\{[^}]*anyReplyRunning: \(\) => moveHost\(\)\?\.anyReplyRunning\?\.\(\)/);
  });
  it('the Mesh teardown releases the hold before anything else stops', () => {
    const teardown = boot.slice(boot.indexOf('const teardown'), boot.indexOf('try {', boot.indexOf('const teardown')));
    expect(teardown).toContain('stopAwake?.(); stopAwake = null;');
  });
  it('the phone service gives back both locks when it is destroyed', () => {
    const body = service.slice(service.indexOf('override fun onDestroy'), service.indexOf('Start, wait, restart'));
    expect(body).toContain('setKeepAwake(false)');
    expect(body).toContain('setMulticastLock(false)');
  });
});
