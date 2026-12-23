// The Devices state never waits for the old chats to be measured, and pokes the windows once the figure is in.
import { describe, it, expect, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';

describe('the old-chats figure in the Devices state', () => {
  it('is measured in the background, then sent; nothing stored sends no figure', async () => {
    for (const [stored, sent] of [[4096, 4096], [0, undefined]] as const) {
      let done!: (n: number) => void;
      const oldChatsBytes = vi.fn(() => new Promise<number>((r) => { done = r; }));
      const changed = vi.fn();
      let now = 0;
      const ui = new MeshDevicesUi({ oldChatsBytes } as never, { changed, now: () => now });
      const figure = () => (ui as unknown as { oldSize(): { keepOldChatsBytes?: number } }).oldSize().keepOldChatsBytes;
      expect(figure()).toBeUndefined();
      expect(figure()).toBeUndefined();
      expect(oldChatsBytes).toHaveBeenCalledTimes(1);
      done(stored);
      await new Promise((r) => setTimeout(r, 0));
      expect(figure()).toBe(sent);
      expect(changed).toHaveBeenCalledTimes(stored ? 1 : 0);
      now += 61_000; figure();
      expect(oldChatsBytes).toHaveBeenCalledTimes(2);
    }
  });
});
