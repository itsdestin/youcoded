// @vitest-environment jsdom
// FilterChip, the app's one pick-any filter pill. That the skills drawer uses it is the ast-grep rules
// no-local-filter-chip-recipe and -command-drawer.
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

  it('takes an aria-label for chips whose visible text carries a glyph', () => {
    render(<FilterChip active={false} onClick={() => {}} aria-label="Favorites only">★ Favorites only</FilterChip>);
    expect(screen.getByRole('checkbox', { name: 'Favorites only' })).toBeTruthy();
  });
});

// Card #135: the files filter panel drew its own smaller chip. Compared to the real pill, not to a class list.
describe('the files filter panel', () => {
  it('draws the shared filter pill', () => {
    render(<><FilterChip active onClick={() => {}}>on</FilterChip><FilterChip active={false} onClick={() => {}}>off</FilterChip></>);
    const lit = screen.getByRole('checkbox', { name: 'on' }).className;
    const unlit = screen.getByRole('checkbox', { name: 'off' }).className;
    render(<FileFilterPopover types={new Set()} onTypesChange={() => {}} sortBy="recent" onSortBy={() => {}} showDeletedAvailable={false} onClose={() => {}} />);
    expect(screen.getByRole('radio', { name: 'Recent' }).className).toBe(lit);
    expect(screen.getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'false')[0].className).toBe(unlit);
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
