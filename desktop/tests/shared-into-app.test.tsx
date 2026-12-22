// @vitest-environment jsdom
// Android's Share menu: the phone holds what was shared until the page can put it somewhere (use-shared-into-app.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { useSharedIntoApp, type SharedIn } from '../src/renderer/hooks/use-shared-into-app';
import { SHARE_NUDGE } from '../src/renderer/android-local-bridge';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

const photo = { path: '/data/x/photo.jpg', name: 'photo.jpg', url: '/shared/1' };
let waiting: SharedIn[] = [];
let line: string | null = null;
const takeShared = vi.fn(async () => waiting.shift() ?? null);
const sharedPaths = vi.fn(async (files: { path: string }[]) => files.map((f) => f.path));
const deliver = vi.fn();
const onNoChat = vi.fn();
const notices: string[] = [];
const onNotice = (e: Event) => notices.push((e as CustomEvent).detail.message);

function Host({ ready, target }: { ready: boolean; target: string | null }) {
  line = useSharedIntoApp({ ready, target, deliver, onNoChat });
  return null;
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  waiting = []; line = null; notices.length = 0;
  takeShared.mockClear(); sharedPaths.mockClear(); deliver.mockClear(); onNoChat.mockClear();
  (window as any).claude = { android: { takeShared, sharedPaths } };
  window.addEventListener(APP_NOTICE_EVENT, onNotice);
});
afterEach(() => { cleanup(); window.removeEventListener(APP_NOTICE_EVENT, onNotice); });

describe('something shared into the app', () => {
  it('is left with the phone until the app is ready, then goes to the open chat', async () => {
    waiting = [{ text: 'look', files: [photo] }];
    const view = render(<Host ready={false} target="s1" />);
    await settle();
    expect(takeShared).not.toHaveBeenCalled();
    view.rerender(<Host ready target="s1" />);
    await settle();
    expect(deliver).toHaveBeenCalledWith('s1', 'look', ['/data/x/photo.jpg']);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('arriving while the app is open is taken on the nudge', async () => {
    render(<Host ready target="s1" />);
    await settle();
    waiting = [{ text: 'a link', files: [] }];
    act(() => { window.dispatchEvent(new CustomEvent(SHARE_NUDGE)); });
    await settle();
    expect(deliver).toHaveBeenCalledWith('s1', 'a link', []);
    expect(sharedPaths).not.toHaveBeenCalled();
  });

  it('with no chat, asks for the new-chat screen once, says it is waiting, and lands in the chat that opens', async () => {
    waiting = [{ text: '', files: [photo] }];
    const view = render(<Host ready target={null} />);
    await settle();
    expect(onNoChat).toHaveBeenCalledTimes(1);
    expect(onNoChat).toHaveBeenCalledWith('Start a chat to add photo.jpg.');
    expect(line).toBe('Start a chat to add photo.jpg.');
    // A reconnect must not throw the person back into the form they closed.
    view.rerender(<Host ready={false} target={null} />);
    view.rerender(<Host ready target={null} />);
    await settle();
    expect(onNoChat).toHaveBeenCalledTimes(1);
    view.rerender(<Host ready target="new" />);
    await settle();
    expect(deliver).toHaveBeenCalledWith('new', '', ['/data/x/photo.jpg']);
    expect(line).toBeNull();
  });

  it('says why a file was left out, and delivers nothing when nothing could be read', async () => {
    waiting = [{ text: '', files: [], refused: ['clip.mov is larger than 100 MB, so it was not attached.'] }];
    render(<Host ready target="s1" />);
    await settle();
    expect(notices).toEqual(['clip.mov is larger than 100 MB, so it was not attached.']);
    expect(deliver).not.toHaveBeenCalled();
    expect(onNoChat).not.toHaveBeenCalled();
  });

  it('names every file left out in one notice, since a second notice would replace the first', async () => {
    waiting = [{ text: '', files: [], refused: ['a.mov was not attached.', 'b.mov was not attached.'] }];
    render(<Host ready target="s1" />);
    await settle();
    expect(notices).toEqual(['a.mov was not attached. b.mov was not attached.']);
  });

  it('does nothing outside the Android app', async () => {
    (window as any).claude = {};
    render(<Host ready target="s1" />);
    await settle();
    expect(deliver).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });
});
