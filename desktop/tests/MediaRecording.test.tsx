// @vitest-environment jsdom
// Recordings (card 267 task 10): the sent recording inside your own message, and the message stripping its written copy.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { RecordingBubbleBox } from '../src/renderer/components/media/MediaRecording';
import UserMessage from '../src/renderer/components/UserMessage';
import { rememberRecording } from '../src/renderer/recording/recent';
import { slicesToWav } from '../src/renderer/recording/wav';

const PATH = '/p/Recordings/Recording 2026-12-13 14.05.09.wav';
const wav = () => slicesToWav(Array.from({ length: 60 }, (_, i) => new Int16Array(1600).fill(1000 + i * 300).buffer as ArrayBuffer));
beforeEach(() => {
  (globalThis as any).URL.createObjectURL = vi.fn(() => 'blob:rec'); (globalThis as any).URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

describe('RecordingBubbleBox', () => {
  it('draws only play, the wave and the time: no file line, no price, no AI-made note', async () => {
    rememberRecording(PATH, wav());
    const { container } = render(<RecordingBubbleBox path={PATH} />);
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy();
    expect(container.querySelectorAll('[data-sound-bar]').length).toBeGreaterThan(10);
    expect(container.textContent).toMatch(/^0:00 \/ 0:06$/);
    expect(container.textContent).not.toMatch(/\$|Open|folder|made with|AI/i);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
  });
  it('reads the file back when this window does not hold the bytes, and says so when it cannot', async () => {
    const readBinary = vi.fn(async () => ({ ok: true, bytes: wav() }));
    (window as any).claude = { artifacts: { readBinary } };
    const raw = render(<RecordingBubbleBox path="/q/Recordings/Recording 2026-12-13 14.59.00.wav" />);
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy(); raw.unmount();
    expect(readBinary).toHaveBeenCalledWith('/q/Recordings/Recording 2026-12-13 14.59.00.wav', { raw: true });
    const b64 = Buffer.from(wav()).toString('base64'); // an older computer still answers with text
    (window as any).claude = { artifacts: { readBinary: vi.fn(async () => ({ ok: true, base64: b64 })) } };
    const a = render(<RecordingBubbleBox path="/q/Recordings/Recording 2026-12-13 15.00.00.wav" />);
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy(); a.unmount();
    (window as any).claude = { artifacts: { readBinary: vi.fn(async () => ({ ok: false })) } };
    render(<RecordingBubbleBox path="/q/Recordings/Recording 2026-12-13 15.01.00.wav" />);
    await waitFor(() => expect(screen.getByText('Recording not on this computer')).toBeTruthy());
  });
  it('a read the connection dropped says it could not be loaded, and Try again reads it', async () => {
    const readBinary = vi.fn(async () => ({ ok: true, bytes: wav() })).mockRejectedValueOnce(new Error('timed out'));
    (window as any).claude = { artifacts: { readBinary } };
    render(<RecordingBubbleBox path="/q/Recordings/Recording 2026-12-13 16.00.00.wav" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy();
  });
});

describe('UserMessage with a recording', () => {
  it('finds the recording in the words when the chat was read back without its attachment list (a Claude Code chat after a restart)', async () => {
    rememberRecording(PATH, wav());
    const { container } = render(<UserMessage message={{ id: 'u2', role: 'user', content: `${PATH} Please tidy it\n\n[Written copy of the attached recording: tidy the budget]`, timestamp: 1 } as any} sessionId="s" showTimestamps={false} />);
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy();
    expect(container.textContent).toContain('Please tidy it');
    expect(container.textContent).not.toContain('Written copy');
  });
  const msg = (content: string) => ({ id: 'u1', role: 'user', content, timestamp: 1, attachments: [PATH] }) as any;
  it('shows the recording as a sound and hides the written copy the composer added for the model', async () => {
    rememberRecording(PATH, wav());
    const { container } = render(<UserMessage message={msg(`${PATH} Please tidy it\n\n[Written copy of the attached recording: tidy the budget]`)} sessionId="s" showTimestamps={false} />);
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy();
    expect(container.textContent).toContain('Please tidy it');
    expect(container.textContent).not.toContain('Written copy');
    expect(container.textContent).not.toContain('Recordings/');
  });
  // Only a message carrying a recording has a written copy added by the app; typed look-alikes stay.
  it('leaves a typed or pasted look-alike line visible when the message carries no recording', () => {
    const typed = 'Here is the format: [Written copy of the attached recording: hello]';
    const { container } = render(<UserMessage message={{ id: 'u3', role: 'user', content: typed, timestamp: 1 } as any} sessionId="s" showTimestamps={false} />);
    expect(container.textContent).toContain('[Written copy of the attached recording: hello]');
  });
});
