// The Read-aloud voice card (card 267 task 9), beside Session naming in Assistant settings. Built from the approved picture
// (pictures/design5-media-voice-setting-card.png): the same strip of choices and grey line as Session naming, the Service and Voice pickers below
// only when Cloud is chosen. Rebuilt 2026-12-13 as THREE tiers the person picks on each device (owner: "offer tiers"): This device's own voice (whatever
// its quality), the Built-in voice (Kokoro, on a computer), and a Cloud voice (Google, OpenAI, OpenRouter; paid).
import React, { useEffect, useRef, useState } from 'react';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, ErrorState, RadioGroup, SegmentedTabs, Select, SettingRow } from '../ui';
import { BUILTIN_VOICES, BUILTIN_DEFAULT_VOICE, READ_ALOUD_VOICE_DOWNLOAD_MB, type DeviceVoiceStatus, type ReadAloudSettings, type ReadAloudTier, type TtsStatus } from '../../../shared/tts-types';
import { getCapabilities } from '../../platform';
import { readAloudPrefs } from '../read-aloud/prefs';
import { effectiveTier, useReadAloud } from '../read-aloud/store';
import { deviceVoiceEngine, readAloud } from '../read-aloud/instance';

const SAMPLE_TEXT = 'Hello, this is how I sound.'; // my wording: the approved picture has the button, not the sentence it plays
const SAMPLE_KEY = 'read-aloud-sample';
const MODE_TEXT = {
  device: 'Uses the voice that came with this device, however it sounds. Free, and nothing is sent anywhere.',
  builtin: 'A natural-sounding voice that runs on this computer. Free, and nothing is sent anywhere.',
  cloud: 'Uses a more natural voice from a service you have connected. It costs a little each time.',
  // A phone or tablet browser has no cloud settings of its own: it reads with the computer's.
  cloudBorrowed: 'Uses the cloud voice set up on your computer. It costs a little each time.',
};
// WHY a one-line reason when the Built-in tier is missing: hiding a choice without saying why reads as a bug (Kokoro needs the computer's speech engine, which the phone app
// does not ship and a browser cannot run).
const NO_BUILTIN = {
  phoneApp: "The built-in voice needs a computer, so it isn't offered on this phone.",
  browser: "The built-in voice runs on the computer, so it isn't offered in this browser.",
};
const PlayMark = () => <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" fill="currentColor" aria-hidden><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;

// DESIGN-ONLY (card 267, owner's two-tab proposal): `?readAloudLayout=a|b|c` draws one of three alternative Built-in voices layouts; `?readAloudOs=linux|windows|mac`
// picks the platform story. Not user-visible; removed once the owner picks one. Engine choice and the basic voice are local state: nothing is saved.
const designParams = () => {
  if (typeof location === 'undefined') return null;
  const q = new URLSearchParams(location.search);
  const layout = q.get('readAloudLayout');
  if (layout !== 'a' && layout !== 'b' && layout !== 'c') return null;
  const os = q.get('readAloudOs') === 'windows' ? 'windows' : q.get('readAloudOs') === 'mac' ? 'mac' : 'linux';
  return { layout, os } as const;
};
type DesignEngine = 'device' | 'basic' | 'kokoro';
const DEVICE_NAME = { linux: 'System voices', windows: 'Windows voices', mac: 'Apple voices' } as const;
const BASIC_VOICES = [{ value: 'a', label: 'Clear voice' }, { value: 'b', label: 'Deep voice' }, { value: 'c', label: 'Soft voice' }];

export default function ReadAloudVoice() {
  const design = designParams();
  const [engine, setEngine] = useState<DesignEngine>(design?.os === 'linux' ? 'basic' : 'device');
  const [basicVoice, setBasicVoice] = useState('a');
  const [localTab, setLocalTab] = useState<'builtin' | 'cloud'>('builtin');
  const [settings, setSettings] = useState<ReadAloudSettings | null>(null);
  const [status, setStatus] = useState<TtsStatus | null>(null);
  const [device, setDevice] = useState<DeviceVoiceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sampling, setSampling] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  // Remove voice: asked in place first, as the app's other small confirms are (nothing is deleted until Remove).
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const mounted = useRef(true);
  const store = readAloud();
  const reading = useReadAloud(store);
  useEffect(() => () => { mounted.current = false; audio.current?.pause(); if (store.get().key === SAMPLE_KEY) void store.stop(); }, [store]);

  const load = () => {
    setError(null);
    // WHY the guard: a page whose bridge lacks the voice calls (an older shim, a test) shows no card instead of crashing Settings.
    if (!window.claude.tts) return;
    // WHY two answers, not one: the device engine can take over a second to list its voices (Linux speech-dispatcher), and the tabs only need the
    // saved choice and the backend status. So the card is drawn as soon as those two are in, and the device's voices fill in when they arrive.
    Promise.all([readAloudPrefs.get(), window.claude.tts.status().catch(() => null)])
      .then(([p, s]) => { if (!mounted.current) return; setSettings(p); setStatus(s); })
      .catch(() => { if (mounted.current) setError('The read-aloud voice settings could not be loaded.'); });
    deviceVoiceEngine().status().then((d) => { if (mounted.current) setDevice(d); })
      .catch(() => { if (mounted.current) setDevice({ available: false, reason: 'This device has no voice the app can use.', voices: [] }); });
  };
  useEffect(load, []);

  // WHY null (still asking) counts as not usable: the tab waits for the engine's answer instead of saving on a list that has not arrived.
  const deviceUsable = !!device?.available;
  // WHY optimistic: the choice is painted first and the write follows, as Session naming does; a failed write puts the old choice back.
  const save = (patch: Partial<ReadAloudSettings>) => {
    const before = settings; if (!before) return;
    // WHY refuse here as well as greying the tab: a choice must never be saved on a stale or empty voice list (owner: no warning or block when there is no voice to use).
    if (patch.mode === 'device' && !deviceUsable) return;
    if (patch.mode === 'builtin' && status?.builtin?.state === 'unavailable') return;
    setSettings({ ...before, ...patch });
    readAloudPrefs.set(patch).then((r) => { if (mounted.current) setSettings(r); })
      .catch(() => { if (mounted.current) { setSettings(before); setError('That choice could not be saved.'); } });
  };

  if (error && !settings) return <section className={`${CARD_LEVEL_1} px-3 py-2.5`} aria-label="Read-aloud voice"><ErrorState message={error} onRetry={load} /></section>;
  if (!settings) return null;

  const owner = !!getCapabilities().mediaOwner;
  const builtinPossible = !!status?.builtin;
  const tier: ReadAloudTier = effectiveTier(settings.mode, builtinPossible);
  const makers = (status?.makers ?? []).filter((m) => m.hasAccount);
  const maker = makers.find((m) => m.id === settings.makerId) ?? makers.find((m) => m.id === 'gemini-voice') ?? makers[0] ?? null;
  const voice = maker ? (maker.voices.includes(settings.voice ?? '') ? settings.voice! : maker.defaultVoice) : null;
  const builtinReason = status?.builtin?.state === 'unavailable' ? status.builtin.reason : null;
  const deviceReason = device && !device.available ? (device.reason ?? 'This device has no voice the app can use.') : null;
  // WHY greyed, not hidden: the tab tells people the voice exists; the app's own disabled-tab style (SegmentedTabs) marks one that cannot be chosen, and its reason is on the card.
  const tabs: Array<{ id: string; label: string; disabled?: boolean; title?: string }> = [
    // WHY the active tab is never disabled: a greyed active tab leaves the whole row out of the keyboard's reach (and a saved choice that no longer works must still be shown as the
    // one in use, with its reason below). Choosing it again changes nothing: `save` refuses it.
    { id: 'device', label: 'This device', disabled: !deviceUsable && tier !== 'device', title: deviceReason ?? (device ? undefined : 'Checking this device…') },
    ...(builtinPossible ? [{ id: 'builtin', label: 'Built-in', disabled: !!builtinReason && tier !== 'builtin', title: builtinReason ?? undefined }] : []),
    { id: 'cloud', label: 'Cloud' },
  ];
  const noBuiltinHere = tier === 'builtin' && !!status && !builtinPossible; // a saved Built-in on a device that cannot run it
  const modeText = noBuiltinHere ? null : tier === 'cloud' ? (owner ? MODE_TEXT.cloud : MODE_TEXT.cloudBorrowed) : MODE_TEXT[tier];
  const sampleActive = reading.key === SAMPLE_KEY && reading.phase === 'reading';
  const sampleFailed = reading.key === SAMPLE_KEY && reading.phase === 'failed' ? reading.error : null;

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

  // WHY the device and built-in samples go through the store: it is the same path a real reading takes (prime, voice choice, the engine), so what is heard is what a reading will sound like.
  const playLocalSample = () => { if (sampleActive) void store.stop(); else void store.start(SAMPLE_KEY, SAMPLE_TEXT); };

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

  const SampleButton = ({ label = 'Play a sample', onClick, busy }: { label?: string; onClick: () => void; busy?: boolean }) => (
    <Button variant="secondary" size="sm" className="shrink-0" onClick={onClick} disabled={busy}>{sampleActive && label === 'Play a sample' ? 'Stop' : <><PlayMark /> {label}</>}</Button>
  );

  if (design) {
    const os = design.os;
    const deviceOk = os !== 'linux' && deviceUsable;
    const kokoroReady = status?.builtin?.state !== 'needs-download';
    const kokoroSize = READ_ALOUD_VOICE_DOWNLOAD_MB;
    const engines: Array<{ id: DesignEngine; name: string; tradeoff: string; disabled?: boolean; reason?: string }> = [
      { id: 'device', name: DEVICE_NAME[os], tradeoff: deviceOk ? 'Free · built into this device' : 'No voices installed.', disabled: !deviceOk },
      { id: 'basic', name: 'YouCoded basic voice', tradeoff: 'Fast · robotic · works on any computer' },
      { id: 'kokoro', name: 'Natural voice', tradeoff: 'Natural · needs a faster computer' },
    ];
    const cur = engines.find((e) => e.id === engine)!;
    const InstalledLine = ({ text, size, onRemove }: { text: string; size?: string; onRemove?: () => void }) => (
      <div className="flex items-center justify-between gap-3">
        <p className="text-2xs text-fg-muted min-w-0">{text}{size ? ` (${size})` : ''}</p>
        {onRemove && <Button variant="secondary" size="sm" className="shrink-0" onClick={onRemove}>Remove voice</Button>}
      </div>
    );
    const details = (e: DesignEngine) => e === 'device' ? (
      <div className="space-y-2">
        <div className="space-y-1">
          <p className="text-xs font-medium text-fg">Voice</p>
          <Select size="sm" aria-label="Device voice" value={settings.deviceVoice ?? ''} options={[{ value: '', label: 'Device default' }, ...(device?.voices ?? []).map((v) => ({ value: v.id, label: `${v.name} (${v.lang})` }))]} onChange={() => {}} />
        </div>
        <div className="flex justify-end"><SampleButton onClick={() => {}} /></div>
      </div>
    ) : e === 'basic' ? (
      <div className="space-y-2">
        <div className="space-y-1">
          <p className="text-xs font-medium text-fg">Voice</p>
          <Select size="sm" aria-label="Basic voice" value={basicVoice} options={BASIC_VOICES} onChange={setBasicVoice} />
        </div>
        <div className="flex justify-end"><SampleButton onClick={() => {}} /></div>
        <InstalledLine text="The voice is on this computer." size="4 MB" onRemove={() => {}} />
      </div>
    ) : (
      <div className="space-y-2">
        <div className="space-y-1">
          <p className="text-xs font-medium text-fg">Voice</p>
          <Select size="sm" aria-label="Natural voice speaker" value={String(settings.builtinVoice ?? BUILTIN_DEFAULT_VOICE)} options={BUILTIN_VOICES.map((v) => ({ value: String(v.id), label: v.label }))} onChange={() => {}} />
        </div>
        {kokoroReady ? (
          <>
            <div className="flex justify-end"><SampleButton onClick={() => {}} /></div>
            <InstalledLine text="The voice is on this computer." size={`${kokoroSize} MB`} onRemove={() => {}} />
          </>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <p className="text-2xs text-fg-muted min-w-0">Not on this computer yet.</p>
            <Button variant="primary" size="sm" className="shrink-0" onClick={() => {}}>Download ({kokoroSize} MB)</Button>
          </div>
        )}
      </div>
    );
    const pick = (id: DesignEngine) => { const e = engines.find((x) => x.id === id)!; if (!e.disabled) setEngine(id); };
    const ids = engines.filter((e) => !e.disabled).map((e) => e.id);
    const builtinTabs = (
      design.layout === 'a' ? (
        // A: one row per engine in the app's radio-row list (Claude Code preferences' permission list); the picked row opens its details beneath it.
        <RadioGroup options={ids} value={engine} onChange={(v) => pick(v as DesignEngine)} aria-label="Voice engine" className="space-y-1.5">
          {engines.map((e) => (
            <div key={e.id} className="space-y-2">
              <SettingRow variant="item" title={e.name} description={e.tradeoff} selected={engine === e.id} disabled={e.disabled} onSelect={() => pick(e.id)} radioTabIndex={engine === e.id ? 0 : -1} />
              {engine === e.id && <div className="pl-1 pr-1 pb-1">{details(e.id)}</div>}
            </div>
          ))}
        </RadioGroup>
      ) : design.layout === 'b' ? (
        // B: three small option tiles (name + one-line trade-off); the picked tile's details sit in a panel below.
        <div className="space-y-2">
          <RadioGroup options={ids} value={engine} onChange={(v) => pick(v as DesignEngine)} aria-label="Voice engine" className="grid grid-cols-1 min-[520px]:grid-cols-3 gap-1.5">
            {engines.map((e) => (
              <button key={e.id} type="button" role="radio" aria-checked={engine === e.id} disabled={e.disabled} tabIndex={engine === e.id ? 0 : -1} onClick={() => pick(e.id)}
                className={`text-left rounded-control px-2.5 py-2 border transition-colors ${engine === e.id ? 'bg-inset border-accent' : 'bg-inset/50 border-edge-dim hover:bg-inset'} ${e.disabled ? 'opacity-50 cursor-not-allowed' : ''}`}>
                <span className="block text-xs font-medium text-fg">{e.name}</span>
                <span className="block text-3xs text-fg-muted mt-0.5">{e.tradeoff}</span>
              </button>
            ))}
          </RadioGroup>
          <div className={`${CARD_LEVEL_2} px-2.5 py-2`}>{details(engine)}</div>
        </div>
      ) : (
        // C: one dropdown picks the engine; its trade-off line and details follow.
        <div className="space-y-2">
          <div className="space-y-1">
            <p className="text-xs font-medium text-fg">Voice engine</p>
            <Select size="sm" aria-label="Voice engine" value={engine} options={engines.map((e) => ({ value: e.id, label: e.disabled ? `${e.name} (not available)` : e.name, disabled: e.disabled }))} onChange={(v) => pick(v as DesignEngine)} />
          </div>
          <p className="text-2xs text-fg-muted">{cur.tradeoff}</p>
          {details(engine)}
          {!deviceOk && <p className="text-2xs text-fg-muted">{DEVICE_NAME[os]}: no voices installed on this computer.</p>}
        </div>
      )
    );
    return (
      <section className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2`} aria-label="Read-aloud voice">
        <h3 className="text-xs font-medium text-fg">Read-aloud voice</h3>
        <div className="space-y-3">
          <SegmentedTabs aria-label="Read-aloud voice" variant="nested" value={localTab} tabs={[{ id: 'builtin', label: 'Built-in voices' }, { id: 'cloud', label: 'Cloud voices' }]} onChange={(m) => setLocalTab(m as 'builtin' | 'cloud')} />
          {localTab === 'builtin' ? builtinTabs : (
            <div className="space-y-2">
              <p className="text-xs text-fg-2 leading-relaxed">{MODE_TEXT.cloud}</p>
              {owner && maker && voice ? (
                <>
                  <div className="space-y-1"><p className="text-xs font-medium text-fg">Service</p><Select size="sm" options={makers.map((m) => ({ value: m.id, label: m.service }))} value={maker.id} onChange={() => {}} aria-label="Service that reads aloud" /></div>
                  <div className="space-y-1"><p className="text-xs font-medium text-fg">Voice</p><Select size="sm" options={maker.voices.map((v) => ({ value: v, label: v }))} value={voice} onChange={() => {}} aria-label="Voice" /></div>
                </>
              ) : null}
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2`} aria-label="Read-aloud voice">
      <h3 className="text-xs font-medium text-fg">Read-aloud voice</h3>
      <div className="space-y-3">
        <SegmentedTabs aria-label="Read-aloud voice" variant="nested" value={tier} tabs={tabs} onChange={(m) => save({ mode: m as ReadAloudTier })} />
        {modeText && <p className="text-xs text-fg-2 leading-relaxed">{modeText}</p>}
        {status && !builtinPossible && <p className="text-2xs text-fg-muted">{owner ? NO_BUILTIN.phoneApp : NO_BUILTIN.browser}{noBuiltinHere ? ' Choose another voice above.' : ''}</p>}
        {/* WHY shown when the greyed tab is not the active one: the active tier's own block below already says it. */}
        {tier !== 'device' && deviceReason && <p className="text-2xs text-fg-muted">{deviceReason}</p>}
        {tier !== 'builtin' && builtinReason && <p className="text-2xs text-fg-muted">{builtinReason}</p>}
        {error && <ErrorState message={error} onRetry={load} />}

        {tier === 'device' && (!device ? <p className="text-2xs text-fg-muted">Checking this device…</p> : device.available ? (
          <div className="space-y-2">
            {device.voices.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs font-medium text-fg">Voice</p>
                <Select size="sm" aria-label="Device voice" value={device.voices.some((v) => v.id === settings.deviceVoice) ? settings.deviceVoice! : ''}
                  options={[{ value: '', label: 'Device default' }, ...device.voices.map((v) => ({ value: v.id, label: `${v.name} (${v.lang})` }))]}
                  onChange={(v) => save({ deviceVoice: v === '' ? null : v })} />
              </div>
            )}
            <div className="flex justify-end"><SampleButton onClick={playLocalSample} /></div>
            {sampleFailed && <p className="text-2xs text-fg-muted">{sampleFailed}</p>}
          </div>
        ) : (
          <p className="text-2xs text-fg-muted">{device.reason ?? 'This device has no voice the app can use.'}</p>
        ))}

        {tier === 'builtin' && builtinPossible && (
          <div className="space-y-2">
            <div className="space-y-1">
              <p className="text-xs font-medium text-fg">Voice</p>
              <Select size="sm" aria-label="Built-in voice speaker" value={String(settings.builtinVoice ?? BUILTIN_DEFAULT_VOICE)}
                options={BUILTIN_VOICES.map((v) => ({ value: String(v.id), label: v.label }))} onChange={(v) => save({ builtinVoice: Number(v) })} />
            </div>
            {status?.builtin?.state === 'ready' && <div className="flex justify-end"><SampleButton onClick={playLocalSample} /></div>}
            {sampleFailed && <p className="text-2xs text-fg-muted">{sampleFailed}</p>}
            {/* The voice lives on this computer until it is removed here (design: "kept until you remove it in Settings"). */}
            {status?.builtin?.state === 'ready' && (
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
            {status?.builtin?.state === 'needs-download' && (
              <p className="text-2xs text-fg-muted">The voice is not on this computer. It downloads the first time you use Read aloud (about {READ_ALOUD_VOICE_DOWNLOAD_MB} MB).</p>
            )}
            {status?.builtin?.state === 'unavailable' && <p className="text-2xs text-fg-muted">{status.builtin.reason}</p>}
          </div>
        )}
        {removeError && <p className="text-2xs text-fg-muted">{removeError}</p>}

        {tier === 'cloud' && (owner && maker && voice ? (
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
        ) : !owner && status?.cloud.ready ? (
          <p className="text-2xs text-fg-muted">Charged to your {status.cloud.service} account.</p>
        ) : (
          <p className="text-2xs text-fg-muted">No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.</p>
        ))}
      </div>
    </section>
  );
}
