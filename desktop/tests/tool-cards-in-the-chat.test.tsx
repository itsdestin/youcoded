// @vitest-environment jsdom
// The cards in the chat that show what the assistant did with a tool, as a person meets them: a tool
// runs and finishes, asks permission, asks a question, hires a helper, or shows a malformed call.
// Everything mounts the real card (and its expanded body) through the rig in helpers/tool-card-rig.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { friendlyToolDisplay } from '../src/renderer/components/tool-card/tool-display';
import ToolBody from '../src/renderer/components/tool-views/ToolBody';
import PromptCard from '../src/renderer/components/PromptCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { CardKeysLiveContext } from '../src/renderer/state/card-keys-context';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { Dialog } from '../src/renderer/components/ui/Dialog';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import { PEER_DELIVERY_WORDS } from '../src/shared/peer-delivery';
import { floorAskNote, fullAutoStopCopy } from '../src/renderer/components/permissions/deny-list-copy';
import { bashNoGrantNote } from '../src/shared/bash-grant-shapes';
import { COPY, type ResolvedConversation } from '../src/shared/chatsearch-refs';
import type { ToolCallState, ShellRunView, SubagentSegment } from '../src/shared/types';
import type { InteractivePrompt } from '../src/renderer/state/chat-types';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import {
  fakes, installClaude, T, ui, mount, ask, bashAsk, writeAsk, btn, maybeBtn, click, decision,
  expandCard, pressEnter, expiredWasBroadcast, openText,
} from './helpers/tool-card-rig';

beforeEach(() => {
  installClaude();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

const YES = /^yes$/i, NO = /^no$/i, ALWAYS = /^always allow$/i, ONCE = /just this once/i;
const shownCommand = () => document.querySelector('.step-code')!.textContent;
const asked = () => screen.getByTestId('ask-command').textContent;
const menu = () => screen.queryAllByRole('menuitem');
const bodyText = () => screen.getByTestId('tool-card-body').textContent!;
const ccRule = (command: string) => ({ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: command }], behavior: 'allow', destination: 'localSettings' });

// ---- a tool runs and finishes -----------------------------------------------------
describe('a tool runs and finishes', () => {
  it('a tool still being composed shows its progress, then its real arguments once the call arrives', () => {
    const preparing = T({ toolUseId: 'c1', toolName: 'Write', input: {}, status: 'running', preparing: true, preparingChars: 1240 });
    const view = mount(preparing);
    expect(friendlyToolDisplay(preparing).detail).toContain('1,240'); // thousands-separated
    expect(friendlyToolDisplay(preparing).label).toContain('Write');
    expect(friendlyToolDisplay({ ...preparing, preparingChars: 0 } as ToolCallState).detail).not.toMatch(/NaN|undefined/);
    expandCard();
    expect(bodyText()).toContain('1,240');
    expect(bodyText()).not.toContain('hello');
    // The real tool-use overwrites the entry wholesale, dropping the flag: an ordinary running card.
    view.rerender(ui(T({ toolUseId: 'c1', toolName: 'Write', status: 'running', input: { file_path: '/tmp/a.ts', content: 'hello' } })));
    expect(bodyText()).toContain('hello');
    expect(bodyText()).not.toContain('1,240');
  });

  it('a refused admin-password request is explained inside the opened card only, never on a plain failed sudo', () => {
    const refused = T({
      toolUseId: 'tool-r', toolName: 'Bash', input: { command: 'sudo whoami' }, status: 'failed',
      error: "sudo: no password was provided\n[YouCoded] The admin password request was refused because it could not be verified as coming from the system's sudo (reason: parent-not-sudo).",
    });
    const view = mount(refused);
    expect(screen.queryByTestId('admin-refused-note')).toBeNull();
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
    expect(screen.queryByTestId('tool-card-answered-elsewhere')).toBeNull();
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

    it('shows live output and a ticking elapsed time, and Stop stops that very shell; a refused Stop gives the button back', async () => {
      const container = open(running);
      expect(container.textContent).toMatch(/2m 1\ds/);
      expect(screen.getByTestId('command-output').textContent).toContain('VITE ready');
      expect(container.textContent).toContain('1 line of output');
      expect(container.textContent).toContain('/tmp/l.txt');
      expect(friendlyToolDisplay(bg(running)).label).not.toBe(friendlyToolDisplay(bg(undefined)).label);
      click(/^stop$/i);
      expect(fakes.killShell).toHaveBeenCalledWith('s1', 'sh-4f2a');
      cleanup();
      fakes.killShell.mockResolvedValue({ ok: false, reason: 'not-running' });
      open(running);
      click(/^stop$/i);
      await waitFor(() => expect(btn(/^stop$/i)).toBeEnabled());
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
    const finished = (command: string, response: string) => T({ toolUseId: 't1', toolName: 'Bash', input: { command }, status: 'complete', response });
    const found = (over: Partial<Extract<ResolvedConversation, { status: 'ok' }>> = {}): ResolvedConversation => ({
      status: 'ok', id: 'a3f2aaaa-0000-4000-8000-000000000000', provider: 'claude', title: 'Permission ask timeout',
      projectName: 'youcoded', originalPath: '/p/youcoded', lastActive: '2026-07-26T03:14:09.000Z', createdAt: '2026-07-25T18:02:11.000Z',
      tags: [], complete: true, tombstone: false, projectSlug: '-p-youcoded', projectPath: '/p/youcoded', missingProject: false, notSyncedYet: false, ...over,
    });

    it('opens as the search-results card with a find or show header; an ordinary command stays a plain shell view', async () => {
      fakes.resolveChats.mockResolvedValue({ ok: true, results: [found(), found({ id: 'b', title: 'Native runtime parity program' }), found({ id: 'c', title: 'Row with no known date' })] });
      const find = mount(finished(FIND_CMD, FIND_OUT));
      expect(screen.getByText(COPY.headerFind(3))).toBeInTheDocument();
      expect(screen.queryByTestId('tool-card-body')).toBeNull(); // closed by default like every card
      expandCard();
      await screen.findByText('Permission ask timeout');
      expect(screen.getAllByRole('button', { name: COPY.preview })).toHaveLength(3);
      find.unmount();

      fakes.resolveChats.mockResolvedValue({ ok: true, results: [found({ id: '773634bb-621e-4d84-8d51-903093478ee8', title: 'Chat Search Workstream Status' })] });
      const show = mount(finished(SHOW_CMD, SHOW_OUT));
      expect(screen.getByText(COPY.headerShow)).toBeInTheDocument();
      expandCard();
      expect(await screen.findByRole('heading', { name: 'Chat Search Workstream Status' })).toBeInTheDocument();
      show.unmount();

      mount(finished('ls -la', 'file1\nfile2'));
      expandCard();
      expect(shownCommand()).toContain('ls -la');
      expect(screen.queryByRole('button', { name: COPY.preview })).toBeNull();
    });

    it('falls back to the plain shell view when the phone-side lookup is not available', async () => {
      fakes.resolveChats.mockResolvedValue({ ok: false, error: 'not-implemented-on-mobile' });
      mount(finished(FIND_CMD, FIND_OUT));
      expandCard();
      expect(screen.getByText(COPY.searchedFor('sync'))).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByText(COPY.searchedFor('sync'))).toBeNull());
      expect(shownCommand()).toContain(FIND_CMD);
      expect(screen.queryByRole('button', { name: COPY.preview })).toBeNull();
    });
  });
});

// ---- a tool asks permission -------------------------------------------------------
describe('a tool asks permission', () => {
  const longBash = () => bashAsk('python3 scripts/ui-review/review-cards.py serve docs/x.json --no-build --port 4791 --timeout 180');

  it('Yes allows once, No denies, and a Claude Code ask sends its own suggestion on Always allow', async () => {
    mount(writeAsk());
    click(YES);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
    expect(fakes.respond).toHaveBeenLastCalledWith('native-abc123', { decision: { behavior: 'allow' } });
    cleanup();
    mount(writeAsk());
    click(NO);
    expect(fakes.respond).toHaveBeenCalledTimes(1); // a No is asked for its note first
    click(/^say no$/i);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(2));
    expect(decision(1)).toEqual({ decision: { behavior: 'deny' } });
    cleanup();
    mount(T({ toolUseId: 't', toolName: 'Bash', input: { command: 'npm run build' }, status: 'awaiting-approval', requestId: 'hook-1', permissionSuggestions: [ccRule('npm run build:*')] }));
    click(ALWAYS);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(3));
    expect(decision(2)).not.toHaveProperty('grantScope');
    expect(decision(2).updatedPermissions).toEqual([ccRule('npm run build:*')]);
  });

  it('a stray Enter never answers a card the person is not looking at, and never saves an Always rule', async () => {
    // WHY: every open session's chat stays mounted; Enter used to answer cards in hidden chats.
    const hidden = mount(longBash(), false);
    pressEnter();
    expect(menu()).toHaveLength(0);
    hidden.unmount();
    mount(writeAsk(), false);
    pressEnter();
    // settle: let a wrongly-fired async answer land before asserting nothing was sent
    await new Promise((r) => setTimeout(r, 0));
    expect(fakes.respond).not.toHaveBeenCalled();
    cleanup();

    // An Enter the composer already sent as a message is not an answer.
    const composer = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };
    window.addEventListener('keydown', composer);
    try { mount(writeAsk(), true); pressEnter(); } finally { window.removeEventListener('keydown', composer); }
    expect(fakes.respond).not.toHaveBeenCalled();
    cleanup();

    // WHY: Enter inside a popup answered the card behind it.
    render(
      <EscCloseProvider>
        <ChatProvider><CardKeysLiveContext.Provider value><ToolCard sessionId="s1" tool={writeAsk()} /></CardKeysLiveContext.Provider></ChatProvider>
        <Dialog open onClose={() => {}} title="Session details" noScreen="test"><p>a popup</p></Dialog>
      </EscCloseProvider>,
    );
    pressEnter();
    // settle: nothing should be answered behind the popup
    await new Promise((r) => setTimeout(r, 0));
    expect(fakes.respond).not.toHaveBeenCalled();
    cleanup();

    // The card on screen: an unhandled Enter is a one-time Yes, never Always allow.
    mount(writeAsk(), true);
    pressEnter();
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
    expect(decision()).toEqual({ decision: { behavior: 'allow' } });
    cleanup();

    // Always allow stays deliberate: one arrow press, then Enter, reaches its choices — and sends nothing.
    mount(longBash(), true);
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    pressEnter();
    expect(menu().length).toBeGreaterThan(1);
    expect(fakes.respond).toHaveBeenCalledTimes(1);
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
    // WHY: a rejected answer (remote timeout) may have reached the session — it must not mark the tool "expired" everywhere.
    fakes.respond.mockRejectedValue(new Error('Request permission:respond timed out'));
    mount(bashAsk('ls'));
    click(YES);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(expiredWasBroadcast()).toBe(false);
    await waitFor(() => expect(btn(YES)).toBeEnabled());
    cleanup();
    fakes.respond.mockReset().mockResolvedValue(false);
    mount(bashAsk('ls'));
    click(YES);
    await waitFor(() => expect(expiredWasBroadcast()).toBe(true));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an answer the host refuses shows its reason and stays answerable', async () => {
    fakes.respond.mockRejectedValue(Object.assign(new Error('no'), { refusal: 'that scope is not offered' }));
    mount(bashAsk('ls'));
    click(YES);
    expect(await screen.findByText(/that scope is not offered/)).toBeInTheDocument();
    expect(expiredWasBroadcast()).toBe(false);
    await waitFor(() => expect(btn(YES)).toBeEnabled());
  });

  it('Always allow on a native Bash ask lists the widths (narrow first), a push gets one named grant, deny-list adds a consequence', async () => {
    mount(bashAsk('npm run build'));
    click(ALWAYS);
    expect(fakes.respond).not.toHaveBeenCalled();
    expect(menu()).toHaveLength(2);
    // each choice shows the words it will remember
    expect(menu()[0].textContent).toContain('npm run build');
    expect(menu()[1].textContent).toContain('npm run …');
    expect(screen.queryByText(/delete files|permanently removes/)).toBeNull();
    fireEvent.click(menu()[0]);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
    expect(decision()).toMatchObject({ grantScope: 'exact', updatedPermissions: ['native:always-allow'] });
    cleanup();

    mount(bashAsk('npm run build'));
    click(ALWAYS);
    fireEvent.click(screen.getByText(/any npm run/i));
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(2));
    expect(decision(1)).toMatchObject({ grantScope: 'wide' });
    cleanup();

    mount(bashAsk('rm -rf build', { denyListed: true }));
    click(ALWAYS);
    expect(screen.getByText(/permanently removes files/)).toBeInTheDocument();
    cleanup();

    mount(bashAsk('git push origin feat/x', { denyListed: true }));
    click(ALWAYS);
    expect(menu()).toHaveLength(0);
    expect(screen.getAllByText(/feat\/x/).length).toBeGreaterThan(0);
    expect(screen.getByText(/force-pushing the branch/)).toBeInTheDocument(); // what the grant will not cover
    expect(screen.queryByText(/exact command/)).toBeNull();
    click(ALWAYS);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(3));
    expect(decision(2)).toMatchObject({ grantScope: 'wide' });
    expect(JSON.stringify(decision(2))).not.toContain('git push*');
  });

  it('a command that cannot be widened keeps the button; a bare `git push` offers none; a native Write ask offers files, not command widths', () => {
    mount(bashAsk('rm -rf build', { denyListed: true }));
    expect(maybeBtn(ALWAYS)).toBeInTheDocument();
    cleanup();
    mount(bashAsk('git push', { denyListed: true }));
    expect(maybeBtn(ALWAYS)).toBeNull();
    expect(btn(YES)).toBeInTheDocument();
    expect(btn(NO)).toBeInTheDocument();
    cleanup();
    mount(T({ toolUseId: 't', toolName: 'Write', input: { file_path: 'src/a.ts', content: 'x' }, status: 'awaiting-approval', requestId: 'native-1', denyListed: false }));
    expect(maybeBtn(ALWAYS)).toBeInTheDocument();
    click(ALWAYS);
    expect(menu()).toHaveLength(3);
    expect(menu().map((m) => m.textContent).join()).toContain('src/a.ts');
  });

  it.each(['bash', 'sudo bash', 'python3'])('a Claude Code ask for %s keeps its own Always allow, with no note', async (command) => {
    mount(T({ toolUseId: 't', toolName: 'Bash', input: { command }, status: 'awaiting-approval', requestId: 'hook-1', permissionSuggestions: [ccRule(command)] }));
    expect(bashNoGrantNote(command) ? screen.queryByText(bashNoGrantNote(command)!) : null).toBeNull();
    click(ALWAYS);
    if (command.startsWith('sudo ')) {
      // An admin command is confirmed first, whoever keeps the rule.
      expect(fakes.respond).not.toHaveBeenCalled();
      expect(screen.getByText(/full control of your/)).toBeInTheDocument();
      click(ALWAYS);
    }
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
    expect(decision()).toEqual({ decision: { behavior: 'allow' }, updatedPermissions: [ccRule(command)] });
  });

  it('a download offers its website as a choice, but only the exact command when commands run through PowerShell', async () => {
    const download = (chainsHonoured: boolean) => {
      mount(bashAsk('curl -o a.zip https://example.com/a.zip', { chainsHonoured }));
      click(ALWAYS);
      return screen.queryByText(/downloads from example\.com/i);
    };
    expect(download(true)).not.toBeNull();
    expect(fakes.respond).not.toHaveBeenCalled();
    cleanup();
    // One width only, so Always allow sends it at once.
    expect(download(false)).toBeNull();
    expect(menu()).toHaveLength(0);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
    expect(decision()).toMatchObject({ grantScope: 'exact' });
    cleanup();
    mount(bashAsk('curl -o a.zip https://example.com/a.zip', { chainsHonoured: false }));
    expect(screen.getByText(/this exact command/)).toBeInTheDocument();
  });

  it('Always allow on a deny-listed command echoes the command, sends nothing until confirmed, and allow-once remembers nothing', async () => {
    const cmd = 'git worktree remove ../wt-grep && git branch -D fix/grep';
    mount(bashAsk(cmd, { denyListed: true }));
    click(ALWAYS);
    expect(fakes.respond).not.toHaveBeenCalled();
    expect(asked()).toContain(cmd);
    expect(screen.getByText(/won't be asked again/)).toBeInTheDocument();
    click(ONCE);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
    // WHY: no updatedPermissions at all — that array is what the broker reads as "always".
    expect(decision()).toEqual({ decision: { behavior: 'allow' } });
    cleanup();
    mount(bashAsk(cmd, { denyListed: true }));
    click(ALWAYS);
    click(ALWAYS);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(2));
    expect(decision(1).decision).toEqual({ behavior: 'allow' });
    expect(decision(1).updatedPermissions).toEqual(['native:always-allow']);
  });

  it('Always allow is withheld when a rule could never fire (outside the folder, a budget gate), kept in-project', () => {
    mount(writeAsk({ input: { file_path: '/somewhere/else/notes.md' }, external: true }));
    expect(maybeBtn(/always/i)).toBeNull();
    expect(btn(YES)).toBeInTheDocument();
    expect(btn(NO)).toBeInTheDocument();
    cleanup();
    mount(ask({ toolName: 'max_steps', input: { steps: 25 }, permissionMode: 'ask' }));
    expect(maybeBtn(/always/i)).toBeNull();
    expect(btn(YES)).toBeInTheDocument();
    cleanup();
    mount(writeAsk({ input: { file_path: '/somewhere/else/notes.md' } }));
    expect(maybeBtn(/always/i)).toBeInTheDocument();
  });

  it('a website ask names the site, answers like every native card, and Always allow sends a selector only', async () => {
    const fetchAsk = (over: Record<string, unknown> = {}) => ask({
      toolName: 'WebFetch', input: { url: 'https://www.Example.com/docs/page' }, requestId: 'native-web1', permissionMode: 'ask', ...over,
    });
    mount(fetchAsk());
    expect(screen.getByText('https://www.Example.com/docs/page')).toBeInTheDocument();
    expect(screen.getByText(/covers this website/)).toBeInTheDocument();
    expect(screen.getByText(/covers it in this/)).toBeInTheDocument();
    click(YES);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledWith('native-web1', { decision: { behavior: 'allow' } }));
    cleanup();
    mount(fetchAsk());
    click(ALWAYS);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(2));
    expect(decision(1).decision).toEqual({ behavior: 'allow' });
    expect(JSON.stringify(decision(1))).not.toContain('example.com'); // the app, not the card, builds the site rule
    cleanup();
    mount(fetchAsk({ requestId: 'cc-123', permissionSuggestions: ['x'] }));
    expect(screen.queryByText(/covers this website/)).toBeNull();
    cleanup();
    mount(fetchAsk({ toolName: 'Bash', input: { command: 'ls' } }));
    expect(screen.queryByText(/covers this website/)).toBeNull();
  });

  describe('Full Auto stops for a safety check', () => {
    const stop = (over: Record<string, unknown> = {}) => bashAsk('git push origin master', { denyListed: true, permissionMode: 'full-auto', ...over });

    it('a deny-listed command names what it stopped before on a red card; the buttons send the same decisions', async () => {
      mount(stop());
      expect(btn(ALWAYS)).toBeInTheDocument();
      const copy = fullAutoStopCopy('git push origin master');
      expect(screen.getByText(copy.header).closest('[data-ask-danger]')).toBeTruthy();
      expect(screen.getByText(copy.subline)).toBeInTheDocument();
      click(YES);
      await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
      expect(decision()).toEqual({ decision: { behavior: 'allow' } });
      cleanup();
      mount(stop());
      click(NO);
      expect(fakes.respond).toHaveBeenCalledTimes(1);
      click(/^say no$/i);
      await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(2));
      expect(decision(1)).toEqual({ decision: { behavior: 'deny' } });
      cleanup();
      mount(stop());
      click(ALWAYS);
      expect(fakes.respond).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/pushing to master/i)).toBeInTheDocument();
      expect(asked()).toContain('git push origin master');
      expect(screen.getByText(/force-pushing the branch/)).toBeInTheDocument();
      cleanup();
      mount(stop({ input: {} })); // a command the deny-list cannot classify degrades to the generic header
      expect(screen.getByText(fullAutoStopCopy(undefined).header)).toBeInTheDocument();
    });

    it('Ask mode, or no mode at all (Claude Code asks, old phones), names no Full Auto stop', () => {
      mount(stop({ permissionMode: 'ask' }));
      expect(btn(YES)).toBeInTheDocument();
      expect(btn(ALWAYS)).toBeInTheDocument();
      expect(screen.queryByText(/Stopped|Full auto/)).toBeNull();
      expect(screen.getByText(/your published code/).closest('[data-ask-danger]')).toBeTruthy();
      cleanup();
      mount(stop({ permissionMode: undefined }));
      expect(btn(YES)).toBeInTheDocument();
      expect(screen.queryByText(/Stopped|Full auto/)).toBeNull();
    });

    it('the broader answer, No and Yes are marked the same way on every kind of card', () => {
      const tones = (broader: RegExp) => [broader, NO, YES].map((name) => btn(name).dataset.tone);
      for (const [tool, broader] of [
        [stop({ permissionMode: 'ask' }), ALWAYS],
        [stop({ toolName: 'Write', input: { file_path: '/tmp/other/code.ts' }, denyListed: false, external: true }), /for this session/i],
        [stop(), ALWAYS],
      ] as const) {
        mount(tool);
        expect(tones(broader)).toEqual(['always', 'no', 'yes']);
        cleanup();
      }
    });

    it('an outside-folder edit asks again before granting every outside folder; a specialist stop names the specialist and never offers that grant', async () => {
      const edit = stop({ toolName: 'Edit', input: { file_path: '/tmp/other/code.ts' }, denyListed: false, external: true });
      render(<EscCloseProvider>{ui(edit)}</EscCloseProvider>);
      expect(btn(YES)).toBeInTheDocument();
      expect(btn(NO)).toBeInTheDocument();
      click(/for this session/i);
      expect(fakes.respond).not.toHaveBeenCalled();
      for (const says of [/all outside folders/i, /specialists/i, /resum/i]) expect(screen.getByText(says)).toBeInTheDocument();
      expect(screen.getByText('/tmp/other/code.ts')).toBeInTheDocument();
      // Escape is the way back out, and answers nothing.
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByText(/all outside folders/i)).toBeNull());
      expect(fakes.respond).not.toHaveBeenCalled();
      click(/for this session/i);
      click(/for this session/i);
      await waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(1));
      expect(decision()).toEqual({ decision: { behavior: 'allow' }, allowExternalEditsForSession: true });
      cleanup();

      const specialist = { childId: 'child-1', agentType: 'worker', title: 'Wanda' };
      mount(stop({ specialist }));
      expect(screen.getByText(/Wanda is asking/)).toBeInTheDocument();
      expect(screen.getByText(fullAutoStopCopy('git push origin master').header)).toBeInTheDocument();
      expect(btn(NO)).toBeInTheDocument();
      expect(maybeBtn(/for this session/i)).toBeNull();
      cleanup();
      mount(stop({ toolName: 'doom_loop', input: { repeated: 'Edit' }, denyListed: false, specialist }));
      expect(screen.getAllByText(/Wanda/).length).toBeGreaterThan(0);
      expect(screen.getByText(/repeated itself/)).toBeInTheDocument();
      expect(btn(NO)).toBeInTheDocument();
    });

    it('passwordless admin commands offer three scopes, open on the narrowest, and send only the chosen one after confirming', async () => {
      for (const [scope, label] of [['command', /exact command/i], ['full-auto', /full auto/i], ['session', /all for this session/i]] as const) {
        mount(stop({ input: { command: 'sudo true' }, floorStop: 'admin' }));
        click(ALWAYS);
        expect(screen.getByText(/Always allow admin commands/)).toBeInTheDocument();
        const narrow = screen.getByRole('radio', { name: /exact command/i });
        expect(narrow).toHaveAttribute('aria-checked', 'true');
        fireEvent.keyDown(narrow, { key: 'ArrowDown' });
        expect(document.activeElement).toBe(screen.getByRole('radio', { name: /full auto/i }));
        fireEvent.click(screen.getByRole('radio', { name: label }));
        expect(fakes.respond).not.toHaveBeenCalled();
        click(ALWAYS);
        await waitFor(() => expect(fakes.respond).toHaveBeenCalledWith('native-abc123', { decision: { behavior: 'allow' }, adminApprovalScope: scope }));
        fakes.respond.mockClear();
        cleanup();
      }
      // The same choices are offered in every mode, and opening the confirm approves nothing.
      for (const [permissionMode, floorStop] of [['ask', 'admin'], ['auto-edit', 'admin'], ['full-auto', 'admin'], ['full-auto', undefined]] as const) {
        mount(stop({ input: { command: 'sudo systemctl restart example' }, floorStop, permissionMode }));
        click(ALWAYS);
        expect(fakes.respond).not.toHaveBeenCalled();
        expect(screen.getAllByRole('radio')).toHaveLength(3);
        expect(screen.getByText(/Password entry is still/)).toBeInTheDocument();
        expect(btn(ALWAYS).closest('[data-ask-danger]')).toBeTruthy();
        expect(btn(ONCE)).toBeInTheDocument();
        cleanup();
      }
    });

    it.each(['sudo bash', 'sudo -s'])('%s runs whatever it is given, so no Always allow is offered', (command) => {
      mount(stop({ input: { command }, floorStop: 'admin' }));
      expect(maybeBtn(ALWAYS)).toBeNull();
    });

    it.each(['npm test\ngit push', 'npm test&&git push origin main', 'cd build;rm -rf out', '(cd a && rm -f x)', 'git reset -q --hard HEAD~1'])(
      '%j: a listed command inside a longer line still names what it stops before', (command) => {
        mount(stop({ input: { command } }));
        expect(screen.getByText(fullAutoStopCopy(command).header)).toBeInTheDocument();
        expect(fullAutoStopCopy(command).header).not.toBe(fullAutoStopCopy(undefined).header);
        expect(btn(YES)).toBeInTheDocument();
      });

    it('a command past the reading limit still stops with a card that can be read and answered', () => {
      const command = `ls ${'a '.repeat(150_000)}; git push`;
      mount(stop({ input: { command }, floorStop: 'protected-config-check' }));
      expect(screen.getByText(fullAutoStopCopy(command, 'protected-config-check').header)).toBeInTheDocument();
      expect(screen.getByText(fullAutoStopCopy(command, 'protected-config-check').subline)).toBeInTheDocument();
      expect(btn(NO)).toBeInTheDocument();
      expect(maybeBtn(ALWAYS)).toBeNull();
    });

    it('an admin command is printed once: the stop does not repeat what the card already shows', () => {
      mount(stop({ input: { command: 'sudo apt-get update' }, floorStop: 'admin' }));
      expect(document.body.textContent!.split('sudo apt-get update')).toHaveLength(2);
    });

    it('a floor no saved grant can skip offers no Always allow, explains itself in Ask mode, and replaces the no-grant shape note', () => {
      const floors = [
        ['removal', 'rm -rf ~'], ['removal-if-empty', 'rm -rf "$BUILD_DIR"/'], ['removal-unknown', 'rm -rf $(pwd)'],
        ['secret-path', 'cat ~/.ssh/id_rsa'], ['secret-maybe', 'cat .env*'],
      ] as const;
      const notes = new Set<string>();
      for (const [floorStop, command] of floors) {
        mount(stop({ input: { command }, floorStop, permissionMode: 'ask' }));
        expect(screen.getByText(`${floorAskNote(floorStop)}.`)).toBeInTheDocument();
        expect(maybeBtn(/always/i)).toBeNull();
        notes.add(floorAskNote(floorStop));
        cleanup();
        mount(stop({ input: { command }, floorStop }));
        expect(btn(YES)).toBeInTheDocument();
        expect(btn(NO)).toBeInTheDocument();
        expect(maybeBtn(ALWAYS)).toBeNull();
        const copy = fullAutoStopCopy(command, floorStop);
        expect(screen.getByText(copy.header)).toBeInTheDocument();
        expect(screen.getByText(copy.subline)).toBeInTheDocument();
        cleanup();
      }
      expect(notes.size).toBe(floors.length);
      expect(fullAutoStopCopy('cat .env*', 'secret-maybe').header).not.toBe(fullAutoStopCopy('cat .env', 'secret-path').header);
      mount(stop({ input: { command: 'rm ~/.ssh/old_key' }, floorStop: 'secret-path' })); // the deny-list can name it: keeps that wording
      expect(screen.getByText(fullAutoStopCopy('rm ~/.ssh/old_key').header)).toBeInTheDocument();
      cleanup();

      mount(bashAsk('npm test', { permissionMode: 'ask' }));
      for (const [f] of floors) expect(screen.queryByText(floorAskNote(f), { exact: false })).toBeNull();
      cleanup();
      const shapeNote = bashNoGrantNote('git push');
      expect(shapeNote).toBeTruthy();
      mount(bashAsk('git push', { permissionMode: 'ask' }));
      expect(screen.getByText(shapeNote!)).toBeInTheDocument();
      cleanup();
      mount(bashAsk('git push', { floorStop: 'secret-path', permissionMode: 'ask' }));
      expect(screen.queryByText(shapeNote!)).toBeNull();
      expect(screen.getByText(`${floorAskNote('secret-path')}.`)).toBeInTheDocument();
    });
  });
});

// ---- a question card --------------------------------------------------------------
// One question a page. Words typed with nothing picked are the answer; beside one pick they are a note, beside
// several they join the list.
describe('a question card', () => {
  const q = (header: string, options: string[], over: Record<string, unknown> = {}) =>
    ({ question: 'Which color?', header, multiSelect: false, options: options.map((label) => ({ label })), ...over });
  const question = (over: Record<string, unknown> = {}, qs: unknown[] = [q('Color', ['Blue', 'Red'])]) =>
    T({ toolUseId: 'tool-q', toolName: 'AskUserQuestion', input: { questions: qs }, status: 'awaiting-approval', requestId: 'native-q1', ...over });
  const two = (over: Record<string, unknown> = {}) =>
    question(over, [q('One', ['Blue', 'Red'], { question: 'Same?' }), q('Two', ['Green', 'Yellow'], { question: 'Same?' })]);
  const submit = () => screen.getByRole('button', { name: /^send$/i }) as HTMLButtonElement;
  const next = () => screen.getByRole('button', { name: /^next$/i }) as HTMLButtonElement;
  const back = () => screen.getByRole('button', { name: /^back$/i });
  const option = (name: RegExp, role = 'radio') => screen.getByRole(role, { name });
  const on = (el: HTMLElement) => el.getAttribute('aria-checked') === 'true';
  const pick = (name: RegExp, role = 'radio') => fireEvent.click(option(name, role));
  const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
  const type = (value: string) => fireEvent.change(box(), { target: { value } });
  const sent = (i = 0) => fakes.respond.mock.calls[i][1].decision.updatedInput;
  const sentTimes = (n: number) => vi.waitFor(() => expect(fakes.respond).toHaveBeenCalledTimes(n));

  it("the person's own words need no pick: an empty or blank box keeps Send off, and the words are the answer", async () => {
    mount(question());
    expect(submit().disabled).toBe(true);
    type('   ');
    expect(submit().disabled).toBe(true);
    type('teal, please');
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await sentTimes(1);
    expect(sent().answers['Which color?']).toBe('teal, please');
    expect(sent().notes).toBeUndefined();
  });

  it('a listed option sends its label, with any typed text as a note in both wire shapes, and no notes when the box is empty', async () => {
    mount(question({ requestId: 'cc-question-1' }));
    pick(/^Blue/);
    type('lighter shade');
    fireEvent.click(submit());
    await sentTimes(1);
    expect(fakes.respond.mock.calls[0][0]).toBe('cc-question-1');
    // Claude Code's unique-wording payload stays exactly legacy-shaped (no orderedAnswers).
    expect(sent()).toEqual({
      questions: [q('Color', ['Blue', 'Red'])], answers: { 'Which color?': 'Blue' },
      notes: { 'Which color?': 'lighter shade' }, annotations: { 'Which color?': { notes: 'lighter shade' } },
    });
    cleanup();
    mount(question());
    pick(/^Blue/);
    fireEvent.click(submit());
    await sentTimes(2);
    expect(sent(1).answers['Which color?']).toBe('Blue');
    expect('notes' in sent(1)).toBe(false);
    expect('annotations' in sent(1)).toBe(false);
  });

  it('multi-select: the typed words join the listed labels', async () => {
    mount(question({}, [q('Color', ['Blue', 'Red'], { multiSelect: true })]));
    pick(/^Blue/, 'checkbox');
    type('green');
    fireEvent.click(submit());
    await sentTimes(1);
    expect(sent().answers['Which color?']).toBe('Blue, green');
  });

  it('Ctrl+Enter inside the box goes on, and on the last page sends', async () => {
    mount(two());
    pick(/^Blue/);
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    expect(fakes.respond).not.toHaveBeenCalled();
    type('note');
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    await sentTimes(1);
    expect(sent().orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'note' }]);
  });

  it('two questions worded alike stay independent through keyboard, Back and Send', async () => {
    mount(two());
    expect(next().disabled).toBe(true);
    pick(/^Blue/);
    type('lighter shade');
    fireEvent.click(next());
    // The keyboard answers the page on show, never the one before.
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(on(option(/^Green/))).toBe(true);
    expect(box().value).toBe('');
    pick(/^Green/); // taken back, so the typed words are the answer
    expect(submit().disabled).toBe(true);
    type('teal trim');
    fireEvent.click(back());
    expect(on(option(/^Blue/))).toBe(true);
    expect(box().value).toBe('lighter shade');
    fireEvent.click(next());
    expect(box().value).toBe('teal trim');
    fireEvent.click(submit());
    await sentTimes(1);
    expect(sent().orderedAnswers).toEqual([{ answer: 'Blue', note: 'lighter shade' }, { answer: 'teal trim' }]);
  });

  it('turning the page puts the keyboard on its first choice, never on nothing', () => {
    mount(two());
    expect(document.activeElement).toBe(document.body); // appearing takes no focus
    pick(/^Blue/);
    fireEvent.click(next());
    expect(document.activeElement).toBe(option(/^Green/));
    expect(on(option(/^Green/))).toBe(false);
    fireEvent.click(back());
    expect(document.activeElement).toBe(option(/^Blue/));
  });

  it('every page is reachable, and nothing can be sent from a page before the last', async () => {
    mount(question({}, ['a', 'b', 'c', 'd'].map((n) => q(n, [`${n}1`, `${n}2`], { question: `Question ${n}?` }))));
    for (const [i, n] of ['a', 'b', 'c', 'd'].entries()) {
      expect(screen.getByText(`Question ${n}?`)).toBeTruthy();
      expect(screen.getByText(`${i + 1} of 4`)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^send$/i }) !== null).toBe(i === 3);
      pick(new RegExp(`^${n}2`));
      fireEvent.click(i === 3 ? submit() : next());
    }
    await sentTimes(1);
    expect(sent().answers).toEqual({ 'Question a?': 'a2', 'Question b?': 'b2', 'Question c?': 'c2', 'Question d?': 'd2' });
  });

  it('a new request on the same card resets its answers', () => {
    const view = mount(question());
    pick(/^Blue/);
    expect(submit().disabled).toBe(false);
    view.rerender(ui(question({ requestId: 'native-q2' })));
    expect(submit().disabled).toBe(true);
    expect(on(option(/^Blue/))).toBe(false);
  });

  it('Claude Code keys duplicate wording by question text: the later pick and the shared note win, with no ordered answers', async () => {
    const tool = two({ requestId: 'cc-question-duplicate' });
    mount(tool);
    pick(/^Blue/);
    type('shared note');
    fireEvent.click(next());
    expect(box().value).toBe('shared note');
    pick(/^Green/);
    fireEvent.click(back());
    expect(on(option(/^Blue/))).toBe(false);
    fireEvent.click(next());
    expect(on(option(/^Green/))).toBe(true);
    fireEvent.click(submit());
    await sentTimes(1);
    expect(sent()).toEqual({ questions: (tool.input as any).questions, answers: { 'Same?': 'Green' }, notes: { 'Same?': 'shared note' }, annotations: { 'Same?': { notes: 'shared note' } } });
  });

  it('a Send that gets no reply is not "expired", keeps the picks and resends them in order; a second Send clears the notice', async () => {
    fakes.respond.mockRejectedValueOnce(new Error('Request permission:respond timed out')).mockResolvedValueOnce(true);
    mount(two());
    pick(/^Blue/);
    fireEvent.click(next());
    pick(/^Green/);
    fireEvent.click(submit());
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn.t confirm/);
    expect(expiredWasBroadcast()).toBe(false);
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await sentTimes(2);
    expect(sent(0).orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'Green' }]);
    expect(sent(1).orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'Green' }]);
    cleanup();

    fakes.respond.mockReset().mockRejectedValueOnce(new Error('timed out')).mockReturnValueOnce(new Promise(() => {}));
    mount(question());
    pick(/^Blue/);
    fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('Skip sends a No; with no reply it is not "expired", and a Send the host says is already closed is', async () => {
    mount(question());
    click(/^skip the questions$/i);
    await waitFor(() => expect(fakes.respond).toHaveBeenCalledWith('native-q1', { decision: { behavior: 'deny' } }));
    cleanup();
    fakes.respond.mockReset().mockRejectedValue(new Error('Request permission:respond timed out'));
    mount(question());
    click(/^skip the questions$/i);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(expiredWasBroadcast()).toBe(false);
    cleanup();
    fakes.respond.mockReset().mockResolvedValue(false);
    mount(question());
    pick(/^Blue/);
    fireEvent.click(submit());
    await waitFor(() => expect(expiredWasBroadcast()).toBe(true));
  });

  it('malformed deep fields on a later question degrade instead of crashing; a wholly malformed member is dropped', () => {
    const good = { question: 'Pick one', header: 'Choice', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] };
    const bad = { bad: true };
    const { container } = mount(question({}, [
      good,
      { question: 'Second question', header: bad, multiSelect: false, options: [{ label: bad }, { label: 'C', description: bad }] },
      { question: bad, options: 'not-an-array' },
    ]));
    expect(screen.getByText('Pick one')).toBeTruthy();
    fireEvent.click(screen.getByText('A'));
    fireEvent.click(next());
    expect(container.textContent).not.toContain('[object Object]');
    for (const t of ['Second question', 'C']) expect(screen.getByText(t)).toBeTruthy();
    expect(submit()).toBeTruthy();
    cleanup();
    const alone = mount(question({}, [good, { question: bad, options: 'not-an-array' }])).container;
    expect(submit()).toBeTruthy();
    expect(alone.textContent).not.toContain('1 of'); // the bad question is gone, not a blank page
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
    // WHY: the card is chosen by tool name — dropping the 'Task' case would leave raw JSON on screen.
    const body = openText(task());
    expect(body).toContain('REPORT: found it at src/x.ts');
    expect(body).not.toContain('"work_dir"');
    expect(body).toContain('explorer'); // native arg is `agent`, Claude Code's is `subagent_type`
    expect(body).not.toContain('general-purpose');
    cleanup();
    const cc = openText(task({ toolName: 'Agent', input: { description: 'Find the config loader', subagent_type: 'Explore', prompt: 'go' } }));
    expect(cc).toContain('REPORT: found it at src/x.ts');
    expect(cc).toContain('Explore');
  });
});

// ---- the opened body of a card ----------------------------------------------------
describe('the opened body of a card', () => {
  const T2 = (toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    T({ id: 'tool-1', toolUseId: 'toolu_1', toolName, input, status: 'complete', ...extra });
  const body = (t: ToolCallState) => render(<ChatProvider><ToolBody tool={t} sessionId="s1" /></ChatProvider>).container;
  const catN = (n: number) => Array.from({ length: n }, (_, i) => `${String(i + 1).padStart(6)}\tline ${i + 1}`).join('\n');
  const readRows = (c: HTMLElement) => (c.querySelector('[data-testid="read-box"]') as HTMLElement).querySelectorAll(':scope > div.flex').length;
  const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('\n');

  it('a big file read draws 15 lines collapsed and 200 at a time expanded; a short read draws every line with no button', () => {
    const io = installFiringIntersectionObserver();
    try {
      const c = body(T2('Read', { file_path: '/a/big.ts' }, { response: catN(5000) }));
      expect(readRows(c)).toBe(15);
      fireEvent.click(screen.getByText(/show 4985 more lines/i));
      expect(readRows(c)).toBe(200);
      act(() => io.fireAll());
      expect(readRows(c)).toBe(400);
      fireEvent.click(screen.getByText(/show less/i));
      expect(readRows(c)).toBe(15);
      fireEvent.click(screen.getByText(/show 4985 more lines/i)); // the revealed rows were released
      expect(readRows(c)).toBe(200);
      cleanup();
      const small = body(T2('Read', { file_path: '/a/small.ts' }, { response: catN(10) }));
      expect(readRows(small)).toBe(10);
      expect(screen.queryByText(/more lines/)).toBeNull();
      expect(small.querySelector('[data-reveal-sentinel]')).toBeNull();
    } finally { io.restore(); }
  });

  it.each([
    ['Bash', { command: 'x' }, (i: number) => `output line ${i}`],
    ['Glob', { pattern: '**/*.ts' }, (i: number) => `/repo/src/file${i}.ts`],
    ['Grep', { pattern: 'x', output_mode: 'content' }, (i: number) => `/repo/src/f${i % 50}.ts:${i}:const x = ${i}`],
  ])('%s: a big response is split once however many times the card re-renders', (name, input, f) => {
    const response = lines(5000, f);
    const real = String.prototype.split;
    let n = 0;
    vi.spyOn(String.prototype, 'split').mockImplementation(function (this: string, ...args: any[]) {
      if (args[0] === '\n' && String(this).length === response.length) n++;
      return (real as any).apply(this, args);
    });
    const t = T2(name, input, { response });
    const el = () => <ChatProvider><ToolBody tool={t} sessionId="s1" /></ChatProvider>;
    const { rerender } = render(el());
    const afterFirst = n;
    for (let i = 0; i < 5; i++) rerender(el());
    expect(n).toBe(afterFirst);
    if (name === 'Bash') {
      fireEvent.click(screen.getByText(/5,000 lines/i));
      expect(screen.getByTestId('command-output').textContent).toContain('output line 0');
      fireEvent.click(screen.getByText(/5,000 lines/i));
      expect(screen.queryByTestId('command-output')).toBeNull();
      expect(n).toBe(afterFirst);
    }
  });

  it('command output is closed until opened, then fills its box 200 lines at a time', () => {
    const io = installFiringIntersectionObserver();
    try {
      const c = body(T2('Bash', { command: 'seq 5000' }, { response: lines(5000, (i) => `out ${i}`) }));
      expect(c.textContent).not.toContain('out 0');
      fireEvent.click(screen.getByText(/5,000 lines/i));
      const shown = () => screen.getByTestId('command-output').querySelectorAll('.step-output-line').length;
      expect(shown()).toBe(200);
      act(() => io.fireAll());
      expect(shown()).toBe(400);
    } finally { io.restore(); }
  });

  it("a connected service's result is shown exactly as it came", () => {
    const c = body(T2('mcp__files__where', { name: 'notes' }, { response: 'Saved to C:\\new\\temp' }));
    expect(c.textContent).toContain('C:\\new\\temp');
  });

  // Tool inputs are unknown JSON from the model: an object survives `x || ''` and then crashes a string
  // method or prints as a React child. Each row mounts the real card: its one-line header AND its opened
  // body must neither crash nor print "[object Object]"; the well-formed parts still show.
  const bad = { bad: true };
  it.each([
    ['Grep', { pattern: bad, glob: bad, path: bad }, { response: 'src/a.ts\nsrc/b.ts' }, 'src/a.ts'],
    ['Grep', { pattern: 'foo', glob: bad, type: 42 }, {}, 'foo'],
    ['Glob', { pattern: bad, path: bad }, { response: 'src/a.ts' }, 'src/a.ts'],
    ['Edit', { file_path: bad, old_string: bad, new_string: bad }, {}, undefined],
    ['Bash', { command: bad }, {}, undefined],
    ['Read', { file_path: bad, offset: bad, limit: bad }, {}, undefined],
    ['WebFetch', { url: bad, prompt: bad }, {}, undefined],
    ['TaskUpdate', { taskId: bad, subject: bad, status: 'completed' }, {}, undefined],
    ['Agent', { description: bad, subagent_type: bad, prompt: bad }, {}, 'general-purpose'],
    ['AskUserQuestion', { questions: [{ header: bad, question: 'Pick one' }] }, {}, undefined],
    ['TodoWrite', { todos: [{ content: bad, status: 'pending' }, { content: 'real item', activeForm: bad, status: 'in_progress' }] }, {}, 'real item'],
    ['TodoWrite', { todos: bad }, {}, undefined],
  ])('a malformed %s call (#%#) never crashes or leaks object text', (name, input, extra, survives) => {
    const { container } = mount(T2(name, input, extra));
    expect(container.textContent).not.toContain('[object Object]');
    expandCard();
    for (const bit of ['[object Object]', 'NaN']) expect(container.textContent).not.toContain(bit);
    if (survives) expect(container.textContent).toContain(survives);
  });

  // Real shapes (Claude Code 2.1.336): the launch receipt is a note to the model; the result is the script's return
  // value, JSON-encoded, from the workflow's task notification. The raw script and receipt must never be the card.
  describe('a Claude Code Workflow card', () => {
    const SCRIPT = "export const meta = { name: 'demo-wf', description: 'Two quick checks', phases: [{ title: 'Check' }] }\nreturn { ok: true }";
    const RECEIPT = 'Workflow launched in background. Task ID: w0jp1p0s1\nTranscript dir: /tmp/x\nRun ID: wf_b5cf32f6-95c';
    const wf = (ccBackground?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      T2('Workflow', { script: SCRIPT }, { response: RECEIPT, ...(ccBackground ? { ccBackground } : {}), ...extra });

    it('shows its result when it ends and, for a list of short named answers, reads it as a list rather than code', () => {
      const c = body(wf({ taskId: 'w0jp1p0s1', status: 'completed', result: '{"checks":["a passed","b passed"]}' }));
      expect(c.textContent).toContain('Two quick checks');
      expect(c.textContent).toContain('a passed');
      expect(c.textContent).not.toContain('Workflow launched in background');
      expect(c.textContent).not.toContain('export const meta');
      cleanup();
      const list = body(wf({ taskId: 'w0jp1p0s1', status: 'completed', result: '{"build":"Installer built","tests":"5,216 passed"}' }));
      expect(list.textContent).toContain('build');
      expect(list.textContent).toContain('Installer built');
      expect(list.textContent).not.toContain('{');
    });

    it('while it runs, shows its steps and a way to stop it, with the script one click away', () => {
      const c = body(wf({ taskId: 'w0jp1p0s1', status: 'running' }, { status: 'running' }));
      expect(c.textContent).toContain('Check');
      expect(screen.getByRole('button', { name: /stop/i })).toBeTruthy();
      expect(c.textContent).not.toContain('export const meta');
      fireEvent.click(screen.getByRole('button', { name: /script/i }));
      expect(c.textContent).toContain('export const meta');
    });

    it('while it waits for your OK, the card arrives open with every step it would run', () => {
      const { container } = mount(wf(undefined, { status: 'awaiting-approval', requestId: 'cc-1' }));
      // No expand click: the steps are what the user is agreeing to, not a folded Yes/No.
      expect(container.textContent).toContain('1. Check');
    });

    it('a stopped workflow with no result gives its own ending, not Claude Code\'s summary line', () => {
      const summary = 'Task "Two quick checks" was stopped by the user';
      const c = body(wf({ taskId: 'w0jp1p0s1', status: 'stopped', summary }));
      expect(c.textContent).not.toContain(summary);
      expect(c.textContent).not.toContain('Workflow launched in background');
    });
  });

  it('a comment card shows the file and the words, not the raw call or the answer written for the model', () => {
    const c = body(T2('mcp__youcoded-doc-comments-4cd5f4f7__AddComment', {
      path: '/a/essay.docx', text: 'Say when.', selector: { kind: 'text', selector: { exact: 'soon after' } },
    }, { response: 'ok' }));
    expect(c.textContent).toContain('essay.docx');
    expect(c.textContent).toContain('soon after');
    expect(c.textContent).toContain('Say when.');
    expect(c.textContent).not.toContain('selector');
    cleanup();
    const read = body(T2('ReadFileComments', { path: '/a/essay.docx' },
      { response: '1 comment(s) on essay.docx:\n\n[w-0] person:Assistant — open\n  "Say when."\n  replies:\n    (no replies)' }));
    expect(read.textContent).toContain('essay.docx');
    expect(read.textContent).not.toContain('w-0');
    expect(read.textContent).not.toContain('person:');
  });

  it('a legitimate offset of 0 still shows the range of a read (no falsy-zero trap)', () => {
    expect(openText(T2('Read', { file_path: '/a/b.ts', offset: 0, limit: 5 }))).toContain('0–4'); // offset 0, five lines: 0 to 4
  });
});

// ---- the one-line summaries -------------------------------------------------------
// WHY these stay tables: friendlyToolDisplay / buildToolGroupHeadline are pure text-from-data functions
// the card header and the collapsed group call; many shapes are only reachable by feeding them inputs a
// real run rarely produces (garbage from a provider).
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

  it('a malformed input falls back to the next valid field instead of printing the object', () => {
    const bad = { bad: true };
    expect(friendlyToolDisplay(tool('Grep', { pattern: 'foo', glob: bad, path: '/a/b' })).detail).toMatch(/foo.*\bb\b/);
    expect(friendlyToolDisplay(tool('Grep', { pattern: 'foo', type: 42 })).detail).not.toContain('42');
    expect(friendlyToolDisplay(tool('Read', { file_path: '/a/b.ts', offset: bad, limit: bad })).detail).toContain('b.ts'); // rows show the file NAME
    const q = friendlyToolDisplay(tool('AskUserQuestion', { questions: [{ header: bad, question: 'Pick one' }] }));
    expect(q.detail).toContain('Pick one');
    expect(q.label).not.toContain('[object Object]');
    expect(friendlyToolDisplay(tool('Skill', { skill: bad })).label).not.toContain('[object Object]');
    // a leading "**/" is trimmed from a glob's summary
    const g = friendlyToolDisplay(tool('Glob', { pattern: '**/*.ts' })).detail;
    expect(g).toContain('*.ts');
    expect(g).not.toContain('**');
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

    // A message to another of Claude's own sessions is told apart by Claude Code's result (or a socket address),
    // never by the name alone: a named helper must keep reading as a helper.
    it('SendMessage to another session names that session (your title when you have one) and is never counted as a sub-agent note; a named helper stays a helper', () => {
      const result = '{"success":true,"message":"summary -> youcoded-dev-5f (another Claude session on this machine; in that session\'s inbox, not yet read by its Claude)"}';
      const sent = card('SendMessage', { to: 'youcoded-dev-5f', summary: 'Agree the boundary', message: 'long text' }, { response: result });
      const helper = card('SendMessage', { to: 'researcher', message: 'also check X' }, { response: '{"success":true,"message":"Message queued for delivery to researcher at its next tool round."}' });
      const toSession = friendlyToolDisplay(sent);
      expect(toSession.label).toContain('youcoded-dev-5f');
      expect(toSession.detail).toContain('Agree the boundary');
      expect(toSession.label).not.toBe(friendlyToolDisplay(helper).label);
      expect(friendlyToolDisplay(helper).label).not.toContain('session');
      // Your own title wins, and what became of the message shows once it is known.
      const titled = friendlyToolDisplay(sent, { peer: { title: 'Mesh build' } });
      expect(titled.label).toContain('Mesh build');
      expect(titled.label).not.toContain('youcoded-dev-5f');
      const held = friendlyToolDisplay(sent, { peer: { title: 'Mesh build', delivery: 'held' } }).detail;
      const declined = friendlyToolDisplay(sent, { peer: { delivery: 'declined' } }).detail;
      expect(held).toContain(PEER_DELIVERY_WORDS.held);
      expect(declined).toContain(PEER_DELIVERY_WORDS.declined);
      expect(held).not.toBe(declined);
      // An untitled socket address never shows the path.
      const byAddress = card('SendMessage', { to: 'uds:/run/user/1000/cc-socks/5198.sock', message: 'hi' }, { response: result });
      expect(friendlyToolDisplay(byAddress).label).not.toContain('cc-socks');
      expect(friendlyToolDisplay(byAddress, { peer: { delivery: 'delivered' } }).label).not.toContain('cc-socks');
      // The collapsed group says so too, and never calls it a sub-agent.
      const group = buildToolGroupHeadline([sent, card('Read', { file_path: '/a.ts' })]);
      expect(group).not.toMatch(/sub-agent|helper|note/i);
      expect(group).not.toBe(buildToolGroupHeadline([helper, card('Read', { file_path: '/a.ts' })]));
    });

    it('ListAgents reads as looking up your other sessions, not a bare tool name, and differs while it runs', () => {
      const done = friendlyToolDisplay(card('ListAgents', {})).label;
      const running = friendlyToolDisplay(card('ListAgents', {}, { status: 'running' })).label;
      expect(done).not.toContain('ListAgents');
      expect(running).not.toContain('ListAgents');
      expect(running).not.toBe(done);
    });

    it('TaskStop / TaskOutput / BashOutput / KillShell name what they act on; a failed stop does not claim it stopped', () => {
      expect(friendlyToolDisplay(card('TaskStop', { task_id: 'b1' }), { targetLabel: 'Start the dev server' }).label).toContain('Start the dev server');
      const stopped = friendlyToolDisplay(card('TaskStop', { task_id: 'b1' }, { response: '{"message":"Successfully stopped task: b1 (Fetch the ROM seed)","task_id":"b1"}' })).label;
      expect(stopped).toContain('Fetch the ROM seed');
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
      expect(friendlyToolDisplay(card('ScheduleWakeup', { delaySeconds: 180, reason: 'waiting on CI' })).label).toMatch(/\b3\b/); // bucketed into minutes
      expect(friendlyToolDisplay(card('ScheduleWakeup', { stop: true })).label).not.toBe(friendlyToolDisplay(card('ScheduleWakeup', { delaySeconds: 180, reason: 'x' })).label);
      expect(friendlyToolDisplay(card('Workflow', { script: "export const meta = {\n  name: 'deep-research'," })).detail).toContain('deep-research');
      // A script without an exported meta block still shows its name.
      expect(friendlyToolDisplay(card('Workflow', { script: "const meta = { name: 'quick-check' }" })).detail).toContain('quick-check');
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
