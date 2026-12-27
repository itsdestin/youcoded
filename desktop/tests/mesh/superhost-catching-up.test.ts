// The super-host says while it is still fetching chats or projects, and looks again soon so "done" is said soon after it is true.
// Run: npx vitest run tests/mesh/superhost-catching-up.test.ts   (from desktop/)
import { describe, expect, it, vi } from 'vitest';
import { readStatus, statusText, SuperHostProjects } from '../../src/main/mesh/super-host-projects';

describe('a super-host still catching up', () => {
  it('its status carries it to the other devices, and only while it is true', () => {
    const base = { restartRefused: false, waiting: [] };
    expect(readStatus(statusText('aa', { ...base, catchingUp: true }), 'aa')).toEqual({ ...base, catchingUp: true });
    expect(readStatus(statusText('aa', base), 'aa')).toEqual(base);
  });

  it('is looked at again after seconds, not a minute, until it has caught up', async () => {
    let behind = true; const waits: number[] = []; let next: () => void = () => {};
    const s = new SuperHostProjects({
      holdsRole: () => true, online: async () => [], list: async () => [], nameOf: () => '', have: async () => true, start: async () => ({ ok: true }),
      timer: (fn, ms) => { waits.push(ms); next = fn; return { cancel: () => {} }; },
      publish: async () => {}, catchingUp: () => behind,
    });
    s.start();
    next(); await vi.waitFor(() => expect(waits).toHaveLength(2));
    behind = false;
    next(); await vi.waitFor(() => expect(waits).toHaveLength(3));
    expect(waits.slice(1)).toEqual([10_000, 60_000]);
  });
});
