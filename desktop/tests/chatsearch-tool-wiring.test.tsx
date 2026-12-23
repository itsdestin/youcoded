// @vitest-environment jsdom
// The wiring the card tests skip: ToolBody.tsx and ToolCard.tsx must recognise a chatsearch Bash call
// and swap in the card. Both are widely shared, so real ToolCallState values go through the real ones.
import { commandTitle } from '../src/shared/command-title';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';
import { COPY, type ResolvedConversation } from '../src/shared/chatsearch-refs';

// Same byte-for-byte chatsearch.js output shape as chatsearch-refs.test.ts, so the real parser
// recognises it.
const FIND_CMD = `node "/home/x/.claude/plugins/marketplaces/youcoded/plugins/youcoded-chatsearch/skills/chatsearch/scripts/chatsearch.js" '{"cmd":"find","query":"sync"}'`;
const FIND_OUT = [
  'a3f2   2026-07-26  youcoded      ✓   Permission ask timeout         #perm #ui',
  '9c14   2026-07-22  youcoded-dev  ?†  Native runtime parity program  #native',
  '1b07f  ----------  my project    ○   Row with no known date',
].join('\n');
const SHOW_CMD = `node "/home/x/.claude/plugins/marketplaces/youcoded/plugins/youcoded-chatsearch/skills/chatsearch/scripts/chatsearch.js" '{"cmd":"show","id":"7736"}'`;
const SHOW_OUT = [
  '773634bb-621e-4d84-8d51-903093478ee8  Chat Search Workstream Status',
  'project:    youcoded-dev  (/home/destin/youcoded-dev)',
  'provider:   claude',
  'created:    2026-08-06T04:53:34.394Z',
].join('\n');
const shownCommand = () => document.querySelector('.step-code')!.textContent;
const ORDINARY_CMD = 'ls -la';

// Built as the REAL type, never `as ToolCallState` — a wrong status string
// (e.g. the plausible-looking typo 'completed') must fail to compile, not
// silently produce a tool that never renders as finished.
function finishedBash(command: string, response: string): ToolCallState {
  return { toolUseId: 't1', toolName: 'Bash', input: { command }, status: 'complete', response };
}

const okResult = (over: Partial<Extract<ResolvedConversation, { status: 'ok' }>> = {}): ResolvedConversation => ({
  status: 'ok', id: 'a3f2aaaa-0000-4000-8000-000000000000', provider: 'claude', title: 'Permission ask timeout',
  projectName: 'youcoded', originalPath: '/p/youcoded', lastActive: '2026-07-26T03:14:09.000Z', createdAt: '2026-07-25T18:02:11.000Z',
  tags: [], complete: true, tombstone: false, projectSlug: '-p-youcoded', projectPath: '/p/youcoded', missingProject: false, notSyncedYet: false, ...over,
});

beforeEach(() => {
  // The cards resolve tag labels via window.claude.tags.list(); without the mock useTagRegistry throws.
  (window as any).claude = { chatsearch: { resolve: vi.fn() }, tags: { list: vi.fn().mockResolvedValue([]) }, on: {} };
});
// Several tests mount cards in the same run; without this a leftover DOM tree
// from one test makes the next test's queries find duplicates.
afterEach(cleanup);

function openCard() {
  fireEvent.click(screen.getByTestId('tool-card-chevron').closest('button')!);
}

describe('chatsearch wiring — ToolBody + ToolCard', () => {
  it('renders the find card (not the plain shell view) for a finished find call, and the collapsed header reads the chatsearch label', async () => {
    (window as any).claude.chatsearch.resolve.mockResolvedValue({ ok: true, results: [okResult(), okResult({ id: 'b', title: 'Native runtime parity program' }), okResult({ id: 'c', title: 'Row with no known date' })] });
    render(<ChatProvider><ToolCard tool={finishedBash(FIND_CMD, FIND_OUT)} sessionId="s1" /></ChatProvider>);
    // The header shows the chatsearch text, never the raw "Running node" label, expanded or not.
    expect(screen.getByText(COPY.headerFind(3))).toBeTruthy();
    expect(screen.queryByText(/Running node/)).toBeNull();
    // Chatsearch cards now start COLLAPSED like every other tool card (Task 4)
    // — open it before looking for body content.
    expect(screen.queryByTestId('tool-card-body')).toBeNull();
    openCard();
    // Body: the find card's own content — Preview/Resume buttons — is what
    // actually proves ToolBody picked the card over ShellView.
    await screen.findByText('Permission ask timeout');
    expect(screen.getAllByRole('button', { name: COPY.preview })).toHaveLength(3);
  });

  it('renders the show card for a finished show call', async () => {
    (window as any).claude.chatsearch.resolve.mockResolvedValue({ ok: true, results: [okResult({ id: '773634bb-621e-4d84-8d51-903093478ee8', title: 'Chat Search Workstream Status' })] });
    render(<ChatProvider><ToolCard tool={finishedBash(SHOW_CMD, SHOW_OUT)} sessionId="s1" /></ChatProvider>);
    expect(screen.getByText(COPY.headerShow)).toBeTruthy();
    openCard();
    expect(await screen.findByRole('heading', { name: 'Chat Search Workstream Status' })).toBeTruthy();
    expect(screen.getByRole('button', { name: COPY.preview })).toBeTruthy();
  });

  // A chatsearch card starts closed like any other tool card; the plain Bash control guards that.
  it('starts a chatsearch card collapsed, same as an ordinary Bash call — and it still opens on click', () => {
    // Never resolves — this test only cares about the SYNCHRONOUS initial
    // expanded state, decided by ToolCard the same way for every tool now
    // (getInitialExpanded alone, no chatsearch special case).
    (window as any).claude.chatsearch.resolve.mockImplementation(() => new Promise(() => {}));
    render(<ChatProvider><ToolCard tool={finishedBash(FIND_CMD, FIND_OUT)} sessionId="s1" /></ChatProvider>);
    // Negative: the chatsearch card's body is NOT mounted with no click.
    expect(screen.queryByTestId('tool-card-body')).toBeNull();
    // Positive: it still opens like any other card — this isn't a broken chevron.
    openCard();
    expect(screen.getByTestId('tool-card-body')).toBeTruthy();

    cleanup();

    // Control, same test: an ordinary Bash call starts collapsed too — proves
    // the assertion above is chatsearch behaving like everything else, not a
    // symptom of ToolCard never expanding anything.
    render(<ChatProvider><ToolCard tool={finishedBash(ORDINARY_CMD, 'file1\nfile2')} sessionId="s2" /></ChatProvider>);
    expect(screen.queryByTestId('tool-card-body')).toBeNull();
  });

  it('renders the plain shell view with its normal header for an ordinary Bash call', () => {
    render(<ChatProvider><ToolCard tool={finishedBash(ORDINARY_CMD, 'file1\nfile2')} sessionId="s1" /></ChatProvider>);
    expect(screen.getByText(commandTitle(ORDINARY_CMD)!)).toBeTruthy();
    openCard();
    // Positive: the plain shell view's own content — the full command.
    expect(shownCommand()).toContain(ORDINARY_CMD);
    // Negative control: chatsearch-only content must be absent here.
    expect(screen.queryByRole('button', { name: COPY.preview })).toBeNull();
  });

  it('falls back to the plain shell view when the resolve backend answers not-implemented-on-mobile (Android)', async () => {
    (window as any).claude.chatsearch.resolve.mockResolvedValue({ ok: false, error: 'not-implemented-on-mobile' });
    render(<ChatProvider><ToolCard tool={finishedBash(FIND_CMD, FIND_OUT)} sessionId="s1" /></ChatProvider>);
    openCard();
    // Before the resolve settles the card is up with the "searched for" line. The raw command shows in
    // both states, so only that line disappearing proves ToolBody swapped to the shell view.
    expect(screen.getByText(COPY.searchedFor('sync'))).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(COPY.searchedFor('sync'))).toBeNull());
    // Positive: the plain shell view is now the WHOLE body — same raw command,
    // just promoted out from behind the disclosure.
    expect(shownCommand()).toContain(FIND_CMD);
    // Negative control, same test: the card's own actions must be gone.
    expect(screen.queryByRole('button', { name: COPY.preview })).toBeNull();
  });
});
