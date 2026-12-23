import { useEffect, useRef, useState } from 'react';
import { CARD_LEVEL_1, FieldError, Callout, AnchorTip, Toggle, TextInput, Select, SettingRow, Dialog, FoldRow } from './ui';
import type { ModelSettingsWrite, StoredModelSettings } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { announce } from '../utils/announce';


// How often an open dialog re-asks main. Settable so tests need not wait.
const POLL = { ms: 2000 };
export function setModelSettingsPollMs(ms: number): number {
  const previous = POLL.ms;
  POLL.ms = ms;
  return previous;
}

const TOO_SMALL = 'Context length must be at least 1024 tokens.';

const GPU_LAYER_CHOICES = ['auto', '0', '8', '16', '24', '32', '48', '64', 'all'] as const;

/** Saves on blur or toggle; applies from the next message. */
export function ModelSettingsDialog({ open, modelId, name, onClose }: { open: boolean; modelId: string; name: string; onClose: () => void }) {
  // Also carries why the model last failed to load and whether a save is pending.
  const [settings, setSettings] = useState<StoredModelSettings | null>(null);
  // A save failure stays until retried; a read failure clears on the next good read.
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [ctxDraft, setCtxDraft] = useState('');
  const [flagsDraft, setFlagsDraft] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [ctxTooSmall, setCtxTooSmall] = useState(false);
  // X and Escape close at once; a refusal that arrives after that is said as a notice instead.
  const closed = useRef(false);
  const sayIfClosed = (message: string) => { if (closed.current) announce(`${name}: ${message}`, { tone: 'error', durationMs: 8000 }); };
  // A count, not a flag: saves can overlap.
  const savesInFlight = useRef(0);
  const saveTick = useRef(0);
  // Reads are numbered so a slow one cannot overwrite a newer answer.
  const readSeq = useRef(0);
  const acceptedRead = useRef(0);

  useEffect(() => {
    let alive = true;
    // An older bridge lacks the channel: show the error line.
    const api = window.claude.models as { settings?: (id: string) => Promise<StoredModelSettings> };
    const fetchSettings = api.settings;
    if (typeof fetchSettings !== 'function') { setReadError('This version cannot read per-model settings.'); return; }
    let first = true;
    const read = () => {
      if (savesInFlight.current > 0) return;
      const seq = ++readSeq.current;
      const askedAt = saveTick.current;
      fetchSettings(modelId)
        .then((st) => {
          if (!alive) return;
          // Over remote the host may have no engine yet.
          if (!st) { setReadError('This model\u2019s settings are not available yet. Try again in a moment.'); return; }
          // A read in flight carries pre-save values and would flip the toggle back.
          if (seq <= acceptedRead.current) return;                              // a newer answer already landed
          if (savesInFlight.current > 0 || saveTick.current !== askedAt) return; // a save overtook this read
          acceptedRead.current = seq;
          setReadError(null);
          setSettings(st);
          // Text drafts are seeded ONCE, or a poll wipes what is being typed.
          if (first) {
            first = false;
            setCtxDraft(st.contextLength == null ? '' : String(st.contextLength));
            setFlagsDraft(st.extraFlags);
            // The usual cause of a load failure (extra flags) is under Advanced.
            if (st.lastLoadError) setAdvanced(true);
          }
        })
        .catch((e) => { if (alive && first) setReadError(plainMessage(e, 'Could not read this model\u2019s settings.')); });
    };
    read();
    // Polled: there is no push.
    const timer = setInterval(read, POLL.ms);
    return () => { alive = false; clearInterval(timer); };
  }, [modelId]);

  const save = async (patch: ModelSettingsWrite) => {
    setSaveErrors([]);
    savesInFlight.current += 1;
    const myTick = ++saveTick.current;
    try {
      const next = await window.claude.models.setSettings(modelId, patch);
      // Saves are ordered like reads; a null answer is ignored.
      if (!next) throw new Error('That did not save \u2014 the engine is not ready yet. Try again in a moment.');
      if (saveTick.current === myTick) setSettings(next);
    }
    catch (e) {
      const message = plainMessage(e, 'Could not save.');
      setSaveErrors((prev) => (prev.includes(message) ? prev : [...prev, message]));
      sayIfClosed(message);
    }
    finally { savesInFlight.current -= 1; }
  };

  const commitContext = () => {
    if (!settings) return;
    const raw = ctxDraft.trim();
    if (raw === '') { if (settings.contextLength != null) void save({ contextLength: null }); return; }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1024) {
      setCtxDraft(settings.contextLength == null ? '' : String(settings.contextLength));
      setCtxTooSmall(true);
      sayIfClosed(TOO_SMALL);
      return;
    }
    if (n !== settings.contextLength) void save({ contextLength: n });
  };

  const commitFlags = () => { if (settings && flagsDraft !== settings.extraFlags) void save({ extraFlags: flagsDraft }); };
  // Escape unmounts the focused box without a blur, so what was typed is saved on the way out.
  const close = () => { closed.current = true; commitContext(); commitFlags(); onClose(); };

  const gpuValue = settings ? (settings.gpuLayers === 'auto' ? 'auto' : String(settings.gpuLayers)) : 'auto';

  // Layer 3: above Model Providers. `panel` width fits title, hint and Select.
  return (
    // The screen mark waits for the first load.
    <Dialog open={open} onClose={close} title="Model settings" subtitle={name} size="panel" layer={3} screen={settings ? 'settings/assistant/local/model-settings' : undefined}>
      {readError && !settings && <FieldError as="p">{readError}</FieldError>}
      {!settings && !readError && <p className="text-3xs text-fg-muted">Loading settings…</p>}
      {settings && (
    <div className="space-y-1.5" data-testid="model-settings">
      {/* The engine's own words, never a guessed cause. */}
      {settings.lastLoadError && (
        // main clears this only on a successful load.
        <Callout tone="danger">
          <p className="break-words">This model failed to load last time: <span className="break-words">{settings.lastLoadError}</span></p>
        </Callout>
      )}
      <SettingRow
        variant="item"
        title="Context length"
        description="Blank uses the engine's setting."
        control={(
          <TextInput
            id={`ctx-${modelId}`}
            aria-label="Context length for this model"
            type="number"
            size="sm"
            min={1024}
            step={1024}
            placeholder="Same as engine"
            value={ctxDraft}
            onChange={(e) => { setCtxDraft(e.target.value); setCtxTooSmall(false); }}
            onBlur={commitContext}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitContext(); }}
            className="w-32"
          />
        )}
      />
      {ctxTooSmall && <FieldError as="p">{TOO_SMALL}</FieldError>}
      <SettingRow
        variant="item"
        title="Keep loaded"
        description="Never put this model to sleep. Instant replies, memory held."
        control={<Toggle checked={settings.keepLoaded} aria-label="Keep loaded" onChange={(next) => void save({ keepLoaded: next })} />}
      />
      <FoldRow
        title="Advanced"
        description={advanced ? undefined : 'Graphics chip use, extra engine settings'}
        open={advanced}
        onToggle={setAdvanced}
      >
        <div className="space-y-1.5">
          <SettingRow
            variant="item"
            title={(
              <span className="flex items-center gap-1">
                Layers on graphics chip
                <AnchorTip label="About GPU layers" title="Layers on graphics chip" widthClass="w-72">
                  A model is a stack of layers. Auto puts as many on the graphics chip as fit
                  and runs the rest on the processor. Set a number only when Auto guesses
                  wrong — for example to leave room for a second model.
                </AnchorTip>
              </span>
            )}
            description="Auto fits as many as the chip holds."
            control={(
              // A fixed width, or the Select stretches and squeezes the title.
              <span className="block w-24 shrink-0">
                <Select
                  size="sm"
                  value={gpuValue}
                  onChange={(v) => void save({ gpuLayers: v === 'auto' ? 'auto' : Number(v) })}
                  options={GPU_LAYER_CHOICES.map((c) => ({ value: c === 'all' ? '999' : c, label: c === 'auto' ? 'Auto' : c === 'all' ? 'All' : c }))}
                />
              </span>
            )}
          />
          <div className={`${CARD_LEVEL_1} px-3 py-2`}>
            <p className="text-xs text-fg font-medium flex items-center gap-1">
              Extra engine settings
              <AnchorTip label="About extra engine settings" title="Extra engine settings" widthClass="w-72">
                Anything else the llama.cpp engine accepts on its command line, passed
                through as written when this model loads. A mistyped flag stops the model
                from loading — the engine&rsquo;s own message then appears at the top of
                this dialog.
              </AnchorTip>
            </p>
            <TextInput
              id={`flags-${modelId}`}
              aria-label="Extra engine settings"
              size="sm"
              placeholder="e.g. --temp 0.6 --repeat-penalty 1.1"
              value={flagsDraft}
              onChange={(e) => setFlagsDraft(e.target.value)}
              onBlur={commitFlags}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitFlags(); }}
              className="w-full mt-1.5 font-mono"
            />
          </div>
        </div>
      </FoldRow>
      {/* A save is held until the model is idle; this says why. */}
      {settings.pendingApply && (
        <p className="text-3xs text-fg-muted pt-1" data-testid="model-settings-pending">
          {settings.presetOff ? 'Applies the next time the engine starts.' : 'Applies after the current reply.'}
        </p>
      )}
      {saveErrors.map((message) => <FieldError as="p" key={message}>{message}</FieldError>)}
    </div>
      )}
    </Dialog>
  );
}
