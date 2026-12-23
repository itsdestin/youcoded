// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { ReadAloudHost } from '../src/renderer/components/read-aloud/ReadAloudHost';
import UserMessage from '../src/renderer/components/UserMessage';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { readAloud } from '../src/renderer/components/read-aloud/instance';
import { FilepathToken } from '../src/renderer/components/FilepathToken';
import { speakableFromElement } from '../src/renderer/components/read-aloud/speakable';
import { useIsReading } from '../src/renderer/components/read-aloud/ReadAloudChip';
import { ReplyCopyButton } from '../src/renderer/components/ReplyCopyButton';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { fireEvent } from '@testing-library/react';

beforeEach(() => {
  (window as any).claude = { tts: {
    status: async () => ({ settings: { mode: null }, basic: { state: 'needs-download', sizeMb: 64 }, defaultTier: 'basic', cloud: { ready: false, reason: 'x' }, makers: [] }),
    download: vi.fn(() => new Promise(() => {})), remove: vi.fn(), speak: vi.fn(async () => ({ ok: true, via: 'builtin' })), stop: vi.fn(async () => ({ ok: true })), ack: vi.fn(),
    onEvent: () => () => {},
  } };
});

describe('the Read aloud card with several chats mounted', () => {
  it('is drawn once, in the chat the reading belongs to, with the approved first-time words', async () => {
    render(<><ReadAloudHost sessionId="s1" visible /><ReadAloudHost sessionId="s2" visible={false} /></>);
    await act(async () => { await readAloud().start('k1', 'Hello there.', 's1'); });
    expect(screen.getAllByRole('dialog', { name: 'Read aloud' })).toHaveLength(1);
    expect(screen.getByText('One-time download, about 64 MB.')).toBeTruthy();
    await act(async () => { await readAloud().stop(); });
  });

  it('is not drawn by a mounted chat that is hidden, even when it owns the reading', async () => {
    render(<ReadAloudHost sessionId="s1" visible={false} />);
    await act(async () => { await readAloud().start('k1', 'Hello there.', 's1'); });
    expect(screen.queryByRole('dialog', { name: 'Read aloud' })).toBeNull();
  });

  it('switching to another chat ends the reading and takes the card away', async () => {
    const { rerender } = render(<><ReadAloudHost sessionId="s1" visible /><ReadAloudHost sessionId="s2" visible={false} /></>);
    await act(async () => { await readAloud().start('k1', 'Hello there.', 's1'); });
    expect(readAloud().get().phase).toBe('offer');
    rerender(<><ReadAloudHost sessionId="s1" visible={false} /><ReadAloudHost sessionId="s2" visible /></>);
    await waitFor(() => expect(readAloud().get().phase).toBe('idle'));
    expect(screen.queryByRole('dialog', { name: 'Read aloud' })).toBeNull();
  });
});

describe('the card for a message in another language', () => {
  it('says why, names the language and size, and offers the voice you already have', async () => {
    (window as any).claude.tts.status = async () => ({ settings: { mode: null }, basic: { state: 'ready' }, basicLangs: { es: { state: 'needs-download', sizeMb: 20 } }, defaultTier: 'basic', cloud: { ready: false, reason: 'x' }, makers: [] });
    render(<ReadAloudHost sessionId="s1" visible />);
    await act(async () => { await readAloud().start('k1', 'He revisado tu presupuesto y encontré tres gastos que puedes recortar este mes.', 's1'); });
    expect(screen.getByText('Get the Spanish voice?')).toBeTruthy();
    expect(screen.getByText('One-time download, about 20 MB.')).toBeTruthy();
    await act(async () => { screen.getByRole('button', { name: 'Use Bella' }).click(); });
    expect(readAloud().get().phase).toBe('reading');
    await act(async () => { await readAloud().stop(); });
  });
});

describe('a cloud voice that needs something fixed', () => {
  it('offers Cloud providers beside Try again, and opens them', async () => {
    (window as any).claude.tts.status = async () => ({ settings: { mode: 'cloud' }, basic: { state: 'ready' }, defaultTier: 'basic', cloud: { ready: false, reason: 'No cloud voice is connected.' }, makers: [] });
    const opened = vi.fn(); window.addEventListener('youcoded:open-model-providers', opened);
    render(<ReadAloudHost sessionId="s1" visible />);
    await act(async () => { await readAloud().start('k1', 'Hello there.', 's1', { mode: 'cloud' }); });
    await act(async () => { screen.getByRole('button', { name: 'Open Cloud providers' }).click(); });
    expect(opened).toHaveBeenCalledTimes(1);
    expect(readAloud().get().phase).toBe('idle');
    window.removeEventListener('youcoded:open-model-providers', opened);
  });
  it('offers the billing page when the account is out of credit', async () => {
    const openExternal = vi.fn(async () => {}); (window as any).claude.shell = { openExternal };
    (window as any).claude.tts.status = async () => ({ settings: { mode: 'cloud' }, basic: { state: 'ready' }, defaultTier: 'basic', cloud: { ready: true }, makers: [] });
    (window as any).claude.tts.speak = async () => ({ ok: false, kind: 'failed', error: 'OpenRouter is out of credit.', help: { billingUrl: 'https://openrouter.ai/settings/credits' } });
    render(<ReadAloudHost sessionId="s1" visible />);
    await act(async () => { await readAloud().start('k1', 'Hello there.', 's1', { mode: 'cloud' }); });
    await act(async () => { (await screen.findByRole('button', { name: 'Open billing page' })).click(); });
    expect(openExternal).toHaveBeenCalledWith('https://openrouter.ai/settings/credits');
    await act(async () => { readAloud().dismissFailure(); });
  });
});

describe('what is read out of a sentence that names a file', () => {
  it('says the file name where its chip is drawn, and still skips other buttons', () => {
    const { container } = render(<p>I saved the report to <FilepathToken path="docs/budget.pdf" sessionId="s1" />, with <FilepathToken path="docs/notes.md" sessionId="s1" variant="inline" label="my notes" />.<button>Copy</button><button data-file-path="/p/sent.pdf">sent.pdf Open</button></p>);
    expect(speakableFromElement(container).trim()).toBe('I saved the report to budget.pdf, with my notes.');
  });
});

describe('Read aloud in the message menu', () => {
  it('is offered on your own messages as well as replies, and reads that message with its chat attached', async () => {
    const { container } = render(<div className="chat-scroll"><UserMessage message={{ id: 'u1', role: 'user', content: 'Please tidy the budget sheet.', timestamp: 1 }} sessionId="s1" showTimestamps /></div>);
    const el = container.querySelector<HTMLElement>('[data-read-key]')!;
    expect(el).toBeTruthy();
    const entries = buildContextMenu(el.querySelector('span') as HTMLElement) ?? [];
    const item: any = entries.find((e: any) => e.id === 'read-aloud');
    expect(item?.label).toBe('Read aloud');
    await act(async () => { item.run(); });
    await waitFor(() => expect((window as any).claude.tts.status).toBeDefined());
    // the timestamp is not read out
    expect(readAloud().get().key).toBe(el.dataset.readKey);
    expect(readAloud().get().sessionId).toBe('s1');
    await act(async () => { await readAloud().stop(); });
  });
});

describe('a message that is not being read', () => {
  it('does not redraw when the reading of ANOTHER message plays, pauses or stops', async () => {
    let renders = 0;
    const Bubble = () => { renders++; return <span>{useIsReading('mine') ? 'reading' : 'quiet'}</span>; };
    render(<Bubble />);
    const before = renders;
    await act(async () => { readAloud().showFrozen('someone-else', 's1'); });
    await act(async () => { readAloud().toggle(); });
    await act(async () => { await readAloud().stop(); });
    expect(renders).toBe(before);
    await act(async () => { readAloud().showFrozen('mine', 's1'); });
    expect(screen.getByText('reading')).toBeTruthy();
    await act(async () => { await readAloud().stop(); });
  });
});

describe('without a mouse', () => {
  it('Escape stops the voice', async () => {
    (window as any).claude.tts.status = async () => ({ settings: { mode: null }, basic: { state: 'ready' }, defaultTier: 'basic', cloud: { ready: false, reason: 'x' }, makers: [] });
    render(<EscCloseProvider><ReadAloudHost sessionId="s1" visible /></EscCloseProvider>);
    await act(async () => { await readAloud().start('k1', 'Hello there.', 's1'); });
    expect(readAloud().get().phase).toBe('reading');
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
    await waitFor(() => expect(readAloud().get().phase).toBe('idle'));
  });

  it('a reply has a Read aloud button a keyboard can reach', async () => {
    const start = vi.spyOn(readAloud(), 'start').mockResolvedValue(undefined);
    render(<div data-read-key="turn:1" data-read-session="s1"><p>Hello there.</p><ReplyCopyButton segments={[]} readable /></div>);
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(start).toHaveBeenCalledWith('turn:1', expect.stringContaining('Hello there.'), 's1');
    start.mockRestore();
  });
});
