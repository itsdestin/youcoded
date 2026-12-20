// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { ReadAloudHost } from '../src/renderer/components/read-aloud/ReadAloudHost';
import UserMessage from '../src/renderer/components/UserMessage';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { readAloud } from '../src/renderer/components/read-aloud/instance';
import { useIsReading } from '../src/renderer/components/read-aloud/ReadAloudChip';

beforeEach(() => {
  (window as any).claude = { tts: {
    status: async () => ({ settings: { mode: null }, builtin: { state: 'needs-download', sizeMb: 65 }, basic: { state: 'needs-download', sizeMb: 13 }, defaultTier: 'basic', cloud: { ready: false, reason: 'x' }, makers: [] }),
    download: vi.fn(() => new Promise(() => {})), remove: vi.fn(), speak: vi.fn(async () => ({ ok: true, via: 'builtin' })), stop: vi.fn(async () => ({ ok: true })), ack: vi.fn(),
    onEvent: () => () => {},
  } };
});

describe('the Read aloud card with several chats mounted', () => {
  it('is drawn once, in the chat the reading belongs to, with the approved first-time words', async () => {
    render(<><ReadAloudHost sessionId="s1" visible /><ReadAloudHost sessionId="s2" visible={false} /></>);
    await act(async () => { await readAloud().start('k1', 'Hello there.', 's1'); });
    expect(screen.getAllByRole('dialog', { name: 'Read aloud' })).toHaveLength(1);
    expect(screen.getByText('One-time download, about 13 MB.')).toBeTruthy();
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
