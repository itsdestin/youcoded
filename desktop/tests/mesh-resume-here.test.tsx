// @vitest-environment jsdom
// "Continue here" on a chat whose resume answers with the tab already showing it must not close that tab.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { mountAgyApp } from './helpers/mount-agy-app';

vi.mock('@xterm/xterm', () => ({ Terminal: class { loadAddon() {} open() {} write() {} writeln() {} onData() { return { dispose() {} }; } onResize() { return { dispose() {} }; } onScroll() { return { dispose() {} }; } attachCustomKeyEventHandler() {} dispose() {} focus() {} blur() {} refresh() {} scrollToBottom() {} clear() {} reset() {} registerLinkProvider() { return { dispose() {} }; } options = {}; rows = 24; cols = 80; buffer = { active: { length: 0, viewportY: 0, baseY: 0, getLine: () => undefined } }; unicode = { activeVersion: '' }; parser = { registerOscHandler: () => ({ dispose() {} }) }; } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return undefined; } dispose() {} activate() {} } }));
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class { dispose() {} activate() {} } }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { dispose() {} activate() {} onContextLoss() {} } }));

afterEach(cleanup);

const tabs = (): string[] => (window as any).__workbenchStore.getState().sessions.map((s: any) => s.id);
const resumeHere = (claudeSessionId: string, replaceSessionId: string) => new Promise<boolean>((onResult) => {
  window.dispatchEvent(new CustomEvent('youcoded:resume-here', { detail: { claudeSessionId, projectSlug: 'p', projectPath: '/tmp/p', provider: 'claude', replaceSessionId, onResult } }));
});

describe('youcoded:resume-here', () => {
  it('keeps the tab that already runs the conversation, and replaces one that runs another', async () => {
    await mountAgyApp({ sessions: [] });
    const [one, two] = (window as any).__workbenchStore.getState().past.map((p: any) => p.sessionId);
    let ok = false;
    await act(async () => { ok = await resumeHere(one, 'none'); });
    const [tab] = tabs();
    await act(async () => { ok = await resumeHere(one, tab); });
    expect(ok).toBe(true);
    // settle: a second tab, if one were made, would appear by now
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(tabs()).toEqual([tab]);
    const boxes = () => [...document.querySelectorAll('textarea')].map((t) => t.value);
    await act(async () => { fireEvent.change(document.querySelector('textarea')!, { target: { value: 'half typed' } }); });
    await act(async () => { ok = await resumeHere(two, tab); });
    await waitFor(() => { expect(tabs()).not.toContain(tab); expect(tabs()).toHaveLength(1); });
    await waitFor(() => expect(boxes()).toContain('half typed'));
  });
});
