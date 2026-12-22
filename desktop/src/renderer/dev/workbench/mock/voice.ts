import { createTtsMock } from '../tts-mock';
import type { MockContext } from './context';
import { delay } from './latency';
import { createVoiceMock } from './voice-engine';

// Workbench fake: voice and read aloud.

export function createVoiceNamespaces(ctx: MockContext) {
  const { store, activeScenario } = ctx;
  // WHY: the approved short-route preview stores hints in memory only. It never
  // calls the speech engine, modifies transcripts, or touches real user settings.
  const vocabularyState = typeof location === 'undefined' ? activeScenario
    : new URLSearchParams(location.search).get('vocabulary') ?? activeScenario;
  let vocabularyPhrases = vocabularyState === 'empty' ? [] : vocabularyState === 'stress'
    ? Array.from({ length: 1200 }, (_, i) => `Project phrase ${i + 1}`)
    : ['YouCoded', 'Zoë', 'Côte d’Ivoire'];
  const voiceVocabulary = {
    get: async () => delay([...vocabularyPhrases]),
    save: async (phrases: string[]) => {
      await delay(undefined);
      if (store.refuseWrites) throw new Error('Preview save refused');
      vocabularyPhrases = [...phrases];
    },
  };
  // Voice prompting (deck 2026-09-05) — NO real backend yet (mock-only.ts).
  // `?voice=<state>` picks the readiness the mic starts in: ready (default),
  // needs-download, downloading, unavailable. The fake "hears" one scripted
  // sentence a word at a time — the same sentence the speech bench used — so
  // the live-words treatment (deck Q-2: a grey tail that settles) and the
  // first-run card (Q-5) can be judged in the workbench without a microphone.
  const voice = createVoiceMock(
    typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('voice'),
  );
  const ttsMock = createTtsMock();
  return { voice, voiceVocabulary, ttsMock };
}
