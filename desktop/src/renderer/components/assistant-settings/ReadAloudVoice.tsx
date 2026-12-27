import { useSettingsArrived } from '../../state/settings-arrived';
// The Read-aloud voice card: tabs "Built-in voices" (one list grouped by family, with
// Download or sample buttons) and "Cloud voices". A line shows below only when there is state
// to report. Speed shows only for a voice that can change it. Saved `mode` is
// device | basic | cloud; an old 'builtin' reads as 'basic' (tts-types.ts parseTier).
import React, { useEffect, useRef, useState } from 'react';
import { Button, CARD_LEVEL_1, ErrorState, SegmentedTabs, Select, Slider } from '../ui';
import { ReadAloudVoiceList, type EngineId, type EngineInfo, type VoiceItem } from './ReadAloudVoiceList';
import { ProgressBar } from '../ui/ProgressBar';
import { clampSpeed, BASIC_DEFAULT_VOICE, BASIC_LANGS, BASIC_LANG_NAMES, BASIC_VOICES_BY_LANG, BASIC_VOICE_DOWNLOAD_MB, basicDefaultFor, basicLangOf, type BasicLang, type DeviceVoiceStatus, type ReadAloudSettings, type ReadAloudTier, type TtsVoiceState, type TtsStatus } from '../../../shared/tts-types';
import { getCapabilities } from '../../platform';
import { readAloudPrefs } from '../read-aloud/prefs';
import { effectiveTier, useReadAloud } from '../read-aloud/store';
import { deviceVoiceEngine, readAloud } from '../read-aloud/instance';
import { deviceEngineName } from '../read-aloud/device-name';

const SAMPLE_TEXT = 'Hello, this is how I sound.';
/** A sample in the voice's own language. */
const SAMPLES: Record<BasicLang, string> = {
  en: SAMPLE_TEXT, es: 'Hola, así es como sueno.', fr: 'Bonjour, voici ma voix.', de: 'Hallo, so klinge ich.', it: 'Ciao, questa è la mia voce.', pt: 'Olá, esta é a minha voz.', ru: 'Привет, вот так я звучу.', hi: 'नमस्ते, मेरी आवाज़ ऐसी है।',
};
const SAMPLE_KEY = 'read-aloud-sample';
const CLOUD_TEXT = 'Uses a more natural voice from a service you have connected. It costs a little each time.';
// A phone or browser uses the computer's cloud settings.
const CLOUD_TEXT_BORROWED = 'Uses the cloud voice set up on your computer. It costs a little each time.';
// Say why a saved choice cannot run here.
const NOT_HERE = {
  phoneApp: "The built-in voices need a computer, so they aren't offered on this phone. Choose another voice from the list.",
  browser: "The built-in voices run on the computer, so they aren't offered in this browser. Choose another voice from the list.",
};
const speedLabel = (v: number) => `${v}x`;
const PlayMark = () => <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" fill="currentColor" aria-hidden><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;

/** `<engine>:<voice>`; '' = the device's default voice. */
type Engine = 'device' | 'basic';
const rowValue = (e: Engine, voice: string) => `${e}:${voice}`;
const parseRow = (v: string): { engine: Engine; voice: string } => { const i = v.indexOf(':'); return { engine: v.slice(0, i) as Engine, voice: v.slice(i + 1) }; };
const familyOf = (v: string): EngineId => { const { engine, voice } = parseRow(v); const l = basicLangOf(voice); return engine === 'device' ? 'device' : l === 'en' ? 'basic' : `basic-${l}`; };
const langOf = (e: EngineId): BasicLang => (e === 'device' || e === 'basic' ? 'en' : (e.slice(6) as BasicLang));
const sampleFor = (v: string): string => { const { engine, voice } = parseRow(v); return engine === 'basic' ? SAMPLES[basicLangOf(voice)] : SAMPLE_TEXT; };
/** Also what a sample is read with, so it matches the choice. */
function settingsFor(v: string): Partial<ReadAloudSettings> {
  const { engine, voice } = parseRow(v);
  if (engine === 'device') return { mode: 'device', deviceVoice: voice === '' ? null : voice };
  return { mode: 'basic', basicVoice: voice };
}

/** Name another language: the closed field has no heading. */
const basicLabel = (id: string): string => { const l = basicLangOf(id); const name = BASIC_VOICES_BY_LANG[l].find((x) => x.id === id)?.label ?? ''; return `YouCoded basic · ${name}${l === 'en' ? '' : ` · ${BASIC_LANG_NAMES[l]}`}`; };

export default function ReadAloudVoice() {
  const [settings, setSettings] = useState<ReadAloudSettings | null>(null);
  const [status, setStatus] = useState<TtsStatus | null>(null);
  const [device, setDevice] = useState<DeviceVoiceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sampling, setSampling] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [playingRow, setPlayingRow] = useState<string | null>(null);
  /** Only that engine's rows show the ring. */
  const [downloadingEngine, setDownloadingEngine] = useState<EngineId | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const mounted = useRef(true);
  const store = readAloud();
  const reading = useReadAloud(store);
  // Set true here too: dev double-mount runs the cleanup first.
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; audio.current?.pause(); if (store.get().key === SAMPLE_KEY) void store.stop(); }; }, [store]);
  // One stop for every way out, so two samples never overlap.
  const stopSample = () => { audio.current?.pause(); if (store.get().key === SAMPLE_KEY && store.get().phase === 'reading') void store.stop(); };

  const loadStatus = () => window.claude.tts.status().then((s) => { if (mounted.current) setStatus(s); }).catch(() => {}); // benign: a status that cannot be read leaves the card as it was
  const load = () => {
    setError(null);
    // An older bridge shows no card rather than crashing.
    if (!window.claude.tts) return;
    // Draw once prefs and status are in; device voices can take over a second.
    Promise.all([readAloudPrefs.get(), window.claude.tts.status().catch(() => null)]) // benign: a status that cannot be read is shown as unknown
      .then(([p, s]) => { if (!mounted.current) return; savedRef.current = p; setSettings(p); setStatus(s); })
      .catch(() => { if (mounted.current) setError('The read-aloud voice settings could not be loaded.'); });
    deviceVoiceEngine().status().then((d) => { if (mounted.current) setDevice(d); })
      .catch(() => { if (mounted.current) setDevice({ available: false, reason: 'This device has no voice the app can use.', voices: [] }); });
  };
  useEffect(load, []);
  // only the speed travels between devices; the voice on screen is this device's own
  useSettingsArrived(['readAloudSpeed'], () => {
    void readAloudPrefs.get().then((p) => {
      if (!mounted.current) return;
      savedRef.current = p;
      setSettings((cur) => (cur ? { ...cur, speed: p.speed } : cur));
    }).catch(() => { /* benign: what is shown stays */ });
  });
  // A download this card did not start (or started before it was closed) still moves its bar.
  useEffect(() => window.claude.tts?.onEvent?.((e) => {
    if (e.type !== 'readiness') return;
    setStatus((s) => (!s ? s : e.lang === 'en' ? { ...s, basic: e.state } : { ...s, basicLangs: { ...s.basicLangs, [e.lang]: e.state } as TtsStatus['basicLangs'] }));
  }), []);

  // Still asking counts as unusable, so nothing saves against an unarrived list.
  const deviceUsable = !!device?.available;
  const basicState: TtsVoiceState | null = status?.basic ?? null;
  const stateFor = (l: BasicLang): TtsVoiceState | null => (l === 'en' ? basicState : status?.basicLangs?.[l] ?? null);
  // Optimistic. An older write's reply must not overwrite a newer choice, and a failure
  // restores what was really SAVED.
  const savedRef = useRef<ReadAloudSettings | null>(null);
  const writeSeq = useRef(0);
  const persist = (patch: Partial<ReadAloudSettings>) => {
    const seq = ++writeSeq.current;
    readAloudPrefs.set(patch).then((r) => { savedRef.current = r; if (mounted.current && seq === writeSeq.current) setSettings(r); })
      .catch(() => {
        if (!mounted.current || seq !== writeSeq.current) return; // a newer write's answer settles the screen
        const saved = savedRef.current;
        if (saved) setSettings((cur) => (cur ? { ...cur, ...Object.fromEntries(Object.keys(patch).map((k) => [k, saved[k as keyof ReadAloudSettings]])) } : cur));
        setError('That choice could not be saved.');
      });
  };
  /** Also remembered per language. */
  const choiceFor = (v: string): Partial<ReadAloudSettings> => { const p = settingsFor(v); return p.basicVoice ? { ...p, basicByLang: { ...settings?.basicByLang, [basicLangOf(settings?.basicVoice)]: settings?.basicVoice ?? BASIC_DEFAULT_VOICE, [basicLangOf(p.basicVoice)]: p.basicVoice } } : p; };
  const save = (patch: Partial<ReadAloudSettings>) => {
    const before = settings; if (!before) return;
    // Never save against a stale or empty voice list.
    if (patch.mode === 'device' && !deviceUsable) return;
    if (patch.mode === 'basic' && basicState?.state === 'unavailable') return;
    if (!savedRef.current) savedRef.current = before;
    setSettings({ ...before, ...patch });
    persist(patch);
  };

  if (error && !settings) return <section className={`${CARD_LEVEL_1} px-3 py-2.5`} aria-label="Read-aloud voice"><ErrorState message={error} onRetry={load} /></section>;
  if (!settings) return null;

  const owner = !!getCapabilities().mediaOwner;
  const defaultTier = status?.defaultTier ?? 'device';
  const tier: ReadAloudTier = effectiveTier(settings.mode, defaultTier);
  const makers = (status?.makers ?? []).filter((m) => m.hasAccount);
  const maker = makers.find((m) => m.id === settings.makerId) ?? makers.find((m) => m.id === 'gemini-voice') ?? makers[0] ?? null;
  const voice = maker ? (maker.voices.includes(settings.voice ?? '') ? settings.voice! : maker.defaultVoice) : null;

  const deviceName = deviceEngineName();
  const canRunBasic = !!status?.basic;
  const sampleActive = reading.key === SAMPLE_KEY && reading.phase === 'reading';
  function playSample(value: string) {
    if (sampleActive && playingRow === value) { void store.stop(); return; }
    audio.current?.pause();
    setPlayingRow(value);
    void store.start(SAMPLE_KEY, sampleFor(value), null, settingsFor(value));
  }
  const rows: Array<{ engine: EngineId; value: string; label: string; disabled: boolean }> = [];
  const addRow = (engine: Engine, v: string, name: string, disabled = false) => {
    const value = rowValue(engine, v);
    rows.push({ engine: familyOf(value), value, label: name, disabled });
  };
  const deviceRows = () => {
    if (!device) addRow('device', '', `${deviceName} · checking…`, true);
    else if (!device.available) addRow('device', '', `${deviceName} · ${/no voices/i.test(device.reason ?? '') ? 'none installed' : 'not available'}`, true);
    else {
      addRow('device', '', `${deviceName} · Default`);
      for (const v of device.voices) addRow('device', v.id, `${deviceName} · ${v.name} (${v.lang})`);
    }
  };
  // One group per language, English first.
  const basicRows = () => { for (const l of BASIC_LANGS) if (stateFor(l)) for (const v of BASIC_VOICES_BY_LANG[l]) addRow('basic', v.id, basicLabel(v.id), stateFor(l)?.state === 'unavailable'); };
  // The default engine's rows first.
  if (defaultTier === 'basic') { if (canRunBasic) basicRows(); deviceRows(); }
  else { deviceRows(); if (canRunBasic) basicRows(); }

  const engineInfo = (e: EngineId): EngineInfo => {
    const lang = langOf(e);
    const title = e === 'device' ? deviceName : `YouCoded basic · ${BASIC_LANG_NAMES[lang]}`;
    if (e === 'device') return { engine: e, title, state: !device ? 'checking' : device.available ? 'ready' : 'unavailable' };
    const st = stateFor(lang);
    // The live download state beats the earlier status, whichever surface started it. Only the
    // language being fetched shows progress.
    if (reading.phase === 'downloading' && reading.offer?.lang === lang) return { engine: e, title, state: 'downloading', percent: reading.percent };
    if (reading.phase === 'downloading' && st?.state === 'needs-download') return { engine: e, title, state: 'waiting', sizeMb: st.sizeMb };
    const failed = sampleHere && downloadingEngine === e && reading.phase === 'offer' && !!reading.downloadFailed;
    if (!st || st.state === 'unavailable') return { engine: e, title, state: 'unavailable' };
    if (st.state === 'needs-download') return { engine: e, title, state: 'needs-download', sizeMb: st.sizeMb, failed };
    if (st.state === 'downloading') return { engine: e, title, state: 'downloading', percent: st.percent };
    return { engine: e, title, state: 'ready' };
  };
  const downloadEngine = async (e: EngineId) => {
    // Asking for a sample gets the first-time offer, which download() answers.
    setDownloadingEngine(e);
    // Join a running download; a new sample would cut off a chat's reading.
    if (store.get().phase === 'downloading') return;
    const value = rowValue('basic', basicDefaultFor(langOf(e)));
    const cur = store.get();
    if (cur.key === SAMPLE_KEY && cur.phase === 'offer' && cur.offer?.lang === langOf(e)) await store.download();
    else { if (cur.key === SAMPLE_KEY && cur.phase === 'offer') store.dismissOffer(); setPlayingRow(value); await store.start(SAMPLE_KEY, sampleFor(value), null, settingsFor(value)); if (store.get().phase === 'offer') await store.download(); }
    void loadStatus();
  };

  const selected: string = tier === 'basic' ? rowValue('basic', settings.basicVoice ?? BASIC_DEFAULT_VOICE)
    : rowValue('device', device?.voices.some((v) => v.id === settings.deviceVoice) ? settings.deviceVoice! : '');
  // Keep an unusable saved voice listed so the trigger still names it.
  if (tier !== 'cloud' && !rows.some((r) => r.value === selected)) {
    const { engine, voice: v } = parseRow(selected);
    const name = engine === 'basic' ? basicLabel(v) : `${deviceName} · Default`;
    rows.push({ engine: familyOf(selected), value: selected, label: name, disabled: true });
  }
  const selectedEngine: Engine = tier === 'basic' ? 'basic' : 'device';
  const selectedState: TtsVoiceState | null = selectedEngine === 'device' ? null : stateFor(langOf(familyOf(selected)));

  const sampleHere = reading.key === SAMPLE_KEY;
  const sampleFailed = sampleHere && reading.phase === 'failed' ? reading.error : null;
  const downloadMb = selectedState?.state === 'needs-download' ? selectedState.sizeMb : BASIC_VOICE_DOWNLOAD_MB;
  // Picking a voice never downloads 64 MB by surprise; the Download button does.
  const pendingOffer = sampleHere && reading.phase === 'offer' ? reading.offer : null;
  const downloadSelected = async () => {
    const cur = store.get();
    // Download must fetch the voice this line names, not another pending offer.
    if (cur.key === SAMPLE_KEY && cur.phase === 'offer' && cur.offer?.lang === langOf(familyOf(selected))) await store.download();
    else {
      if (cur.key === SAMPLE_KEY && cur.phase === 'offer') store.dismissOffer();
      setPlayingRow(selected); await store.start(SAMPLE_KEY, sampleFor(selected), null, settingsFor(selected)); if (store.get().phase === 'offer') await store.download(); }
    void loadStatus(); // downloaded now
  };
  let line: React.ReactNode;
  if (sampleHere && reading.phase === 'downloading') {
    line = <div className="space-y-1"><ProgressBar percent={reading.percent} showLabel aria-label="Voice download" /><p className="text-2xs text-fg-muted">Getting the voice ready. It plays a sample when it is done.</p><div className="flex justify-end"><Button variant="secondary" size="sm" onClick={() => store.cancelDownload()}>Cancel</Button></div></div>;
  } else if (sampleHere && reading.phase === 'offer' && reading.downloadFailed) {
    line = <ErrorState message="The voice download didn't finish." details={reading.error ?? undefined} onRetry={() => { void store.download().then(() => loadStatus()); }} />;
  } else if (sampleFailed) {
    line = <ErrorState message={sampleFailed} onRetry={() => { void store.retry(); }} />;
  } else if (pendingOffer) {
    // No chat here to show the first-time card, so this line does.
    line = (
      <div className="flex items-center justify-between gap-3">
        <p className="text-2xs text-fg-muted min-w-0">The {pendingOffer.lang === 'en' ? 'YouCoded basic' : BASIC_LANG_NAMES[pendingOffer.lang]} voice is not downloaded yet (about {pendingOffer.sizeMb} MB).</p>
        <Button variant="primary" size="sm" className="shrink-0" onClick={() => { void store.download().then(() => loadStatus()); }}>Download</Button>
      </div>
    );
  } else if (tier === 'cloud') {
    line = null;
  } else if (selectedState?.state === 'unavailable') {
    line = <p className="text-2xs text-fg-muted">{selectedState.reason}</p>;
  } else if (selectedEngine !== 'device' && !selectedState) {
    // Never read with another voice silently.
    line = <p className="text-2xs text-fg-muted">{owner ? NOT_HERE.phoneApp : NOT_HERE.browser}</p>;
  } else if (selectedEngine === 'device' && device && !device.available) {
    line = <p className="text-2xs text-fg-muted">{device.reason ?? 'This device has no voice the app can use.'} Choose another voice from the list.</p>;
  } else if (selectedState?.state === 'needs-download') {
    line = (
      <div className="flex items-center justify-between gap-3">
        <p className="text-2xs text-fg-muted min-w-0">Not downloaded yet (about {downloadMb} MB).</p>
        <Button variant="primary" size="sm" className="shrink-0" onClick={() => { void downloadSelected(); }}>Download</Button>
      </div>
    );
  } else {
    line = null;
  }

  const tab: 'builtin' | 'cloud' = tier === 'cloud' ? 'cloud' : 'builtin';
  // Coming back from Cloud must land on a voice that works.
  const backToBuiltin = () => {
    const usable = (t: 'basic' | 'device') => t === 'device' ? deviceUsable : !!basicState && basicState.state !== 'unavailable';
    const pick = ([defaultTier, 'basic', 'device'] as const).find(usable);
    if (pick) save({ mode: pick });
  };

  const cloudService = owner ? maker : status?.cloud.ready ? status.makers.find((m) => m.service === (status.cloud as { service: string }).service) : null;
  const speedWorks = tab === 'builtin' || !!cloudService?.takesSpeed;

  const play = async () => {
    if (!maker || !voice || sampling) return;
    setSampling(true); setSampleError(null);
    if (store.get().key === SAMPLE_KEY && store.get().phase === 'reading') void store.stop();
    try {
      const r = await window.claude.tts.speak({ readId: `sample_${Date.now().toString(36)}`, sentences: [SAMPLE_TEXT], from: 0, sample: { makerId: maker.id, voice }, speed: settings?.speed }); // WHY the saved speed: a sample must sound as a reading will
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
        <SegmentedTabs aria-label="Read-aloud voice" variant="nested" value={tab} tabs={[{ id: 'builtin', label: 'Built-in voices' }, { id: 'cloud', label: 'Cloud voices' }]}
          onChange={(t) => { stopSample(); if (t === 'cloud') save({ mode: 'cloud' }); else if (tab === 'cloud') backToBuiltin(); }} />
        {error && <ErrorState message={error} onRetry={load} />}

        {tab === 'builtin' && (
          <div className="space-y-2">
            <ReadAloudVoiceList aria-label="Read-aloud voice" value={selected} valueLabel={rows.find((r) => r.value === selected)?.label ?? ''}
              items={rows.map((r): VoiceItem => ({ value: r.value, engine: r.engine, name: r.label.split(' · ')[1] ?? r.label, disabled: r.disabled }))}
              engines={[...new Set(rows.map((r) => r.engine))].map(engineInfo)}
              playingValue={sampleActive ? playingRow : null}
              onChange={(v) => { stopSample(); if (store.get().key === SAMPLE_KEY && store.get().phase === 'offer') store.dismissOffer(); save(choiceFor(v)); }}
              onPlay={playSample} onDownload={(e) => { if (e !== 'device') void downloadEngine(e); }} onOpenChange={(o) => { if (!o) stopSample(); }} />
            {line}
          </div>
        )}

        {tab === 'cloud' && (owner && maker && voice ? (
          <div className="space-y-2">
            <p className="text-xs text-fg-2 leading-relaxed">{CLOUD_TEXT}</p>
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
        ) : !owner && status?.cloud.ready ? (
          <div className="space-y-2">
            <p className="text-xs text-fg-2 leading-relaxed">{CLOUD_TEXT_BORROWED}</p>
            <p className="text-2xs text-fg-muted">Charged to your {status.cloud.service} account.</p>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-xs text-fg-2 leading-relaxed">{owner ? CLOUD_TEXT : CLOUD_TEXT_BORROWED}</p>
            <p className="text-2xs text-fg-muted">No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.</p>
          </div>
        ))}

        {/* Only while the voice can change speed. Saved once on release (writes take a file lock). */}
        {speedWorks && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs font-medium text-fg">Talking speed</p>
            <span className="text-xs text-fg-2 tabular-nums">{speedLabel(settings.speed)}</span>
          </div>
          <div className="flex items-center gap-2 text-2xs text-fg-muted tabular-nums">
            <span>0.5x</span>
            <Slider aria-label="Talking speed" aria-valuetext={speedLabel(settings.speed)} min={0.5} max={3} step={0.25} value={clampSpeed(settings.speed)} onChange={(v) => setSettings((cur) => (cur ? { ...cur, speed: v } : cur))} onCommit={(v) => { if (savedRef.current?.speed !== v) persist({ speed: v }); }} />
            <span>3x</span>
          </div>
        </div>
        )}
      </div>
    </section>
  );
}
