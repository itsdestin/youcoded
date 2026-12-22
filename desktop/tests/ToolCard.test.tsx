// @vitest-environment jsdom
// The permission and question cards of a waiting tool: unconfirmed answers, stray Enter, and the
// Always-allow confirm. Each section keeps its own window.claude fake.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import PromptCard from '../src/renderer/components/PromptCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { CardKeysLiveContext } from '../src/renderer/state/card-keys-context';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { Dialog } from '../src/renderer/components/ui/Dialog';
import type { ToolCallState } from '../src/shared/types';
import type { InteractivePrompt } from '../src/renderer/state/chat-types';

/** An answer with no reply is not an "expired" request. Over remote access a rejected respondToPermission
 *  is a timeout that may have run, so the card stays answerable and says it could not be confirmed.
 *  `delivered === false` (host says closed) still expires. */
describe('an answer with no reply', () => {
  let respond: ReturnType<typeof vi.fn>;
  let broadcast: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    respond = vi.fn();
    broadcast = vi.fn();
    (window as any).claude = { session: { respondToPermission: respond }, remote: { broadcastAction: broadcast } };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  const TIMEOUT = new Error('Request permission:respond timed out');
  const expiredWasBroadcast = () =>
    broadcast.mock.calls.some(([action]) => action?.type === 'PERMISSION_EXPIRED');

  const bashAsk = (): ToolCallState => ({
    id: 'tool-b',
    toolName: 'Bash',
    input: { command: 'ls' },
    status: 'awaiting-approval',
    requestId: 'req-1',
  } as unknown as ToolCallState);

  const questionAsk = (): ToolCallState => ({
    id: 'tool-q',
    toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Blue' }, { label: 'Red' }] }] },
    status: 'awaiting-approval',
    requestId: 'req-q',
  } as unknown as ToolCallState);

  const renderCard = (tool: ToolCallState) => render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>);

  describe('approval card — an unanswered reply keeps the request answerable', () => {
    it('a Yes that got no reply is not marked expired, and says it could not be confirmed', async () => {
      respond.mockRejectedValue(TIMEOUT);
      renderCard(bashAsk());
      fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

      expect(await screen.findByText(/couldn.t confirm/i)).toBeInTheDocument();
      expect(expiredWasBroadcast()).toBe(false);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Yes' })).toBeEnabled());
    });

    it('a request the host says is already closed still expires', async () => {
      respond.mockResolvedValue(false);
      renderCard(bashAsk());
      fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

      await waitFor(() => expect(expiredWasBroadcast()).toBe(true));
      expect(screen.queryByText(/couldn.t confirm/i)).toBeNull();
    });
  });

  describe('approval card — a refused answer', () => {
    it('shows the host\'s reason and stays answerable', async () => {
      respond.mockRejectedValue(Object.assign(new Error('no'), { refusal: 'that scope is not offered' }));
      renderCard(bashAsk());
      fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

      expect(await screen.findByText(/that scope is not offered/)).toBeInTheDocument();
      expect(expiredWasBroadcast()).toBe(false);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Yes' })).toBeEnabled());
    });
  });

  describe('question card — same rule', () => {
    it('a Submit that got no reply is not marked expired, and says it could not be confirmed', async () => {
      respond.mockRejectedValue(TIMEOUT);
      renderCard(questionAsk());
      fireEvent.click(screen.getByRole('button', { name: /^Blue/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

      expect(await screen.findByText(/couldn.t confirm/i)).toBeInTheDocument();
      expect(expiredWasBroadcast()).toBe(false);
    });
    it('a Dismiss that got no reply says it could not be confirmed', async () => {
      respond.mockRejectedValue(TIMEOUT);
      renderCard(questionAsk());
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

      expect(await screen.findByText(/couldn.t confirm/i)).toBeInTheDocument();
      expect(expiredWasBroadcast()).toBe(false);
    });
    it('a Submit the host says is already closed still expires', async () => {
      respond.mockResolvedValue(false);
      renderCard(questionAsk());
      fireEvent.click(screen.getByRole('button', { name: /^Blue/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

      await waitFor(() => expect(expiredWasBroadcast()).toBe(true));
    });
    it('a second Submit clears the "couldn\'t confirm" line while it is in flight (code review F8)', async () => {
      respond.mockRejectedValueOnce(TIMEOUT).mockReturnValueOnce(new Promise(() => {}));
      renderCard(questionAsk());
      fireEvent.click(screen.getByRole('button', { name: /^Blue/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText(/couldn.t confirm/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(screen.queryByText(/couldn.t confirm/i)).toBeNull());
    });
  });
});

/** A stray Enter must never answer a card the user is not looking at or save an Always-allow rule: every
 *  open chat stays mounted with waiting cards listening on `window`, and the composer idle-blurs. */
describe('a stray Enter', () => {
  const respondToPermission = vi.fn().mockResolvedValue(true);

  beforeEach(() => {
    respondToPermission.mockClear();
    (window as any).claude = { session: { respondToPermission }, remote: { broadcastAction: vi.fn() } };
  });
  afterEach(cleanup);

  const nativeAsk = (over: Partial<ToolCallState>): ToolCallState => ({
    id: 'tool-1',
    status: 'awaiting-approval',
    requestId: 'native-abc123',
    ...over,
  } as ToolCallState);

  // The command from the reported screenshot — it yields two grant widths, so
  // Always allow routes through the confirm.
  const bashAsk = () => nativeAsk({
    toolName: 'Bash',
    input: { command: 'python3 scripts/ui-review/review-cards.py serve docs/x.json --no-build --port 4791 --timeout 180' },
  });
  // No grant options and not deny-listed — Always allow responds with no confirm.
  const writeAsk = () => nativeAsk({ toolName: 'Write', input: { file_path: '/tmp/x.txt', content: 'hi' } });

  function mount(tool: ToolCallState, onScreen: boolean) {
    return render(
      <ChatProvider>
        <CardKeysLiveContext.Provider value={onScreen}>
          <ToolCard sessionId="s1" tool={tool} />
        </CardKeysLiveContext.Provider>
      </ChatProvider>,
    );
  }

  const pressEnterOnBody = () => fireEvent.keyDown(document.body, { key: 'Enter' });

  describe('a permission card in a chat that is not on screen', () => {
    it('ignores Enter — no confirm opens on a Bash ask', () => {
      mount(bashAsk(), false);
      pressEnterOnBody();
      expect(screen.queryByText(/Always allow this/)).toBeNull();
      expect(respondToPermission).not.toHaveBeenCalled();
    });

    it('ignores Enter — nothing is sent for a non-Bash ask', async () => {
      mount(writeAsk(), false);
      pressEnterOnBody();
      // Give a wrongly-fired async respond the chance to land before asserting none did.
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      expect(respondToPermission).not.toHaveBeenCalled();
    });
  });

  describe('a permission card in the chat on screen', () => {
    it('ignores an Enter the composer already handled', () => {
      // Stands in for InputBar: it sends on Enter and marks the event handled.
      const composer = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };
      window.addEventListener('keydown', composer);
      try {
        mount(writeAsk(), true);
        pressEnterOnBody();
      } finally {
        window.removeEventListener('keydown', composer);
      }
      expect(respondToPermission).not.toHaveBeenCalled();
    });

    it('ignores Enter while a popup is open over the chat', async () => {
      // Enter in a popup must not answer the card behind it.
      render(
        <EscCloseProvider>
          <ChatProvider>
            <CardKeysLiveContext.Provider value>
              <ToolCard sessionId="s1" tool={writeAsk()} />
            </CardKeysLiveContext.Provider>
          </ChatProvider>
          <Dialog open onClose={() => {}} title="Session details" noScreen="test"><p>a popup</p></Dialog>
        </EscCloseProvider>,
      );
      pressEnterOnBody();
      await new Promise((r) => setTimeout(r, 0));
      expect(respondToPermission).not.toHaveBeenCalled();
    });

    it('answers an unhandled Enter with a one-time Yes, never Always allow', async () => {
      mount(writeAsk(), true);
      pressEnterOnBody();
      await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
      const [, decision] = respondToPermission.mock.calls[0];
      expect(decision).toEqual({ decision: { behavior: 'allow' } });
      expect(decision).not.toHaveProperty('updatedPermissions');
    });

    it('still reaches Always allow deliberately: one arrow press, then Enter', () => {
      mount(bashAsk(), true);
      fireEvent.keyDown(document.body, { key: 'ArrowRight' });
      pressEnterOnBody();
      expect(screen.queryByText(/Always allow this/)).not.toBeNull();
    });
  });

  describe('a Claude Code prompt card', () => {
    const prompt = (): InteractivePrompt => ({
      promptId: 'p1',
      title: 'Pick one',
      description: '',
      buttons: [{ label: 'First', input: '1' }, { label: 'Second', input: '2' }],
    } as InteractivePrompt);

    function mountPrompt(onScreen: boolean) {
      const onSelect = vi.fn();
      render(
        <CardKeysLiveContext.Provider value={onScreen}>
          <PromptCard prompt={prompt()} sessionId="s1" onSelect={onSelect} />
        </CardKeysLiveContext.Provider>,
      );
      return onSelect;
    }

    it('in a hidden chat, ignores Enter and number keys', () => {
      const onSelect = mountPrompt(false);
      pressEnterOnBody();
      fireEvent.keyDown(document.body, { key: '2' });
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('in the chat on screen, still answers Enter', () => {
      const onSelect = mountPrompt(true);
      pressEnterOnBody();
      expect(onSelect).toHaveBeenCalledTimes(1);
    });
  });
});

/** The Always-allow confirm on deny-listed tools:
 *  1. "Nevermind, allow once" SENDS a plain allow, not just closes.
 *  2. It promises no Settings undo: there is no UI to remove a remembered rule. */
describe('Always-allow on a deny-listed tool', () => {
  const respondToPermission = vi.fn().mockResolvedValue(true);

  beforeEach(() => {
    respondToPermission.mockClear();
    (window as any).claude = { session: { respondToPermission }, remote: { broadcastAction: vi.fn() } };
  });

  // This suite mounts the same card repeatedly; auto-cleanup isn't configured
  // globally, so unmount explicitly or queries match prior tests' leftover DOM.
  afterEach(cleanup);

  const denyListedTool = (): ToolCallState => ({
    id: 'tool-1',
    toolName: 'Bash',
    input: { command: 'git worktree remove ../wt-grep && git branch -D fix/grep' },
    status: 'awaiting-approval',
    requestId: 'native-abc123',
    denyListed: true,
    // WHY the double cast: the fixture carries `id`, not ToolCallState's `toolUseId`,
    // exactly as it did while this section's file was excluded from type-checking;
    // the same cast the other sections' fixtures use keeps the card's input unchanged.
  } as unknown as ToolCallState);

  // Open the confirm the way a user does — the confirm has no standalone entry.
  function renderConfirm() {
    const utils = render(<ChatProvider><ToolCard tool={denyListedTool()} sessionId="s1" /></ChatProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    return utils;
  }

  describe('deny-listed always-allow confirm', () => {
    it('gates Always allow behind the confirm instead of responding immediately', () => {
      render(<ChatProvider><ToolCard tool={denyListedTool()} sessionId="s1" /></ChatProvider>);
      fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
      expect(respondToPermission).not.toHaveBeenCalled();
expect(screen.getByText(/Always allow this exact command/)).toBeTruthy();
    });

    it('states the project-scoped consequence (copy shared with the full-auto stop)', () => {
      renderConfirm();
      expect(
        screen.getByText("This can delete files or change published code, and you won't be asked again in this project."),
      ).toBeTruthy();
    });

    it('echoes the exact command the remembered rule will store', () => {
      renderConfirm();
      // harness-session.ts persists input.command verbatim as the rule pattern;
      // showing anything else would misstate the grant.
      expect(screen.getByText('git worktree remove ../wt-grep && git branch -D fix/grep')).toBeTruthy();
    });

    it('"Nevermind, allow once" sends a plain allow and remembers nothing', async () => {
      renderConfirm();
      fireEvent.click(screen.getByRole('button', { name: 'Nevermind, allow once' }));
      await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
      const [, decision] = respondToPermission.mock.calls[0];
      expect(decision).toEqual({ decision: { behavior: 'allow' } });
      // No updatedPermissions key at all — that array is what the broker reads as
      // "always" (permission-broker.ts), so its absence is the whole point.
      expect(decision).not.toHaveProperty('updatedPermissions');
    });

    it('"Always allow" sends the native always marker', async () => {
      renderConfirm();
      fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
      await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
      const [, decision] = respondToPermission.mock.calls[0];
      expect(decision.decision).toEqual({ behavior: 'allow' });
      expect(decision.updatedPermissions).toEqual(['native:always-allow']);
    });

    it('does not claim the grant can be undone in Settings', () => {
      renderConfirm();
      expect(screen.queryByText(/Settings/i)).toBeNull();
    });
  });
});

// Never fail silently: when YouCoded turned down an admin password request, the
// command's saved result carries a marked line, and the card explains it plainly.
describe('a refused admin password request', () => {
  afterEach(() => { cleanup(); });
  // A failed command keeps its text in `error` — the realistic shape of a refused sudo.
  const bash = (error: string): ToolCallState => ({
    toolUseId: 'tool-r', toolName: 'Bash', input: { command: 'sudo whoami' }, status: 'failed', error,
  } as unknown as ToolCallState);

  it('shows the plain explanation inside the opened card, and not on the folded card', () => {
    render(<ChatProvider><ToolCard tool={bash("sudo: no password was provided\n[YouCoded] The admin password request was refused because it could not be verified as coming from the system's sudo (reason: parent-not-sudo).")} sessionId="s1" /></ChatProvider>);
    // Folded like any failed command, nothing pinned on the header.
    expect(screen.queryByTestId('admin-refused-note')).toBeNull();
    fireEvent.click(screen.getByText('sudo whoami', { exact: false }).closest('button') ?? screen.getAllByRole('button')[0]);
    expect(screen.getByTestId('admin-refused-note')).toHaveTextContent("YouCoded couldn't confirm this password request came from your computer's admin program");
  });

  it('shows nothing extra for an ordinary failed sudo', () => {
    render(<ChatProvider><ToolCard tool={bash('sudo: a password is required')} sessionId="s1" /></ChatProvider>);
    expect(screen.queryByTestId('admin-refused-note')).toBeNull();
  });
});
