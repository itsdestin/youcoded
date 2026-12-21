// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerAgyNotice, createWithAgyNotice, getAgyNotice, resetAgyNotice } from '../src/renderer/state/agy-notice';
import { countTyping, movedOn, placeNow, startedHere, wasStartedHere } from '../src/renderer/state/screen-place';
import { formatAgyError } from '../src/shared/agy-errors';

const all = () => true;
let stop = () => {};
afterEach(() => { stop(); document.body.innerHTML = ''; });
const field = (html: string) => { document.body.innerHTML = html; return document.body.firstElementChild as HTMLElement; };
const raise = (el: HTMLElement, e: Event) => el.dispatchEvent(e);

describe('was the announced chat started in this window', () => {
  it('yes whether it is announced before or after the answer, and each start stands for one chat', async () => {
    let answer!: (info: unknown) => void;
    const start = startedHere(new Promise((r) => { answer = r; }));
    expect(wasStartedHere('mine')).toBe(true);
    expect(wasStartedHere('from-a-phone')).toBe(false);
    answer({ id: 'mine' }); await start;
    expect(wasStartedHere('from-a-phone')).toBe(false);
    await startedHere(Promise.resolve({ id: 'quick' }));
    await startedHere(Promise.resolve({ sessionId: 'terminal' }));
    expect(wasStartedHere('from-a-phone')).toBe(false);
    expect(wasStartedHere('quick')).toBe(true);
    expect(wasStartedHere('terminal')).toBe(true);
  });
  it('a new Antigravity chat waiting on the first-use notice stands for nothing until it really starts; a reopening never does', async () => {
    const create = vi.fn(async (args: any) => {
      if (!args.agyNoticeAccepted) throw new Error(formatAgyError('notice-required', 'not accepted', ''));
      return { id: args.resumeSessionId ?? 'mine' };
    });
    (window as any).claude = { session: { create } };
    try {
      const args = { name: 'n', cwd: '/p', provider: 'antigravity', skipPermissions: false } as any;
      const start = createWithAgyNotice(args);
      await vi.waitFor(() => expect(getAgyNotice().asking).toBe(true));
      expect(wasStartedHere('from-a-phone')).toBe(false);
      answerAgyNotice(true);
      await start;
      expect(wasStartedHere('from-a-phone')).toBe(false);
      expect(wasStartedHere('mine')).toBe(true);
      create.mockImplementation(async () => ({ id: 'past-1' }));
      await createWithAgyNotice({ ...args, resumeSessionId: 'past-1' });
      expect(wasStartedHere('past-1')).toBe(false);
    } finally { resetAgyNotice(); delete (window as any).claude; }
  });
  it('a start that was refused stands for nothing', async () => {
    const start = startedHere(Promise.reject(new Error('no')));
    await expect(start).rejects.toThrow('no');
    expect(wasStartedHere('from-a-phone')).toBe(false);
  });
});

describe('has the person moved on since clicking Resume', () => {
  it('another chat on screen counts; the reopening chat itself, or one the app closed, does not', () => {
    const from = placeNow('a');
    expect(movedOn(from, 'a', ['new'], all)).toBe(false);
    expect(movedOn(from, 'b', ['new'], all)).toBe(true);
    expect(movedOn(from, 'new', ['new'], all)).toBe(false);
    expect(movedOn(from, 'b', ['new'], (id) => id !== 'a')).toBe(false);
    expect(movedOn(placeNow(null), null, ['new'], all)).toBe(false);
    expect(movedOn(placeNow(null), 'b', ['new'], all)).toBe(true);
  });

  it('counts letters typed into text, terminals included; not shortcuts, buttons, switches or an ignored moment', () => {
    let ignored = false;
    stop = countTyping(() => ignored);
    const after = (el: HTMLElement, e: Event) => { const from = placeNow('a'); raise(el, e); return movedOn(from, 'a', [], all); };
    const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { bubbles: true, ...init });
    expect(after(field('<textarea></textarea>'), new Event('input', { bubbles: true }))).toBe(true);
    expect(after(field('<textarea></textarea>'), key({ key: 'x' }))).toBe(true);
    expect(after(field('<textarea></textarea>'), key({ key: 'c', ctrlKey: true }))).toBe(false);
    expect(after(field('<textarea></textarea>'), key({ key: 'ArrowDown' }))).toBe(false);
    expect(after(field('<div contenteditable="true"></div>'), new Event('input', { bubbles: true }))).toBe(true);
    expect(after(field('<input type="checkbox">'), new Event('input', { bubbles: true }))).toBe(false);
    expect(after(field('<button></button>'), key({ key: ' ' }))).toBe(false);
    ignored = true;
    expect(after(field('<textarea></textarea>'), new Event('input', { bubbles: true }))).toBe(false);
  });
});
