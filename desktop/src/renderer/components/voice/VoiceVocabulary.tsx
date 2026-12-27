import { useSettingsArrived } from '../../state/settings-arrived';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';
import { CARD_LEVEL_1, Dialog, ErrorState, InputGroup, LoadingState, SectionLabel } from '../ui';
import { ChipAction } from '../tags/TagChip';
import { plainMessage } from '../../utils/ipc-error';
import type { VoiceVocabularyBridge } from '../../../shared/voice-types';
import { featureWorks } from '../../feature-gate';
import { getCapabilities } from '../../platform';

/** The word list's bridge, or null where it cannot be offered. featureWorks: the phone app's speech engine cannot
 *  use custom words; the capability check can only hide more. */
export function voiceVocabularyBridge(): VoiceVocabularyBridge | null {
  return featureWorks('voice-words')
    && getCapabilities().nativeWindows
    && typeof window.claude?.voiceVocabulary?.get === 'function'
    && typeof window.claude?.voiceVocabulary?.save === 'function'
    ? window.claude.voiceVocabulary : null;
}

// Stable remove props let typing in Add leave every chip idle.
const VocabularyChip = React.memo(function VocabularyChip({ phrase, disabled, onRemove }: {
  phrase: string; disabled: boolean; onRemove: (phrase: string) => void;
}) {
  // The shared remove disc, in a pill sized like a session's tag chip.
  return <span className="max-w-full shrink-0 inline-flex items-center gap-1.5 pl-2.5 pr-2 h-6.5 rounded-full border border-edge bg-inset text-xs leading-none text-fg">
    <span className="break-all min-w-0">{phrase}</span>
    <ChipAction kind="remove" label={phrase} size="md" disabled={disabled} onClick={() => onRemove(phrase)} />
  </span>;
});

export default function VocabularyPanel({ bridge, onClose, layer }: { bridge: VoiceVocabularyBridge; onClose: () => void; layer?: 3 }) {
  // Keystrokes stay local; only the chip region grows on scroll.
  const [draft, setDraft] = useState('');
  const [phrases, setPhrases] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const { visible, hasMore, sentinelRef } = useChunkedReveal(phrases, { resetKey: 'vocabulary', rootRef: listRef });
  const phraseKeys = useMemo(() => new Set(phrases.map((phrase) => phrase.toLowerCase())), [phrases]);
  const candidate = draft.trim();
  const duplicate = phraseKeys.has(candidate.toLowerCase());
  // The computer refuses these (voice-vocabulary.ts); refused there, the word would block every later save.
  const unusable = /[/:]/.test(candidate) || candidate.length > 256;
  const [saved, setSaved] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ action: 'load' | 'save'; detail: string } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setError(null);
    bridge.get().then((phrases) => {
      if (!alive) return;
      setSaved(phrases);
      setPhrases(phrases);
    }).catch((err: unknown) => {
      if (alive) setError({ action: 'load', detail: plainMessage(err) });
    });
    return () => { alive = false; };
  }, [bridge, loadAttempt]);

  useSettingsArrived(['voiceWords'], () => {
    // a change being saved, or one that failed and waits for Try again, is the person's and is left on screen
    if (saving || error) return;
    void bridge.get().then((next) => { setSaved(next); setPhrases(next); }).catch(() => { /* benign: the list on screen stays */ });
  });

  // Each change saves at once (no Save button), so closing never loses a word. A failed save keeps the list
  // as shown and offers Try again.
  const commit = async (next: string[]) => {
    setPhrases(next);
    setSaving(true);
    setError(null);
    try {
      await bridge.save(next);
      setSaved(next);
    } catch (err) {
      setError({ action: 'save', detail: plainMessage(err) });
    } finally {
      setSaving(false);
    }
  };
  const phrasesRef = useRef(phrases);
  phrasesRef.current = phrases;
  const remove = useCallback((phrase: string) => { void commit(phrasesRef.current.filter((item) => item !== phrase)); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bridge]);
  const add = () => {
    if (!candidate || duplicate || unusable || saving) return;
    setDraft('');
    void commit([...phrases, candidate]);
  };
  const save = () => commit(phrases);

  return <Dialog screen="chat/voice/vocabulary" layer={layer} open onClose={onClose} size="panel" title="Voice vocabulary">
    {/* One labelled card shaped like Tags: pills, one box that adds on Enter, then the explanation. */}
    <div className="space-y-4">
      {saved === null && !error && <LoadingState what="vocabulary" variant="inline" />}
      {saved !== null && <section>
        <SectionLabel className="mb-2">Your words</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <div ref={listRef} role="region" aria-label="Vocabulary phrases" className="scroll-mask max-h-48 overflow-y-auto">
          <div className="flex flex-wrap gap-1.5">
            {visible.map((phrase) => <VocabularyChip key={phrase} phrase={phrase} disabled={saving} onRemove={remove} />)}
            {phrases.length === 0 && <span className="text-xs text-fg-muted">No words yet.</span>}
          </div>
          {hasMore && <div ref={sentinelRef} className="h-1" aria-hidden="true" />}
        </div>
        <div className="space-y-2">
          <label className="block text-xs font-medium text-fg-2" htmlFor="voice-vocabulary">Add a word</label>
          <InputGroup size="sm">
            <InputGroup.Field id="voice-vocabulary" value={draft} disabled={saving}
              placeholder="Type a word, then press Enter" spellCheck={false} aria-describedby="voice-vocabulary-hint"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); add(); } }} />
          </InputGroup>
          <p id="voice-vocabulary-hint" className="text-xs text-fg-muted leading-relaxed">
            {unusable ? 'A word can’t contain / or : and can be up to 256 characters.'
              : duplicate ? 'Already in your vocabulary.'
              : 'Names, unusual words or phrases you say often. They are hints for voice typing, not text replacements. They stay on this computer and apply to your next recording.'}
          </p>
        </div>
        </div>
      </section>}
      {/* A fixed sentence with the bridge's words folded under Details, guessing no cause. */}
      {error && <div className="space-y-2">
        <ErrorState busy={saving}
          message={error.action === 'load'
            ? 'Your vocabulary couldn’t be loaded.'
            : 'Your changes couldn’t be saved. They’re still here, so you can try again.'}
          onRetry={() => { if (error.action === 'load') setLoadAttempt((n) => n + 1); else void save(); }}
          details={error.detail} />
      </div>}
    </div>
  </Dialog>;
}
