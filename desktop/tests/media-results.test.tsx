// @vitest-environment jsdom
// Card #267 task 6: results by media id — the picture box, "not on this computer", each failure notice, the maybe-charged line, and the picture menu.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaResults } from '../src/renderer/components/media/MediaResults';
import { MaybeChargedLine } from '../src/renderer/components/media/MaybeChargedLine';
import { mediaOutcome } from '../src/renderer/components/media/media-result';
import { clearMediaCache } from '../src/renderer/components/media/media-file';
import { formatMediaLine } from '../src/shared/media-outcome';
import type { MediaOutcomeLine } from '../src/shared/media-types';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import type { ToolCallState } from '../src/shared/types';

const platform = vi.hoisted(() => ({ openInOs: true, android: false, mediaOwner: false }));
vi.mock('../src/renderer/platform', () => ({ getCapabilities: () => ({ openInOs: platform.openInOs, mediaOwner: platform.mediaOwner }), isAndroid: () => platform.android, isRemoteMode: () => false, getPlatform: () => 'desktop' }));

const tool = (over: Partial<ToolCallState>): ToolCallState => ({ toolUseId: 't1', toolName: 'make_picture', input: {}, status: 'complete', ...over });
const okInfo = { ok: true, info: { mediaId: 'm_a1b2c3d4e5f60718', kind: 'picture', name: 'valley-sunset.png', maker: 'Google Nano Banana 2.1', costUsd: 0.03, width: 1024, height: 640, mime: 'image/png', onThisComputer: true, sizeBytes: 10 } };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let media: any; let blobN = 0;
const L = (o: MediaOutcomeLine) => formatMediaLine(o);
const MID = 'm_a1b2c3d4e5f60718';
const CH = 'ch_0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
beforeEach(() => {
  // A cleared charge is remembered on the device: without this one test hides the next one's line (CI's Node 22).
  window.localStorage?.clear();
  platform.openInOs = true; platform.android = false; platform.mediaOwner = false; blobN = 0;
  // WHY blob addresses (R5): jsdom has no object URLs, so they are stubbed and counted.
  (URL as any).createObjectURL = vi.fn(() => `blob:media-${blobN++}`);
  (URL as any).revokeObjectURL = vi.fn();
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
const SAVED = `Saved 2026-12-13 quiet valley.png; cost $0.03; media id ${MID}.\nFolder: /p/Generated Media\n${L({ kind: 'picture', charged: 'yes', id: MID, service: 'google' })}`;
const RELAY = 'mcp__youcoded-media-0a1b2c3d__make_picture';
const draw = (t: ToolCallState) => render(<MediaResults tools={[t]} sessionId="s1" />);

describe('reading a media call (G4/G5: only from the machine line, only our own tools)', () => {
  it('finds the media id in the line, for make_picture and the app\'s own relay name', () => {
    expect(mediaOutcome(tool({ response: SAVED }))).toEqual({ kind: 'picture', mediaId: MID });
    expect(mediaOutcome(tool({ toolName: RELAY, response: SAVED }))).toEqual({ kind: 'picture', mediaId: MID });
  });
  it('does not accept another MCP server\'s make_picture, nor a lookalike relay name', () => {
    for (const toolName of ['mcp__someone-else__make_picture', 'mcp__youcoded-media__make_picture', 'mcp__youcoded-media-xyz__make_picture', 'xmake_picture', 'mcp__youcoded-media-0a1b2c3d__make_music', 'mcp__someone-else__make_sound'])
      expect(mediaOutcome(tool({ toolName, response: SAVED })), toolName).toBeNull();
  });
  it('without the line nothing is guessed from the sentences', () => {
    expect(mediaOutcome(tool({ response: `Saved x.png; cost $0.03; media id ${MID}.` }))).toBeNull();
    expect(mediaOutcome(tool({ status: 'failed', error: 'The service refused the request, nothing charged.' }))).toBeNull();
  });
  it('leaves everything else alone: other tools, a running call, declined, stopped before sending, other', () => {
    expect(mediaOutcome(tool({ toolName: 'Bash', response: SAVED }))).toBeNull();
    expect(mediaOutcome(tool({ status: 'running' }))).toBeNull();
    expect(mediaOutcome(tool({ response: `The user declined.\n${L({ kind: 'declined', charged: 'none' })}` }))).toBeNull();
    expect(mediaOutcome(tool({ status: 'failed', error: `prompt is required.\n${L({ kind: 'other', charged: 'none' })}` }))).toBeNull();
    expect(mediaOutcome(tool({ status: 'failed', error: `Canceled before.\n${L({ kind: 'stopped', charged: 'none' })}` }))).toBeNull();
  });
  it('tells each failure apart by its kind', () => {
    const kind = (o: MediaOutcomeLine) => (mediaOutcome(tool({ status: 'failed', error: `Words.\n${L(o)}` })) as any)?.failure?.kind;
    expect(kind({ kind: 'refused', charged: 'none' })).toBe('refused');
    expect(kind({ kind: 'out-of-credit', charged: 'none', billing: 'openrouter' })).toBe('out-of-credit');
    expect(kind({ kind: 'not-set-up', charged: 'none', verify: 'openai' })).toBe('not-set-up');
    expect(kind({ kind: 'busy', charged: 'none' })).toBe('busy');
    expect(kind({ kind: 'unknown', charged: 'maybe', service: 'google', charge: CH })).toBe('unknown');
  });
  it('R11: classifying the same call again returns the same answer without redoing the work', () => {
    const a = mediaOutcome(tool({ toolUseId: 'memo-1', response: SAVED }));
    const b = mediaOutcome({ ...tool({ toolUseId: 'memo-1', response: SAVED }) });
    expect(b).toBe(a);
    expect(mediaOutcome(tool({ toolUseId: 'memo-1', status: 'failed', error: 'x' }))).not.toBe(a); // a different status is a different call state
  });
});

describe('the picture', () => {
  it('is read by media id (never a path) and drawn full width with its file box', async () => {
    const { container } = draw(tool({ response: SAVED }));
    const img = await waitFor(() => { const i = container.querySelector('img'); expect(i).not.toBeNull(); return i!; });
    expect(media.info).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
    expect(media.read).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
    expect(img.getAttribute('src')).toMatch(/^blob:media-/); // R5: a revocable object address, not a megabyte of text per picture
    expect(img.style.aspectRatio).toBe('1024 / 640'); // height reserved from the stored size
    expect(screen.getByText('valley-sunset.png')).toBeInTheDocument();
    expect(screen.getByText(/Nano Banana 2\.1/)).toBeInTheDocument(); // as approved: no company word in the box
    expect(screen.getByText(/\$0\.03/)).toBeInTheDocument(); // what it cost
  });
  it('drawn from ready-made bytes (the desktop door) the same as from base64 (the phone door)', async () => {
    media.read.mockResolvedValue({ ok: true, mime: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]), sizeBytes: 4 });
    const { container } = draw(tool({ response: SAVED }));
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toMatch(/^blob:media-/));
    const blob = (URL.createObjectURL as any).mock.calls[0][0] as Blob;
    expect(blob.size).toBe(4); expect(blob.type).toBe('image/png');
  });
  it('on a phone the box has no Open or View in folder (they act on the computer\'s files)', async () => {
    platform.openInOs = false;
    const { container } = draw(tool({ response: SAVED }));
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'View in folder' })).toBeNull();
  });
  it('Open and View in folder buttons call main with the id', async () => {
    draw(tool({ response: SAVED }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View in folder' }));
    await waitFor(() => { expect(media.openFile).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718'); expect(media.revealFile).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718'); });
  });
  it('Open and View in folder say so when the computer could not do it', async () => {
    media.openFile.mockResolvedValue({ ok: false, error: 'could not open it' });
    media.revealFile.mockResolvedValue({ ok: false, error: 'could not show it' });
    draw(tool({ response: SAVED }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(await screen.findByText('Couldn’t open it.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View in folder' }));
    expect(await screen.findByText('Couldn’t show the folder.')).toBeInTheDocument();
    media.openFile.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.queryByText('Couldn’t open it.')).toBeNull());
  });
  it('a tall picture is capped in height, and its loading stand-in has exactly the same shape', async () => {
    media.info.mockResolvedValue({ ok: true, info: { ...okInfo.info, width: 600, height: 1800 } });
    let release!: (v: unknown) => void;
    media.read.mockImplementation(() => new Promise((r) => { release = r; })); // hold the bytes so the stand-in can be looked at
    draw(tool({ response: SAVED }));
    const standIn = await waitFor(() => { const e = screen.getByRole('status', { name: 'Loading the picture' }); expect(e.style.aspectRatio).toBe('600 / 1800'); return e; });
    release({ ok: true, mime: 'image/png', base64: PNG_B64, sizeBytes: 70 });
    const img = await screen.findByAltText('valley-sunset.png');
    // 32rem tall at most: the width is the smaller of the column and 32rem * (width / height) = 10.667rem
    expect(img.style.width).toBe('min(100%, 10.667rem)');
    expect(img.style.aspectRatio).toBe('600 / 1800');
    expect(standIn.style.width).toBe(img.style.width);
  });
  it('a file made on another computer shows a box, not a broken picture', async () => {
    media.info.mockResolvedValue({ ok: true, info: { ...okInfo.info, onThisComputer: false } });
    const { container } = draw(tool({ response: SAVED }));
    expect(await screen.findByText(/Not on this computer/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(media.read).not.toHaveBeenCalled();
  });
  it('R4: a picture seen before mounts with the picture itself, no loading frame', async () => {
    const first = draw(tool({ response: SAVED }));
    await waitFor(() => expect(first.container.querySelector('img')).not.toBeNull());
    first.unmount();
    const second = draw(tool({ response: SAVED }));
    expect(second.container.querySelector('img')).not.toBeNull(); // first paint, synchronously
    expect(screen.queryByRole('status', { name: 'Loading the picture' })).toBeNull();
  });
  it('R4: the height is reserved as soon as the size is known, before the bytes arrive', async () => {
    media.read.mockReturnValue(new Promise(() => {})); // the bytes never come in this test
    draw(tool({ response: SAVED }));
    const box = await waitFor(() => { const e = screen.getByRole('status', { name: 'Loading the picture' }); expect(e.style.aspectRatio).toBe('1024 / 640'); return e; });
    expect(box.className).not.toMatch(/\bh-40\b/);
  });
  it('R5: pictures are held as revocable addresses and the oldest unused ones are let go', async () => {
    for (let i = 0; i < 16; i++) {
      const id = `m_${String(i).padStart(16, '0')}`;
      media.info.mockResolvedValue({ ok: true, info: { ...okInfo.info, mediaId: id } });
      const r = draw(tool({ toolUseId: `t${i}`, response: `Saved a.png; media id ${id}.\n${L({ kind: 'picture', charged: 'yes', id })}` }));
      await waitFor(() => expect(r.container.querySelector('img')).not.toBeNull());
      r.unmount();
    }
    expect((URL as any).createObjectURL).toHaveBeenCalledTimes(16);
    expect((URL as any).revokeObjectURL.mock.calls.length).toBeGreaterThanOrEqual(4);
  });
  it('R5: a picture still on screen is never revoked', async () => {
    const mounted = draw(tool({ response: SAVED }));
    const img = await waitFor(() => { const i = mounted.container.querySelector('img'); expect(i).not.toBeNull(); return i!; });
    const src = img.getAttribute('src');
    for (let i = 0; i < 16; i++) {
      const id = `m_${String(i + 100).padStart(16, '0')}`;
      media.info.mockResolvedValue({ ok: true, info: { ...okInfo.info, mediaId: id } });
      const r = render(<MediaResults tools={[tool({ toolUseId: `u${i}`, response: `Saved a.png; media id ${id}.\n${L({ kind: 'picture', charged: 'yes', id })}` })]} sessionId="s1" />);
      await waitFor(() => expect(r.container.querySelector('img')).not.toBeNull()); r.unmount();
    }
    expect((URL as any).revokeObjectURL).not.toHaveBeenCalledWith(src);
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
  it('R9: on the computer Save image as uses the save dialog and never a silent download', async () => {
    Object.defineProperty(window.navigator, 'clipboard', { value: { write: vi.fn() }, configurable: true });
    (globalThis as any).ClipboardItem = class {};
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    const entries: any[] = buildContextMenu(await made())!;
    delete media.saveAs; // main without the channel: nothing is downloaded behind his back
    await entries.find((e) => e.id === 'save-image').run();
    expect(click).not.toHaveBeenCalled();
    media.saveAs = vi.fn().mockResolvedValue({ ok: false, error: 'could not save it' });
    await entries.find((e) => e.id === 'save-image').run();
    expect(media.saveAs).toHaveBeenCalled(); expect(click).not.toHaveBeenCalled();
    click.mockRestore();
  });
  it('on a phone the menu has no Open file / View in folder, and Save image as downloads the bytes it already has', async () => {
    platform.openInOs = false;
    Object.defineProperty(window.navigator, 'clipboard', { value: { write: vi.fn() }, configurable: true });
    (globalThis as any).ClipboardItem = class {};
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const entries: any[] = buildContextMenu(await made())!;
    expect(entries.filter((e) => e.type === 'item').map((e) => e.label)).toEqual(['Copy image', 'Save image as…', 'Ask about this']);
    await entries.find((e) => e.id === 'save-image').run();
    expect(click).toHaveBeenCalledOnce(); expect(media.saveAs).not.toHaveBeenCalled();
    click.mockRestore();
  });
  // The app's web view ignores a download of the page's own bytes, so the row did nothing; its viewer can save and share.
  it('the phone app offers Open file instead of a Save image as that does nothing', async () => {
    platform.openInOs = false; platform.android = true; platform.mediaOwner = true;
    Object.defineProperty(window.navigator, 'clipboard', { value: { write: vi.fn() }, configurable: true });
    (globalThis as any).ClipboardItem = class {};
    const entries: any[] = buildContextMenu(await made())!;
    expect(entries.filter((e) => e.type === 'item').map((e) => e.label)).toEqual(['Copy image', 'Open file', 'Ask about this']);
    await entries.find((e) => e.id === 'open-file').run();
    expect(media.openFile).toHaveBeenCalledWith('s1', 'm_a1b2c3d4e5f60718');
  });
  it('a phone app connected to a computer gets neither: it cannot save a file, and the file is on the computer', async () => {
    platform.openInOs = false; platform.android = true;
    Object.defineProperty(window.navigator, 'clipboard', { value: { write: vi.fn() }, configurable: true });
    (globalThis as any).ClipboardItem = class {};
    expect(labels(await made())).toEqual(['Copy image', 'Ask about this']);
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
  const fail = (text: string, o: MediaOutcomeLine) => draw(tool({ status: 'failed', error: `${text}\n${L(o)}` }));
  it('refused: says so, nothing charged', () => {
    fail('The service refused the request, nothing charged. You may suggest different wording; never retry by yourself.', { kind: 'refused', charged: 'none' });
    expect(screen.getByText(/The service refused this/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing was charged/)).toBeInTheDocument();
  });
  it('out of credit: says so, with a button to that service\'s billing page from OUR table, never a url from the text', () => {
    fail('OpenRouter is out of credit. Nothing was charged. Billing page: https://evil.example/pay.', { kind: 'out-of-credit', charged: 'none', billing: 'openrouter' });
    expect(screen.getByText(/OpenRouter is out of credit\. Nothing was charged\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open billing page' }));
    expect((window as any).claude.shell.openExternal).toHaveBeenCalledWith('https://openrouter.ai/settings/credits');
  });
  it.each([['openai', 'https://platform.openai.com/settings/organization/billing/overview'], ['google', 'https://aistudio.google.com/billing']] as const)('billing for %s goes to its own page', (billing, url) => {
    fail('Out of credit. Nothing was charged.', { kind: 'out-of-credit', charged: 'none', billing });
    fireEvent.click(screen.getByRole('button', { name: 'Open billing page' }));
    expect((window as any).claude.shell.openExternal).toHaveBeenCalledWith(url);
  });
  it('R6 not set up: shows the service\'s full sentence and the button goes to that service\'s verification page', () => {
    fail("This account isn't set up for GPT Image yet. OpenAI needs this account verified before it will make pictures. Nothing was charged.", { kind: 'not-set-up', charged: 'none', verify: 'openai' });
    expect(screen.getByText(/This account isn't set up for GPT Image yet\. OpenAI needs this account verified before it will make pictures\. Nothing was charged\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open verification page' }));
    expect((window as any).claude.shell.openExternal).toHaveBeenCalledWith('https://platform.openai.com/settings/organization/general');
  });
  it('not set up with no page of ours to offer: the button goes to Cloud providers', () => {
    const opened = vi.fn(); window.addEventListener('youcoded:open-model-providers', opened);
    fail("This account isn't set up for X yet. Y. Nothing was charged.", { kind: 'not-set-up', charged: 'none' });
    fireEvent.click(screen.getByRole('button', { name: 'Open Cloud providers' }));
    expect(opened).toHaveBeenCalled(); expect((window as any).claude.shell.openExternal).not.toHaveBeenCalled();
  });
  it('busy: says to try again shortly', () => {
    fail('OpenRouter is busy right now. Nothing was charged. Try again shortly, only if the user asks.', { kind: 'busy', charged: 'none' });
    expect(screen.getByText(/OpenRouter is busy right/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing was charged/)).toBeInTheDocument();
  });
  it('an unknown cause is the general notice with Report bug, and says "Nothing was charged." only when that is certain', () => {
    fail('The service returned an error (HTTP 400). Nothing was charged.', { kind: 'unknown', charged: 'none' });
    expect(screen.getByText('Making the picture didn’t work')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
    expect(screen.getAllByText(/Nothing was charged\./).length).toBeGreaterThan(0);
  });
  it('R2/R13: when money may have moved it is never also said that nothing was charged', () => {
    fail('The service returned an error (HTTP 502). It may have been charged — check your Google account.', { kind: 'unknown', charged: 'maybe', service: 'google', charge: CH });
    expect(screen.getByText('Making the picture didn’t work')).toBeInTheDocument();
    expect(screen.getByText(/May have been charged — check your Google account\./)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was charged/)).toBeNull();
  });
  it('R10 contradictory money: a sentence that says "Nothing was charged" cannot override a line that says maybe, and the reverse', () => {
    fail('Out of credit. Nothing was charged.', { kind: 'out-of-credit', charged: 'maybe', service: 'openrouter', charge: CH, billing: 'openrouter' });
    expect(screen.queryByText(/Nothing was charged/)).toBeNull();
    expect(screen.getByText(/charged — check your OpenRouter/)).toBeInTheDocument();
    cleanup();
    fail('The service returned an error. It may have been charged — check your Google account.', { kind: 'unknown', charged: 'none' });
    expect(screen.queryByText(/May have been charged/)).toBeNull();
  });
});

describe('made but not saved', () => {
  it('says it was paid for, and shows no Clear (the charge is settled)', () => {
    draw(tool({ status: 'failed', error: `The picture was made and charged ($0.03) but could not be saved: disk full\n${L({ kind: 'other', charged: 'yes', service: 'google' })}` }));
    expect(screen.getByText(/The picture was made/)).toBeInTheDocument();
    expect(screen.getByText(/paid for/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });
  it('with a charge that may not have settled it also shows the maybe line', () => {
    draw(tool({ status: 'failed', error: `x\n${L({ kind: 'other', charged: 'maybe', service: 'google', charge: CH })}` }));
    expect(screen.getByText(/May have been charged — check your Google account\./)).toBeInTheDocument();
  });
});

describe('the maybe-charged line', () => {
  const unknown502 = `The service returned an error (HTTP 500). It may have been charged — check your Google account.\n${L({ kind: 'unknown', charged: 'maybe', service: 'google', charge: CH })}`;
  it('is a line under the notice, and Clear removes it through main', async () => {
    draw(tool({ status: 'failed', error: unknown502 }));
    expect(screen.getByText(/May have been charged — check your Google account\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(media.clearUnconfirmed).toHaveBeenCalledWith('s1', CH));
    await waitFor(() => expect(screen.queryByText(/May have been charged/)).toBeNull());
  });
  it('a charge main no longer knows is already cleared: the line goes away', async () => {
    media.clearUnconfirmed.mockResolvedValue({ ok: false, error: 'no such charge' });
    draw(tool({ status: 'failed', error: unknown502 }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(screen.queryByText(/May have been charged/)).toBeNull());
  });
  it('any other failure to clear keeps the line and says it could not be cleared', async () => {
    media.clearUnconfirmed.mockResolvedValue({ ok: false, error: 'disk full' });
    draw(tool({ status: 'failed', error: unknown502 }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(await screen.findByText('Couldn’t clear it, try again.')).toBeInTheDocument();
    expect(screen.getByText(/May have been charged/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear' })).not.toBeDisabled();
  });
  it('a Stop pressed after sending shows only the line (nothing failed)', () => {
    draw(tool({ status: 'failed', error: `Canceled after the request was sent.\n${L({ kind: 'stopped', charged: 'maybe', service: 'openai', charge: CH })}` }));
    expect(screen.getByText(/check your OpenAI account/)).toBeInTheDocument();
    expect(screen.queryByText('Making the picture didn’t work')).toBeNull();
  });
  it('without a charge id there is nothing main could clear, so no Clear button', () => {
    draw(tool({ status: 'failed', error: `x\n${L({ kind: 'unknown', charged: 'maybe', service: 'google' })}` }));
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });
});

describe('a load the connection dropped', () => {
  it('says it could not be loaded, not that it is missing, and Try again loads it', async () => {
    media.info.mockRejectedValueOnce(new Error('timed out'));
    const first = draw(tool({ response: SAVED }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This picture couldn’t be loaded.');
    expect(screen.queryByText(/on this computer/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('img')).toBeInTheDocument();
    first.unmount();
  });
  it('the same when the bytes are what did not arrive, and the failure is not remembered', async () => {
    media.read.mockRejectedValueOnce(new Error('timed out'));
    const first = draw(tool({ response: SAVED }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    first.unmount();
    draw(tool({ response: SAVED }));
    expect(await screen.findByRole('img')).toBeInTheDocument();
  });
});


describe('a cleared "may have been charged" line', () => {
  it('stays cleared when the chat is drawn again', async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
    (window as any).claude = { media: { clearUnconfirmed: vi.fn(async () => ({ ok: true })) } };
    const line = <MaybeChargedLine sessionId="s1" mc={{ chargeId: 'ch_kept_cleared', service: 'Google' }} />;
    const first = render(line);
    await act(async () => { screen.getByRole('button', { name: 'Clear' }).click(); });
    first.unmount();
    render(line);
    expect(screen.queryByText(/May have been charged/)).toBeNull();
    vi.unstubAllGlobals();
  });
});
