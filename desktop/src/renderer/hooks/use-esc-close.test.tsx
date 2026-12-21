// @vitest-environment jsdom
// Fix: pin jsdom here because vitest.config.ts only auto-applies jsdom to
// tests under `tests/**/*.tsx`; this file lives under `src/**/*.test.tsx`
// and would otherwise run in the default `node` env with no `window`.
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { EscCloseProvider, useEscClose, useEscStackEmpty, useDismissTop, useBackReturn } from './use-esc-close';

function pressEsc() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
}

function Overlay({ onClose }: { onClose: () => void }) {
  useEscClose(true, onClose);
  return <div />;
}

describe('useEscClose', () => {
  it('closes a single open overlay on ESC', () => {
    const onClose = vi.fn();
    render(
      <EscCloseProvider>
        <Overlay onClose={onClose} />
      </EscCloseProvider>,
    );
    pressEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not fire when open is false', () => {
    const onClose = vi.fn();
    function ClosedOverlay() {
      useEscClose(false, onClose);
      return <div />;
    }
    render(
      <EscCloseProvider>
        <ClosedOverlay />
      </EscCloseProvider>,
    );
    pressEsc();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('LIFO: closes the most-recently-opened overlay first', () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    render(
      <EscCloseProvider>
        <Overlay onClose={onCloseA} />
        <Overlay onClose={onCloseB} />
      </EscCloseProvider>,
    );
    pressEsc();
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();
  });

  it('removes entry from stack on unmount', () => {
    const onClose = vi.fn();
    function Parent({ show }: { show: boolean }) {
      return (
        <EscCloseProvider>
          {show && <Overlay onClose={onClose} />}
        </EscCloseProvider>
      );
    }
    const { rerender } = render(<Parent show={true} />);
    rerender(<Parent show={false} />);
    pressEsc();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('calls the latest onClose identity after re-render', () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    function ChangingOverlay({ cb }: { cb: () => void }) {
      useEscClose(true, cb);
      return <div />;
    }
    const { rerender } = render(
      <EscCloseProvider>
        <ChangingOverlay cb={onCloseA} />
      </EscCloseProvider>,
    );
    rerender(
      <EscCloseProvider>
        <ChangingOverlay cb={onCloseB} />
      </EscCloseProvider>,
    );
    pressEsc();
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();
  });

  it('useEscStackEmpty reflects stack state', () => {
    let captured: boolean[] = [];
    function Probe() {
      captured.push(useEscStackEmpty());
      return null;
    }
    function Harness({ open }: { open: boolean }) {
      return (
        <EscCloseProvider>
          <Probe />
          {open && <Overlay onClose={() => {}} />}
        </EscCloseProvider>
      );
    }
    const { rerender } = render(<Harness open={false} />);
    rerender(<Harness open={true} />);
    rerender(<Harness open={false} />);
    // First render: empty. After open: not empty. After close: empty.
    expect(captured[0]).toBe(true);
    expect(captured[captured.length - 2]).toBe(false);
    expect(captured[captured.length - 1]).toBe(true);
  });

  it('calls preventDefault when it handles ESC', () => {
    const onClose = vi.fn();
    render(
      <EscCloseProvider>
        <Overlay onClose={onClose} />
      </EscCloseProvider>,
    );
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(true);
  });

  it('does NOT preventDefault when stack is empty', () => {
    render(<EscCloseProvider><div /></EscCloseProvider>);
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(false);
  });

  it('useDismissTop pops the top of the stack and invokes its onClose', () => {
    const onClose = vi.fn();
    let dismiss: () => void = () => {};
    function Capturer() {
      dismiss = useDismissTop();
      return null;
    }
    render(
      <EscCloseProvider>
        <Capturer />
        <Overlay onClose={onClose} />
      </EscCloseProvider>,
    );
    act(() => { dismiss(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('useDismissTop is LIFO: closes the most-recently-opened overlay first', () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    let dismiss: () => void = () => {};
    function Capturer() {
      dismiss = useDismissTop();
      return null;
    }
    render(
      <EscCloseProvider>
        <Capturer />
        <Overlay onClose={onCloseA} />
        <Overlay onClose={onCloseB} />
      </EscCloseProvider>,
    );
    act(() => { dismiss(); });
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();
  });

  // A layered overlay (Resume browser: Organize sheet → expanded row → browser)
  // peels one layer per Esc and stays OPEN. Its entry must survive that press,
  // or the next Esc finds an empty stack: the browser won't close, and the
  // key falls through to the chat and interrupts the assistant.
  it('a layered overlay that peels one layer keeps its place: every Esc is consumed until it closes', () => {
    function Layered({ onClosed }: { onClosed: () => void }) {
      const [layers, setLayers] = React.useState(2);
      const [open, setOpen] = React.useState(true);
      useEscClose(open, () => {
        if (layers > 0) setLayers((n) => n - 1);
        else { setOpen(false); onClosed(); }
      });
      return <div data-layers={layers} />;
    }
    const onClosed = vi.fn();
    render(
      <EscCloseProvider>
        <Layered onClosed={onClosed} />
      </EscCloseProvider>,
    );
    const presses = [0, 1, 2].map(() => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => { window.dispatchEvent(ev); });
      return ev.defaultPrevented;
    });
    expect(presses).toEqual([true, true, true]);
    expect(onClosed).toHaveBeenCalledTimes(1);
    // Closed now: the next Esc is the chat's again.
    const after = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(after); });
    expect(after.defaultPrevented).toBe(false);
  });

  it('a panel beside the chat takes one Escape while focus is elsewhere; peels only with focus inside', () => {
    let inside = false;
    const onBack = vi.fn();
    function Panel() {
      useEscClose(true, onBack, { layeredWhile: () => inside });
      return null;
    }
    render(<EscCloseProvider><Panel /></EscCloseProvider>);
    const press = () => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => { window.dispatchEvent(ev); });
      return ev.defaultPrevented;
    };
    expect([press(), press(), press()]).toEqual([true, false, false]);
    expect(onBack).toHaveBeenCalledTimes(1);
    inside = true;
    expect([press(), press()]).toEqual([true, true]);
    expect(onBack).toHaveBeenCalledTimes(3);
  });

  it('Android Back keeps peeling a panel that Escape already spent, and never reports the stack empty while it is open', () => {
    // Re-review C2: a spent drawer counted as empty, which switched Android's
    // Back interception off — the next Back left the app with the drawer open.
    const onBack = vi.fn();
    let dismiss: () => void = () => {};
    const empties: boolean[] = [];
    function Panel() { useEscClose(true, onBack, { layeredWhile: () => false }); return null; }
    function Probe() { dismiss = useDismissTop(); empties.push(useEscStackEmpty()); return null; }
    render(<EscCloseProvider><Probe /><Panel /></EscCloseProvider>);
    // One Escape from the chat spends the panel…
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(onBack).toHaveBeenCalledTimes(1);
    // …but the stack is still not empty, and Back still reaches the panel.
    expect(empties[empties.length - 1]).toBe(false);
    act(() => { dismiss(); });
    act(() => { dismiss(); });
    expect(onBack).toHaveBeenCalledTimes(3);
  });

  it('useDismissTop is a no-op when the stack is empty', () => {
    let dismiss: () => void = () => {};
    function Capturer() {
      dismiss = useDismissTop();
      return null;
    }
    render(
      <EscCloseProvider>
        <Capturer />
      </EscCloseProvider>,
    );
    expect(() => act(() => { dismiss(); })).not.toThrow();
  });
});

// Final review F40: the guided tour's bubble takes Escape but is not a popup — Enter in the
// message box must keep working under it.
describe('an Escape-taking overlay that is not a popup', () => {
  it('closes on Escape but does not count as an open popup', async () => {
    const { usePopupOpen } = await import('./use-esc-close');
    const onClose = vi.fn();
    let popupOpen: () => boolean = () => true;
    function Tour() { useEscClose(true, onClose, { notPopup: true }); return null; }
    function Probe() { popupOpen = usePopupOpen(); return null; }
    render(<EscCloseProvider><Probe /><Tour /></EscCloseProvider>);
    expect(popupOpen()).toBe(false);
    pressEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a real popup still counts', async () => {
    const { usePopupOpen } = await import('./use-esc-close');
    let popupOpen: () => boolean = () => false;
    function Probe() { popupOpen = usePopupOpen(); return null; }
    render(<EscCloseProvider><Probe /><Overlay onClose={() => {}} /></EscCloseProvider>);
    expect(popupOpen()).toBe(true);
  });
});

// Destin, 2026-12-07: "back gestures dont go back properly, all return to chat". A place opened from
// the phone menu (which closes as it opens the place) comes back to the menu on Back.
describe('useBackReturn', () => {
  // WHY real frames, not a 50 ms sleep: useBackReturn waits two animation frames before it looks for the opened
  // place, and two frames take longer than 50 ms on a loaded machine, so the place was never seen (failed under
  // load, passed alone, 2026-12-19). A double frame requested AFTER back() runs after the hook's own two.
  const frames = async () => { await act(async () => { await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined)))); }); };
  function Harness({ api }: { api: { back?: (r: () => void) => () => void; dismiss?: () => void } }) {
    api.back = useBackReturn();
    api.dismiss = useDismissTop();
    return null;
  }
  function Place({ onClose }: { onClose: () => void }) { useEscClose(true, onClose); return null; }

  it('reopens the menu when Back closes the place', async () => {
    const api: { back?: (r: () => void) => () => void; dismiss?: () => void } = {};
    const reopen = vi.fn();
    const { rerender } = render(<EscCloseProvider><Harness api={api} /></EscCloseProvider>);
    act(() => { api.back!(reopen); });
    const close = () => rerender(<EscCloseProvider><Harness api={api} /></EscCloseProvider>);
    rerender(<EscCloseProvider><Harness api={api} /><Place onClose={close} /></EscCloseProvider>);
    await frames();
    act(() => api.dismiss!());
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it('does not reopen it when the place closes some other way', async () => {
    const api: { back?: (r: () => void) => () => void; dismiss?: () => void } = {};
    const reopen = vi.fn();
    const { rerender } = render(<EscCloseProvider><Harness api={api} /></EscCloseProvider>);
    act(() => { api.back!(reopen); });
    rerender(<EscCloseProvider><Harness api={api} /><Place onClose={() => {}} /></EscCloseProvider>);
    await frames();
    rerender(<EscCloseProvider><Harness api={api} /></EscCloseProvider>);
    expect(reopen).not.toHaveBeenCalled();
  });

  // Outside UX tester U5: closing a chat from the phone menu used to leave you on the chat.
  it('with always, reopens the menu however the popup closes', async () => {
    const api: { back?: (r: () => void, o?: { always?: boolean }) => () => void; dismiss?: () => void } = {};
    const reopen = vi.fn();
    const { rerender } = render(<EscCloseProvider><Harness api={api as any} /></EscCloseProvider>);
    act(() => { api.back!(reopen, { always: true }); });
    rerender(<EscCloseProvider><Harness api={api as any} /><Place onClose={() => {}} /></EscCloseProvider>);
    await frames();
    rerender(<EscCloseProvider><Harness api={api as any} /></EscCloseProvider>);
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it('gives Back somewhere to go when the place is not a popup (a page)', async () => {
    const api: { back?: (r: () => void) => () => void; dismiss?: () => void } = {};
    const reopen = vi.fn();
    // WHY frames run at once here: the old 50 ms real wait for two animation frames was shorter than
    // two frames on a loaded macOS runner, so Back had nothing registered yet (red on master CI).
    // Nothing else opens in this test, so running the frames immediately loses nothing.
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { cb(0); return 0; });
    render(<EscCloseProvider><Harness api={api} /></EscCloseProvider>);
    act(() => { api.back!(reopen); });
    act(() => api.dismiss!());
    raf.mockRestore();
    expect(reopen).toHaveBeenCalledTimes(1);
  });
});
