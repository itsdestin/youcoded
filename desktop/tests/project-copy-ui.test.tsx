// @vitest-environment jsdom
// Copying a chat's project to this device: the popup's second button, the one-card confirmation, the strip in every state, the store, and the switch to full abilities (owner decks mesh-sync-project-copy and -2).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { TalkOnlyOfferFlow } from '../src/renderer/components/mesh/TalkOnlyOffer';
import { CopyStripFor } from '../src/renderer/components/mesh/ProjectCopyStrip';
import { copyWords as C, copySize } from '../src/renderer/components/mesh/mesh-words';
import { startCopy, START_ANSWER_MS } from '../src/renderer/components/mesh/project-copy-actions';
import { copyFailure } from '../src/renderer/components/mesh/project-copy-failure';
import { reopenRestrictedChat, runSwitch, swapTab, tabBusy, planStashDelivery, keepDraftForReplace, installSwitchDeps, resetSwitchForTests, type SwitchDeps, type SwapDeps } from '../src/renderer/components/mesh/project-copy-switch';
import { ProjectCopyStrip } from '../src/renderer/components/mesh/ProjectCopyStrip';
import { ensureCopyFeed, setSwitching } from '../src/renderer/state/project-copy';
import { setOwnedTabs } from '../src/renderer/state/owned-tabs';
import { forgetSharedTabs } from '../src/renderer/components/mesh/session-chat';
import { noteCopyEvent, getCopy, resetProjectCopyForTests, beginCopy, dismissCopy } from '../src/renderer/state/project-copy';
import type { MeshFetchEvent, MeshFetchFacts } from '../src/shared/mesh-devices-types';

const facts: MeshFetchFacts = { chat: 'claude-code:c1', holder: 'd', holderName: 'Desktop', project: 'p', name: 'Budget', destination: '/h/Budget', files: 3, bytes: 10, historyBytes: 0, stays: [{ path: '.env', why: 'never-sync' }], staysTotal: 1, staysCut: false, needBytes: 2 * 1024 ** 3, freeBytes: 40 * 1024 ** 3, enough: true, approx: false };
const CHAT = 'claude-code:c1';
const install = (m: Record<string, unknown>) => { (window as unknown as { claude: unknown }).claude = { mesh: m }; };
beforeEach(() => { resetProjectCopyForTests(); resetSwitchForTests(); forgetSharedTabs(); setOwnedTabs(['t1']); });
afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });

describe('the offer\'s second button', () => {
  // live run 9: the holder refused right after the engine accepted the job, and the card closed with nothing shown
  it('R9: a refusal that arrives BEFORE the answer to "start" is shown in the card with its sentence, and no chat is opened', async () => {
    const continueHere = vi.fn(async () => ({ ok: true, sessionId: 's', started: true }));
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), continueHere, fetchProject: async () => { noteCopyEvent({ type: 'failed', job: 'jr', chat: CHAT, failure: { reason: 'holder-cannot-share', why: 'no-local-chat' } }); return { ok: true, job: 'jr' }; } });
    const onClose = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={onClose} onStarted={() => {}} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second }); await waitFor(() => expect(b).toBeEnabled()); fireEvent.click(b);
    fireEvent.click(await screen.findByRole('button', { name: C.go }));
    expect(await screen.findByText(copyFailure({ reason: 'holder-cannot-share', why: 'no-local-chat' }).message as string)).toBeInTheDocument();
    expect(continueHere).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled(); expect(getCopy(CHAT)).toBeUndefined();
  });
  it('R9: a refusal that arrives after the chat opened is kept by the strip (the start answer does not paint over it)', () => {
    noteCopyEvent({ type: 'failed', job: 'jr', chat: CHAT, failure: { reason: 'holder-cannot-share' } });
    beginCopy(CHAT, 'jr', 0);
    expect(getCopy(CHAT)?.phase).toBe('failed');
  });
  it('R9: a start that comes back refused shows its sentence in the card; a start that throws shows the general error', async () => {
    for (const fetchProject of [async () => ({ ok: false, failure: { reason: 'holder-cannot-share', why: 'no-local-chat' } }), async () => { throw new Error('x'); }]) {
      install({ fetchProjectFacts: async () => ({ ok: true, facts }), continueHere: vi.fn(), fetchProject });
      const onClose = vi.fn();
      const { unmount } = render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={onClose} onStarted={() => {}} onFailed={() => {}} />);
      const b = await screen.findByRole('button', { name: C.second }); await waitFor(() => expect(b).toBeEnabled()); fireEvent.click(b);
      fireEvent.click(await screen.findByRole('button', { name: C.go }));
      await waitFor(() => expect(screen.getByRole('button', { name: /Try again/i })).toBeInTheDocument());
      expect(onClose).not.toHaveBeenCalled();
      unmount();
    }
  });
  it('a start that answers only AFTER the wait ended is cancelled and its events ignored: no copy is left that no card owns', async () => {
    vi.useFakeTimers();
    try {
      let late!: (v: unknown) => void;
      const cancelFetchProject = vi.fn(async () => ({ ok: true }));
      install({ fetchProject: () => new Promise((res) => { late = res; }), cancelFetchProject });
      const p = startCopy(CHAT, null);
      await vi.advanceTimersByTimeAsync(START_ANSWER_MS + 10);
      expect(await p).toEqual({ ok: false, failure: { reason: 'error' } });
      late({ ok: true, job: 'jlate' });
      await vi.advanceTimersByTimeAsync(0);
      expect(cancelFetchProject).toHaveBeenCalledTimes(1); expect(cancelFetchProject).toHaveBeenCalledWith({ job: 'jlate' });
      noteCopyEvent({ type: 'failed', job: 'jlate', chat: CHAT, failure: { reason: 'cancelled' } });
      expect(getCopy(CHAT)).toBeUndefined();      // zero copies shown; the engine refuses a second start for the same chat as "busy", so there are never two
    } finally { vi.useRealTimers(); }
  });
  it('R9: a start that never answers ends as the general error after the bounded wait', async () => {
    vi.useFakeTimers();
    try {
      install({ fetchProject: () => new Promise(() => undefined) });
      const p = startCopy(CHAT, null);
      await vi.advanceTimersByTimeAsync(START_ANSWER_MS + 10);
      expect(await p).toEqual({ ok: false, failure: { reason: 'error' } });
    } finally { vi.useRealTimers(); }
  });
  it('M1: opened from a watch strip (named by a version), the copy is started under the CHAT the facts name', async () => {
    const fetchProject = vi.fn(async () => ({ ok: true, job: 'jv' }));
    install({ fetchProjectFacts: vi.fn(async () => ({ ok: true, facts })), fetchProject, continueHere: async () => ({ ok: true, sessionId: 's', started: true }) });
    render(<TalkOnlyOfferFlow target={{ version: 'abcd' }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    fireEvent.click(await screen.findByRole('button', { name: C.go }));
    await waitFor(() => expect(fetchProject).toHaveBeenCalledWith({ chatId: CHAT }));
    expect(getCopy(CHAT)?.job).toBe('jv');
  });
  it('is enabled when copying is possible and opens ONE card with the engine\'s facts', async () => {
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), continueHere: vi.fn() });
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    expect(await screen.findByText(C.confirmTitle)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(C.missing('Desktop').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeInTheDocument();
    expect(screen.getByText(C.after)).toBeInTheDocument();
    expect(screen.getByText(C.stays())).toBeInTheDocument();
    expect(screen.getByText(C.needed(copySize(2 * 1024 ** 3)))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: C.go })).toBeEnabled();
  });
  it('is greyed when the other device is off, and its reason is a hover hint', async () => {
    install({ fetchProjectFacts: async () => ({ ok: false, failure: { reason: 'holder-offline' } }) });
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} hostName="Phone" onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    await screen.findByRole('button', { name: C.second });
    // the button is replaced once the answer arrives, so it is looked up again
    // the button element is replaced when the answer arrives; wait for the replacement to be the greyed one
    await vi.waitFor(() => expect(screen.getByRole('button', { name: C.second })).toBeDisabled());
    const b = screen.getByRole('button', { name: C.second });
    // the reason is the hover hint: hovering the greyed button shows it (the app's Tooltip)
    fireEvent.pointerEnter(b, { pointerType: 'mouse' });
    expect(await screen.findByText('Phone is off. Turn it on to copy the project.', {}, { timeout: 3000 })).toBeInTheDocument();
  });
  it('confirming starts the copy, then opens the chat exactly as "Continue without project files" does; the strip knows the copy at once', async () => {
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
    expect(continueHere).toHaveBeenCalledWith({ chatId: CHAT, talkOnly: true, press: expect.any(String) });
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
    expect(await screen.findByText(/^Not enough room\./)).toBeInTheDocument();
    expect(continueHere).not.toHaveBeenCalled();
  });
  it('a refused takeover NEVER cancels the copy (two-computer run 4): the copy keeps going and its strip stays', async () => {
    const cancel = vi.fn(async () => ({ ok: true }));
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), fetchProject: async () => ({ ok: true, job: 'j9' }), cancelFetchProject: cancel, continueHere: async () => ({ ok: false, failure: { reason: 'error' } }) });
    const onFailed = vi.fn();
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={onFailed} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    fireEvent.click(await screen.findByRole('button', { name: C.go }));
    await waitFor(() => expect(onFailed).toHaveBeenCalled());
    expect(cancel).not.toHaveBeenCalled();
    expect(getCopy(CHAT)).toBeDefined();
  });
  it('from a watched chat the takeover waits for the copy: nothing is asked of the engine until the copy is done, and a refusal then shows the sign-in stop', async () => {
    const continueHere = vi.fn(async () => ({ ok: false, failure: { reason: 'signed-out' } }));
    install({ fetchProjectFacts: async () => ({ ok: true, facts }), fetchProject: async () => ({ ok: true, job: 'j8' }), cancelFetchProject: vi.fn(), continueHere });
    const onFailed = vi.fn();
    Object.assign((window as unknown as { claude: object }).claude, { session: { list: async () => [{ id: 'watch-1' }] } });
    const heard = vi.fn(); const listen = (e: Event) => heard((e as CustomEvent<{ sessionId: string }>).detail.sessionId); window.addEventListener('youcoded:mesh-sign-in-stop', listen);
    render(<TalkOnlyOfferFlow target={{ version: 'abcd' }} sessionId="watch-1" onClose={() => {}} onStarted={() => {}} onFailed={onFailed} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    fireEvent.click(await screen.findByRole('button', { name: C.go }));
    await waitFor(() => expect(getCopy(facts.chat)).toBeDefined());
    expect(continueHere).not.toHaveBeenCalled();
    noteCopyEvent({ type: 'done', job: 'j8', chat: facts.chat, folder: '/x/p' } as MeshFetchEvent);
    // the sign-in sentence is drawn by the watched tab (WatchChat), told by this event
    await waitFor(() => expect(heard).toHaveBeenCalledWith('watch-1'));
    expect(onFailed).not.toHaveBeenCalled();
    window.removeEventListener('youcoded:mesh-sign-in-stop', listen);
  });
});

const ev = (e: Partial<MeshFetchEvent> & { type: MeshFetchEvent['type'] }): MeshFetchEvent => ({ job: 'j', chat: CHAT, ...e } as MeshFetchEvent);
const strip = () => { const v = getCopy(CHAT)!; return render(<CopyStripFor view={v} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />); };

describe('the strip', () => {
  it('copying: title, sizes in line with the bar, Stop, and NOTHING under the bar', () => {
    noteCopyEvent(ev({ type: 'progress', phase: 'downloading', bytesDone: 1.1 * 1024 ** 3, bytesTotal: 2.4 * 1024 ** 3, holderName: 'Desktop' }));
    strip();
    expect(screen.getByText(C.copying)).toBeInTheDocument();
    expect(screen.getByText(`${copySize(1.1 * 1024 ** 3)} / ${copySize(2.4 * 1024 ** 3)}`)).toBeInTheDocument();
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
    rememberAndDone(); setSwitching(CHAT, undefined);
    strip();
    expect(screen.getByText("Budget sync is complete. The assistant may now access this project's files.")).toBeInTheDocument();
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
    expect(copyFailure({ reason: 'not-enough-space', needBytes: 1, freeBytes: 0 }).message).toBe(C.noSpace(0));
    expect(copyFailure({ reason: 'held-files', paths: ['x'] }).message).toBe(C.heldFiles);
    expect(copyFailure({ reason: 'verify-failed' }).title).toBe('Something went wrong');
    noteCopyEvent(ev({ type: 'failed', failure: { reason: 'not-enough-space', needBytes: 1, freeBytes: 0 } }));
    const view = getCopy(CHAT)!;
    render(<CopyStripFor view={view} onStop={() => {}} onRetry={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
    expect(screen.getByText(/^Not enough room\./)).toBeInTheDocument();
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
  const mk = (o: Partial<SwitchDeps> = {}): SwitchDeps => ({ tabs: async () => [tab], owns: () => true, busy: () => false, watch: () => () => {}, continueInfo: async () => ({ ok: true, sessionId: 'c1', resume: target }), swap: vi.fn(async () => 'switched' as const), ...o });
  it('an idle chat switches at once, naming the tab to replace', async () => {
    rememberAndDone();
    const d = mk();
    await runSwitch(CHAT, d);
    expect(d.swap).toHaveBeenCalledWith({ chat: CHAT, claudeSessionId: 'c1', target, oldId: 't1' });
    expect(getCopy(CHAT)?.switching).toBeUndefined();
  });
  it('Y4/Z2: a successful switch asks the app to write its one log line (nothing passed in); a failed one does not', async () => {
    rememberAndDone();
    const noteSwitched = vi.fn();
    await runSwitch(CHAT, mk({ noteSwitched }));
    expect(noteSwitched).toHaveBeenCalledTimes(1);
    expect(noteSwitched.mock.calls[0]).toEqual([]);
    noteSwitched.mockClear();
    rememberAndDone();
    await runSwitch(CHAT, mk({ noteSwitched, swap: vi.fn(async () => 'failed-restored' as const) }));
    expect(noteSwitched).not.toHaveBeenCalled();
  });
  it('Z1: a restricted chat still on its own folder question switches within 2 s of the copy finishing (nothing is running, so nothing is waited for)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      rememberAndDone();
      const asking = { isThinking: false, queuedMessages: [], currentTurnId: null, activeTurnToolIds: new Set(), compactionPending: null, timeline: [{ kind: 'prompt', prompt: { completed: undefined, promptId: 'p1', title: 'Trust This Folder?' } }] } as never;
      const swap = vi.fn(async () => 'switched' as const);
      const p = runSwitch(CHAT, mk({ busy: () => tabBusy(asking), swap }));
      await vi.advanceTimersByTimeAsync(2000);
      expect(swap).toHaveBeenCalledTimes(1);
      await p;
      expect(getCopy(CHAT)?.switching).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it('a reply in progress is never interrupted: the switch waits until it ends', async () => {
    rememberAndDone();
    let busy = true; let wake: () => void = () => {};
    const d = mk({ busy: () => busy, watch: (_id, cb) => { wake = cb; return () => {}; } });
    const p = runSwitch(CHAT, d);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(d.swap).not.toHaveBeenCalled();
    expect(getCopy(CHAT)?.switching).toBe('reply-wait');
    busy = false; wake();
    await p;
    expect(d.swap).toHaveBeenCalledTimes(1);
  });
  it('M3: a reply that starts while the engine is asked is waited out AGAIN, and only then does the tab swap', async () => {
    rememberAndDone();
    let busy = true; let wake: () => void = () => {}; let asked = 0;
    // busy at first (first wait), idle, the engine is asked, then busy again (a message was sent meanwhile): a SECOND wait must happen before the swap
    const d = mk({
      busy: () => busy, watch: (_id, cb) => { wake = cb; return () => {}; },
      continueInfo: async () => { asked++; if (asked === 1) busy = true; return { ok: true, sessionId: 'c1', resume: target }; },
    });
    const p = runSwitch(CHAT, d);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    busy = false; wake();                                    // the first reply ends
    // WHY waitFor: under load the engine call may not have happened yet; wait for it itself, not for a guessed delay
    await vi.waitFor(() => expect(asked).toBe(1));
    // settle: give a wrongly-eager swap the chance to happen before asserting it did NOT
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(d.swap).not.toHaveBeenCalled();                   // busy again after the engine answered: no swap yet
    expect(getCopy(CHAT)?.switching).toBe('reply-wait');
    busy = false; wake();                                    // the second reply ends
    await p;
    expect(asked).toBe(2);
    expect(d.swap).toHaveBeenCalledTimes(1);
  });
  it('M3: the final check inside the swap saying busy sends the switch back to waiting', async () => {
    rememberAndDone();
    const out = ['busy', 'switched'] as const; let i = 0;
    const d2 = mk({ swap: vi.fn(async () => out[i++]) });
    await runSwitch(CHAT, d2);
    expect(d2.swap).toHaveBeenCalledTimes(2);
  });
  it('S2: a window that does not hold the tab never switches', async () => {
    rememberAndDone();
    const d = mk({ owns: () => false });
    await runSwitch(CHAT, d);
    expect(d.swap).not.toHaveBeenCalled();
  });
  it('S4: waiting ends, and the subscription is dropped, when the tab disappears', async () => {
    rememberAndDone();
    const off = vi.fn(); let present = true;
    const d = mk({ busy: () => true, watch: () => off, tabs: async () => (present ? [tab] : []), pollMs: 5 });
    const p = runSwitch(CHAT, d);
    await new Promise((r) => setTimeout(r, 20)); present = false;
    await p;
    expect(off).toHaveBeenCalled();
    expect(d.swap).not.toHaveBeenCalled();
    expect(getCopy(CHAT)?.switching).toBeUndefined();
  });
  it('a native chat is not closed: it keeps working and the strip says how to reopen it', async () => {
    noteCopyEvent({ type: 'done', job: 'j', chat: 'native:c1', folder: '/h/Budget', syncing: true, held: [] });
    const d = mk({ tabs: async () => [{ ...tab, provider: 'native' }] });
    await runSwitch('native:c1', d);
    expect(d.swap).not.toHaveBeenCalled();
    expect(getCopy('native:c1')?.switching).toBe('manual');
  });
  it('a failed switch says so (warning with Try again); a lost one says where the text is', async () => {
    rememberAndDone();
    await runSwitch(CHAT, mk({ swap: vi.fn(async () => 'failed-restored' as const) }));
    expect(getCopy(CHAT)?.switching).toBe('failed');
    render(<CopyStripFor view={getCopy(CHAT)!} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
    expect(screen.getByText(C.switchFailed)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    cleanup();
    await runSwitch(CHAT, mk({ swap: vi.fn(async () => 'failed-lost' as const) }));
    expect(getCopy(CHAT)?.switching).toBe('lost');
  });
  it('a chat whose tab is already in the real project is not touched', async () => {
    rememberAndDone();
    const d = mk({ tabs: async () => [{ ...tab, projectNotHere: undefined }] });
    await runSwitch(CHAT, d);
    expect(d.swap).not.toHaveBeenCalled();
  });
});

describe('swapTab: the close is never the end of the chat', () => {
  const mk = (o: Partial<SwapDeps> = {}): SwapDeps => ({ chat: CHAT, oldId: 't1', busy: () => false, readDraft: () => ({ text: 'typed', attachments: ['/a.png'] }), stash: vi.fn(), destroy: vi.fn(async () => undefined), resume: vi.fn(async () => true), started: vi.fn(async () => true), discardNew: vi.fn(async () => undefined), reopenRestricted: vi.fn(async () => true), ...o });
  it('busy at the last moment: nothing is closed, nothing is read', async () => {
    const d = mk({ busy: () => true });
    expect(await swapTab(d)).toBe('busy');
    expect(d.destroy).not.toHaveBeenCalled(); expect(d.stash).not.toHaveBeenCalled();
  });
  it('success: the text is kept FIRST, then the old tab closes, then the real one opens', async () => {
    const order: string[] = [];
    const d = mk({ stash: vi.fn(() => { order.push('stash'); }), destroy: vi.fn(async () => { order.push('destroy'); }), resume: vi.fn(async () => { order.push('resume'); return true; }) });
    expect(await swapTab(d)).toBe('switched');
    expect(order).toEqual(['stash', 'destroy', 'resume']);
    expect(d.stash).toHaveBeenCalledWith(CHAT, { text: 'typed', attachments: ['/a.png'] }, 't1');
  });
  it('M2: the real tab does not start (resume says no, or throws): the restricted chat is reopened and the text stays kept', async () => {
    for (const resume of [vi.fn(async () => false), vi.fn(async () => { throw new Error('x'); })]) {
      const d = mk({ resume });
      expect(await swapTab(d)).toBe('failed-restored');
      expect(d.reopenRestricted).toHaveBeenCalledWith(CHAT);
      expect(d.stash).toHaveBeenCalled();
    }
  });
  it('U2: the switch is complete only once the new chat has started; a declined trust question puts the restricted chat back', async () => {
    const d = mk({ started: vi.fn(async () => false) });
    expect(await swapTab(d)).toBe('failed-restored');
    expect(d.discardNew).toHaveBeenCalled();
    expect(d.reopenRestricted).toHaveBeenCalledWith(CHAT);
  });
  it('reopening fails too: said as lost (the text was saved before the close)', async () => {
    expect(await swapTab(mk({ resume: async () => false, reopenRestricted: async () => false }))).toBe('failed-lost');
  });
});

describe('what counts as busy (S4) and where a kept text goes (M4)', () => {
  const base = (o: Record<string, unknown>) => ({ isThinking: false, queuedMessages: [], currentTurnId: null, activeTurnToolIds: new Set(), compactionPending: null, timeline: [], ...o }) as never;
  it('a reply, a waiting message, a running tool, a compaction and an unanswered question each count', () => {
    expect(tabBusy(base({}))).toBe(false);
    expect(tabBusy(base({ isThinking: true }))).toBe(true);
    expect(tabBusy(base({ queuedMessages: [{}] }))).toBe(true);
    expect(tabBusy(base({ activeTurnToolIds: new Set(['x']) }))).toBe(true);
    expect(tabBusy(base({ compactionPending: { startedAt: 1 } }))).toBe(true);
    expect(tabBusy(base({ timeline: [{ kind: 'prompt', prompt: { completed: false, promptId: 'p' } }] }))).toBe(true);
    // Z1: the folder question Claude Code asks before a session starts is not work; any other unanswered question still is, and so is a reply running beside it
    const trust = { kind: 'prompt', prompt: { completed: undefined, promptId: 'p', title: 'Trust This Folder?' } };
    expect(tabBusy(base({ timeline: [trust] }))).toBe(false);
    expect(tabBusy(base({ timeline: [trust], isThinking: true }))).toBe(true);
    expect(tabBusy(base({ timeline: [{ kind: 'prompt', prompt: { completed: undefined, promptId: 'q', title: 'Usage Limit Reached' } }] }))).toBe(true);
    // H1: a message of the person's on its way is never cut by closing the tab, whatever question is up
    const mine = (o: Record<string, unknown>) => ({ kind: 'user', message: { content: 'hi' }, ...o });
    expect(tabBusy(base({ timeline: [mine({ pending: true }), trust] }))).toBe(true);                        // admitted, not echoed yet
    expect(tabBusy(base({ timeline: [{ kind: 'assistant-turn', turnId: 't0' }, mine({ pending: false }), trust] }))).toBe(true);   // newer than the last reply
    expect(tabBusy(base({ timeline: [mine({ pending: true }), { kind: 'assistant-turn', turnId: 't0' }, trust] }))).toBe(false);  // an older exchange that was answered
    expect(tabBusy(base({ timeline: [mine({ pending: true, sendRefused: true }), trust] }))).toBe(false);    // refused: its text is back in the box and is stashed as the draft
  });
  it('the text goes only into the new tab of that chat, and the screen goes back to where the person was', () => {
    const stash = new Map([[CHAT, { text: 'typed', attachments: [], oldId: 't1', restoreTo: 'other' }]]);
    const sessions = [{ id: 'other', provider: 'claude', resumeSessionId: 'zz' }, { id: 't2', provider: 'claude', resumeSessionId: 'c1' }];
    expect(planStashDelivery(stash, sessions)).toEqual([{ chat: CHAT, tabId: 't2', text: 'typed', attachments: [], restoreTo: 'other' }]);
    // no tab of the chat yet: nothing is delivered and nothing is lost
    expect(planStashDelivery(stash, [sessions[0]])).toEqual([]);
    // the old tab itself never receives it
    expect(planStashDelivery(stash, [{ id: 't1', provider: 'claude', resumeSessionId: 'c1' }])).toEqual([]);
  });
});

describe('the strip across windows and restarts', () => {
  const tabInfo = { id: 't1', provider: 'claude', resumeSessionId: 'c1', projectNotHere: '/h/Budget' };
  const withSessions = (list: unknown[], mesh: Record<string, unknown> = {}) => { (window as unknown as { claude: unknown }).claude = { session: { list: async () => list }, mesh }; };
  it('S1: a finish that left files out stays until dismissed; a plain finish goes by itself', async () => {
    vi.useFakeTimers();
    try {
      withSessions([tabInfo]);
      noteCopyEvent(ev({ type: 'done', folder: '/h/Budget', syncing: true, held: ['.claude/settings.json'] }));
      setSwitching(CHAT, undefined); // the switch has run (or there was nothing to switch)
      const { unmount } = render(<ProjectCopyStrip sessionId="t1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(screen.getByText(C.heldAfter)).toBeInTheDocument();
      unmount();
      resetProjectCopyForTests(); forgetSharedTabs();
      noteCopyEvent(ev({ type: 'done', folder: '/h/Budget', syncing: true, held: [] }));
      setSwitching(CHAT, undefined);
      render(<ProjectCopyStrip sessionId="t1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(getCopy(CHAT)).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it('restart: copies already going are asked for once and shown (fetchProjectActive replay)', async () => {
    withSessions([tabInfo], { onFetchProjectEvent: () => () => {}, fetchProjectActive: async () => ({ jobs: [ev({ type: 'progress', phase: 'waiting', bytesDone: 5, bytesTotal: 10 })] }) });
    ensureCopyFeed();
    await waitFor(() => expect(getCopy(CHAT)?.phase).toBe('waiting'));
    expect(getCopy(CHAT)?.bytesDone).toBe(5);
    render(<CopyStripFor view={getCopy(CHAT)!} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
    // queued after a restart: no device is named, so the strip says it is waiting for its turn (S6)
    expect(screen.getByText(C.queued)).toBeInTheDocument();
  });
  it('S5: a restricted tab whose project is here already (finished while no window was open) switches too', async () => {
    const target = { projectSlug: 's', projectPath: '/h/Budget', provider: 'claude' as const, model: null };
    withSessions([tabInfo], { continueHere: vi.fn(async () => ({ ok: true, sessionId: 'c1', resume: target })) });
    const swap = vi.fn(async (_a: { chat: string; oldId: string }) => 'switched' as const);
    installSwitchDeps({ tabs: async () => [tabInfo], owns: () => true, busy: () => false, watch: () => () => {}, continueInfo: async () => ({ ok: true, sessionId: 'c1', resume: target }), swap });
    render(<ProjectCopyStrip sessionId="t1" />);
    await waitFor(() => expect(swap).toHaveBeenCalled());
    expect(swap.mock.calls[0][0]).toMatchObject({ chat: CHAT, oldId: 't1' });
  });
  it('S5: a restricted tab whose project is still missing is left alone', async () => {
    withSessions([tabInfo], { continueHere: vi.fn(async () => ({ ok: false, failure: { reason: 'project-missing' } })) });
    render(<ProjectCopyStrip sessionId="t1" />);
    await new Promise((r) => setTimeout(r, 30));
    expect(getCopy(CHAT)).toBeUndefined();
  });
  it('S3: a remote browser draws nothing and asks nothing', async () => {
    const platform = await import('../src/renderer/platform');
    platform.setConnectionMode('remote');
    try {
      const list = vi.fn(async () => [tabInfo]);
      (window as unknown as { claude: unknown }).claude = { session: { list }, mesh: {} };
      noteCopyEvent(ev({ type: 'done', folder: '/h/Budget', syncing: true, held: [] }));
      render(<ProjectCopyStrip sessionId="t1" />);
      expect(document.querySelector('[data-project-copy-strip]')).toBeNull();
      expect(list).not.toHaveBeenCalled();
    } finally { platform.setConnectionMode('local'); }
  });
});


describe('live two-copy test fixes (U3 to U8)', () => {
  it('U6: a signed-out refusal gives the app\'s own sign-in notice with its button; a named reason gives its sentence', async () => {
    const { reportContinueFailure } = await import('../src/renderer/components/mesh/continue-failure');
    const seen: Array<{ message: string; action?: { label: string } }> = [];
    const on = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener('youcoded:notice', on);
    try {
      reportContinueFailure({ reason: 'signed-out' } as never, 't');
      reportContinueFailure({ reason: 'model-missing' } as never, 't');
      expect(seen[0]).toMatchObject({ message: 'Claude isn’t signed in on this computer.', action: { label: 'Sign in' } });
      expect(seen[1].message).toBe('That device does not have this chat\'s model.');
    } finally { window.removeEventListener('youcoded:notice', on); }
  });
  it('a draft typed in the watched tab is kept and reaches the chat\'s new tab; an empty box keeps nothing', () => {
    const stash = new Map();
    expect(keepDraftForReplace(stash, CHAT, { text: '  ', attachments: [] }, 'watch', 'watch')).toBe(false);
    expect(stash.size).toBe(0);
    expect(keepDraftForReplace(stash, CHAT, { text: 'half a thought', attachments: ['/a.png'] }, 'watch', 'watch')).toBe(true);
    // the watched tab has no conversation id; the new tab does, and gets the text
    const sessions = [{ id: 'watch' }, { id: 'new', provider: 'claude', resumeSessionId: CHAT.replace('claude-code:', '') }];
    expect(planStashDelivery(stash, sessions)).toEqual([{ chat: CHAT, tabId: 'new', text: 'half a thought', attachments: ['/a.png'], restoreTo: null }]);
  });
  const view = (o: Record<string, unknown>) => ({ job: 'j', phase: 'preparing', bytesDone: 0, bytesTotal: 0, ...o }) as never;
  it('a chat waiting to move here says the switch waits for the reply, and Dismiss is the way to give up', () => {
    const onDismiss = vi.fn();
    render(<CopyStripFor view={view({ phase: 'done', name: 'proj', held: [], switching: 'waiting-move' })} onStop={() => {}} onDismiss={onDismiss} onReport={() => {}} onRetrySwitch={() => {}} />);
    expect(screen.getByText('The switch waits for a running reply to end.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: C.dismiss })); expect(onDismiss).toHaveBeenCalledTimes(1);
  });
  it('U3: preparing shows an indeterminate bar and no sizes; downloading shows x / y; checking and placing show the finishing bar with no sizes', () => {
    const r = render(<CopyStripFor view={view({ phase: 'preparing' })} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
    expect(r.container.querySelector('[data-copy-bar="indeterminate"]')).toBeTruthy();
    expect(r.container.querySelector('[data-copy-numbers]')).toBeNull();
    cleanup();
    const d = render(<CopyStripFor view={view({ phase: 'downloading', bytesDone: 5e6, bytesTotal: 1e7 })} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
    expect(d.container.querySelector('[data-copy-numbers]')?.textContent).toContain('/');
    cleanup();
    for (const phase of ['checking', 'placing']) {
      const c = render(<CopyStripFor view={view({ phase, bytesDone: 1e7, bytesTotal: 1e7 })} onStop={() => {}} onDismiss={() => {}} onReport={() => {}} onRetrySwitch={() => {}} />);
      expect(c.container.querySelector('[data-copy-bar="finishing"]')).toBeTruthy();
      expect(c.container.querySelector('[data-copy-numbers]')).toBeNull();
      cleanup();
    }
  });
  it('U4: an estimate that exceeds free space does not block and shows no refusal; a real shortage does', async () => {
    install({ fetchProjectFacts: async () => ({ ok: true, facts: { ...facts, enough: false, approx: true } }), continueHere: vi.fn() });
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    const b = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b).toBeEnabled());
    fireEvent.click(b);
    expect(await screen.findByRole('button', { name: C.go })).toBeEnabled();
    expect(screen.queryByText(/^Not enough room\./)).toBeNull();
    cleanup();
    install({ fetchProjectFacts: async () => ({ ok: true, facts: { ...facts, enough: false, approx: false } }), continueHere: vi.fn() });
    render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
    const b2 = await screen.findByRole('button', { name: C.second });
    await waitFor(() => expect(b2).toBeEnabled());
    fireEvent.click(b2);
    expect(await screen.findByText(/^Not enough room\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: C.go })).toBeDisabled();
  });
  it('U5: the greyed button names the device the failure carries, and wakes by itself when the device is back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let on = false;
      install({ fetchProjectFacts: async () => (on ? { ok: true, facts } : { ok: false, failure: { reason: 'holder-offline', holderName: 'Mesh A' } }) });
      render(<TalkOnlyOfferFlow target={{ chatId: CHAT }} onClose={() => {}} onStarted={() => {}} onFailed={() => {}} />);
      await vi.waitFor(() => expect(screen.getByRole('button', { name: C.second })).toBeDisabled());
      on = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      await vi.waitFor(() => expect(screen.getByRole('button', { name: C.second })).toBeEnabled());
    } finally { vi.useRealTimers(); }
  });
  it('U8: the two new engine reasons have their own true sentences; the removed one has none', () => {
    expect(copyFailure({ reason: 'holder-cannot-share' } as never)).toMatchObject({ message: C.cannotShare });
    expect(copyFailure({ reason: 'chat-not-found' } as never)).toMatchObject({ message: C.chatGone });
  });
});


describe('live fourth-run fixes (D1 and D3 to D6)', () => {
  it('D1: with NO tab known to the window, the chat the engine started is found and shown; with none at all it says so', async () => {
    const { showChatHere, SHOW_CHAT_EVENT } = await import('../src/renderer/components/mesh/project-copy-actions');
    const got: unknown[] = [];
    const on = (e: Event) => got.push((e as CustomEvent).detail.info);
    window.addEventListener(SHOW_CHAT_EVENT, on);
    try {
      let polls = 0;
      (window as unknown as { claude: unknown }).claude = { session: { list: async () => (++polls < 3 ? [] : [{ id: 'x1', provider: 'claude', resumeSessionId: 'c1', status: 'active' }]) } };
      expect(await showChatHere(CHAT, async () => {})).toBe(true);
      expect(got).toEqual([{ id: 'x1', provider: 'claude', resumeSessionId: 'c1', status: 'active' }]);
      (window as unknown as { claude: unknown }).claude = { session: { list: async () => [] } };
      expect(await showChatHere(CHAT, async () => {})).toBe(false);
    } finally { window.removeEventListener(SHOW_CHAT_EVENT, on); }
  });
  it('D3: Stop shows the grey line at once and it stays for the app\'s standard 8 s', async () => {
    vi.useFakeTimers();
    try {
      (window as unknown as { claude: unknown }).claude = { session: { list: async () => [{ id: 't1', provider: 'claude', resumeSessionId: 'c1' }] }, mesh: {} };
      noteCopyEvent(ev({ type: 'progress', phase: 'downloading', bytesDone: 1, bytesTotal: 2, holderName: 'Desktop' }));
      noteCopyEvent(ev({ type: 'failed', failure: { reason: 'cancelled' } }));
      expect(getCopy(CHAT)?.phase).toBe('stopped');
      render(<ProjectCopyStrip sessionId="t1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      const line = C.stopped('Desktop');
      expect(screen.getByText(line)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
      expect(screen.getByText(line)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(screen.queryByText(line)).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('D7: typed text is kept before the old tab closes and still kept when the new chat is declined; the old tab is never closed while a reply runs', async () => {
    const order: string[] = [];
    const mkd = (o: Partial<SwapDeps> = {}): SwapDeps => ({ chat: CHAT, oldId: 't1', busy: () => false, readDraft: () => ({ text: 'typed words', attachments: ['/a.png'] }), stash: vi.fn(() => { order.push('stash'); }), destroy: vi.fn(async () => { order.push('destroy'); }), resume: vi.fn(async () => true), started: vi.fn(async () => false), discardNew: vi.fn(async () => undefined), reopenRestricted: vi.fn(async () => true), ...o });
    const declined = mkd();
    expect(await swapTab(declined)).toBe('failed-restored');
    expect(order).toEqual(['stash', 'destroy']);
    expect(declined.stash).toHaveBeenCalledWith(CHAT, { text: 'typed words', attachments: ['/a.png'] }, 't1');
    const replying = mkd({ busy: () => true });
    expect(await swapTab(replying)).toBe('busy');
    expect(replying.destroy).not.toHaveBeenCalled();
  });
  it('D4: the "still replying" sentence only while something really is in progress; otherwise the busy finished line', async () => {
    rememberAndDone();
    const tab = { id: 't1', provider: 'claude', resumeSessionId: 'c1', projectNotHere: '/h/Budget' };
    let seen: string | undefined;
    const d = { tabs: async () => [tab], owns: () => true, busy: () => false, watch: () => () => {}, continueInfo: async () => { seen = getCopy(CHAT)?.switching; return { ok: true as const, sessionId: 'c1', resume: { projectSlug: 's', projectPath: '/h/Budget', provider: 'claude' as const, model: null } }; }, swap: vi.fn(async () => 'switched' as const) } as unknown as SwitchDeps;
    await runSwitch(CHAT, d);
    expect(seen).toBe('switching');
  });
  it('"sync is complete" is not said until the chat has switched: a running bar while it switches, the wait line while a reply runs', () => {
    rememberAndDone();
    for (const state of ['waiting-reply', 'switching'] as const) {
      setSwitching(CHAT, state); strip();
      expect(screen.getByRole('progressbar')).toBeInTheDocument();
      expect(screen.queryByText(/sync is complete/)).toBeNull();
      expect(screen.queryByRole('button', { name: C.stop })).toBeNull();
      cleanup();
    }
    setSwitching(CHAT, 'reply-wait'); strip();
    expect(screen.getByText('The switch waits for a running reply to end.')).toBeInTheDocument();
    expect(screen.queryByText(/sync is complete/)).toBeNull();
    cleanup();
    setSwitching(CHAT, undefined); strip();
    expect(screen.getByText("Budget sync is complete. The assistant may now access this project's files.")).toBeInTheDocument();
  });
  it('D6: the engine\'s why is carried and the one draft sentence is shown', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(copyFailure({ reason: 'holder-cannot-share', why: 'app-data' })).toMatchObject({ message: C.cannotShare });
    expect(warn.mock.calls[0].join(' ')).toContain('app-data');
    warn.mockRestore();
  });
});


describe('R5: a declined folder question (the new chat exits before it started)', () => {
  it('the chat is put back only by a REAL restricted start; a plain "resume here" answer is not a restore', async () => {
    const show = vi.fn();
    const ask = vi.fn(async () => ({ ok: true, started: true }));
    expect(await reopenRestrictedChat(CHAT, { continueHere: ask }, show)).toBe(true);
    expect(ask).toHaveBeenCalledWith({ chatId: CHAT, talkOnly: true, restricted: true });
    expect(show).toHaveBeenCalledWith(CHAT);
    // the old behaviour: the project is here, the engine only said where to resume (nothing started) -> must NOT count as restored
    expect(await reopenRestrictedChat(CHAT, { continueHere: async () => ({ ok: true }) }, show)).toBe(false);
    expect(await reopenRestrictedChat(CHAT, undefined, show)).toBe(false);
  });
  it('real ordering: old tab closed, new session created, it exits before started -> restore runs, then the switch reads failed (strip: switchFailed + Try again)', async () => {
    rememberAndDone();
    const events: string[] = [];
    const tab = { id: 't1', provider: 'claude', resumeSessionId: 'c1', projectNotHere: '/h/Budget' };
    const d = { tabs: async () => [tab], owns: () => true, busy: () => false, watch: () => () => {}, continueInfo: async () => ({ ok: true as const, sessionId: 'c1', resume: { projectSlug: 's', projectPath: '/h/Budget', provider: 'claude' as const, model: null } }),
      swap: (a: Parameters<SwitchDeps['swap']>[0]) => swapTab({ chat: CHAT, oldId: a.oldId, busy: () => false, readDraft: () => ({ text: '', attachments: [] }), stash: () => {}, destroy: async () => { events.push('old-closed'); }, resume: async () => { events.push('new-created'); return true; },
        started: async () => { events.push('new-exited'); return false; }, discardNew: async () => { events.push('discard'); }, reopenRestricted: async () => { events.push('restored'); return true; } }) } as unknown as SwitchDeps;
    await runSwitch(CHAT, d);
    expect(events).toEqual(['old-closed', 'new-created', 'new-exited', 'discard', 'restored']);
    expect(getCopy(CHAT)?.switching).toBe('failed');
  });
});


describe('R5b: a copy that carried on by itself after an app restart', () => {
  it('opening the chat afterwards shows the strip with the copy\'s true state', async () => {
    (window as unknown as { claude: unknown }).claude = { session: { list: async () => [{ id: 't1', provider: 'claude', resumeSessionId: 'c1', projectNotHere: '/h/Budget' }] },
      mesh: { onFetchProjectEvent: () => () => {}, fetchProjectActive: async () => ({ jobs: [ev({ type: 'progress', phase: 'downloading', bytesDone: 5e8, bytesTotal: 1e9, holderName: 'Desktop' })] }) } };
    ensureCopyFeed(); // at app start the copy switcher (mounted by StartupNotices) asks the engine which copies are running
    const { unmount } = render(<ProjectCopyStrip sessionId="t1" />);
    await waitFor(() => expect(screen.getByText(C.copying)).toBeInTheDocument());
    expect(screen.getByText(`${copySize(5e8)} / ${copySize(1e9)}`)).toBeInTheDocument();
    unmount();
  });
});
