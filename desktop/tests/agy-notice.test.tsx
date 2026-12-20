// @vitest-environment jsdom
// The first-use notice for Antigravity: asking it, its words wherever they are shown, and the plugin on the Settings card.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { AgyNoticeDialog } from '../src/renderer/components/AgyNoticeDialog';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { AntigravityBlock } from '../src/renderer/components/AntigravityBlock';
import ContextPopup from '../src/renderer/components/ContextPopup';
import { ThemeProvider } from '../src/renderer/state/theme-context';
import { AgyNoticeDeclined, createWithAgyNotice, noteAgyNotice, resetAgyNotice } from '../src/renderer/state/agy-notice';
import { formatAgyError } from '../src/shared/agy-errors';
import { AGY_NOTICE_TITLE, agyNoticeWords, type AgyReporterResult, type AgyReporterStatus } from '../src/shared/agy-notice';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import { buildSessionCreateArgs } from '../src/shared/session-create-args';

const tick = () => act(async () => { await new Promise((resolve) => { setImmediate(resolve); }); });
const create = vi.fn();
let plugin: AgyReporterStatus | null;
let answer: AgyReporterResult;
const installPlugin = vi.fn(async () => { if (answer.ok) plugin = { accepted: true, installed: true, enabled: true }; return answer; });
const removePlugin = vi.fn(async () => { if (answer.ok) plugin = { accepted: true, installed: false, enabled: false }; return answer; });
beforeEach(() => {
  resetAgyNotice();
  create.mockReset().mockResolvedValue({ id: 'new' });
  plugin = { accepted: true, installed: true, enabled: true };
  answer = { ok: true };
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES, session: { create },
    antigravity: { status: async () => ({ state: 'signed-in' }), pluginStatus: async () => plugin, installPlugin, removePlugin },
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); delete (window as any).claude; });

const chat = (runtime: 'antigravity' | 'claude' = 'antigravity') => buildSessionCreateArgs({ name: 'New Session', cwd: '/p', runtime });
const refusal = (detail = 'plugin') => new Error(`Error invoking remote method 'session:create': Error: ${formatAgyError('notice-required', 'not accepted', detail)}`);
const dialog = () => screen.queryByRole('dialog', { name: AGY_NOTICE_TITLE });
const press = async (name: string) => { fireEvent.click(screen.getByRole('button', { name })); await tick(); };

describe('asking', () => {
  it('needed: nothing is started before Continue, and the start carries the answer once', async () => {
    render(<AgyNoticeDialog />);
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    const started = createWithAgyNotice(chat());
    await tick();
    expect(create).not.toHaveBeenCalled();
    for (const words of agyNoticeWords(true)) expect(dialog()).toHaveTextContent(words);
    await press('Continue');
    expect(await started).toEqual({ id: 'new' });
    expect(create.mock.calls).toEqual([[{ ...chat(), agyNoticeAccepted: true }]]);
    await createWithAgyNotice(chat());
    expect(create).toHaveBeenLastCalledWith(chat());
    expect(dialog()).toBeNull();
  });

  // The setup page is always light (.brand-surface); a popup is drawn outside it, so without the same colours it came up in the saved theme.
  it('asked on the setup page, it wears that page\'s own light colours; elsewhere the theme\'s', async () => {
    (window as any).claude.firstRun = { getState: vi.fn(async () => ({ currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 100, statusMessage: '', authMode: 'none', authComplete: false })), onStateChanged: vi.fn(() => () => {}) };
    (window as any).claude.off = vi.fn();
    const setup = render(<FirstRunView onComplete={vi.fn()} />);
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    void createWithAgyNotice(chat());
    await tick();
    expect(dialog()!.closest('.brand-tokens')).not.toBeNull();
    setup.unmount();
    render(<AgyNoticeDialog />);
    await tick();
    expect(dialog()!.closest('.brand-tokens')).toBeNull();
  });

  it('Cancel starts nothing, and the next try asks again', async () => {
    render(<AgyNoticeDialog />);
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    const first = createWithAgyNotice(chat()).catch((e) => e);
    await tick();
    await press('Cancel');
    expect(await first).toBeInstanceOf(AgyNoticeDeclined);
    expect(create).not.toHaveBeenCalled();
    void createWithAgyNotice(chat());
    await tick();
    expect(dialog()).not.toBeNull();
    await press('Continue');
    expect(create).toHaveBeenCalledOnce();
  });

  it('a screen that had not heard (a phone, a window just opened) asks when the computer refuses, with the computer\'s words', async () => {
    render(<AgyNoticeDialog />);
    create.mockRejectedValueOnce(refusal(''));
    const started = createWithAgyNotice(chat());
    await tick();
    expect(dialog()).toHaveTextContent(agyNoticeWords(false)[0]);
    expect(dialog()).not.toHaveTextContent('plugin');
    await press('Continue');
    expect(await started).toEqual({ id: 'new' });
    expect(create).toHaveBeenLastCalledWith({ ...chat(), agyNoticeAccepted: true });
  });

  it('two chats waiting share one question', async () => {
    render(<AgyNoticeDialog />);
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    const both = Promise.all([createWithAgyNotice(chat()), createWithAgyNotice(chat())]);
    await tick();
    await press('Continue');
    await both;
    expect(create.mock.calls.map(([args]) => args.agyNoticeAccepted)).toEqual([true, true]);
  });

  it('any other failure is passed on, and other kinds of chat are never asked', async () => {
    render(<AgyNoticeDialog />);
    create.mockRejectedValueOnce(new Error(formatAgyError('auth-required', 'x')));
    await expect(createWithAgyNotice(chat())).rejects.toThrow('auth-required');
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    await createWithAgyNotice(chat('claude'));
    expect(create).toHaveBeenLastCalledWith(chat('claude'));
    expect(dialog()).toBeNull();
  });

  it('a push built before the answer arrived does not ask a second time', async () => {
    render(<AgyNoticeDialog />);
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    let finish!: (info: unknown) => void;
    create.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const started = createWithAgyNotice(chat());
    await tick();
    await press('Continue');
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    finish({ id: 'new' });
    await started;
    await createWithAgyNotice(chat());
    expect(create).toHaveBeenCalledTimes(2);
  });
});

describe("Google's terms", () => {
  const openExternal = vi.fn(async () => undefined);
  const follow = () => { (window as any).claude.shell = { openExternal }; fireEvent.click(screen.getByRole('button', { name: "Google's terms" })); expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://antigravity.google/terms'); };

  it('open from the notice, which stays up', async () => {
    render(<AgyNoticeDialog />);
    act(() => noteAgyNotice({ needed: true, plugin: true }));
    void createWithAgyNotice(chat()).catch(() => undefined);
    await tick();
    follow();
    expect(dialog()).not.toBeNull();
    expect(create).not.toHaveBeenCalled();
    await press('Cancel');
  });

  it('open from the Settings card, on a connected phone too', async () => {
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    render(<AntigravityBlock />);
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'About Antigravity' }));
    follow();
  });

  it("open from an Antigravity chat's Context info", () => {
    render(<ThemeProvider><ContextPopup open onClose={() => {}} sessionId="s" contextPercent={50} usedTokens={1} windowTokens={2} provider="antigravity" contextSize={undefined} onDispatch={() => {}} /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'What is this?' }));
    follow();
  });
});

describe('the words afterwards', () => {
  const info = (provider: 'antigravity' | 'claude') => render(
    <ThemeProvider><ContextPopup open onClose={() => {}} sessionId="s" contextPercent={50} usedTokens={1} windowTokens={2} provider={provider} contextSize={undefined} onDispatch={() => {}} /></ThemeProvider>,
  );
  it("are in an Antigravity chat's Context info, and in no other chat's", async () => {
    noteAgyNotice({ needed: false, plugin: true });
    const agy = info('antigravity');
    fireEvent.click(screen.getByRole('button', { name: 'What is this?' }));
    for (const words of agyNoticeWords(true)) expect(screen.getByText(words)).toBeInTheDocument();
    agy.unmount();
    info('claude');
    fireEvent.click(screen.getByRole('button', { name: 'What is this?' }));
    expect(screen.queryByText(AGY_NOTICE_TITLE)).toBeNull();
  });

  it('are behind the (i) of the Settings card', async () => {
    noteAgyNotice({ needed: false, plugin: true });
    render(<AntigravityBlock />);
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'About Antigravity' }));
    for (const words of agyNoticeWords(true)) expect(screen.getByText(words)).toBeInTheDocument();
  });
});

describe('the plugin on the Settings card', () => {
  const press = async (name: string | RegExp, scope: HTMLElement = document.body) => { fireEvent.click(within(scope).getByRole('button', { name })); await tick(); };
  const show = async () => { noteAgyNotice({ needed: false, plugin: true }); const r = render(<AntigravityBlock />); await tick(); return r; };
  /** The card's top-right row: the same place as Sign out. */
  const headerButtons = () => screen.getByRole('button', { name: 'Sign out' }).parentElement as HTMLElement;

  it('no box: one header button beside Sign out, in the same style', async () => {
    const { container } = await show();
    expect(container).not.toHaveTextContent('YouCoded plugin added');
    const remove = within(headerButtons()).getByRole('button', { name: 'Remove plugin' });
    expect(remove.className).toBe(screen.getByRole('button', { name: 'Sign out' }).className);
  });

  it('removing asks first and explains what the plugin does; adding back needs no question', async () => {
    await show();
    await press('Remove plugin', headerButtons());
    const confirm = screen.getByRole('dialog', { name: 'Remove the YouCoded plugin' });
    expect(confirm).toHaveTextContent('It shows what sub-agents are doing and what web searches found.');
    expect(confirm).toHaveTextContent('Chats work without it.');
    expect(removePlugin).not.toHaveBeenCalled();
    await press('Remove', confirm);
    expect(removePlugin).toHaveBeenCalledOnce();
    await press('Add plugin', headerButtons());
    expect(installPlugin).toHaveBeenCalledOnce();
    expect(within(headerButtons()).getByRole('button', { name: 'Remove plugin' })).toBeInTheDocument();
  });

  it('Cancel on the question removes nothing', async () => {
    await show();
    await press('Remove plugin', headerButtons());
    await press('Cancel', screen.getByRole('dialog', { name: 'Remove the YouCoded plugin' }));
    expect(removePlugin).not.toHaveBeenCalled();
    expect(within(headerButtons()).getByRole('button', { name: 'Remove plugin' })).toBeInTheDocument();
  });

  it('the (i) says what the plugin does and whether it is there', async () => {
    await show();
    await press('About Antigravity');
    expect(document.body).toHaveTextContent('It shows what sub-agents are doing and what web searches found.');
    expect(document.body).toHaveTextContent('The YouCoded plugin is added.');
  });

  it('switched off in Antigravity: the button switches it on, and the (i) says it is off', async () => {
    plugin = { accepted: true, installed: true, enabled: false };
    await show();
    await press('About Antigravity');
    expect(document.body).toHaveTextContent('The YouCoded plugin is switched off in Antigravity.');
    await press('Switch plugin on', headerButtons());
    expect(installPlugin).toHaveBeenCalledOnce();
  });

  it('before the notice was accepted, no plugin button; the (i) says when it is added', async () => {
    plugin = { accepted: false, installed: false, enabled: false };
    await show();
    expect(within(headerButtons()).queryByRole('button', { name: /plugin/i })).toBeNull();
    await press('About Antigravity');
    expect(document.body).toHaveTextContent("It's added with your first Antigravity chat.");
  });

  it('an Antigravity too old for the plugin, that could not be updated from here, is said plainly, with Google\'s page on its updates', async () => {
    // WHY not the install page: Google's installer stops at "already installed" when agy is there, so that page cannot update it.
    const openExternal = vi.fn();
    (window as any).claude.shell = { openExternal };
    plugin = { accepted: true, installed: false, enabled: false, oldAntigravity: '1.5.20' };
    await show();
    expect(within(headerButtons()).queryByRole('button', { name: /^((Add|Switch) plugin|Open install page)/ })).toBeNull();
    await press('About Antigravity');
    expect(document.body).toHaveTextContent('Antigravity needs updating for the YouCoded plugin. This is version 1.5.20; the plugin needs 1.5.30 or newer. Antigravity normally updates itself while it runs.');
    await press('Update help', headerButtons());
    expect(openExternal).toHaveBeenCalledWith('https://antigravity.google/docs/cli/troubleshooting');
  });

  it('with Antigravity\'s updates switched off, the (i) names that setting instead of promising an update', async () => {
    plugin = { accepted: true, installed: false, enabled: false, oldAntigravity: '1.5.20', updatesOff: true };
    await show();
    await press('About Antigravity');
    expect(document.body).toHaveTextContent("Antigravity's updates are switched off on this computer (AGY_CLI_DISABLE_AUTO_UPDATE).");
    expect(document.body).not.toHaveTextContent('updates itself');
  });

  it('a failure is said on the card with what was said, and the button stays true', async () => {
    const { container } = await show();
    answer = { ok: false, reason: 'failed', detail: 'agy plugin uninstall: no room' };
    await press('Remove plugin', headerButtons());
    await press('Remove', screen.getByRole('dialog', { name: 'Remove the YouCoded plugin' }));
    expect(container).toHaveTextContent("The plugin couldn't be removed. agy plugin uninstall: no room");
    expect(within(headerButtons()).getByRole('button', { name: 'Remove plugin' })).toBeInTheDocument();
  });

  it('before the computer has said anything, the card asks it, and the words name the plugin', async () => {
    render(<AntigravityBlock />);
    expect(screen.queryByRole('button', { name: 'Remove plugin' })).toBeNull();
    await tick();
    expect(screen.getByRole('button', { name: 'Remove plugin' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'About Antigravity' }));
    for (const words of agyNoticeWords(true)) expect(screen.getByText(words)).toBeInTheDocument();
  });

  it('where YouCoded adds no plugin, the same card, not told yet, learns that there is none', async () => {
    plugin = { accepted: false, installed: false, enabled: false, notHere: true };
    const { container } = render(<AntigravityBlock />);
    await tick();
    expect(container).not.toHaveTextContent('plugin');
    fireEvent.click(screen.getByRole('button', { name: 'About Antigravity' }));
    expect(document.body).not.toHaveTextContent('small plugin');
  });

  it('is not shown where YouCoded adds none, nor on a connected phone or browser', async () => {
    noteAgyNotice({ needed: false, plugin: false });
    const windows = render(<AntigravityBlock />);
    await tick();
    expect(windows.container).not.toHaveTextContent('plugin');
    windows.unmount();
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    expect((await show()).container).not.toHaveTextContent('plugin');
  });
});

describe('Google\'s advice about confidential information', () => {
  it('in plain words, with or without the plugin', () => {
    for (const plugin_ of [true, false]) expect(agyNoticeWords(plugin_)).toContain("Don't share anything confidential, or anything you wouldn't want a reviewer to see.");
  });
});
