// Every launch reports "no theme icon"; the window already has the app's own, so setting it again is wasted work.
import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) } }));
vi.mock('../src/main/app-icon', () => ({
  loadDefaultAppIcon: vi.fn(() => 'own-icon'), fitForMacDock: (i: unknown) => i, chooseDockIcon: () => 'default', hasLiquidGlass: () => false,
}));
vi.mock('../src/main/mac-icon-look', () => ({ readMacIconLook: () => 'default', watchMacIconLook: () => {} }));
vi.mock('../src/main/buddy-tray', () => ({ setBuddyTrayTheme: () => {} }));
vi.mock('../src/main/windows-taskbar-icon', () => ({ applyWindowsTaskbarIcon: async () => {} }));
vi.mock('../src/main/ipc/appearance', () => ({ SAFE_SLUG_RE: /^[a-z0-9-]+$/ }));

const { applyThemeIcons } = await import('../src/main/theme-icon-swap');

describe('applyThemeIcons', () => {
  it('leaves a new window alone without a theme icon, and puts the own icon back after one', () => {
    const win = { isDestroyed: () => false, setIcon: vi.fn() };
    applyThemeIcons(win as never, null);
    expect(win.setIcon).not.toHaveBeenCalled();
    applyThemeIcons(win as never, { app: 'data:image/png;base64,AAAA' });
    applyThemeIcons(win as never, null);
    expect(win.setIcon).toHaveBeenCalledTimes(2);
    expect(win.setIcon).toHaveBeenLastCalledWith('own-icon');
  });
});
