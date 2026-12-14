// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sentencesOf, speakableFromElement } from '../src/renderer/components/read-aloud/speakable';
import { createReadAloudStore, type ReadAloudPlayer } from '../src/renderer/components/read-aloud/store';
import type { TtsBridge, TtsEvent, PhoneTtsEvent, TtsStatus, TtsSpeakResult } from '../src/shared/tts-types';

describe('what is read out of a message', () => {
  it('splits into sentences and keeps short ones together with their neighbours’ endings', () => {
    expect(sentencesOf('Hello there. How are you? Fine!')).toEqual(['Hello there.', 'How are you?', 'Fine!']);
  });
  it('does not split on decimals or abbreviations like e.g.', () => {
    expect(sentencesOf('It costs 3.50 dollars today.')).toEqual(['It costs 3.50 dollars today.']);
  });
  it('replaces a code block and a table with a short note, and drops nothing else', () => {
    const el = document.createElement('div');
    el.innerHTML = '<p>Run this.</p><pre><code>rm -rf x</code></pre><table><tr><td>a</td></tr></table><p>Done.</p>';
    expect(sentencesOf(speakableFromElement(el))).toEqual(['Run this.', 'Code skipped.', 'Table skipped.', 'Done.']);
  });
});

const status = (over: Partial<TtsStatus> = {}): TtsStatus => ({
  settings: { mode: 'builtin', makerId: null, voice: null }, route: 'builtin', builtin: { state: 'ready' },
  cloud: { ready: false, reason: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.' }, makers: [], ...over,
});

function setup(st: TtsStatus, speak?: (req: any) => Promise<TtsSpeakResult>) {
  let handler: (e: TtsEvent | PhoneTtsEvent) => void = () => {};
  const bridge: TtsBridge = {
    status: vi.fn(async () => st),
    download: vi.fn(async () => ({ ok: true })),
    remove: vi.fn(async () => ({ ok: true })),
    speak: vi.fn(speak ?? (async () => ({ ok: true as const, via: 'builtin' as const }))),
    stop: vi.fn(async () => ({ ok: true as const })),
    ack: vi.fn(),
    onEvent: (cb) => { handler = cb; return () => {}; },
  };
  const played: Array<{ onEnd: () => void; onNearEnd?: () => void }> = [];
  const player: ReadAloudPlayer = {
    schedule: vi.fn(async (_b, onEnd, onNearEnd) => { played.push({ onEnd, onNearEnd }); }),
    pause: vi.fn(), resume: vi.fn(), stop: vi.fn(),
  };
  const store = createReadAloudStore({ bridge, player });
  return { store, bridge, player, played, emit: (e: TtsEvent | PhoneTtsEvent) => handler(e) };
}

describe('the read-aloud store', () => {
  beforeEach(() => vi.useRealTimers());

  it('starts reading a message with the built-in voice and shows it as reading', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One. Two.');
    expect(t.store.get().phase).toBe('reading');
    expect(t.store.readingKey()).toBe('m1');
    expect(t.bridge.speak).toHaveBeenCalledWith(expect.objectContaining({ sentences: ['One.', 'Two.'], from: 0 }));
  });

  it('asks first when the built-in voice is not downloaded, and reads after the download', async () => {
    const t = setup(status({ builtin: { state: 'needs-download', sizeMb: 65 } }));
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('offer');
    expect(t.bridge.speak).not.toHaveBeenCalled();
    await t.store.download();
    expect(t.bridge.download).toHaveBeenCalled();
    expect(t.bridge.speak).toHaveBeenCalled();
    expect(t.store.get().phase).toBe('reading');
  });

  it('Not now drops the offer and reads nothing', async () => {
    const t = setup(status({ builtin: { state: 'needs-download', sizeMb: 65 } }));
    await t.store.start('m1', 'One.');
    t.store.dismissOffer();
    expect(t.store.get().phase).toBe('idle');
  });

  it('reading another message stops the first: one reading at a time', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    await t.store.start('m2', 'Two.');
    expect(t.store.readingKey()).toBe('m2');
    expect(t.bridge.stop).toHaveBeenCalledTimes(1);
  });

  it('pause stops the sound and play carries on; Stop returns to idle', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    t.store.toggle();
    expect(t.store.get().playing).toBe(false);
    expect(t.player.pause).toHaveBeenCalled();
    t.store.toggle();
    expect(t.store.get().playing).toBe(true);
    expect(t.player.resume).toHaveBeenCalled();
    await t.store.stop();
    expect(t.store.get().phase).toBe('idle');
  });

  it('built-in sound arrives in chunks, each acknowledged when played, and the reading ends after the last', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One. Two.');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    t.emit({ type: 'chunk', readId: id, seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(4).buffer });
    t.emit({ type: 'chunk', readId: id, seq: 1, sentence: 1, sampleRate: 22050, samples: new Float32Array(4).buffer });
    t.emit({ type: 'done', readId: id });
    await vi.waitFor(() => expect(t.played).toHaveLength(2));
    t.played[0].onEnd();
    expect(t.bridge.ack).toHaveBeenCalledWith(id, 0);
    expect(t.store.get().phase).toBe('reading');
    t.played[1].onEnd();
    expect(t.store.get().phase).toBe('idle');
  });

  it('events from an older reading are ignored', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    t.emit({ type: 'chunk', readId: 'someone-else', seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(4).buffer });
    await Promise.resolve();
    expect(t.played).toHaveLength(0);
  });

  it('a voice error shows the reason and stops', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    t.emit({ type: 'error', readId: id, message: 'The voice stopped.' });
    expect(t.store.get().phase).toBe('failed');
    expect(t.store.get().error).toBe('The voice stopped.');
  });

  it('a cloud reading asks group by group and plays each answer until the last', async () => {
    const answers: TtsSpeakResult[] = [
      { ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: false, voiceLabel: 'Kore' },
      { ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 1, to: 1, done: true, voiceLabel: 'Kore' },
    ];
    const t = setup(status({ route: 'cloud', settings: { mode: 'cloud', makerId: null, voice: null }, cloud: { ready: true, makerLabel: 'x', service: 'Google', voice: 'Kore' } }), async () => answers.shift()!);
    await t.store.start('m1', 'One. Two.', 's1');
    await vi.waitFor(() => expect(t.played).toHaveLength(1));
    // the next part is not asked for (not paid for) until the one playing is nearly finished
    await Promise.resolve(); await Promise.resolve();
    expect(t.bridge.speak).toHaveBeenCalledTimes(1);
    t.played[0].onNearEnd!();
    await vi.waitFor(() => expect(t.played).toHaveLength(2));
    expect((t.bridge.speak as any).mock.calls.map((c: any) => c[0].from)).toEqual([0, 1]);
    t.played[0].onEnd(); t.played[1].onEnd();
    expect(t.store.get().phase).toBe('idle');
  });

  it('a cloud voice that is not connected says so instead of reading', async () => {
    const t = setup(status({ route: 'none', builtin: null }));
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('failed');
    expect(t.store.get().error).toContain('No cloud voice is connected');
  });

  it('on the phone, the phone’s voice reads sentence by sentence and pause resumes from the sentence it was on', async () => {
    const t = setup(status({ route: 'phone' }));
    await t.store.start('m1', 'One. Two. Three.');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    expect((t.bridge.speak as any).mock.calls[0][0].via).toBe('phone');
    t.emit({ type: 'phone-sentence', readId: id, sentence: 1 });
    t.store.toggle();
    expect(t.bridge.stop).toHaveBeenCalledWith(id, 'phone');
    t.store.toggle();
    await vi.waitFor(() => expect((t.bridge.speak as any).mock.calls[1][0].from).toBe(1));
  });

  it('stopping when the chat changes ends the reading', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.', 's1');
    t.store.onChatHidden('other-chat');
    expect(t.store.get().phase).toBe('reading');
    t.store.onChatHidden('s1');
    await vi.waitFor(() => expect(t.store.get().phase).toBe('idle'));
  });

  it('hiding the chat a first-time card belongs to takes the card away', async () => {
    const t = setup(status({ builtin: { state: 'needs-download', sizeMb: 65 } }));
    await t.store.start('m1', 'One.', 's1');
    expect(t.store.get().phase).toBe('offer');
    t.store.onChatHidden('s1');
    await vi.waitFor(() => expect(t.store.get().phase).toBe('idle'));
  });

  it('every request carries the chat the message belongs to', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.', 's1');
    expect((t.bridge.speak as any).mock.calls[0][0].sessionId).toBe('s1');
  });

  it('the reading\'s sound is let go when it ends', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.', 's1');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    t.emit({ type: 'chunk', readId: id, seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(4).buffer });
    t.emit({ type: 'done', readId: id });
    await vi.waitFor(() => expect(t.played).toHaveLength(1));
    (t.player.stop as any).mockClear();
    t.played[0].onEnd();
    expect(t.player.stop).toHaveBeenCalled();
  });
});
