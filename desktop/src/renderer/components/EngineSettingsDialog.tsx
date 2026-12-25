import { useEffect, useMemo, useRef, useState } from 'react';
import { Callout, Dialog, FoldRow, Toggle } from './ui';
import {
  DEFAULT_CONTEXT_SIZE, DEFAULT_ENGINE_SPEED, PARALLEL_LIMITS, SLEEP_MINUTE_CHOICES,
  type EngineChunk, type EngineCompress, type EngineSettingsFacts, type EngineSpeedSettings,
} from '../../shared/engine-types';
import { CONTEXT_CHOICES } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { isRemoteMode } from '../platform';
import {
  ApplyClearance, Choice, contextWords, Group, ResetAllRow, TunedRow, useWaitingChanges,
  WaitingChangesPrompt,
} from './local-settings/parts';
import { applyLine } from './local-settings/ApplyLine';

/** Every engine-wide setting as one flat record, so both kinds wait for the same Apply. */
type Tuning = EngineSpeedSettings & { contextSize: number };
const DEFAULTS: Tuning = { ...DEFAULT_ENGINE_SPEED, contextSize: DEFAULT_CONTEXT_SIZE };
const KEYS = Object.keys(DEFAULTS) as (keyof Tuning)[];

type EngineApi = {
  setConfig: (patch: { contextSize?: number; speed?: Partial<EngineSpeedSettings> }) => Promise<unknown>;
  settingsFacts?: () => Promise<EngineSettingsFacts | null>;
};

const CHUNK_WORDS: Record<EngineChunk, string> = { standard: 'Standard', large: 'Large', largest: 'Largest' };
const COMPRESS_WORDS: Record<EngineCompress, string> = { off: 'Off', half: 'Half', both: 'Both halves' };

/**
 * Settings that apply to every local model. Changes wait for Apply, which restarts the engine once.
 * `children` are the rows the engine card owns (other engine builds, the build in use), drawn under Advanced.
 */
export function EngineSettingsDialog({ open, onClose, contextSize, speed, onApplied, children }: {
  open: boolean;
  onClose: () => void;
  contextSize: number;
  speed: EngineSpeedSettings;
  /** The engine's status as the save returned it. */
  onApplied: (status: unknown) => void;
  children?: React.ReactNode;
}) {
  const api = window.claude.engine as unknown as EngineApi;
  const [facts, setFacts] = useState<EngineSettingsFacts | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void api.settingsFacts?.().then((f) => { if (alive) setFacts(f); }).catch(() => { /* benign: rows that need a fact about this computer stay hidden */ });
    return () => { alive = false; };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const saved: Tuning = useMemo(() => ({ ...DEFAULT_ENGINE_SPEED, ...speed, contextSize }), [speed, contextSize]);
  const { current, patch, count, set, discard } = useWaitingChanges<Tuning>(saved);
  const cur = current ?? saved;

  // A change under a closed Advanced fold would be waiting out of sight.
  useEffect(() => {
    if (open && KEYS.some((k) => !['contextSize', 'sleepIdleMinutes', 'speculative'].includes(k) && saved[k] !== DEFAULTS[k])) setAdvanced(true);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const apply = async (): Promise<boolean> => {
    setApplyError(null);
    setBusy(true);
    try {
      const { contextSize: ctx, ...rest } = patch;
      const status = await api.setConfig({ ...(ctx !== undefined ? { contextSize: ctx } : {}), ...(Object.keys(rest).length > 0 ? { speed: rest } : {}) });
      onApplied(status);
      discard();
      return true;
    } catch (e) {
      setApplyError(plainMessage(e, 'Could not save.'));
      top.current?.scrollIntoView?.({ block: 'start' });
      return false;
    } finally {
      setBusy(false);
    }
  };

  // The engine re-reads these three without a restart; every other setting needs a fresh start.
  const restarts = (Object.keys(patch) as (keyof Tuning)[]).some((k) => k !== 'contextSize' && k !== 'sleepIdleMinutes' && k !== 'chunk');
  const drop = () => { discard(); setApplyError(null); };
  const requestClose = () => { if (busy) return; if (count > 0) setClosing(true); else onClose(); };
  const isDefault = (k: keyof Tuning) => cur[k] === DEFAULTS[k];
  const resetTo = <K extends keyof Tuning>(k: K) => () => set(k, DEFAULTS[k]);

  const contextOptions = CONTEXT_CHOICES.map((n) => ({ value: String(n), label: contextWords(n) }));
  if (!contextOptions.some((o) => o.value === String(cur.contextSize))) contextOptions.push({ value: String(cur.contextSize), label: contextWords(cur.contextSize) });

  const sleepOptions = [...SLEEP_MINUTE_CHOICES.map((m) => ({ value: String(m), label: m === 60 ? '1 hour' : `${m} minutes` })), { value: 'never', label: 'Never' }];
  if (cur.sleepIdleMinutes != null && !sleepOptions.some((o) => o.value === String(cur.sleepIdleMinutes))) {
    sleepOptions.unshift({ value: String(cur.sleepIdleMinutes), label: `${cur.sleepIdleMinutes} minutes` });
  }

  const countOptions = (max: number) => [{ value: 'auto', label: 'Auto' }, ...Array.from({ length: max }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))];
  const readCount = (v: string) => (v === 'auto' ? null : Number(v));
  const threadMax = Math.max(facts?.cores ?? 0, cur.threads ?? 0, 1);
  const devices = facts?.devices ?? [];
  const compressOptions = (['off', 'half', 'both'] as const)
    // Both halves is fatal where the graphics chip cannot use it, so it is offered only where it is known to work.
    .filter((c) => c !== 'both' || facts?.canCompressBoth || cur.compress === 'both')
    .map((c) => ({ value: c, label: COMPRESS_WORDS[c] }));

  const subtitle = isRemoteMode() && facts?.computerName ? `Every model on ${facts.computerName}` : 'Every model';

  return (
    <>
      <Dialog open={open} onClose={requestClose} title="Engine settings" subtitle={subtitle} size="document" layer={3} busy={busy}
        screen="settings/assistant/local/engine-settings"
        footer={applyLine({ count, busy, effect: restarts ? 'Apply restarts the engine.' : 'Apply reloads the models in use.', onApply: () => void apply(), onDiscard: drop })}>
        <div ref={top} className="space-y-1.5" data-testid="engine-settings">
          {applyError && (
            <Callout tone="danger" title="Nothing was changed">
              <p className="break-words">{applyError}</p>
            </Callout>
          )}
          <TunedRow title="Context length" disabled={busy}
            tip="How much of a conversation a model holds in mind at once. Longer costs memory: a 9 GB model at 128k needs about 16 GB more. This is the starting value for every model; a model's own settings can override it."
            description="How much of a chat a model remembers. Longer needs more memory."
            changed={!isDefault('contextSize')} defaultWords={contextWords(DEFAULTS.contextSize)} onReset={resetTo('contextSize')}
            control={<Choice wide label="Context length" disabled={busy} value={String(cur.contextSize)} options={contextOptions} onChange={(v) => set('contextSize', Number(v))} />} />
          <TunedRow title="Put idle models to sleep after" disabled={busy}
            tip="A model nobody has used for this long is unloaded, which frees its memory. Its next reply then starts slower while it loads again. A model set to Keep loaded ignores this."
            description="Frees memory when a model is not being used."
            changed={!isDefault('sleepIdleMinutes')} defaultWords={`${DEFAULTS.sleepIdleMinutes} minutes`} onReset={resetTo('sleepIdleMinutes')}
            control={<Choice label="Put idle models to sleep after" disabled={busy} value={cur.sleepIdleMinutes == null ? 'never' : String(cur.sleepIdleMinutes)}
              options={sleepOptions} onChange={(v) => set('sleepIdleMinutes', v === 'never' ? null : Number(v))} />} />
          <TunedRow title="Guess ahead" toggle disabled={busy}
            tip="The engine guesses several words ahead, then checks the guesses in one go. Replies that repeat earlier text, such as a file being edited, come back much faster, and models that include their own guesser write ordinary replies faster too. The words are exactly what the model would have written anyway."
            description="Faster replies, most of all when text repeats. Same words either way."
            changed={!isDefault('speculative')} defaultWords="on" onReset={resetTo('speculative')}
            control={<Toggle checked={cur.speculative} disabled={busy} aria-label="Guess ahead" onChange={(next) => set('speculative', next)} />} />

          <FoldRow title="Advanced" description={advanced ? undefined : 'Speed, memory, engine build'} open={advanced} onToggle={setAdvanced}>
            <div className="space-y-1.5" data-testid="engine-advanced">
              <Group title="Speed">
                <TunedRow title="Prompt chunk size" disabled={busy}
                  tip="How much of a long message the engine reads in one step. A larger size can read long messages sooner and uses more memory. It helps some models and slows others, so check with Test speed in a model's settings."
                  description="Long messages can be read sooner. Larger sizes use more memory."
                  changed={!isDefault('chunk')} defaultWords="Standard" onReset={resetTo('chunk')}
                  control={<Choice wide label="Prompt chunk size" disabled={busy} value={cur.chunk}
                    options={(Object.keys(CHUNK_WORDS) as EngineChunk[]).map((c) => ({ value: c, label: CHUNK_WORDS[c] }))} onChange={(v) => set('chunk', v as EngineChunk)} />} />
                <TunedRow title="Chats at once" disabled={busy}
                  tip="How many chats a model keeps its place in at the same time. More chats keep their place instead of re-reading, but they share one context, so each gets a smaller share."
                  description="More chats keep their place; each gets a smaller share of the context."
                  changed={!isDefault('parallel')} defaultWords="Auto" onReset={resetTo('parallel')}
                  control={<Choice label="Chats at once" disabled={busy} value={cur.parallel == null ? 'auto' : String(cur.parallel)}
                    options={countOptions(Math.max(PARALLEL_LIMITS.max, cur.parallel ?? 0))} onChange={(v) => set('parallel', readCount(v))} />} />
                <TunedRow title="Processor threads" disabled={busy}
                  tip="How many processor cores the engine uses. It only matters for a model that runs partly or fully on the processor. Auto is the engine's own choice for this computer; a wrong number slows everything."
                  description="Only matters for models that do not fit on the graphics chip."
                  changed={!isDefault('threads')} defaultWords="Auto" onReset={resetTo('threads')}
                  control={<Choice label="Processor threads" disabled={busy} value={cur.threads == null ? 'auto' : String(cur.threads)}
                    options={countOptions(threadMax)} onChange={(v) => set('threads', readCount(v))} />} />
              </Group>
              <Group title="Memory">
                <TunedRow title="Compress context memory" disabled={busy}
                  tip="A conversation is kept in memory in two halves while a model works. Storing a half at 8 bits instead of 16 takes less memory, so a bigger model or a longer chat can fit. Long chats run somewhat slower with it on."
                  description="Fits a bigger model or longer chat. Long chats run slower."
                  changed={!isDefault('compress')} defaultWords="Off" onReset={resetTo('compress')}
                  control={<Choice wide label="Compress context memory" disabled={busy} value={cur.compress} options={compressOptions} onChange={(v) => set('compress', v as EngineCompress)} />} />
                {(devices.length > 1 || cur.device != null) && (
                  <TunedRow title="Graphics chip" disabled={busy}
                    tip="This computer has more than one graphics chip. Left alone the engine uses every chip it finds; choose one to keep models on the stronger chip."
                    description={cur.device != null && !devices.some((x) => x.id === cur.device) ? 'The chosen chip is not connected, so every chip is used.' : 'Which chip models run on.'}
                    changed={!isDefault('device')} defaultWords="every chip" onReset={resetTo('device')}
                    control={<Choice wide label="Graphics chip" disabled={busy} value={cur.device ?? 'all'}
                      options={[{ value: 'all', label: 'Every chip' }, ...devices.map((d) => ({ value: d.id, label: d.name })),
                        ...(cur.device != null && !devices.some((d) => d.id === cur.device) ? [{ value: cur.device, label: cur.device }] : [])]}
                      onChange={(v) => set('device', v === 'all' ? null : v)} />} />
                )}
              </Group>
              {children && <Group title="Engine">{children}</Group>}
            </div>
          </FoldRow>

          <ResetAllRow disabled={busy || KEYS.every(isDefault)} onReset={() => { for (const k of KEYS) set(k, DEFAULTS[k] as never); }} />
          <ApplyClearance show={count > 0} />
        </div>
      </Dialog>
      {closing && (
        <WaitingChangesPrompt busy={busy}
          what={`${count} ${count === 1 ? 'change' : 'changes'} for every model ${count === 1 ? 'is' : 'are'} waiting. ${restarts ? 'Applying restarts the engine, which unloads every model.' : 'Applying reloads the models in use.'}`}
          onApply={() => void apply().then((ok) => { setClosing(false); if (ok) onClose(); })}
          onDiscard={() => { drop(); setClosing(false); onClose(); }}
          onKeep={() => setClosing(false)} />
      )}
    </>
  );
}
