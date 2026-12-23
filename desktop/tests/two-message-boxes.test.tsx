// @vitest-environment jsdom
// Two message boxes are on screen with the chat beside a page (the main one hidden under it). What is pasted or
// asked about in one chat must go to that chat's box alone.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar, { type InputBarHandle } from '../src/renderer/components/InputBar';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { composeInsert } from '../src/renderer/components/context-menu/compose-insert';
import { LONG_PASTE_CHARS } from '../src/shared/pasted-text';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

const saveClipboardImage = vi.fn(async () => '/pics/a.png');
const savePastedText = vi.fn(async () => '/pastes/youcoded-paste-1-abc.txt');
let clipboard = '';

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  sessionStorage.clear();
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  saveClipboardImage.mockClear(); savePastedText.mockClear();
  (window as any).claude = {
    native: { supported: true, send: vi.fn() },
    session: { sendInput: vi.fn() },
    dialog: { saveClipboardImage },
    fs: { savePastedText },
    clipboard: { readText: async () => clipboard },
    skills: {
      list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]),
      getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]),
    },
  };
  Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => clipboard }, configurable: true });
});
afterEach(() => { cleanup(); delete (window as any).claude; });

function two() {
  const main = React.createRef<InputBarHandle>();
  const side = React.createRef<InputBarHandle>();
  const view = render(
    <ChatProvider><SkillProvider>
      <div data-chat-drop data-testid="main"><p className="main-words">main</p><InputBar ref={main} sessionId="main-chat" provider="native" /></div>
      <div data-chat-drop data-page-chat data-testid="side"><p className="side-words">side</p><InputBar ref={side} sessionId="side-chat" provider="native" compact /></div>
    </SkillProvider></ChatProvider>,
  );
  const box = (which: string) => view.getByTestId(which).querySelector('textarea') as HTMLTextAreaElement;
  return { main, side, box, view };
}
const attached = (r: React.RefObject<InputBarHandle | null>) => r.current!.readDraftPayload().attachments;

async function paste(box: HTMLTextAreaElement) {
  const items = buildContextMenu(box)!;
  const item = items.find((i) => i.type === 'item' && i.id === 'paste') as { run: () => Promise<void> };
  await act(async () => { await item.run(); });
}

describe('two message boxes on screen', () => {
  it('a picture pasted from the right-click menu goes to that box only', async () => {
    const { main, side, box } = two();
    clipboard = '';
    await paste(box('side'));
    expect(saveClipboardImage).toHaveBeenCalledTimes(1);
    expect(attached(side)).toEqual(['/pics/a.png']);
    expect(attached(main)).toEqual([]);
  });

  it('a long paste from the right-click menu becomes a card in that box only', async () => {
    const { main, side, box } = two();
    clipboard = 'x'.repeat(LONG_PASTE_CHARS + 1);
    await paste(box('side'));
    expect(savePastedText).toHaveBeenCalledTimes(1);
    expect(attached(side)).toHaveLength(1);
    expect(attached(main)).toEqual([]);
  });

  it('"Ask about this" goes to the box of the chat it was asked in', async () => {
    const { main, side, view } = two();
    const ask = async (selector: string) => {
      act(() => composeInsert({ ref: { id: selector, kind: 'chat', label: 'quote', quote: 'q' } }, view.container.querySelector(selector)!));
    };
    await ask('.side-words');
    expect(side.current!.readDraftPayload().text).toContain('quote');
    expect(main.current!.readDraftPayload().text).toBe('');
    await ask('.main-words');
    expect(main.current!.readDraftPayload().text).toContain('quote');
    expect(side.current!.readDraftPayload().text.match(/quote/g)).toHaveLength(1);
  });

  it('the buddy window has only a small box: it takes what is asked anywhere in that window', () => {
    const only = React.createRef<InputBarHandle>();
    render(
      <ChatProvider><SkillProvider>
        <div data-chat-drop><InputBar ref={only} sessionId="buddy-chat" provider="native" compact /></div>
      </SkillProvider></ChatProvider>,
    );
    // Asked on something drawn outside the chat area (a full-size picture), or already gone from the screen.
    act(() => composeInsert({ ref: { id: 'r', kind: 'chat', label: 'quote', quote: 'q' } }, document.body));
    expect(only.current!.readDraftPayload().text).toContain('quote');
  });

  it('two long pastes that finish saving together both become cards', async () => {
    const { side, box } = two();
    const done: Array<(path: string) => void> = [];
    savePastedText.mockImplementation(() => new Promise<string>((resolve) => { done.push(resolve); }));
    clipboard = 'x'.repeat(LONG_PASTE_CHARS + 1);
    await paste(box('side'));
    await paste(box('side'));
    await act(async () => { done[0]('/pastes/youcoded-paste-1-a.txt'); done[1]('/pastes/youcoded-paste-2-b.txt'); });
    expect(attached(side)).toEqual(['/pastes/youcoded-paste-1-a.txt', '/pastes/youcoded-paste-2-b.txt']);
  });
});
