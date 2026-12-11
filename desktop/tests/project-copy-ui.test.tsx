// @vitest-environment jsdom
// Copying a chat's project to this device: the popup's second button, the one-card confirmation, the strip in every state, the store, and the switch to full abilities (owner decks mesh-sync-project-copy and -2).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { TalkOnlyOfferFlow } from '../src/renderer/components/mesh/TalkOnlyOffer';
import { CopyStripFor } from '../src/renderer/components/mesh/ProjectCopyStrip';
import { copyWords as C } from '../src/renderer/components/mesh/mesh-words';
import { copyFailure } from '../src/renderer/components/mesh/project-copy-failure';
import { runSwitch, type SwitchDeps } from '../src/renderer/components/mesh/project-copy-switch';
import { noteCopyEvent, getCopy, resetProjectCopyForTests, beginCopy, dismissCopy } from '../src/renderer/state/project-copy';
import type { MeshFetchEvent, MeshFetchFacts } from '../src/shared/mesh-devices-types';

const facts: MeshFetchFacts = { holder: 'd', holderName: 'Desktop', project: 'p', name: 'Budget', destination: '/h/Budget', files: 3, bytes: 10, historyBytes: 0, stays: [{ path: '.env', why: 'never-sync' }], staysTotal: 1, staysCut: false, needBytes: 2 * 1024 ** 3, freeBytes: 40 * 1024 ** 3, enough: true };
const CHAT = 'claude-code:c1';
const install = (m: Record<string, unknown>) => { (window as unknown as { claude: unknown }).claude = { mesh: m }; };
beforeEach(() => resetProjectCopyForTests());
afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });

describe('the offer\'s second button', () => {
  it('is enabled when copying is possible and opens ONE card with the engine\'s facts', async () => {
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), continueHere: vi.fn() });
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    expect(await screen.findByText(C.confirmTitle)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(C.missing('Desktop').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeInTheDocument();
    expect(screen.getByText(C.after)).toBeInTheDocument();
    expect(screen.getByText(C.stays)).toBeInTheDocument();
    expect(screen.getByText('About 2.0 GB needed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: C.go })).toBeEnabled();
  });
  it('is greyed when the other device is off, and its reason is a hover hint', async () => {
    install({ fetchProjectFacts: async () => ({ ok: false, failure: { reason: 'holder-offline' } }) });
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} hostName="Phone" onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeDisabled());
    expect(C.offHint('Phone')).toBe('Phone is off. Turn it on to copy the project.');
  });
  it('confirming starts the copy, then opens the chat exactly as "Continue on this device" does; the strip knows the copy at once', async () => {
    const continueHere = vi.fn(async () => ({ ok: true, sessionId: 's', started: true }));
    const fetchProject = vi.fn(async () => ({ ok: true, job: 'j1' }));
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), fetchProject, continueHere });
    const onStarted = vi.fn(); const onClose = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={onClose} onStarted={onStarted} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    fireEvent.click(await screen.findByRole('button', { name: C.go }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(fetchProject).toHaveBeenCalledWith({ chatId: CHAT });
    expect(continueHere).toHaveBeenCalledWith({ chatId: CHAT, talkOnly: true });
    expect(onClose).toHaveBeenCalled();
    expect(getCopy(CHAT)?.job).toBe('j1');
  });
  it('a copy that is refused keeps the card open and shows why; the chat is NOT opened', async () => {
    const continueHere = vi.fn();
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), fetchProject: async () => ({ ok: false, failure: { reason: 'not-enough-space', needBytes: 1, freeBytes: 0 } }), continueHere });
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    fireEvent.click(await screen.findByRole('button', { name: C.go }));
    expect(await screen.findByText(C.noSpace)).toBeInTheDocument();
    expect(continueHere).not.toHaveBeenCalled();
  });
  it('if the chat cannot be opened after the copy started, the copy is cancelled', async () => {
    const cancel = vi.fn(async () => ({ ok: true }));
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), fetchProject: async () => ({ ok: true, job: 'j9' }), cancelFetchProject: cancel, continueHere: async () => ({ ok: false, failure: { reason: 'error' } }) });
    const onFailed = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={onFailed} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    fireEvent.click(await screen.findByRole('button', { name: C.go }));
    await waitFor(() => expect(onFailed).toHaveBeenCalled());
    expect(cancel).toHaveBeenCalledWith({ job: 'j9' });
  });
});

const ev = (e: Partial<MeshFetchEvent> & { type: MeshFetchEvent['type'] }): MeshFetchEvent => ({ job: 'j', chat: CHAT, ...e } as MeshFetchEvent);
const strip = () => { const v = getCopy(CHAT)!; return render(<CopyStripFor view={v} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />); };

describe('the strip', () => {
  it('copying: title, sizes in line with the bar, Stop, and NOTHING under the bar', () => {
    noteCopyEvent(ev({ type: 'progress', phase: 'downloading', bytesDone: 1.1 * 1024 ** 3, bytesTotal: 2.4 * 1024 ** 3, holderName: 'Desktop' }));
    strip();
    expect(screen.getByText(C.copying)).toBeInTheDocument();
    expect(screen.getByText('1.1 GB / 2.4 GB')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: C.stop })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/keep chatting/i);
  });
  it('waiting: names the device, carries on by itself, Stop stays, and the bytes do not reset', () => {
    noteCopyEvent(ev({ type: 'progress', phase: 'downloading', bytesDone: 1000, bytesTotal: 2000, holderName: 'Desktop' }));
    noteCopyEvent(ev({ type: 'progress', phase: 'waiting', bytesDone: 0, bytesTotal: 2000, holderName: 'Desktop' }));
    expect(getCopy(CHAT)?.bytesDone).toBe(1000);
    strip();
    expect(screen.getByText(C.waiting('Desktop'))).toBeInTheDocument();
    expect(screen.getByText(C.waitingDetail('Desktop'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: C.stop })).toBeInTheDocument();
  });
  it('done: one line with no bar and no Stop', () => {
    rememberAndDone();
    strip();
    expect(screen.getByText("Budget sync is complete. The assistant may now access this project's files")).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('button', { name: C.stop })).toBeNull();
  });
  it('stopped by the person: one grey line, no red notice', () => {
    noteCopyEvent(ev({ type: 'progress', phase: 'downloading', bytesDone: 1, bytesTotal: 2, holderName: 'Desktop' }));
    noteCopyEvent(ev({ type: 'failed', failure: { reason: 'cancelled' } }));
    expect(getCopy(CHAT)?.phase).toBe('stopped');
    strip();
    expect(screen.getByText(C.stopped('Desktop'))).toBeInTheDocument();
  });
  it('no space: the red notice with Try again; held files: its own truthful sentence; anything else: the general error', () => {
    expect(copyFailure({ reason: 'not-enough-space', needBytes: 1, freeBytes: 0 }).message).toBe(C.noSpace);
    expect(copyFailure({ reason: 'held-files', paths: ['x'] }).message).toBe(C.heldFiles);
    expect(copyFailure({ reason: 'verify-failed' }).title).toBe('Something went wrong');
    noteCopyEvent(ev({ type: 'failed', failure: { reason: 'not-enough-space', needBytes: 1, freeBytes: 0 } }));
    const view = getCopy(CHAT)!;
    render(<CopyStripFor view={view} onStop={() => {}} onRetry={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
    expect(screen.getByText(C.noSpace)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
  it('a stored copy outlives the screen: it is still there to show again, until dismissed', () => {
    beginCopy(CHAT, 'j', 100);
    expect(getCopy(CHAT)?.phase).toBe('preparing');
    dismissCopy(CHAT);
    expect(getCopy(CHAT)).toBeUndefined();
  });
});
function rememberAndDone() {
  noteCopyEvent(ev({ type: 'progress', phase: 'downloading', bytesDone: 1, bytesTotal: 2, holderName: 'Desktop' }));
  noteCopyEvent(ev({ type: 'done', folder: '/h/Budget', syncing: true, held: [] }));
}

describe('the switch to full abilities', () => {
  const tab = { id: 't1', provider: 'claude', resumeSessionId: 'c1', projectNotHere: '/h/Budget' };
  const target = { projectSlug: 's', projectPath: '/h/Budget', provider: 'claude' as const, model: null };
  const mk = (o: Partial<SwitchDeps> = {}): SwitchDeps => ({ tabs: async () => [tab], busy: () => false, watch: () => () => {}, continueInfo: async () => ({ ok: true, sessionId: 'c1', resume: target }), resume: vi.fn(async () => true), ...o });
  it('an idle chat switches at once: the same conversation is resumed in the real project, naming the tab to replace', async () => {
    rememberAndDone();
    const d = mk();
    await runSwitch(CHAT, d);
    expect(d.resume).toHaveBeenCalledWith({ claudeSessionId: 'c1', target, switchFrom: 't1' });
    expect(getCopy(CHAT)?.switching).toBeUndefined();
  });
  it('a reply in progress is never interrupted: the switch waits until it ends', async () => {
    rememberAndDone();
    let busy = true; let wake: () => void = () => {};
    const d = mk({ busy: () => busy, watch: (_id, cb) => { wake = cb; return () => {}; } });
    const p = runSwitch(CHAT, d);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(d.resume).not.toHaveBeenCalled();
    expect(getCopy(CHAT)?.switching).toBe('waiting-reply');
    busy = false; wake();
    await p;
    expect(d.resume).toHaveBeenCalledTimes(1);
  });
  it('a failed switch leaves the chat as it was and says so (warning with Try again), never silently', async () => {
    rememberAndDone();
    const d = mk({ resume: vi.fn(async () => false) });
    await runSwitch(CHAT, d);
    expect(getCopy(CHAT)?.switching).toBe('failed');
    const view = getCopy(CHAT)!;
    render(<CopyStripFor view={view} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
    expect(screen.getByText(C.switchFailed)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
  it('a chat whose tab is already in the real project is not touched', async () => {
    rememberAndDone();
    const d = mk({ tabs: async () => [{ ...tab, projectNotHere: undefined }] });
    await runSwitch(CHAT, d);
    expect(d.resume).not.toHaveBeenCalled();
  });
});
