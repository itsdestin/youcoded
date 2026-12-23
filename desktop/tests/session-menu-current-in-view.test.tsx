// @vitest-environment jsdom
// With many chats, opening the switcher left the current chat cut off below the list's edge.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { SessionMenuLists } from '../src/renderer/components/header/SessionMenuLists';

const chats = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, name: `chat ${i}`, cwd: '/p' }));
const noop = () => {};

// jsdom lays nothing out: give the list its 316px and each row 48px.
function layout() {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(316);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(48);
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return Number(this.dataset.sessionIdx ?? 0) * 48; });
}
const open = (activeSessionId: string) => render(
  <SessionMenuLists sessions={chats as never} activeSessionId={activeSessionId} phone={false} shiftNavIdx={-1} dragId={null} dragActive={false}
    suppressClick={{ current: false }} onPointerDown={noop} onPointerMove={noop} onPointerUp={noop} onSelectSession={noop} onCloseSession={noop}
    closeMenu={noop} onRename={noop} cardActions={{} as never} onPastDetails={noop} />,
);

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('opening the chat switcher', () => {
  beforeEach(() => { (window as unknown as { claude: unknown }).claude = {}; layout(); });
  const listTop = (activeSessionId: string) =>
    open(activeSessionId).container.querySelector<HTMLElement>(`[data-session-id="${activeSessionId}"]`)!.closest<HTMLElement>('.scroll-mask')!.scrollTop;
  it('scrolls a current chat that is cut off to the middle of the list', () => {
    // Row 9 starts at 432; centring a 48px row in 316px leaves 134 above it.
    expect(listTop('s9')).toBe(298);
  });
  it('leaves the list alone when the current chat is already in view', () => {
    expect(listTop('s2')).toBe(0);
  });
});
