// @vitest-environment jsdom
// Keyboard and screen reader only: where focus goes when the control just pressed disappears, and what is said.
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import SessionStrip from '../src/renderer/components/SessionStrip';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';
import { useDialogFocus } from '../src/renderer/components/ui/use-dialog-focus';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { Dialog } from '../src/renderer/components/ui/Dialog';
import { markKeyboardStartOrClose, useFocusComposerAfterSwitch } from '../src/renderer/hooks/use-focus-composer-after-switch';
import { ReadAloudHost } from '../src/renderer/components/read-aloud/ReadAloudHost';
import { readAloud } from '../src/renderer/components/read-aloud/instance';
import { InitializingCover, INIT_SLOW_WARNING_MS } from '../src/renderer/components/InitializingCover';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1200 });
  (HTMLCanvasElement.prototype as any).getContext = () => ({ measureText: (t: string) => ({ width: t.length * 7 }), font: '' });
});
beforeEach(() => {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    tags: { list: async () => [] },
    providers: { list: async () => [], catalog: async () => [] },
    models: { onDownloadProgress: () => () => {} },
    session: { getMeta: async () => ({ tags: [], flags: {}, note: '' }) },
    on: { tagsChanged: () => () => {} },
    tts: {
      status: async () => ({ settings: { mode: null }, basic: { state: 'needs-download', sizeMb: 64 }, defaultTier: 'basic', cloud: { ready: false, reason: 'x' }, makers: [] }),
      stop: vi.fn(async () => ({ ok: true })), ack: vi.fn(), onEvent: () => () => {},
    },
  };
});
afterEach(() => { cleanup(); vi.useRealTimers(); document.body.innerHTML = ''; });

const tick = () => act(async () => { await Promise.resolve(); });
const keyboard = () => fireEvent.keyDown(document.body, { key: 'Enter' });
const mouse = (el: Element = document.body) => fireEvent.pointerDown(el);

describe('the All sessions menu', () => {
  const sess = (id: string) => ({ id, name: id, cwd: '/p', status: 'active', permissionMode: 'normal' }) as any;
  function mount(onResume: () => void = vi.fn()) {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
    render(
      <EscCloseProvider>
        <ArtifactProvider value={{ state: {} as any, dispatch: vi.fn() } as any}>
          <SessionStrip sessions={[sess('a'), sess('b')]} activeSessionId="a" onSelectSession={vi.fn()} onCreateSession={vi.fn()}
            onCloseSession={vi.fn()} onOpenResumeBrowser={onResume} onReorderSessions={vi.fn()} myWindowId={1} />
        </ArtifactProvider>
      </EscCloseProvider>,
      { container: root },
    );
    return document.querySelector<HTMLButtonElement>('[data-hint="All sessions"]')!;
  }
  const menu = () => document.querySelector('.session-menu');

  it('takes focus on a keyboard open, says it is open, and gives focus back', async () => {
    const trigger = mount();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    trigger.focus(); keyboard(); fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(menu()!.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await tick();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('leaves focus alone on a mouse open', () => {
    const trigger = mount();
    trigger.focus(); mouse(trigger); fireEvent.click(trigger);
    expect(document.activeElement).toBe(trigger);
  });

  it('has focus back on its own button before Resume opens, so Resume can return there', () => {
    const at: Array<Element | null> = [];
    const trigger = mount(() => at.push(document.activeElement));
    trigger.focus(); keyboard(); fireEvent.click(trigger);
    const resume = screen.getByRole('button', { name: /Resume/ });
    resume.focus(); keyboard(); fireEvent.click(resume);
    expect(at).toEqual([trigger]);
  });

  it('keeps the keyboard in the New session form that replaces the button pressed', () => {
    const trigger = mount();
    trigger.focus(); keyboard(); fireEvent.click(trigger);
    const open = screen.getByRole('button', { name: /New session/ });
    open.focus(); keyboard(); fireEvent.click(open);
    expect(screen.getByRole('group', { name: 'New session' }).contains(document.activeElement)).toBe(true);
  });
});

describe('a drawer that closes by going inert', () => {
  function Drawer() {
    const [open, setOpen] = useState(false);
    const isTop = useEscClose(open, () => setOpen(false));
    const ref = useDialogFocus(open, isTop, undefined, true);
    return (
      <>
        <button onClick={() => setOpen(true)}>Gear</button>
        <div ref={ref} inert={!open}><button>Row</button></div>
      </>
    );
  }
  it('takes focus on a keyboard open and returns it on Escape', async () => {
    render(<EscCloseProvider><Drawer /></EscCloseProvider>);
    const gear = screen.getByRole('button', { name: 'Gear' });
    gear.focus(); keyboard(); fireEvent.click(gear);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Row' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await tick();
    expect(document.activeElement).toBe(gear);
  });
});

describe('the message box after a chat is started or closed', () => {
  const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  const mount = (focus: () => void) => renderHook(
    ({ id, usable }) => useFocusComposerAfterSwitch(id, 'chat', focus, usable),
    { initialProps: { id: 'a' as string | null, usable: true } },
  );

  it('takes focus from the keyboard once the new chat can be typed in', async () => {
    const focus = vi.fn();
    const hook = mount(focus);
    keyboard(); markKeyboardStartOrClose('a');
    hook.rerender({ id: 'b', usable: false });
    await frame();
    expect(focus).not.toHaveBeenCalled();
    hook.rerender({ id: 'b', usable: true });
    await frame();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('takes focus when a chat behind the one on screen is closed', async () => {
    const focus = vi.fn();
    const hook = renderHook(({ chats }) => useFocusComposerAfterSwitch('a', 'chat', focus, true, chats), { initialProps: { chats: 2 } });
    keyboard(); markKeyboardStartOrClose(null);
    hook.rerender({ chats: 1 });
    await frame();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('takes the keyboard to the empty screen when the only chat is closed', async () => {
    const screenEl = document.body.appendChild(document.createElement('div'));
    screenEl.setAttribute('data-empty-screen', '');
    const button = screenEl.appendChild(document.createElement('button'));
    const hook = renderHook(({ id, chats }) => useFocusComposerAfterSwitch(id, 'chat', vi.fn(), true, chats), { initialProps: { id: 'a' as string | null, chats: 1 } });
    keyboard(); markKeyboardStartOrClose('a');
    hook.rerender({ id: null, chats: 0 });
    await frame();
    expect(document.activeElement).toBe(button);
  });

  it('does nothing for a mouse or finger', async () => {
    const focus = vi.fn();
    const hook = mount(focus);
    mouse(); markKeyboardStartOrClose('a');
    hook.rerender({ id: 'b', usable: true });
    await frame();
    expect(focus).not.toHaveBeenCalled();
  });
});

describe('what is named and said', () => {
  it('names the model on the model button, and keeps the keyboard there after a pick', async () => {
    render(<ModelPicker value={{ runtime: 'claude', alias: 'sonnet' }} onSelect={() => {}} includeClaude />);
    const button = await screen.findByRole('button', { name: /^Model: .*Sonnet/ });
    button.focus(); keyboard(); fireEvent.click(button);
    const row = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[data-model-picker-portal] button')].find((b) => /Haiku/.test(b.textContent ?? ''));
      expect(found).toBeTruthy();
      return found!;
    });
    row.focus(); keyboard(); fireEvent.click(row);
    expect(document.activeElement).toBe(button);
  });

  const openCard = async (before: () => void) => {
    render(<><textarea aria-label="box" /><EscCloseProvider><ReadAloudHost sessionId="s1" visible /></EscCloseProvider></>);
    before();
    await act(async () => { await readAloud().start('k1', 'Hello.', 's1'); });
    const card = screen.getByRole('dialog', { name: 'Read aloud' });
    await tick();
    return card;
  };
  const closeCard = () => act(async () => { await readAloud().stop(); });

  it('the read-aloud card takes focus from the keyboard', async () => {
    const card = await openCard(keyboard);
    await waitFor(() => expect(card.contains(document.activeElement)).toBe(true));
    await closeCard();
  });

  it('the read-aloud card leaves focus alone for a mouse', async () => {
    const card = await openCard(() => mouse());
    expect(card.contains(document.activeElement)).toBe(false);
    await closeCard();
  });

  it('the read-aloud card never pulls focus out of a text box, nor traps Tab there', async () => {
    const card = await openCard(() => { keyboard(); screen.getByLabelText('box').focus(); });
    expect(document.activeElement).toBe(screen.getByLabelText('box'));
    expect(card.contains(document.activeElement)).toBe(false);
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab' })).toBe(true);
    await closeCard();
  });

  it("names a popup's X once when the title already says Close", () => {
    render(<EscCloseProvider><Dialog open onClose={() => {}} title="Close session" noScreen="test">x</Dialog></EscCloseProvider>);
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('announces the stuck start-up warning', () => {
    vi.useFakeTimers();
    const { container } = render(<InitializingCover sessionId="s1" onOpenTerminal={() => {}}><p>Initializing session...</p></InitializingCover>);
    const region = container.querySelector('[aria-live="polite"]');
    expect(region).not.toBeNull();
    act(() => { vi.advanceTimersByTime(INIT_SLOW_WARNING_MS); });
    expect(region).toHaveTextContent('Something may be wrong');
  });
});
