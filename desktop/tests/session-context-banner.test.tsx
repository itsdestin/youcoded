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

  it('does not claim anything was left out for a small model with no skills to leave out', () => {
    render(<SessionContextBanner context={{ ...fits, skillsOffered: false, skills: [] }} onOpen={vi.fn()} />);
    expect(screen.queryByText(/were left out/)).toBeNull();
  });

  it('calls a window small only when its size is known', () => {
    const cut: SessionContext = { ...fits, skillsOffered: false, contextWindowTokens: 8000 };
    const { rerender } = render(<SessionContextBanner context={cut} onOpen={vi.fn()} />);
    expect(screen.getByText(/context window is small/)).toBeInTheDocument();
    rerender(<SessionContextBanner context={{ ...cut, contextWindowTokens: null }} onOpen={vi.fn()} />);
    expect(screen.queryByText(/small/)).toBeNull();
    expect(screen.getByText(/doesn’t know this model’s context window, so some rules and skills were left out/)).toBeInTheDocument();
  });

  it('goes amber and says so when something was left out', () => {
    const cut: SessionContext = { ...fits, skillsOffered: false, skills: [{ id: 'a', label: 'a' }] };
    render(<SessionContextBanner context={cut} onOpen={vi.fn()} />);
    expect(screen.getByText(/were left out/)).toBeInTheDocument();
    expect(screen.getByRole('button').className).toContain('border-amber-700/40');
  });

  it('stays calm when the skill list was withheld but there are no skills', () => {
    const none: SessionContext = { ...fits, skillsOffered: false, skills: [] };
    render(<SessionContextBanner context={none} onOpen={vi.fn()} />);
    expect(screen.queryByText(/were left out/)).toBeNull();
    expect(screen.getByText(/Started with/)).toBeInTheDocument();
  });
});
