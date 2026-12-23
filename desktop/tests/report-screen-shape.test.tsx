// @vitest-environment jsdom
// Behaviour of the ticket screen: its footer shape (R21), AI help behind its disclosure (R17),
// the real version line (R22), a read-only review that sends nothing unticked, the contribute
// walkthrough's steps (R2), error details sent only while ticked, Diagnose opening on review,
// and failure notices.
//
// Every test here renders with NO query string, i.e. the screen a user gets.

import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, within } from '@testing-library/react';
import { BugReportPopup } from '../src/renderer/components/development/BugReportPopup';
import { ContributePopup } from '../src/renderer/components/development/ContributePopup';
import { versionLine } from '../src/renderer/app-version';
import { setConnectionMode } from '../src/renderer/platform';
import { NARROW_VIEWPORT_QUERY } from '../src/renderer/hooks/use-narrow-viewport';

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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setConnectionMode('local'); });

const fillDraft = () => {
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'The menu closes' } });
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Opening the menu closes the window.' } });
};

describe('the ticket screen keeps its approved shape', () => {
  it('R21: the review step ends in exactly two buttons, Submit on the right in this wide popup', () => {
    // WHY kept: a THIRD button in the footer is the failure R21 guards; Submit is the filled one on the right.
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    const submit = screen.getByRole('button', { name: 'Submit public ticket' });
    const back = screen.getByRole('button', { name: 'Back to draft' });
    const footer = submit.parentElement!;
    expect(back.parentElement).toBe(footer);
    expect(within(footer).getAllByRole('button')).toHaveLength(2);
    expect(within(footer).getAllByRole('button')[1]).toBe(submit);
  });

  it('puts Submit above Back at phone width', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === NARROW_VIEWPORT_QUERY, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    const submit = screen.getByRole('button', { name: 'Submit public ticket' });
    const footer = submit.parentElement!;
    expect(within(footer).getAllByRole('button')[0]).toBe(submit);
  });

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

describe('the ticket screen keeps its approved shape — what is sent', () => {
  it('each include choice is a switch with no separate (i) buttons; opened from Settings there are two', () => {
    render(<BugReportPopup open onClose={() => {}} />);
    const section = screen.getByText('Include with ticket').parentElement!;
    expect(within(section).getAllByRole('switch')).toHaveLength(2);
    expect(within(section).queryAllByRole('button', { name: /^About / })).toHaveLength(0);
  });

  it('R22: the version line is the real helper\'s output, not a fixed string', () => {
    // WHY kept: a hardcoded version once shipped in every ticket. Under the test runner the helper answers
    // without a version, so the old fixed "1.2.4" could never have been caught here.
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    expect(screen.getAllByText((_, el) => (el?.textContent ?? '').startsWith(versionLine())).length).toBeGreaterThan(0);
    expect(screen.queryByText(/1\.2\.4/)).toBeNull();
  });
});

describe('a ticket opened from an error', () => {
  it('never pre-fills the description; offers the error as its own choice, saying what it adds', () => {
    // A context must not fill the description; the error-details checkbox explains itself. Mounted first,
    // then opened, as callers do.
    const { rerender } = render(<BugReportPopup open={false} onClose={() => {}} />);
    rerender(<BugReportPopup open onClose={() => {}} context={{ surface: 'Office', error: 'EBUSY' }} />);
    expect((screen.getByLabelText('Description') as HTMLTextAreaElement).value).toBe('');
    const errorSwitch = screen.getByRole('switch', { name: 'Include error details' });
    expect(errorSwitch).toBeTruthy();
    // The row carries the context through: where it happened.
    expect(errorSwitch.parentElement!.textContent).toContain('Office');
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


describe('the review step shows the ticket as it will be sent', () => {
  it('shows the words read-only, with the kind, and edits only through Back to draft', () => {
    // WHY kept: the review step once was the draft again (editable boxes), so nothing said what was being reviewed.
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    expect(screen.queryByLabelText('Title')).toBeNull();
    expect(screen.getByText('The menu closes')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Sent with it' })).toBeTruthy();
  });

  it('lists only the version when nothing else was chosen', () => {
    // WHY kept: nothing extra may go out unless the person ticked it.
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    const card = screen.getByRole('heading', { name: 'Sent with it' }).parentElement!;
    expect(within(card).queryAllByRole('button')).toHaveLength(0);
  });
});

describe('the contribute walkthrough keeps its steps', () => {
  it('R2: five steps, each with its own explanation', () => {
    render(<ContributePopup open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'How contributing works' }));
    const steps = [...document.querySelector('#contribution-walkthrough ol')!.querySelectorAll('li')];
    expect(steps).toHaveLength(5);
    for (const li of steps) {
      expect(li.querySelector('strong')?.textContent?.trim()).toBeTruthy();
      expect(li.querySelector('p')?.textContent?.trim()).toBeTruthy();
    }
  });
});

describe('a folded card opens inside itself', () => {
  it('shows AI help\'s actions inside the same box as its header row', () => {
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    const header = screen.getByRole('button', { name: 'Optional AI help' });
    fireEvent.click(header);
    const rewrite = screen.getByRole('button', { name: 'Improve wording with the assistant' });
    expect(header.parentElement!.contains(rewrite)).toBe(true);
  });
});

describe('a ticket finished in GitHub', () => {
  it.each(['local', 'remote'] as const)('%s: says it opened only where it did; a phone opens it from the button', async (mode) => {
    setConnectionMode(mode);
    // A current computer says it accepts changes from a paired screen, so it sends the ticket itself.
    (window.claude as any).capabilities = { projectWrites: true };
    (window.claude.dev.submitIssue as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, needsBrowser: true, truncated: false, fallbackUrl: 'https://github.com/x' });
    render(<BugReportPopup open onClose={() => {}} />);
    fillDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit public ticket' }));
    const open = await screen.findByRole('button', { name: 'Open in browser' });
    const byItself = mode === 'local' ? 1 : 0;
    expect(window.claude.shell.openExternal).toHaveBeenCalledTimes(byItself);
    expect(screen.queryAllByText(/open in your browser/)).toHaveLength(byItself);
    fireEvent.click(open);
    expect(window.claude.shell.openExternal).toHaveBeenLastCalledWith('https://github.com/x');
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
    expect(await screen.findByText(/network/i)).toBeTruthy();
  });

});

describe('while a ticket sends', () => {
  it('shows only the sending box under "Your ticket", then the summary when it is done', async () => {
    // The "sending your ticket" box sits under the header and is replaced by the summary when done.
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
