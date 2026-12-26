// @vitest-environment jsdom
// "Continue here" on a chat whose resume answers with the tab already showing it must not close that tab.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { mountAgyApp } from './helpers/mount-agy-app';
import { flushRecoveryDrafts, readRecoveryDraft } from '../src/renderer/state/draft-recovery';
import { applyWatchState } from '../src/renderer/state/watch-state';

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

  it('a watched tab is replaced at once, history on screen, and comes back if the program did not start', async () => {
    await mountAgyApp({ sessions: [] });
    const [one, two] = (window as any).__workbenchStore.getState().past.map((p: any) => p.sessionId);
    await act(async () => { await resumeHere(one, 'none'); });
    const [tab] = tabs();
    act(() => { applyWatchState({ sessionId: tab, hostDevice: 'phone', version: 'v', chatId: `claude-code:${two}`, state: 'gone' }); });
    let answer!: (r: unknown) => void;
    const judged = new Promise((r) => { answer = r; });
    (window as any).claude.mesh = { ...(window as any).claude.mesh, state: async () => null, continueHere: vi.fn(() => judged) };
    let done!: Promise<boolean>;
    await act(async () => { done = resumeHere(two, tab); await new Promise((r) => setTimeout(r, 300)); });
    const inStrip = () => [...document.querySelectorAll('[data-session-id]')].map((e) => e.getAttribute('data-session-id'));
    const made = tabs().find((t) => t !== tab)!;
    expect(made).toBeTruthy();
    expect(inStrip()).not.toContain(tab);
    await act(async () => { answer({ ok: false, failure: { reason: 'cannot-start', here: true } }); await done; });
    await waitFor(() => expect(inStrip()).toContain(tab));
  });

  it.each([['the program starts', 'up'], ['the program does not start', 'down'], ['another computer moves the chat here', 'moved']])('words and attached files in a watched tab\'s box survive the swap when %s', async (_name, how) => {
    const up = how !== 'down';
    const ended: Array<(...a: unknown[]) => void> = [];
    await mountAgyApp({ sessions: [], beforeRender: () => {
      const claude = (window as any).claude; const real = claude.on;
      const hear = (cb: (...a: unknown[]) => void) => { ended.push(cb); return real.sessionDestroyed(cb); };
      const on = new Proxy(real, { get: (t, k) => (k === 'sessionDestroyed' ? hear : t[k]) });
      (window as any).claude = new Proxy(claude, { get: (t, k) => (k === 'on' ? on : t[k]), set: (t, k, v) => { t[k] = v; return true; } });
    } });
    const [one, two] = (window as any).__workbenchStore.getState().past.map((p: any) => p.sessionId);
    await act(async () => { await resumeHere(one, 'none'); });
    const [tab] = tabs();
    act(() => { applyWatchState({ sessionId: tab, hostDevice: 'phone', version: 'v', chatId: `claude-code:${two}`, state: 'live' }); });
    let answer!: (r: unknown) => void;
    const judged = new Promise((r) => { answer = r; });
    // one file the other computer already has, one still on its way there
    const uploadAttachment = vi.fn(({ localPath }: { localPath: string }) => (localPath.endsWith('sent.txt') ? Promise.resolve({ ok: true, path: '/other/computer/sent.txt' }) : new Promise(() => {})));
    (window as any).claude.mesh = { ...(window as any).claude.mesh, state: async () => null, continueHere: vi.fn(() => judged), uploadAttachment };
    const session = (window as any).claude.session;
    const sends = [vi.spyOn(session, 'sendInput')];
    await act(async () => { fireEvent.change(document.querySelector('textarea')!, { target: { value: 'half typed' } }); });
    for (const filePath of ['/home/me/sent.txt', '/home/me/going.txt']) await act(async () => { window.dispatchEvent(new CustomEvent('buddy:attach-file', { detail: { filePath } })); });
    if (how === 'moved') {
      // as the main process does it: a session of the chat starts here, then the watched tab is ended naming it
      await act(async () => { await resumeHere(two, ''); });
      await act(async () => {
        const made = tabs().find((t) => t !== tab);
        for (const cb of ended) cb(tab, 0, made);
        await new Promise((r) => setTimeout(r, 300));
      });
    } else {
      let done!: Promise<boolean>;
      await act(async () => { done = resumeHere(two, tab); await new Promise((r) => setTimeout(r, 300)); });
      await act(async () => { answer(up ? { ok: true } : { ok: false, failure: { reason: 'cannot-start', here: true } }); await done; await new Promise((r) => setTimeout(r, 300)); });
    }
    const box = () => document.querySelector('textarea')!;
    await waitFor(() => expect(box().value).toBe('half typed'));
    const shown = document.body.innerHTML;
    expect(shown).toContain('sent.txt');
    expect(shown).toContain('going.txt');
    if (up) {
      // the chat runs here now: the box must name the files as they are on THIS computer
      if (how === 'up') expect(tabs()).not.toContain(tab);
      expect(shown).not.toContain('/other/computer/');
      flushRecoveryDrafts();
      const saved = readRecoveryDraft(`composer:${tabs()[0]}`) ?? readRecoveryDraft(`composer:${tab}`);
      const paths = [...(saved?.attachments ?? [])].map((f: any) => (typeof f === 'string' ? f : f.path) as string);
      expect(paths.sort()).toEqual(['/home/me/going.txt', '/home/me/sent.txt']);
    }
    for (const spy of sends) expect(spy).not.toHaveBeenCalled();
  });
});
