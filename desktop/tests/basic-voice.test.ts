// The YouCoded basic voice's engine wrapper (src/main/voice/basic-voice.ts): text in, sound out, with a fake eSpeak module (the real one is a 25 MB download).
// Contract: the engine is made once and reused; the voice is changed only when it changes; sound arrives as 32-bit floats; the engine's own failures are plain sentences.
import { describe, it, expect } from 'vitest';
import { createBasicEngine, BASIC_WORDS_PER_MINUTE } from '../src/main/voice/basic-voice';

function fakeModule(opts: { chunks?: Int16Array[]; failVoice?: boolean } = {}) {
  const calls: string[] = [];
  let made = 0;
  class Worker {
    constructor() { made++; calls.push('new'); }
    get_samplerate() { return 22050; }
    set_rate(r: number) { calls.push(`rate:${r}`); }
    set_voice(name: string) { calls.push(`voice:${name}`); return opts.failVoice ? 1 : 0; }
    synthesize(text: string, cb: (a: Int16Array, e: unknown[]) => boolean) { calls.push(`say:${text}`); for (const c of opts.chunks ?? [Int16Array.from([0, 16384, -32768])]) if (cb(c, [])) break; }
  }
  return { calls, made: () => made, load: async () => ({ default: async () => ({ eSpeakNGWorker: Worker }) }) };
}

describe('createBasicEngine', () => {
  it('makes one engine, speaks at the default speed, and gives sound as floats between -1 and 1', async () => {
    const m = fakeModule();
    const e = await createBasicEngine('/u', m.load);
    expect(e.sampleRate).toBe(22050);
    const out = e.generate('Hello.', 0, 'en-us');
    expect(Array.from(out)).toEqual([0, 0.5, -1]);
    e.generate('Again.', 0, 'en-us');
    expect(m.made()).toBe(1);
    expect(m.calls.filter((c) => c.startsWith('rate:'))).toEqual([`rate:${BASIC_WORDS_PER_MINUTE}`]);
    expect(BASIC_WORDS_PER_MINUTE).toBe(175);
  });
  it('joins the pieces the engine hands back for one part, and only switches voice when the voice changes', async () => {
    const m = fakeModule({ chunks: [Int16Array.from([1, 2]), Int16Array.from([3])] });
    const e = await createBasicEngine('/u', m.load);
    expect(e.generate('a', 0, 'gmw/en').length).toBe(3);
    e.generate('b', 0, 'gmw/en'); e.generate('c', 0, 'en-us');
    expect(m.calls.filter((c) => c.startsWith('voice:'))).toEqual(['voice:gmw/en', 'voice:en-us']);
  });
  it('refuses a voice the engine does not know with a plain sentence, and a missing engine with the real reason', async () => {
    const e = await createBasicEngine('/u', fakeModule({ failVoice: true }).load);
    expect(() => e.generate('x', 0, 'en-us')).toThrow(/voice/i);
    await expect(createBasicEngine('/u', async () => { throw new Error('boom'); })).rejects.toThrow(/could not be loaded: boom/);
  });
  it('never hands the engine a voice name that is not one of the offered ones', async () => {
    const m = fakeModule();
    const e = await createBasicEngine('/u', m.load);
    e.generate('x', 0, '../../etc/passwd');
    expect(m.calls).toContain('voice:en-us');
    expect(m.calls.some((c) => c.includes('passwd'))).toBe(false);
  });
});
