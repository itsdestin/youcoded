// @vitest-environment jsdom
// Two-computer runs 11 and 12: the window that LOST a chat to a move must (a) keep what was typed in the chat's old tab and (b) never be switched away from a different chat it was looking at.
// WHY this drives the REAL message box (InputBar, with its own per-tab draft store) and the REAL tab-follow rules through the event sequence the engine sends on the losing device,
// taken from the run logs: the old tab ends -> `session:destroyed [old, 0]`; the new watch tab is created (and the window selects it); then `session:destroyed [old, 0, new]`. A harness holds the tab list and the selected tab as App does.
import '@testing-library/jest-dom/vitest';
import React, { useCallback, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar, { type InputBarHandle } from '../src/renderer/components/InputBar';
import { createHandOverFollow, type HandOverFollow } from '../src/renderer/state/hand-over-follow';
import { chooseAfterDestroyedHere } from '../src/renderer/state/swap-tab';
import { resetChatDraftForTests } from '../src/renderer/state/chat-draft';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
let api: { create(id: string): void; destroyed(id: string, focus?: string): void; select(id: string): void; selected(): string | null } | null = null;

/** The window's side of the three events, written the way App.tsx wires them (selection on create; the destroyed handler). */
function Harness({ follow }: { follow: HandOverFollow }) {
  const box = useRef<InputBarHandle>(null);
  const [ids, setIds] = useState<string[]>(['X', 'Y']);
  const [sel, setSel] = useState<string | null>('Y');
  const selRef = useRef<string | null>('Y'); selRef.current = sel;
  const idsRef = useRef<string[]>(ids); idsRef.current = ids;
  const waitRef = useRef<string | null>(null);
  api = {
    // a new session is selected when it is created (App.selectCreatedSession)
    create: useCallback((id: string) => { follow.created(id, selRef.current); setIds((p) => [...p, id]); setSel(id); }, [follow]),
    destroyed: useCallback((id: string, focus?: string) => {
      const out = follow.destroyed({ id, focusId: focus ?? null, selected: selRef.current, existingIds: idsRef.current });
      if (out.select) setSel(out.select); else if (out.wait) waitRef.current = out.wait;
      setIds((p) => p.filter((x) => x !== id));
      setSel((cur) => chooseAfterDestroyedHere({ destroyedId: id, currentId: cur, remainingIds: idsRef.current.filter((x) => x !== id), focusSessionId: focus ?? null }));
    }, [follow]),
    select: (id: string) => setSel(id),
    selected: () => selRef.current,
  };
  return <ChatProvider><SkillProvider><span data-testid="sel">{sel}</span><InputBar ref={box} sessionId={sel ?? 'none'} provider="native" /></SkillProvider></ChatProvider>;
}

const boxEl = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const tab = (id: string) => act(() => { api!.select(id); });
const type = (text: string) => fireEvent.change(boxEl(), { target: { value: text } });

beforeEach(() => {
  (global as any).ResizeObserver = NoopResizeObserver;
  (window as any).claude = { native: { supported: true, send: vi.fn() }, session: { sendInput: vi.fn() }, skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) } };
});
afterEach(() => { cleanup(); api = null; resetChatDraftForTests(); });

describe('the window that lost a chat to a move (engine events from the run logs)', () => {
  it('on a DIFFERENT chat: stays there, and the typed text of the old tab is waiting in the new tab', () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('DRAFT-L1'); tab('Y');                    // typed on X, then looked at chat Y
    expect(screen.getByTestId('sel')).toHaveTextContent('Y');
    act(() => api!.destroyed('X'));                            // the engine ended X (no tab named yet)
    act(() => api!.create('W'));                               // the new watch tab appears (and the window selects it)
    act(() => api!.destroyed('X', 'W'));                       // the engine names the new tab
    expect(screen.getByTestId('sel')).toHaveTextContent('Y'); // never switched away
    expect(boxEl().value).toBe('');                            // Y's own box is untouched
    tab('W');                                                  // the person opens the moved chat later
    expect(boxEl().value).toBe('DRAFT-L1');                    // the draft is there; nothing was sent
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  it('on the OLD tab itself: the new tab is shown and holds the typed text', () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('DRAFT-L2');
    act(() => api!.destroyed('X'));
    act(() => api!.create('W'));
    act(() => api!.destroyed('X', 'W'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    expect(boxEl().value).toBe('DRAFT-L2');
  });

  it('an empty box carries nothing, and an off-screen move still leaves the person where they were', () => {
    render(<Harness follow={createHandOverFollow()} />);
    act(() => api!.destroyed('X'));
    act(() => api!.create('W'));
    act(() => api!.destroyed('X', 'W'));
    expect(screen.getByTestId('sel')).toHaveTextContent('Y');
    tab('W');
    expect(boxEl().value).toBe('');
  });
});
