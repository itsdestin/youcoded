// The Read-aloud voice card (card 267 task 9), beside Session naming in Assistant settings. Built from the approved picture
// (pictures/design5-media-voice-setting-card.png): the same strip of choices and grey line as Session naming, the Service and Voice pickers below
// only when Cloud is chosen. Services are the ones that have a working voice client: Google and OpenAI (OpenRouter has none yet).
import React, { useEffect, useRef, useState } from 'react';
import { Button, CARD_LEVEL_1, ErrorState, SegmentedTabs, Select } from '../ui';
import type { ReadAloudSettings, TtsStatus } from '../../../shared/tts-types';
import { getCapabilities, getPlatform } from '../../platform';

const SAMPLE_TEXT = 'Hello, this is how I sound.'; // my wording: the approved picture has the button, not the sentence it plays
const MODE_TEXT = {
  builtin: 'Reads on this computer with a free voice. Nothing is sent anywhere.',
  // My wording for the phone: the built-in voice there is the phone's own, not a download on "this computer".
  phone: "Reads with this phone's own voice. Nothing is sent anywhere.",
  cloud: 'Uses a more natural voice from a service you have connected. It costs a little each time.',
};
const PlayMark = () => <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" fill="currentColor" aria-hidden><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;

export default function ReadAloudVoice() {
  const [settings, setSettings] = useState<ReadAloudSettings | null>(null);
  const [status, setStatus] = useState<TtsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sampling, setSampling] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  // Remove voice: asked in place first, as the app's other small confirms are (nothing is deleted until Remove).
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; audio.current?.pause(); }, []);

  const load = () => {
    setError(null);
    // WHY the guard: a page whose bridge lacks the voice calls (an older shim, a test) shows no card instead of crashing Settings.
    if (!window.claude.media?.prefsGet || !window.claude.tts) return;
    Promise.all([window.claude.media.prefsGet(), window.claude.tts.status()])
      .then(([p, s]) => { if (!mounted.current) return; setSettings(p.readAloud); setStatus(s); })
      .catch(() => { if (mounted.current) setError('The read-aloud voice settings could not be loaded.'); });
  };
  useEffect(load, []);

  // WHY optimistic: the choice is painted first and the write follows, as Session naming does; a failed write puts the old choice back.
  const save = (patch: Partial<ReadAloudSettings>) => {
    const before = settings; if (!before) return;
    setSettings({ ...before, ...patch });
    window.claude.media.prefsSet(patch).then((r) => { if (mounted.current) setSettings(r.readAloud); })
      .catch(() => { if (mounted.current) { setSettings(before); setError('That choice could not be saved.'); } });
  };

  // WHY hidden on a paired phone or remote browser (card 267 task 11): the voice setting belongs to the computer, and its channels refuse a visitor, so the card would only show an error.
  if (!getCapabilities().mediaOwner) return null;
  if (error && !settings) return <section className={`${CARD_LEVEL_1} px-3 py-2.5`} aria-label="Read-aloud voice"><ErrorState message={error} onRetry={load} /></section>;
  if (!settings || !status) return null;

  const makers = status.makers.filter((m) => m.hasAccount);
  const maker = makers.find((m) => m.id === settings.makerId) ?? makers.find((m) => m.id === 'gemini-voice') ?? makers[0] ?? null;
  const voice = maker ? (maker.voices.includes(settings.voice ?? '') ? settings.voice! : maker.defaultVoice) : null;
  const modeText = settings.mode === 'cloud' ? MODE_TEXT.cloud : getPlatform() === 'android' ? MODE_TEXT.phone : MODE_TEXT.builtin;

  const remove = async () => {
    setRemoving(true); setRemoveError(null);
    try {
      const r = await window.claude.tts.remove();
      if (!r.ok) throw new Error(r.error ?? 'It could not be deleted.');
      setConfirmRemove(false);
      load();
    } catch (e) { if (mounted.current) setRemoveError(`The voice could not be removed: ${(e as Error).message}`); }
    finally { if (mounted.current) setRemoving(false); }
  };

  const play = async () => {
    if (!maker || !voice || sampling) return;
    setSampling(true); setSampleError(null);
    try {
      const r = await window.claude.tts.speak({ readId: `sample_${Date.now().toString(36)}`, sentences: [SAMPLE_TEXT], from: 0, sample: { makerId: maker.id, voice } });
      if (!r.ok) throw new Error('error' in r ? r.error : 'The sample could not be made.');
      if (r.via !== 'cloud') throw new Error('The sample could not be made.');
      audio.current?.pause();
      const a = new Audio(`data:${r.audio.mime};base64,${r.audio.base64}`);
      audio.current = a;
      await a.play();
    } catch (e) { if (mounted.current) setSampleError((e as Error).message); }
    finally { if (mounted.current) setSampling(false); }
  };

  return (
    <section className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2`} aria-label="Read-aloud voice">
      <h3 className="text-xs font-medium text-fg">Read-aloud voice</h3>
      <div className="space-y-3">
        <SegmentedTabs aria-label="Read-aloud voice" variant="nested" value={settings.mode}
          tabs={[{ id: 'builtin', label: 'Built-in' }, { id: 'cloud', label: 'Cloud' }]}
          onChange={(m) => save({ mode: m as 'builtin' | 'cloud' })} />
        <p className="text-xs text-fg-2 leading-relaxed">{modeText}</p>
        {error && <ErrorState message={error} onRetry={load} />}
        {/* The voice lives on this computer until it is removed here (design: "kept until you remove it in Settings"). Not on a phone: its voice is the phone's own. */}
        {settings.mode === 'builtin' && getPlatform() !== 'android' && status.builtin?.state === 'ready' && (
          confirmRemove ? (
            <div className="space-y-2">
              <p className="text-2xs text-fg-2">Remove the voice from this computer? You can download it again later.</p>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" size="sm" onClick={() => setConfirmRemove(false)} disabled={removing}>Cancel</Button>
                <Button variant="primary" size="sm" onClick={() => { void remove(); }} disabled={removing}>Remove</Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3">
              <p className="text-2xs text-fg-muted min-w-0">The voice is on this computer.</p>
              <Button variant="secondary" size="sm" className="shrink-0" onClick={() => setConfirmRemove(true)}>Remove voice</Button>
            </div>
          )
        )}
        {settings.mode === 'builtin' && getPlatform() !== 'android' && status.builtin?.state === 'needs-download' && (
          <p className="text-2xs text-fg-muted">The voice is not on this computer. It downloads the first time you use Read aloud.</p>
        )}
        {removeError && <p className="text-2xs text-fg-muted">{removeError}</p>}
        {settings.mode === 'cloud' && (maker && voice ? (
          <div className="space-y-2">
            <div className="space-y-1">
              <p className="text-xs font-medium text-fg">Service</p>
              <Select size="sm" options={makers.map((m) => ({ value: m.id, label: m.service }))} value={maker.id}
                onChange={(id) => save({ makerId: id, voice: makers.find((m) => m.id === id)!.defaultVoice })} aria-label="Service that reads aloud" />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium text-fg">Voice</p>
              <Select size="sm" options={maker.voices.map((v) => ({ value: v, label: v }))} value={voice} onChange={(v) => save({ voice: v })} aria-label="Voice" />
            </div>
            <div className="flex items-center justify-between gap-3 pt-0.5">
              <p className="text-2xs text-fg-muted min-w-0">Charged to your {maker.service} account.</p>
              <Button variant="secondary" size="sm" className="shrink-0" onClick={() => { void play(); }} disabled={sampling}><PlayMark /> Play a sample</Button>
            </div>
            {sampleError && <p className="text-2xs text-fg-muted">{sampleError}</p>}
          </div>
        ) : (
          <p className="text-2xs text-fg-muted">No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.</p>
        ))}
      </div>
    </section>
  );
}
