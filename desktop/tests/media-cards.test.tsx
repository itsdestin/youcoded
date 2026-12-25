// @vitest-environment jsdom
// Card #267 task 6: the media money card drawn from the `media-ask` fact, and what it sends back. The card never sends a price or a list of
// makers/limits (main keeps those); a second window sees it clear once another answers.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaAskCard } from '../src/renderer/components/media/MediaAskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { createSessionChatState, serializeChatState, deserializeChatState } from '../src/renderer/state/chat-types';
import { routeSessionLive } from '../src/renderer/state/transcript-batch';
import type { MediaAskFact } from '../src/shared/media-types';
import { clearMediaCache } from '../src/renderer/components/media/media-file';

vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({ useNarrowViewport: () => (globalThis as any).__narrow === true, NARROW_VIEWPORT_QUERY: '' }));

const makers = [
  { id: 'nano-banana', label: 'Nano Banana 2.1', service: 'Google', priceUsd: 0.03, priceKnown: true, approximate: true },
  { id: 'flux', label: 'FLUX', service: 'OpenRouter', priceUsd: 0.025, priceKnown: true, approximate: false },
];
const approve: MediaAskFact = { id: 'ma_1', kind: 'approve', media: 'picture', prompt: 'A quiet valley', makers, makerId: 'nano-banana', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15] }, at: 1 };
const limit: MediaAskFact = { id: 'ma_2', kind: 'limit', media: 'picture', prompt: 'A quiet valley', limit: { spentUsd: 5, limitUsd: 5, options: [10, 15, 20] }, at: 1 };
const chatgpt: MediaAskFact = { id: 'ma_3', kind: 'chatgpt-only', media: 'picture', prompt: 'x', at: 1 };
const none: MediaAskFact = { id: 'ma_4', kind: 'no-provider', media: 'picture', prompt: 'x', at: 1 };

let answer: ReturnType<typeof vi.fn>;
let openExternal: ReturnType<typeof vi.fn>;
beforeEach(() => {
  clearMediaCache(); (URL as any).createObjectURL = vi.fn(() => 'blob:edit-thumb'); (URL as any).revokeObjectURL = vi.fn();
  answer = vi.fn().mockResolvedValue({ ok: true });
  openExternal = vi.fn();
  (window as any).claude = { media: { answer }, shell: { openExternal }, session: { respondToPermission: vi.fn() } };
});
afterEach(() => { cleanup(); delete (window as any).claude; delete (globalThis as any).__narrow; });
const draw = (ask: MediaAskFact) => render(<ChatProvider><MediaAskCard sessionId="s1" ask={ask} /></ChatProvider>);

describe('the money card, drawn from the fact', () => {
  it('shows the request, the picked maker with its price, and the approved three buttons', () => {
    draw(approve);
    expect(screen.getByText('A quiet valley')).toBeInTheDocument();
    expect(screen.getByText('Make this picture?')).toBeInTheDocument();
    expect(screen.getAllByText('Nano Banana 2.1, from Google').length).toBeGreaterThan(0);
    expect(screen.getByText('About $0.03, charged to your Google account')).toBeInTheDocument();
    for (const b of ['Yes', 'Allow for this chat', 'No']) expect(screen.getByRole('button', { name: b })).toBeInTheDocument();
    expect(screen.getByText('Up to $5.00 if you allow it for this chat')).toBeInTheDocument();
  });
  it('Yes sends only the ask id, the choice and the maker id', async () => {
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_1', choice: 'approve', maker: 'nano-banana' }));
    expect(Object.keys(answer.mock.calls[0][0]).sort()).toEqual(['askId', 'choice', 'maker']); // never a price or a list
  });
  it('Allow for this chat and No map to their own choices', async () => {
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this chat' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_1', choice: 'allow-chat', maker: 'nano-banana' }));
    cleanup(); answer.mockClear();
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'What to do instead' }), { target: { value: 'Draw it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_1', choice: 'decline', note: 'Draw it' }));
  });
  it('an answer that main says is already taken is not an error (another window answered first)', async () => {
    answer.mockResolvedValue({ ok: false, error: 'no such ask' });
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(answer).toHaveBeenCalled());
    expect(screen.queryByText(/couldn.t confirm/i)).toBeNull();
  });
  it('with several accounts of one service the note names the account', () => {
    draw({ ...approve, makers: [{ ...makers[0], accountLabel: 'Work key' }, makers[1]] });
    expect(screen.getByText(/^About \$0\.03, charged to your Work key account$/)).toBeInTheDocument();
  });
  it('an edit shows what is being changed', () => {
    draw({ ...approve, edit: { name: 'cabin.png' } });
    expect(screen.getByText('Change this picture?')).toBeInTheDocument();
  });
  it('a picture from outside the project shows its folder and has no "Allow for this chat" (it can never apply)', () => {
    draw({ ...approve, edit: { name: 'tax.png', outside: true, folder: '/home/me/Documents' } });
    expect(screen.getByText(/tax\.png/)).toBeInTheDocument();
    expect(screen.getByText(/\/home\/me\/Documents/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Allow for this chat/ })).toBeNull();
    expect(screen.queryByText(/if you allow it for this chat/)).toBeNull(); // and the line about that button goes too
    expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
  });
  it('a picture inside the project keeps "Allow for this chat"', () => {
    draw({ ...approve, edit: { name: 'cabin.png' } });
    expect(screen.getByRole('button', { name: /Allow for this chat/ })).toBeInTheDocument();
  });
  it('G2: an edit shows a small copy of the picture, read from main by media id (never a path)', async () => {
    const read = vi.fn().mockResolvedValue({ ok: true, mime: 'image/png', base64: 'AAAA', sizeBytes: 3 });
    const info = vi.fn().mockResolvedValue({ ok: true, info: { mediaId: 'm_0123456789abcdef', kind: 'reference', name: 'cabin.png', onThisComputer: true } });
    (window as any).claude.media = { answer, read, info };
    const { container } = draw({ ...approve, edit: { name: 'cabin.png', mediaId: 'm_0123456789abcdef' } });
    const img = await waitFor(() => { const i = container.querySelector('img[alt="cabin.png"]'); expect(i).not.toBeNull(); return i!; });
    expect(read).toHaveBeenCalledWith('s1', 'm_0123456789abcdef');
    expect(img.getAttribute('src')).toMatch(/^blob:/);
  });
  it('G2: an edit whose picture cannot be shown still says what is being changed, with no broken picture', async () => {
    (window as any).claude.media = { answer, read: vi.fn().mockResolvedValue({ ok: false, error: 'no such file' }), info: vi.fn().mockResolvedValue({ ok: false, error: 'no such file' }) };
    const { container } = draw({ ...approve, edit: { name: 'cabin.png', mediaId: 'm_0123456789abcdef' } });
    expect(await screen.findByText(/cabin\.png/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });
  it('money is never spent by a stray Enter', () => {
    draw(approve);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(answer).not.toHaveBeenCalled();
  });
  it('no price is ever cut short: not in the Cost row, not in the open list of makers', () => {
    (globalThis as any).__narrow = true;
    draw({ ...approve, media: 'video', makers: [
      { id: 'veo-fast', label: 'Google Veo 3.1 Fast', service: 'OpenRouter', priceUsd: 0.8, priceKnown: true, approximate: true },
      { id: 'veo-lite', label: 'Google Veo 3.1 Lite', service: 'OpenRouter', priceUsd: 0.4, priceKnown: true, approximate: true },
    ], makerId: 'veo-fast' });
    const cost = screen.getByText('About $0.80, charged to your OpenRouter account');
    expect(cost.closest('.truncate')).toBeNull();
    fireEvent.click(screen.getByLabelText('Who makes it'));
    const rows = screen.getAllByRole('option');
    expect(rows.map((r) => r.textContent)).toEqual(['Google Veo 3.1 Fast, from OpenRouter · about $0.80', 'Google Veo 3.1 Lite, from OpenRouter · about $0.40']);
    for (const row of rows) expect(row.closest('.truncate')).toBeNull();
  });
  it('at phone width the maker can still be picked', () => {
    (globalThis as any).__narrow = true;
    draw(approve);
    expect(screen.getByLabelText('Who makes it')).toBeInTheDocument();
  });
});

describe('R1: an answer that did not take must not look dead', () => {
  it('a refusal from main shows main\'s own reason (not "could not confirm") and the buttons work again', async () => {
    answer.mockResolvedValueOnce({ ok: false, error: 'that maker was not offered' });
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    const note = await screen.findByRole('alert');
    expect(note).toHaveTextContent('that maker was not offered');
    expect(note).not.toHaveTextContent(/couldn.t confirm/i);
    expect(screen.getByRole('button', { name: 'Yes' })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
  });
  it('a call that fails outright says it could not confirm the answer arrived', async () => {
    answer.mockRejectedValueOnce(new Error('socket closed'));
    draw(approve);
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t confirm your answer/i);
  });
});

describe('R10: one answer, one effect; every window follows', () => {
  it('pressing twice while the first is on its way sends one answer', async () => {
    let done: (v: unknown) => void = () => {};
    answer.mockImplementation(() => new Promise((r) => { done = r; }));
    draw(approve);
    const b = screen.getByRole('button', { name: 'Yes' });
    fireEvent.click(b); fireEvent.click(b);
    expect(answer).toHaveBeenCalledTimes(1);
    done({ ok: true });
  });
});

describe('R8: a limit card with nothing to raise it to', () => {
  it('has Yes switched off (never a silent decline) and still offers Stop', async () => {
    draw({ ...limit, limit: { spentUsd: 5, limitUsd: 5, options: [] } });
    expect(screen.getByRole('button', { name: 'Raise limit and continue' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Raise limit and continue' }));
    expect(answer).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('New limit')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_2', choice: 'decline' }));
  });
});

describe('the limit card', () => {
  it('offers exactly the limits the fact carries, and Yes sends the picked one', async () => {
    draw(limit);
    expect(screen.getByText('Spending limit reached')).toBeInTheDocument();
    expect(screen.getByText('This chat has reached its $5 limit for pictures, videos and sound.')).toBeInTheDocument();
    const select = screen.getByLabelText('New limit');
    fireEvent.click(select);
    const labels = screen.getAllByRole('option').map((o) => o.textContent);
    expect(labels).toEqual(['$10', '$15', '$20']);
    fireEvent.click(screen.getByRole('option', { name: '$15' }));
    fireEvent.click(screen.getByRole('button', { name: 'Raise limit and continue' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_2', choice: 'approve', newLimit: 15 }));
  });
  it('Stop declines', async () => {
    draw(limit);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(answer).toHaveBeenCalledWith({ askId: 'ma_2', choice: 'decline' }));
  });
});

describe('R13: the same ask with a new price', () => {
  it('the maker list follows a price update that arrives on the same ask', () => {
    const r = draw(approve);
    expect(screen.getAllByText('Nano Banana 2.1, from Google').length).toBeGreaterThan(0);
    const updated = { ...approve, makers: [{ ...makers[0], priceUsd: 0.05 }, makers[1]] };
    r.rerender(<ChatProvider><MediaAskCard sessionId="s1" ask={updated} /></ChatProvider>);
    expect(screen.getAllByText(/About \$0\.05/).length).toBeGreaterThan(0);
    expect(screen.getByText(/^About \$0\.05, charged to/)).toBeInTheDocument();
  });
  it('a maker picked by the person stays picked when the prices change', () => {
    const r = draw(approve);
    fireEvent.click(screen.getByLabelText('Who makes it'));
    fireEvent.click(screen.getByRole('option', { name: /FLUX/ }));
    r.rerender(<ChatProvider><MediaAskCard sessionId="s1" ask={{ ...approve, makers: [makers[0], { ...makers[1], priceUsd: 0.04 }] }} /></ChatProvider>);
    expect(screen.getByText(/^\$0\.04, charged to/)).toBeInTheDocument();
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
