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

// Sizes are MiB-based like every size string in the app. The bar shares its width with a button, so
// the copy is a label plus a fraction.
describe('PartialFileBanner', () => {
  it('states how much of how much, so the notice is information not a refusal', () => {
    const { container } = render(<PartialFileBanner sizeBytes={8.4 * 1024 * 1024} onLoadFull={() => {}} onOpenExternally={() => {}} />);
    expect(container.textContent).toMatch(/3\.1\D+8\.8/);
  });

  // On a phone the sentence and the button do not fit on one line: the size must not be cut to "Sh…".
  it('wraps the button under the sentence instead of cutting the size off', () => {
    render(<PartialFileBanner sizeBytes={4 * 1024 * 1024} onLoadFull={() => {}} onOpenExternally={() => {}} />);
    const text = screen.getByText(/Showing/);
    expect(text.className).not.toMatch(/truncate|min-w-0/);
    // styling-hook: wrapping is what keeps the size from being cut off on a phone; jsdom has no layout
    expect(text.parentElement!.className).toMatch(/flex-wrap/);
  });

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
