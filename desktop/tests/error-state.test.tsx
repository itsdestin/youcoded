// @vitest-environment jsdom
// Pins <ErrorState> carrying both retry and report, without (1) shifting general mode (Report bug, then
// Diagnose with the assistant) or (2) letting the type accept an error with no action or no text: compile-time
// pins below, checked by tsconfig.tests.json.

import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { ErrorState } from '../src/renderer/components/ui/states';

afterEach(cleanup);

describe('ErrorState — the shapes that already ship', () => {
  it('renders a specific message with Retry as the primary action', () => {
    const onRetry = vi.fn();
    render(<ErrorState message="Could not read the file." onRetry={onRetry} />);
    expect(screen.getByText('Could not read the file.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps the general pair in its shipped order and emphasis', () => {
    render(
      <ErrorState
        mode="general"
        title="Something went wrong"
        explainer="We could not tell what caused this."
        onReportBug={() => {}}
        onDiagnose={() => {}}
      />,
    );
    const names = screen.getAllByRole('button').map(b => b.textContent);
    expect(names).toEqual(['Report bug', 'Diagnose with the assistant']);
    // The two actions are not styled alike (one is the emphasised action). Which one is filled is judged on the
    // screenshot, not pinned here.
    expect(screen.getByRole('button', { name: 'Diagnose with the assistant' }).className)
      .not.toBe(screen.getByRole('button', { name: 'Report bug' }).className);
  });
});

describe('ErrorState — what the widening adds', () => {
  it('lets one error offer both a retry and a report', () => {
    const onRetry = vi.fn();
    const onReportBug = vi.fn();
    render(
      <ErrorState
        title="Saving failed"
        explainer="The change was not written."
        onRetry={onRetry}
        onReportBug={onReportBug}
      />,
    );
    const names = screen.getAllByRole('button').map(b => b.textContent);
    // The primary (Retry) sits last, at the right-hand end.
    expect(names).toEqual(['Report bug', 'Try again']);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Report bug' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onReportBug).toHaveBeenCalledTimes(1);
  });

  it('orders three actions the same way every time, with Retry last', () => {
    render(
      <ErrorState
        title="Sync failed"
        explainer="We could not tell what caused this."
        onRetry={() => {}}
        onReportBug={() => {}}
        onDiagnose={() => {}}
      />,
    );
    expect(screen.getAllByRole('button').map(b => b.textContent))
      .toEqual(['Report bug', 'Diagnose with the assistant', 'Try again']);
  });

  it('renders only the actions it was given', () => {
    render(<ErrorState title="Gone" explainer="No idea." onReportBug={() => {}} />);
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Report bug']);
  });
});

describe('ErrorState — where the buttons sit (G-28)', () => {
  it('keeps a one-line error’s action inline with its text', () => {
    // The other permitted placement: the action belongs to that line, on its right —
    // the buttons' row sits beside the words in the same line of the notice box.
    const { container } = render(<ErrorState message="Could not read the file." onRetry={() => {}} />);
    const row = container.querySelector('button')!.parentElement!;
    expect(row.parentElement!.textContent).toContain('Could not read the file.');
  });
});

describe('ErrorState — announces itself', () => {
  it('keeps announcing itself as an alert', () => {
    const { container } = render(<ErrorState title="Gone" explainer="No idea." onReportBug={() => {}} />);
    expect((container.firstElementChild as HTMLElement).getAttribute('role')).toBe('alert');
  });
});

describe('ErrorState — the refusals', () => {
  it('refuses an error with no action, and an error with no text', () => {
    // Never rendered: these exist so `tsc` fails if the type loosens (docs/error-message-standards.md).
    const deadEnd = () => (
      // @ts-expect-error an error with no action is a dead end
      <ErrorState message="Fetch failed" />
    );
    const silent = () => (
      // @ts-expect-error an error with no text says nothing
      <ErrorState onRetry={() => {}} />
    );
    const bothTexts = () => (
      // @ts-expect-error a specific message and a general title are different errors
      <ErrorState message="Fetch failed" title="Something went wrong" explainer="x" onRetry={() => {}} />
    );
    expect([deadEnd, silent, bothTexts]).toHaveLength(3);
  });
});
