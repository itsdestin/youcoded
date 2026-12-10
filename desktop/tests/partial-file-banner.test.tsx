// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { PartialFileBanner } from '../src/renderer/components/artifact-views/PartialFileBanner';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

// The banner offers "Open externally" only where the screen's `openInOs` capability says the computer's apps can be reached.
const screenCan = (caps: typeof DESKTOP_WINDOW_CAPABILITIES) => { (window as any).claude = { capabilities: caps }; };
beforeEach(() => screenCan(DESKTOP_WINDOW_CAPABILITIES));
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('PartialFileBanner', () => {
  it('offers to load the rest while the file is under the full-read ceiling', () => {
    render(<PartialFileBanner sizeBytes={4 * 1024 * 1024} onLoadFull={() => {}} onOpenExternally={() => {}} />);
    expect(screen.getByRole('button', { name: /load the whole file/i })).toBeInTheDocument();
  });

  it('swaps to the external handoff above the ceiling', () => {
    render(<PartialFileBanner sizeBytes={500 * 1024 * 1024} onLoadFull={() => {}} onOpenExternally={() => {}} />);
    expect(screen.queryByRole('button', { name: /load the whole file/i })).toBeNull();
    expect(screen.getByRole('button', { name: /open externally/i })).toBeInTheDocument();
  });

  // A button that silently does nothing is worse than no button (spec §4.3).
  it('offers no action at all on a platform without shell.openPath', () => {
    screenCan(REMOTE_SCREEN_CAPABILITIES);
    render(<PartialFileBanner sizeBytes={500 * 1024 * 1024} onLoadFull={() => {}} onOpenExternally={() => {}} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
