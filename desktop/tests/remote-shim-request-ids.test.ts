// @vitest-environment jsdom
// Request ids must differ between page loads: counters restart at 0 on reload, and the host
// remembers answered ids for 10 minutes, so a reused id hides a real failure reply.
import { describe, it, expect, vi } from 'vitest';

describe('remote-shim request ids', () => {
  it('two page loads do not produce the same first id', async () => {
    vi.resetModules();
    const a = (await import('../src/renderer/remote-shim')).makeRequestId(1);
    vi.resetModules();
    const b = (await import('../src/renderer/remote-shim')).makeRequestId(1);
    expect(a).not.toBe(b);
    expect(a.split(':')[0]).toBe('anon');
  });
});
