// @vitest-environment jsdom
// The iPhone About screen links the exact source for the GPL parts (legal review 2026-12-21, item 1).
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

let os: 'ios' | 'android' | null = 'ios';
vi.mock('../src/renderer/android-page', () => ({ phoneOs: () => os }));
import AboutPopup from '../src/renderer/components/AboutPopup';

afterEach(cleanup);
const setup = () => {
  const openExternal = vi.fn().mockResolvedValue(undefined);
  (window as any).claude = { analytics: { getOptIn: vi.fn().mockResolvedValue(false) }, shell: { openExternal } };
  return openExternal;
};

it('on iPhone, one button opens this build\'s source release', () => {
  os = 'ios';
  const openExternal = setup();
  render(<AboutPopup open onClose={() => {}} platform="android" version="1.4.0" build="57" />);
  fireEvent.click(screen.getByRole('button', { name: 'Source code for the Linux parts' }));
  expect(openExternal).toHaveBeenCalledWith('https://github.com/itsdestin/youcoded/releases/tag/ios-source-1.4.0-57');
});

it('on iPhone with no build number it still opens the source releases list', () => {
  os = 'ios';
  const openExternal = setup();
  render(<AboutPopup open onClose={() => {}} platform="android" version="1.4.0" />);
  fireEvent.click(screen.getByRole('button', { name: 'Source code for the Linux parts' }));
  expect(openExternal).toHaveBeenCalledWith('https://github.com/itsdestin/youcoded/releases?q=ios-source');
});

it('Android and desktop do not show it', () => {
  os = 'android';
  setup();
  render(<AboutPopup open onClose={() => {}} platform="android" version="1.4.0" build="57" />);
  expect(screen.queryByRole('button', { name: 'Source code for the Linux parts' })).toBeNull();
  cleanup();
  os = null;
  render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.4.0" />);
  expect(screen.queryByRole('button', { name: 'Source code for the Linux parts' })).toBeNull();
});
