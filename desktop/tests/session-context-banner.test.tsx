// @vitest-environment jsdom
// The strip above a conversation is the ONLY way into the panel, so how pressable it is matters.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { SessionContextBanner } from '../src/renderer/components/SessionContextBanner';
import type { SessionContext } from '../src/shared/types';

afterEach(cleanup);

const fits: SessionContext = {
  projectInstructions: { path: '/w/CLAUDE.md', truncated: false },
  skills: [{ id: 'a', label: 'a' }], tools: ['Read'], droppedMcpServers: [],
};

describe('the whole row opens the panel', () => {
  // The whole row is the button.
  it('pressing the sentence opens it, not just the corner', () => {
    const onOpen = vi.fn();
    render(<SessionContextBanner context={fits} onOpen={onOpen} />);
    fireEvent.click(screen.getByText(/Started with/));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('is ONE control, not a control inside a control', () => {
    // A <button> may not contain another interactive element, so "Details" only looks like one.
    render(<SessionContextBanner context={fits} onOpen={vi.fn()} />);
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('reaches the panel from the keyboard', () => {
    const onOpen = vi.fn();
    render(<SessionContextBanner context={fits} onOpen={onOpen} />);
    const row = screen.getByRole('button');
    row.focus();
    expect(row).toHaveFocus();
    fireEvent.click(row);   // what Enter/Space dispatch on a real <button>
    expect(onOpen).toHaveBeenCalled();
  });

  it('claims nothing was left out for a small model with no skills to leave out', () => {
    const said = (context: SessionContext) => {
      const r = render(<SessionContextBanner context={context} onOpen={vi.fn()} />);
      const text = r.container.textContent!;
      r.unmount();
      return text;
    };
    expect(said({ ...fits, skillsOffered: false, skills: [] })).toBe(said({ ...fits, skills: [] }));
  });

  it('calls a window small only when its size is known', () => {
    const cut: SessionContext = { ...fits, skillsOffered: false, contextWindowTokens: 8000 };
    const r = render(<SessionContextBanner context={cut} onOpen={vi.fn()} />);
    expect(r.container.textContent).toMatch(/small/);
    r.rerender(<SessionContextBanner context={{ ...cut, contextWindowTokens: null }} onOpen={vi.fn()} />);
    expect(r.container.textContent).not.toMatch(/small/);
    expect(r.container.textContent).toMatch(/left out/);
  });

  it('tells the person when something was left out, unlike the banner for a context that fit', () => {
    // WHY kept: a skills list that was cut must not read like the all-clear banner.
    const cut: SessionContext = { ...fits, skillsOffered: false, skills: [{ id: 'a', label: 'a' }] };
    const fit = render(<SessionContextBanner context={fits} onOpen={vi.fn()} />);
    const fitText = fit.container.textContent;
    fit.unmount();
    const left = render(<SessionContextBanner context={cut} onOpen={vi.fn()} />);
    expect(left.container.textContent).not.toBe(fitText);
  });
});
