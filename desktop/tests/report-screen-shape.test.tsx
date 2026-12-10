// @vitest-environment jsdom
// Behaviour of the ticket screen: AI help staying behind its disclosure (R17), error
// details sent only while ticked, Diagnose opening on review, and failure notices.
//
// Every test here renders with NO query string, i.e. the screen a user gets.

import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, within } from '@testing-library/react';
import { BugReportPopup } from '../src/renderer/components/development/BugReportPopup';

beforeEach(() => {
  window.history.replaceState({}, '', '/');
  Object.assign(window, {
    claude: {
      dev: {
        submitIssue: vi.fn(), summarizeIssue: vi.fn(), logTail: vi.fn().mockResolvedValue(''),
        setupStatus: vi.fn().mockResolvedValue({ state: 'idle' }), setupWorkspace: vi.fn(),
        clearSetupStatus: vi.fn(), openSessionIn: vi.fn(),
      },
      shell: { openExternal: vi.fn() },
    },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const fillDraft = () => {
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'The menu closes' } });
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Opening the menu closes the window.' } });
};

describe('the ticket screen keeps its approved shape', () => {
  it('R17: every AI action sits behind the disclosure, never in the footer', () => {
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    expect(screen.queryByRole('button', { name: /assistant/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Optional AI help' }));
    // Both of them: rewriting the wording, and handing the whole thing over.
    expect(screen.getByRole('button', { name: 'Improve wording with the assistant' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Let your assistant try to fix it' })).toBeTruthy();
  });

});

describe('a ticket opened from an error', () => {
  it('never pre-fills the description; offers the error as its own choice, saying what it adds', () => {
    // Destin, submit-ticket-1#ST-13: "it shouldn't fill text in the description, but the
    // error details checkbox should explain itself when it applies". Mounted first, then
    // opened with a context — the way every caller does it.
    const { rerender } = render(<BugReportPopup open={false} onClose={() => {}} />);
    rerender(<BugReportPopup open onClose={() => {}} context={{ surface: 'Office', error: 'EBUSY' }} />);
    expect((screen.getByLabelText('Description') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByRole('switch', { name: 'Include error details' })).toBeTruthy();
  });

  it('offers no error choice when opened from Settings', () => {
    render(<BugReportPopup open onClose={() => {}} />);
    expect(screen.queryByRole('switch', { name: 'Include error details' })).toBeNull();
  });

  it('sends the error details only while their box is ticked', async () => {
    const submitIssue = window.claude.dev.submitIssue as ReturnType<typeof vi.fn>;
    submitIssue.mockResolvedValue({ ok: true, url: 'u' });
    render(<BugReportPopup open onClose={() => {}} context={{ surface: 'Office', error: 'EBUSY' }} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit public ticket' }));
    await vi.waitFor(() => expect(submitIssue).toHaveBeenCalledTimes(1));
    expect(submitIssue.mock.calls[0][0].description).toMatch(/This happened in Office\.\nEBUSY/);
    cleanup();
    render(<BugReportPopup open onClose={() => {}} context={{ surface: 'Office', error: 'EBUSY' }} />);
    fillDraft();
    fireEvent.click(screen.getByRole('switch', { name: 'Include error details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit public ticket' }));
    await vi.waitFor(() => expect(submitIssue).toHaveBeenCalledTimes(2));
    expect(submitIssue.mock.calls[1][0].description).toBe('Opening the menu closes the window.');
  });

  it('opens Diagnose on the review step with AI help open, even when mounted earlier', () => {
    const { rerender } = render(<BugReportPopup open={false} onClose={() => {}} />);
    rerender(<BugReportPopup open onClose={() => {}} context={{ surface: 'Office', diagnose: true }} />);
    expect(screen.getByRole('button', { name: 'Improve wording with the assistant' })).toBeTruthy();
  });

});


describe('a failure says what failed, inside one notice with its own buttons', () => {
  const failSend = (error: string) => {
    (window.claude.dev.submitIssue as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, error, fallbackUrl: 'x' });
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit public ticket' }));
  };

  it('puts Try again and Back to draft inside the notice, in place of the send buttons', async () => {
    failSend('GitHub did not create the ticket (500).');
    const line = await screen.findByText(/GitHub did not create the ticket \(500\)\./);
    const box = line.closest('div.rounded-lg')!;
    expect(within(box as HTMLElement).getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(within(box as HTMLElement).getByRole('button', { name: 'Back to draft' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Submit public ticket' })).toBeNull();
  });

  it('names no network only when the computer reports none', async () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    failSend('getaddrinfo ENOTFOUND api.github.com');
    expect(await screen.findByText(/isn.t connected to a network/)).toBeTruthy();
  });

});

describe('while a ticket sends', () => {
  it('shows only the sending box under "Your ticket", then the summary when it is done', async () => {
    // Destin, submit-ticket-2#ST2-10: "bare sending your ticket box under your ticket
    // header, gets replaced with the submission summary when done".
    let finish: (v: unknown) => void = () => {};
    (window.claude.dev.submitIssue as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(r => { finish = r; }));
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit public ticket' }));
    expect(await screen.findByText(/Sending your ticket/)).toBeTruthy();
    expect(screen.getByText('Your ticket')).toBeTruthy();
    expect(screen.queryByText('The menu closes')).toBeNull();
    finish({ ok: true, url: 'u' });
    expect(await screen.findByText('The menu closes')).toBeTruthy();
    expect(screen.getByText('Submitted')).toBeTruthy();
  });
});
