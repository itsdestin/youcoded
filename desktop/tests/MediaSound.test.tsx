// @vitest-environment jsdom
// The sound box: reading a sound call, its states, one sound at a time, phone rules, failure notices.
import '@testing-library/jest-dom/vitest';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaResults } from '../src/renderer/components/media/MediaResults';
import { mediaOutcome } from '../src/renderer/components/media/media-result';
import { clearMediaCache } from '../src/renderer/components/media/media-file';
import { downsamplePeaks, wavPeaks } from '../src/renderer/components/media/media-audio';
import { MediaAskCard } from '../src/renderer/components/media/MediaAskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { formatMediaLine } from '../src/shared/media-outcome';
import type { ToolCallState } from '../src/shared/types';

const platform = vi.hoisted(() => ({ openInOs: true }));
vi.mock('../src/renderer/platform', () => ({ getCapabilities: () => ({ openInOs: platform.openInOs }), isAndroid: () => false, isRemoteMode: () => false, getPlatform: () => 'desktop' }));
const narrow = vi.hoisted(() => ({ on: false }));
vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({ useNarrowViewport: () => narrow.on }));

const MID = 'm_a1b2c3d4e5f60718';
const MID2 = 'm_b1b2c3d4e5f60718';
const CH = 'ch_0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
const SAVED = (id = MID) => `Saved 2026-12-13 rain on a tin roof.wav; cost $0.04; media id ${id}.\nFolder: /p/Generated Media\n${formatMediaLine({ kind: 'sound', charged: 'yes', id, service: 'google' })}`;
const tool = (over: Partial<ToolCallState> = {}): ToolCallState => ({ toolUseId: 't1', toolName: 'make_sound', input: {}, status: 'complete', response: SAVED(), ...over });
const info = (over: Record<string, unknown> = {}) => ({ ok: true, info: { mediaId: MID, kind: 'sound', name: 'Rain on a tin roof', maker: 'Google Gemini voice', costUsd: 0.04, durationSec: 31.2, mime: 'audio/wav', onThisComputer: true, sizeBytes: 1000, ...over } });

/** A mono 16-bit WAV, `sec` seconds at 8 kHz, whose loudness rises from silent to full (so the wave has an obvious shape). */
function wavBytes(sec = 2): Uint8Array {
  const rate = 8000; const n = rate * sec; const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 3) * 32000 * (i / n)), 44 + i * 2);
  return new Uint8Array(b);
}
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

// A stand-in for the browser's audio player: records what the box asks of it and lets a test say how far along it is.
class FakeAudio {
  static all: FakeAudio[] = [];
  src: string; currentTime = 0; duration = NaN; paused = true; listeners: Record<string, Array<() => void>> = {};
  constructor(src?: string) { this.src = src ?? ''; FakeAudio.all.push(this); }
  addEventListener(t: string, f: () => void) { (this.listeners[t] ??= []).push(f); }
  removeEventListener(t: string, f: () => void) { this.listeners[t] = (this.listeners[t] ?? []).filter((x) => x !== f); }
  play = vi.fn(async () => { this.paused = false; this.emit('play'); });
  pause = vi.fn(() => { this.paused = true; this.emit('pause'); });
  removeAttribute = vi.fn(); load = vi.fn();
  emit(t: string) { for (const f of [...(this.listeners[t] ?? [])]) f(); }
  at(sec: number) { this.currentTime = sec; this.emit('timeupdate'); }
}

let media: any;
const draw = (tools = [tool()]) => render(<MediaResults tools={tools} sessionId="s1" />);
beforeEach(() => {
  platform.openInOs = true; narrow.on = false; clearMediaCache(); FakeAudio.all = [];
  vi.stubGlobal('Audio', FakeAudio);
  (URL as any).createObjectURL = vi.fn(() => 'blob:sound-0'); (URL as any).revokeObjectURL = vi.fn();
  media = {
    info: vi.fn().mockResolvedValue(info()), read: vi.fn().mockResolvedValue({ ok: true, mime: 'audio/wav', base64: b64(wavBytes()), sizeBytes: 16044 }),
    openFile: vi.fn().mockResolvedValue({ ok: true }), revealFile: vi.fn().mockResolvedValue({ ok: true }), saveAs: vi.fn(),
    clearUnconfirmed: vi.fn().mockResolvedValue({ ok: true }), stopVideo: vi.fn(),
  };
  (window as any).claude = { media, shell: { openExternal: vi.fn() } };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; document.body.innerHTML = ''; });

describe('reading a sound call', () => {
  it('finds the sound from the line, for make_sound and the app\'s own relay name, and nobody else\'s', () => {
    expect(mediaOutcome(tool())).toEqual({ kind: 'sound', mediaId: MID });
    expect(mediaOutcome(tool({ toolName: 'mcp__youcoded-media-0a1b2c3d__make_sound' }))).toEqual({ kind: 'sound', mediaId: MID });
    expect(mediaOutcome(tool({ toolName: 'mcp__someone-else__make_sound' }))).toBeNull();
  });
  it('a failed sound is a notice that says sound, and a sound paid for but not saved says so', () => {
    const failed: any = mediaOutcome(tool({ status: 'failed', response: undefined, error: `The service refused the request, nothing charged.\n${formatMediaLine({ kind: 'refused', charged: 'none' })}` }));
    expect(failed).toMatchObject({ kind: 'failure', what: 'sound' });
    const unsaved: any = mediaOutcome(tool({ status: 'failed', response: undefined, error: `x\n${formatMediaLine({ kind: 'other', charged: 'yes', service: 'google' })}` }));
    expect(unsaved).toMatchObject({ kind: 'failure', unsaved: true, what: 'sound' });
    const maybe: any = mediaOutcome(tool({ status: 'failed', response: undefined, error: `x\n${formatMediaLine({ kind: 'stopped', charged: 'maybe', service: 'google', charge: CH })}` }));
    expect(maybe).toMatchObject({ kind: 'failure', what: 'sound', maybeCharged: { service: 'Google', chargeId: CH } });
  });
});

describe('the wave', () => {
  it('is worked out from the WAV itself: one height per slice, quiet at the start and loud at the end, never all zero', () => {
    const p = wavPeaks(wavBytes(), 16)!;
    expect(p).toHaveLength(16);
    expect(Math.max(...p)).toBeLessThanOrEqual(1); expect(p[15]).toBeGreaterThan(p[2]); expect(p[15]).toBeGreaterThan(0.8);
  });
  it('a file that is not a readable WAV gives no wave (the box draws an even one)', () => {
    expect(wavPeaks(new Uint8Array([1, 2, 3, 4]), 16)).toBeNull();
    expect(wavPeaks(new Uint8Array(0), 16)).toBeNull();
  });
  it('fewer bars for a phone: the loudest of each pair', () => {
    expect(downsamplePeaks([0.1, 0.5, 0.2, 0.3], 2)).toEqual([0.5, 0.3]);
    expect(downsamplePeaks([0.1, 0.5], 4)).toEqual([0.1, 0.5]);
  });
});

describe('the sound box', () => {
  it('shows the file line (name, maker, price) over play, the wave and 0:00 / 0:31, with Open and View in folder', async () => {
    const { container } = draw();
    expect(await screen.findByText('Rain on a tin roof')).toBeInTheDocument();
    expect(screen.getByText('· Gemini voice · $0.04')).toBeInTheDocument();
    expect(screen.getByText('0:00 / 0:31')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(container.querySelectorAll('[data-sound-bar]').length).toBe(48);
    fireEvent.click(screen.getByRole('button', { name: 'Open' })); expect(media.openFile).toHaveBeenCalledWith('s1', MID);
    fireEvent.click(screen.getByRole('button', { name: 'View in folder' })); expect(media.revealFile).toHaveBeenCalledWith('s1', MID);
  });
  it('nothing is decoded or played until Play is pressed; the player is built then, from the blob', async () => {
    draw(); await screen.findByText('Rain on a tin roof');
    expect(FakeAudio.all).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(FakeAudio.all).toHaveLength(1); expect(FakeAudio.all[0].src).toBe('blob:sound-0'); expect(FakeAudio.all[0].play).toHaveBeenCalledTimes(1);
  });
  it('the sound is read once and kept as a blob, never as a text address', async () => {
    draw(); await screen.findByText('Rain on a tin roof');
    expect(media.read).toHaveBeenCalledTimes(1);
    expect((URL as any).createObjectURL).toHaveBeenCalledTimes(1);
  });
  it('playing: the button turns to Pause, the time and the filled part of the wave follow the player', async () => {
    const { container } = draw(); await screen.findByText('Rain on a tin roof');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const a = FakeAudio.all[0];
    await screen.findByRole('button', { name: 'Pause' });
    act(() => a.at(12));
    expect(screen.getByText('0:12 / 0:31')).toBeInTheDocument();
    const played = container.querySelectorAll('[data-sound-bar][data-played="true"]').length;
    expect(played).toBeGreaterThan(15); expect(played).toBeLessThan(22); // 12 of 31.2 seconds of 48 bars
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(a.pause).toHaveBeenCalled();
    await screen.findByRole('button', { name: 'Play' });
    expect(screen.getByText('0:12 / 0:31')).toBeInTheDocument(); // paused where it was
  });
  it('at the end it goes back to the start, ready to play again', async () => {
    draw(); await screen.findByText('Rain on a tin roof');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const a = FakeAudio.all[0]; act(() => a.at(20)); act(() => a.emit('ended'));
    await screen.findByRole('button', { name: 'Play' });
    expect(screen.getByText('0:00 / 0:31')).toBeInTheDocument();
  });
  it('only one sound plays at a time: starting another pauses the first', async () => {
    media.info.mockImplementation(async (_s: string, id: string) => info({ mediaId: id }));
    draw([tool(), tool({ toolUseId: 't2', response: SAVED(MID2) })]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Play' })).toHaveLength(2));
    const [first, second] = screen.getAllByRole('button', { name: 'Play' });
    fireEvent.click(first);
    fireEvent.click(second);
    expect(FakeAudio.all[0].pause).toHaveBeenCalled();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Pause' })).toHaveLength(1));
  });
  it('leaving the chat (the box unmounting) stops the sound', async () => {
    const r = draw(); await screen.findByText('Rain on a tin roof');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const a = FakeAudio.all[0]; r.unmount();
    expect(a.pause).toHaveBeenCalled();
  });
  it('a price that is only about says so; one the service stated does not', async () => {
    media.info.mockResolvedValue(info({ costApproximate: true }));
    draw();
    expect(await screen.findByText('· Gemini voice · about $0.04')).toBeInTheDocument();
  });
  it('an unknown price says "price unknown"', async () => {
    media.info.mockResolvedValue(info({ costUsd: undefined }));
    draw();
    expect(await screen.findByText('· Gemini voice · price unknown')).toBeInTheDocument();
  });
  it('while loading it holds a box of the same height (the chat does not jump)', () => {
    media.info.mockReturnValue(new Promise(() => {}));
    draw();
    expect(screen.getByRole('status', { name: 'Loading the sound' })).toBeInTheDocument();
  });
  it('an unreadable wave still plays: an even row of bars', async () => {
    media.read.mockResolvedValue({ ok: true, mime: 'audio/mpeg', base64: b64(new Uint8Array([1, 2, 3, 4])), sizeBytes: 4 });
    const { container } = draw();
    await screen.findByText('Rain on a tin roof');
    expect(container.querySelectorAll('[data-sound-bar]').length).toBe(48);
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
  });
  it('a sound whose length is unknown asks the player once it has it', async () => {
    media.info.mockResolvedValue(info({ durationSec: undefined }));
    draw(); await screen.findByText('Rain on a tin roof');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const a = FakeAudio.all[0]; a.duration = 18; act(() => a.emit('loadedmetadata')); act(() => a.at(7));
    expect(screen.getByText('0:07 / 0:18')).toBeInTheDocument();
  });
  it('a player that cannot play says so in the box and goes back to Play', async () => {
    draw(); await screen.findByText('Rain on a tin roof');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    act(() => FakeAudio.all[0].emit('error'));
    expect(await screen.findByText('Couldn’t play it.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
  });
});

describe('the wave keeps its shape', () => {
  it('every bar has a fixed width, so a narrow bubble never squeezes it to hairlines', async () => {
    const { container } = draw(); await screen.findByText('Rain on a tin roof');
    const bars = [...container.querySelectorAll('[data-sound-bar]')] as HTMLElement[];
    for (const b of bars) { expect(b.className).toMatch(/\bw-1\b/); expect(b.className).toMatch(/\bshrink-0\b/); expect(b.className).toMatch(/rounded-full/); }
  });
});

describe('the player follows the file', () => {
  it('a box that now shows another sound builds a new player from the new address and lets the old one go', async () => {
    media.info.mockImplementation(async (_s: string, id: string) => info({ mediaId: id }));
    let n = 0; (URL as any).createObjectURL = vi.fn(() => `blob:sound-${n++}`);
    const r = render(<MediaResults tools={[tool()]} sessionId="s1" />);
    await screen.findByText('Rain on a tin roof'); fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const first = FakeAudio.all[0];
    r.rerender(<MediaResults tools={[tool({ response: SAVED(MID2) })]} sessionId="s1" />);
    await waitFor(() => expect(first.pause).toHaveBeenCalled());
    await screen.findByRole('button', { name: 'Play' });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(FakeAudio.all).toHaveLength(2); expect(FakeAudio.all[1].src).toBe('blob:sound-1');
  });
  it('leaving removes the player\'s listeners first, so nothing sets state while the box is going', async () => {
    const r = draw(); await screen.findByText('Rain on a tin roof');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    const a = FakeAudio.all[0]; r.unmount();
    expect(Object.values(a.listeners).flat()).toHaveLength(0);
  });
  it('a refused play does not leave the dead player as "the one playing": the next sound never pauses it', async () => {
    media.info.mockImplementation(async (_s: string, id: string) => info({ mediaId: id }));
    draw([tool(), tool({ toolUseId: 't2', response: SAVED(MID2) })]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Play' })).toHaveLength(2));
    const [first, second] = screen.getAllByRole('button', { name: 'Play' });
    const origPlay = FakeAudio.prototype.play;
    fireEvent.click(first);
    const a = FakeAudio.all[0]; a.play = vi.fn(async () => { throw new Error('no device'); });
    a.paused = true; act(() => a.emit('pause'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Play' })[0]); // refused
    await screen.findByText('Couldn’t play it.');
    a.pause.mockClear();
    fireEvent.click(second);
    expect(a.pause).not.toHaveBeenCalled();
    void origPlay;
  });
});

describe('big audio', () => {
  it('a sound over the size limit is named as too large and is never read into the page', async () => {
    media.info.mockResolvedValue(info({ sizeBytes: 25 * 1024 * 1024 }));
    draw();
    expect(await screen.findByText(/too large to play here/)).toBeInTheDocument();
    expect(media.read).not.toHaveBeenCalled();
  });
});

describe('where the file is', () => {
  it('made on another computer: a box that says so, no player', async () => {
    media.info.mockResolvedValue(info({ onThisComputer: false }));
    draw();
    expect(await screen.findByText(/^· Not on this computer$/)).toBeInTheDocument();
    expect(screen.getByText('Rain on a tin roof')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
    expect(media.read).not.toHaveBeenCalled();
  });
  it('on a phone the too-large line wraps instead of being cut off', async () => {
    narrow.on = true; media.read.mockResolvedValue({ ok: false, error: 'too large to send here' });
    draw();
    const line = await screen.findByText(/too large to play here/);
    expect(line.className).not.toMatch(/truncate/);
  });
  it('a sound with no record at all says it is not here', async () => {
    media.info.mockResolvedValue({ ok: false, error: 'no such file' });
    draw();
    expect(await screen.findByText('This sound isn’t on this computer')).toBeInTheDocument();
  });
  it('too large to bring to this screen: named, with no player', async () => {
    media.read.mockResolvedValue({ ok: false, error: 'too large to send here' });
    draw();
    expect(await screen.findByText(/too large to play here/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
  });
});

describe('on a phone', () => {
  it('no Open or View in folder, fewer bars, and the file line on two lines', async () => {
    platform.openInOs = false; narrow.on = true;
    const { container } = draw();
    await screen.findByText('Rain on a tin roof');
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'View in folder' })).toBeNull();
    expect(container.querySelectorAll('[data-sound-bar]').length).toBe(24);
    expect(screen.getByText('Gemini voice · $0.04')).toBeInTheDocument(); // second line, no leading dot
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument(); // the player itself works on a phone
  });
});

describe('failures say sound', () => {
  it('an unknown cause is the general notice with Report bug', () => {
    draw([tool({ status: 'failed', response: undefined, error: `HTTP 500\n${formatMediaLine({ kind: 'unknown', charged: 'none' })}` })]);
    expect(screen.getByText('Making the sound didn’t work')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Report bug/ })).toBeInTheDocument();
  });
  it('paid for but not saved', () => {
    draw([tool({ status: 'failed', response: undefined, error: `x\n${formatMediaLine({ kind: 'other', charged: 'yes', service: 'google' })}` })]);
    expect(screen.getByText('The sound was made and paid for, but it could not be saved on this computer.')).toBeInTheDocument();
  });
  it('may have been charged keeps its Clear line', async () => {
    draw([tool({ status: 'failed', response: undefined, error: `Canceled after the request was sent.\n${formatMediaLine({ kind: 'stopped', charged: 'maybe', service: 'google', charge: CH })}` })]);
    expect(screen.getByText(/May have been charged — check your Google account\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(media.clearUnconfirmed).toHaveBeenCalledWith('s1', CH));
  });
});

describe('the money card words for a sound', () => {
  it('says a sound, its price, the account charged and the limit', () => {
    const maker = { id: 'gemini-voice', label: 'Gemini voice', service: 'Google', priceUsd: 0.04, priceKnown: true, approximate: true };
    render(<ChatProvider><MediaAskCard sessionId="s1" ask={{ id: 'ma_1', kind: 'approve', media: 'sound', prompt: 'rain', makers: [maker], makerId: maker.id, limit: { spentUsd: 0, limitUsd: 5, options: [10] }, at: 1 }} /></ChatProvider>);
    expect(screen.getByText('Make this sound?')).toBeInTheDocument();
    expect(screen.getByText('About $0.04, charged to your Google account')).toBeInTheDocument();
    expect(screen.getByText('Up to $5.00 if you allow it for this chat')).toBeInTheDocument();
  });
});
