import { describe, it, expect } from 'vitest';
import { survivingMainWindow } from '../src/main/surviving-main-window';

const win = (destroyed: boolean) => ({ isDestroyed: () => destroyed });

describe('survivingMainWindow', () => {
  it('keeps the first window while it is alive', () => {
    const first = win(false);
    expect(survivingMainWindow(first, { getMainWindowIds: () => [2] }, () => win(false))).toBe(first);
  });
  it('falls back to a surviving main window once the first is closed', () => {
    const second = win(false);
    const got = survivingMainWindow(win(true), { getMainWindowIds: () => [5, 7] }, (id) => (id === 5 ? win(true) : second));
    expect(got).toBe(second);
  });
  it('returns null when nothing is left', () => {
    expect(survivingMainWindow(win(true), { getMainWindowIds: () => [] }, () => null)).toBeNull();
  });
});
