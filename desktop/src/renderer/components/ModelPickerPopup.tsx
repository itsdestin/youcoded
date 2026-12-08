import { useEffect, useRef, useState } from 'react';
import { memoWhileClosed } from './memo-while-closed';
import { createPortal } from 'react-dom';
import type { ModelAlias } from './StatusBar';
import { useEscClose } from '../hooks/use-esc-close';
import { Button, Callout, Dialog, FieldError, TextInput, Toggle, LoadingState, OneJobCard, OneJobText, SegmentedTabs, SettingRow } from './ui';
import { OverlayPanel } from './overlays/Overlay';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import ModelSwitchPrompt, { switchFailureMessage, type ModelSwitchPromptState } from './ModelSwitchPrompt';
import type { NativeSwitchResult } from '../../shared/types';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { reportFailure } from '../utils/report-failure';
import { getWatchState } from '../state/watch-state';

// Model + effort + fast picker. Replaces the cycle-only status bar chip with
// a full picker. Invoked by:
//   • Clicking the model chip (future enhancement — currently still cycles)
//   • Typing /model, /fast, or /effort with no args
//   • Future: status bar fast/effort chips
//
// Effort and fast are YouCoded-local state (Claude Code doesn't transcribe
// them) — we trust the popup as source of truth and forward to PTY on change.

// Labels are model-class only (no version numbers) by design.
const MODELS: { id: ModelAlias; label: string }[] = [
  { id: 'haiku', label: 'Haiku' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'opus[1m]', label: 'Opus' },
  { id: 'fable', label: 'Fable' },
];

const MODEL_INFO: Record<ModelAlias, { tagline: string; pros: string[]; cons: string[] }> = {
  haiku: {
    tagline: 'Fast & lightweight',
    pros: ['Fastest responses', 'Great for quick tasks', 'Lighter on capacity'],
    cons: ['Less capable on complex reasoning'],
  },
  sonnet: {
    tagline: 'Balanced everyday model',
    pros: ['Strong reasoning & quality', 'Fast enough for most work', 'Versatile across tasks'],
    cons: ['Not as deep as Opus for complex analysis'],
  },
  'opus[1m]': {
    tagline: 'Powerful — 1M context',
    pros: ['Deep reasoning & analysis', '1 million token context window', 'Great for complex multi-step tasks'],
    cons: ['Slower responses', 'Uses more plan capacity'],
  },
  fable: {
    tagline: 'Most capable — hardest tasks',
    pros: ['Best reasoning & long-horizon work', '1 million token context window', 'Strongest at agentic coding'],
    cons: ['Slowest responses', 'Uses the most plan capacity'],
  },
};

// Fix: use portal so tooltip renders above all overflow:auto scroll containers
export function ModelInfoTooltip({ model }: { model: ModelAlias }) {
  const info = MODEL_INFO[model];
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const ref = useRef<HTMLSpanElement>(null);

  const handleEnter = () => {
    if (ref.current) {
      const rect = ref.current.getBoundingClientRect();
      setPos({ x: rect.left + rect.width / 2, y: rect.top });
    }
    setVisible(true);
  };

  return (
    <span
      ref={ref}
      className="inline-flex items-center ml-1 cursor-default"
      onMouseEnter={handleEnter}
      onMouseLeave={() => setVisible(false)}
      // Stop click from bubbling so hovering the icon doesn't trigger the outer model button twice
      onClick={(e) => e.stopPropagation()}
    >
      {/* ⓘ icon */}
      <svg
        className="w-3 h-3 opacity-40 hover:opacity-75 transition-opacity shrink-0"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={2}
        aria-hidden
      >
        <circle cx="12" cy="12" r="9" />
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 11v5" />
        <circle cx="12" cy="8" r="0.5" fill="currentColor" />
      </svg>

      {/* Tooltip rendered to document.body so overflow containers don't clip it */}
      {visible && createPortal(
        <div
          style={{ left: pos.x, top: pos.y - 10, transform: 'translate(-50%, -100%)' }}
          className="fixed z-[9999] w-52 pointer-events-none"
        >
          <div className="bg-panel border border-edge rounded-lg shadow-lg p-3 text-left">
            <p className="text-xs font-semibold text-fg mb-2">{info.tagline}</p>
            <div className="space-y-1">
              {info.pros.map((pro) => (
                <div key={pro} className="flex items-start gap-1.5 text-2xs text-fg-2 leading-snug">
                  <span className="text-green-400 shrink-0 font-bold mt-px">✓</span>
                  <span>{pro}</span>
                </div>
              ))}
            </div>
            {info.cons.length > 0 && (
              <div className="space-y-1 mt-2 pt-2 border-t border-edge-dim">
                {info.cons.map((con) => (
                  <div key={con} className="flex items-start gap-1.5 text-2xs text-fg-muted leading-snug">
                    <span className="shrink-0 mt-px">·</span>
                    <span>{con}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </span>
  );
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'max', 'auto'] as const;
type EffortLevel = typeof EFFORT_LEVELS[number];

// `max` effort is only accepted by the top-tier models (Opus 1M + Fable);
// Claude Code rejects it elsewhere. Keep this list in sync with the disable
// gate + downgrade-on-switch logic below.
const MAX_EFFORT_MODELS: ModelAlias[] = ['opus[1m]', 'fable'];

interface Props {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  currentModel: ModelAlias | null;
  onSelectModel: (m: ModelAlias) => void;
  /** Runtime backend — native sessions get a provider-scoped model catalog
   *  (setBinding) instead of the Claude alias/effort/fast controls. */
  provider?: 'claude' | 'native';
  /** Native only — the session's current bound modelId (SessionInfo.model),
   *  which App keeps current across swaps. Used to highlight the active row
   *  reliably even when the persisted session header (sessionsList) is stale
   *  (setBinding is an in-memory swap, not a header rewrite). */
  currentModelId?: string;
  /** Native only — called after a successful setBinding so App can refresh its
   *  record of the session's model (the header pill sources SessionInfo.model). */
  onNativeModelChanged?: (modelId: string) => void;
  /** Native only (U11) — raise (true) or drop (false) the chat's "compacting"
   *  card around a Summarize-and-switch, so the chat shows the summary running
   *  and its marker lands when it commits. App owns the reducer dispatch. */
  onNativeSummaryPending?: (sessionId: string, pending: boolean, operationId: string) => void;
  /** Guarded PTY sender (App.guardedPtySend). /fast and /effort are PTY writes
   *  just like /model — while a permission/plan/AskUserQuestion prompt is
   *  pending, CC's Ink select menu is live in the PTY and a raw sendInput would
   *  answer the menu instead of running the command (stray-Enter fix,
   *  youcoded#110). Returns false when the send was refused. */
  sendPtyCommand: (text: string) => boolean;
}

function ModelPickerPopup({ open, onClose, sessionId, currentModel, onSelectModel, provider, currentModelId, onNativeModelChanged, onNativeSummaryPending, sendPtyCommand }: Props) {
  useEscClose(open, onClose);
  const [fast, setFast] = useState(false);
  const [effort, setEffort] = useState<EffortLevel>('auto');
  // WHY latest-value refs (review of R-1 batch 1): a save that fails late must only undo ITS OWN change. If the
  // person flipped the switch again meanwhile, rolling back would overwrite their newer choice.
  const latestFast = useRef(false);
  const latestEffort = useRef<EffortLevel>('auto');
  const [loaded, setLoaded] = useState(false);
  // Enabling fast mode is a paid action (API billing, not Pro/Max subscription) —
  // gate behind an explicit confirmation popup so it can't be flipped accidentally.
  const [fastConfirmOpen, setFastConfirmOpen] = useState(false);
  // Trial B: the menu closes on a press outside it, like the sessions menu —
  // except on the chip that opened it (its own click toggles), inside the
  // filter popover (portaled out of the menu), or in a dialog this menu opened
  // (the Fast mode confirmation, the switch question).
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      const t = e.target as Element | null;
      if (!t || menuRef.current?.contains(t)) return;
      if (t.closest?.('[data-model-chip],[data-model-picker-portal],[role=dialog],[role=alertdialog]')) return;
      onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); };
  }, [open, onClose]);

  // Native-runtime picker state. For native sessions the popup shows a
  // provider-scoped model catalog (grouped by provider) instead of the Claude
  // alias + effort + fast controls. Hooks live here unconditionally (before any
  // early return) to keep hook order stable across provider values.
  const [catalog, setCatalog] = useState<Array<{ id: string; providerId: string; label: string }>>([]);
  const [providerLabels, setProviderLabels] = useState<Record<string, string>>({});
  const [nativeSearch, setNativeSearch] = useState('');
  const [nativeBinding, setNativeBinding] = useState<{ providerId: string; modelId: string } | null>(null);
  // Inline error when a model swap (setBinding) fails — the popup stays open so
  // the user knows the swap did NOT take effect (don't close as if it succeeded).
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [nativeSwapping, setNativeSwapping] = useState(false);
  // U11: the chosen model this chat is too long for, and where the question is.
  // A ref mirrors "closed while summarizing" so the late IPC answer knows the
  // user already chose to stay.
  const [switchPrompt, setSwitchPrompt] = useState<{ choice: Extract<ModelChoice, { runtime: 'native' }>; state: ModelSwitchPromptState } | null>(null);
  const switchAbandoned = useRef(false);
  // photo-only build: the popup itself opens via chat/model-picker (its own
  // registration is in shoot-app-screens.ts); these are children reached only
  // on a native session, so the entry that opens them selects one first.
  useScreenOpen('chat/model-picker/fast-mode', () => setFastConfirmOpen(true));
  useScreenOpen('chat/model-picker/switch-model', () => setSwitchPrompt({ choice: { runtime: 'native', providerId: 'local', modelId: 'llama3.1:8b' }, state: { kind: 'ask' } }));
  // WHY: the shared picker folds its list away on every pick (it expects this
  // dialog to close). When the switch does NOT happen — the popup asks, or it
  // fails — remounting reopens the list; otherwise the dialog was left an
  // empty box under the question or the error line.
  const [pickerEpoch, setPickerEpoch] = useState(0);

  // Same problem, same fix as ModelPicker.tsx (Destin, 2026-09-06): this list
  // refetched when the popup OPENED but could never catch up while it was
  // already on screen, so a model you downloaded with this popup open stayed
  // missing until you closed and reopened it. Bumping `reload` re-runs the fetch
  // below. See ModelPicker.tsx for why this is the download push and not
  // `engine.onModelsChanged` — nothing sends that channel.
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const off = window.claude?.models?.onDownloadProgress?.((p: { state?: string }) => {
      if (p?.state === 'done') setReload((n) => n + 1);
    });
    return () => { off?.(); };
  }, []);

  // The transient view state resets on OPEN only. It deliberately does not sit in
  // the fetch effect below any more: that one now also re-runs when a download
  // lands, and re-running it here would erase whatever the user had typed in the
  // search box at that moment.
  useEffect(() => {
    if (!open || provider !== 'native') return;
    setNativeSearch('');
    setNativeError(null);
    setNativeSwapping(false);
    setSwitchPrompt(null);
  }, [open, provider]);

  useEffect(() => {
    if (!open || provider !== 'native') return;
    // Destin, watching deck W-13: full parity. A chat another device runs is switched on THAT device, so the list shown is the models that device has (its providers), never this device's own.
    if (sessionId && getWatchState(sessionId)) {
      let live = true;
      void window.claude.mesh?.watchCall?.(sessionId, 'models:available').then((r) => {
        if (!live) return;
        const m = r.ok ? (r.result as { native?: Array<{ providerId: string; modelId: string; label: string }>; providerLabels?: Record<string, string>; binding?: { providerId: string; modelId: string } | null } | null) : null;
        // no answer = an empty list and no binding (the picker shows nothing to pick), never this device's list passed off as the other's
        setCatalog((m?.native ?? []).map((x) => ({ id: x.modelId, providerId: x.providerId, label: x.label })));
        setProviderLabels(m?.providerLabels ?? {});
        setNativeBinding(m?.binding ?? null);
      });
      return () => { live = false; };
    }
    Promise.all([
      window.claude.providers.catalog().catch(() => []),
      window.claude.providers.list().catch(() => []),
      (window.claude.native.sessionsList?.() ?? Promise.resolve([])).catch(() => []),
    ]).then(([cat, list, sessions]) => {
      setCatalog(Array.isArray(cat) ? cat : []);
      const labels: Record<string, string> = {};
      if (Array.isArray(list)) for (const p of list) if (p?.id) labels[p.id] = p.label ?? p.id;
      setProviderLabels(labels);
      // Current binding for the highlighted row — sessionsList carries the
      // per-session header binding keyed by sessionId.
      const row = Array.isArray(sessions) ? sessions.find((s: any) => s?.sessionId === sessionId) : null;
      const b = row?.binding;
      setNativeBinding(b && b.providerId && b.modelId ? { providerId: b.providerId, modelId: b.modelId } : null);
    }).catch(() => {});
  }, [open, provider, sessionId, reload]);

  // Load persisted state when opening. We don't live-sync with external changes
  // (Claude Code doesn't broadcast these); the popup is the source of truth
  // for the local session's view.
  useEffect(() => {
    if (!open) return;
    setLoaded(false);
    // A chat another device runs: Fast mode and effort are THAT device's settings, so the answer comes from it (models:available carries them), never this device's own file.
    if (sessionId && getWatchState(sessionId)) {
      let live = true;
      void window.claude.mesh?.watchCall?.(sessionId, 'models:available').then((r) => {
        if (!live) return;
        const m = r.ok ? (r.result as { modes?: { fast?: boolean; effort?: string } } | null)?.modes : undefined;
        latestFast.current = !!m?.fast; setFast(!!m?.fast);
        if (m?.effort && (EFFORT_LEVELS as readonly string[]).includes(m.effort)) { latestEffort.current = m.effort as EffortLevel; setEffort(m.effort as EffortLevel); }
        setLoaded(true);
      }).catch(() => { if (live) setLoaded(true); });
      return () => { live = false; };
    }
    const api = (window.claude as any).modes;
    if (!api) {
      setLoaded(true);
      return;
    }
    api.get().then((m: { fast?: boolean; effort?: string }) => {
      latestFast.current = !!m?.fast;
      setFast(!!m?.fast);
      if (m?.effort && (EFFORT_LEVELS as readonly string[]).includes(m.effort)) {
        latestEffort.current = m.effort as EffortLevel;
        setEffort(m.effort as EffortLevel);
      }
      setLoaded(true);
    }).catch(() => setLoaded(true));
  }, [open]);

  const handleModelSelect = (m: ModelAlias) => {
    onSelectModel(m);
    // If user switches to a model that doesn't support max-effort while max is
    // set, downgrade silently — Claude Code rejects max there and we'd get into
    // an inconsistent state.
    if (effort === 'max' && !MAX_EFFORT_MODELS.includes(m)) {
      updateEffort('auto');
    }
  };

  /** One entry point for both runtimes, so the chip's dialog can offer the same
   *  list everywhere. A CC pick is a PTY `/model <alias>` (via onSelectModel); a
   *  native pick is an in-memory setBinding. The list is already scoped to the
   *  session's runtime below, so the other arm is unreachable in practice — it
   *  is written out anyway because a scoping bug should mis-render, not
   *  mis-dispatch. */
  const applyChoice = async (c: ModelChoice) => {
    if (c.runtime === 'claude') {
      handleModelSelect(c.alias as ModelAlias);
      onClose();
      return;
    }
    setNativeError(null);
    setNativeSwapping(true);
    // U11: the fit-checked switch. A chat the chosen model cannot hold is not
    // switched; the answer is a question for the user instead.
    const result = await requestSwitch(c, false);
    setNativeSwapping(false);
    if (result.status !== 'switched') setPickerEpoch((n) => n + 1);
    if (result.status === 'needs-summary') {
      setSwitchPrompt({ choice: c, state: { kind: 'ask' } });
      return;
    }
    if (result.status === 'failed') {
      // Never close on failure: closing reads as "changed", and it did not.
      setNativeError(switchFailureMessage(result.reason, labelFor(currentModelId ?? nativeBinding?.modelId), labelFor(c.modelId), result.detail));
      return;
    }
    onNativeModelChanged?.(c.modelId);
    onClose();
  };

  const requestSwitch = async (c: Extract<ModelChoice, { runtime: 'native' }>, summarize: boolean, sid = sessionId!): Promise<NativeSwitchResult> => {
    try {
      return await window.claude.native.switchModel(sid, { providerId: c.providerId, modelId: c.modelId }, summarize);
    } catch (err: any) {
      return { status: 'failed', reason: 'error', detail: err?.message ?? String(err) };
    }
  };

  /** A catalog label for the popup's sentence; the raw id if the catalog has none. */
  const labelFor = (modelId: string | undefined): string =>
    (modelId && catalog.find((m) => m.id === modelId)?.label) || modelId || 'The current model';

  /** "Summarize and switch": one summary on the current model, sized for the
   *  chosen one, then the switch. The chat shows its usual compacting card. */
  const confirmSwitch = async () => {
    const prompt = switchPrompt;
    if (!prompt || prompt.state.kind === 'working' || !sessionId) return;
    // Pinned: the user may change chats while a slow summary runs.
    const sid = sessionId;
    switchAbandoned.current = false;
    setSwitchPrompt({ ...prompt, state: { kind: 'working' } });
    // WHY: the local wait card belongs to this request, not whichever summary
    // happens to arrive next. A durable marker and transient cleanup are separate.
    const operationId = `compact-switch-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    onNativeSummaryPending?.(sid, true, operationId);
    const result = await requestSwitch(prompt.choice, true, sid);
    onNativeSummaryPending?.(sid, false, operationId);
    if (result.status === 'switched') {
      // Honor what actually happened even if the user closed the popup a
      // moment too late: the pill must name the model the chat is really on.
      setSwitchPrompt(null);
      onNativeModelChanged?.(prompt.choice.modelId);
      onClose();
      return;
    }
    if (switchAbandoned.current) return;
    const message = result.status === 'needs-summary'
      ? switchFailureMessage('cannot-fit', labelFor(currentModelId ?? nativeBinding?.modelId), labelFor(prompt.choice.modelId))
      : switchFailureMessage(result.reason, labelFor(currentModelId ?? nativeBinding?.modelId), labelFor(prompt.choice.modelId), result.detail);
    setSwitchPrompt({ ...prompt, state: { kind: 'error', message } });
  };

  /** X / Esc: stay on the current model. While summarizing, that means Stop. */
  const dismissSwitch = () => {
    if (switchPrompt?.state.kind === 'working') {
      switchAbandoned.current = true;
      window.claude.native.interrupt?.(sessionId!);
    }
    setSwitchPrompt(null);
  };

  /** Ask the device running a watched chat to change Fast mode or the effort level. The switch moves only once that device says it did it; a refusal says so and leaves the switch where it was. */
  const setOnHost = async (setting: 'fast' | 'effort', value: string, onDone: () => void): Promise<void> => {
    const r = await (window.claude.mesh?.watchCall?.(sessionId!, 'mode:set', { setting, value }) ?? Promise.resolve({ ok: false as const, reason: 'no-answer' })).catch(() => ({ ok: false as const, reason: 'no-answer' }));
    const out = r.ok ? (r.result as { status?: string; message?: string } | null) : null;
    if (out?.status === 'done') { onDone(); return; }
    reportFailure({ what: setting === 'fast' ? 'change Fast mode on the other device' : 'change the effort level on the other device', cause: out?.message ?? (r.ok ? 'refused' : r.reason), where: 'ModelPickerPopup.setOnHost', show: 'toast' });
  };

  const applyFast = (v: boolean) => {
    // Forward to Claude Code via PTY first, guarded (pending-prompt gate) —
    // a raw sendInput while CC shows an interactive prompt would answer the
    // live Ink menu instead of running /fast. Refusing BEFORE the optimistic
    // state writes keeps the toggle truthful when the command never reached
    // CC. Mirrors the guarded /model path in App.onSelectModel.
    // A chat another device runs: that device types /fast itself (a closed `mode:set` call) and records it in ITS own settings; this device writes nothing of its own.
    if (sessionId && getWatchState(sessionId)) { void setOnHost('fast', v ? 'on' : 'off', () => { latestFast.current = v; setFast(v); }); return; }
    if (sessionId && !sendPtyCommand(`/fast ${v ? 'on' : 'off'}\r`)) return;
    latestFast.current = v;
    setFast(v);
    const api = (window.claude as any).modes;
    // WHY roll back + say so (R-1, Destin H-3: on/off settings snap back to the real value with a message): the
    // switch used to flip and a failed save was swallowed, so it read ON until the next launch put it back to OFF.
    Promise.resolve(api?.set({ fast: v })).catch((cause: unknown) => {
      if (latestFast.current === v) {
        latestFast.current = !v; setFast(!v);
        // WHY tell Claude Code too: it already got `/fast <v>`, so without this the switch says one thing and Claude Code does another.
        if (sessionId) sendPtyCommand(`/fast ${v ? 'off' : 'on'}\r`);
      }
      reportFailure({ what: 'save Fast mode', cause, where: 'ModelPickerPopup.applyFast', show: 'toast' });
    });
  };

  const handleFastToggle = () => {
    if (fast) {
      // Turning OFF is always safe — no confirmation needed
      applyFast(false);
    } else {
      // Turning ON triggers billing — require explicit confirmation
      setFastConfirmOpen(true);
    }
  };

  const updateEffort = (level: EffortLevel) => {
    // Guarded like applyFast above — don't let /effort answer a live Ink
    // prompt, and don't record a level CC never received.
    if (sessionId && getWatchState(sessionId)) { void setOnHost('effort', level, () => { latestEffort.current = level; setEffort(level); }); return; }
    if (sessionId && !sendPtyCommand(`/effort ${level}\r`)) return;
    const before = effort;
    latestEffort.current = level;
    setEffort(level);
    const api = (window.claude as any).modes;
    // WHY roll back + say so: same as applyFast (R-1, Destin H-3).
    Promise.resolve(api?.set({ effort: level })).catch((cause: unknown) => {
      if (latestEffort.current === level) {
        latestEffort.current = before; setEffort(before);
        // WHY: same as applyFast — put Claude Code back on the level the screen now shows.
        if (sessionId) sendPtyCommand(`/effort ${before}\r`);
      }
      reportFailure({ what: 'save the effort level', cause, where: 'ModelPickerPopup.updateEffort', show: 'toast' });
    });
  };

  if (!open) return null;

  // Native sessions get a provider-scoped model catalog (grouped by provider),
  // NOT the Claude alias/effort/fast controls (those are PTY /model, /fast,
  // /effort writes that a native session has no PTY for). Selecting a model
  // calls native.setBinding for a mid-session model swap.
  //
  // The same catalog+providers.list() data flow also backs the LAUNCH-time
  // picker, model/ModelPicker.tsx (SessionStrip, the welcome form, the Resume
  // Browser, the pre-resume modal). This branch was NOT rewritten to consume
  // it: this is a click-to-swap-NOW picker (each row click immediately calls
  // setBinding, awaits the ack, and either closes on success or shows an inline
  // error while staying open) highlighting the session's CURRENT live binding.
  // ModelPicker is a pick-then-let-the-caller-decide picker (onSelect
  // fires synchronously on click; the caller — Resume's/Create's confirm
  // button — decides when anything actually happens). Forcing one component to
  // cover both interaction
  // models would need a mode flag threading through selection semantics,
  // ack timing, and error display — not a clean extraction, so this branch
  // is left as its own thing.
  // The native early-return branch used to live here: a second, hand-built model
  // list with its own search box and provider sections. It is gone. The dialog
  // below now serves BOTH runtimes off the shared <ModelPicker> — the same list
  // the five other pick surfaces use — so search, favourites and source filters
  // are finally available from the status-bar chip, which is where models are
  // actually changed. Effort and Fast stay Claude-Code-only; they are CC
  // concepts the native harness does not implement, and rendering them for a
  // native session would be a control that lies.

  const isNative = provider === 'native';

  /** What the picker should show as the session's current model.
   *
   *  The live bound id (App's SessionInfo.model, updated on every swap) is the
   *  truth; the persisted header binding is only a fallback for the moment
   *  before sessionsList lands. The owning provider is looked up in the catalog
   *  rather than taken from the binding, because a session can be bound to a
   *  model the stored binding no longer names — and requiring BOTH halves is
   *  what made this read "Choose a model…" on a session that plainly had one. */
  const nativeValue: ModelChoice | null = (() => {
    const modelId = currentModelId ?? nativeBinding?.modelId;
    if (!modelId) return null;
    // Last resort is an EMPTY provider id, not null: the picker falls back to
    // printing the raw model id when it can't match a catalog row, and a
    // truthful "openai/gpt-5.6-sol" beats "Choose a model…" on a session that
    // demonstrably has one. An empty id simply highlights no row.
    const providerId = catalog.find((m) => m.id === modelId)?.providerId ?? nativeBinding?.providerId ?? '';
    return { runtime: 'native', providerId, modelId };
  })();

  // Trial B: sit just above the status bar's model chip, left edges aligned;
  // bottom-left of the window if the chip isn't on screen (e.g. /model typed
  // with the status bar hidden). Measured once per open.
  const chip = typeof document !== 'undefined' ? document.querySelector('[data-model-chip]')?.getBoundingClientRect() : undefined;
  const menuPos: React.CSSProperties = chip
    ? { left: Math.max(8, Math.min(chip.left, window.innerWidth - 392)), bottom: window.innerHeight - chip.top + 6, maxHeight: chip.top - 16 }
    : { left: 12, bottom: 40 };

  // "max" effort is top-tier-only (Opus 1M + Fable); disable the button otherwise.
  const maxAllowed = currentModel != null && MAX_EFFORT_MODELS.includes(currentModel);

  return createPortal(
    // Overlay layer L2 — theme-driven scrim/surface via Scrim/OverlayPanel.
    <>
      {/* Trial B (model picker redesign; LB-7: "a lot of wasted space"): a menu
          anchored just above the status bar's model chip, like the sessions menu
          hangs from its pill — not a centred popup. An outside press closes it
          (effect above); nothing dims. */}
      <OverlayPanel
        ref={menuRef}
        layer={2}
        role="dialog"
        aria-modal={true}
        aria-label={isNative ? 'Model' : 'Model and effort'}
        className="fixed flex flex-col rounded-lg"
        style={{ ...menuPos, width: 'min(24rem, 92vw)' }}
      >
        <ScreenMark name="chat/model-picker" />
        {!loaded ? (
          <LoadingState what="models" />
        ) : (
          <>
            <div className="p-3 pb-2">
              <ModelPicker
                key={pickerEpoch}
                value={isNative ? nativeValue : (currentModel ? { runtime: 'claude', alias: currentModel } : null)}
                onSelect={(c) => { void applyChoice(c); }}
                includeClaude={!isNative}
                includeNative={isNative}
                runsOn="host" // the conversation lives on the computer; a phone switching its model is executed there
                defaultOpen
                layout="flat"
                pinSelectedToTop
                hideSearch={!isNative}
                onManageModels={() => window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'))}
              />
              {/* WHY FieldError (guide: no red/coloured body text for messages) */}
              {nativeError && <FieldError as="p" className="mt-2">{nativeError}</FieldError>}
              {nativeSwapping && <p className="text-xs text-fg-muted mt-2">Switching…</p>}
            </div>

            {/* Effort and Fast: Claude Code only (see above). WHY plain, not
                cards (ui-model-picker-3#MP3-1: "i liked effort being a bare
                header"; no explanation line, no lightning bolt): each is a bare
                heading straight on the menu, the same weight for both, like the
                rows above them. Fast mode keeps the shared switch row (its plain
                `header` form, no icon) so its switch sits where every switch does. */}
            {!isNative && (
              <div className="px-3 pt-1 pb-3 space-y-2">
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-fg">Effort</span>
                  <SegmentedTabs
                    variant="nested"
                    aria-label="Effort"
                    value={effort}
                    onChange={(id) => updateEffort(id as EffortLevel)}
                    tabs={EFFORT_LEVELS.map((level) => ({
                      id: level,
                      label: level.charAt(0).toUpperCase() + level.slice(1),
                      disabled: level === 'max' && !maxAllowed,
                      title: level === 'max' && !maxAllowed ? 'Max effort requires Opus or Fable' : undefined,
                    }))}
                  />
                </div>
                <SettingRow
                  header
                  variant="item"
                  title="Fast mode"
                  description="Same model, faster output"
                  control={<Toggle checked={fast} onChange={handleFastToggle} aria-label="Fast mode" />}
                />
              </div>
            )}

          </>
        )}
      </OverlayPanel>

      {switchPrompt && (
        <ModelSwitchPrompt
          open
          currentLabel={labelFor(currentModelId ?? nativeBinding?.modelId)}
          targetLabel={labelFor(switchPrompt.choice.modelId)}
          state={switchPrompt.state}
          onConfirm={() => { void confirmSwitch(); }}
          onClose={dismissSwitch}
        />
      )}

      {/* Fast mode confirmation — L3 (critical/destructive) because enabling
         Fast mode bills per-token on top of any Pro/Max subscription. */}
      {fastConfirmOpen && (
        <>
          <Dialog
            open
            onClose={() => setFastConfirmOpen(false)}
            layer={3}
            destructive
            size="panel"
            // WHY the shared title, and one card for everything it says (final-review#ST-21/#PR-7
            // sweep): a hand-made 14px heading with no ✕, and three blocks of words bare on the
            // popup. The warning box sits inside the card (a notice about the thing it is in).
            title="Turn on Fast mode?"
            screen="chat/model-picker/fast-mode"
          >
            {/* WHY the shared one-job layout (final-fixes#PR-7a, Destin: "fast mode is a bit wierd";
                popup-cards-2/-3: every one-job popup is OneJobCard): it was the one popup with a
                hand-made orange button, side-by-side buttons in a narrow popup, prices in a code
                font with a rule inside the warning box, and three blocks that each said "it costs
                extra". Now: what it does, the one warning box with the prices, how to turn it off,
                then the two stacked buttons, main on top. No bolt badge (fix-batch3#FB-4) and no
                glyph in the box (final-review#ST-30). The words keep every fact the old ones had. */}
            <OneJobCard actions={<>
              {/* The fixed orange "charge" button (popup-cards-5#F-1: "Keep the orange"). */}
              <Button variant="charge" onClick={() => { applyFast(true); setFastConfirmOpen(false); }}>
                Turn on and accept charges
              </Button>
              <Button variant="secondary" onClick={() => setFastConfirmOpen(false)}>Cancel</Button>
            </>}>
              <OneJobText>
                <p>The same model, with faster replies. It costs extra money on top of your plan.</p>
              </OneJobText>
              <Callout tone="warning" title="Billed per token">
                Input costs $30 and output $150 per million tokens. Your Claude Pro or Max plan doesn’t
                cover this: it’s charged to the API credits on your Anthropic account.
              </Callout>
              <OneJobText>
                <p>Turn it off any time from the status bar or this menu.</p>
              </OneJobText>
            </OneJobCard>
          </Dialog>
        </>
      )}
    </>,
    document.body,
  );
}

// WHY (2026-10-05): mounted by the shell all the time, so every session switch rebuilt this closed popup.
// memoWhileClosed ignores prop changes until `open` flips (memo-while-closed.ts).
export default memoWhileClosed(ModelPickerPopup);
