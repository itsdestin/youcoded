import { useEffect, useMemo, useRef, useState } from 'react';
import { AnchorTip, Button, Callout, CARD_LEVEL_1, Dialog, FieldError, SettingRow, Slider, TextInput, Toggle } from './ui';
import {
  CONTEXT_CHOICES, DEFAULT_MODEL_FIELDS, DRAFT_AHEAD_LIMITS, REPLY_LIMITS,
  type ModelSettings, type ModelSettingsFacts, type ReplySettings, type SpeedTestResult, type StoredModelSettings,
} from '../../shared/model-manager-types';
import type { EngineSettingsFacts } from '../../shared/engine-types';
import { plainMessage } from '../utils/ipc-error';
import { isRemoteMode } from '../platform';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { formatGb } from '../../shared/format-bytes';
import {
  ApplyClearance, Choice, ResetIcon, contextWords, Group, NumberField, ResetAllRow, TunedRow,
  useWaitingChanges, WaitingChangesPrompt,
} from './local-settings/parts';
import { applyLine } from './local-settings/ApplyLine';

// How often an open dialog re-asks main. Settable so tests need not wait.
const POLL = { ms: 2000 };
export function setModelSettingsPollMs(ms: number): number {
  const previous = POLL.ms;
  POLL.ms = ms;
  return previous;
}

const FIELDS = Object.keys(DEFAULT_MODEL_FIELDS) as (keyof ModelSettings)[];
const REPLY_KEYS = ['topK', 'topP', 'minP', 'repeatPenalty'] as const;
type ReplyKey = (typeof REPLY_KEYS)[number];

const REPLY_ROWS: Record<ReplyKey, { title: string; step: number; description: string; tip: string }> = {
  topK: {
    title: 'Top-k', step: 1, description: 'How many candidate words are considered each step.',
    tip: 'Only the K likeliest next words are considered. Lower keeps replies on the rails; higher allows rarer words. 0 turns the limit off.',
  },
  topP: {
    title: 'Top-p', step: 0.05, description: 'Share of likely words kept each step.',
    tip: 'Considers the likeliest words until their combined chance reaches this share. Lower is more focused. 1 turns it off.',
  },
  minP: {
    title: 'Min-p', step: 0.01, description: 'Drops words far less likely than the best one.',
    tip: 'Drops words that are far less likely than the best one. Higher removes more odd choices. 0 turns it off.',
  },
  repeatPenalty: {
    title: 'Repeat penalty', step: 0.05, description: 'Discourages repeating. 1 is off.',
    tip: 'Discourages the model from repeating itself. 1 is off; much above 1.2 makes replies avoid words they need.',
  },
};

const FIELD_WORDS: Record<keyof ModelSettings, string> = {
  contextLength: 'Context length', keepLoaded: 'Keep loaded', gpuLayers: 'Layers on graphics chip', extraFlags: 'Extra engine settings',
  draftAhead: 'How far to guess ahead', expertsOnCpu: 'Keep expert layers on the processor', temperature: 'Temperature',
  topK: 'Top-k', topP: 'Top-p', minP: 'Min-p', repeatPenalty: 'Repeat penalty',
};

function valueWords(key: keyof ModelSettings, value: unknown, layerCount: number | null): string {
  if (key === 'contextLength') return value == null ? 'the setting for every model' : contextWords(value as number);
  if (key === 'gpuLayers') return value === 'auto' ? 'Auto' : value === 0 ? 'None' : (value as number) >= 999 ? (layerCount ? `All ${layerCount}` : 'All') : String(value);
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (key === 'extraFlags') return value ? `"${String(value)}"` : 'nothing';
  return value == null ? 'the default' : String(value);
}

/** The sentence naming what the last save changed, for the box shown when the model then stops loading. */
function lastChangeWords(st: StoredModelSettings, layerCount: number | null): string | null {
  const before = st.lastChange?.before;
  if (!before) return null;
  const parts = (Object.keys(before) as (keyof ModelSettings)[])
    .filter((k) => FIELDS.includes(k))
    .map((k) => `${FIELD_WORDS[k]} from ${valueWords(k, before[k], layerCount)} to ${valueWords(k, st[k], layerCount)}`);
  return parts.length > 0 ? `You changed ${parts.join(', and ')}.` : null;
}

/** Auto, None, four evenly spaced steps, All; plus a stored value that is none of those. */
function layerChoices(layerCount: number | null, stored: number | 'auto'): { value: string; label: string }[] {
  const out = [{ value: 'auto', label: 'Auto' }, { value: '0', label: 'None' }];
  const steps = layerCount && layerCount > 4
    ? [0.25, 0.5, 0.75].map((f) => Math.round(layerCount * f))
    : [8, 16, 24, 32, 48, 64];
  for (const n of new Set(steps)) out.push({ value: String(n), label: String(n) });
  out.push({ value: '999', label: layerCount ? `All ${layerCount}` : 'All' });
  if (stored !== 'auto' && !out.some((o) => o.value === String(stored))) out.splice(2, 0, { value: String(stored), label: String(stored) });
  return out;
}

/** What a reply box's text means: empty is "the model's own value". */
function readReply(k: ReplyKey, text: string): number | null | 'invalid' {
  const t = text.trim();
  if (t === '') return null;
  const limit = REPLY_LIMITS[k];
  const n = Number(t);
  if (!/^\d*\.?\d+$/.test(t) || n < limit.min || n > limit.max || (limit.whole && !Number.isInteger(n))) return 'invalid';
  return n;
}

function rate(n: number | null): string { return n == null ? '—' : `${Math.round(n)} tokens`; }

/** `stale`: a setting was saved since `latest`, so it is the "before" figure and there is no "now" yet. */
function SpeedTable({ latest, previous, stale }: { latest: SpeedTestResult; previous?: SpeedTestResult; stale: boolean }) {
  // Memory is only measurable for a model running on the processor; with no reading the column is left out.
  const memory = latest.memoryBytes != null || previous?.memoryBytes != null;
  const before = useNarrowViewport() ? 'Before' : 'Before your last change';
  const line = (label: string, r: SpeedTestResult, tone: string) => (
    <tr className={tone}>
      <th scope="row" className="pr-4 text-left font-normal whitespace-nowrap">{label}</th>
      <td className="pr-4 whitespace-nowrap">{rate(r.readPerSecond)}</td>
      <td className="pr-4 whitespace-nowrap">{rate(r.writePerSecond)}</td>
      {memory && <td>{r.memoryBytes == null ? '—' : formatGb(r.memoryBytes)}</td>}
    </tr>
  );
  return (
    <table className="text-2xs tabular-nums" data-testid="speed-test-result">
      <thead>
        <tr className="text-fg-muted text-left">
          <td />
          <th scope="col" className="pr-4 font-normal whitespace-nowrap">Reads a second</th>
          <th scope="col" className="pr-4 font-normal whitespace-nowrap">Writes a second</th>
          {memory && <th scope="col" className="font-normal">Memory</th>}
        </tr>
      </thead>
      <tbody>
        {stale
          ? line(before, latest, 'text-fg-muted')
          : <>{line('Now', latest, 'text-fg')}{previous && line(before, previous, 'text-fg-muted')}</>}
      </tbody>
    </table>
  );
}

type ModelsApi = {
  settings: (id: string) => Promise<StoredModelSettings | null>;
  setSettings: (id: string, patch: Partial<ModelSettings>) => Promise<StoredModelSettings | null>;
  settingsFacts?: (id: string) => Promise<ModelSettingsFacts | null>;
  undoLastChange?: (id: string) => Promise<StoredModelSettings | null>;
  speedTest?: (id: string) => Promise<StoredModelSettings | null>;
};

/** One model's engine settings. Changes wait for Apply; nothing is saved until the engine has accepted it. */
export function ModelSettingsDialog({ open, modelId, name, onClose }: { open: boolean; modelId: string; name: string; onClose: () => void }) {
  const api = window.claude.models as unknown as ModelsApi;
  // Also carries why the model last failed to load and whether a save is pending.
  const [settings, setSettings] = useState<StoredModelSettings | null>(null);
  const [facts, setFacts] = useState<ModelSettingsFacts | null>(null);
  const [engineFacts, setEngineFacts] = useState<EngineSettingsFacts | null>(null);
  const [everyModelContext, setEveryModelContext] = useState<number | null>(null);
  const [guessAheadOff, setGuessAheadOff] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'apply' | 'undo' | 'test' | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  // Number boxes keep their text: "0." must survive the next keystroke.
  const [texts, setTexts] = useState<Partial<Record<ReplyKey, string>>>({});
  const [flagsText, setFlagsText] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const writing = useRef(false);
  // Reads are numbered: an answer older than the newest one drawn, or asked before a save, is dropped.
  const asked = useRef(0);
  const drawn = useRef(0);

  const saved: ModelSettings | null = useMemo(() => {
    if (!settings) return null;
    const out = {} as Record<keyof ModelSettings, unknown>;
    for (const k of FIELDS) out[k] = settings[k];
    return out as unknown as ModelSettings;
  }, [settings]);
  const { current, patch, count, set, discard } = useWaitingChanges<ModelSettings>(saved);

  useEffect(() => {
    let alive = true;
    if (typeof api.settings !== 'function') { setReadError('This version cannot read per-model settings.'); return; }
    let first = true;
    const read = () => {
      if (writing.current) return;
      const n = ++asked.current;
      api.settings(modelId)
        .then((st) => {
          if (!alive || writing.current || n < drawn.current) return;
          drawn.current = n;
          // Over remote the host may have no engine yet.
          if (!st) { setReadError('This model\u2019s settings are not available yet. Try again in a moment.'); return; }
          first = false;
          setReadError(null);
          setSettings(st);
        })
        .catch((e) => { if (alive && first) setReadError(plainMessage(e, 'Could not read this model\u2019s settings.')); });
    };
    read();
    // Polled: there is no push.
    const timer = setInterval(read, POLL.ms);
    void api.settingsFacts?.(modelId).then((f) => { if (alive) setFacts(f); }).catch(() => { /* benign: the controls fall back to limits that fit any model */ });
    const engine = (window.claude.engine ?? {}) as unknown as { settingsFacts?: () => Promise<EngineSettingsFacts | null>; status?: () => Promise<{ contextSize?: number; speed?: { speculative?: boolean } } | null> };
    void engine.settingsFacts?.().then((f) => { if (alive) setEngineFacts(f); }).catch(() => { /* benign: the header then names no computer */ });
    void engine.status?.().then((s) => {
      if (!alive) return;
      if (typeof s?.contextSize === 'number') setEveryModelContext(s.contextSize);
      setGuessAheadOff(s?.speed?.speculative === false);
    }).catch(() => { /* benign: the row then names no value */ });
    return () => { alive = false; clearInterval(timer); };
  }, [modelId]); // eslint-disable-line react-hooks/exhaustive-deps

  const clearDrafts = () => { discard(); setTexts({}); setFlagsText(null); setApplyError(null); };
  const badNumber = REPLY_KEYS.some((k) => texts[k] !== undefined && readReply(k, texts[k]!) === 'invalid');

  const write = async (kind: 'apply' | 'undo', call: () => Promise<StoredModelSettings | null>): Promise<boolean> => {
    setApplyError(null);
    setBusy(kind);
    writing.current = true;
    try {
      const next = await call();
      if (!next) throw new Error('That did not save \u2014 the engine is not ready yet. Try again in a moment.');
      drawn.current = asked.current + 1;
      setSettings(next);
      clearDrafts();
      return true;
    } catch (e) {
      setApplyError(plainMessage(e, 'Could not save.'));
      top.current?.scrollIntoView?.({ block: 'start' });
      return false;
    } finally {
      writing.current = false;
      setBusy(null);
    }
  };
  const apply = () => write('apply', () => api.setSettings(modelId, patch));
  const undo = () => write('undo', () => (api.undoLastChange ? api.undoLastChange(modelId) : Promise.resolve(null)));

  const runTest = async () => {
    if (!api.speedTest) return;
    setTestError(null);
    setBusy('test');
    writing.current = true;
    try {
      const next = await api.speedTest(modelId);
      if (next) { drawn.current = asked.current + 1; setSettings(next); }
    } catch (e) {
      setTestError(plainMessage(e, 'The speed test did not finish.'));
    } finally {
      writing.current = false;
      setBusy(null);
    }
  };

  // A speed test runs for minutes and finishes in main either way, so it never holds the window open.
  const requestClose = () => {
    if (busy === 'apply' || busy === 'undo') return;
    if (count > 0 || badNumber) setClosing(true); else onClose();
  };

  const subtitle = isRemoteMode() && engineFacts?.computerName ? `${name} \u00b7 on ${engineFacts.computerName}` : name;
  const off = busy !== null;
  const own: ReplySettings | null = facts?.own ?? null;

  const body = () => {
    if (!settings || !current) return null;
    const isDefault = (k: keyof ModelSettings) => current[k] === DEFAULT_MODEL_FIELDS[k];
    const resetTo = <K extends keyof ModelSettings>(k: K) => () => {
      set(k, DEFAULT_MODEL_FIELDS[k]);
      if ((REPLY_KEYS as readonly string[]).includes(k)) setTexts((t) => ({ ...t, [k]: undefined }));
      if (k === 'extraFlags') setFlagsText(null);
    };
    const changedWords = lastChangeWords(settings, facts?.layerCount ?? null);

    const memory = facts?.contextMemory;
    const sized = (n: number) => (memory?.bytes[n] ? `${contextWords(n)} \u00b7 ${memory.isUpperBound ? 'up to' : 'about'} ${formatGb(memory.bytes[n])}` : contextWords(n));
    const contextOptions = [
      { value: 'same', label: everyModelContext ? `Same as every model (${contextWords(everyModelContext)})` : 'Same as every model' },
      ...CONTEXT_CHOICES.filter((n) => !facts?.maxContext || n <= facts.maxContext).map((n) => ({ value: String(n), label: sized(n) })),
    ];
    if (current.contextLength != null && !contextOptions.some((o) => o.value === String(current.contextLength))) {
      contextOptions.push({ value: String(current.contextLength), label: contextWords(current.contextLength) });
    }

    const defaultAhead = facts?.defaultDraftAhead ?? 2;
    const ahead = current.draftAhead ?? defaultAhead;
    const aheadOptions = Array.from({ length: DRAFT_AHEAD_LIMITS.max - DRAFT_AHEAD_LIMITS.min + 1 }, (_, i) => String(i + DRAFT_AHEAD_LIMITS.min))
      .map((v) => ({ value: v, label: v }));

    const temperature = current.temperature ?? own?.temperature ?? 0.8;

    const replyBox = (k: ReplyKey) => {
      const limit = REPLY_LIMITS[k];
      const text = texts[k] ?? (current[k] == null ? '' : String(current[k]));
      const onText = (t: string) => {
        setTexts((cur) => ({ ...cur, [k]: t }));
        const n = readReply(k, t);
        // A wrong entry changes nothing: the saved value stays in force and Apply is held until it is fixed.
        if (n === 'invalid') set(k, saved![k]);
        else set(k, n);
      };
      const bad = readReply(k, text) === 'invalid';
      const row = REPLY_ROWS[k];
      return (
        <TunedRow key={k} title={row.title} tip={row.tip} disabled={off}
          description={bad ? <span className="text-destructive-fg">Use {limit.whole ? 'a whole number' : 'a number'} from {limit.min} to {limit.max}.</span> : row.description}
          changed={!isDefault(k)} defaultWords="the model's own value" onReset={resetTo(k)}
          control={<NumberField label={row.title} text={text} onText={onText} invalid={bad} disabled={off}
            placeholder={own ? `Own \u00b7 ${own[k]}` : 'Model\u2019s own'} />} />
      );
    };

    return (
      <div ref={top} className="space-y-1.5" data-testid="model-settings">
        {applyError && (
          <Callout tone="danger" title="Nothing was changed">
            <p className="break-words">{applyError}</p>
          </Callout>
        )}
        {/* The engine's own words, never a guessed cause. main clears this only on a successful load. */}
        {settings.lastLoadError && (
          <Callout tone="danger"
            title={changedWords ? 'This model stopped loading after your last change' : 'This model failed to load last time'}
            actions={changedWords && api.undoLastChange ? <Button size="sm" disabled={off} onClick={() => void undo()}>Undo the change</Button> : undefined}>
            {changedWords && <p>{changedWords} The engine said:</p>}
            <p className="mt-1 font-mono text-3xs text-fg-dim break-words">{settings.lastLoadError}</p>
          </Callout>
        )}
        {/* A save is held until the model is idle; this says why. */}
        {settings.pendingApply && (
          <p className="text-3xs text-fg-muted" data-testid="model-settings-pending">{settings.presetOff ? 'Applies the next time the engine starts.' : 'Applies after the current reply.'}</p>
        )}

        <TunedRow title="Context length" disabled={off}
          tip={<>How much of a conversation this model holds in mind at once. Longer costs memory. Left alone it follows the setting for every model.{facts?.maxContext ? ` This model supports up to ${contextWords(facts.maxContext)}.` : ''}</>}
          description={current.contextLength == null ? 'Following the setting for every model.'
            : everyModelContext ? `Set for this model. Every other model uses ${contextWords(everyModelContext)}.` : 'Set for this model only.'}
          changed={!isDefault('contextLength')} defaultWords="same as every model" onReset={resetTo('contextLength')}
          control={<Choice wide label="Context length for this model" disabled={off} value={current.contextLength == null ? 'same' : String(current.contextLength)}
            options={contextOptions} onChange={(v) => set('contextLength', v === 'same' ? null : Number(v))} />} />
        <TunedRow title="Keep loaded" toggle disabled={off}
          tip="A model that is kept loaded never sleeps, whatever the sleep time for every model says. It answers at once and holds its memory the whole time."
          description="Never put this model to sleep. Instant replies, memory held."
          changed={!isDefault('keepLoaded')} defaultWords="off" onReset={resetTo('keepLoaded')}
          control={<Toggle checked={current.keepLoaded} disabled={off} aria-label="Keep loaded" onChange={(next) => set('keepLoaded', next)} />} />

        <Group title="Speed">
          {facts?.canDraftAhead && (
            <TunedRow title="How far to guess ahead" disabled={off || guessAheadOff}
              tip="How many words this model's own guesser tries at a time. Further can help code and slow ordinary chat. It changes speed only, never the words."
              description={guessAheadOff ? 'Guess ahead is off in Engine settings, so this does nothing.' : 'Further can speed up code and slow ordinary chat.'}
              changed={!isDefault('draftAhead')} defaultWords={String(defaultAhead)} onReset={resetTo('draftAhead')}
              control={<Choice label="How far to guess ahead" disabled={off || guessAheadOff} value={String(ahead)} options={aheadOptions}
                onChange={(v) => set('draftAhead', Number(v) === defaultAhead ? null : Number(v))} />} />
          )}
          {api.speedTest && (
            <>
              <SettingRow variant="item" title="Test speed"
                description={testError
                  ? <span className="text-destructive-fg break-words">{testError}</span>
                  : count > 0 ? 'Apply or discard your changes first, so the test measures what is in force.'
                    : busy === 'test' ? 'Running the same short task as every time. About a minute.'
                      : settings.speedTest?.settingsChanged ? 'Settings changed since the last test. Test again to compare.'
                        : 'Runs the same short task each time, so results can be compared. About a minute.'}
                control={<Button variant="secondary" size="sm" disabled={off || count > 0} onClick={() => void runTest()}>
                  {busy === 'test' ? 'Testing\u2026' : settings.speedTest ? 'Test again' : 'Run test'}</Button>} />
              {/* Its own full-width box: beside the button the table has no room on a phone. */}
              {settings.speedTest && (
                <div className={`${CARD_LEVEL_1} px-3 py-2`}>
                  <SpeedTable latest={settings.speedTest.latest} previous={settings.speedTest.previous} stale={settings.speedTest.settingsChanged === true} />
                </div>
              )}
            </>
          )}
        </Group>

        <Group title="Memory">
          <TunedRow title="Layers on graphics chip" disabled={off}
            tip="A model is a stack of layers. Auto puts as many on the graphics chip as fit and runs the rest on the processor. Set a number only when Auto guesses wrong, for example to leave room for a second model."
            description={facts?.layerCount ? `Auto fits as many as the chip holds. This model has ${facts.layerCount}.` : 'Auto fits as many as the chip holds.'}
            changed={!isDefault('gpuLayers')} defaultWords="Auto" onReset={resetTo('gpuLayers')}
            control={<Choice label="Layers on graphics chip" disabled={off} value={String(current.gpuLayers)}
              options={layerChoices(facts?.layerCount ?? null, current.gpuLayers)} onChange={(v) => set('gpuLayers', v === 'auto' ? 'auto' : Number(v))} />} />
          {facts?.hasExperts && (
            <TunedRow title="Keep expert layers on the processor" toggle disabled={off}
              tip="This model is built from many small experts. Keeping them on the processor lets a model too big for the graphics chip run, with clearly slower replies."
              description="Lets a model too big for the graphics chip run, more slowly."
              changed={!isDefault('expertsOnCpu')} defaultWords="off" onReset={resetTo('expertsOnCpu')}
              control={<Toggle checked={current.expertsOnCpu} disabled={off} aria-label="Keep expert layers on the processor" onChange={(next) => set('expertsOnCpu', next)} />} />
          )}
        </Group>

        <Group title="Replies">
          <TunedRow title="Temperature" disabled={off}
            tip="How adventurous the model's word choice is. Lower is steadier and more repeatable; higher is more varied, with more slips in code."
            description="Lower is steadier. Higher is more varied, with more slips in code."
            changed={!isDefault('temperature')} defaultWords={own ? `the model's own value, ${own.temperature}` : "the model's own value"} onReset={resetTo('temperature')}
            control={(
              <span className="flex items-center gap-2 w-full sm:w-52 shrink-0">
                <Slider aria-label="Temperature" aria-valuetext={temperature.toFixed(2)} disabled={off}
                  min={REPLY_LIMITS.temperature.min} max={REPLY_LIMITS.temperature.max} step={0.05} value={temperature}
                  onChange={(v) => set('temperature', Math.round(v * 100) / 100)} />
                <span className="text-2xs text-fg-2 tabular-nums w-8 text-right">{temperature.toFixed(2)}</span>
              </span>
            )} />
          {REPLY_KEYS.map(replyBox)}
        </Group>

        <Group title="Engine">
          <div className={`${CARD_LEVEL_1} px-3 py-2`}>
            <p className="text-xs text-fg font-medium flex items-center gap-1.5">
              {!isDefault('extraFlags') && <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" role="img" aria-label="Changed from default" />}
              Extra engine settings
              <AnchorTip label="About extra engine settings" title="Extra engine settings" widthClass="w-72">
                Anything else the llama.cpp engine accepts on its command line, for options with no control here. The
                engine checks it before it is saved.
              </AnchorTip>
            </p>
            <div className="mt-1.5 flex items-center gap-1.5">
              <div className="flex-1 min-w-0">
                <TextInput id={`flags-${modelId}`} aria-label="Extra engine settings" size="sm" placeholder="e.g. --load-mode mlock" disabled={off}
                  value={flagsText ?? current.extraFlags}
                  onChange={(e) => { setFlagsText(e.target.value); set('extraFlags', e.target.value); }}
                  className="w-full" />
              </div>
              {!isDefault('extraFlags') && (
                <Button variant="ghost" size="icon" disabled={off} onClick={resetTo('extraFlags')} aria-label="Reset extra engine settings to empty"><ResetIcon /></Button>
              )}
            </div>
          </div>
        </Group>

        <ResetAllRow disabled={off || FIELDS.every(isDefault)} onReset={() => { for (const k of FIELDS) set(k, DEFAULT_MODEL_FIELDS[k] as never); setTexts({}); setFlagsText(null); }} />
        <ApplyClearance show={count > 0 || badNumber} />
      </div>
    );
  };

  // Layer 3: above Model Providers.
  return (
    <>
      <Dialog open={open} onClose={requestClose} title="Model settings" subtitle={subtitle} size="document" layer={3} busy={busy === 'apply' || busy === 'undo'}
        // The screen mark waits for the first load.
        screen={settings ? 'settings/assistant/local/model-settings' : undefined}
        footer={applyLine({
          // A wrong number alone still shows the line: it is the only place that says why nothing can be applied.
          count: count || (badNumber ? 1 : 0), busy: busy === 'apply', effect: `Apply reloads ${name}.`,
          blocked: badNumber ? 'Fix the number marked in red first.' : null, onApply: () => void apply(), onDiscard: clearDrafts,
        })}>
        {readError && !settings && <FieldError as="p">{readError}</FieldError>}
        {!settings && !readError && <p className="text-3xs text-fg-muted">Loading settings…</p>}
        {body()}
      </Dialog>
      {closing && (
        <WaitingChangesPrompt busy={busy === 'apply'}
          what={`${count} ${count === 1 ? 'change' : 'changes'} to ${name} ${count === 1 ? 'is' : 'are'} waiting. Applying reloads the model.`}
          onApply={() => void apply().then((ok) => { setClosing(false); if (ok) onClose(); })}
          onDiscard={() => { clearDrafts(); setClosing(false); onClose(); }}
          onKeep={() => setClosing(false)} />
      )}
    </>
  );
}
