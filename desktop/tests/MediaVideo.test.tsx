// @vitest-environment jsdom
// The video job card: making, Stop, the finished card, and a video that never arrived.
import '@testing-library/jest-dom/vitest';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaResults } from '../src/renderer/components/media/MediaResults';
import { clock, timeLeft } from '../src/renderer/components/media/MediaVideo';
import { mediaOutcome } from '../src/renderer/components/media/media-result';
import { clearMediaCache } from '../src/renderer/components/media/media-file';
import { resetMediaJobs, setMediaJobs } from '../src/renderer/state/media-jobs-store';
import { formatMediaLine } from '../src/shared/media-outcome';
import type { ToolCallState } from '../src/shared/types';

const platform = vi.hoisted(() => ({ openInOs: true, phoneApp: false }));
vi.mock('../src/renderer/platform', () => ({ getCapabilities: () => ({ openInOs: platform.openInOs }), isAndroid: () => platform.phoneApp, isRemoteMode: () => false, getPlatform: () => 'desktop' }));

const MID = 'm_a1b2c3d4e5f60718';
const CH = 'ch_0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
const STARTED = `Started making the video (8 seconds, about $0.80); media id ${MID}. It is made in the background.\n${formatMediaLine({ kind: 'video', charged: 'yes', id: MID, service: 'openrouter' })}`;
const tool = (over: Partial<ToolCallState> = {}): ToolCallState => ({ toolUseId: 't1', toolName: 'make_video', input: {}, status: 'complete', response: STARTED, ...over });
const doneInfo = { ok: true, info: { mediaId: MID, kind: 'video', name: 'ocean-loop.mp4', maker: 'Google Veo 3.1 Lite', costUsd: 0.8, durationSec: 8, mime: 'video/mp4', onThisComputer: true, sizeBytes: 10 } };
let media: any;
const draw = () => render(<MediaResults tools={[tool()]} sessionId="s1" />);

beforeEach(() => {
  // A cleared charge is remembered on the device: without this one test hides the next one's line (CI's Node 22).
  window.localStorage?.clear();
  platform.openInOs = true; platform.phoneApp = false; resetMediaJobs(); clearMediaCache();
  (URL as any).createObjectURL = vi.fn(() => 'blob:video-0'); (URL as any).revokeObjectURL = vi.fn();
  media = {
    info: vi.fn().mockResolvedValue(doneInfo), read: vi.fn().mockResolvedValue({ ok: true, mime: 'video/mp4', base64: 'AAAA', sizeBytes: 3 }),
    openFile: vi.fn().mockResolvedValue({ ok: true }), revealFile: vi.fn().mockResolvedValue({ ok: true }), saveAs: vi.fn(),
    clearUnconfirmed: vi.fn().mockResolvedValue({ ok: true }), stopVideo: vi.fn().mockResolvedValue({ ok: true }),
  };
  (window as any).claude = { media, shell: { openExternal: vi.fn() } };
});
afterEach(() => { cleanup(); delete (window as any).claude; document.body.innerHTML = ''; });

describe('reading a video call', () => {
  it('finds the job from the line, for make_video and the app\'s own relay name', () => {
    expect(mediaOutcome(tool())).toEqual({ kind: 'video', mediaId: MID });
    expect(mediaOutcome(tool({ toolName: 'mcp__youcoded-media-0a1b2c3d__make_video' }))).toEqual({ kind: 'video', mediaId: MID });
    expect(mediaOutcome(tool({ toolName: 'mcp__someone-else__make_video' }))).toBeNull();
  });
  it('a failed start is a notice that says video, not picture', () => {
    const out: any = mediaOutcome(tool({ status: 'failed', response: undefined, error: `The service refused.\n${formatMediaLine({ kind: 'unknown', charged: 'none' })}` }));
    expect(out).toMatchObject({ kind: 'failure', what: 'video' });
  });
});

describe('the words', () => {
  it('length as m:ss and time left in plain words', () => {
    expect(clock(8)).toBe('0:08'); expect(clock(75)).toBe('1:15');
    expect(timeLeft(undefined)).toBeNull(); expect(timeLeft(20)).toBe('Less than a minute left'); expect(timeLeft(60)).toBe('About a minute left'); expect(timeLeft(120)).toBe('About 2 minutes left');
  });
});

describe('while it is being made', () => {
  it('says so with the time left, a progress bar and Stop; and it reads the file only once it is done', () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'making', progress: 0.4, etaSec: 120 }]);
    draw();
    expect(screen.getByText('Making your video')).toBeInTheDocument();
    expect(screen.getByText(/About 2 minutes left\. You can keep chatting\./)).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    expect(media.info).not.toHaveBeenCalled(); expect(media.read).not.toHaveBeenCalled();
  });
  it('with no progress from the service there is no bar and no guess at the time', () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'making' }]);
    draw();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByText(/^· You can keep chatting\.$/)).toBeInTheDocument();
  });
  it('Stop asks main to stop this video of this chat', async () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'making' }]);
    draw();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(media.stopVideo).toHaveBeenCalledWith('s1', MID);
  });
  it('once the service has finished it, says it is being saved and offers no Stop (the video is made and paid for)', () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'making', saving: true }]);
    draw();
    expect(screen.getByText('Saving your video')).toBeInTheDocument();
    expect(screen.getByText(/It is made\. You can keep chatting\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });
  it('a chat opened after a restart has no fact yet: media:info saying "making" still draws the making line', async () => {
    media.info.mockResolvedValue({ ok: true, info: { mediaId: MID, kind: 'video', name: '', jobState: 'making', onThisComputer: false } });
    draw();
    expect(await screen.findByText('Making your video')).toBeInTheDocument();
  });
  it('a "making" answer from media:info is not remembered: drawn again later it shows the finished video', async () => {
    media.info.mockResolvedValue({ ok: true, info: { mediaId: MID, kind: 'video', name: '', jobState: 'making', onThisComputer: false } });
    const first = draw();
    expect(await screen.findByText('Making your video')).toBeInTheDocument();
    first.unmount();
    media.info.mockResolvedValue(doneInfo);
    draw();
    expect(await screen.findByText('ocean-loop.mp4')).toBeInTheDocument();
  });
  it('turns into the finished card when the host drops the job (its file record is the truth then)', async () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'making' }]);
    media.info.mockResolvedValue({ ok: true, info: { mediaId: MID, kind: 'video', name: '', jobState: 'making', onThisComputer: false } });
    draw();
    expect(screen.getByText('Making your video')).toBeInTheDocument();
    media.info.mockResolvedValue(doneInfo);
    act(() => setMediaJobs('s1', []));
    expect(await screen.findByText('ocean-loop.mp4')).toBeInTheDocument();
  });
  it('turns into the finished card by itself when the host says it is done', async () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'making' }]);
    draw();
    expect(screen.getByText('Making your video')).toBeInTheDocument();
    act(() => setMediaJobs('s1', [{ mediaId: MID, state: 'done' }]));
    expect(await screen.findByText('ocean-loop.mp4')).toBeInTheDocument();
    expect(screen.queryByText('Making your video')).toBeNull();
  });
});

describe('the finished card', () => {
  it('shows the first frame, name, length, maker and price, with Open and View in folder', async () => {
    const { container } = draw();
    expect(await screen.findByText('ocean-loop.mp4')).toBeInTheDocument();
    expect(screen.getByText('0:08 · Veo 3.1 Lite · $0.80')).toBeInTheDocument();
    const v = container.querySelector('video')!;
    expect(v.getAttribute('src')).toBe('blob:video-0#t=0.1');
    expect(v.hasAttribute('controls')).toBe(false); // it never plays in the chat
    fireEvent.click(screen.getByRole('button', { name: 'Open' })); expect(media.openFile).toHaveBeenCalledWith('s1', MID);
    fireEvent.click(screen.getByRole('button', { name: 'View in folder' })); expect(media.revealFile).toHaveBeenCalledWith('s1', MID);
  });
  it('on a phone there are no Open or folder buttons', async () => {
    platform.openInOs = false;
    draw();
    await screen.findByText('ocean-loop.mp4');
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'View in folder' })).toBeNull();
  });
  it('a video too large to bring here is named, with a glyph instead of the frame', async () => {
    media.read.mockResolvedValue({ ok: false, error: 'too large to send here' });
    const { container } = draw();
    expect(await screen.findByText(/too large to show here/)).toBeInTheDocument();
    expect(container.querySelector('video')).toBeNull();
  });
  it('made on another computer says it is not here', async () => {
    media.info.mockResolvedValue({ ok: true, info: { ...doneInfo.info, onThisComputer: false } });
    draw();
    expect(await screen.findByText('This video isn’t on this computer')).toBeInTheDocument();
  });
});

describe('a video that did not arrive', () => {
  it('failed: the service\'s verdict, its words under Details, Report bug, and the may-have-been-charged line with Clear', async () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'failed', reason: 'failed', detail: 'content blocked', chargeId: CH, service: 'openrouter' }]);
    draw();
    expect(screen.getByText('Making the video didn’t work')).toBeInTheDocument();
    expect(screen.getByText('The service said it could not finish the video.')).toBeInTheDocument();
    expect(screen.getByText(/May have been charged — check your OpenRouter account\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(media.clearUnconfirmed).toHaveBeenCalledWith('s1', CH));
    await waitFor(() => expect(screen.queryByText(/May have been charged/)).toBeNull());
  });
  it.each([['stopped', 'You stopped this video.'], ['timed-out', 'The video did not arrive after a long wait.'], ['lost', 'The service stopped answering about this video.']] as const)
  ('no verdict (%s): a plain notice and the may-have-been-charged line', (reason, words) => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'unconfirmed', reason, chargeId: CH, service: 'google' }]);
    draw();
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.getByText(/May have been charged — check your Google account\./)).toBeInTheDocument();
  });
  it('after a restart the file index says what became of it', async () => {
    media.info.mockResolvedValue({ ok: true, info: { mediaId: MID, kind: 'video', name: 'v.mp4', jobState: 'unconfirmed', jobReason: 'timed-out', chargeId: CH, service: 'openrouter', onThisComputer: false } });
    draw();
    expect(await screen.findByText('The video did not arrive after a long wait.')).toBeInTheDocument();
    expect(screen.getByText(/check your OpenRouter account/)).toBeInTheDocument();
  });
  it('made but not saved: says it was paid for, and offers no charge line', () => {
    setMediaJobs('s1', [{ mediaId: MID, state: 'failed', reason: 'download' }]);
    draw();
    expect(screen.getByText(/made and paid for, but it could not be saved/)).toBeInTheDocument();
    expect(screen.queryByText(/May have been charged/)).toBeNull();
  });
});

describe('a finished video in a browser connected to the computer', () => {
  beforeEach(() => { platform.openInOs = false; });
  it('can be saved: Save downloads the bytes the page already has', async () => {
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { expect(this.download).toBe('ocean-loop.mp4'); expect(this.href).toBe('blob:video-0'); });
    draw();
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
    expect(media.saveAs).not.toHaveBeenCalled();
    clicked.mockRestore();
  });
  // The app's WebView ignores a page-made download (WebViewUrlRouterTest), so the button would do nothing.
  it('in the phone app there is no Save button that does nothing', async () => {
    platform.phoneApp = true;
    draw();
    expect(await screen.findByText('ocean-loop.mp4')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
  it('too large to send, it says where it can be watched and offers no Save', async () => {
    media.read.mockResolvedValue({ ok: false, error: 'This file is too large to send.' });
    draw();
    expect(await screen.findByText(/watch it on the computer/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
