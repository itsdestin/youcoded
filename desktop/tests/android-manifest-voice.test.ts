// @vitest-environment jsdom
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { readSource } from './helpers/guard-scope';

// An Android guard in the desktop suite, which runs on every change: under Gradle it would fire only when
// someone builds the phone app, and a manifest cleanup could silently break the voice button.
const MANIFEST_PATH = join(__dirname, '..', '..', 'app', 'src', 'main', 'AndroidManifest.xml');

// A real XML parser: a substring check stays green if the node leaves <queries>. jsdom does not resolve
// the `android:` prefix in attribute selectors, so find by tag and getAttribute.
describe('AndroidManifest voice prompting requirements', () => {
  const doc = new DOMParser().parseFromString(readSource(MANIFEST_PATH), 'text/xml');

  it('declares the RECORD_AUDIO permission', () => {
    // Without the declaration, the runtime permission request cannot even be made,
    // so the microphone is unreachable on the phone.
    const permissions = Array.from(doc.getElementsByTagName('uses-permission'));
    const hasRecordAudio = permissions.some(
      (el) => el.getAttribute('android:name') === 'android.permission.RECORD_AUDIO',
    );
    expect(hasRecordAudio).toBe(true);
  });

  it('queries the speech RecognitionService so it is visible under package visibility', () => {
    // Android 11+ package visibility hides the recogniser unless it is queried here,
    // which makes SpeechRecognizer.isRecognitionAvailable() false on every phone.
    const actions = Array.from(doc.getElementsByTagName('action'));
    const queriesRecognitionService = actions.some(
      (el) => el.getAttribute('android:name') === 'android.speech.RecognitionService',
    );
    expect(queriesRecognitionService).toBe(true);
  });

  it('queries the text-to-speech service so Read aloud can see the phone\'s own voice', () => {
    // Same Android 11+ package visibility rule: without it TextToSpeech finds no engine on any phone and Read aloud says the phone has none.
    const actions = Array.from(doc.getElementsByTagName('action'));
    expect(actions.some((el) => el.getAttribute('android:name') === 'android.intent.action.TTS_SERVICE')).toBe(true);
  });
});
