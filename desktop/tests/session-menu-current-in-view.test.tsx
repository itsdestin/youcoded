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

afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; });

describe('opening the chat switcher', () => {
  beforeEach(() => { (window as unknown as { claude: unknown }).claude = {}; });
  const spy = () => {
    const seen: Array<[string | undefined, unknown]> = [];
    Element.prototype.scrollIntoView = function (this: HTMLElement, arg?: unknown) { seen.push([this.dataset.sessionId, arg]); };
    return seen;
  };
  it('scrolls a current chat that is cut off to the middle of the list', () => {
    layout();
    const seen = spy();
    open('s9');
    expect(seen).toEqual([['s9', { block: 'center' }]]);
  });
  it('leaves the list alone when the current chat is already in view', () => {
    layout();
    const seen = spy();
    open('s2');
    expect(seen).toEqual([]);
  });
});
