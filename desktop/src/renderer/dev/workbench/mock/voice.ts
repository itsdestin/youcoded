import { createTtsMock } from '../tts-mock';
import type { MockContext } from './context';
import { delay } from './latency';
import { createVoiceMock } from './voice-engine';

// Workbench fake: voice and read aloud.

export function createVoiceNamespaces(ctx: MockContext) {
  const { store, activeScenario } = ctx;
  // Hints are kept in memory only.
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
  // `?voice=ready
  // needs-download
  // downloading
  // unavailable`. The fake "hears" one scripted sentence word by word.
  const voice = createVoiceMock(
    typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('voice'),
    // `?voiceHold=<n>`: stop after n words and keep listening, so two pictures show the same words.
    { holdAt: typeof location === 'undefined' ? undefined : Number(new URLSearchParams(location.search).get('voiceHold')) || undefined },
  );
  const ttsMock = createTtsMock();
  return { voice, voiceVocabulary, ttsMock };
}
