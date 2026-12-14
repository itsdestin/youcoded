import { describe, it, expect } from 'vitest';
import { shortMakerName } from '../src/shared/media-names';
import { DEFAULT_SOUND_MAKER_ID, listSoundMakers } from '../src/main/media/catalog';
import { getSoundMaker, getVideoMaker, soundMakerIds, videoMakerIds, estimateSound, estimateVideo, clampDuration, computeSpeechCost, ceilingUsd, MEDIA_PRICE_TABLES } from '../src/main/media/catalog';

describe('sound and video catalog', () => {
  it('lists makers with voices and a default voice that exists', () => {
    expect(soundMakerIds().sort()).toEqual(['gemini-voice', 'openai-voice', 'openrouter-voice']);
    for (const id of soundMakerIds()) { const m = getSoundMaker(id)!; expect(m.voices).toContain(m.defaultVoice); }
    expect(videoMakerIds().length).toBe(3);
  });
  it('sound estimates grow with text, are approximate, and a typical line is well under the $0.10 ceiling', () => {
    for (const id of soundMakerIds()) {
      const m = getSoundMaker(id)!;
      const short = estimateSound(m, 'Hello there.'); const long = estimateSound(m, 'x'.repeat(1500));
      expect(short.known).toBe(true); expect(short.approximate).toBe(true);
      expect(long.usd).toBeGreaterThan(short.usd); expect(short.usd).toBeLessThan(ceilingUsd('sound'));
    }
    expect(ceilingUsd('sound')).toBe(0.1);
  });
  it('speech cost is text tokens plus audio tokens', () => {
    const t = MEDIA_PRICE_TABLES.geminiSpeech;
    expect(computeSpeechCost('google', 400, 10, new Date('2027-06-01T00:00:00Z'))).toBeCloseTo((100 * t.after.textInputPerM + 10 * t.audioTokensPerSec * t.after.audioOutputPerM) / 1e6, 10);
  });
  it('video estimates are rate x seconds; every default clip fits under the $2.00 ceiling', () => {
    expect(ceilingUsd('video')).toBe(2);
    const lite = getVideoMaker('veo-lite')!;
    expect(estimateVideo(lite, 8)).toEqual({ usd: 0.4, known: true, approximate: false });
    expect(estimateVideo(getVideoMaker('gemini-omni')!, 8).approximate).toBe(true);
    for (const id of videoMakerIds()) { const m = getVideoMaker(id)!; expect(estimateVideo(m, m.defaultDuration).usd).toBeLessThan(2); }
  });
  it('an unpriced model is "unknown" at the ceiling', () => {
    const odd = { ...getVideoMaker('veo-lite')!, model: 'nobody/new-model' };
    expect(estimateVideo(odd, 8)).toEqual({ usd: 2, known: false, approximate: false });
  });
  it('durations clamp to what the service allows', () => {
    const lite = getVideoMaker('veo-lite')!;
    expect(clampDuration(lite, 5)).toBe(4); expect(clampDuration(lite, 7)).toBe(6); expect(clampDuration(lite, 30)).toBe(8);
    expect(clampDuration(lite, undefined)).toBe(8); expect(clampDuration(getVideoMaker('gemini-omni')!, 12)).toBe(12);
  });
  it('Gemini speech is priced by the date: the current rate until the new year, the doubled rate from then (estimate and real cost)', () => {
    const t = MEDIA_PRICE_TABLES.geminiSpeech;
    const lastMoment = new Date('2026-12-31T23:59:59Z'), firstMoment = new Date('2027-01-01T00:00:00Z');
    expect(computeSpeechCost('google', 400, 10, lastMoment)).toBeCloseTo((100 * t.before.textInputPerM + 10 * t.audioTokensPerSec * t.before.audioOutputPerM) / 1e6, 10);
    expect(computeSpeechCost('google', 400, 10, firstMoment)).toBeCloseTo((100 * t.after.textInputPerM + 10 * t.audioTokensPerSec * t.after.audioOutputPerM) / 1e6, 10);
    expect(computeSpeechCost('google', 400, 10, firstMoment) / computeSpeechCost('google', 400, 10, lastMoment)).toBeCloseTo(2, 5);
    const m = getSoundMaker('gemini-voice')!;
    expect(estimateSound(m, 'x'.repeat(300), firstMoment).usd).toBeGreaterThan(estimateSound(m, 'x'.repeat(300), lastMoment).usd);
    // OpenAI has no dated change
    expect(computeSpeechCost('openai', 400, 10, firstMoment)).toBe(computeSpeechCost('openai', 400, 10, lastMoment));
  });
  it('OpenRouter reads aloud with Gemini TTS through its own speech service, listed after Google and OpenAI (as pictures do); Google stays the default', () => {
    expect(listSoundMakers().map((m) => m.id)).toEqual(['gemini-voice', 'openai-voice', 'openrouter-voice']);
    const m = getSoundMaker('openrouter-voice')!;
    expect(m).toMatchObject({ service: 'openrouter', model: 'google/gemini-3.8-flash-tts', defaultVoice: 'Kore' });
    expect(m.voices).toEqual(getSoundMaker('gemini-voice')!.voices); // OpenRouter publishes the same 30 Gemini voices for this model
    expect(shortMakerName(m.label)).toBe('Gemini voice');
    const t = new Date('2026-12-13T00:00:00Z');
    expect(estimateSound(m, 'x'.repeat(300), t)).toMatchObject({ known: true, approximate: true });
    expect(estimateSound(m, 'x'.repeat(300), t).usd).toBe(estimateSound(getSoundMaker('gemini-voice')!, 'x'.repeat(300), t).usd);
  });
  it('Google is the default sound maker, and each maker\'s name still means something once the service word is taken off', () => {
    expect(DEFAULT_SOUND_MAKER_ID).toBe('gemini-voice');
    for (const m of listSoundMakers()) expect(shortMakerName(m.label).split(' ').length, m.label).toBeGreaterThan(1); // "voice" alone says nothing
  });
});
