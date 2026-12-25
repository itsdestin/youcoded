// @vitest-environment jsdom
// SearchFilterPill's sliders trigger is optional: no onToggleFilter, no button.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { SearchFilterPill } from '../src/renderer/components/ui/SearchFilterPill';

afterEach(cleanup);

describe('SearchFilterPill', () => {
  it('renders no trigger when onToggleFilter is absent', () => {
    const { container, getByLabelText } = render(
      <SearchFilterPill value="" onChange={() => {}} placeholder="Search…" inputAriaLabel="Search the marketplace" />,
    );
    expect(getByLabelText('Search the marketplace')).toBeTruthy();
    expect(container.querySelector('button')).toBeNull();
  });

  it('renders the trigger with its badge when onToggleFilter is given', () => {
    const onToggle = vi.fn();
    const { getByRole } = render(
      <SearchFilterPill
        value="" onChange={() => {}} placeholder="Search…" inputAriaLabel="Search"
        activeFilters={2} filterOpen={false} onToggleFilter={onToggle}
      />,
    );
    const btn = getByRole('button', { name: 'Filters (2 active)' });
    btn.click();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(btn.textContent).toContain('2');
  });

  it('uses the caller-supplied idle label', () => {
    const { getByRole } = render(
      <SearchFilterPill
        value="" onChange={() => {}} placeholder="Search…" inputAriaLabel="Search"
        onToggleFilter={() => {}} filterLabel="Filters"
      />,
    );
    expect(getByRole('button', { name: 'Filters' })).toBeTruthy();
  });

  it('offers Clear search only while something is typed', () => {
    const onChange = vi.fn();
    const props = { onChange, placeholder: 'Search…', inputAriaLabel: 'Search' };
    const { queryByRole, rerender, getByRole } = render(<SearchFilterPill {...props} value="" />);
    expect(queryByRole('button', { name: 'Clear search' })).toBeNull();
    rerender(<SearchFilterPill {...props} value="civic" />);
    getByRole('button', { name: 'Clear search' }).click();
    expect(onChange).toHaveBeenCalledWith('');
  });
});
