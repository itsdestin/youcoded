// A session's pushes reach its audience; the leader gets one with no known recipient.
import { describe, it, expect, vi } from 'vitest';

const sends = vi.hoisted(() => [] as Array<[number, string]>);
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  webContents: { fromId: (id: number) => ({ id }) },
}));
vi.mock('../src/main/renderer-recovery', () => ({
  rendererGeneration: () => 0,
  sendToRenderer: (wc: { id: number }, channel: string) => { sends.push([wc.id, channel]); },
}));
import { createWindowDelivery } from '../src/main/window-delivery';

describe('createWindowDelivery', () => {
  const registry = {
    getLeaderId: () => 1,
    resolveAudience: (sid: string) => ({ windowIds: sid === 'owned' ? [2, 3] : [] }),
  };
  const { sendForSession } = createWindowDelivery({ isDestroyed: () => false, webContents: { id: 9 } } as any, registry as any);

  it('sends to the audience, lets a filling window hold its copy, and falls back to the leader', () => {
    let held: (() => void) | undefined;
    sendForSession('owned', 'a', [], (id, deliver) => { if (id === 3) held = deliver; return id === 3; });
    expect(sends).toEqual([[2, 'a']]);
    held!();
    expect(sends).toEqual([[2, 'a'], [3, 'a']]);
    sendForSession('unknown', 'b', []);
    expect(sends.at(-1)).toEqual([1, 'b']);
  });
});
