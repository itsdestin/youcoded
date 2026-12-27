// @vitest-environment jsdom
// Two-computer runs 11 and 12: the window that LOST a chat to a move must (a) keep what was typed in the chat's old tab and (b) never be switched away from a different chat it was looking at.
// WHY this drives the REAL message box and the REAL tab-swap hook through the events the main process sends (helpers/tab-swap-harness.tsx):
// `session:replaced [old, '']`, the new tab's creation, then `session:replaced [old, new]`.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TabHarness, tabs } from './helpers/tab-swap-harness';
import { resetChatDraftForTests } from '../src/renderer/state/chat-draft';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }

const boxEl = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const tab = (id: string) => act(() => { tabs.select(id); });
const type = (text: string) => fireEvent.change(boxEl(), { target: { value: text } });

beforeEach(() => {
  (global as any).ResizeObserver = NoopResizeObserver;
  (window as any).claude = { native: { supported: true, send: vi.fn() }, session: { sendInput: vi.fn() }, skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) } };
});
afterEach(() => { cleanup(); resetChatDraftForTests(); });

describe('the window that lost a chat to a move (engine events from the run logs)', () => {
  it('on a DIFFERENT chat: stays there, and the typed text of the old tab is waiting in the new tab', () => {
    render(<TabHarness />);
    tab('X'); type('DRAFT-L1'); tab('Y');                    // typed on X, then looked at chat Y
    expect(screen.getByTestId('sel')).toHaveTextContent('Y');
    act(() => tabs.ended('X'));                            // the engine ended X (no tab named yet)
    act(() => tabs.create('W', 'X'));                               // the new watch tab appears (and the window selects it)
    act(() => tabs.replaced('X', 'W'));                       // the engine names the new tab
    expect(screen.getByTestId('sel')).toHaveTextContent('Y'); // never switched away
    expect(boxEl().value).toBe('');                            // Y's own box is untouched
    tab('W');                                                  // the person opens the moved chat later
    expect(boxEl().value).toBe('DRAFT-L1');                    // the draft is there; nothing was sent
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  it('on the OLD tab itself: the new tab is shown and holds the typed text', () => {
    render(<TabHarness />);
    tab('X'); type('DRAFT-L2');
    act(() => tabs.ended('X'));
    act(() => tabs.create('W', 'X'));
    act(() => tabs.replaced('X', 'W'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    expect(boxEl().value).toBe('DRAFT-L2');
  });

  it('an empty box carries nothing, and an off-screen move still leaves the person where they were', () => {
    render(<TabHarness />);
    act(() => tabs.ended('X'));
    act(() => tabs.create('W', 'X'));
    act(() => tabs.replaced('X', 'W'));
    expect(screen.getByTestId('sel')).toHaveTextContent('Y');
    tab('W');
    expect(boxEl().value).toBe('');
  });
});
