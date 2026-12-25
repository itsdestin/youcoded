// @vitest-environment jsdom
// The Android app's private copy of the last chat: what is kept, what index.html draws from it, and how it gives way.
import { readFileSync } from 'node:fs';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { queueBrowserStorage } from './helpers/queue-browser-storage';

const PAGE = readFileSync('src/renderer/index.html', 'utf8');
const EARLY = [...PAGE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('/last-chat/copy'))!;
const chat = { sessionId: 's1', conversation: 'c1' };

vi.stubGlobal('CSS', { escape: (s: string) => s });
Element.prototype.getAnimations ??= () => [];

function drawApp(messages: string[], extra = '') {
  document.body.innerHTML = `<div id="root"><div class="app">
    <div data-chat-session-id="s0"><div class="chat-scroll"><div class="timeline-entry">another chat's secret</div></div></div>
    <div data-chat-session-id="s1"><div class="chat-scroll">${messages.map((m) => `<div class="timeline-entry"><div class="user-bubble">${m}</div></div>`).join('')}</div></div>
    ${extra}
    <div class="bottom-float"><div class="input-bar-container"><form><textarea></textarea><button type="submit">Send</button></form></div></div>
  </div></div><div id="after-root"></div>`;
}

/** The next opening: an empty page, the inline script, the saved file. */
function openAgain(html: string | null) {
  document.body.innerHTML = '<div id="root"><div id="boot"></div></div><div id="after-root"></div>';
  document.documentElement.removeAttribute('data-theme');
  class FakeRequest { status = html === null ? 404 : 200; responseText = html ?? ''; open() {} send() {} }
  new Function('location', 'XMLHttpRequest', EARLY)({ origin: 'https://appassets.androidplatform.net' }, FakeRequest);
  return document.getElementById('last-chat');
}
const load = async () => { vi.resetModules(); return { capture: await import('../src/renderer/saved-chat/capture'), saved: await import('../src/renderer/saved-chat/saved-chat') }; };
const box = (el: Element) => el.querySelector('textarea')!;
const type = (el: Element, text: string) => { box(el).value = text; box(el).dispatchEvent(new Event('input', { bubbles: true })); };
const press = (el: Element) => el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

beforeEach(() => {
  vi.stubGlobal('localStorage', queueBrowserStorage()); vi.stubGlobal('sessionStorage', queueBrowserStorage());
  (window as any).__ycLastChat = undefined; (window as any).__ycBootReady = undefined;
  (window as any).YouCodedHost = { invoke: vi.fn() };
});
afterEach(() => { cleanup(); delete (window as any).YouCodedHost; delete (window as any).claude; document.body.innerHTML = ''; });

describe('what is kept', () => {
  it('only the chat on screen, with nothing in it that can run', async () => {
    const { capture } = await load();
    drawApp(['hello'], '<script>1</script><iframe src="x"></iframe><img src="blob:abc" onerror="x()"><a href="javascript:x()">link</a><div class="screen-view">Settings</div><div data-conversation-status="tailscale-off">Tailscale notice</div>');
    const html = capture.buildSavedChat(chat)!;
    expect(html).toContain('hello');
    for (const never of ['another chat', '<script', '<iframe', 'blob:', 'onerror', 'javascript:', 'Settings', 'Tailscale notice']) expect(html).not.toContain(never);
  });
  it('no panel lying over the chat, and nothing typed into other fields', async () => {
    const { capture } = await load();
    drawApp(['hello'], '<div style="position: fixed" role="group">Settings panel</div><div style="position: fixed; pointer-events: none"><i class="scenery"></i></div><input value="hunter2"><textarea class="other">my key</textarea>');
    const html = capture.buildSavedChat(chat)!;
    expect(html).toContain('hello'); expect(html).toContain('scenery');
    for (const never of ['Settings panel', 'hunter2', 'my key']) expect(html).not.toContain(never);
  });
  it('a phone chat stays the phone\'s while a computer that would not connect is remembered', async () => {
    localStorage.setItem('youcoded-last-computer', JSON.stringify({ host: 'pc', port: 9900 }));
    const { capture } = await load();
    expect(capture.savedPlace()).toBe('phone');
  });
  it('not again after a sign-out, until another chat is opened', async () => {
    const { capture } = await load(); const bridge = await import('../src/renderer/android-local-bridge');
    const invoke = (window as any).YouCodedHost.invoke; const saves = () => invoke.mock.calls.filter((c: unknown[]) => c.includes('android:save-last-chat')).length;
    drawApp(['hello']);
    bridge.forgetLastChat(true); capture.saveLastChat(chat); expect(saves()).toBe(0);
    bridge.anotherChatOnScreen(); capture.saveLastChat(chat); expect(saves()).toBe(1);
  });
  it('words typed but not sent', async () => {
    const { capture } = await load();
    drawApp(['hello']); box(document.body).value = 'half a thought';
    expect(box(openAgain(capture.buildSavedChat(chat))!).value).toBe('half a thought');
  });
  it('nothing for a chat with no messages', async () => {
    const { capture } = await load();
    drawApp([]);
    expect(capture.buildSavedChat(chat)).toBeNull();
  });
  it('the newest messages of a very long chat', async () => {
    const { capture } = await load();
    drawApp(Array.from({ length: 300 }, (_, i) => `m${i} ${'x'.repeat(8000)}`));
    const html = capture.buildSavedChat(chat)!;
    expect(html.length).toBeLessThanOrEqual(1_200_000);
    expect(html).toContain('m299 '); expect(html).not.toContain('m0 ');
  });
});

describe('the next opening', () => {
  it('draws it, looks and all, and lets the logo go', async () => {
    const { capture } = await load();
    document.documentElement.setAttribute('data-theme', 'midnight');
    document.documentElement.style.setProperty('--canvas', 'rgb(1, 2, 3)');
    document.documentElement.style.setProperty('--vvp-offset', '300px');
    drawApp(['hello']);
    const html = capture.buildSavedChat(chat)!;
    document.documentElement.removeAttribute('style');
    const el = openAgain(html)!;
    expect(el.textContent).toContain('hello');
    expect(document.documentElement.getAttribute('data-theme')).toBe('midnight');
    expect(el.style.getPropertyValue('--canvas')).toBe('rgb(1, 2, 3)');
    expect(document.documentElement.style.getPropertyValue('--vvp-offset')).toBe('');
    await new Promise((r) => requestAnimationFrame(r));
    expect((window as any).__ycBootReady).toBe(true);
  });
  it('ignores a copy from a computer this phone no longer goes back to', async () => {
    localStorage.setItem('youcoded-last-computer', JSON.stringify({ host: 'pc', port: 9900 }));
    localStorage.setItem('youcoded-remote-target', 'ws://pc:9900/ws');
    const { capture } = await load();
    drawApp(['hello']);
    const html = capture.buildSavedChat(chat);
    localStorage.clear();
    expect(openAgain(html)).toBeNull();
  });
  it('leaves the logo up when there is no copy', () => {
    expect(openAgain(null)).toBeNull();
    expect((window as any).__ycBootReady).toBeUndefined();
  });
});

describe('a notice in the copy', () => {
  it('sits between the chips and the message box, as in the live bar, and the frame makes room for it', async () => {
    const first = await load(); drawApp(['hello']);
    document.querySelector('.input-bar-container')!.insertAdjacentHTML('afterbegin', '<div class="chips"></div>');
    const el = openAgain(first.capture.buildSavedChat(chat))!;
    const slot = (await load()).saved.savedChatNoticeSlot()!;
    expect(slot.previousElementSibling?.className).toBe('chips');
    expect(slot.nextElementSibling?.contains(box(el))).toBe(true);
    expect(readFileSync('src/renderer/styles/saved-chat.css', 'utf8')).toMatch(/#last-chat \{ --bottom-chrome-total: calc\(var\(--bottom-chrome-height/);
  });
});

describe('a message sent from the copy', () => {
  const open = async () => { const first = await load(); drawApp(['hello']); const el = openAgain(first.capture.buildSavedChat(chat))!; return el; };
  it('shows in the chat even when sent before the app has loaded', async () => {
    const el = await open();
    type(el, 'are you there'); press(el);
    const { saved } = await load();
    expect([...el.querySelectorAll('.user-bubble')].map((b) => b.textContent)).toEqual(['hello', 'are you there']);
    expect(saved.takenOver()).toMatchObject({ text: 'are you there', send: true });
  });
  it('keeps what is typed after it, and holds Send meanwhile', async () => {
    const el = await open(); const { saved } = await load();
    type(el, 'first'); press(el); type(el, 'second'); press(el);
    expect(el.querySelector('button')!.disabled).toBe(true);
    expect(saved.takenOver()).toMatchObject({ text: 'first', send: true, next: 'second' });
  });
  it('is on disk while the app is off screen, where the phone may stop it, and only then', async () => {
    const el = await open(); await load();
    type(el, 'first'); press(el); type(el, 'second');
    const seen = vi.spyOn(document, 'visibilityState', 'get');
    const kept = () => localStorage.getItem('youcoded-draft-v1::composer:past:c1');
    seen.mockReturnValue('hidden'); document.dispatchEvent(new Event('visibilitychange'));
    expect(JSON.parse(kept()!).draft).toMatchObject({ text: 'first\n\nsecond', conversation: 'c1' });
    seen.mockReturnValue('visible'); document.dispatchEvent(new Event('visibilitychange'));
    expect(kept()).toBeNull(); seen.mockRestore();
  });
  it('goes back in the box when nothing can take it', async () => {
    const el = await open(); const { saved } = await load();
    type(el, 'are you there'); press(el);
    saved.returnSentToBox();
    expect(el.querySelectorAll('.user-bubble')).toHaveLength(1);
    expect(box(el).value).toBe('are you there');
    expect(saved.takenOver()).toMatchObject({ text: 'are you there', send: false });
  });
  it('an untouched box takes nothing over, so the app keeps its own saved draft', async () => {
    await open(); const { saved } = await load();
    expect(saved.takenOver()).toEqual({ text: null, send: false, next: '', focus: null });
  });
});

describe('giving way to the live chat', () => {
  async function handOver(props: { sessionId: string | null; noChat?: boolean; type?: string; browse?: unknown[]; listed?: boolean }) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'requestAnimationFrame', 'performance'] });
    const first = await load(); drawApp(['hello']);
    const el = openAgain(first.capture.buildSavedChat(chat))!;
    await load();
    const { SavedChatHandOver } = await import('../src/renderer/saved-chat/SavedChatHandOver');
    const past = await import('../src/renderer/state/past-chat-reader');
    const opened = vi.spyOn(past, 'openPastChat');
    (window as any).claude = { session: { browse: async () => props.browse ?? [] } };
    if (props.type) type(el, props.type);
    const takeOver = vi.fn(); const select = vi.fn();
    const root = document.getElementById('root')!; root.innerHTML = '<div id="live"></div><div id="app"></div>';
    const draw = (id: string) => { root.querySelector('#live')!.innerHTML = `<div data-chat-session-id="${id}"><div class="chat-scroll"><div class="timeline-entry">hello</div></div></div>`; };
    render(<SavedChatHandOver sessionId={props.sessionId} sessions={[{ id: 's1' }, { id: 's2' }]} chatView listed={props.listed ?? true} noChat={!!props.noChat} select={select} box={{ current: { takeOver } as any }} />, { container: root.querySelector('#app')! });
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    return { draw, wait, takeOver, select, opened, shown: () => !!document.getElementById('last-chat') };
  }
  afterEach(() => { vi.useRealTimers(); });

  it('stays until the live chat is drawn, then goes', async () => {
    const h = await handOver({ sessionId: 's1' });
    await h.wait(500); expect(h.shown()).toBe(true);
    h.draw('s1'); await h.wait(400); expect(h.shown()).toBe(false);
    expect(h.takeOver).not.toHaveBeenCalled();
  });
  it('hands over what was typed', async () => {
    const h = await handOver({ sessionId: 's1', type: 'more' });
    h.draw('s1'); await h.wait(400);
    expect(h.takeOver).toHaveBeenCalledWith(expect.objectContaining({ text: 'more', send: false }));
  });
  it('gives way to a newer chat when nothing was typed', async () => {
    const h = await handOver({ sessionId: 's2' });
    h.draw('s2'); await h.wait(400);
    expect(h.shown()).toBe(false); expect(h.select).not.toHaveBeenCalled();
  });
  it('keeps to its own chat when something was typed', async () => {
    const h = await handOver({ sessionId: 's2', type: 'more' });
    h.draw('s2'); await h.wait(100);
    expect(h.select).toHaveBeenCalledWith('s1'); expect(h.shown()).toBe(true); expect(h.takeOver).not.toHaveBeenCalled();
  });
  it('never gives the words to another chat while the list of chats is still coming', async () => {
    const h = await handOver({ sessionId: 's2', type: 'for s1', listed: false });
    h.draw('s2'); await h.wait(6_000);
    expect(h.takeOver).not.toHaveBeenCalled(); expect(h.shown()).toBe(true);
  });
  it('puts the words in the box when the chat itself never appears', async () => {
    const h = await handOver({ sessionId: 's1', type: 'more' });
    await h.wait(6_000);
    expect(h.takeOver).toHaveBeenCalledWith(expect.objectContaining({ text: 'more', send: false })); expect(h.shown()).toBe(false);
  });
  it('goes by itself when no list of chats ever comes', async () => {
    const h = await handOver({ sessionId: null, listed: false });
    await h.wait(19_000); expect(h.shown()).toBe(true);
    await h.wait(2_000); expect(h.shown()).toBe(false);
  });
  it('goes when there is no chat to open', async () => {
    const h = await handOver({ sessionId: null, noChat: true });
    await h.wait(400); expect(h.shown()).toBe(false);
    expect((window as any).YouCodedHost.invoke.mock.calls.some((c: unknown[]) => c.includes('android:forget-last-chat'))).toBe(true);
  });
});
