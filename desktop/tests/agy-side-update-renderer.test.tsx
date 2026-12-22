// @vitest-environment jsdom
// The renderer side of `agy:side-update` (slice 2b): the store, the two chat notes, the command drawer's own list, the status-bar chips, the
// context popup wording, the runtime label, and that no Antigravity chat shows PTY-only UI.
import { createDrawerFilterStore } from '../src/renderer/state/drawer-filter-store';
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, act, fireEvent } from '@testing-library/react';
import { reduceAgySide, applyAgySideUpdate, getAgySide, useAgySide, resetAgySideForTests, forgetAgySide, agyModeWords } from '../src/renderer/state/agy-side-store';
import { handleAgySideUpdate, agyCommandEntries, contextRestoredLabel, planLabel, QUESTION_SKIPPED_LABEL, AGY_COMMAND_EVENT } from '../src/renderer/state/agy-side-feed';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { sessionRuntimeLabel } from '../src/renderer/components/header/session-runtime-label';
import { modelChipFor, supportsAliasCycling } from '../src/renderer/components/model-chip';
import { commandOfferedIn } from '../src/renderer/utils/drawer-availability';
import { previewLaneFor, providerLabel } from '../src/shared/chatsearch-refs';
import { isClaudeCode, PROVIDER_CAPS } from '../src/shared/session-capabilities';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import StatusBar from '../src/renderer/components/StatusBar';
import CommandDrawer from '../src/renderer/components/CommandDrawer';
import { makeDraftToken } from '../src/renderer/components/context-menu/compose-ref';
import InputBar from '../src/renderer/components/InputBar';
import { runSettingsCommand, type SettingsCommandDeps } from '../src/renderer/state/run-settings-command';

vi.mock('../src/renderer/state/skill-context', () => ({
  useSkills: () => ({ drawerSkills: [], drawerCommands: [{ name: '/clear', description: 'Claude clear', source: 'youcoded', clickable: true }, { name: '/config', description: 'Preferences', source: 'youcoded', clickable: true }], favorites: [], setFavorite: vi.fn(), chips: [], quickChips: [], installed: [], refreshCommands: () => {} }),
}));
vi.mock('../src/renderer/state/marketplace-context', () => ({ useMarketplace: () => ({ skillEntries: [] }) }));

const S = 'agy-1';
beforeEach(() => {
  resetAgySideForTests();
  (window as any).localStorage = { _s: {} as Record<string, string>, getItem(k: string) { return this._s[k] ?? null; }, setItem(k: string, v: string) { this._s[k] = v; }, removeItem(k: string) { delete this._s[k]; } };
  (window as any).claude = { tags: { list: async () => [] }, session: { getMeta: async () => ({}) }, on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} } };
});
afterEach(() => { cleanup(); });

describe('the side store', () => {
  it('keeps live context usage (used/size)', () => {
    applyAgySideUpdate({ sessionId: S, update: { kind: 'usage', used: 9927, size: 1048576 } });
    expect(getAgySide(S).usage).toEqual({ used: 9927, size: 1048576 });
  });
  it('keeps the agent\'s commands and its own mode id; ignores the updates that are only a line in the chat, and kinds it does not know', () => {
    const e = (update: any) => applyAgySideUpdate({ sessionId: S, update });
    e({ kind: 'commands', commands: [{ name: 'goal', description: 'Run until done' }] });
    e({ kind: 'mode', currentModeId: 'accept-edits' });
    e({ kind: 'plan', entries: [{ content: 'Read the file' }] });
    e({ kind: 'unknown', updateKind: 'x' });
    const s = getAgySide(S);
    expect(s.commands.map((c) => c.name)).toEqual(['goal']);
    expect(s.modeId).toBe('accept-edits');
    expect(Object.keys(s).sort()).toEqual(['commands', 'modeId']);
  });
  it('keeps the family, level and level list agy reported, replacing them whole on the next report, and forgets them with the chat', () => {
    const lv = (value: string, name: string) => ({ value, name });
    applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'a', name: 'A' }, level: lv('high', 'High'), levels: [lv('low', 'Low'), lv('high', 'High')] } });
    expect(getAgySide(S).config).toEqual({ family: { id: 'a', name: 'A' }, level: lv('high', 'High'), levels: [lv('low', 'Low'), lv('high', 'High')] });
    applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'o', name: 'O' }, levels: [] } });
    expect(getAgySide(S).config).toEqual({ family: { id: 'o', name: 'O' }, levels: [] }); // no stale level survives
    forgetAgySide(S);
    expect(getAgySide(S).config).toBeUndefined();
  });
  it('an unchanged update returns the same object (no redraw)', () => {
    const s0 = reduceAgySide({ commands: [] }, { kind: 'mode', currentModeId: 'plan' });
    expect(reduceAgySide(s0, { kind: 'mode', currentModeId: 'plan' })).toBe(s0);
  });
  it('shows a mode in its own words', () => {
    expect(agyModeWords('accept-edits')).toBe('Accept edits');
    expect(agyModeWords('default')).toBe('Default');
  });
  it('a chat\'s hook re-renders only for that chat', () => {
    let renders = 0;
    function Probe() { renders++; useAgySide('other'); return null; }
    render(<Probe />);
    const before = renders;
    act(() => applyAgySideUpdate({ sessionId: S, update: { kind: 'mode', currentModeId: 'plan' } }));
    expect(renders).toBe(before); // state of ANOTHER chat is the shared empty object: no new snapshot
  });
});

describe('the quiet chat notes', () => {
  const run = (update: any) => { let st = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S } as any); const dispatch = (a: any) => { st = chatReducer(st, a); }; handleAgySideUpdate({ sessionId: S, update }, dispatch, () => 5); return st.get(S)!; };
  const notes = (s: any) => s.timeline.filter((e: any) => e.kind === 'system-marker').map((e: any) => e.marker.label);
  it('context-restored is one note with the two counts, and no history is replayed', () => {
    const s = run({ kind: 'context-restored', included: 12, omitted: 3 });
    expect(notes(s)).toEqual([contextRestoredLabel(12, 3)]);
    expect(s.timeline.filter((e: any) => e.kind === 'user')).toHaveLength(0);
  });
  it('the plan is one plain note, replaced in place when agy revises it', () => {
    let st = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S } as any);
    const dispatch = (a: any) => { st = chatReducer(st, a); };
    handleAgySideUpdate({ sessionId: S, update: { kind: 'plan', entries: [{ content: 'one' }, { content: 'two' }] } }, dispatch, () => 1);
    handleAgySideUpdate({ sessionId: S, update: { kind: 'plan', entries: [{ content: 'one' }, { content: 'three' }] } }, dispatch, () => 2);
    expect(notes(st.get(S))).toEqual(['Plan: one · three']);
    expect(planLabel([])).toBeNull();
  });
  it('a plan written after Clear is a new note below the line; the one above keeps its words', () => {
    let st = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S } as any);
    const dispatch = (a: any) => { st = chatReducer(st, a); };
    const plan = (content: string, at: number) => handleAgySideUpdate({ sessionId: S, update: { kind: 'plan', entries: [{ content }] } }, dispatch, () => at);
    plan('old', 1);
    dispatch({ type: 'CLEAR_TIMELINE', sessionId: S, markerId: 'clear-u1', timestamp: 2 });
    plan('new', 3);
    plan('newer', 4);
    expect(notes(st.get(S))).toEqual(['Plan: old', expect.stringMatching(/clear/i), 'Plan: newer']);
    const ids = st.get(S)!.timeline.map((e: any) => e.marker?.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

const filterWith = (text: string) => { const store = createDrawerFilterStore(); store.set(text); return store; };

describe('the command drawer lists the agent\'s own commands', () => {
  const baseProps = { open: true, searchMode: true, filterStore: filterWith('/'), onSelect: () => {}, onClose: () => {}, onOpenManager: () => {}, onOpenMarketplace: () => {} };
  it('turns agy\'s list into drawer entries that run as `/name args` prompt text (not interpreted here)', () => {
    const e = agyCommandEntries([{ name: 'compact', description: 'Compact now' }, { name: 'goal', input: { hint: 'the goal' } }]);
    expect(e[0]).toMatchObject({ name: '/compact', source: 'filesystem', clickable: true });
    expect((e[1] as any).inputHint).toBe('the goal');
    expect((e[0] as any).inputHint).toBeUndefined();
  });
  beforeEach(() => {
    (window as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    (window as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  });
  it('an Antigravity chat shows ITS commands plus Clear (which agy has no command for), and none of Claude Code\'s / YouCoded\'s others', () => {
    applyAgySideUpdate({ sessionId: S, update: { kind: 'commands', commands: [{ name: 'goal', description: 'Run until the goal is finished' }] } });
    const onSelectCommand = vi.fn();
    render(<CommandDrawer {...baseProps} provider="antigravity" sessionId={S} onSelectCommand={onSelectCommand} />);
    expect(screen.getByText('/goal')).toBeInTheDocument();
    expect(screen.getAllByText('/clear')).toHaveLength(1);
    expect(screen.queryByText('/config')).toBeNull();
    fireEvent.click(screen.getByText('/goal'));
    expect(onSelectCommand).toHaveBeenCalledWith(expect.objectContaining({ name: '/goal' }));
  });
  it('a Claude Code chat still shows its own list', () => {
    render(<CommandDrawer {...baseProps} provider="claude" sessionId="c1" onSelectCommand={() => {}} />);
    expect(screen.getByText('/clear')).toBeInTheDocument();
  });
});

describe('the message box runs an Antigravity command chosen in the drawer', () => {
  const mountBox = (provider: string, send: ReturnType<typeof vi.fn>, initialInput?: string) => {
    (window as any).claude = { ...(window as any).claude, native: { supported: true, send }, session: { sendInput: vi.fn(), canSend: () => true },
      skills: { list: async () => [], getFavorites: async () => [], getChips: async () => [], getCuratedDefaults: async () => [] } };
    (window as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    const { wrapper: Wrapper } = makeStoreWrapper();
    render(<Wrapper><InputBar sessionId={S} provider={provider as any} initialInput={initialInput} /></Wrapper>);
    return screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
  };
  const choose = (detail: object) => act(() => { window.dispatchEvent(new CustomEvent(AGY_COMMAND_EVENT, { detail })); });

  it('a command without arguments is SENT as `/name` prompt text over native:send, never interpreted here', async () => {
    const send = vi.fn().mockResolvedValue({ status: 'sent' });
    mountBox('antigravity', send);
    choose({ sessionId: S, text: '/goal', send: true });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(S, '/goal', [], expect.any(String)));
  });
  it('a command that takes arguments only FILLS an empty box, and never overwrites a draft', () => {
    const box = mountBox('antigravity', vi.fn());
    choose({ sessionId: S, text: '/goal ', send: false });
    expect(box.value).toBe('/goal ');
    fireEvent.change(box, { target: { value: 'my draft' } });
    choose({ sessionId: S, text: '/other ', send: false });
    expect(box.value).toBe('my draft');
  });
  it.each([
    ['Create a page', '/page-builder a tide clock', '/page-builder a tide clock'],
    ['Build a theme', '/theme-builder foggy harbour', '/theme-builder foggy harbour'],
    ['Ask Your Assistant', `Work through these: ${makeDraftToken({ id: 'r', kind: 'doc', label: '3 comments', path: 'notes.md', commentIds: ['a', 'b', 'c'] })}`, expect.stringMatching(/^Work through these: .*notes\.md/)],
  ])('what %s leaves waiting goes to Antigravity in full, a file reference with its path', async (_from, waiting, sent) => {
    const send = vi.fn().mockResolvedValue({ status: 'sent' });
    const box = mountBox('antigravity', send, waiting);
    await vi.waitFor(() => expect(box.value).toBe(waiting));
    fireEvent.keyDown(box, { key: 'Enter' });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(S, sent, [], expect.any(String)));
  });
  // A button outside the chat (Build new theme) must know whether a message box took its command, to say so when none did.
  it('marks a command it took as taken, and one for another chat as not', () => {
    mountBox('antigravity', vi.fn().mockResolvedValue({ status: 'sent' }));
    const ask = (sessionId: string) => { const e = new CustomEvent(AGY_COMMAND_EVENT, { detail: { sessionId, text: '/goal', send: true }, cancelable: true }); act(() => { window.dispatchEvent(e); }); return e.defaultPrevented; };
    expect(ask(S)).toBe(true);
    expect(ask('other')).toBe(false);
  });
  // WHY (2026-12-17): Build new theme goes through runSettingsCommand to this message box; the "wasn't sent" toast must come only when no box
  // took it, never alongside a real send.
  it('Build new theme in an Antigravity chat is sent by its box with no toast, and toasts once the box is gone', async () => {
    const send = vi.fn().mockResolvedValue({ status: 'sent' });
    mountBox('antigravity', send);
    const deps = (notSent: (command: string) => void): SettingsCommandDeps => ({ sessionId: S, provider: 'antigravity', runThroughDispatcher: vi.fn(() => false), sendToTerminal: vi.fn(() => true), notHere: vi.fn(), notSent });
    const first = vi.fn();
    act(() => runSettingsCommand('/theme-builder', deps(first)));
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(S, '/theme-builder', [], expect.any(String)));
    expect(first).not.toHaveBeenCalled();
    cleanup();
    const second = vi.fn();
    runSettingsCommand('/theme-builder', deps(second));
    expect(second).toHaveBeenCalledWith('/theme-builder');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('ignores a command chosen for another chat, and does nothing in a Claude Code chat', () => {
    const send = vi.fn();
    const box = mountBox('antigravity', send);
    choose({ sessionId: 'other', text: '/goal ', send: false });
    expect(box.value).toBe('');
    cleanup();
    const claudeBox = mountBox('claude', send);
    choose({ sessionId: S, text: '/goal ', send: false });
    expect(claudeBox.value).toBe('');
    expect(send).not.toHaveBeenCalled();
  });
});

const statusData = {
  usage: { five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3.6e6).toISOString() }, seven_day: { utilization: 17, resets_at: new Date(Date.now() + 8.6e7).toISOString() } },
  updateStatus: null, announcement: null, contextPercent: null, gitBranch: null, sessionStats: null, syncWarnings: [],
} as any;
const bar = (props: object = {}) => {
  const { wrapper: Wrapper } = makeStoreWrapper();
  return render(<Wrapper><StatusBar statusData={statusData} provider="antigravity" sessionId={S} {...props} /></Wrapper>);
};

describe('the status bar for an Antigravity chat', () => {
  it('shows no Claude subscription chips and no Claude model chip', () => {
    bar();
    expect(screen.queryByText('5h:')).toBeNull();
    expect(screen.queryByText('7d:')).toBeNull();
    expect(screen.queryByText('Model unknown')).toBeNull();
  });
  it('shows Antigravity\'s own mode word, and the live context size when agy has sent one', () => {
    applyAgySideUpdate({ sessionId: S, update: { kind: 'mode', currentModeId: 'accept-edits' } });
    applyAgySideUpdate({ sessionId: S, update: { kind: 'usage', used: 524288, size: 1048576 } });
    window.localStorage.setItem('youcoded-statusbar-widgets', JSON.stringify(['context']));
    bar();
    expect(screen.getByText('Accept edits')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Context: 50% remaining/ })).toBeInTheDocument();
  });
  it('a chat that opened in Default and was put back in its saved mode is not shown as Default by the older mode message', () => {
    applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'a', name: 'A' }, levels: [], mode: 'auto' } });
    applyAgySideUpdate({ sessionId: S, update: { kind: 'mode', currentModeId: 'default' } });
    expect(getAgySide(S).modeId).toBe('auto');
  });
  // WHY: Antigravity applies a mode chosen during a reply only from the next message (v160-auto-midturn); the chip says so until that reply ends.
  it('a mode chosen during a reply carries a note that it starts with the next message, in the mode\'s own name, until the reply ends', () => {
    const modes = [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }];
    applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'a', name: 'A' }, levels: [], mode: 'auto', modes } as any });
    applyAgySideUpdate({ sessionId: S, update: { kind: 'mode-later', mode: 'auto' } });
    bar();
    expect(screen.getByText('Auto starts with your next message')).toBeInTheDocument();
    act(() => applyAgySideUpdate({ sessionId: S, update: { kind: 'mode-later', mode: null } }));
    expect(screen.queryByText(/starts with your next message/)).toBeNull();
  });
  // WHY Auto: the host notes only Auto (the one mode measured to wait for the next message); Accept edits counts at once (grader G4).
  it('the note names the mode in words when agy gave no name', () => {
    applyAgySideUpdate({ sessionId: S, update: { kind: 'mode', currentModeId: 'auto' } });
    applyAgySideUpdate({ sessionId: S, update: { kind: 'mode-later', mode: 'auto' } });
    bar();
    expect(screen.getByText('Auto starts with your next message')).toBeInTheDocument();
  });
  it('shows no context chip before agy says a size (nothing invented)', () => {
    window.localStorage.setItem('youcoded-statusbar-widgets', JSON.stringify(['context']));
    bar();
    expect(screen.queryByRole('button', { name: /Context:/ })).toBeNull();
  });
});

describe("the Antigravity chip reads like Claude's: '<family> | <Level> effort'", () => {
  const props = () => ({ provider: 'antigravity', onOpenModelPicker: vi.fn(), model: modelChipFor({ provider: 'antigravity', model: 'gemini-4-neon' }, 'sonnet') });
  const lv = (value: string, name: string) => ({ value, name });
  it("says 'Gemini 4 Neon | High effort' once agy has reported, and 'Extra effort' in agy's word", () => {
    applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, level: lv('high', 'High'), levels: [lv('high', 'High')] } });
    bar(props());
    expect(document.querySelector('[data-model-chip]')).toHaveTextContent('Gemini 4 Neon|High effort');
    cleanup();
    applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, level: lv('xhigh', 'Extra'), levels: [lv('xhigh', 'Extra')] } });
    bar(props());
    expect(document.querySelector('[data-model-chip]')).toHaveTextContent('Gemini 4 Neon|Extra effort');
  });
  it('is just the family name when the family has no levels', () => {
    applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }, levels: [] } });
    bar(props());
    expect(document.querySelector('[data-model-chip]')).toHaveTextContent(/^Orchestrator \(Carbon\)$/);
  });
});

describe('an Antigravity chat shows no PTY-only or Claude-only UI', () => {
  it("draws agy's own model as the chip (no Claude alias, no effort word) and no Claude permission chip, where a Claude Code chat draws both", () => {
    // WHY modelChipFor: App builds StatusBar's `model` prop with it, so the chip is decided there plus in StatusBar's own gates.
    const claudeProps = (provider: string) => ({ provider, permissionMode: 'normal', onCyclePermission: vi.fn(), onOpenModelPicker: vi.fn(), model: modelChipFor({ provider, model: provider === 'antigravity' ? 'gemini-4-neon-high' : 'sonnet' }, 'sonnet') });
    bar(claudeProps('antigravity'));
    // Before agy has reported, the chip says only 'Antigravity' (nothing is derived from the id), with no effort word.
    expect(document.querySelector('[data-model-chip]')).toHaveTextContent('Antigravity');
    expect(document.querySelector('[data-model-chip]')).not.toHaveTextContent(/effort/i);
    expect(screen.queryByText('NORMAL')).toBeNull();
    cleanup();
    bar(claudeProps('claude'));
    expect(document.querySelector('[data-model-chip]')).not.toBeNull(); // the control: a Claude Code chat does draw them
    expect(screen.getAllByText('NORMAL').length).toBeGreaterThan(0);
  });
  it('is not Claude Code, has no alias cycling, no Claude alias chip, no Claude-only commands', () => {
    expect(isClaudeCode('antigravity')).toBe(false);
    expect(PROVIDER_CAPS.antigravity.usesPty).toBe(false);
    expect(supportsAliasCycling({ provider: 'antigravity' })).toBe(false); // /model via PTY
    expect(modelChipFor({ provider: 'antigravity', model: 'sonnet' }, 'sonnet')).toMatchObject({ kind: 'native', neutral: true }); // agy's model, never the alias matcher's
    expect(commandOfferedIn({ name: '/x', description: '', source: 'cc-builtin', clickable: true, runsIn: 'claude-code' }, 'antigravity')).toBe(false);
  });
  it('is labelled exactly "Antigravity" in the strip and in the Resume list, and previews its own lane', () => {
    expect(sessionRuntimeLabel({ provider: 'antigravity' }).text).toBe('Antigravity');
    expect(providerLabel('antigravity')).toBe('Antigravity');
    expect(previewLaneFor('antigravity')).toBe('antigravity');
    expect(previewLaneFor('native')).toBe('native');
    expect(previewLaneFor(undefined)).toBe('claude');
    expect(previewLaneFor('mystery')).toBeNull();
  });
});

describe('a question YouCoded could not show', () => {
  it('says so once per question, in the chat', () => {
    const actions: any[] = []; let t = 1;
    for (let i = 0; i < 2; i++) handleAgySideUpdate({ sessionId: 'q', update: { kind: 'question-skipped' } }, (a) => actions.push(a), () => t++);
    expect(actions.map((a) => [a.type, a.label])).toEqual([['AGY_NOTE', QUESTION_SKIPPED_LABEL], ['AGY_NOTE', QUESTION_SKIPPED_LABEL]]);
    expect(actions[0].markerId).not.toBe(actions[1].markerId);
  });
});
