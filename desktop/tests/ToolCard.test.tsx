// @vitest-environment jsdom
// The tool card as a person meets it in the chat: a tool runs and finishes, asks
// permission (Yes / No / Always allow), asks a question (incl. "Other"), is answered on
// another device, hires a sub-agent, or stops for a safety check. Every scenario mounts
// the real card through one `mount` helper and drives it by role / label / test id.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import ToolCard, { friendlyToolDisplay } from '../src/renderer/components/ToolCard';
import PromptCard from '../src/renderer/components/PromptCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { CardKeysLiveContext } from '../src/renderer/state/card-keys-context';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { Dialog } from '../src/renderer/components/ui/Dialog';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import { floorAskNote, fullAutoStopCopy } from '../src/renderer/components/permissions/deny-list-copy';
import { bashNoGrantNote } from '../src/shared/bash-grant-shapes';
import { COPY, type ResolvedConversation } from '../src/shared/chatsearch-refs';
import type { ToolCallState, ShellRunView, SubagentSegment } from '../src/shared/types';
import type { InteractivePrompt } from '../src/renderer/state/chat-types';

// ---- one shared mount -------------------------------------------------------------
// WHY one fake `window.claude` with every surface the card can reach: the card calls the
// session socket (answers), the remote broadcast (other devices), the shell killer, the
// chat-search lookup and the tag list; tests pick which of them to make fail.
let respond: ReturnType<typeof vi.fn>;
let broadcast: ReturnType<typeof vi.fn>;
let killShell: ReturnType<typeof vi.fn>;
let resolveChats: ReturnType<typeof vi.fn>;

beforeEach(() => {
  respond = vi.fn().mockResolvedValue(true);
  broadcast = vi.fn();
  killShell = vi.fn(async () => ({ ok: true }));
  resolveChats = vi.fn();
  (window as any).claude = {
    session: { respondToPermission: respond },
    remote: { broadcastAction: broadcast },
    native: { killShell },
    chatsearch: { resolve: resolveChats },
    tags: { list: vi.fn().mockResolvedValue([]) },
    on: {},
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

// keysLive: undefined = the default (keys live); false = a chat that is not on screen.
const ui = (tool: ToolCallState, keysLive?: boolean) => (
  <ChatProvider>
    {keysLive === undefined
      ? <ToolCard tool={tool} sessionId="s1" />
      : <CardKeysLiveContext.Provider value={keysLive}><ToolCard tool={tool} sessionId="s1" /></CardKeysLiveContext.Provider>}
  </ChatProvider>
);
const mount = (tool: ToolCallState, keysLive?: boolean) => render(ui(tool, keysLive));
// Fixtures are partial on purpose (the real objects carry more); one cast keeps them short.
const T = (o: Record<string, unknown>) => o as unknown as ToolCallState;

const ask = (over: Record<string, unknown> = {}) => T({
  id: 'tool-1', toolUseId: 'tool-1', status: 'awaiting-approval', requestId: 'native-abc123', ...over,
});
const bashAsk = (command: string, over: Record<string, unknown> = {}) =>
  ask({ toolName: 'Bash', input: { command }, denyListed: false, ...over });
const writeAsk = (over: Record<string, unknown> = {}) =>
  ask({ toolName: 'Write', input: { file_path: '/tmp/x.txt', content: 'hi' }, ...over });

const btn = (name: string | RegExp) => screen.getByRole('button', { name });
const maybeBtn = (name: string | RegExp) => screen.queryByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(btn(name));
const lastDecision = (i = 0) => respond.mock.calls[i][1];
const expandCard = () => fireEvent.click(screen.getByTestId('tool-card-chevron').closest('button')!);
const pressEnter = () => fireEvent.keyDown(document.body, { key: 'Enter' });
const expiredWasBroadcast = () => broadcast.mock.calls.some(([a]) => a?.type === 'PERMISSION_EXPIRED');

// ---- a tool runs and finishes -----------------------------------------------------
describe('a tool runs and finishes', () => {
  it('a tool still being composed shows its progress, then its real arguments once the call arrives', () => {
    const preparing = T({ toolUseId: 'c1', toolName: 'Write', input: {}, status: 'running', preparing: true, preparingChars: 1240 });
    const view = mount(preparing);
    // The count is thousands-separated and the tool name stays so you can tell what is being composed.
    expect(friendlyToolDisplay(preparing).detail).toContain('1,240');
    expect(friendlyToolDisplay(preparing).label).toContain('Write');
    expect(friendlyToolDisplay({ ...preparing, preparingChars: 0 } as ToolCallState).detail).not.toMatch(/NaN|undefined/);
    expandCard();
    expect(screen.getByTestId('tool-card-body')).toHaveTextContent('1,240');
    expect(screen.getByTestId('tool-card-body')).not.toHaveTextContent('hello');

    // The real tool-use overwrites the entry wholesale, dropping the flag: an ordinary running card.
    view.rerender(ui(T({ toolUseId: 'c1', toolName: 'Write', status: 'running', input: { file_path: '/tmp/a.ts', content: 'hello' } })));
    expect(screen.getByTestId('tool-card-body')).toHaveTextContent('hello');
    expect(screen.getByTestId('tool-card-body')).not.toHaveTextContent('1,240');
  });

  it('a refused admin-password request is explained inside the opened card only, never on a plain failed sudo', () => {
    const refused = T({
      toolUseId: 'tool-r', toolName: 'Bash', input: { command: 'sudo whoami' }, status: 'failed',
      error: "sudo: no password was provided\n[YouCoded] The admin password request was refused because it could not be verified as coming from the system's sudo (reason: parent-not-sudo).",
    });
    const view = mount(refused);
    expect(screen.queryByTestId('admin-refused-note')).toBeNull(); // folded like any failed command
    expandCard();
    expect(screen.getByTestId('admin-refused-note')).toBeInTheDocument();

    view.rerender(ui(T({ ...refused, error: 'sudo: a password is required' })));
    expect(screen.queryByTestId('admin-refused-note')).toBeNull();
  });

  it('a card answered on another device says so while the tool runs, and drops it once the result lands', () => {
    const running = T({ toolUseId: 't1', toolName: 'Bash', input: { command: 'ls' }, status: 'running', answeredElsewhere: true });
    const view = mount(running);
    expect(screen.getByTestId('tool-card-answered-elsewhere')).toBeInTheDocument();

    view.rerender(ui(T({ ...running, status: 'complete', response: 'ok' })));
    expect(screen.queryByTestId('tool-card-answered-elsewhere')).toBeNull();

    view.rerender(ui(T({ ...running, answeredElsewhere: undefined })));
    expect(screen.queryByTestId('tool-card-answered-elsewhere')).toBeNull(); // an ordinary running card
  });

  describe('a command running in the background', () => {
    const now = Date.now();
    const running: ShellRunView = { toolUseId: 'toolu_1', shellId: 'sh-4f2a', status: 'running', startedAt: now - 134_000, tail: 'VITE ready', logPath: '/tmp/l.txt' };
    const bg = (run?: ShellRunView) => T({
      id: 'x', toolUseId: 'toolu_1', toolName: 'Bash', status: 'complete',
      input: { command: 'npm run dev:renderer', description: 'Start the dev server', run_in_background: true },
      response: 'Started in the background (shell id sh-4f2a).', shellRun: run,
    });
    const open = (run?: ShellRunView) => { const v = mount(bg(run)); expandCard(); return v.container; };

    it('shows live output and a ticking elapsed time, and Stop stops that very shell', async () => {
      const container = open(running);
      expect(container.textContent).toMatch(/2m 1\ds/);
      expect(container.textContent).toContain('VITE ready');
      expect(container.textContent).toContain('/tmp/l.txt');
      // The header says it is still going, unlike the same command with no run record.
      expect(friendlyToolDisplay(bg(running)).label).not.toBe(friendlyToolDisplay(bg(undefined)).label);
      click('Stop');
      expect(killShell).toHaveBeenCalledWith('s1', 'sh-4f2a');
    });

    it('a Stop the computer refuses gives the button back', async () => {
      killShell.mockResolvedValue({ ok: false, reason: 'not-running' });
      open(running);
      click('Stop');
      await waitFor(() => expect(btn('Stop')).toBeEnabled());
    });

    it('a finished run shows its own exit code and duration; stopped and detached runs read differently', () => {
      const ok = open({ ...running, status: 'exited', exitCode: 0, endedAt: running.startedAt + 702_000 });
      expect(ok.textContent).toMatch(/\b0\b.*11m 42s/);
      cleanup();
      const bad = open({ ...running, status: 'exited', exitCode: 1, endedAt: running.startedAt + 192_000 });
      expect(bad.textContent).toMatch(/\b1\b.*3m 12s/);
      expect(bad.textContent).not.toMatch(/11m 42s/);
      cleanup();
      const stopped = open({ ...running, status: 'stopped', stopReason: 'conversation-closed', endedAt: running.startedAt + 2_400_000 }).textContent;
      expect(stopped).toContain('40m');
      cleanup();
      const detached = open({ ...running, detached: true }).textContent;
      expect(detached).not.toBe(stopped);
      expect(detached).not.toContain('40m');
    });

    it('a record rebuilt after the app quit shows no "0s" duration and no empty log path', () => {
      const text = open({ toolUseId: 'toolu_1', shellId: 'sh-4f2a', status: 'stopped', stopReason: 'app-quit', detached: false, startedAt: 0, tail: '', logPath: '' }).textContent!;
      expect(text).not.toMatch(/\b0s\b/);
      expect(text).not.toMatch(/log:/i);
    });
  });

  describe('a chat-search call', () => {
    // Byte-for-byte what chatsearch.js prints, so the real parser recognises it.
    const script = '/home/x/.claude/plugins/marketplaces/youcoded/plugins/youcoded-chatsearch/skills/chatsearch/scripts/chatsearch.js';
    const FIND_CMD = `node "${script}" '{"cmd":"find","query":"sync"}'`;
    const FIND_OUT = [
      'a3f2   2026-07-26  youcoded      ✓   Permission ask timeout         #perm #ui',
      '9c14   2026-07-22  youcoded-dev  ?†  Native runtime parity program  #native',
      '1b07f  ----------  my project    ○   Row with no known date',
    ].join('\n');
    const SHOW_CMD = `node "${script}" '{"cmd":"show","id":"7736"}'`;
    const SHOW_OUT = [
      '773634bb-621e-4d84-8d51-903093478ee8  Chat Search Workstream Status',
      'project:    youcoded-dev  (/home/destin/youcoded-dev)',
      'provider:   claude',
      'created:    2026-08-06T04:53:34.394Z',
    ].join('\n');
    const finished = (command: string, response: string) =>
      T({ toolUseId: 't1', toolName: 'Bash', input: { command }, status: 'complete', response });
    const ok = (over: Partial<Extract<ResolvedConversation, { status: 'ok' }>> = {}): ResolvedConversation => ({
      status: 'ok', id: 'a3f2aaaa-0000-4000-8000-000000000000', provider: 'claude', title: 'Permission ask timeout',
      projectName: 'youcoded', originalPath: '/p/youcoded', lastActive: '2026-07-26T03:14:09.000Z', createdAt: '2026-07-25T18:02:11.000Z',
      tags: [], complete: true, tombstone: false, projectSlug: '-p-youcoded', projectPath: '/p/youcoded', missingProject: false, notSyncedYet: false, ...over,
    });

    it('opens as the search-results card with a find or show header; an ordinary command stays a plain shell view', async () => {
      resolveChats.mockResolvedValue({ ok: true, results: [ok(), ok({ id: 'b', title: 'Native runtime parity program' }), ok({ id: 'c', title: 'Row with no known date' })] });
      const find = mount(finished(FIND_CMD, FIND_OUT));
      expect(screen.getByText(COPY.headerFind(3))).toBeInTheDocument();
      expect(screen.queryByText(/Running node/)).toBeNull();
      // Closed by default like every tool card — and it still opens on a click.
      expect(screen.queryByTestId('tool-card-body')).toBeNull();
      expandCard();
      await screen.findByText('Permission ask timeout');
      expect(screen.getAllByRole('button', { name: COPY.preview })).toHaveLength(3);
      find.unmount();

      resolveChats.mockResolvedValue({ ok: true, results: [ok({ id: '773634bb-621e-4d84-8d51-903093478ee8', title: 'Chat Search Workstream Status' })] });
      const show = mount(finished(SHOW_CMD, SHOW_OUT));
      expect(screen.getByText(COPY.headerShow)).toBeInTheDocument();
      expandCard();
      expect(await screen.findByRole('heading', { name: 'Chat Search Workstream Status' })).toBeInTheDocument();
      show.unmount();

      mount(finished('ls -la', 'file1\nfile2'));
      expect(screen.queryByTestId('tool-card-body')).toBeNull();
      expandCard();
      expect(screen.getByText('ls -la')).toBeInTheDocument();
      expect(maybeBtn(COPY.preview)).toBeNull();
    });

    it('falls back to the plain shell view when the phone-side lookup is not available (Android)', async () => {
      resolveChats.mockResolvedValue({ ok: false, error: 'not-implemented-on-mobile' });
      mount(finished(FIND_CMD, FIND_OUT));
      expandCard();
      // The line naming what was searched is the card view; its disappearing proves the swap.
      expect(screen.getByText(COPY.searchedFor('sync'))).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByText(COPY.searchedFor('sync'))).toBeNull());
      expect(screen.getByText(FIND_CMD)).toBeInTheDocument();
      expect(maybeBtn(COPY.preview)).toBeNull();
    });
  });
});

// ---- a tool asks permission -------------------------------------------------------
describe('a tool asks permission', () => {
  it('Yes allows once, No denies, and a native ask offers Always allow (a CC ask sends its own suggestion, no width)', async () => {
    mount(writeAsk());
    click('Yes');
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond).toHaveBeenLastCalledWith('native-abc123', { decision: { behavior: 'allow' } });
    cleanup();

    mount(writeAsk());
    click('No');
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    expect(lastDecision(1)).toEqual({ decision: { behavior: 'deny' } });
    cleanup();

    // A Claude Code ask: Always allow answers at once with the suggestion Claude Code sent.
    mount(T({ toolUseId: 't', toolName: 'Bash', input: { command: 'npm run build' }, status: 'awaiting-approval', requestId: 'hook-1', permissionSuggestions: ['Bash(npm run build:*)'] }));
    click('Always allow');
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(3));
    expect(lastDecision(2)).not.toHaveProperty('grantScope');
    expect(lastDecision(2).updatedPermissions).toEqual(['Bash(npm run build:*)']);
  });

  it('a stray Enter never answers a card the person is not looking at, and never saves an Always rule', async () => {
    // The command from the reported screenshot — two grant widths, so Always allow goes through the confirm.
    const longBash = bashAsk('python3 scripts/ui-review/review-cards.py serve docs/x.json --no-build --port 4791 --timeout 180');

    // WHY: every open session's chat stays mounted; Enter used to answer cards in hidden chats (bug 2026-09-14).
    const hidden = mount(longBash, false);
    pressEnter();
    expect(screen.queryByRole('radio')).toBeNull(); // no confirm opened
    hidden.unmount();
    mount(writeAsk(), false);
    pressEnter();
    await new Promise((r) => queueMicrotask(() => r(undefined))); // let a wrongly-fired async answer land
    expect(respond).not.toHaveBeenCalled();
    cleanup();

    // An Enter the composer already sent as a message is not an answer.
    const composer = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };
    window.addEventListener('keydown', composer);
    try { mount(writeAsk(), true); pressEnter(); } finally { window.removeEventListener('keydown', composer); }
    expect(respond).not.toHaveBeenCalled();
    cleanup();

    // WHY: Enter inside a popup answered the card behind it (approved in chat 2026-10-12).
    render(
      <EscCloseProvider>
        <ChatProvider><CardKeysLiveContext.Provider value><ToolCard sessionId="s1" tool={writeAsk()} /></CardKeysLiveContext.Provider></ChatProvider>
        <Dialog open onClose={() => {}} title="Session details" noScreen="test"><p>a popup</p></Dialog>
      </EscCloseProvider>,
    );
    pressEnter();
    await new Promise((r) => setTimeout(r, 0));
    expect(respond).not.toHaveBeenCalled();
    cleanup();

    // The card on screen: an unhandled Enter is a one-time Yes, never Always allow.
    mount(writeAsk(), true);
    pressEnter();
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(lastDecision()).toEqual({ decision: { behavior: 'allow' } });
    expect(lastDecision()).not.toHaveProperty('updatedPermissions');
    cleanup();

    // Always allow stays deliberate: one arrow press, then Enter, reaches the confirm — and still sends nothing.
    mount(longBash, true);
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    pressEnter();
    expect(screen.getAllByRole('radio').length).toBeGreaterThan(0);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('a Claude Code prompt card answers Enter only in the chat on screen', () => {
    const prompt = { promptId: 'p1', title: 'Pick one', description: '', buttons: [{ label: 'First', input: '1' }, { label: 'Second', input: '2' }] } as InteractivePrompt;
    const onSelect = vi.fn();
    const hidden = render(<CardKeysLiveContext.Provider value={false}><PromptCard prompt={prompt} sessionId="s1" onSelect={onSelect} /></CardKeysLiveContext.Provider>);
    pressEnter();
    fireEvent.keyDown(document.body, { key: '2' });
    expect(onSelect).not.toHaveBeenCalled();
    hidden.unmount();
    render(<CardKeysLiveContext.Provider value><PromptCard prompt={prompt} sessionId="s1" onSelect={onSelect} /></CardKeysLiveContext.Provider>);
    pressEnter();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('an answer that gets no reply keeps the card answerable; a request the host says is closed expires', async () => {
    // WHY: a rejected answer (remote 30s timeout) may have reached the session — it used to mark the tool "expired" on every screen.
    respond.mockRejectedValue(new Error('Request permission:respond timed out'));
    mount(bashAsk('ls'));
    click('Yes');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(expiredWasBroadcast()).toBe(false);
    await waitFor(() => expect(btn('Yes')).toBeEnabled());
    cleanup();

    respond.mockReset().mockResolvedValue(false);
    mount(bashAsk('ls'));
    click('Yes');
    await waitFor(() => expect(expiredWasBroadcast()).toBe(true));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  describe('Always allow width on a native Bash ask', () => {
    const openConfirm = () => click('Always allow');
    const commit = () => click('Always allow');

    it('asks which width, defaults to the narrow one, and sends only a selector for the chosen width', async () => {
      mount(bashAsk('npm run build'));
      openConfirm();
      expect(screen.getAllByRole('radio')).toHaveLength(2);
      commit();
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
      expect(lastDecision()).toMatchObject({ grantScope: 'exact', updatedPermissions: ['native:always-allow'] });
      cleanup();

      mount(bashAsk('npm run build'));
      openConfirm();
      fireEvent.click(screen.getByText('Any npm run command'));
      commit();
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
      expect(lastDecision(1)).toMatchObject({ grantScope: 'wide' });
    });

    it('a push offers a single named grant with no chooser, naming the branch, and sends no pattern', async () => {
      mount(bashAsk('git push origin feat/x', { denyListed: true }));
      openConfirm();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.getAllByText(/feat\/x/).length).toBeGreaterThan(0);
      expect(screen.queryByText(/exact command/)).toBeNull(); // would be false for a branch grant
      commit();
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
      expect(lastDecision()).toMatchObject({ grantScope: 'wide' });
      expect(JSON.stringify(lastDecision())).not.toContain('git push*');
    });

    it('a command that cannot be widened keeps the button; a bare `git push` offers none, and Yes/No still work', () => {
      mount(bashAsk('rm -rf build', { denyListed: true }));
      expect(maybeBtn('Always allow')).toBeInTheDocument();
      cleanup();
      mount(bashAsk('git push', { denyListed: true }));
      expect(maybeBtn('Always allow')).toBeNull();
      expect(btn('Yes')).toBeInTheDocument();
      expect(btn('No')).toBeInTheDocument();
    });

    it('a deny-list consequence appears only for deny-listed commands; a native non-Bash ask is untouched', () => {
      mount(bashAsk('npm run build'));
      openConfirm();
      const plain = screen.getByRole('radiogroup').parentElement!.textContent!;
      cleanup();
      mount(bashAsk('npm run build', { denyListed: true }));
      openConfirm();
      expect(screen.getByRole('radiogroup').parentElement!.textContent!.length).toBeGreaterThan(plain.length);
      cleanup();
      mount(T({ toolUseId: 't', toolName: 'Write', input: { file_path: 'src/a.ts', content: 'x' }, status: 'awaiting-approval', requestId: 'native-1', denyListed: false }));
      expect(maybeBtn('Always allow')).toBeInTheDocument();
      expect(screen.queryByRole('radio')).toBeNull();
    });
  });

  describe('Always allow on a deny-listed command', () => {
    const cmd = 'git worktree remove ../wt-grep && git branch -D fix/grep';

    it('opens a confirm that echoes the exact command and sends nothing; allow-once remembers nothing; confirming sends the always marker', async () => {
      mount(bashAsk(cmd, { denyListed: true }));
      click('Always allow');
      expect(respond).not.toHaveBeenCalled();
      expect(screen.getByText(cmd)).toBeInTheDocument(); // the rule stores input.command verbatim
      click('Nevermind, allow once');
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
      // WHY: no updatedPermissions at all — that array is what the broker reads as "always".
      expect(lastDecision()).toEqual({ decision: { behavior: 'allow' } });
      cleanup();

      mount(bashAsk(cmd, { denyListed: true }));
      click('Always allow');
      click('Always allow');
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
      expect(lastDecision(1).decision).toEqual({ behavior: 'allow' });
      expect(lastDecision(1).updatedPermissions).toEqual(['native:always-allow']);
    });
  });

  describe('Always allow is withheld when a rule could never fire', () => {
    it('an outside-the-folder ask and a budget gate offer Yes/No only; an in-project ask keeps the button', () => {
      mount(writeAsk({ input: { file_path: '/somewhere/else/notes.md' }, external: true }));
      expect(maybeBtn(/always/i)).toBeNull();
      expect(btn(/^yes$/i)).toBeInTheDocument();
      expect(btn(/^no$/i)).toBeInTheDocument();
      cleanup();
      mount(ask({ toolName: 'max_steps', input: { steps: 25 }, permissionMode: 'ask' }));
      expect(maybeBtn(/always/i)).toBeNull();
      expect(btn(/^yes$/i)).toBeInTheDocument();
      cleanup();
      mount(writeAsk({ input: { file_path: '/somewhere/else/notes.md' } }));
      expect(maybeBtn(/always/i)).toBeInTheDocument();
    });
  });

  describe('a website ask', () => {
    const fetchAsk = (over: Record<string, unknown> = {}) => ask({
      toolName: 'WebFetch', input: { url: 'https://www.Example.com/docs/page' }, requestId: 'native-web1', permissionMode: 'ask', ...over,
    });

    it('names the site, answers like every other native card, and Always allow sends a selector only', async () => {
      mount(fetchAsk());
      const named = screen.getAllByText(/example\.com/).length;
      expect(named).toBeGreaterThan(0);
      click('Yes');
      await waitFor(() => expect(respond).toHaveBeenCalledWith('native-web1', { decision: { behavior: 'allow' } }));
      cleanup();

      mount(fetchAsk());
      click('Always allow');
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
      expect(lastDecision(1).decision).toEqual({ behavior: 'allow' });
      // The app, not the card, builds the site rule.
      expect(JSON.stringify(lastDecision(1))).not.toContain('example.com');
      cleanup();

      // A Claude Code ask and another tool carry no site wording: fewer places name the site.
      mount(fetchAsk({ requestId: 'cc-123', permissionSuggestions: ['x'] }));
      expect(screen.queryAllByText(/example\.com/).length).toBeLessThan(named);
      cleanup();
      mount(fetchAsk({ toolName: 'Bash', input: { command: 'ls' } }));
      expect(screen.queryAllByText(/example\.com/)).toHaveLength(0);
    });
  });

  describe('Full Auto stops for a safety check', () => {
    const stop = (over: Record<string, unknown> = {}) =>
      bashAsk('git push origin master', { denyListed: true, permissionMode: 'full-auto', ...over });

    it('a deny-listed command shows Run it / Deny / Always allow instead of Yes / No; the buttons send the same decisions', async () => {
      mount(stop());
      expect(btn('Run it')).toBeInTheDocument();
      expect(btn('Deny')).toBeInTheDocument();
      expect(btn('Always allow')).toBeInTheDocument();
      expect(maybeBtn(/^yes$/i)).toBeNull();
      const copy = fullAutoStopCopy('git push origin master');
      expect(screen.getByText(copy.header)).toBeInTheDocument();
      expect(screen.getByText(copy.subline)).toBeInTheDocument();
      click('Run it');
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
      expect(lastDecision()).toEqual({ decision: { behavior: 'allow' } });
      cleanup();

      mount(stop());
      click('Deny');
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
      expect(lastDecision(1)).toEqual({ decision: { behavior: 'deny' } });
      cleanup();

      // Always allow opens the shared confirm: command echoed, the grant named, nothing sent yet.
      mount(stop());
      click('Always allow');
      expect(respond).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/Always allow pushing to master/)).toBeInTheDocument();
      expect(screen.getByText('git push origin master')).toBeInTheDocument();
      cleanup();

      // A command the deny-list cannot classify degrades to the generic header.
      mount(stop({ input: {} }));
      expect(screen.getByText(fullAutoStopCopy(undefined).header)).toBeInTheDocument();
    });

    it('Ask mode, or no mode at all (Claude Code asks, old phones), keeps the ordinary Yes / No row', () => {
      mount(stop({ permissionMode: 'ask' }));
      expect(btn(/^yes$/i)).toBeInTheDocument();
      expect(btn('Always allow')).toBeInTheDocument();
      expect(maybeBtn('Run it')).toBeNull();
      cleanup();
      mount(stop({ permissionMode: undefined }));
      expect(btn(/^yes$/i)).toBeInTheDocument();
      expect(maybeBtn('Run it')).toBeNull();
    });

    it('an outside-folder edit asks again before granting every outside folder for the session', async () => {
      mount(stop({ toolName: 'Edit', input: { file_path: '/tmp/other/code.ts' }, denyListed: false, external: true }));
      expect(btn('Approve')).toBeInTheDocument();
      expect(btn('Deny')).toBeInTheDocument();
      click('Allow for this session');
      expect(respond).not.toHaveBeenCalled();
      click('Back');
      expect(respond).not.toHaveBeenCalled();
      click('Allow for this session');
      click('Confirm and edit');
      await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
      expect(lastDecision()).toEqual({ decision: { behavior: 'allow' }, allowExternalEditsForSession: true });
    });

    it("a specialist's stop names the specialist and never offers the outside-edit grant", () => {
      const specialist = { childId: 'child-1', agentType: 'worker', title: 'Wanda' };
      mount(stop({ specialist }));
      expect(screen.getAllByText(/Wanda/).length).toBeGreaterThan(0);
      expect(btn('Deny')).toBeInTheDocument();
      expect(maybeBtn('Allow for this session')).toBeNull();
      cleanup();
      mount(stop({ toolName: 'doom_loop', input: { repeated: 'Edit' }, denyListed: false, specialist }));
      expect(screen.getAllByText(/Wanda/).length).toBeGreaterThan(0);
      expect(btn('Deny')).toBeInTheDocument();
    });

    it('passwordless admin commands offer three scopes, open on the narrowest, and send only the chosen one after confirming', async () => {
      for (const [scope, label] of [['command', 'Only this exact command'], ['full-auto', 'Always allow in Full Auto'], ['session', 'Allow all for this session']] as const) {
        mount(stop({ input: { command: 'sudo true' }, floorStop: 'admin' }));
        click('Always allow');
        expect(screen.getByRole('radio', { name: 'Only this exact command' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(screen.getByRole('radio', { name: label }));
        expect(respond).not.toHaveBeenCalled();
        click('Always allow');
        await waitFor(() => expect(respond).toHaveBeenCalledWith('native-abc123', { decision: { behavior: 'allow' }, adminApprovalScope: scope }));
        respond.mockClear();
        cleanup();
      }
      // The same choices are offered in every mode, and opening the confirm approves nothing.
      for (const [permissionMode, floorStop] of [['ask', 'admin'], ['auto-edit', 'admin'], ['full-auto', 'admin'], ['full-auto', undefined]] as const) {
        mount(stop({ input: { command: 'sudo systemctl restart example' }, floorStop, permissionMode }));
        click('Always allow');
        expect(respond).not.toHaveBeenCalled();
        expect(screen.getAllByRole('radio')).toHaveLength(3);
        expect(maybeBtn('Back')).toBeNull();
        expect(btn('Nevermind, allow once')).toBeInTheDocument();
        cleanup();
      }
    });

    it('a floor that no saved grant can skip offers no Always allow, in Full Auto and in Ask mode, and explains itself in Ask mode', () => {
      const floors = [
        ['removal', 'rm -rf ~'], ['removal-if-empty', 'rm -rf "$BUILD_DIR"/'], ['removal-unknown', 'rm -rf $(pwd)'],
        ['secret-path', 'cat ~/.ssh/id_rsa'], ['secret-maybe', 'cat .env*'],
      ] as const;
      const notes = new Set<string>();
      for (const [floorStop, command] of floors) {
        mount(stop({ input: { command }, floorStop, permissionMode: 'ask' }));
        expect(screen.getByText(floorAskNote(floorStop))).toBeInTheDocument();
        expect(maybeBtn(/always/i)).toBeNull();
        notes.add(floorAskNote(floorStop));
        cleanup();
        mount(stop({ input: { command }, floorStop }));
        expect(btn('Run it')).toBeInTheDocument();
        expect(btn('Deny')).toBeInTheDocument();
        expect(maybeBtn('Always allow')).toBeNull();
        const copy = fullAutoStopCopy(command, floorStop);
        expect(screen.getByText(copy.header)).toBeInTheDocument();
        expect(screen.getByText(copy.subline)).toBeInTheDocument();
        cleanup();
      }
      expect(notes.size).toBe(floors.length); // each floor says its own reason
      // A "could" floor reads as a possibility, not as the definite secret-file stop.
      expect(fullAutoStopCopy('cat .env*', 'secret-maybe').header).not.toBe(fullAutoStopCopy('cat .env', 'secret-path').header);
      // A command the deny-list can name keeps the deny-list wording even under a secret-path floor.
      mount(stop({ input: { command: 'rm ~/.ssh/old_key' }, floorStop: 'secret-path' }));
      expect(screen.getByText(fullAutoStopCopy('rm ~/.ssh/old_key').header)).toBeInTheDocument();
    });

    it('an ordinary ask shows no floor line, and a floor line replaces the no-grant shape note', () => {
      mount(bashAsk('npm test', { permissionMode: 'ask' }));
      for (const f of ['removal', 'removal-if-empty', 'removal-unknown', 'secret-path', 'secret-maybe'] as const) {
        expect(screen.queryByText(floorAskNote(f))).toBeNull();
      }
      cleanup();
      const shapeNote = bashNoGrantNote('git push');
      expect(shapeNote).toBeTruthy(); // sanity: this command really has a shape note
      mount(bashAsk('git push', { permissionMode: 'ask' }));
      expect(screen.getByText(shapeNote!)).toBeInTheDocument();
      cleanup();
      mount(bashAsk('git push', { floorStop: 'secret-path', permissionMode: 'ask' }));
      expect(screen.queryByText(shapeNote!)).toBeNull();
      expect(screen.getByText(floorAskNote('secret-path'))).toBeInTheDocument();
    });
  });
});

// ---- a question card --------------------------------------------------------------
describe('a question card', () => {
  const q = (header: string, options: string[], over: Record<string, unknown> = {}) =>
    ({ question: 'Which color?', header, multiSelect: false, options: options.map((label) => ({ label })), ...over });
  const question = (over: Record<string, unknown> = {}, qs: unknown[] = [q('Color', ['Blue', 'Red'])]) =>
    T({ toolUseId: 'tool-q', toolName: 'AskUserQuestion', input: { questions: qs }, status: 'awaiting-approval', requestId: 'native-q1', ...over });
  const submit = () => screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement;
  const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
  const pick = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
  const sent = (i = 0) => respond.mock.calls[i][1].decision.updatedInput;

  it('"Other" needs typed text before Submit enables, and its text is sent in place of a label', async () => {
    mount(question());
    pick(/^Other/);
    expect(submit().disabled).toBe(true);
    fireEvent.change(box(), { target: { value: 'teal, please' } });
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(sent().answers['Which color?']).toBe('teal, please');
    expect(sent().notes).toBeUndefined();
  });

  it('a listed option sends its label, with any typed text as a note in both wire shapes, and no notes when the box is empty', async () => {
    mount(question({ requestId: 'cc-question-1' }));
    pick(/^Blue/);
    fireEvent.change(box(), { target: { value: 'lighter shade' } });
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    // Claude Code's unique-wording payload stays exactly legacy-shaped (no orderedAnswers).
    expect(respond.mock.calls[0][0]).toBe('cc-question-1');
    expect(sent()).toEqual({
      questions: [q('Color', ['Blue', 'Red'])], answers: { 'Which color?': 'Blue' },
      notes: { 'Which color?': 'lighter shade' }, annotations: { 'Which color?': { notes: 'lighter shade' } },
    });
    cleanup();

    mount(question());
    pick(/^Blue/);
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    expect(sent(1).answers['Which color?']).toBe('Blue');
    expect('notes' in sent(1)).toBe(false);
    expect('annotations' in sent(1)).toBe(false);
  });

  it('multi-select joins "Other" text to the listed labels; Ctrl+Enter in the box submits', async () => {
    mount(question({}, [q('Color', ['Blue', 'Red'], { multiSelect: true })]));
    pick(/^Blue/);
    pick(/^Other/);
    fireEvent.change(box(), { target: { value: 'green' } });
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(sent().answers['Which color?']).toBe('Blue, green');
    cleanup();

    mount(question());
    pick(/^Blue/);
    fireEvent.change(box(), { target: { value: 'note' } });
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
  });

  it('two questions worded alike stay independent through keyboard, notes and submit; a new request resets the card', async () => {
    const qs = [q('Walls', ['Blue', 'Red']), q('Trim', ['Green', 'Yellow'])];
    const tool = question({}, qs);
    const view = mount(tool);
    const boxes = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
    pick(/^Blue/);
    fireEvent.change(boxes[0], { target: { value: 'lighter shade' } });
    // Keyboard navigation crosses the repeated text into the second question.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { cb(0); return 0; });
    try { fireEvent.click(screen.getAllByRole('button', { name: /^Other/ })[1]); } finally { frame.mockRestore(); }
    fireEvent.change(boxes[1], { target: { value: 'teal trim' } });
    expect(boxes[0].value).toBe('lighter shade');
    expect(boxes[1].value).toBe('teal trim');
    expect(document.activeElement).toBe(boxes[1]); // picking Other puts the cursor in its box
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(sent().orderedAnswers).toEqual([{ answer: 'Blue', note: 'lighter shade' }, { answer: 'teal trim' }]);
    cleanup();

    // WHY: the same card receiving a new pending request must not carry the old answers over.
    const again = mount(question({}, qs));
    pick(/^Blue/);
    pick(/^Green/);
    expect(submit().disabled).toBe(false);
    again.rerender(ui(question({ requestId: 'native-q2' }, qs)));
    expect(submit().disabled).toBe(true);
    view.unmount();
  });

  it('Claude Code keys duplicate wording by question text: the later pick and the shared note win, with no ordered answers', async () => {
    const qs = [q('First', ['Yes', 'No'], { question: 'Same?' }), q('Second', ['Go', 'Stop'], { question: 'Same?' })];
    mount(question({ requestId: 'cc-question-duplicate' }, qs));
    pick(/^Yes/);
    pick(/^Go/);
    const boxes = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
    fireEvent.change(boxes[0], { target: { value: 'shared note' } });
    expect(boxes[1].value).toBe('shared note');
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual({ questions: qs, answers: { 'Same?': 'Go' }, notes: { 'Same?': 'shared note' }, annotations: { 'Same?': { notes: 'shared note' } } });
  });

  it('a Submit that gets no reply is not "expired", says so, keeps the picks and resends them in the same order', async () => {
    const timeout = new Error('Request permission:respond timed out');
    respond.mockRejectedValueOnce(timeout).mockResolvedValueOnce(true);
    mount(question({}, [q('One', ['Blue', 'Red'], { question: 'Same?' }), q('Two', ['Green', 'Yellow'], { question: 'Same?' })]));
    pick(/^Blue/);
    pick(/^Green/);
    fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(expiredWasBroadcast()).toBe(false);
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    expect(sent(0).orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'Green' }]);
    expect(sent(1).orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'Green' }]);
  });

  it('a second Submit clears the "couldn\'t confirm" notice while it is in flight', async () => {
    respond.mockRejectedValueOnce(new Error('timed out')).mockReturnValueOnce(new Promise(() => {}));
    mount(question());
    pick(/^Blue/);
    fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

// ---- a sub-agent card -------------------------------------------------------------
describe('a sub-agent card', () => {
  const SEGMENTS: SubagentSegment[] = [
    { type: 'tool', id: 'sa-1', toolUseId: 'toolu_c1', toolName: 'Glob', input: { pattern: '*.ts' }, status: 'complete', response: 'src/x.ts' },
    { type: 'text', id: 'sa-2', content: 'REPORT: found it at src/x.ts' },
  ];
  const task = (over: Record<string, unknown> = {}) => T({
    id: 'tool-1', toolUseId: 'tc-1', toolName: 'Task',
    input: { description: 'Find the config loader', agent: 'explorer', prompt: 'Find where config is loaded and report the paths.', work_dir: '/proj' },
    status: 'complete', subagentSegments: SEGMENTS, ...over,
  });

  it("the native Task tool opens to the specialist's timeline, labelled with the specialist that ran; Claude Code's Agent card is unchanged", () => {
    // WHY: the timeline fills from any event carrying the parent id, but the card is chosen by tool name —
    // dropping the 'Task' case would leave raw JSON on screen while every other test stays green.
    const view = mount(task());
    expandCard();
    const body = screen.getByTestId('tool-card-body').textContent!;
    expect(body).toContain('REPORT: found it at src/x.ts');
    expect(body).not.toContain('"work_dir"'); // the raw fallback would dump the input as JSON
    expect(body).toContain('explorer'); // the native arg is `agent`, Claude Code's is `subagent_type`
    expect(body).not.toContain('general-purpose');
    view.unmount();

    mount(task({ toolName: 'Agent', input: { description: 'Find the config loader', subagent_type: 'Explore', prompt: 'go' } }));
    expandCard();
    expect(screen.getByTestId('tool-card-body').textContent).toContain('REPORT: found it at src/x.ts');
    expect(screen.getByTestId('tool-card-body').textContent).toContain('Explore');
  });
});

// ---- the one-line summaries -------------------------------------------------------
// WHY these stay tables: friendlyToolDisplay / buildToolGroupHeadline are pure text-from-data
// functions the card header and the collapsed group call; many shapes are only reachable by
// feeding them inputs a real run rarely produces (garbage from a provider).
describe('the one-line summary of a card', () => {
  const tool = (toolName: string, input: Record<string, unknown>) => ({ toolName, input } as any);
  const card = (toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ toolUseId: `t-${toolName}-${Math.random()}`, toolName, input, status: 'complete', ...extra } as any);

  it('a budget gate asks one plain question that carries the step count or the repeated tool, never its internal name', () => {
    const steps = friendlyToolDisplay(tool('max_steps', { steps: 25 }));
    const loop = friendlyToolDisplay(tool('doom_loop', { repeated: 'Bash' }));
    expect(steps.label).not.toMatch(/max_steps|doom_loop/);
    expect(steps.label).toBe(loop.label);
    expect(steps.detail).toContain('25');
    expect(loop.detail).toContain('Bash');
    expect(friendlyToolDisplay(tool('max_steps', {})).detail).toContain('0');
    expect(friendlyToolDisplay(tool('max_steps', { steps: 'x' })).detail).not.toContain('NaN');
    const bare = friendlyToolDisplay(tool('doom_loop', {})).detail;
    expect(bare.length).toBeGreaterThan(0);
    expect(bare).not.toMatch(/undefined|\[object Object\]/);
  });

  const OBJ = '[object Object]';
  const bad = { bad: true };
  // Crash-capable shapes: an object survives `(x as string) || ''` and then a string method throws,
  // taking down the whole chat pane. detail/label = exact value; *Not = text that must not appear.
  const MALFORMED: Array<{ name: string; tool: string; input: Record<string, unknown>; detail?: string; label?: string; detailNot?: string; labelNot?: string }> = [
    { name: 'Grep: object-valued glob is treated as absent', tool: 'Grep', input: { pattern: 'foo', glob: bad }, detailNot: OBJ, detail: '· "foo"' },
    { name: 'Grep: object-valued glob falls through to a valid string path', tool: 'Grep', input: { pattern: 'foo', glob: bad, path: '/a/b' }, detail: '· "foo" in b/' },
    { name: 'Grep: number-valued type is treated as absent', tool: 'Grep', input: { pattern: 'foo', type: 42 }, detailNot: '42', detail: '· "foo"' },
    { name: 'Grep: object-valued path neither crashes nor renders', tool: 'Grep', input: { pattern: 'foo', path: bad }, detailNot: OBJ, detail: '· "foo"' },
    { name: 'Glob: object-valued path neither crashes nor renders', tool: 'Glob', input: { pattern: '**/*.ts', path: bad }, detailNot: OBJ, detail: '· *.ts files' },
    { name: 'Agent: object-valued subagent_type is treated as absent', tool: 'Agent', input: { description: 'search', subagent_type: bad }, detailNot: OBJ, detail: '' },
    { name: 'AskUserQuestion: object-valued header falls back to "Question"', tool: 'AskUserQuestion', input: { questions: [{ header: bad }] }, labelNot: OBJ, label: 'Question' },
    { name: 'AskUserQuestion: object-valued header falls through to a string question text', tool: 'AskUserQuestion', input: { questions: [{ header: bad, question: 'Pick one' }] }, label: 'Question', labelNot: OBJ, detail: '· Pick one' },
    { name: 'Bash: object-valued command neither crashes nor renders', tool: 'Bash', input: { command: bad }, detail: '' },
    { name: 'Read: object-valued file_path neither crashes nor renders', tool: 'Read', input: { file_path: bad }, detail: '' },
    { name: 'Edit: object-valued file_path and old_string neither crash nor render', tool: 'Edit', input: { file_path: bad, old_string: bad }, detail: '' },
    { name: 'Glob: object-valued pattern neither crashes nor renders', tool: 'Glob', input: { pattern: bad }, labelNot: OBJ },
    { name: 'Grep: object-valued pattern is not quoted into the label', tool: 'Grep', input: { pattern: bad }, labelNot: OBJ },
    { name: 'Skill: object-valued skill neither crashes nor renders', tool: 'Skill', input: { skill: bad }, labelNot: OBJ },
    { name: 'WebFetch: object-valued url is treated as absent', tool: 'WebFetch', input: { url: bad }, detail: '' },
    { name: 'TaskUpdate: object-valued taskId is treated as absent', tool: 'TaskUpdate', input: { status: 'completed', taskId: bad }, detail: '' },
    // WHY: rows show the file NAME since 2026-11-01 (full paths were unreadable on a phone); the expanded card keeps the path.
    { name: 'Read: object-valued offset/limit are treated as absent', tool: 'Read', input: { file_path: '/a/b.ts', offset: bad, limit: bad }, detailNot: OBJ, detail: '· b.ts' },
  ];
  it.each(MALFORMED)('malformed input never leaks [object Object]: $name', ({ tool: toolName, input, detail, label, detailNot, labelNot }) => {
    const d = friendlyToolDisplay(tool(toolName, input));
    if (detailNot !== undefined) expect(d.detail).not.toContain(detailNot);
    if (labelNot !== undefined) expect(d.label).not.toContain(labelNot);
    if (detail !== undefined) expect(d.detail).toBe(detail);
    if (label !== undefined) expect(d.label).toBe(label);
  });

  describe('cards that manage a specialist or a background task say what they do, never "hire"', () => {
    const steered = { response: 'Steer delivered to Wren the Whistling Worker.' };
    const hire = () => friendlyToolDisplay(card('Task', { agent: 'worker', description: 'Fix it' }, { status: 'running' })).label;

    it('a real hire reads as a hire; a status check, a note, a resume and a stop each read differently and name their target', () => {
      expect(hire()).toMatch(/hir/i);
      const done = friendlyToolDisplay(card('Task', { list: true })).label;
      const checking = friendlyToolDisplay(card('Task', { list: true }, { status: 'running' })).label;
      expect(done).not.toMatch(/hir/i);
      expect(checking).not.toMatch(/hir/i);
      expect(new Set([done, checking, hire()]).size).toBe(3);

      // The note's target has since finished — the card still says what THIS call did, from its own result.
      const noteD = friendlyToolDisplay(card('Task', { task_id: 'c1', prompt: 'also check the tests' }, steered), { taskTargetTitle: 'Wren', taskTargetRunning: false });
      expect(noteD.detail).toContain('also check the tests');
      const resume = friendlyToolDisplay(card('Task', { task_id: 'c1', prompt: 'next brief' }, { response: 'REPORT: done' }), { taskTargetTitle: 'Wren' }).label;
      const stopping = friendlyToolDisplay(card('Task', { task_id: 'c1', interrupt: true }, { status: 'running' }), { taskTargetTitle: 'Wren' }).label;
      const stopped = friendlyToolDisplay(card('Task', { task_id: 'c1', interrupt: true }), { taskTargetTitle: 'Wren' }).label;
      const labels = [noteD.label, resume, stopping, stopped, hire()];
      expect(new Set(labels).size).toBe(5);
      for (const l of labels.slice(0, 4)) { expect(l).toContain('Wren'); expect(l).not.toMatch(/hir/i); }
    });

    it('SendMessage names the helper and reads differently when it resumed a finished one; an unknown target is still readable', () => {
      const sent = friendlyToolDisplay(card('SendMessage', { to: 'a1', summary: 'keep it simple', message: 'long text' }, { response: '{"success":true}' }), { targetLabel: 'Rewrite the plan' }).label;
      const resumed = friendlyToolDisplay(card('SendMessage', { to: 'a1', message: 'continue' }, { response: '{"success":true,"message":"Resuming agent a1","resumedAgentId":"a1"}' }), { targetLabel: 'Rewrite the plan' }).label;
      expect(sent).toContain('Rewrite the plan');
      expect(resumed).toContain('Rewrite the plan');
      expect(sent).not.toBe(resumed);
      const unknown = friendlyToolDisplay(card('SendMessage', { to: 'zz' })).label;
      expect(unknown.length).toBeGreaterThan(0);
      expect(unknown).not.toMatch(/undefined/);
    });

    it('TaskStop / TaskOutput / BashOutput / KillShell name what they act on; a failed stop does not claim it stopped', () => {
      expect(friendlyToolDisplay(card('TaskStop', { task_id: 'b1' }), { targetLabel: 'Start the dev server' }).label).toContain('Start the dev server');
      const stopped = friendlyToolDisplay(card('TaskStop', { task_id: 'b1' }, { response: '{"message":"Successfully stopped task: b1 (Fetch the ROM seed)","task_id":"b1"}' })).label;
      expect(stopped).toContain('Fetch the ROM seed'); // falls back to the result's own name
      const failed = friendlyToolDisplay(card('TaskStop', { task_id: 'b1' }, { status: 'failed' })).label;
      expect(failed).not.toBe(stopped);
      expect(failed).toMatch(/n't|not|fail/i);
      expect(friendlyToolDisplay(card('TaskOutput', { task_id: 'b1', block: true }, { status: 'running' }), { targetLabel: 'Run the tests' }).label).toContain('Run the tests');
      expect(friendlyToolDisplay(card('BashOutput', {})).label.length).toBeGreaterThan(0);
      expect(friendlyToolDisplay(card('KillShell', { shell_id: 'sh-1' }), { targetLabel: 'Start the dev server' }).label).toContain('Start the dev server');
    });

    it('a watcher, a check-back and a workflow read in plain words', () => {
      const watching = friendlyToolDisplay(card('Monitor', { description: 'SSH probe result' }, { ccBackground: { taskId: 'm', status: 'running' } })).label;
      expect(watching).not.toBe(friendlyToolDisplay(card('Monitor', { description: 'x' }, { ccBackground: { taskId: 'm', status: 'stopped' } })).label);
      // WHY: the wake-up delay is bucketed into minutes; a 180s delay must say 3.
      expect(friendlyToolDisplay(card('ScheduleWakeup', { delaySeconds: 180, reason: 'waiting on CI' })).label).toMatch(/\b3\b/);
      expect(friendlyToolDisplay(card('ScheduleWakeup', { stop: true })).label).not.toBe(friendlyToolDisplay(card('ScheduleWakeup', { delaySeconds: 180, reason: 'x' })).label);
      expect(friendlyToolDisplay(card('Workflow', { script: "export const meta = {\n  name: 'deep-research'," })).detail).toContain('deep-research');
    });

    it('the collapsed group sentence agrees: only a real hire is "brought in"; an in-flight follow-up is neither a note nor a resume yet; stops are counted', () => {
      const hireOnly = buildToolGroupHeadline([card('Task', { agent: 'worker', description: 'Fix it' })]);
      expect(hireOnly).toMatch(/brought in/i);
      const mixed = buildToolGroupHeadline([card('Task', { list: true }), card('Task', { task_id: 'c1', prompt: 'p' }, steered)]);
      expect(mixed).not.toBe(hireOnly);
      expect(mixed).not.toMatch(/brought in/i);

      const inFlight = buildToolGroupHeadline([card('Task', { task_id: 'c1', prompt: 'p' }, { status: 'running' })]);
      expect(inFlight).not.toMatch(/note|resum|hir|brought in/i);
      expect(inFlight).not.toBe(buildToolGroupHeadline([card('Task', { task_id: 'c1', prompt: 'p' }, steered)]));

      const checks = buildToolGroupHeadline([card('TaskOutput', { task_id: 'b' }), card('TaskStop', { task_id: 'b' })]);
      expect(checks).not.toMatch(/used a tool/i);
      expect(checks).not.toBe(buildToolGroupHeadline([card('TaskOutput', { task_id: 'b' })]));
    });
  });
});
