// The Read-aloud voice card (card 267 task 9), beside Session naming in Assistant settings.
// Final design (owner, decks 2026-12-20 and 2026-12-21): two tabs, "Built-in voices" and "Cloud voices". The Built-in tab is ONE list grouped by voice family (ReadAloudVoiceList):
// a heading per family (YouCoded basic / the device's own voices) that says "About 64 MB to download" and then "Downloading 42%", and rows that show only the voice's name plus one
// small button (Download until the family is on the computer, then Play/Stop a sample of that voice WITHOUT choosing it). Below the list, a line appears ONLY when there is state to
// show (a voice that cannot run here and why, a sample or download that failed, a chosen voice that is not downloaded yet); there is no descriptive grey line any more.
// A Talking speed slider (0.5x to 3x, default 1.75x) sits under the voice, and is hidden for a cloud voice whose service has no speed setting (all of today's).
// Three engines: this device's own voices (labelled by system) and the YouCoded basic voice (KittenTTS: small and quick) in one list, and Cloud (paid) on its own tab. The saved `mode` is
// device | basic | cloud; a choice saved as 'builtin' (Kokoro, dropped 2026-12-21) reads as 'basic' (shared/tts-types.ts parseTier).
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

const SAMPLE_TEXT = 'Hello, this is how I sound.'; // my wording: the approved picture has the button, not the sentence it plays
/** The same sentence in each language: a Spanish voice reading English says nothing about how it sounds. */
const SAMPLES: Record<BasicLang, string> = {
  en: SAMPLE_TEXT, es: 'Hola, así es como sueno.', fr: 'Bonjour, voici ma voix.', de: 'Hallo, so klinge ich.', it: 'Ciao, questa è la mia voce.', pt: 'Olá, esta é a minha voz.', ru: 'Привет, вот так я звучу.', hi: 'नमस्ते, मेरी आवाज़ ऐसी है।',
};
const SAMPLE_KEY = 'read-aloud-sample';
const CLOUD_TEXT = 'Uses a more natural voice from a service you have connected. It costs a little each time.';
// A phone or tablet browser has no cloud settings of its own: it reads with the computer's.
const CLOUD_TEXT_BORROWED = 'Uses the cloud voice set up on your computer. It costs a little each time.';
// WHY a one-line reason when a saved choice cannot run here: hiding a choice without saying why reads as a bug (the basic voice needs the computer's speech engine,
// which the phone app does not ship and a browser cannot run).
const NOT_HERE = {
  phoneApp: "The built-in voices need a computer, so they aren't offered on this phone. Choose another voice from the list.",
  browser: "The built-in voices run on the computer, so they aren't offered in this browser. Choose another voice from the list.",
};
const speedLabel = (v: number) => `${v}x`;
const PlayMark = () => <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" fill="currentColor" aria-hidden><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;

/** The list's rows are `<engine>:<voice>`; the voice part is the engine's own id ('' = the device's default voice). */
type Engine = 'device' | 'basic';
const rowValue = (e: Engine, voice: string) => `${e}:${voice}`;
const parseRow = (v: string): { engine: Engine; voice: string } => { const i = v.indexOf(':'); return { engine: v.slice(0, i) as Engine, voice: v.slice(i + 1) }; };
/** Which download a row belongs to, and back. */
const familyOf = (v: string): EngineId => { const { engine, voice } = parseRow(v); const l = basicLangOf(voice); return engine === 'device' ? 'device' : l === 'en' ? 'basic' : `basic-${l}`; };
const langOf = (e: EngineId): BasicLang => (e === 'device' || e === 'basic' ? 'en' : (e.slice(6) as BasicLang));
const sampleFor = (v: string): string => { const { engine, voice } = parseRow(v); return engine === 'basic' ? SAMPLES[basicLangOf(voice)] : SAMPLE_TEXT; };
/** The saved fields a row stands for (also what a sample is read with, so what is heard is what choosing it would give). */
function settingsFor(v: string): Partial<ReadAloudSettings> {
  const { engine, voice } = parseRow(v);
  if (engine === 'device') return { mode: 'device', deviceVoice: voice === '' ? null : voice };
  return { mode: 'basic', basicVoice: voice };
}

/** "YouCoded basic · Bella (woman)"; another language is named after it, since the closed field shows no heading. */
const basicLabel = (id: string): string => { const l = basicLangOf(id); const name = BASIC_VOICES_BY_LANG[l].find((x) => x.id === id)?.label ?? ''; return `YouCoded basic · ${name}${l === 'en' ? '' : ` · ${BASIC_LANG_NAMES[l]}`}`; };

export default function ReadAloudVoice() {
  const [settings, setSettings] = useState<ReadAloudSettings | null>(null);
  const [status, setStatus] = useState<TtsStatus | null>(null);
  const [device, setDevice] = useState<DeviceVoiceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sampling, setSampling] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  /** Which row's sample was last started, so only that row's button shows Stop. */
  const [playingRow, setPlayingRow] = useState<string | null>(null);
  /** Which engine's download the person started from a row in the open list, so only its rows show the ring. */
  const [downloadingEngine, setDownloadingEngine] = useState<EngineId | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const mounted = useRef(true);
  const store = readAloud();
  const reading = useReadAloud(store);
  // WHY mounted is set true here too: React's dev double-mount runs the cleanup once before the real mount, which left every late answer ignored for good.
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; audio.current?.pause(); if (store.get().key === SAMPLE_KEY) void store.stop(); }; }, [store]);
  // WHY one stop for every way out: the list closing, a row chosen, the tab switching and the cloud sample starting must all end a sample that is playing (owner: playing another interrupts the first).
  const stopSample = () => { audio.current?.pause(); if (store.get().key === SAMPLE_KEY && store.get().phase === 'reading') void store.stop(); };

  const loadStatus = () => window.claude.tts.status().then((s) => { if (mounted.current) setStatus(s); }).catch(() => {}); // benign: a status that cannot be read leaves the card as it was
  const load = () => {
    setError(null);
    // WHY the guard: a page whose bridge lacks the voice calls (an older shim, a test) shows no card instead of crashing Settings.
    if (!window.claude.tts) return;
    // WHY two answers, not one: the device engine can take over a second to list its voices (Linux speech-dispatcher), and the list only needs the
    // saved choice and the backend status. So the card is drawn as soon as those two are in, and the device's voices fill in when they arrive.
    Promise.all([readAloudPrefs.get(), window.claude.tts.status().catch(() => null)]) // benign: a status that cannot be read is shown as unknown
      .then(([p, s]) => { if (!mounted.current) return; savedRef.current = p; setSettings(p); setStatus(s); })
      .catch(() => { if (mounted.current) setError('The read-aloud voice settings could not be loaded.'); });
    deviceVoiceEngine().status().then((d) => { if (mounted.current) setDevice(d); })
      .catch(() => { if (mounted.current) setDevice({ available: false, reason: 'This device has no voice the app can use.', voices: [] }); });
  };
  useEffect(load, []);

  // WHY null (still asking) counts as not usable: the row waits for the engine's answer instead of saving on a list that has not arrived.
  const deviceUsable = !!device?.available;
  const basicState: TtsVoiceState | null = status?.basic ?? null;
  const stateFor = (l: BasicLang): TtsVoiceState | null => (l === 'en' ? basicState : status?.basicLangs?.[l] ?? null);
  // WHY optimistic: the choice is painted first and the write follows, as Session naming does; a failed write puts the old choice back.
  // WHY the last SAVED copy and a write counter (review 3 F1): a reply to an older write must not overwrite what the person has since chosen, and a failed write must go back to
  // what was really saved, not to whatever the screen showed when that write began.
  const savedRef = useRef<ReadAloudSettings | null>(null);
  const writeSeq = useRef(0);
  const persist = (patch: Partial<ReadAloudSettings>) => {
    const seq = ++writeSeq.current;
    readAloudPrefs.set(patch).then((r) => { savedRef.current = r; if (mounted.current && seq === writeSeq.current) setSettings(r); })
      .catch(() => {
        if (!mounted.current || seq !== writeSeq.current) return; // a newer write is in flight; its answer settles the screen
        const saved = savedRef.current;
        if (saved) setSettings((cur) => (cur ? { ...cur, ...Object.fromEntries(Object.keys(patch).map((k) => [k, saved[k as keyof ReadAloudSettings]])) } : cur));
        setError('That choice could not be saved.');
      });
  };
  /** Choosing a basic voice also remembers it for its language, so English messages keep their voice when a Spanish one is chosen, and the other way round. */
  const choiceFor = (v: string): Partial<ReadAloudSettings> => { const p = settingsFor(v); return p.basicVoice ? { ...p, basicByLang: { ...settings?.basicByLang, [basicLangOf(settings?.basicVoice)]: settings?.basicVoice ?? BASIC_DEFAULT_VOICE, [basicLangOf(p.basicVoice)]: p.basicVoice } } : p; };
  const save = (patch: Partial<ReadAloudSettings>) => {
    const before = settings; if (!before) return;
    // WHY refuse here as well as greying the row: a choice must never be saved on a stale or empty voice list (owner: no warning or block when there is no voice to use).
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

  // ── The list ───────────────────────────────────────────────────────────────────────────────────────────────────
  const deviceName = deviceEngineName();
  const canRunBasic = !!status?.basic;
  const sampleActive = reading.key === SAMPLE_KEY && reading.phase === 'reading';
  function playSample(value: string) {
    // Pressing the row that is playing stops it; pressing any other row starts that one (the store stops the first: one reading at a time).
    if (sampleActive && playingRow === value) { void store.stop(); return; }
    audio.current?.pause(); // a cloud sample still playing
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
  // One group per language, English first. Choosing a voice also makes it the one that reads messages in its language (save() below).
  const basicRows = () => { for (const l of BASIC_LANGS) if (stateFor(l)) for (const v of BASIC_VOICES_BY_LANG[l]) addRow('basic', v.id, basicLabel(v.id), stateFor(l)?.state === 'unavailable'); };
  // WHY the default engine first (owner, 2026-12-21): the first rows are what most people use, and the list scrolls. Linux defaults to the basic voice (most Linux machines have no
  // speech voice installed), so it comes first there; everywhere else the device's own voices come first and the basic voice second.
  if (defaultTier === 'basic') { if (canRunBasic) basicRows(); deviceRows(); }
  else { deviceRows(); if (canRunBasic) basicRows(); }

  // ── What the list needs to know about each family ───────────────────────────────────────────────────────────────────────────────────────
  const engineInfo = (e: EngineId): EngineInfo => {
    const lang = langOf(e);
    const title = e === 'device' ? deviceName : `YouCoded basic · ${BASIC_LANG_NAMES[lang]}`;
    if (e === 'device') return { engine: e, title, state: !device ? 'checking' : device.available ? 'ready' : 'unavailable' };
    const st = stateFor(lang);
    // WHY the store's live answer wins: while a download the person started is running, the status the page asked for earlier still says "needs download".
    // WHY any reading's download, not just this list's (review 3 F3): the basic voice is the only downloadable engine, so a download running from a chat's first-time card is the same download
    // and its live percent belongs here too; before, the heading froze at the percent read when Settings opened.
    // Only the language being fetched shows progress; the others wait their turn (one download at a time).
    if (reading.phase === 'downloading' && reading.offer?.lang === lang) return { engine: e, title, state: 'downloading', percent: reading.percent };
    if (reading.phase === 'downloading' && st?.state === 'needs-download') return { engine: e, title, state: 'waiting', sizeMb: st.sizeMb };
    const failed = sampleHere && downloadingEngine === e && reading.phase === 'offer' && !!reading.downloadFailed;
    if (!st || st.state === 'unavailable') return { engine: e, title, state: 'unavailable' };
    if (st.state === 'needs-download') return { engine: e, title, state: 'needs-download', sizeMb: st.sizeMb, failed };
    if (st.state === 'downloading') return { engine: e, title, state: 'downloading', percent: st.percent };
    return { engine: e, title, state: 'ready' };
  };
  const downloadEngine = async (e: EngineId) => {
    // WHY the same path as the Download strip: asking for a sample of that engine's default voice gets the store's first-time offer, which download() then answers; the sample plays when it is done.
    setDownloadingEngine(e);
    // WHY join: a download is already running (from this list or a chat's card); starting a sample would cut that chat's reading, and the progress here already shows the running one.
    if (store.get().phase === 'downloading') return;
    const value = rowValue('basic', basicDefaultFor(langOf(e)));
    const cur = store.get();
    if (cur.key === SAMPLE_KEY && cur.phase === 'offer' && cur.offer?.lang === langOf(e)) await store.download();
    else { if (cur.key === SAMPLE_KEY && cur.phase === 'offer') store.dismissOffer(); setPlayingRow(value); await store.start(SAMPLE_KEY, sampleFor(value), null, settingsFor(value)); if (store.get().phase === 'offer') await store.download(); }
    void loadStatus();
  };

  const selected: string = tier === 'basic' ? rowValue('basic', settings.basicVoice ?? BASIC_DEFAULT_VOICE)
    : rowValue('device', device?.voices.some((v) => v.id === settings.deviceVoice) ? settings.deviceVoice! : '');
  // WHY the saved voice is kept in the list even when it cannot run here: the trigger must still say what is saved, with its reason below, not a blank.
  if (tier !== 'cloud' && !rows.some((r) => r.value === selected)) {
    const { engine, voice: v } = parseRow(selected);
    const name = engine === 'basic' ? basicLabel(v) : `${deviceName} · Default`;
    rows.push({ engine: familyOf(selected), value: selected, label: name, disabled: true });
  }
  const selectedEngine: Engine = tier === 'basic' ? 'basic' : 'device';
  const selectedState: TtsVoiceState | null = selectedEngine === 'device' ? null : stateFor(langOf(familyOf(selected)));

  // ── The one line under the list ────────────────────────────────────────────────────────────────────────────────
  const sampleHere = reading.key === SAMPLE_KEY;
  const sampleFailed = sampleHere && reading.phase === 'failed' ? reading.error : null;
  const downloadMb = selectedState?.state === 'needs-download' ? selectedState.sizeMb : BASIC_VOICE_DOWNLOAD_MB;
  // WHY the sample starts the download (not the pick): choosing a voice must never begin a 64 MB download by surprise. The one-line strip says the size and has a Download
  // button; pressing it asks the store for a sample of the picked voice, which answers with the same first-time offer a real reading would, then downloads and plays it.
  const pendingOffer = sampleHere && reading.phase === 'offer' ? reading.offer : null;
  const downloadSelected = async () => {
    const cur = store.get();
    // WHY the engine check: a sample offer for ANOTHER voice may be waiting (its row's play was pressed); Download here must fetch the voice this line names, never that one.
    if (cur.key === SAMPLE_KEY && cur.phase === 'offer' && cur.offer?.lang === langOf(familyOf(selected))) await store.download();
    else {
      if (cur.key === SAMPLE_KEY && cur.phase === 'offer') store.dismissOffer();
      setPlayingRow(selected); await store.start(SAMPLE_KEY, sampleFor(selected), null, settingsFor(selected)); if (store.get().phase === 'offer') await store.download(); }
    void loadStatus(); // the voice is on the computer now: the line stops asking for a download
  };
  let line: React.ReactNode;
  if (sampleHere && reading.phase === 'downloading') {
    line = <div className="space-y-1"><ProgressBar percent={reading.percent} showLabel aria-label="Voice download" /><p className="text-2xs text-fg-muted">Getting the voice ready. It plays a sample when it is done.</p></div>;
  } else if (sampleHere && reading.phase === 'offer' && reading.downloadFailed) {
    line = <ErrorState message="The voice download didn't finish." details={reading.error ?? undefined} onRetry={() => { void store.download().then(() => loadStatus()); }} />;
  } else if (sampleFailed) {
    line = <ErrorState message={sampleFailed} onRetry={() => { void store.retry(); }} />;
  } else if (pendingOffer) {
    // WHY drawn here: pressing play on a row whose voice is not on the computer has no chat to show the first-time card in, so the answer is this line, naming that voice's size.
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
    // A saved voice that this device cannot run (the Android app, a phone browser): say so, and never read with another voice (owner: no silent fallback).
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
    line = null; // WHY nothing: the descriptive grey line was dropped (owner, 2026-12-21); the closed card shows a line only when there is real state to read
  }

  // ── Tabs ───────────────────────────────────────────────────────────────────────────────────────────────────────
  const tab: 'builtin' | 'cloud' = tier === 'cloud' ? 'cloud' : 'builtin';
  // WHY the first usable voice when coming back from Cloud: only one choice is saved, so "Built-in voices" must land on a voice that works, the device's default engine first.
  const backToBuiltin = () => {
    const usable = (t: 'basic' | 'device') => t === 'device' ? deviceUsable : !!basicState && basicState.state !== 'unavailable';
    const pick = ([defaultTier, 'basic', 'device'] as const).find(usable);
    if (pick) save({ mode: pick });
  };

  // A phone or browser reads with the computer's cloud voice, so there the computer's service decides.
  const cloudService = owner ? maker : status?.cloud.ready ? status.makers.find((m) => m.service === (status.cloud as { service: string }).service) : null;
  const speedWorks = tab === 'builtin' || !!cloudService?.takesSpeed;

  const play = async () => {
    if (!maker || !voice || sampling) return;
    setSampling(true); setSampleError(null);
    if (store.get().key === SAMPLE_KEY && store.get().phase === 'reading') void store.stop(); // a built-in sample still playing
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

        {/* Talking speed: under both tabs, but only while the chosen voice can really change speed (owner, 2026-12-22: "otherwise it looks like it does something and silently
            doesnt work"). The thumb moves the on-screen number freely and the value is saved ONCE on release (pref writes take a file lock). The saved speed is kept while hidden. */}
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
