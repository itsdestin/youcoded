// @vitest-environment jsdom
// In a small window the kinds scroll sideways, so arrowing to a hidden one has to bring it into view.
import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import MarketplaceFilterBar, { emptyFilter } from '../src/renderer/components/marketplace/MarketplaceFilterBar';

vi.mock('../src/renderer/state/marketplace-context', () => ({ useMarketplace: () => ({ skillEntries: [], themeEntries: [] }) }));
vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({ useNarrowViewport: () => false }));

function Bar() {
  const [f, setF] = useState(emptyFilter());
  return <MarketplaceFilterBar value={f} onChange={setF} />;
}

describe('marketplace kinds by keyboard', () => {
  it('moves focus to the chosen kind and scrolls it into view', () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = function (this: Element) { scrolled(this.textContent); };
    const { getAllByRole } = render(<Bar />);
    const tabs = getAllByRole('tab');
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' }); // wraps to the last kind, the one off screen
    const chosen = getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')!;
    expect(chosen.textContent).toContain('Themes');
    expect(scrolled).toHaveBeenLastCalledWith(chosen.textContent);
    expect(document.activeElement).toBe(chosen);
  });

  it('keeps its scrollbar in a small window: a mouse with no sideways wheel needs it', () => {
    const { getByRole } = render(<Bar />);
    const scroller = getByRole('tablist').closest('.overflow-x-auto')!;
    // The selector globals.css hides scrollbars with.
    expect(scroller.matches('.overflow-x-auto:not(.overflow-y-auto)')).toBe(false);
  });
});
