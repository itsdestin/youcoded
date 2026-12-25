/** @vitest-environment jsdom */
// A chat that ended by itself shows what its program printed, so the cover no longer hides Claude Code's own reason.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const report = vi.fn();
vi.mock('../src/renderer/components/development/BugReportPopup', () => ({
  BugReportPopup: (p: { open: boolean; context?: unknown }) => { if (p.open) report(p.context); return null; },
}));

import AttentionBanner from '../src/renderer/components/AttentionBanner';
import { EndedGate } from '../src/renderer/components/MovedGate';
import { lastLines } from '../src/renderer/hooks/terminal-registry';

afterEach(() => { cleanup(); report.mockClear(); });

const SAID = 'Error: unknown option --resume-me';
const open = () => fireEvent.click(screen.getByRole('button', { name: /Details/ }));

describe.each([
  ['the cover', (talked: boolean, said?: string) => <EndedGate talked={talked} said={said} onClose={() => {}} onAgain={() => {}} />],
  ['the notice under the messages', (talked: boolean, said?: string) => <AttentionBanner state="session-died" ended={{ talked, said, onClose: () => {}, onAgain: () => {} }} />],
])('%s', (_name, draw) => {
  it('keeps what the program printed under Details and offers Report bug', () => {
    render(draw(false, SAID));
    expect(screen.getByText('Session ended unexpectedly.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    open();
    expect(screen.getByText(SAID)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Report bug' }));
    expect(report).toHaveBeenLastCalledWith({ surface: 'Chat', error: SAID });
  });

  it('keeps screen text that may hold the conversation out of a bug report', () => {
    render(draw(true, SAID));
    fireEvent.click(screen.getByRole('button', { name: 'Report bug' }));
    expect(report).toHaveBeenLastCalledWith({ surface: 'Chat' });
  });

  it('has no Details when nothing was printed', () => {
    render(draw(false));
    expect(screen.queryByRole('button', { name: /Details/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
  });
});

it('takes the last lines with words in them', () => {
  const screenText = ['old', ...Array.from({ length: 12 }, (_, i) => `line ${i}   `), '', '──────', '╭────╮', ''].join('\n');
  expect(lastLines(screenText)).toBe(Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n'));
  expect(lastLines('\n  \n')).toBeUndefined();
  expect(lastLines(null)).toBeUndefined();
});
