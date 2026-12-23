// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { dispatchSlashCommand, type DispatcherCallbacks } from '../src/renderer/state/slash-command-dispatcher';
import { dispatchSlash as dispatchModelCommand } from './helpers/dispatch-slash-command';
import { routeSlashResult } from '../src/renderer/state/native-slash-actions';
import { YOUCODED_COMMANDS, expandWithAliases } from '../src/main/youcoded-commands';
import { CC_BUILTIN_COMMANDS } from '../src/main/cc-builtin-commands';
import { ANDROID_LOCAL_CAPABILITIES } from '../src/shared/capabilities';
// A screen whose host keeps no session record and reads its own terminal (an older computer).
const NO_RECORD_SCREEN = { ...ANDROID_LOCAL_CAPABILITIES, sessionRecord: false };
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState } from '../src/renderer/state/chat-types';

// Regression guard for the "Contemplating…" spinner that never stops after
// typing `/model opus` (or `/fast on`, `/effort high`) into chat.
//
// Root cause: `/model`, `/fast` and `/effort` are answered by Claude Code
// LOCALLY — no API call, so the transcript never gets an `assistant` line and
// TRANSCRIPT_TURN_COMPLETE never fires. Before this fix, an arg'd command
// returned `{ handled: false }`, which InputBar treats exactly like plain
// text: it dispatches USER_PROMPT (isThinking: true) and nothing ever clears
// it. See slash-command-dispatcher.ts's `/model`/`/fast`/`/effort` case for
// the full story.
// These pin what a screen draws ITSELF; a host with a record draws the divider from the host's event instead (tests/session-live-two-screens.test.ts),
// so they run as a screen whose host has none (one-core R5-4a).
beforeEach(() => { (window as any).claude = { capabilities: NO_RECORD_SCREEN }; });
afterEach(() => { delete (window as any).claude; });

describe('dispatchSlashCommand — typed /model <alias> never falls through to a chat turn', () => {
  it('a recognized alias is fully intercepted: no alsoSendToPty, no passthrough', () => {
    const onModelSwitchCommand = vi.fn().mockReturnValue('sent');
    const dispatch = vi.fn();
    const r = dispatchModelCommand('/model opus', { onModelSwitchCommand }, dispatch);

    expect(onModelSwitchCommand).toHaveBeenCalledWith('opus[1m]');
    // The critical assertion: `handled: true` with NO alsoSendToPty means
    // InputBar's CC/PTY passthrough (the USER_PROMPT/isThinking path) never
    // runs for this command.
    expect(r).toEqual({ handled: true });
  });

  it('a sent switch draws nothing itself: the divider comes from the /model line Claude Code records', () => {
    const dispatch = vi.fn();
    expect(dispatchModelCommand('/model opus', { onModelSwitchCommand: () => 'sent' }, dispatch)).toEqual({ handled: true });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('a refused send (turn in flight) is swallowed, not sent as a chat message', () => {
    const dispatch = vi.fn();
    const r = dispatchModelCommand('/model opus', { onModelSwitchCommand: () => 'blocked' }, dispatch);
    // Still handled:true (swallowed) — App.tsx already toasted the refusal.
    expect(r).toEqual({ handled: true });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('an ineligible session (native/shell) falls back to the old passthrough, unchanged', () => {
    const dispatch = vi.fn();
    const r = dispatchModelCommand('/model opus', { onModelSwitchCommand: () => 'ineligible' }, dispatch);
    expect(r).toEqual({ handled: false });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('an argument naming no known model family falls back to the old passthrough, unchanged', () => {
    // claudeAliasForModelId matches on family word (substring), so a raw dated
    // id like "claude-opus-4-1-..." DOES resolve (to 'opus[1m]') — that's
    // correct, not this case. This is for input with no family word at all.
    const onModelSwitchCommand = vi.fn();
    const r = dispatchModelCommand('/model gpt-4-turbo', { onModelSwitchCommand });
    expect(onModelSwitchCommand).not.toHaveBeenCalled();
    expect(r).toEqual({ handled: false });
  });

  it('no callback wired at all falls back to the old passthrough, unchanged', () => {
    const r = dispatchModelCommand('/model opus', {});
    expect(r).toEqual({ handled: false });
  });

  it('bare /model (no args) still opens the picker, unaffected by this change', () => {
    const onOpenModelPicker = vi.fn();
    const r = dispatchModelCommand('/model', { onOpenModelPicker });
    expect(onOpenModelPicker).toHaveBeenCalledOnce();
    expect(r).toEqual({ handled: true });
  });
});

describe('dispatchSlashCommand — typed /fast and /effort with an argument route straight to the PTY', () => {
  it('/fast on is fully handled via alsoSendToPty, not a chat turn', () => {
    const r = dispatchModelCommand('/fast on');
    expect(r).toEqual({ handled: true, alsoSendToPty: '/fast on\r' });
  });

  it('/effort high is fully handled via alsoSendToPty, not a chat turn', () => {
    const r = dispatchModelCommand('/effort high');
    expect(r).toEqual({ handled: true, alsoSendToPty: '/effort high\r' });
  });
});

describe('chatReducer — MODEL_SWITCH_MARKER', () => {
  it('appends a thin divider (never touches isThinking)', () => {
    let state: ChatState = new Map();
    state = chatReducer(state, { type: 'SESSION_INIT', sessionId: 'sess-1' });
    const before = state.get('sess-1')!.isThinking;

    state = chatReducer(state, {
      type: 'MODEL_SWITCH_MARKER',
      sessionId: 'sess-1',
      markerId: 'model-switch-1',
      timestamp: 1000,
      label: 'Model switched to Opus',
    });

    const session = state.get('sess-1')!;
    expect(session.isThinking).toBe(before); // untouched, unlike USER_PROMPT
    const entry = session.timeline.at(-1);
    expect(entry).toEqual({
      kind: 'system-marker',
      marker: { id: 'model-switch-1', timestamp: 1000, label: 'Model switched to Opus', variant: 'model' },
    });
  });
});

// `/copy` says "Copied to clipboard" only when something was copied (a denied write, or no
// navigator.clipboard over plain http, must not read as success).
describe('/copy reports what actually happened', () => {
  // The smallest session buildCopyPayload reads: one assistant turn, no code blocks,
  // so /copy takes its single-block branch (the one that toasted).
  const SESSION = {
    timeline: [{ kind: 'assistant-turn', turnId: 't1' }],
    assistantTurns: new Map([
      ['t1', { id: 't1', segments: [{ type: 'text', content: 'The answer is 42.' }], stopReason: null, model: null, usage: null, anthropicRequestId: null }],
    ]),
  };

  function copy(onToast: (msg: string) => void) {
    return dispatchSlashCommand({
      raw: '/copy',
      sessionId: 'sess-1',
      view: 'chat',
      files: [],
      dispatch: () => {},
      timeline: [],
      callbacks: { onToast, getSessionState: () => SESSION },
      deferUiEffectsToRuntime: false,
    } as any);
  }

  const original = { clipboard: Object.getOwnPropertyDescriptor(navigator, 'clipboard'), exec: (document as any).execCommand };

  function setClipboard(value: unknown) {
    Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
  }
  function setExecCommand(result: boolean) {
    (document as any).execCommand = vi.fn(() => result);
  }

  beforeEach(() => { setExecCommand(false); });
  afterEach(() => {
    if (original.clipboard) Object.defineProperty(navigator, 'clipboard', original.clipboard);
    else delete (navigator as any).clipboard;
    (document as any).execCommand = original.exec;
  });

  it('a copy the clipboard refused does not say "Copied to clipboard"', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('Document is not focused.')) });
    const onToast = vi.fn();
    copy(onToast);

    // The failure wording is deliberate.
    await vi.waitFor(() => expect(onToast).toHaveBeenCalledWith("Couldn't copy — please try again."));
    expect(onToast).not.toHaveBeenCalledWith('Copied to clipboard');
  });

  it('a copy that worked still says so', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const onToast = vi.fn();
    copy(onToast);

    await vi.waitFor(() => expect(onToast).toHaveBeenCalledWith('Copied to clipboard'));
    expect(writeText).toHaveBeenCalledWith('The answer is 42.');
  });

  it('a remote browser with no clipboard API copies through the fallback instead of throwing', async () => {
    setClipboard(undefined);
    setExecCommand(true);
    const onToast = vi.fn();

    expect(() => copy(onToast)).not.toThrow();
    await vi.waitFor(() => expect(onToast).toHaveBeenCalledWith('Copied to clipboard'));
  });
});


// The drawer hides commands marked runsIn 'claude-code' in built-in chats; each mark is checked against the
// dispatcher's real route so it cannot drift.
describe('commands offered in a built-in chat match what the dispatcher does there', () => {
  const callbacks: DispatcherCallbacks = {
    onResumeCommand: () => {}, onOpenPreferences: () => {}, onOpenModelPicker: () => {}, onToast: () => {},
    getUsageSnapshot: () => ({ contextTokens: 1 } as any), getSessionState: () => undefined,
    onModelSwitchCommand: () => 'ineligible',
  };
  /** 'both' when the command does something in a built-in chat; 'claude-code' when it can only be forwarded to a terminal or a skill lookup. */
  function runsInBuiltInChat(raw: string): 'claude-code' | 'both' {
    const result = dispatchSlashCommand({ raw, sessionId: 's1', view: 'chat', files: [], dispatch: () => {}, timeline: [], callbacks, deferUiEffectsToRuntime: true });
    const route = routeSlashResult('native', result);
    if (route.via === 'native') return route.action.kind === 'invoke-skill' ? 'claude-code' : 'both';
    return route.via === 'none' ? 'both' : 'claude-code';
  }

  it('every YouCoded command carries a mark, and the mark is what the dispatcher does with it', () => {
    for (const entry of expandWithAliases(YOUCODED_COMMANDS)) {
      expect(entry.runsIn, `${entry.name} has no runsIn mark`).toBeDefined();
      expect(runsInBuiltInChat(entry.name), `${entry.name}: runsIn says ${entry.runsIn}`).toBe(entry.runsIn);
    }
  });

  it('every Claude Code panel command is marked claude-code and has no route of its own in a built-in chat', () => {
    for (const entry of CC_BUILTIN_COMMANDS) {
      expect(entry.runsIn, entry.name).toBe('claude-code');
      expect(runsInBuiltInChat(entry.name), entry.name).toBe('claude-code');
    }
  });
});

describe('dispatchSlashCommand — a command word ended by a new line', () => {
  it('is a message, not a built-in command: running /clear would throw the rest of the message away', () => {
    for (const raw of ['/clear\nkeep these words', '/compact\nkeep these words']) {
      const dispatch = vi.fn();
      expect(dispatchModelCommand(raw, {}, dispatch)).toEqual({ handled: false });
      expect(dispatch).not.toHaveBeenCalled();
    }
  });

  it('still names a skill, with the following lines as its arguments', () => {
    expect(dispatchModelCommand('/summarize\nthe notes')).toEqual({ handled: false, nativeAction: { kind: 'invoke-skill', skill: 'summarize', args: 'the notes' } });
  });
});
