// @vitest-environment jsdom
// FilterMenuChip + CheckboxMark, the Resume browser's filter row:
//   1. FilterMenuChip paints FilterChip's recipe and the Select field's chevron.
//   2. CheckboxMark shares the Checkbox control's paints and literal 4px radius.
// That ResumeBrowser uses them is two ast-grep rules (see the bottom).
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { FilterMenuChip } from '../src/renderer/components/ui/FilterMenuChip';
import { FilterChip } from '../src/renderer/components/ui/FilterChip';
import { Checkbox, CheckboxMark } from '../src/renderer/components/ui/Checkbox';
import { pickLabel } from '../src/renderer/components/resume-browser-filters';

afterEach(cleanup);

describe('FilterMenuChip', () => {
  it('is a menu trigger: haspopup and expanded', () => {
    const { rerender } = render(<FilterMenuChip active={false} open={false} onClick={() => {}}>Tags</FilterMenuChip>);
    const chip = screen.getByRole('button', { name: 'Tags' });
    expect(chip.getAttribute('aria-haspopup')).toBe('listbox');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    rerender(<FilterMenuChip active={false} open onClick={() => {}}>Tags</FilterMenuChip>);
    expect(chip.getAttribute('aria-expanded')).toBe('true');
  });
});

describe('FilterChip kind="toggle"', () => {
  it('announces as a pressed button, not a checkbox', () => {
    render(<FilterChip kind="toggle" active onClick={() => {}}>Oldest first</FilterChip>);
    const chip = screen.getByRole('button', { name: 'Oldest first' });
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(chip.getAttribute('role')).toBeNull();
    expect(chip.getAttribute('aria-checked')).toBeNull();
  });

  it('leaves the default kind exactly as it was (the marketplace pin depends on it)', () => {
    render(<FilterChip active={false} onClick={() => {}}>Work</FilterChip>);
    const chip = screen.getByRole('checkbox', { name: 'Work' });
    expect(chip.getAttribute('aria-checked')).toBe('false');
    expect(chip.getAttribute('aria-pressed')).toBeNull();
  });
});

describe('CheckboxMark', () => {
  it('is decoration, drawing a tick only when checked', () => {
    render(
      <>
        <Checkbox checked onChange={() => {}} aria-label="real" />
        <CheckboxMark checked className="mark-on" />
        <Checkbox checked={false} onChange={() => {}} aria-label="real-off" />
        <CheckboxMark checked={false} className="mark-off" />
      </>,
    );
    const markOn = document.querySelector('.mark-on')!;
    const markOff = document.querySelector('.mark-off')!;
    expect(markOn.getAttribute('aria-hidden')).toBe('true');
    expect(markOn.querySelector('svg')).not.toBeNull();
    expect(markOff.querySelector('svg')).toBeNull();
  });
});

describe('chip labels (pickLabel — contract R4)', () => {
  // Nothing picked → the category; one → its name; two or more → category and count ("Tags 2").
  it('names the one pick and counts several', () => {
    expect(pickLabel('Projects', [])).toEqual({ text: 'Projects' });
    expect(pickLabel('Projects', ['youcoded'])).toEqual({ text: 'youcoded' });
    expect(pickLabel('Tags', ['work', 'bug'])).toEqual({ text: 'Tags', count: 2 });
    expect(pickLabel('Projects', ['a', 'b', 'c', 'd'])).toEqual({ text: 'Projects', count: 4 });
  });
});

// ResumeBrowser's side is the ast-grep rules resume-browser-uses-shared-filter-chips and
// resume-browser-no-local-filter-chip-parts (youcoded-dev scripts/ast-grep/rules/).
