// @vitest-environment jsdom
// Card #267 task 6: results by media id — the picture box, "not on this computer", each failure notice, the maybe-charged line, and the picture menu.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaResults } from '../src/renderer/components/media/MediaResults';
import { mediaOutcome } from '../src/renderer/components/media/media-result';
import { clearMediaCache } from '../src/renderer/components/media/media-file';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import type { ToolCallState } from '../src/shared/types';

vi.mock('../src/renderer/platform', () => ({ getCapabilities: () => ({ openInOs: true }), isAndroid: () => false, isRemoteMode: () => false }));

const tool = (over: Partial<ToolCallState>): ToolCallState => ({ toolUseId: 't1', toolName: 'make_picture', input: {}, status: 'complete', ...over });
const okInfo = { ok: true, info: { mediaId: 'm_a1b2c3d4e5f60718', kind: 'picture', name: 'valley-sunset.png', maker: 'Google Nano Banana 2.1', costUsd: 0.03, width: 1024, height: 640, mime: 'image/png', onThisComputer: true, sizeBytes: 10 } };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let media: any;
beforeEach(() => {
  clearMediaCache();
  media = {
    info: vi.fn().mockResolvedValue(okInfo),
    read: vi.fn().mockResolvedValue({ ok: true, mime: 'image/png', base64: PNG_B64, sizeBytes: 70 }),
    openFile: vi.fn().mockResolvedValue({ ok: true }), revealFile: vi.fn().mockResolvedValue({ ok: true }),
    saveAs: vi.fn().mockResolvedValue({ ok: true }), clearUnconfirmed: vi.fn().mockResolvedValue({ ok: true }),
  };
  (window as any).claude = { media, shell: { openExternal: vi.fn() } };
});
afterEach(() => { cleanup(); delete (window as any).claude; document.body.innerHTML = ''; });
const SAVED = 'Saved 2026-12-13 quiet valley.png; cost $0.03; media id m_a1b2c3d4e5f60718.\nFolder: /p/Generated Media';
const draw = (t: ToolCallState) => render(<MediaResults tools={[t]} sessionId="s1" />);

describe('reading a media call', () => {
  it('finds the media id in a saved result, for make_picture and the relay name', () => {
    expect(mediaOutcome(tool({ response: SAVED }))).toEqual({ kind: 'picture', mediaId: 'm_a1b2c3d4e5f60718' });
    expect(mediaOutcome(tool({ toolName: 'mcp__youcoded-media__make_picture', response: SAVED }))).toEqual({ kind: 'picture', mediaId: 'm_a1b2c3d4e5f60718' });
  });
  it('leaves everything else alone: other tools, a running call, a declined call, a result it cannot place', () => {
    expect(mediaOutcome(tool({ toolName: 'Bash', response: SAVED }))).toBeNull();
    expect(mediaOutcome(tool({ status: 'running' }))).toBeNull();
    expect(mediaOutcome(tool({ response: 'The user declined. Nothing was made or charged.' }))).toBeNull();
    expect(mediaOutcome(tool({ status: 'failed', error: 'prompt is required: say what the picture should show.' }))).toBeNull();
    expect(mediaOutcome(tool({ status: 'failed', error: 'Canceled: the user stopped this before anything was sent. Nothing was charged.' }))).toBeNull();
  });
  it('tells each failure apart from the runner\'s own sentences', () => {
    const kind = (e: string) => (mediaOutcome(tool({ status: 'failed', error: e })) as any)?.failure?.kind;
    expect(kind('The service refused the request, nothing charged. You may suggest different wording.')).toBe('refused');
    expect(kind('OpenRouter is out of credit. Nothing was charged. Billing page: https://openrouter.ai/settings/credits.')).toBe('out-of-credit');
    expect(kind("This account isn't set up for GPT Image yet. OpenAI needs this account verified. Nothing was charged.")).toBe('not-set-up');
    expect(kind('OpenRouter is busy right now. Nothing was charged. Try again shortly, only if the user asks.')).toBe('busy');
    expect(kind('The service returned an error (HTTP 500). It may have been charged — check your Google account.')).toBe('unknown');
  });
});

describe('the picture', () => {
  it('is read by media id (never a path) and drawn full width with its file box', async () => {
    const { container } = draw(tool({ response: SAVED }));
    const img = await waitFor(() => { const i = container.querySelector('img'); expect(i).not.toBeNull(); return i!; });
    expect(media.info).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
    expect(media.read).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(img.style.aspectRatio).toBe('1024 / 640'); // height reserved from the stored size
    expect(screen.getByText('valley-sunset.png')).toBeInTheDocument();
    expect(screen.getByText(/Google Nano Banana 2\.1 · \$0\.03/)).toBeInTheDocument();
  });
  it('Open and View in folder buttons call main with the id', async () => {
    draw(tool({ response: SAVED }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View in folder' }));
    await waitFor(() => { expect(media.openFile).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718'); expect(media.revealFile).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718'); });
  });
  it('a file made on another computer shows a box, not a broken picture', async () => {
    media.info.mockResolvedValue({ ok: true, info: { ...okInfo.info, onThisComputer: false } });
    const { container } = draw(tool({ response: SAVED }));
    expect(await screen.findByText(/Not on this computer/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(media.read).not.toHaveBeenCalled();
  });
  it('an unknown id is the same box', async () => {
    media.info.mockResolvedValue({ ok: false, error: 'no such file' });
    draw(tool({ response: SAVED }));
    expect(await screen.findByText('This picture isn’t on this computer')).toBeInTheDocument();
  });
});

describe('the picture menu', () => {
  const labels = (img: HTMLElement) => (buildContextMenu(img) ?? []).filter((e) => e.type === 'item').map((e: any) => e.label);
  async function made() {
    const scroll = document.createElement('div'); scroll.className = 'chat-scroll'; document.body.appendChild(scroll);
    render(<MediaResults tools={[tool({ response: SAVED })]} sessionId="s1" />, { container: scroll });
    return waitFor(() => { const i = scroll.querySelector('img'); expect(i).not.toBeNull(); return i as HTMLElement; });
  }
  it('offers the approved five items in order', async () => {
    Object.defineProperty(window.navigator, 'clipboard', { value: { write: vi.fn() }, configurable: true });
    (globalThis as any).ClipboardItem = class {};
    expect(labels(await made())).toEqual(['Copy image', 'Save image as…', 'Open file', 'View in folder', 'Ask about this']);
  });
  it('each action goes by media id', async () => {
    Object.defineProperty(window.navigator, 'clipboard', { value: { write: vi.fn() }, configurable: true });
    (globalThis as any).ClipboardItem = class {};
    const entries: any[] = buildContextMenu(await made())!;
    for (const id of ['save-image', 'open-file', 'reveal']) await entries.find((e) => e.id === id).run();
    expect(media.saveAs).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
    expect(media.openFile).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
    expect(media.revealFile).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
  });
  it('Ask about this carries the media id, not the picture\'s bytes', async () => {
    const spy = vi.fn(); window.addEventListener('youcoded:compose-insert', spy);
    const ask: any = buildContextMenu(await made())!.find((e: any) => e.id === 'ask');
    ask.run();
    expect(spy.mock.calls[0][0].detail.ref.quote).toBe('Picture: valley-sunset.png (media id m_a1b2c3d4e5f60718)');
  });
  it('without main\'s open / folder calls the menu does not offer them (no dead items)', async () => {
    delete media.openFile; delete media.revealFile;
    Object.defineProperty(window.navigator, 'clipboard', { value: { write: vi.fn() }, configurable: true });
    (globalThis as any).ClipboardItem = class {};
    expect(labels(await made())).toEqual(['Copy image', 'Save image as…', 'Ask about this']);
  });
});

describe('failures draw the approved notices', () => {
  const fail = (error: string) => draw(tool({ status: 'failed', error }));
  it('refused: says so, nothing charged', () => {
    fail('The service refused the request, nothing charged. You may suggest different wording; never retry by yourself.');
    expect(screen.getByText('The service refused this request. Nothing was charged.')).toBeInTheDocument();
  });
  it('out of credit: says so, with a button to that service\'s billing page', () => {
    fail('OpenRouter is out of credit. Nothing was charged. Billing page: https://openrouter.ai/settings/credits.');
    expect(screen.getByText(/OpenRouter is out of credit\. Nothing was charged\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open billing page' }));
    expect((window as any).claude.shell.openExternal).toHaveBeenCalledWith('https://openrouter.ai/settings/credits');
  });
  it('not set up: names the maker, with a way to Cloud providers', () => {
    const opened = vi.fn(); window.addEventListener('youcoded:open-model-providers', opened);
    fail("This account isn't set up for GPT Image yet. OpenAI needs this account verified. Nothing was charged.");
    expect(screen.getByText(/This account isn't set up for GPT Image yet\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Cloud providers' }));
    expect(opened).toHaveBeenCalled();
  });
  it('busy: says to try again shortly', () => {
    fail('OpenRouter is busy right now. Nothing was charged. Try again shortly, only if the user asks.');
    expect(screen.getByText(/OpenRouter is busy right now\. Nothing was charged\. Try again shortly\./)).toBeInTheDocument();
  });
  it('an unknown cause is the general notice with Report bug and no invented cause', () => {
    fail('The service returned an error (HTTP 500). Nothing was charged.');
    expect(screen.getByText('Making the picture didn’t work')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
  });
});

describe('the maybe-charged line', () => {
  const text = 'The service returned an error (HTTP 500). It may have been charged — check your Google account. charge id ch_0a1b2c3d4e5f60718.';
  it('is a line under the notice, and Clear removes it through main', async () => {
    draw(tool({ status: 'failed', error: text }));
    expect(screen.getByText(/May have been charged — check your Google account\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(media.clearUnconfirmed).toHaveBeenCalledWith('s1', 'ch_0a1b2c3d4e5f60718'));
    await waitFor(() => expect(screen.queryByText(/May have been charged/)).toBeNull());
  });
  it('a Stop pressed after sending shows only the line (nothing failed)', () => {
    draw(tool({ status: 'failed', error: 'Canceled after the request was sent. It may have been charged — check your OpenAI account.' }));
    expect(screen.getByText(/check your OpenAI account/)).toBeInTheDocument();
    expect(screen.queryByText('Making the picture didn’t work')).toBeNull();
  });
  it('without a charge id there is nothing main could clear, so no Clear button', () => {
    draw(tool({ status: 'failed', error: 'The service returned an error (HTTP 500). It may have been charged — check your Google account.' }));
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });
});
