// The word list is otherwise only behind a right-click (or long press) on the microphone.
import { useState } from 'react';
import { SettingRow } from '../ui';
import VocabularyPanel, { voiceVocabularyBridge } from '../voice/VoiceVocabulary';

export default function VoiceVocabularyRow() {
  const [open, setOpen] = useState(false);
  const bridge = voiceVocabularyBridge();
  if (!bridge) return null;
  return (
    <>
      <SettingRow variant="item" title="Voice vocabulary" description="Names and words voice typing should know" onClick={() => setOpen(true)} />
      {open && <VocabularyPanel bridge={bridge} layer={3} onClose={() => setOpen(false)} />}
    </>
  );
}
