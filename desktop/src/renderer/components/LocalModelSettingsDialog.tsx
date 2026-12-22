// Local models → a model's own Settings dialog.
import { useEffect, useRef, useState } from 'react';
import { CARD_LEVEL_1, FieldError, Callout, AnchorTip, Toggle, TextInput, Select, SettingRow, Dialog, FoldRow } from './ui';
import type { ModelSettingsWrite, StoredModelSettings } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';


// Per-model settings.

/** How often an open dialog re-asks main (ms). Settable only so tests need not wait two seconds. */
const POLL = { ms: 2000 };
export function setModelSettingsPollMs(ms: number): number {
  const previous = POLL.ms;
  POLL.ms = ms;
  return previous;
}

const GPU_LAYER_CHOICES = ['auto', '0', '8', '16', '24', '32', '48', '64', 'all'] as const;

/** Every setting is a SettingRow; less common ones sit under Advanced. Saves on blur or toggle and applies from the
 * next message. */
export function ModelSettingsDialog({ open, modelId, name, onClose }: { open: boolean; modelId: string; name: string; onClose: () => void }) {
  // The stored record: main also keeps why the model last failed to load and whether a save is still waiting for a
  // reply to finish.
  const [settings, setSettings] = useState<StoredModelSettings | null>(null);
  // Two error slots: a save failure stays until retried, a read failure clears with the next good read. Save failures
  // are a list, so two refusals both show.
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [ctxDraft, setCtxDraft] = useState('');
  const [flagsDraft, setFlagsDraft] = useState('');
  const [advanced, setAdvanced] = useState(false);
  // How many saves are running right now — a COUNT, not a flag: two overlapping
  // saves would otherwise have the first one's cleanup announce that nothing is
  // saving while the second is still in the air.
  const savesInFlight = useRef(0);
  // Bumped when a save starts, so a read asked before it is dropped.
  const saveTick = useRef(0);
  // Every read is numbered, and an answer older than one already accepted is
  // dropped. Two reads are in the air whenever one takes longer than the poll
  // interval, and without this the slower of the two wins by finishing last.
  const readSeq = useRef(0);
  const acceptedRead = useRef(0);

  useEffect(() => {
    let alive = true;
    // Mounted only while open (the row gates it), so this fetch happens on demand —
    // an older bridge without the channel shows the error line instead of throwing.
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
          // Over a remote link the host may have no engine yet and answer nothing; say that rather than throw.
          if (!st) { setReadError('This model\u2019s settings are not available yet. Try again in a moment.'); return; }
          // Checked inside the answer too: a read already in flight carries the values from before a save and would
          // flip the toggle back.
          if (seq <= acceptedRead.current) return;                              // a newer answer already landed
          if (savesInFlight.current > 0 || saveTick.current !== askedAt) return; // a save overtook this read
          acceptedRead.current = seq;
          setReadError(null);
          setSettings(st);
          // The two text drafts are seeded ONCE. Re-seeding them on every poll
          // would wipe whatever the user is halfway through typing.
          if (first) {
            first = false;
            setCtxDraft(st.contextLength == null ? '' : String(st.contextLength));
            setFlagsDraft(st.extraFlags);
            // Open Advanced when the load failed: the usual cause (extra flags) is in there.
            if (st.lastLoadError) setAdvanced(true);
          }
        })
        .catch((e) => { if (alive && first) setReadError(plainMessage(e, 'Could not read this model\u2019s settings.')); });
    };
    read();
    // Polled because there is no push: a pending save lands and load failures arrive on their own.
    const timer = setInterval(read, POLL.ms);
    return () => { alive = false; clearInterval(timer); };
  }, [modelId]);

  const save = async (patch: ModelSettingsWrite) => {
    // A fresh attempt clears what the last one said; failures accumulate only
    // within one round of attempts.
    setSaveErrors([]);
    savesInFlight.current += 1;
    const myTick = ++saveTick.current;
    try {
      const next = await window.claude.models.setSettings(modelId, patch);
      // Saves are ordered like reads: a slow one (flags run the engine) must not repaint over a newer toggle. A null
      // answer is ignored so the dialog does not return to "Loading".
      if (!next) throw new Error('That did not save \u2014 the engine is not ready yet. Try again in a moment.');
      if (saveTick.current === myTick) setSettings(next);
    }
    // A failure is shown whichever save it came from: the user pressed that,
    // and it did not work.
    catch (e) {
      const message = plainMessage(e, 'Could not save.');
      setSaveErrors((prev) => (prev.includes(message) ? prev : [...prev, message]));
    }
    // `finally`, so a save that THROWS still lets the poll run again. Left
    // suppressed, one failed save would freeze every live value in the dialog
    // for as long as it stayed open.
    finally { savesInFlight.current -= 1; }
  };

  const commitContext = () => {
    if (!settings) return;
    const raw = ctxDraft.trim();
    if (raw === '') { if (settings.contextLength != null) void save({ contextLength: null }); return; }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1024) { setCtxDraft(settings.contextLength == null ? '' : String(settings.contextLength)); return; }
    if (n !== settings.contextLength) void save({ contextLength: n });
  };

  const gpuValue = settings ? (settings.gpuLayers === 'auto' ? 'auto' : String(settings.gpuLayers)) : 'auto';

  // Layer 3: this sits on top of the Model Providers dialog (layer 2). `panel`
  // width — the settings-screen width, so a row title, its hint and a Select fit
  // side by side (at `prompt` width the GPU-layers title wrapped one word per line).
  return (
    // WHY the conditional screen: the dialog opens on "Loading settings…"
    // until the poll's first answer lands — the mark must wait for it too.
    <Dialog open={open} onClose={onClose} title="Model settings" subtitle={name} size="panel" layer={3} screen={settings ? 'settings/assistant/local/model-settings' : undefined}>
      {readError && !settings && <FieldError as="p">{readError}</FieldError>}
      {!settings && !readError && <p className="text-3xs text-fg-muted">Loading settings…</p>}
      {settings && (
    <div className="space-y-1.5" data-testid="model-settings">
      {/* The engine's own words for why the model last failed to load, never a guessed cause, at the top where it
          will be read. */}
      {settings.lastLoadError && (
        // "last time": main clears this only on a successful load. break-words for long paths.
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
            onChange={(e) => setCtxDraft(e.target.value)}
            onBlur={commitContext}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitContext(); }}
            className="w-32"
          />
        )}
      />
      <SettingRow
        variant="item"
        title="Keep loaded"
        description="Never put this model to sleep. Instant replies, memory held."
        control={<Toggle checked={settings.keepLoaded} aria-label="Keep loaded" onChange={(next) => void save({ keepLoaded: next })} />}
      />
      <FoldRow
        title="Advanced"
        description={advanced ? undefined : 'Graphics-chip layers, extra engine flags'}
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
              // The Select stretches to its container, so the container fixes the width —
              // without this the row's title column collapsed to one word per line.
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
          {/* A level-1 field card on its own page. */}
          <div className={`${CARD_LEVEL_1} px-3 py-2`}>
            <p className="text-xs text-fg font-medium flex items-center gap-1">
              Extra engine flags
              <AnchorTip label="About extra engine flags" title="Extra engine flags" widthClass="w-72">
                Anything else the llama.cpp engine accepts on its command line, passed
                through as written when this model loads. A mistyped flag stops the model
                from loading — the engine&rsquo;s own message then appears at the top of
                this dialog.
              </AnchorTip>
            </p>
            <TextInput
              id={`flags-${modelId}`}
              aria-label="Extra engine flags"
              size="sm"
              placeholder="e.g. --temp 0.6 --repeat-penalty 1.1"
              value={flagsDraft}
              onChange={(e) => setFlagsDraft(e.target.value)}
              onBlur={() => { if (flagsDraft !== settings.extraFlags) void save({ extraFlags: flagsDraft }); }}
              className="w-full mt-1.5 font-mono"
            />
          </div>
        </div>
      </FoldRow>
      {/* A save does not reach a model mid-reply; it is held until the model goes quiet, and this line says why. */}
      {settings.pendingApply && (
        <p className="text-3xs text-fg-muted pt-1" data-testid="model-settings-pending">
          Applies after the current reply.
        </p>
      )}
      {saveErrors.map((message) => <FieldError as="p" key={message}>{message}</FieldError>)}
    </div>
      )}
    </Dialog>
  );
}
