// @vitest-environment jsdom
// desktop/tests/development-popup.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { HelpPopup } from '../src/renderer/components/HelpPopup';
import { BugReportPopup } from '../src/renderer/components/development/BugReportPopup';
import { ContributePopup } from '../src/renderer/components/development/ContributePopup';
import { setConnectionMode } from '../src/renderer/platform';

// WHY: createPortal renders into document.body — cleanup after each test prevents
// DOM accumulation that causes "multiple elements found" errors in subsequent tests.
afterEach(cleanup);

// Development's rows live in Help & feedback.
describe('Help & feedback carries the development rows', () => {
  const renderHelp = (over: Partial<Parameters<typeof HelpPopup>[0]> = {}) =>
    render(<HelpPopup open={true} onClose={() => undefined} onOpenBug={() => undefined} onOpenContribute={() => undefined} {...over} />);

  it('renders every row Development had', () => {
    renderHelp();
    expect(screen.getByText(/Report a bug or request a feature/i)).toBeInTheDocument();
    expect(screen.getByText(/Contribute to YouCoded/i)).toBeInTheDocument();
    expect(screen.getByText(/^Known issues$/)).toBeInTheDocument();
    // Easy to ship invisible; keep it pinned.
    expect(screen.getByText(/^Roadmap$/)).toBeInTheDocument();
  });

  // The iPhone has neither update switch (Apple updates the app): the group's list is empty, and the section hides
  // itself through the stylesheet rule on it rather than showing an "Updates" heading over nothing.
  it('hides the Updates group when the host offers neither update switch', () => {
    renderHelp(); // this test's window.claude has no update channel at all
    const section = screen.getByText('Updates').closest('section')!;
    expect(section.className).toContain('has-[>div:empty]:hidden');
    expect(section.querySelector(':scope > div')!.childElementCount).toBe(0);
  });

  it('opens the GitHub issues URL when Known issues is clicked, and leaves Help open', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const onClose = vi.fn();
    renderHelp({ onClose });
    fireEvent.click(screen.getByText(/^Known issues$/));
    expect(openSpy).toHaveBeenCalledWith('https://github.com/itsdestin/youcoded/issues', '_blank', 'noopener,noreferrer');
    // Card #142 (deck C-9): Help stays open behind the browser page.
    expect(onClose).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it('Roadmap and Community on Reddit also leave Help open behind the browser (Destin, Q-1: all three the same)', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const onClose = vi.fn();
    renderHelp({ onClose });
    fireEvent.click(screen.getByText(/^Roadmap$/));
    fireEvent.click(screen.getByText(/^Community on Reddit$/));
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it('carries the shared dialog header: a title and a ✕', () => {
    renderHelp();
    expect(screen.getByRole('heading', { name: 'Help & feedback' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close Help & feedback' })).toBeInTheDocument();
  });

  it('opens the report and contribute screens from their rows, and stays open under them', () => {
    const onOpenBug = vi.fn();
    const onOpenContribute = vi.fn();
    const onClose = vi.fn();
    renderHelp({ onOpenBug, onOpenContribute, onClose });
    fireEvent.click(screen.getByText(/Report a bug or request a feature/i));
    fireEvent.click(screen.getByText(/Contribute to YouCoded/i));
    expect(onOpenBug).toHaveBeenCalled();
    expect(onOpenContribute).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('BugReportPopup', () => {
  beforeEach(() => {
    (window as any).claude = {
      dev: {
        logTail: vi.fn().mockResolvedValue(''),
        diagnostics: vi.fn().mockResolvedValue('=== YouCoded Diagnostics ===\nfake\n=== End Diagnostics ==='),
        summarizeIssue: vi.fn().mockResolvedValue({ title: 'T', summary: 'S', flagged_strings: [] }),
        submitIssue: vi.fn().mockResolvedValue({ ok: true, url: 'https://github.com/itsdestin/youcoded/issues/1' }),
        installWorkspace: vi.fn().mockResolvedValue({ path: '/h/youcoded-dev', alreadyInstalled: false }),
        onInstallProgress: vi.fn(() => () => undefined),
        openSessionIn: vi.fn().mockResolvedValue({ id: 's1' }),
      },
    };
  });

  // One "Submit a ticket" heading for both tabs, on purpose: the title does not follow the Bug/Feature switch.
  it('keeps one heading for both kinds, and offers a ✕', () => {
    const onClose = vi.fn();
    render(<BugReportPopup open={true} onClose={onClose} />);
    expect(screen.getByRole('heading', { name: 'Submit a ticket' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Feature' }));
    expect(screen.getByRole('heading', { name: 'Submit a ticket' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Close/ }));
    expect(onClose).toHaveBeenCalled();
  });

  it('will not move on until there is something to send', () => {
    render(<BugReportPopup open={true} onClose={() => undefined} />);
    const review = screen.getByRole('button', { name: 'Review ticket' }) as HTMLButtonElement;
    expect(review).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'The menu closes' } });
    expect(review).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Opening the menu closes the window.' } });
    expect(review).not.toBeDisabled();
  });

  const fill = (kind?: 'Feature') => {
    if (kind) fireEvent.click(screen.getByRole('tab', { name: kind }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'The menu closes' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Opening the menu closes the window.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit public ticket' }));
  };

  it('passes the bug label when submitting from the Bug tab', async () => {
    render(<BugReportPopup open={true} onClose={() => undefined} />);
    fill();
    await screen.findByText(/Submitted to GitHub/i);
    expect((window as any).claude.dev.submitIssue).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'bug' }),
    );
  });

  it('passes the enhancement label when the Feature tab is selected', async () => {
    render(<BugReportPopup open={true} onClose={() => undefined} />);
    fill('Feature');
    await screen.findByText(/Submitted to GitHub/i);
    expect((window as any).claude.dev.submitIssue).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'enhancement' }),
    );
  });

  it('passes raw fields instead of a pre-built body', async () => {
    render(<BugReportPopup open={true} onClose={() => undefined} />);
    fill();
    await screen.findByText(/Submitted to GitHub/i);
    const callArgs = (window as any).claude.dev.submitIssue.mock.calls[0][0];
    // The body is assembled in main, where the real app version and OS live.
    expect(callArgs).toHaveProperty('kind', 'bug');
    expect(callArgs).toHaveProperty('description');
    expect(callArgs).not.toHaveProperty('body');
    // And no AI summary was produced, because none was asked for (R12).
    expect((window as any).claude.dev.summarizeIssue).not.toHaveBeenCalled();
  });
});

describe('ContributePopup', () => {
  // Setup runs, never touching an existing folder (hence dev:setup-workspace), and "Open it" actually opens
  // the project.
  beforeEach(() => {
    (window as any).claude = {
      dev: {
        setupWorkspace: vi.fn().mockResolvedValue({ ok: true, path: '/h/YouCoded/Development/youcoded-workspace' }),
        setupStatus: vi.fn().mockResolvedValue({ state: 'idle' }),
        openSessionIn: vi.fn().mockResolvedValue({ id: 's1' }),
        // Present so a wrong call is a FAILED ASSERTION rather than a TypeError that
        // could be mistaken for an unrelated crash.
        installWorkspace: vi.fn(),
      },
    };
  });

  it('sets the workspace up and never uses the fixed-folder installer', async () => {
    render(<ContributePopup open={true} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download YouCoded’s code' }));
    await screen.findByText(/YouCoded’s code is ready on this computer/i);
    expect((window as any).claude.dev.setupWorkspace).toHaveBeenCalled();
    expect((window as any).claude.dev.installWorkspace).not.toHaveBeenCalled();
  });

  it('opens the finished project in a session', async () => {
    const onClose = vi.fn();
    const onChatStarted = vi.fn();
    render(<ContributePopup open={true} onClose={onClose} onChatStarted={onChatStarted} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download YouCoded’s code' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open it' }));
    await vi.waitFor(() => expect((window as any).claude.dev.openSessionIn).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/h/YouCoded/Development/youcoded-workspace' }),
    ));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    // Help, underneath, closes too: the new conversation is what the person came for.
    expect(onChatStarted).toHaveBeenCalled();
  });
});

// The popup stays mounted in Settings, so what it held is still there on the next open.
describe('the ticket form on its next open', () => {
  const submitted = () => {
    const submitIssue = vi.fn().mockResolvedValue({ ok: true, url: 'https://github.com/itsdestin/youcoded/issues/1' });
    const logTail = vi.fn().mockResolvedValueOnce('old line').mockResolvedValueOnce('new line');
    Object.assign(window, { claude: { dev: { submitIssue, logTail }, shell: { openExternal: vi.fn() } } });
    return { submitIssue, logTail };
  };
  const fill = () => {
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'The menu closes' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'It shuts the window.' } });
  };

  it('starts empty after a ticket was sent, and reads the logs again', async () => {
    const { logTail } = submitted();
    const view = render(<BugReportPopup open onClose={() => {}} />);
    fill();
    fireEvent.click(screen.getByRole('switch', { name: 'Include recent logs' }));
    await vi.waitFor(() => expect(logTail).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit public ticket' }));
    await screen.findByText('Submitted');
    view.rerender(<BugReportPopup open={false} onClose={() => {}} />);
    view.rerender(<BugReportPopup open onClose={() => {}} />);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Description') as HTMLTextAreaElement).value).toBe('');
    fireEvent.click(screen.getByRole('switch', { name: 'Include recent logs' }));
    await vi.waitFor(() => expect(logTail).toHaveBeenCalledTimes(2));
  });

  it('keeps an unsent draft, but unticks the logs so they are never stale', async () => {
    const { logTail } = submitted();
    const view = render(<BugReportPopup open onClose={() => {}} />);
    fill();
    fireEvent.click(screen.getByRole('switch', { name: 'Include recent logs' }));
    await vi.waitFor(() => expect(logTail).toHaveBeenCalledTimes(1));
    view.rerender(<BugReportPopup open={false} onClose={() => {}} />);
    view.rerender(<BugReportPopup open onClose={() => {}} />);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('The menu closes');
    expect(screen.getByRole('switch', { name: 'Include recent logs' })).toHaveAttribute('aria-checked', 'false');
  });

  it('does not say the ticket was not sent when only the logs could not be read', async () => {
    const logTail = vi.fn().mockRejectedValue(new Error('no file'));
    Object.assign(window, { claude: { dev: { logTail }, shell: { openExternal: vi.fn() } } });
    render(<BugReportPopup open onClose={() => {}} />);
    fill();
    fireEvent.click(screen.getByRole('switch', { name: 'Include recent logs' }));
    await screen.findByText(/recent logs could not be read|no file/i);
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    expect(screen.queryByText(/Your ticket wasn’t sent/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Submit public ticket' })).toBeInTheDocument();
  });
});

describe('a ticket written while not connected to GitHub', () => {
  it('says before sending that it finishes on GitHub with an account, and never asks for attachments nobody chose', async () => {
    const submitIssue = vi.fn().mockResolvedValue({ ok: false, needsBrowser: true, fallbackUrl: 'https://github.com/x', truncated: false });
    Object.assign(window, { claude: { dev: { submitIssue }, github: { status: vi.fn().mockResolvedValue({ authed: false }) }, shell: { openExternal: vi.fn().mockResolvedValue(undefined) } } });
    render(<BugReportPopup open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'The menu closes' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'It shuts the window.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    const send = await screen.findByRole('button', { name: 'Continue in GitHub' });
    expect(screen.getByText(/needs a free GitHub account/)).toBeInTheDocument();
    fireEvent.click(send);
    await screen.findByText('Finish in GitHub');
    expect(screen.getByText(/Submit it there\./)).toBeInTheDocument();
    expect(screen.queryByText(/Attach your screenshots/)).toBeNull();
  });
});

// A computer that says it accepts changes from a paired screen sends the ticket itself.
describe('a ticket written on a paired screen of a current computer', () => {
  beforeEach(() => setConnectionMode('remote'));
  afterEach(() => setConnectionMode('local'));

  it('offers the logs and sends through the computer', () => {
    Object.assign(window, { claude: { capabilities: { projectWrites: true }, dev: {}, shell: {} } });
    render(<BugReportPopup open onClose={() => {}} />);
    expect(screen.getByRole('switch', { name: 'Include recent logs' })).toBeInTheDocument();
  });
});

// An older computer refuses ticket sending, log reading and rewording to a browser or paired phone.
describe('a ticket written from a paired screen of an older computer', () => {
  beforeEach(() => setConnectionMode('remote'));
  afterEach(() => setConnectionMode('local'));

  it('opens a filled-in GitHub issue from this device instead of sending, and offers nothing that is refused', async () => {
    const refused = vi.fn().mockRejectedValue(new Error('remote-unsupported: dev:submit-issue'));
    const openExternal = vi.fn().mockResolvedValue(undefined);
    Object.assign(window, { claude: { dev: { submitIssue: refused, logTail: refused }, shell: { openExternal } } });
    render(<BugReportPopup open onClose={() => {}} context={{ surface: 'Chat', error: 'It broke' }} />);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'The menu closes' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'It shuts the window.' } });
    expect(screen.queryByRole('switch', { name: 'Include recent logs' })).toBeNull();
    // It always finishes in GitHub from here, so there is nothing for the attachments switch to choose.
    expect(screen.queryByRole('switch', { name: 'Finish with attachments in GitHub' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    expect(screen.queryByText('Optional AI help')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue in GitHub' }));
    // Called in the click itself: a browser blocks a tab opened after a wait.
    expect(openExternal).toHaveBeenCalledTimes(1);
    const url = new URL(openExternal.mock.calls[0][0]);
    expect(url.pathname).toBe('/itsdestin/youcoded/issues/new');
    expect(url.searchParams.get('title')).toBe('The menu closes');
    expect(url.searchParams.get('body')).toContain('It shuts the window.');
    expect(url.searchParams.get('body')).toContain('It broke');
    await screen.findByText('Finish in GitHub');
    expect(screen.queryByText(/Attach your screenshots/)).toBeNull();
    expect(refused).not.toHaveBeenCalled();
  });

  // The review step's only extra for "Diagnose" is AI help, which is refused here.
  it('starts "Diagnose" on the draft, where there is something to fill in', () => {
    Object.assign(window, { claude: { dev: {}, shell: {} } });
    render(<BugReportPopup open onClose={() => {}} context={{ surface: 'Chat', error: 'It broke', diagnose: true }} />);
    expect(screen.getByLabelText('Title')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to draft' })).toBeNull();
  });
});
