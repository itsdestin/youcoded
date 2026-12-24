// @vitest-environment jsdom
// A page's chat pane is a compact message box inside the main window: it must leave the main box's notice height alone.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { useToastBottom } from '../src/renderer/hooks/useToastClearance';

function NoticeBottom() { return <span data-testid="bottom">{useToastBottom()}</span>; }
const bottom = () => screen.getByTestId('bottom').textContent;

beforeEach(() => {
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (window as any).claude = { session: { sendInput: vi.fn() }, skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) } };
  // jsdom lays nothing out: give every element a box 100px above the window's foot.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ top: window.innerHeight - 100, left: 0, width: 300, height: 60, right: 300, bottom: window.innerHeight - 40, x: 0, y: 0, toJSON: () => '' } as DOMRect);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const tree = (bars: React.ReactNode) => <ChatProvider><SkillProvider><NoticeBottom />{bars}</SkillProvider></ChatProvider>;
const main = <InputBar key="main" sessionId="main" provider="native" />;
const pageChat = <InputBar key="page" sessionId="page" provider="native" compact />;

describe('InputBar notice height', () => {
  it("closing a page's chat leaves the main box's height in place", () => {
    const view = render(tree([main, pageChat]));
    expect(bottom()).toBe('108px');
    view.rerender(tree([main]));
    expect(bottom()).toBe('108px');
  });

  it("the buddy's bar, compact and the only one in its window, publishes its height", () => {
    render(tree(<InputBar sessionId="buddy" provider="native" compact toastClearance />));
    expect(bottom()).toBe('108px');
  });
});
