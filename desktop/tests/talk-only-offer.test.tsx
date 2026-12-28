// @vitest-environment jsdom
// The offer for a chat whose project is not on this device (owner deck mesh-sync-talk-only-offer, 2026-12-10), and the "(Not Available)" mark.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { IOS_LOCAL_CAPABILITIES } from '../src/shared/capabilities';
import { TalkOnlyOffer, TalkOnlyOfferFlow } from '../src/renderer/components/mesh/TalkOnlyOffer';
import { SessionCardMeta } from '../src/renderer/components/SessionCardDetails';
import { withAvailability } from '../src/renderer/utils/project-availability';
import { talkOfferWords } from '../src/renderer/components/mesh/mesh-words';
import { stuckWords } from '../src/renderer/components/mesh/mesh-words';

afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });
const install = (continueHere: (r: unknown) => Promise<unknown>) => { (window as unknown as { claude: unknown }).claude = { mesh: { continueHere } }; };

describe('the offer popup', () => {
  it('says exactly the owner\'s words: title, one sentence, "Continue on this device", Cancel — and nothing that says "talk"', () => {
    render(<TalkOnlyOffer open busy={false} onContinue={() => {}} onCancel={() => {}} />);
    expect(screen.getByText(talkOfferWords.lead())).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue without project files' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/talk here|talk only|talk-only/i);
    expect(screen.getAllByRole('button').filter((b) => b.textContent && !/close/i.test(b.getAttribute('aria-label') ?? '')).map((b) => b.textContent)).toEqual(['Continue without project files', 'Cancel']);   // no fetch/sync button, not even a disabled one
    expect(talkOfferWords.main).toBe('Continue without project files');
  });
  it('draws nothing while closed', () => {
    render(<TalkOnlyOffer open={false} busy={false} onContinue={() => {}} onCancel={() => {}} />);
    expect(screen.queryByText('Continue without project files')).toBeNull();
  });
  it('a secondary button given by the caller sits between the main button and Cancel (the later fetch button)', () => {
    render(<TalkOnlyOffer open busy={false} onContinue={() => {}} onCancel={() => {}} secondary={<button>Later</button>} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent).filter((t) => ['Continue without project files', 'Later', 'Cancel'].includes(t ?? ''))).toEqual(['Continue without project files', 'Later', 'Cancel']);
  });
  it('offers no project files on a device that cannot keep them (an iPhone), and does offer them elsewhere', () => {
    const offer = (programs: boolean) => {
      (window as unknown as { claude: unknown }).claude = { capabilities: { ...IOS_LOCAL_CAPABILITIES, programs }, mesh: { continueHere: async () => ({ ok: true }) } };
      render(<TalkOnlyOfferFlow target={{ chatId: 'claude-code:c1' }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
      const there = !!screen.queryByRole('button', { name: 'Enable sync for this project' });
      expect(screen.getByRole('button', { name: 'Continue without project files' })).toBeInTheDocument();
      cleanup();
      return there;
    };
    expect([offer(false), offer(true)]).toEqual([false, true]);
  });
  it('the main button continues the chat on this device (the engine is asked with talkOnly), and the caller is told it started', async () => {
    const continueHere = vi.fn(async () => ({ ok: true, sessionId: 's', started: true }));
    install(continueHere);
    const onStarted = vi.fn(); const onClose = vi.fn(); const onFailed = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: 'claude-code:c1' }} onClose={onClose} onStarted={onStarted} onFailed={onFailed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue without project files' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'claude-code:c1', talkOnly: true });
    expect(onFailed).not.toHaveBeenCalled(); expect(onClose).toHaveBeenCalled();
  });
  it('the Move popup removes the whole offer when it closes; the sign-in sentence must still show (offline-strip route)', async () => {
    install(vi.fn(async () => ({ ok: false, failure: { reason: 'signed-out' } })));
    // WHY a parent like MoveChat: its onClose unmounts the offer, so closing before showing the sentence lost it
    const Parent = () => { const [open, setOpen] = React.useState(true); return open ? <TalkOnlyOfferFlow target={{ chatId: 'claude-code:c1' }} onClose={() => setOpen(false)} onStarted={() => {}} onFailed={() => {}} /> : null; };
    render(<Parent />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue without project files' }));
    expect(await screen.findByText(stuckWords.signedOut('computer'), { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText(stuckWords.signedOut('computer'), { exact: false })).toBeNull());
  });
  it('a refusal for no Claude sign-in shows the sign-in stop, not a failure toast about "that device"', async () => {
    install(vi.fn(async () => ({ ok: false, failure: { reason: 'signed-out' } })));
    const onFailed = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: 'claude-code:c1' }} onClose={() => {}} onStarted={() => {}} onFailed={onFailed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue without project files' }));
    expect(await screen.findByText(stuckWords.signedOut('computer'), { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(onFailed).not.toHaveBeenCalled();
  });
  it('a watched chat is named by its version', async () => {
    const continueHere = vi.fn(async () => ({ ok: true, sessionId: 's', started: true }));
    install(continueHere);
    render(<TalkOnlyOfferFlow target={{ version: 'abcd' }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue without project files' }));
    await waitFor(() => expect(continueHere).toHaveBeenCalledWith({ press: expect.any(String), version: 'abcd', talkOnly: true }));
  });
  it('Cancel changes nothing: the engine is never asked', () => {
    const continueHere = vi.fn(); install(continueHere);
    const onClose = vi.fn(); const onStarted = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: 'claude-code:c1' }} onClose={onClose} onStarted={onStarted} onFailed={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled(); expect(continueHere).not.toHaveBeenCalled(); expect(onStarted).not.toHaveBeenCalled();
  });
  it('a refusal goes to the caller\'s own failure display', async () => {
    install(async () => ({ ok: false, failure: { reason: 'cannot-start' } }));
    const onFailed = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: 'claude-code:c1' }} onClose={() => {}} onStarted={() => {}} onFailed={onFailed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue without project files' }));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith({ reason: 'cannot-start' }));
  });
  it('closed (no target) draws nothing', () => {
    render(<TalkOnlyOfferFlow target={null} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    expect(screen.queryByText(talkOfferWords.lead())).toBeNull();
  });
});

describe('the "(Not Available)" mark', () => {
  it('is " (Not Available)" after the name, and only when the project is missing', () => {
    expect(withAvailability('proj', true)).toBe('proj (Not Available)');
    expect(withAvailability('proj', false)).toBe('proj');
    expect(withAvailability('proj', undefined)).toBe('proj');
  });
  const past = (over: Record<string, unknown>) => ({ sessionId: 's', name: 'n', projectSlug: '', projectPath: '/home/x/MyProject', lastModified: Date.now(), size: 1, ...over }) as never;
  it('a Resume / Conversations card names the project with the mark when its folder is not here', () => {
    render(<SessionCardMeta session={past({ missingProject: true })} showProject />);
    // the name and the mark are two spans so a narrow row shortens the NAME and never the mark
    expect(screen.getByText('MyProject')).toBeInTheDocument();
    expect(screen.getByText('(Not Available)', { exact: false }).textContent?.trim()).toBe('(Not Available)');
    expect(screen.getByText('MyProject').parentElement?.textContent).toBe('MyProject\u00A0(Not Available)');
    // WHY (live run: "p.. (Not Available)"): a short name (12 characters or fewer) is never shortened at all
    // styling-hook: what gives way on a narrow row is only visible as these classes here
    expect(screen.getByText('MyProject').className).not.toContain('truncate');
    // styling-hook: what gives way on a narrow row is only visible as these classes here
    expect(screen.getByText('(Not Available)', { exact: false }).className).toMatch(/shrink-0.*whitespace-nowrap|whitespace-nowrap.*shrink-0/);  // the mark never does
  });
  it('a long project name is what gives way on a narrow row, never below 12 characters, and the mark stays whole', () => {
    render(<SessionCardMeta session={past({ missingProject: true, projectPath: '/home/x/a-rather-long-project-name' })} showProject />);
    const name = screen.getByText('a-rather-long-project-name');
    // styling-hook: what gives way on a narrow row is only visible as these classes here
    expect(name.className).toContain('truncate');
    expect(name.style.minWidth).toBe('12ch'); // inline: 12ch has no scale class (design lint)
    // styling-hook: what gives way on a narrow row is only visible as these classes here
    expect(screen.getByText('(Not Available)', { exact: false }).className).toMatch(/shrink-0.*whitespace-nowrap|whitespace-nowrap.*shrink-0/);
  });
  it('a card whose project is here has no mark', () => {
    render(<SessionCardMeta session={past({})} showProject />);
    expect(screen.getByText('MyProject')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('Not Available');
  });
});
