// @vitest-environment jsdom
// A command button outside the chat (Settings > Appearance > Build new theme) runs the command in the open chat, the way that chat runs it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSettingsCommand, type SettingsCommandDeps } from '../src/renderer/state/run-settings-command';
import { AGY_COMMAND_EVENT } from '../src/renderer/state/agy-side-feed';

const deps = (provider: string, over: Partial<SettingsCommandDeps> = {}): SettingsCommandDeps => ({
  sessionId: 's1', provider, runThroughDispatcher: vi.fn(() => false), sendToTerminal: vi.fn(() => true), notHere: vi.fn(), ...over,
});
const heard: unknown[] = [];
const listen = (e: Event) => heard.push((e as CustomEvent).detail);
afterEach(() => { window.removeEventListener(AGY_COMMAND_EVENT, listen); heard.length = 0; });

describe('a command button outside the chat', () => {
  it('in an Antigravity chat: sends the command as if it was typed in the message box, and never says it is unavailable', () => {
    window.addEventListener(AGY_COMMAND_EVENT, listen);
    const d = deps('antigravity');
    runSettingsCommand('/theme-builder', d);
    expect(heard).toEqual([{ sessionId: 's1', text: '/theme-builder', send: true }]);
    expect(d.notHere).not.toHaveBeenCalled();
    expect(d.sendToTerminal).not.toHaveBeenCalled();
  });

  it('in a Claude Code chat: through the dispatcher, else typed into its terminal', () => {
    const d = deps('claude');
    runSettingsCommand('/theme-builder', d);
    expect(d.sendToTerminal).toHaveBeenCalledWith('/theme-builder \r');
    expect(d.notHere).not.toHaveBeenCalled();
  });

  it('where there is no terminal and the dispatcher did not take it: says it is not available', () => {
    const d = deps('native', { sendToTerminal: vi.fn(() => false) });
    runSettingsCommand('/theme-builder', d);
    expect(d.notHere).toHaveBeenCalledWith('/theme-builder');
  });
});
