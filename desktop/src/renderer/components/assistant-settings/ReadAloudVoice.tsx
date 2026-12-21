// The Read-aloud voice card (card 267 task 9), beside Session naming in Assistant settings.
// Rebuilt 2026-12-20 from the owner's answers (deck 2026-12-20): two tabs, "Built-in voices" and "Cloud voices". The Built-in tab is ONE dropdown with every voice as its own
// row, labelled with the engine that makes it ("YouCoded basic · American", "Kokoro · Sarah (American)", "Apple voices · Samantha"); each row has its own play button that
// plays a sample of that voice WITHOUT choosing it (starting another stops the first); one grey line under the dropdown says what the picked engine is like, what it
// costs to get, or why it cannot be used. There is no separate engine picker, voice picker, "Play a sample" button or "Remove voice" button on this tab.
// Four engines behind one list: this device's own voices (labelled by system), the YouCoded basic voice (KittenTTS: small and quick), Kokoro (natural, ~104 MB), and
// Cloud (paid) on its own tab. The saved `mode` is still one of device | basic | builtin | cloud, so older saved choices keep meaning what they did.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, CARD_LEVEL_1, ErrorState, SegmentedTabs, Select, Slider, type SelectOption } from '../ui';
import { ReadAloudVoiceList, type EngineInfo, type ListLayout, type VoiceItem } from './ReadAloudVoiceList';
import { isWorkbenchMode } from '../../workbench-mode';
import { ProgressBar } from '../ui/ProgressBar';
import { clampSpeed, BASIC_DEFAULT_VOICE, BASIC_VOICES, BASIC_VOICE_DOWNLOAD_MB, BUILTIN_DEFAULT_VOICE, BUILTIN_VOICES, READ_ALOUD_VOICE_DOWNLOAD_MB, type DeviceVoiceStatus, type ReadAloudSettings, type ReadAloudTier, type TtsBuiltinState, type TtsStatus } from '../../../shared/tts-types';
import { getCapabilities } from '../../platform';
import { readAloudPrefs } from '../read-aloud/prefs';
import { effectiveTier, useReadAloud } from '../read-aloud/store';
import { deviceVoiceEngine, readAloud } from '../read-aloud/instance';
import { deviceEngineName } from '../read-aloud/device-name';

const SAMPLE_TEXT = 'Hello, this is how I sound.'; // my wording: the approved picture has the button, not the sentence it plays
const SAMPLE_KEY = 'read-aloud-sample';
const CLOUD_TEXT = 'Uses a more natural voice from a service you have connected. It costs a little each time.';
// A phone or tablet browser has no cloud settings of its own: it reads with the computer's.
const CLOUD_TEXT_BORROWED = 'Uses the cloud voice set up on your computer. It costs a little each time.';
// The ONE grey line under the list: what the picked engine is like.
const ABOUT = {
  device: 'Free and built into this device. How it sounds depends on the device.',
  // WHY reworded 2026-12-21: the basic voice is now Kitten (a small AI voice), so "robotic" no longer describes it.
  basic: 'Quick and clear. Works on most computers, even a slow or busy one.',
  builtin: 'Natural-sounding. Needs a reasonably fast computer.',
};
// WHY a one-line reason when a saved choice cannot run here: hiding a choice without saying why reads as a bug (Kokoro and the basic voice need the computer's speech engine,
// which the phone app does not ship and a browser cannot run).
const NOT_HERE = {
  phoneApp: "The built-in voices need a computer, so they aren't offered on this phone. Choose another voice from the list.",
  browser: "The built-in voices run on the computer, so they aren't offered in this browser. Choose another voice from the list.",
};
// DESIGN-ONLY (card 267, owner feedback 2026-12-21): `?readAloudList=a|b|c` draws one of three alternative voice lists and `?readAloudSpeed=slider|chips` one of two talking-speed controls.
// WHY workbench-gated: the shipped card (no query) is exactly what it was; none of this is reachable in the app. `?readAloudPlaying=<row value>` shows that row mid-sample for the photos.
function designFlags(): { list: ListLayout | null; speed: 'slider' | 'chips' | null; playing: string | null; scroll: number | null } {
  if (!isWorkbenchMode()) return { list: null, speed: null, playing: null, scroll: null };
  const q = new URLSearchParams(location.search);
  const l = q.get('readAloudList'), s = q.get('readAloudSpeed');
  return { list: l === 'a' || l === 'b' || l === 'c' ? l : null, speed: s === 'slider' || s === 'chips' ? s : null, playing: q.get('readAloudPlaying'), scroll: Number(q.get('readAloudListScroll')) || null };
}
const SPEED_CHIPS = [1, 1.5, 2, 2.5, 3];
const speedLabel = (v: number) => `${v}x`;
const PlayMark = () => <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" fill="currentColor" aria-hidden><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;

/** The list's rows are `<engine>:<voice>`; the voice part is the engine's own id ('' = the device's default voice). */
type Engine = 'device' | 'basic' | 'builtin';
const rowValue = (e: Engine, voice: string) => `${e}:${voice}`;
const parseRow = (v: string): { engine: Engine; voice: string } => { const i = v.indexOf(':'); return { engine: v.slice(0, i) as Engine, voice: v.slice(i + 1) }; };
/** The saved fields a row stands for (also what a sample is read with, so what is heard is what choosing it would give). */
function settingsFor(v: string): Partial<ReadAloudSettings> {
  const { engine, voice } = parseRow(v);
  if (engine === 'device') return { mode: 'device', deviceVoice: voice === '' ? null : voice };
  if (engine === 'basic') return { mode: 'basic', basicVoice: voice };
  return { mode: 'builtin', builtinVoice: Number(voice) };
}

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
  const [downloadingEngine, setDownloadingEngine] = useState<'basic' | 'builtin' | null>(null);
  const design = useMemo(designFlags, []);
  const audio = useRef<HTMLAudioElement | null>(null);
  const mounted = useRef(true);
  const store = readAloud();
  const reading = useReadAloud(store);
  // WHY mounted is set true here too: React's dev double-mount runs the cleanup once before the real mount, which left every late answer ignored for good.
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; audio.current?.pause(); if (store.get().key === SAMPLE_KEY) void store.stop(); }; }, [store]);
  // WHY one stop for every way out: the list closing, a row chosen, the tab switching and the cloud sample starting must all end a sample that is playing (owner: playing another interrupts the first).
  const stopSample = () => { audio.current?.pause(); if (store.get().key === SAMPLE_KEY && store.get().phase === 'reading') void store.stop(); };

  const loadStatus = () => window.claude.tts.status().then((s) => { if (mounted.current) setStatus(s); }).catch(() => {});
  const load = () => {
    setError(null);
    // WHY the guard: a page whose bridge lacks the voice calls (an older shim, a test) shows no card instead of crashing Settings.
    if (!window.claude.tts) return;
    // WHY two answers, not one: the device engine can take over a second to list its voices (Linux speech-dispatcher), and the list only needs the
    // saved choice and the backend status. So the card is drawn as soon as those two are in, and the device's voices fill in when they arrive.
    Promise.all([readAloudPrefs.get(), window.claude.tts.status().catch(() => null)])
      .then(([p, s]) => { if (!mounted.current) return; setSettings(p); setStatus(s); })
      .catch(() => { if (mounted.current) setError('The read-aloud voice settings could not be loaded.'); });
    deviceVoiceEngine().status().then((d) => { if (mounted.current) setDevice(d); })
      .catch(() => { if (mounted.current) setDevice({ available: false, reason: 'This device has no voice the app can use.', voices: [] }); });
  };
  useEffect(load, []);

  // WHY null (still asking) counts as not usable: the row waits for the engine's answer instead of saving on a list that has not arrived.
  const deviceUsable = !!device?.available;
  const stateOf = (e: 'builtin' | 'basic'): TtsBuiltinState | null => (e === 'basic' ? status?.basic : status?.builtin) ?? null;
  // WHY optimistic: the choice is painted first and the write follows, as Session naming does; a failed write puts the old choice back.
  const save = (patch: Partial<ReadAloudSettings>) => {
    const before = settings; if (!before) return;
    // WHY refuse here as well as greying the row: a choice must never be saved on a stale or empty voice list (owner: no warning or block when there is no voice to use).
    if (patch.mode === 'device' && !deviceUsable) return;
    if (patch.mode === 'builtin' && stateOf('builtin')?.state === 'unavailable') return;
    if (patch.mode === 'basic' && stateOf('basic')?.state === 'unavailable') return;
    setSettings({ ...before, ...patch });
    readAloudPrefs.set(patch).then((r) => { if (mounted.current) setSettings(r); })
      .catch(() => { if (mounted.current) { setSettings(before); setError('That choice could not be saved.'); } });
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
  const canRunBuiltin = !!status?.builtin, canRunBasic = !!status?.basic;
  const sampleActive = reading.key === SAMPLE_KEY && reading.phase === 'reading';
  const rowAction = (value: string, label: string) => ({
    label: sampleActive && playingRow === value ? 'Stop the sample' : `Play a sample of ${label}`,
    active: sampleActive && playingRow === value,
    onClick: () => playSample(value),
  });
  function playSample(value: string) {
    // Pressing the row that is playing stops it; pressing any other row starts that one (the store stops the first: one reading at a time).
    if (sampleActive && playingRow === value) { void store.stop(); return; }
    audio.current?.pause(); // a cloud sample still playing
    setPlayingRow(value);
    void store.start(SAMPLE_KEY, SAMPLE_TEXT, null, settingsFor(value));
  }
  const rows: Array<SelectOption & { engine: Engine }> = [];
  const addRow = (engine: Engine, v: string, name: string, disabled = false) => {
    const value = rowValue(engine, v);
    rows.push({ engine, value, label: name, disabled, ...(disabled ? {} : { action: rowAction(value, name) }) });
  };
  const deviceRows = () => {
    if (!device) addRow('device', '', `${deviceName} · checking…`, true);
    else if (!device.available) addRow('device', '', `${deviceName} · ${/no voices/i.test(device.reason ?? '') ? 'none installed' : 'not available'}`, true);
    else {
      addRow('device', '', `${deviceName} · Default`);
      for (const v of device.voices) addRow('device', v.id, `${deviceName} · ${v.name} (${v.lang})`);
    }
  };
  const basicRows = () => { for (const v of BASIC_VOICES) addRow('basic', v.id, `YouCoded basic · ${v.label}`, stateOf('basic')?.state === 'unavailable'); };
  const builtinRows = () => { for (const v of BUILTIN_VOICES) addRow('builtin', String(v.id), `Kokoro · ${v.label}`, stateOf('builtin')?.state === 'unavailable'); };
  // WHY the default engine first: the first rows are what most people use, and the list scrolls.
  if (defaultTier === 'basic') { if (canRunBasic) basicRows(); deviceRows(); if (canRunBuiltin) builtinRows(); }
  else { deviceRows(); if (canRunBasic) basicRows(); if (canRunBuiltin) builtinRows(); }

  // ── DESIGN-ONLY lists (see designFlags) ───────────────────────────────────────────────────────────────────────────────────────
  const engineInfo = (e: Engine): EngineInfo => {
    const title = e === 'device' ? deviceName : e === 'basic' ? 'YouCoded basic' : 'Kokoro';
    const voiceCount = rows.filter((r) => r.engine === e).length;
    if (e === 'device') return { engine: e, title, voiceCount, state: !device ? 'checking' : device.available ? 'ready' : 'unavailable' };
    const st = stateOf(e);
    // WHY the store's live answer wins: while a download the person started is running, the status the page asked for earlier still says "needs download".
    if (sampleHere && downloadingEngine === e && reading.phase === 'downloading') return { engine: e, title, voiceCount, state: 'downloading', percent: reading.percent };
    const failed = sampleHere && downloadingEngine === e && reading.phase === 'offer' && !!reading.downloadFailed;
    if (!st || st.state === 'unavailable') return { engine: e, title, voiceCount, state: 'unavailable' };
    if (st.state === 'needs-download') return { engine: e, title, voiceCount, state: 'needs-download', sizeMb: st.sizeMb, failed };
    if (st.state === 'downloading') return { engine: e, title, voiceCount, state: 'downloading', percent: st.percent };
    return { engine: e, title, voiceCount, state: 'ready' };
  };
  const downloadEngine = async (e: 'basic' | 'builtin') => {
    // WHY the same path as the Download strip: asking for a sample of that engine's default voice gets the store's first-time offer, which download() then answers; the sample plays when it is done.
    setDownloadingEngine(e);
    const value = e === 'basic' ? rowValue('basic', BASIC_DEFAULT_VOICE) : rowValue('builtin', String(BUILTIN_DEFAULT_VOICE));
    const cur = store.get();
    if (cur.key === SAMPLE_KEY && cur.phase === 'offer' && cur.offer?.engine === e) await store.download();
    else { if (cur.key === SAMPLE_KEY && cur.phase === 'offer') store.dismissOffer(); setPlayingRow(value); await store.start(SAMPLE_KEY, SAMPLE_TEXT, null, settingsFor(value)); if (store.get().phase === 'offer') await store.download(); }
    void loadStatus();
  };

  const selected: string = tier === 'basic' ? rowValue('basic', settings.basicVoice ?? BASIC_DEFAULT_VOICE)
    : tier === 'builtin' ? rowValue('builtin', String(settings.builtinVoice ?? BUILTIN_DEFAULT_VOICE))
    : rowValue('device', device?.voices.some((v) => v.id === settings.deviceVoice) ? settings.deviceVoice! : '');
  // WHY the saved voice is kept in the list even when it cannot run here: the trigger must still say what is saved, with its reason below, not a blank.
  if (tier !== 'cloud' && !rows.some((r) => r.value === selected)) {
    const { engine, voice: v } = parseRow(selected);
    const name = engine === 'builtin' ? `Kokoro · ${BUILTIN_VOICES.find((x) => String(x.id) === v)?.label ?? ''}` : engine === 'basic' ? `YouCoded basic · ${BASIC_VOICES.find((x) => x.id === v)?.label ?? ''}` : `${deviceName} · Default`;
    rows.push({ engine, value: selected, label: name, disabled: true });
  }
  const selectedEngine: Engine = tier === 'basic' ? 'basic' : tier === 'builtin' ? 'builtin' : 'device';
  const selectedState: TtsBuiltinState | null = selectedEngine === 'device' ? null : stateOf(selectedEngine);

  // ── The one line under the list ────────────────────────────────────────────────────────────────────────────────
  const sampleHere = reading.key === SAMPLE_KEY;
  const sampleFailed = sampleHere && reading.phase === 'failed' ? reading.error : null;
  const downloadMb = (e: 'builtin' | 'basic') => (stateOf(e)?.state === 'needs-download' ? (stateOf(e) as { sizeMb: number }).sizeMb : e === 'basic' ? BASIC_VOICE_DOWNLOAD_MB : READ_ALOUD_VOICE_DOWNLOAD_MB);
  // WHY the sample starts the download (not the pick): choosing a voice must never begin a 100 MB download by surprise. The one-line strip says the size and has a Download
  // button; pressing it asks the store for a sample of the picked voice, which answers with the same first-time offer a real reading would, then downloads and plays it.
  const pendingOffer = sampleHere && reading.phase === 'offer' ? reading.offer : null;
  const downloadSelected = async () => {
    const cur = store.get();
    // WHY the engine check: a sample offer for ANOTHER voice may be waiting (its row's play was pressed); Download here must fetch the voice this line names, never that one.
    const wanted = selectedEngine === 'basic' ? 'basic' : 'builtin';
    if (cur.key === SAMPLE_KEY && cur.phase === 'offer' && cur.offer?.engine === wanted) await store.download();
    else {
      if (cur.key === SAMPLE_KEY && cur.phase === 'offer') store.dismissOffer();
      setPlayingRow(selected); await store.start(SAMPLE_KEY, SAMPLE_TEXT, null, settingsFor(selected)); if (store.get().phase === 'offer') await store.download(); }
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
        <p className="text-2xs text-fg-muted min-w-0">{pendingOffer.engine === 'basic' ? 'The YouCoded basic voice' : 'Kokoro'} is not downloaded yet (about {pendingOffer.sizeMb} MB).</p>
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
        <p className="text-2xs text-fg-muted min-w-0">Not downloaded yet (about {downloadMb(selectedEngine as 'builtin' | 'basic')} MB).</p>
        <Button variant="primary" size="sm" className="shrink-0" onClick={() => { void downloadSelected(); }}>Download</Button>
      </div>
    );
  } else {
    line = <p className="text-2xs text-fg-muted">{ABOUT[selectedEngine]}</p>;
  }

  // ── Tabs ───────────────────────────────────────────────────────────────────────────────────────────────────────
  const tab: 'builtin' | 'cloud' = tier === 'cloud' ? 'cloud' : 'builtin';
  // WHY the first usable voice when coming back from Cloud: only one choice is saved, so "Built-in voices" must land on a voice that works, the device's default engine first.
  const backToBuiltin = () => {
    const usable = (t: 'basic' | 'device' | 'builtin') => t === 'device' ? deviceUsable : t === 'basic' ? !!stateOf('basic') && stateOf('basic')!.state !== 'unavailable' : !!stateOf('builtin') && stateOf('builtin')!.state !== 'unavailable';
    const pick = ([defaultTier, 'basic', 'device', 'builtin'] as const).find(usable);
    if (pick) save({ mode: pick });
  };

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
            {design.list ? (
              <ReadAloudVoiceList layout={design.list} initialScroll={design.scroll} aria-label="Read-aloud voice" value={selected} valueLabel={rows.find((r) => r.value === selected)?.label ?? ''}
                items={rows.map((r): VoiceItem => ({ value: r.value, engine: r.engine, fullLabel: r.label, name: r.label.includes(' · ') ? r.label.slice(r.label.indexOf(' · ') + 3) : r.label, disabled: r.disabled }))}
                engines={(['basic', 'device', 'builtin'] as const).filter((e) => rows.some((r) => r.engine === e)).sort((x, y) => rows.findIndex((r) => r.engine === x) - rows.findIndex((r) => r.engine === y)).map(engineInfo)}
                playingValue={design.playing ?? (sampleActive ? playingRow : null)}
                onChange={(v) => { stopSample(); if (store.get().key === SAMPLE_KEY && store.get().phase === 'offer') store.dismissOffer(); save(settingsFor(v)); }}
                onPlay={playSample} onDownload={(e) => { if (e !== 'device') void downloadEngine(e); }} onOpenChange={(o) => { if (!o) stopSample(); }} />
            ) : (
            <Select size="sm" aria-label="Read-aloud voice" value={selected} options={rows.map(({ engine: _e, ...o }) => o)}
              onChange={(v) => { stopSample(); if (store.get().key === SAMPLE_KEY && store.get().phase === 'offer') store.dismissOffer(); save(settingsFor(v)); }} onOpenChange={(o) => { if (!o) stopSample(); }} />
            )}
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

        {/* DESIGN-ONLY talking speed (card 267): outside the tabs because it applies to every voice, built-in and cloud. Saved through the existing `speed` pref (0.5 to 3). */}
        {design.speed && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs font-medium text-fg">Talking speed</p>
              {design.speed === 'slider' && <span className="text-xs text-fg-2 tabular-nums">{speedLabel(settings.speed)}</span>}
            </div>
            {design.speed === 'slider' ? (
              <div className="flex items-center gap-2 text-2xs text-fg-muted tabular-nums">
                <span>0.5x</span>
                <Slider aria-label="Talking speed" aria-valuetext={speedLabel(settings.speed)} min={0.5} max={3} step={0.25} value={clampSpeed(settings.speed)} onChange={(v) => save({ speed: v })} />
                <span>3x</span>
              </div>
            ) : (
              <SegmentedTabs aria-label="Talking speed" variant="nested" value={String(settings.speed)} tabs={SPEED_CHIPS.map((v) => ({ id: String(v), label: speedLabel(v) }))} onChange={(v) => save({ speed: Number(v) })} />
            )}
          </div>
        )}
      </div>
    </section>
  );
}
