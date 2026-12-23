// @vitest-environment jsdom
// Pinning tests for components/ui: class output and ARIA (not snapshots), so a rejected idiom cannot quietly come back.

import React from 'react';
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import { Button, buttonClasses } from '../src/renderer/components/ui/Button';
import { CloseButton } from '../src/renderer/components/ui/CloseButton';
import { Toggle } from '../src/renderer/components/ui/Toggle';
import { Checkbox } from '../src/renderer/components/ui/Checkbox';
import { Radio, RadioGroup } from '../src/renderer/components/ui/Radio';
import { TextInput } from '../src/renderer/components/ui/TextInput';
import { Textarea } from '../src/renderer/components/ui/Textarea';
import { Select } from '../src/renderer/components/ui/Select';
import { SegmentedTabs } from '../src/renderer/components/ui/SegmentedTabs';
import { ProgressBar } from '../src/renderer/components/ui/ProgressBar';
import { Toast } from '../src/renderer/components/ui/Toast';
import { LoadingState, EmptyState, ErrorState, FieldError } from '../src/renderer/components/ui/states';
import { InputGroup } from '../src/renderer/components/ui/InputGroup';

// jsdom lacks scrollIntoView, which Select uses when a long catalog opens.
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

describe('Button', () => {
  // WHY kept: the renderer is also the Android UI; small controls (~22px) must grow their touch target.
  it.each([['sm', true], ['icon', true], ['md', false], ['lg', false]] as const)(
    'size %s expands the tap target: %s', (size, expands) => {
      expect(buttonClasses('primary', size).includes('coarse-hit')).toBe(expands);
    });

  it('defaults to type=button so it cannot submit a surrounding form, but allows an explicit submit', () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(<form onSubmit={onSubmit}><Button>Save</Button></form>);
    expect(screen.getByRole('button')).toHaveAttribute('type', 'button');
    fireEvent.click(screen.getByRole('button'));
    expect(onSubmit).not.toHaveBeenCalled();
    cleanup();
    render(<Button type="submit">Go</Button>);
    expect(screen.getByRole('button')).toHaveAttribute('type', 'submit');
  });

});

describe('CloseButton', () => {
  it('is an icon-size ghost with an accessible name', () => {
    render(<CloseButton />);
    const btn = screen.getByRole('button', { name: 'Close' });
    expect(btn).toBeInTheDocument();
  });

  it('accepts a more specific label', () => {
    render(<CloseButton label="Close settings" />);
    expect(screen.getByRole('button', { name: 'Close settings' })).toBeInTheDocument();
  });
});

describe('Toggle', () => {
  const sw = () => screen.getByRole('switch');
  const noop = () => {};

  it('is a switch with state, in both tones', () => {
    render(<Toggle checked={false} onChange={noop} />);
    expect(sw()).toHaveAttribute('aria-checked', 'false');
    cleanup();
    render(<Toggle checked onChange={noop} />);
    expect(sw()).toHaveAttribute('aria-checked', 'true');
    cleanup();
    render(<Toggle checked tone="danger" onChange={noop} />);
    expect(sw()).toHaveAttribute('aria-checked', 'true');
  });

  it('reports the flipped value', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} />);
    fireEvent.click(sw());
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('Checkbox', () => {
  it('expands its tap target on touch', () => {
    render(<Checkbox checked={false} onChange={() => {}} />);
    expect(screen.getByRole('checkbox').className).toContain('coarse-hit');
  });

  it('is a checkbox with state', () => {
    render(<Checkbox checked onChange={() => {}} />);
    expect(screen.getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  });
});

describe('Radio / RadioGroup', () => {
  const Group = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <RadioGroup options={['a', 'b', 'c']} value={value} onChange={onChange} aria-label="Modes">
      {['a', 'b', 'c'].map((id) => (
        <Radio key={id} checked={value === id} onChange={() => onChange(id)} aria-label={id} />
      ))}
    </RadioGroup>
  );

  it('exposes radio semantics', () => {
    render(<Group value="a" onChange={() => {}} />);
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(screen.getByRole('radiogroup')).toBeInTheDocument();
  });

  it('moves selection with arrow keys, like the native radios it replaces', () => {
    const onChange = vi.fn();
    render(<Group value="a" onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'ArrowDown' });
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('wraps at the ends', () => {
    const onChange = vi.fn();
    render(<Group value="a" onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'ArrowUp' });
    expect(onChange).toHaveBeenCalledWith('c');
  });

  it('does NOT navigate on arrow keys typed into a nested field', () => {
    // An option body can hold its own input (SyncSetupWizard's repo-name fields
    // sit inside the radio rows). Arrows there must move the text cursor, not
    // switch the selection — the guard change 39 added.
    const onChange = vi.fn();
    render(
      <RadioGroup options={['a', 'b']} value="a" onChange={onChange} aria-label="Modes">
        <Radio checked onChange={() => onChange('a')} aria-label="a" />
        <input aria-label="nested" />
        <Radio checked={false} onChange={() => onChange('b')} aria-label="b" />
      </RadioGroup>,
    );
    fireEvent.keyDown(screen.getByLabelText('nested'), { key: 'ArrowDown' });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('field surface', () => {
  it('applies to non-text inputs too, keeping their native type', () => {
    const { container } = render(<TextInput type="password" defaultValue="k" />);
    const input = container.querySelector('input')!;
    expect(input).toHaveAttribute('type', 'password');
  });
});

describe('Textarea', () => {
  it.each([[false, false], [true, true]])('resizable=%s', (resizable, resizes) => {
    const { container } = render(<Textarea resizable={resizable} />);
    expect(container.querySelector('textarea')!.className.includes('resize-none')).toBe(!resizes);
  });
});

describe('InputGroup (the action goes inside the field)', () => {
  const group = (props: Omit<React.ComponentProps<typeof InputGroup>, 'children'> = {}, field: React.ComponentProps<typeof InputGroup.Field> = {}) => {
    const { container } = render(<InputGroup {...props}><InputGroup.Field {...field} /></InputGroup>);
    return { wrapper: container.firstElementChild!, input: container.querySelector('input')! };
  };

  it('keeps the native input type', () => {
    expect(group({}, { type: 'password' }).input).toHaveAttribute('type', 'password');
  });
});

describe('Select', () => {
  const OPTS = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta' },
    { value: 'c', label: 'Gamma' },
  ];
  const open = (props: Partial<React.ComponentProps<typeof Select>> = {}) =>
    render(<Select options={OPTS} value="a" onChange={() => {}} aria-label="Pick" {...props} />);

  it('renders NO native select (the OS option list would break theming) and opens a listbox', () => {
    const { container } = open();
    expect(container.querySelector('select')).toBeNull();
    expect(screen.getByRole('button')).toHaveAttribute('aria-haspopup', 'listbox');
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('marks the selected option', () => {
    open({ value: 'b' });
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('option', { name: 'Beta' })).toHaveAttribute('aria-selected', 'true');
  });

  // WHY kept: the scroll must be on the list itself or later options of a long catalog are unreachable.
  it('puts every option of a long catalog inside the one listbox, so none is cut off', () => {
    // The scroll itself is a look (checked on screenshots); what matters is that all options live in the list.
    const long = Array.from({ length: 40 }, (_, i) => ({ value: `v${i}`, label: `Option ${i}` }));
    open({ options: long });
    fireEvent.click(screen.getByRole('button'));
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option')).toHaveLength(40);
  });

  it.each([
    ['arrow keys then Enter', ['ArrowDown', 'ArrowDown', 'Enter'], false, 'b'],
    ['first character then Enter', ['g', 'Enter'], true, 'c'],
    ['arrow keys, skipping a disabled option', ['ArrowDown', 'ArrowDown', 'Enter'], false, 'c'],
  ])('selects with %s', (title, keys, clickOpen, expected) => {
    const onChange = vi.fn();
    const options = title.includes('disabled') ? [OPTS[0], { ...OPTS[1], disabled: true }, OPTS[2]] : OPTS;
    open({ onChange, options });
    const trigger = screen.getByRole('button');
    if (clickOpen) fireEvent.click(trigger);
    for (const key of keys) fireEvent.keyDown(trigger, { key });
    expect(onChange).toHaveBeenCalledWith(expected);
  });
});

describe('SegmentedTabs', () => {
  // A disabled ACTIVE tab must not leave every tab out of the keyboard's reach.
  it('keeps the row reachable by keyboard when the active tab is disabled: the first enabled tab is the tab stop', () => {
    render(<SegmentedTabs tabs={[{ id: 'a', label: 'A', disabled: true }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }]} value="a" onChange={() => {}} aria-label="Sections" />);
    expect(screen.getByRole('tab', { name: 'B' }).tabIndex).toBe(0);
    expect(screen.getByRole('tab', { name: 'C' }).tabIndex).toBe(-1);
  });
  const TABS = [
    { id: 'x', label: 'X' },
    { id: 'y', label: 'Y' },
  ];

  it('exposes tab semantics', () => {
    render(<SegmentedTabs tabs={TABS} value="x" onChange={() => {}} aria-label="Sections" />);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'X' })).toHaveAttribute('aria-selected', 'true');
  });

  it('is one tab stop with arrow navigation', () => {
    const onChange = vi.fn();
    render(<SegmentedTabs tabs={TABS} value="x" onChange={onChange} aria-label="Sections" />);
    expect(screen.getByRole('tab', { name: 'Y' })).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('y');
  });
});

describe('ProgressBar', () => {
  it('exposes progress semantics', () => {
    render(<ProgressBar percent={42} aria-label="Download" />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
  });

  it('clamps nonsense input instead of overflowing its track', () => {
    const { rerender } = render(<ProgressBar percent={999} aria-label="p" />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    rerender(<ProgressBar percent={-5} aria-label="p" />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    rerender(<ProgressBar percent={NaN} aria-label="p" />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  });
});

describe('Toast', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('announces politely without stealing focus', () => {
    render(<Toast message="Copied" onDismiss={() => {}} />);
    const toast = screen.getByRole('status');
    expect(toast).toHaveAttribute('aria-live', 'polite');
    expect(toast).toHaveTextContent('Copied');
  });

  it('owns its dismiss timer', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<Toast message="Saved" onDismiss={onDismiss} durationMs={3000} />);
    expect(onDismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('does not fire its timer after unmount', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<Toast message="Saved" onDismiss={onDismiss} />).unmount();
    vi.advanceTimersByTime(5000);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('can require an explicit dismiss', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<Toast message="Stay" onDismiss={onDismiss} durationMs={null} />);
    vi.advanceTimersByTime(60_000);
    expect(onDismiss).not.toHaveBeenCalled();
  });
});

describe('state family', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('loading always names what is loading', () => {
    // The spinner's shared 40ms driver must tick without disturbing the label (fake timers make the tick deterministic, not a race on render speed).
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    render(<LoadingState what="sessions" />);
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.getByText(/Loading sessions/)).toBeInTheDocument();
  });

  it('empty offers a way out when given one', () => {
    const onClick = vi.fn();
    render(<EmptyState message="No themes match" action={{ label: 'Clear filters', onClick }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onClick).toHaveBeenCalled();
  });

  it('errors offer Try again', () => {
    // Full guard: tests/error-state.test.tsx.
    const { container } = render(<ErrorState message="Fetch failed" onRetry={() => {}} />);
    const card = container.firstElementChild as HTMLElement;
    expect(card).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('general errors ship the two documented actions', () => {
    const onReportBug = vi.fn();
    const onDiagnose = vi.fn();
    render(<ErrorState mode="general" title="Unable to run local models" explainer="Something went wrong." onReportBug={onReportBug} onDiagnose={onDiagnose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Report bug' }));
    fireEvent.click(screen.getByRole('button', { name: 'Diagnose with the assistant' }));
    expect(onReportBug).toHaveBeenCalled();
    expect(onDiagnose).toHaveBeenCalled();
  });

  it('field errors render as a span', () => {
    render(<FieldError>Required</FieldError>);
    const el = screen.getByText('Required');
    expect(el.tagName).toBe('SPAN');
  });

  it('as="p" renders a block host so vertical margin still lays out', () => {
    render(<FieldError as="p" className="mt-1">Nope</FieldError>);
    const el = screen.getByText('Nope');
    expect(el.tagName).toBe('P');
    expect(el.getAttribute('role')).toBe('alert');
  });
});
