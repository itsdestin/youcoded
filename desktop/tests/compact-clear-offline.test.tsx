// @vitest-environment jsdom
// Compact and Clear while a phone or browser is disconnected send nothing: the bridge would hold the request
// and send it on reconnect, taking out what another device had said in between.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { dispatchSlashCommand, runsWithoutConnection } from '../src/renderer/state/slash-command-dispatcher';
import { expandWithAliases, YOUCODED_COMMANDS } from '../src/main/youcoded-commands';
import { summariseAndContinue, restartEngineAndContinue } from '../src/renderer/state/native-slash-actions';
import { getAgySide } from '../src/renderer/state/agy-side-store';
import { clearChatNotice, getChatNotice } from '../src/renderer/state/chat-notice-store';
import { noteAgyNotice, resetAgyNotice } from '../src/renderer/state/agy-notice';
import { AGY_NOTICE_TITLE } from '../src/shared/agy-notice';
import { resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { AGY_ID, agySession, mountAgyApp } from './helpers/mount-agy-app';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(() => { cleanup(); resetFloatingNotices(); vi.restoreAllMocks(); });

const OFFLINE = 'Not connected — try again when you reconnect.';

const withScreen = (canSend: boolean) => {
  const said: string[] = [];
  const hear = (e: Event) => said.push((e as CustomEvent).detail.message);
  window.addEventListener(APP_NOTICE_EVENT, hear);
  const native = { compact: vi.fn().mockResolvedValue({ ok: true }), continueTurn: vi.fn() };
  (window as any).claude = { capabilities: {}, session: { canSend: () => canSend }, native };
  return { said, native, done: () => window.removeEventListener(APP_NOTICE_EVENT, hear) };
};

describe('the context window in the status bar', () => {
  async function mount(provider: string) {
    let online = false;
    const asked: string[] = [];
    const note = (name: string, answer: unknown) => vi.fn(async (...args: unknown[]) => { asked.push(`${name} ${JSON.stringify(args.slice(1))}`); return answer; });
    const over = (api: any, with_: Record<string, unknown>) => new Proxy(api, { get: (t, k) => (k in with_ ? with_[k as string] : Reflect.get(t, k)) });
    await mountAgyApp({ sessions: [agySession({ provider })], beforeRender: () => {
      window.claude.on = over(window.claude.on, { statusData: (cb: any) => { cb({ contextMap: { [AGY_ID]: 50 }, gitBranchMap: {}, sessionStatsMap: {}, syncWarnings: [] }); return () => {}; } });
      window.claude.native = over(window.claude.native, { compact: note('compact', { ok: true }), clear: note('clear', { ok: true }) });
      window.claude.session = over(window.claude.session, {
        canSend: () => online, queue: { action: note('queue', { status: 'done' }) }, control: note('control', { status: 'accepted' }),
        sendInput: (_id: string, text: string) => { asked.push(`input ${text}`); return online; },
      });
    } });
    const press = async (name: string) => {
      fireEvent.click(await screen.findByRole('button', { name: /Context: 50% remaining/ }));
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name })); });
    };
    return { asked, press, connect: () => { online = true; } };
  }

  it.each([['claude'], ['native'], ['antigravity']])('%s chat: neither button asks for anything while disconnected, and the app says so', async (provider) => {
    const box = await mount(provider);
    for (const name of ['Summarize', 'Clear and start over']) {
      await box.press(name);
      expect(box.asked, name).toEqual([]);
      expect(await screen.findByText(OFFLINE)).toBeInTheDocument();
    }
    // The same press once connected goes through, so the two above were refused and not simply lost.
    box.connect();
    await box.press('Clear and start over');
    await waitFor(() => expect(box.asked).toHaveLength(1));
  });
});

// WHY its own block: choosing from the list empties the message box, so "your message is still here" was said over an empty box.
describe('the command and skill list, while disconnected', () => {
  const KEPT = 'Not connected — your message is still here. Send it again when you reconnect.';
  const skill = (id: string, prompt: string) => ({ id, displayName: id, description: `${id} skill`, category: 'work', prompt, source: 'self', type: 'prompt', visibility: 'private' });
  const box = () => screen.getByPlaceholderText(/Message/) as HTMLTextAreaElement;

  async function mount(provider: string) {
    const asked: string[] = [];
    const note = (name: string) => vi.fn(async () => { asked.push(name); return { ok: true, status: 'done' }; });
    const over = (api: any, with_: Record<string, unknown>) => new Proxy(api, { get: (t, k) => (k in with_ ? with_[k as string] : Reflect.get(t, k)) });
    let side: ((e: any) => void) | undefined;
    await mountAgyApp({ sessions: [agySession({ provider })], beforeRender: () => {
      const { commands, skills, on } = window.claude as any;
      (window.claude as any).on = over(on, { agySideUpdate: (cb: any) => { side = cb; return () => {}; } });
      (window.claude as any).commands = over(commands, { list: async () => [...await commands.list(), { name: '/deploy', description: 'A command file', source: 'filesystem', clickable: true }] });
      (window.claude as any).skills = over(skills, { list: async () => [skill('slash-skill', '/slash-skill'), skill('plain-skill', 'Write a summary')] });
      window.claude.native = over(window.claude.native, { compact: note('compact'), clear: note('clear'), send: note('send'), invokeSkill: note('skill'), setMode: note('mode') });
      window.claude.session = over(window.claude.session, { canSend: () => false, queue: { action: note('queue') }, control: note('control'), sendInput: () => { asked.push('input'); return false; } });
    } });
    await screen.findByPlaceholderText(/Message/);
    if (provider === 'antigravity') act(() => side!({ sessionId: AGY_ID, update: { kind: 'commands', commands: [{ name: 'review', description: 'Review the code' }, { name: 'goal', description: 'Set a goal', input: { hint: 'the goal' } }] } }));
    const compass = await screen.findByRole('button', { name: 'Browse skills' }); // kept: a press animates over its label
    /** Opens the list with the compass button, searches, and presses the card. */
    const choose = async (card: string) => {
      fireEvent.click(compass);
      fireEvent.change(await screen.findByPlaceholderText(/Search/), { target: { value: card.replace('/', '') } });
      await act(async () => { fireEvent.click(await screen.findByText(card)); });
    };
    return { asked, choose, say: (update: unknown) => side!({ sessionId: AGY_ID, update }) };
  }

  it.each([
    ['claude', ['/clear', '/compact', '/new', '/deploy', 'slash-skill', 'plain-skill']],
    ['native', ['/clear', '/compact', '/new', 'slash-skill']],
    ['antigravity', ['/clear', '/review', 'slash-skill', 'plain-skill']],
  ])('%s chat: what would be sent is refused, the box keeps what was typed, and the words are true', async (provider, cards) => {
    const { asked, choose } = await mount(provider);
    for (const card of cards) {
      fireEvent.change(box(), { target: { value: '' } });
      await choose(card);
      expect(await screen.findByText(OFFLINE), `${card}, empty box`).toBeInTheDocument();
      expect(screen.queryByText(KEPT)).toBeNull();
      fireEvent.change(box(), { target: { value: 'half a thought' } });
      await choose(card);
      expect(await screen.findByText(KEPT), `${card}, with a draft`).toBeInTheDocument();
      expect(box().value, card).toBe('half a thought');
      // Nothing went out, and no bubble claims otherwise.
      expect(asked, card).toEqual([]);
      expect(document.querySelector('.user-bubble'), card).toBeNull();
    }
  });

  it('a command picked by typing "/" leaves what was typed in the box', async () => {
    await mount('antigravity');
    fireEvent.change(box(), { target: { value: '/' } });
    fireEvent.change(box(), { target: { value: '/cle' } });
    await act(async () => { fireEvent.click(await screen.findByText('/clear', { selector: 'button *' })); });
    expect(await screen.findByText(KEPT)).toBeInTheDocument();
    expect(box().value).toBe('/cle');
  });

  it('in an Antigravity chat that is in Auto: a refused Clear and a refused command leave the mode alone and raise no first-use notice', async () => {
    const { asked, choose, say } = await mount('antigravity');
    act(() => { noteAgyNotice({ needed: true, plugin: true }); say({ kind: 'config', family: { id: 'm', name: 'M' }, levels: [], mode: 'auto', modes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }] }); });
    for (const card of ['/clear', '/review']) {
      await choose(card);
      expect(await screen.findByText(OFFLINE), card).toBeInTheDocument();
      expect(getAgySide(AGY_ID)).toMatchObject({ modeId: 'auto', commands: [{ name: 'review' }, { name: 'goal' }] });
      expect(getAgySide(AGY_ID).modePending, card).toBeFalsy();
      expect(screen.queryByRole('dialog', { name: AGY_NOTICE_TITLE }), card).toBeNull();
    }
    expect(asked).toEqual([]);
    act(() => resetAgyNotice());
  });

  it('what needs no connection still works: Antigravity\'s commands that only fill the box', async () => {
    const { choose } = await mount('antigravity');
    await choose('/goal');
    expect(box().value).toBe('/goal ');
    expect(screen.queryByText(OFFLINE)).toBeNull();
  });

  it('Antigravity\'s /usage only draws a card, so it works while disconnected, chosen from the list or typed', async () => {
    const { asked, choose, say } = await mount('antigravity');
    act(() => say({ kind: 'commands', commands: [{ name: 'usage', description: 'Show usage' }] }));
    await choose('/usage');
    expect(await screen.findByText('Session usage')).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: '/usage' } });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    await waitFor(() => expect(screen.getAllByText('Session usage')).toHaveLength(2));
    expect(screen.queryByText(OFFLINE)).toBeNull();
    expect(screen.queryByText(KEPT)).toBeNull();
    expect(asked).toEqual([]);
    expect(document.querySelector('.user-bubble')).toBeNull();
  });

  it.each(['/usage', '/cost'])('%s in a brand-new Claude Code chat, with no figures yet, would go to Claude Code: refused, box kept, no bubble', async (card) => {
    const { asked, choose } = await mount('claude');
    fireEvent.change(box(), { target: { value: 'half a thought' } });
    await choose(card);
    expect(await screen.findByText(KEPT)).toBeInTheDocument();
    expect(box().value).toBe('half a thought');
    expect(asked).toEqual([]);
    expect(document.querySelector('.user-bubble')).toBeNull();
    expect(screen.queryByText('Session usage')).toBeNull();
  });

  it('every YouCoded command is sorted by what it does: only one that asks the computer for nothing runs', () => {
    const screenOnly = withScreen(true);
    for (const { name } of expandWithAliases(YOUCODED_COMMANDS)) {
      const any = () => {};
      const route = dispatchSlashCommand({ raw: name, sessionId: 's', view: 'chat', files: [], dispatch: any, timeline: [], callbacks: { onResumeCommand: any, onOpenPreferences: any, onOpenModelPicker: any, getUsageSnapshot: () => ({}) as any, onToast: any, getSessionState: () => ({ timeline: [], assistantTurns: new Map() }) as any } });
      const asks = !route.handled || !!route.alsoSendToPty || !!route.nativeAction;
      expect(runsWithoutConnection(name), name).toBe(!asks);
    }
    screenOnly.done();
  });
});

describe('the other ways to ask', () => {
  it.each(['/compact', '/compact keep the plan', '/clear', '/reset', '/new'])('%s from the command list or a skill draws nothing and is not passed on', (raw) => {
    const box = withScreen(false);
    const dispatch = vi.fn(); const onToast = vi.fn();
    const result = dispatchSlashCommand({ raw, sessionId: 's', view: 'chat', files: [{ path: '/a', name: 'a', isImage: false }], dispatch, timeline: [], callbacks: { onToast } });
    box.done();
    expect(result).toEqual({ handled: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled(); // not "attachments were left out" of something that did not run
    expect(box.said).toEqual([OFFLINE]);
  });

  it('"Summarise and continue" on the too-long card', async () => {
    const offline = withScreen(false);
    await summariseAndContinue({ sessionId: 's', dispatch: vi.fn() });
    offline.done();
    expect(offline.native.compact).not.toHaveBeenCalled();
    expect(offline.said).toEqual([OFFLINE]);
    const online = withScreen(true);
    await summariseAndContinue({ sessionId: 's', dispatch: vi.fn() });
    online.done();
    expect(online.native.compact).toHaveBeenCalledWith('s', undefined);
    expect(online.native.continueTurn).toHaveBeenCalledWith('s');
  });

  // The button stays on the card while the engine boots (up to 30 s).
  it('"Restart engine" pressed twice restarts and carries on once', async () => {
    const box = withScreen(true);
    let ready!: () => void;
    const restart = vi.fn(() => new Promise<void>((res) => { ready = res; }));
    (window as any).claude.engine = { restart };
    const both = [restartEngineAndContinue('s'), restartEngineAndContinue('s')];
    ready();
    await Promise.all(both);
    box.done();
    expect(restart).toHaveBeenCalledOnce();
    expect(box.native.continueTurn).toHaveBeenCalledOnce();
  });

  // The button acted only on success: any refusal left the same red card with no reason, however often pressed.
  it('"Summarise and continue" says why when it cannot, and does not carry on', async () => {
    const box = withScreen(true);
    const dispatch = vi.fn();
    box.native.compact.mockResolvedValueOnce({ ok: false, reason: 'nothing-to-compact' });
    await summariseAndContinue({ sessionId: 's', dispatch });
    expect(getChatNotice('s')?.text).toBe('There’s nothing older left to summarise. Send a shorter message, or pick a model with more room.');
    box.native.compact.mockResolvedValueOnce({ ok: false, reason: 'summary-failed' });
    await summariseAndContinue({ sessionId: 's', dispatch });
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'CONTROL_FAILURE_CARD', sessionId: 's', op: 'compact', why: 'summary-failed' });
    expect(box.native.continueTurn).not.toHaveBeenCalled();
    clearChatNotice('s');
    box.done();
  });
});
