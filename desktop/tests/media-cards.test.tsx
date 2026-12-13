// @vitest-environment jsdom
// Card #267 task 6: the media money card drawn from the `media-ask` fact, and what it sends back. The card never sends a price or a list of
// makers/limits (main keeps those); a second window sees it clear once another answers.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaAskCard } from '../src/renderer/components/media/MediaAskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { createSessionChatState, serializeChatState, deserializeChatState } from '../src/renderer/state/chat-types';
import { routeSessionLive } from '../src/renderer/state/transcript-batch';
import type { MediaAskFact } from '../src/shared/media-types';

vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({ useNarrowViewport: () => (globalThis as any).__narrow === true, NARROW_VIEWPORT_QUERY: '' }));

const makers = [
  { id: 'nano-banana', label: 'Google Nano Banana 2.1', priceUsd: 0.03, priceKnown: true, approximate: true },
  { id: 'flux', label: 'FLUX', priceUsd: 0.025, priceKnown: true, approximate: false },
];
const approve: MediaAskFact = { id: 'ma_1', kind: 'approve', media: 'picture', prompt: 'A quiet valley', makers, makerId: 'nano-banana', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15] }, at: 1 };
const limit: MediaAskFact = { id: 'ma_2', kind: 'limit', media: 'picture', prompt: 'A quiet valley', limit: { spentUsd: 5, limitUsd: 5, options: [10, 15, 20] }, at: 1 };
const chatgpt: MediaAskFact = { id: 'ma_3', kind: 'chatgpt-only', media: 'picture', prompt: 'x', at: 1 };
const none: MediaAskFact = { id: 'ma_4', kind: 'no-provider', media: 'picture', prompt: 'x', at: 1 };

let answer: ReturnType<typeof vi.fn>;
let openExternal: ReturnType<typeof vi.fn>;
beforeEach(() => {
  answer = vi.fn().mockResolvedValue({ ok: true });
  openExternal = vi.fn();
  (window as any).claude = { media: { answer }, shell: { openExternal }, session: { respondToPermission: vi.fn() } };
});
afterEach(() => { cleanup(); delete (window as any).claude; delete (globalThis as any).__narrow; });
const draw = (ask: MediaAskFact) => render(<ChatProvider><MediaAskCard sessionId="s1" ask={ask} /></ChatProvider>);

describe('the money card, drawn from the fact', () => {
  it('shows the request, the picked maker with its price, and the approved three buttons', () => {
    draw(approve);
    expect(screen.getByText('“A quiet valley”')).toBeInTheDocument();
    expect(screen.getByText('Making a picture')).toBeInTheDocument();
    expect(screen.getAllByText(/Google Nano Banana 2\.1 · about \$0\.03/).length).toBeGreaterThan(0);
    for (const b of ['Approve', 'Allow for this chat', 'Decline']) expect(screen.getByRole('button', { name: b })).toBeInTheDocument();
    expect(screen.getByText(/covers more pictures up to this chat’s \$5\.00 limit/)).toBeInTheDocument();
  });
  it('Approve sends only the ask id, the choice and the maker id', async () => {
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_1', choice: 'approve', maker: 'nano-banana' }));
    expect(Object.keys(answer.mock.calls[0][0]).sort()).toEqual(['askId', 'choice', 'maker']); // never a price or a list
  });
  it('Allow for this chat and Decline map to their own choices', async () => {
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this chat' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_1', choice: 'allow-chat', maker: 'nano-banana' }));
    cleanup(); answer.mockClear();
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_1', choice: 'decline' }));
  });
  it('an answer that main says is already taken is not an error (another window answered first)', async () => {
    answer.mockResolvedValue({ ok: false, error: 'no such ask' });
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(answer).toHaveBeenCalled());
    expect(screen.queryByText(/couldn.t confirm/i)).toBeNull();
  });
  it('an edit shows what is being changed', () => {
    draw({ ...approve, edit: { path: '/p/cabin.png', name: 'cabin.png' } });
    expect(screen.getByText('Changing a picture')).toBeInTheDocument();
  });
  it('at phone width the maker picker moves under the request', () => {
    (globalThis as any).__narrow = true;
    draw(approve);
    expect(screen.getByLabelText('Who makes it')).toBeInTheDocument();
  });
});

describe('the limit card', () => {
  it('offers exactly the limits the fact carries, and Continue sends the picked one', async () => {
    draw(limit);
    expect(screen.getByText('This chat has reached its $5 spending limit for image, video and audio generation.')).toBeInTheDocument();
    const select = screen.getByLabelText('New limit');
    fireEvent.click(select);
    const labels = screen.getAllByRole('option').map((o) => o.textContent);
    expect(labels).toEqual(['Raise to $10', 'Raise to $15', 'Raise to $20']);
    fireEvent.click(screen.getByRole('option', { name: 'Raise to $15' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_2', choice: 'approve', newLimit: 15 }));
  });
  it('Stop declines', async () => {
    draw(limit);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_2', choice: 'decline' }));
  });
});

describe('the two notices', () => {
  it('ChatGPT plan: says so, points at chatgpt.com, and Connect a provider opens Cloud providers', async () => {
    const opened = vi.fn(); window.addEventListener('youcoded:open-model-providers', opened);
    draw(chatgpt);
    expect(screen.getByText(/Your ChatGPT plan only includes image generation on chatgpt\.com/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open chatgpt.com' }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://chatgpt.com'));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_3', choice: 'decline' }));
    cleanup(); answer.mockClear();
    draw(chatgpt);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a provider' }));
    await waitFor(() => expect(opened).toHaveBeenCalled());
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_3', choice: 'approve' }));
  });
  it('no provider: its own sentence and Not now', async () => {
    draw(none);
    expect(screen.getByText('Making images here needs a paid image provider. Connect one to continue.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_4', choice: 'decline' }));
  });
});

describe('every window and a phone share the card', () => {
  const route = (state: any, ask: MediaAskFact | null) => {
    let s = state; routeSessionLive({ sessionId: 's', kind: 'media-ask', ask } as any, { batcher: { push: (a: any) => { s = chatReducer(s, a); } }, contextTokens: () => null } as any); return s;
  };
  it('the fact reaches the conversation and clears when another window answers', () => {
    const a: any = route(new Map([['s', createSessionChatState()]]), approve);
    expect(a.get('s').mediaAsk).toEqual(approve);
    const b = route(a, null);
    expect(b.get('s').mediaAsk).toBeNull();
  });
  it('the same ask repeated to a late window changes nothing', () => {
    const a: any = route(new Map([['s', createSessionChatState()]]), approve);
    expect(route(a, { ...approve })).toBe(a);
  });
  it('survives being handed to a phone as saved state', () => {
    const a: any = route(new Map([['s', createSessionChatState()]]), approve);
    const back: any = deserializeChatState(JSON.parse(JSON.stringify(serializeChatState(a))));
    expect(back.get('s').mediaAsk).toEqual(approve);
  });
});
