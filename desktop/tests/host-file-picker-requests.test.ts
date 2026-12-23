// Asking for files twice on a paired screen: a slow upload keeps its own answer, and the second press gets a fresh menu.
import { describe, expect, it, vi } from 'vitest';
import { hostPick, requestHostPick } from '../src/renderer/state/host-file-picker';

describe('asking for files again while the first are still uploading', () => {
  it('keeps the first upload and opens a new menu', async () => {
    const off = hostPick.subscribe(vi.fn());
    let uploaded: (p: string[]) => void = () => {};
    const first = requestHostPick({ kind: 'files', fromDevice: () => new Promise((r) => { uploaded = r; }) });
    const one = hostPick.get()!;
    void one.fromDevice!().then(one.answer);
    const second = requestHostPick({ kind: 'files' });
    const two = hostPick.get()!;
    expect(two.id).not.toBe(one.id);
    uploaded(['/uploads/photo.png']);
    expect(await first).toEqual(['/uploads/photo.png']);
    expect(hostPick.get()).toBe(two);
    two.answer([]);
    expect(await second).toEqual([]);
    off();
  });

  it('an unanswered menu is cancelled by the next request', async () => {
    const off = hostPick.subscribe(vi.fn());
    const first = requestHostPick({ kind: 'files' });
    void requestHostPick({ kind: 'files' });
    expect(await first).toEqual([]);
    hostPick.get()!.answer([]);
    off();
  });
});
