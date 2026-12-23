// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import PreferencesPopup from '../src/renderer/components/PreferencesPopup';

afterEach(cleanup);

// A write that did not happen is said beside its control, and the control goes back.
function setup(set: ReturnType<typeof vi.fn>) {
  (window as any).claude = { settings: { get: vi.fn().mockResolvedValue(undefined), set } };
}
const open = (props: Partial<React.ComponentProps<typeof PreferencesPopup>> = {}) =>
  render(<PreferencesPopup open onClose={() => {}} onOpenAdvanced={() => {}} {...(props as any)} />);

describe('PreferencesPopup failed saves', () => {
  it('a write answered false snaps the toggle back and shows Couldn\'t save, with Try again', async () => {
    const set = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    setup(set);
    open();
    const toggle = await screen.findByRole('switch', { name: 'Show turn duration' });
    const before = toggle.getAttribute('aria-checked');
    await act(async () => { fireEvent.click(toggle); });
    expect(await screen.findByText("Couldn't save the turn duration setting")).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Show turn duration' }).getAttribute('aria-checked')).toBe(before);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    await waitFor(() => expect(screen.queryByText(/Couldn't save/)).toBeNull());
    expect(screen.getByRole('switch', { name: 'Show turn duration' }).getAttribute('aria-checked')).not.toBe(before);
  });

  it('shows nothing when the write succeeds or is only slow', async () => {
    let finish!: (v: boolean) => void;
    setup(vi.fn(() => new Promise<boolean>((r) => { finish = r; })));
    open();
    // Looked up outside act(): inside it, the loaded settings would be held back while the lookup waits for them.
    const toggle = await screen.findByRole('switch', { name: 'Show turn duration' });
    await act(async () => { fireEvent.click(toggle); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.queryByText(/Couldn't save/)).toBeNull();
    await act(async () => { finish(true); });
    expect(screen.queryByText(/Couldn't save/)).toBeNull();
  });

  it('the notice is gone when the popup is closed and reopened', async () => {
    setup(vi.fn().mockRejectedValue(new Error('locked')));
    const { rerender } = open();
    const toggle = await screen.findByRole('switch', { name: 'Show turn duration' });
    await act(async () => { fireEvent.click(toggle); });
    await screen.findByText("Couldn't save the turn duration setting");
    rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);
    rerender(<PreferencesPopup open onClose={() => {}} onOpenAdvanced={() => {}} />);
    await screen.findByRole('switch', { name: 'Show turn duration' });
    expect(screen.queryByText(/Couldn't save/)).toBeNull();
  });

  // Review item 2: text fields never snap back while the person is typing, and are saved on blur or after a pause.
  it('typing in a text field during a failing save keeps the typed text; Try again sends the text as it is NOW', async () => {
    const set = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(true);
    setup(set);
    open();
    const box = await screen.findByRole('textbox', { name: 'Output style' }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'concise' } });
    await act(async () => { fireEvent.blur(box); });                       // blur saves at once
    expect(await screen.findByText("Couldn't save the output style")).toBeInTheDocument();
    expect((screen.getByRole('textbox', { name: 'Output style' }) as HTMLInputElement).value).toBe('concise'); // not wiped
    fireEvent.change(screen.getByRole('textbox', { name: 'Output style' }), { target: { value: 'concise and kind' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    await waitFor(() => expect(screen.queryByText(/Couldn't save/)).toBeNull());
    expect(set).toHaveBeenLastCalledWith('outputStyle', 'concise and kind');
  });

  it('saves text after a pause, not on every keystroke', async () => {
    vi.useFakeTimers();
    try {
      const set = vi.fn().mockResolvedValue(true);
      setup(set);
      open();
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      const box = screen.getByRole('textbox', { name: 'System prompt' });
      for (const v of ['a', 'ab', 'abc']) fireEvent.change(box, { target: { value: v } });
      expect(set).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(900); });
      expect(set).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledWith('systemPrompt', 'abc');
    } finally { vi.useRealTimers(); }
  });

  // Review item 4: Try again sends the control's CURRENT value.
  it('Try again after a failed toggle sends the value the switch is showing now, not the old failed one', async () => {
    const set = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    setup(set);
    open();
    const toggle = await screen.findByRole('switch', { name: 'Reduced motion' });
    await act(async () => { fireEvent.click(toggle); });                    // fails, snaps back to off
    await screen.findByText("Couldn't save the reduced motion setting");
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set).toHaveBeenLastCalledWith('preferReducedMotion', true);
  });

  // Review item 6: the notice sits directly under the control that failed.
  it('puts a failed toggle\'s notice directly under that toggle, not at the end of the group', async () => {
    setup(vi.fn().mockResolvedValue(false));
    open();
    const toggle = await screen.findByRole('switch', { name: 'Show turn duration' });
    await act(async () => { fireEvent.click(toggle); });
    const notice = await screen.findByText("Couldn't save the turn duration setting");
    // the next row after the failed one is the notice, before "Show per-turn metadata"
    const all = Array.from(document.querySelectorAll('section.space-y-2 > *'));
    const rowIdx = all.findIndex((el) => el.contains(screen.getByRole('switch', { name: 'Show turn duration' })));
    expect(all[rowIdx + 1].contains(notice)).toBe(true);
  });

  // Text typed inside the save pause survives the popup or app closing.
  describe('text still pending when the popup goes away', () => {
    const notices = () => { const got: string[] = []; const on = (e: Event) => got.push((e as CustomEvent).detail.message); window.addEventListener(APP_NOTICE_EVENT, on); return { got, off: () => window.removeEventListener(APP_NOTICE_EVENT, on) }; };
    const typeAndClose = async (set: ReturnType<typeof vi.fn>) => {
      setup(set);
      const view = open();
      const box = await screen.findByRole('textbox', { name: 'System prompt' });
      fireEvent.change(box, { target: { value: 'be brief' } });             // inside the pause: not sent yet
      expect(set).not.toHaveBeenCalled();
      view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);
      return view;
    };

    it('sends it once when the popup closes, with no toast when that works', async () => {
      const n = notices();
      const set = vi.fn().mockResolvedValue(true);
      await typeAndClose(set);
      await waitFor(() => expect(set).toHaveBeenCalledWith('systemPrompt', 'be brief'));
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(n.got).toEqual([]);
      n.off();
    });

    it.each([
      ['rejects', () => Promise.reject(new Error('locked'))],
      ['answers false', () => Promise.resolve(false)],
      ['answers ok:false', () => Promise.resolve({ ok: false })],
    ])('says so in a toast when the close-time save %s (no invented cause)', async (_n, answer) => {
      const n = notices();
      await typeAndClose(vi.fn(answer as () => Promise<unknown>));
      await waitFor(() => expect(n.got).toEqual(["Couldn't save your system prompt."]));
      n.off();
    });

    it('reopening waits for the close-time write before reading settings back, and a slow earlier load cannot overwrite a later one', async () => {
      let finishWrite!: (v: boolean) => void;
      const order: string[] = [];
      const set = vi.fn(() => new Promise<boolean>((r) => { finishWrite = (v) => { order.push('write done'); r(v); }; }));
      const get = vi.fn(async () => { order.push('get'); return undefined; });
      (window as any).claude = { settings: { get, set } };
      const view = open();
      fireEvent.change(await screen.findByRole('textbox', { name: 'System prompt' }), { target: { value: 'x' } });
      get.mockClear(); order.length = 0;
      view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);   // close: write starts, still running
      view.rerender(<PreferencesPopup open onClose={() => {}} onOpenAdvanced={() => {}} />);            // reopen at once
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(get).not.toHaveBeenCalled();                                                               // waiting for the write
      await act(async () => { finishWrite(true); });
      await waitFor(() => expect(get).toHaveBeenCalled());
      expect(order.indexOf('write done')).toBeLessThan(order.indexOf('get'));
    });

    // The commonest close: Close blurs the box first, so the save is already running as the popup goes.
    it.each([
      ['rejects', () => Promise.reject(new Error('locked'))],
      ['answers false', () => Promise.resolve(false)],
    ])('a save started by blur and still running at close toasts once when it %s', async (_n, answer) => {
      const n = notices();
      let finish!: () => void;
      const gate = new Promise<void>((r) => { finish = r; });
      setup(vi.fn(async () => { await gate; return (answer as () => Promise<unknown>)(); }));
      const view = open();
      const box = await screen.findByRole('textbox', { name: 'System prompt' });
      fireEvent.change(box, { target: { value: 'be brief' } });
      fireEvent.blur(box);                                                    // starts the save
      view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);   // popup closes while it runs
      await act(async () => { finish(); });
      await vi.waitFor(() => expect(n.got).toEqual(["Couldn't save your system prompt."]));
      // settle: no second toast arrives afterwards
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(n.got).toHaveLength(1);
      n.off();
    });

    it('a save started by the pause timer and still running at close toasts once on failure', async () => {
      vi.useFakeTimers();
      try {
        const n = notices();
        let finish!: () => void;
        const gate = new Promise<void>((r) => { finish = r; });
        setup(vi.fn(async () => { await gate; return false; }));
        const view = open();
        await act(async () => { await vi.advanceTimersByTimeAsync(10); });
        fireEvent.change(screen.getByRole('textbox', { name: 'Output style' }), { target: { value: 'kind' } });
        await act(async () => { await vi.advanceTimersByTimeAsync(900); });                // the pause ends: the save starts
        view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);
        await act(async () => { finish(); await vi.advanceTimersByTimeAsync(20); });
        expect(n.got).toEqual(["Couldn't save your output style."]);
        n.off();
      } finally { vi.useRealTimers(); }
    });

    it('successes at close toast nothing: blur-started, and a failure while the popup is still open shows the inline notice instead', async () => {
      const n = notices();
      const ok = vi.fn().mockResolvedValue(true);
      setup(ok);
      const view = open();
      const box = await screen.findByRole('textbox', { name: 'System prompt' });
      fireEvent.change(box, { target: { value: 'be brief' } });
      fireEvent.blur(box);
      view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);
      await vi.waitFor(() => expect(ok).toHaveBeenCalledTimes(1));
      // settle: a success toasts nothing
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(n.got).toEqual([]);
      n.off();
      // a failure that lands while the popup is still open is the inline notice, not a toast
      const n2 = notices();
      setup(vi.fn().mockResolvedValue(false));
      open();
      const box2 = await screen.findByRole('textbox', { name: 'Output style' });
      fireEvent.change(box2, { target: { value: 'x' } });
      await act(async () => { fireEvent.blur(box2); });
      expect(await screen.findByText("Couldn't save the output style")).toBeInTheDocument();
      expect(n2.got).toEqual([]);
      n2.off();
    });

    it('a close-time write that never settles does not keep "Loading preferences" up forever', async () => {
      vi.useFakeTimers();
      try {
        const get = vi.fn().mockResolvedValue(undefined);
        (window as any).claude = { settings: { get, set: vi.fn(() => new Promise<boolean>(() => {})) } };
        const view = open();
        await act(async () => { await vi.advanceTimersByTimeAsync(10); });
        fireEvent.change(screen.getByRole('textbox', { name: 'System prompt' }), { target: { value: 'x' } });
        fireEvent.blur(screen.getByRole('textbox', { name: 'System prompt' }));        // a write that will never answer
        view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);
        view.rerender(<PreferencesPopup open onClose={() => {}} onOpenAdvanced={() => {}} />);
        get.mockClear();
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(get).not.toHaveBeenCalled();                                              // still waiting, briefly
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(get).toHaveBeenCalled();                                                  // gave up waiting and loaded
        expect(screen.getByRole('textbox', { name: 'System prompt' })).toBeInTheDocument();
      } finally { vi.useRealTimers(); }
    });

    // The toast follows the same newest-write-decides rule as the inline notice.
    const gates = () => { const list: Array<(v: unknown) => void> = []; const rejecters: Array<(e: unknown) => void> = []; const make = () => new Promise<unknown>((res, rej) => { list.push(res); rejecters.push(rej); }); return { list, make }; };
    const closed = <PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />;
    const reopened = <PreferencesPopup open onClose={() => {}} onOpenAdvanced={() => {}} />;

    it('an OLDER write that fails while a NEWER one reached the disk says nothing (no false alarm)', async () => {
      const n = notices();
      const g = gates();
      setup(vi.fn(() => g.make()));
      const view = open();
      const box = await screen.findByRole('textbox', { name: 'System prompt' });
      fireEvent.change(box, { target: { value: 'a' } }); fireEvent.blur(box);          // older write A running
      fireEvent.change(box, { target: { value: 'ab' } }); fireEvent.blur(box);         // newer write B running
      view.rerender(closed);
      await act(async () => { g.list[1](true); g.list[0](false); await new Promise((r) => setTimeout(r, 20)); }); // B ok, A fails
      expect(n.got).toEqual([]);
      n.off();
    });

    it('two failing writes of one field (one running, one started by the close) toast exactly once', async () => {
      const n = notices();
      const g = gates();
      setup(vi.fn(() => g.make()));
      const view = open();
      const box = await screen.findByRole('textbox', { name: 'System prompt' });
      fireEvent.change(box, { target: { value: 'a' } }); fireEvent.blur(box);          // write A running
      fireEvent.change(box, { target: { value: 'ab' } });                              // more typed: pause still pending
      view.rerender(closed);                                                           // close starts write B
      await vi.waitFor(() => expect(g.list).toHaveLength(2));
      await act(async () => { g.list[0](false); g.list[1](false); });
      await vi.waitFor(() => expect(n.got).toEqual(["Couldn't save your system prompt."]));
      // settle: still exactly one toast
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(n.got).toHaveLength(1);
      n.off();
    });

    it('reopening waits for BOTH a running write and the close-time write', async () => {
      const g = gates();
      const get = vi.fn().mockResolvedValue(undefined);
      (window as any).claude = { settings: { get, set: vi.fn(() => g.make()) } };
      const view = open();
      const box = await screen.findByRole('textbox', { name: 'System prompt' });
      fireEvent.change(box, { target: { value: 'a' } }); fireEvent.blur(box);          // write A running
      fireEvent.change(box, { target: { value: 'ab' } });                              // pending
      view.rerender(closed);                                                           // close starts write B
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
      get.mockClear();
      view.rerender(reopened);                                                         // reopen at once
      await act(async () => { g.list[0](true); await new Promise((r) => setTimeout(r, 30)); });
      expect(get).not.toHaveBeenCalled();                                              // A done, B still running: keep waiting
      await act(async () => { g.list[1](true); });
      await waitFor(() => expect(get).toHaveBeenCalled());
    });

    it('a slow earlier load cannot overwrite a later one', async () => {
      let releaseOld!: () => void;
      const slow = new Promise<void>((r) => { releaseOld = r; });
      let calls = 0;
      const get = vi.fn(async (k: string) => {
        if (k !== 'systemPrompt') return undefined;
        const mine = ++calls;
        if (mine === 1) { await slow; return 'OLD'; }
        return 'NEW';
      });
      (window as any).claude = { settings: { get, set: vi.fn().mockResolvedValue(true) } };
      const view = open();                                                                              // first load: slow
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });                          // its reads have started
      view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);
      view.rerender(<PreferencesPopup open onClose={() => {}} onOpenAdvanced={() => {}} />);            // second load: fast
      const box = await screen.findByRole('textbox', { name: 'System prompt' }) as HTMLTextAreaElement;
      await waitFor(() => expect(box.value).toBe('NEW'));
      // settle: the slow earlier load lands after the later one and must change nothing
      await act(async () => { releaseOld(); await new Promise((r) => setTimeout(r, 20)); });
      expect((screen.getByRole('textbox', { name: 'System prompt' }) as HTMLTextAreaElement).value).toBe('NEW');
    });

    it('the window going away inside the pause sends the pending text (pagehide, listened to only while open)', async () => {
      const set = vi.fn().mockResolvedValue(true);
      setup(set);
      const view = open();
      fireEvent.change(await screen.findByRole('textbox', { name: 'Output style' }), { target: { value: 'kind' } });
      expect(set).not.toHaveBeenCalled();
      window.dispatchEvent(new Event('pagehide'));
      expect(set).toHaveBeenCalledWith('outputStyle', 'kind');
      // closed: no listener left, so a later pagehide sends nothing more
      view.rerender(<PreferencesPopup open={false} onClose={() => {}} onOpenAdvanced={() => {}} />);
      set.mockClear();
      window.dispatchEvent(new Event('pagehide'));
      expect(set).not.toHaveBeenCalled();
    });
  });
});

// A remote screen whose connection dropped: showing the built-in defaults as if they were saved
// invited typing over the real system prompt.
describe('PreferencesPopup when the settings cannot be read', () => {
  it('shows the failure with Try again instead of made-up controls, then the real values', async () => {
    const get = vi.fn().mockRejectedValue(new Error('not connected'));
    const set = vi.fn().mockResolvedValue(true);
    (window as any).claude = { settings: { get, set } };
    open();
    expect(await screen.findByText("Couldn't load your preferences.")).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    get.mockImplementation(async (field: string) => (field === 'systemPrompt' ? 'be kind' : undefined));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect((await screen.findByRole('textbox', { name: 'System prompt' }) as HTMLTextAreaElement).value).toBe('be kind');
    expect(set).not.toHaveBeenCalled();
  });
});
