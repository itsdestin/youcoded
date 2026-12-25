// @vitest-environment jsdom
// FilterChip, the app's one pick-any filter pill. Pinned: its classes are the Marketplace's recipe, so a
// change repaints it. That the skills drawer uses it is the ast-grep rules no-local-filter-chip-recipe and
// -command-drawer.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { FilterChip } from '../src/renderer/components/ui/FilterChip';
import { FileFilterPopover } from '../src/renderer/components/project-view/FileFilterPopover';

vi.mock('../src/renderer/state/marketplace-context', () => ({
  useMarketplace: () => ({ skillEntries: [], themeEntries: [] }),
}));
// Force the WIDE layout so the chip row itself renders (narrow hides it in a sheet).
vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({
  useNarrowViewport: () => false,
  NARROW_VIEWPORT_QUERY: '(max-width: 639.98px)',
}));

import MarketplaceFilterBar, { emptyFilter } from '../src/renderer/components/marketplace/MarketplaceFilterBar';

afterEach(cleanup);

// The Marketplace's pre-extraction Chip recipe, verbatim — except the corner, which is now the
// theme's control corner instead of a fixed pill (decisions "Control shape follows the theme").
// The lit chip's border is see-through, not absent: without it a lit chip stood 2px shorter (card #135).
const ACTIVE = 'px-3 py-1 rounded-control text-sm transition-colors bg-accent text-on-accent border border-transparent';
const INACTIVE = 'px-3 py-1 rounded-control text-sm transition-colors bg-inset text-fg-2 hover:text-fg border border-edge hover:border-edge-dim';

describe('FilterChip', () => {
  it('is a checkbox that reports its state and toggles on click', () => {
    const onClick = vi.fn();
    render(<FilterChip active={false} onClick={onClick}>Work</FilterChip>);
    const chip = screen.getByRole('checkbox', { name: 'Work' });
    expect(chip.getAttribute('aria-checked')).toBe('false');
    expect(chip.getAttribute('type')).toBe('button');
    fireEvent.click(chip);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders the Marketplace recipe verbatim in both states', () => {
    render(
      <>
        <FilterChip active onClick={() => {}}>On</FilterChip>
        <FilterChip active={false} onClick={() => {}}>Off</FilterChip>
      </>,
    );
    expect(screen.getByRole('checkbox', { name: 'On' }).className).toBe(ACTIVE);
    expect(screen.getByRole('checkbox', { name: 'Off' }).className).toBe(INACTIVE);
  });

  it('takes an aria-label for chips whose visible text carries a glyph', () => {
    render(<FilterChip active={false} onClick={() => {}} aria-label="Favorites only">★ Favorites only</FilterChip>);
    expect(screen.getByRole('checkbox', { name: 'Favorites only' })).toBeTruthy();
  });
});

// Card #135: the files filter panel drew its own smaller chip.
describe('the files filter panel', () => {
  it('draws the shared filter pill', () => {
    render(<FileFilterPopover types={new Set()} onTypesChange={() => {}} sortBy="recent" onSortBy={() => {}} showDeletedAvailable={false} onClose={() => {}} />);
    expect(screen.getByRole('radio', { name: 'Recent' }).className).toBe(ACTIVE);
    expect(screen.getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'false')[0].className).toBe(INACTIVE);
  });
});

describe('MarketplaceFilterBar after the extraction', () => {
  // The marketplace bar uses two pick-one dropdowns, not chips; the skills drawer still uses FilterChip.
  it('draws no pick-any chips — its choices are dropdowns', () => {
    render(<MarketplaceFilterBar value={emptyFilter()} onChange={() => {}} />);
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.getByLabelText('What it does')).toBeTruthy();
    expect(screen.getByLabelText('Sort')).toBeTruthy();
  });

});
