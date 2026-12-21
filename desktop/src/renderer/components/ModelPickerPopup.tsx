import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { memoWhileClosed } from './memo-while-closed';
import { createPortal } from 'react-dom';
import type { ModelAlias } from './StatusBar';
import { useEscClose } from '../hooks/use-esc-close';
import { Button, Callout, Dialog, FieldError, TextInput, Toggle, LoadingState, OneJobCard, OneJobText, SegmentedTabs, SettingRow } from './ui';
import { OverlayPanel } from './overlays/Overlay';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import ModelSwitchPrompt, { switchFailureMessage, type ModelSwitchPromptState } from './ModelSwitchPrompt';
import type { NativeSwitchResult, SessionProvider } from '../../shared/types';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { reportFailure } from '../utils/report-failure';
import { useAgySide } from '../state/agy-side-store';
import { useNativeEffort } from '../hooks/useNativeSessionUsage';
import { REASONING_LEVELS, type ChatEffort } from '../../shared/reasoning-types';

// WHY a memoised list: picking an Effort level re-renders this popup, and the model list under it (every row,
// icon and tooltip) was redrawn each time though nothing in it changed, which made each click feel slow
// (Destin, 2026-12-19: "feels really laggy"). It now redraws only when what it shows changes. `value` is
// compared by content because the popup builds a fresh object each render; the handlers passed are stable.
// WHY the antigravity arm: an Antigravity choice has no providerId, only agy's family id (or none for agy's own default).
const sameChoice = (a: ModelChoice | null, b: ModelChoice | null) =>
  a === b || (!!a && !!b && a.runtime === b.runtime && (a.runtime === 'claude'
    ? a.alias === (b as typeof a).alias
    : a.runtime === 'antigravity'
      ? a.modelId === (b as typeof a).modelId
      : a.providerId === (b as typeof a).providerId && a.modelId === (b as typeof a).modelId));
const QuietModelPicker = memo(ModelPicker, (prev, next) => {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<keyof typeof prev>;
  for (const k of keys) {
    if (k === 'value') { if (!sameChoice(prev.value ?? null, next.value ?? null)) return false; }
    else if (prev[k] !== next[k]) return false;
  }
  return true;
});
const openModelProviders = () => window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'));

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

// WHY (2026-12 hygiene): the per-model "info" tooltip (MODEL_INFO + ModelInfoTooltip) was removed;
// nothing rendered it since the picker moved to model/ModelPicker.

const EFFORT_LEVELS = ['low', 'medium', 'high', 'max', 'auto'] as const;
// Built-in chats' Effort row: Off (where the model allows it), then only the levels the model has,
// weakest first. A model with no level list is a plain switch: Off and On ("auto" sends nothing, so the
// model thinks as it does by default). Kept short so even six options fit the menu's width.
const LEVEL_LABEL: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };
function nativeEffortTabs(e: { levels: readonly string[]; canTurnOff: boolean }): { id: string; label: string }[] {
  const off = e.canTurnOff ? [{ id: 'off', label: 'Off' }] : [];
  if (e.levels.length === 0) return [...off, { id: 'auto', label: 'On' }];
  return [...off, ...REASONING_LEVELS.filter((l) => e.levels.includes(l)).map((l) => ({ id: l, label: LEVEL_LABEL[l] }))];
}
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
  provider?: SessionProvider;
  /** Native and Antigravity — the session's current modelId (SessionInfo.model),
   *  which App keeps current across swaps. Used to highlight the active row
   *  reliably even when the persisted session header (sessionsList) is stale
   *  (setBinding is an in-memory swap, not a header rewrite). */
  currentModelId?: string;
  /** Native only — called after a successful setBinding so App can refresh its
   *  record of the session's model (the header pill sources SessionInfo.model). */
  /** A switch went through. WHY the chat is named: the answer can land after the popup moved to another chat, and the model belongs to
   *  the chat it was switched in, never the one on screen by then. */
  onNativeModelChanged?: (modelId: string, sessionId: string) => void;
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
  /** Set while the chat on screen is not running (an inactive chat, before it is continued): a pick is handed here
   *  to be kept for when it is continued, instead of switching a running assistant. */
  onPickForLater?: (c: ModelChoice) => void;
  /** An unopened Antigravity chat: an Effort level is kept for when the chat is continued, not sent (nothing is running). */
  onPickEffortForLater?: (level: string) => void;
  /** The level kept that way, shown on the Effort control until the chat is continued. */
  agyEffortForLater?: string;
}

function ModelPickerPopup({ open, onClose, sessionId, currentModel, onSelectModel, provider, currentModelId, onNativeModelChanged, onNativeSummaryPending, sendPtyCommand, onPickForLater, onPickEffortForLater, agyEffortForLater }: Props) {
  useEscClose(open, onClose);
  // WHY named once, up here: every hook below branches on the chat's engine, and one named pair (rather than a comparison
  // at each site) keeps a new engine from silently taking the built-in chat's or Claude Code's path (provider-native-branches ratchet).
  const isNative = provider === 'native';
  // Antigravity shows ONLY its own model list here, plus its own Effort row: no Fast, no Claude aliases (those are Claude Code PTY commands).
  const isAgy = provider === 'antigravity';
  // WHY here, before any early return: hook order must not depend on `open`. Antigravity's live facts (agy:side-update): see agySide below.
  const agySide = useAgySide(isAgy ? sessionId : null);
  const [fast, setFast] = useState(false);
  const [effort, setEffort] = useState<EffortLevel>('auto');
  // WHY latest-value refs (review of R-1 batch 1): a save that fails late must only undo ITS OWN change. If the
  // person flipped the switch again meanwhile, rolling back would overwrite their newer choice.
  const latestFast = useRef(false);
  const latestEffort = useRef<EffortLevel>('auto');
  const [loaded, setLoaded] = useState(false);
  // A built-in chat's own thinking choices (the host's session record) and what was just picked. The pick is
  // shown at once and dropped when the host's record catches up, so a slow save never makes the row lag.
  const nativeEffort = useNativeEffort(isNative ? sessionId : null);
  const [pickedEffort, setPickedEffort] = useState<ChatEffort | null>(null);
  // Stable handle for the memoised list (above); it always calls the latest applyChoice.
  const applyChoiceRef = useRef<(c: ModelChoice) => Promise<void>>(async () => {});
  const onPickModel = useCallback((c: ModelChoice) => { void applyChoiceRef.current(c); }, []);
  useEffect(() => { setPickedEffort(null); }, [nativeEffort?.chosen, sessionId]);
  // Antigravity's Effort row, the same way (master's row, 2026-12-19): the level just picked shows at once and gives way
  // to agy's own report (agy:side-update) when it lands, or when the chat or its family changes. A refusal puts it back.
  const [pickedAgyLevel, setPickedAgyLevel] = useState<string | null>(null);
  useEffect(() => { setPickedAgyLevel(null); }, [agySide.config?.level?.value, agySide.config?.family.id, sessionId]);
  // WHY a ref of the chat on screen: an answer to a level picked for one chat must not land on another (master's "late answers dropped").
  const liveSessionRef = useRef(sessionId);
  liveSessionRef.current = sessionId;
  /** Whether the popup moved to another chat since a request for `sid` was sent. WHY one helper for every arm (Antigravity family and
   *  level, built-in switch, Summarize and switch): a late answer is about the chat it was asked for, so it must never close, or show its
   *  error or question under, the popup of the chat now on screen. Only a success is still reported, for the chat it was made in. */
  const movedAway = (sid: string) => liveSessionRef.current !== sid;
  // WHY (review, 2026-12-21): the "summarize first?" question and the error line are about the chat they were asked in. When the popup
  // moves to another chat they go with it, even mid-summary: that summary keeps running on its own chat (whose compacting card shows it),
  // and its late answer is handled by movedAway above.
  useEffect(() => { setSwitchPrompt(null); setNativeError(null); }, [sessionId]);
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
  const [catalog, setCatalog] = useState<Array<{ id: string; providerId: string; label: string; agy?: { current?: boolean; levels?: Array<{ value: string; name: string }>; defaultLevel?: string } }>>([]);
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
  // WHY agy too: its error line (a refused family or level) would otherwise still show on the next open.
  useEffect(() => {
    if (!open || (!isNative && !isAgy)) return;
    setNativeSearch('');
    setNativeError(null);
    setNativeSwapping(false);
    setSwitchPrompt(null);
  }, [open, provider]);

  // WHY agy too: its rows come from the same catalog reply, and labelFor() names the current/target model in a failure sentence.
  useEffect(() => {
    if (!open || (!isNative && !isAgy)) return;
    // WHY separately: the provider-name list can take about a second on the first open after launch, and
    // waiting for all three left the menu empty that long. Each part now fills in as soon as it arrives.
    // WHY `stale`: the three answers land separately now, so one meant for a previous open or another chat could land
    // after the next has begun and highlight that chat's model here (review, 2026-12-20). Answers after cleanup are dropped.
    let stale = false;
    window.claude.providers.catalog().catch(() => []).then((cat) => { if (!stale) setCatalog(Array.isArray(cat) ? cat : []); });
    window.claude.providers.list().catch(() => []).then((list) => {
      if (stale) return;
      const labels: Record<string, string> = {};
      if (Array.isArray(list)) for (const p of list) if (p?.id) labels[p.id] = p.label ?? p.id;
      setProviderLabels(labels);
    });
    (window.claude.native.sessionsList?.() ?? Promise.resolve([])).catch(() => []).then((sessions) => {
      if (stale) return;
      // Current binding for the highlighted row — sessionsList carries the
      // per-session header binding keyed by sessionId.
      const row = Array.isArray(sessions) ? sessions.find((s: any) => s?.sessionId === sessionId) : null;
      const b = row?.binding;
      setNativeBinding(b && b.providerId && b.modelId ? { providerId: b.providerId, modelId: b.modelId } : null);
    }).catch(() => {});
    return () => { stale = true; };
  }, [open, provider, sessionId, reload]);

  // Load persisted state when opening. We don't live-sync with external changes
  // (Claude Code doesn't broadcast these); the popup is the source of truth
  // for the local session's view.
  useEffect(() => {
    if (!open) return;
    setLoaded(false);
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
    if (onPickForLater) {
      onPickForLater(c);
      // The same rule as a live switch: max effort only exists on the top models.
      if (c.runtime === 'claude' && effort === 'max' && !MAX_EFFORT_MODELS.includes(c.alias as ModelAlias)) updateEffort('auto');
      onClose();
      return;
    }
    if (c.runtime === 'claude') {
      handleModelSelect(c.alias as ModelAlias);
      onClose();
      return;
    }
    if (c.runtime === 'antigravity') {
      // WHY no choice to apply for the stand-in row: it means "agy's own default", which is what the chat already runs when no list is known.
      if (!c.modelId || !sessionId) { onClose(); return; }
      const sid = sessionId;
      setNativeError(null);
      setNativeSwapping(true);
      // The same channel native uses (native:switch-model); main routes an Antigravity chat to set_config_option (the FAMILY; the level is left to agy). Allowed mid-turn.
      const done: NativeSwitchResult = await window.claude.native.switchModel(sid, { providerId: 'antigravity', modelId: c.modelId }, false)
        .catch((err: any): NativeSwitchResult => ({ status: 'failed', reason: 'error', detail: err?.message ?? String(err) }));
      setNativeSwapping(false);
      // WHY dropped, as the Effort row's answers are: the popup moved to another chat meanwhile, so a failure sentence here would sit under
      // the other chat's list. A success is still told to the app, naming the chat it was switched in (so the model lands there, never on
      // the chat now on screen), but the popup, now the other chat's, is left open.
      if (movedAway(sid)) { if (done.status === 'switched') onNativeModelChanged?.(c.modelId, sid); return; }
      if (done.status === 'switched') { onNativeModelChanged?.(c.modelId, sid); onClose(); return; }
      setPickerEpoch((n) => n + 1); // the shared picker folded its list on the pick; reopen it under the message
      // Never close on failure: closing reads as "changed", and it did not. Agy's own words ride in `detail`.
      setNativeError(done.status === 'failed'
        ? switchFailureMessage(done.reason, labelFor(currentModelId), labelFor(c.modelId), done.detail)
        : switchFailureMessage('error', labelFor(currentModelId), labelFor(c.modelId)));
      return;
    }
    setNativeError(null);
    setNativeSwapping(true);
    // Pinned, as in the Antigravity arm: the answer belongs to the chat the pick was made in.
    const switchSid = sessionId!;
    // U11: the fit-checked switch. A chat the chosen model cannot hold is not
    // switched; the answer is a question for the user instead.
    const result = await requestSwitch(c, false, switchSid);
    setNativeSwapping(false);
    // The same guard as the Antigravity arm: moved to another chat, so no close, no error line, no "summarize first?" question here.
    if (movedAway(switchSid)) { if (result.status === 'switched') onNativeModelChanged?.(c.modelId, switchSid); return; }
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
    onNativeModelChanged?.(c.modelId, switchSid);
    onClose();
  };

  applyChoiceRef.current = applyChoice;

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
      onNativeModelChanged?.(prompt.choice.modelId, sid);
      // Moved to another chat meanwhile: the popup is that chat's now, so it stays open.
      if (!movedAway(sid)) onClose();
      return;
    }
    if (switchAbandoned.current) return;
    // Moved to another chat meanwhile: this chat's failure is not shown under the other chat's popup (its compacting card already ended).
    if (movedAway(sid)) { setSwitchPrompt(null); return; }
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

  const applyFast = (v: boolean) => {
    // Forward to Claude Code via PTY first, guarded (pending-prompt gate) —
    // a raw sendInput while CC shows an interactive prompt would answer the
    // live Ink menu instead of running /fast. Refusing BEFORE the optimistic
    // state writes keeps the toggle truthful when the command never reached
    // CC. Mirrors the guarded /model path in App.onSelectModel.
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

  // Built-in chats: choose how hard THIS chat's model thinks. Only what the model supports can be picked;
  // the host keeps it per chat and the next step uses it. A failed save puts the row back and says so.
  const updateNativeEffort = (level: ChatEffort) => {
    if (!sessionId) return;
    const before = pickedEffort ?? nativeEffort?.chosen ?? 'auto';
    setPickedEffort(level);
    Promise.resolve(window.claude.native.setEffort(sessionId, level)).then((r: any) => {
      if (r?.status === 'failed') throw new Error(r.detail ?? 'The chat did not accept the change.');
    }).catch((cause: unknown) => {
      setPickedEffort(before);
      reportFailure({ what: 'save the thinking level', cause, where: 'ModelPickerPopup.updateNativeEffort', show: 'toast' });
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

  // Antigravity's live facts (agy:side-update `config`): the family and level agy reports for THIS chat, and the levels that family offers.
  // WHY agy's own report first, then the chosen id, then agy's default row: before the user chooses, the chat runs agy's default family,
  // which agy's list marks `current` (and agy's own report says so too).
  const agyModelId = agySide.config?.family.id ?? currentModelId ?? catalog.find((m) => m.providerId === 'antigravity' && m.agy?.current)?.id;
  const agyValue: ModelChoice = agyModelId ? { runtime: 'antigravity', modelId: agyModelId } : { runtime: 'antigravity' };
  // The Effort control's levels: agy's own report; before it arrives, the catalog's levels for the family the chat is on (and agy's default level).
  const agyRow = catalog.find((m) => m.providerId === 'antigravity' && m.id === agyModelId);
  const agyLevels = agySide.config?.levels ?? agyRow?.agy?.levels ?? [];
  // WHY the kept level first (review fix): on an unopened chat nothing reports a level yet, so the one picked for later is what the control shows.
  const agyLevel = agyEffortForLater ?? (agySide.config ? agySide.config.level?.value : agyRow?.agy?.current ? agyRow.agy.defaultLevel : undefined);

  /** Set agy's thinking level through the same channel as the family (binding.effort; main routes it to thought_level). Allowed mid-turn. */
  const applyAgyEffort = async (level: string) => {
    if (!sessionId || level === (pickedAgyLevel ?? agyLevel)) return;
    // WHY (review fix): an unopened chat has nothing running to tell (switchModel on its placeholder id failed with an error); keep it instead.
    if (onPickEffortForLater) { onPickEffortForLater(level); return; }
    const sid = sessionId;
    setNativeError(null);
    setPickedAgyLevel(level);
    const done: NativeSwitchResult = await window.claude.native.switchModel(sid, { providerId: 'antigravity', modelId: '', effort: level }, false)
      .catch((err: any): NativeSwitchResult => ({ status: 'failed', reason: 'error', detail: err?.message ?? String(err) }));
    // The popup moved to another chat meanwhile: this answer is not about the chat on screen (its own pick was reset with the switch).
    if (movedAway(sid)) return;
    // Stay open on success: agy's own update (sent before this answer, host.setEffort) already shows the level. Closing the menu before the
    // answer keeps the pick (the popup stays mounted while closed), so a reopen shows it until the answer lands. A refusal puts the row back
    // and shows agy's words.
    // WHY the pick also ends on success: when agy accepts without reporting (its process is not running, so the level is kept for the next
    // start; or agy kept its old level), the row must show what agy reports, as the status bar chip does, not a level it never confirmed.
    setPickedAgyLevel((cur) => (cur === level ? null : cur));
    if (done.status === 'switched') return;
    setNativeError(done.status === 'failed' ? done.detail ?? 'Antigravity could not change the effort.' : 'Antigravity could not change the effort.');
  };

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
        aria-label={isNative || isAgy ? 'Model' : 'Model and effort'}
        className="fixed flex flex-col rounded-lg"
        style={{ ...menuPos, width: 'min(24rem, 92vw)' }}
      >
        <ScreenMark name="chat/model-picker" />
        {!loaded ? (
          <LoadingState what="models" />
        ) : (
          <>
            <div className="p-3 pb-2">
              <QuietModelPicker
                key={pickerEpoch}
                value={isAgy ? agyValue : isNative ? nativeValue : (currentModel ? { runtime: 'claude', alias: currentModel } : null)}
                onSelect={onPickModel}
                includeClaude={!isNative && !isAgy}
                includeNative={isNative}
                includeAntigravity={isAgy}
                runsOn="host" // the conversation lives on the computer; a phone switching its model is executed there
                defaultOpen
                layout="flat"
                pinSelectedToTop
                hideSearch={!isNative}
                onManageModels={openModelProviders}
              />
              {/* FieldError: the design guide's error line */}
              {nativeError && <FieldError as="p" className="mt-2">{nativeError}</FieldError>}
              {nativeSwapping && <p className="text-xs text-fg-muted mt-2">Switching…</p>}
            </div>

            {/* Built-in chats: the Effort row. Only the levels THIS model has are listed (Destin, 2026-12-19:
                "only display the levels actually supported for any individual model"), Off only where the
                model can stop thinking, and no "Auto": a new chat shows the level it really uses highlighted
                (the host reports it). A model with no levels, only on/off, gets "Off" and "On". */}
            {isNative && nativeEffort && (nativeEffort.levels.length > 0 || nativeEffort.canTurnOff) && (
              <div className="px-3 pt-1 pb-3 space-y-1.5">
                <span className="block text-xs font-medium text-fg">Effort</span>
                <SegmentedTabs
                  variant="nested"
                  snug
                  aria-label="Effort"
                  value={pickedEffort ?? nativeEffort.chosen}
                  onChange={(id) => updateNativeEffort(id as ChatEffort)}
                  tabs={nativeEffortTabs(nativeEffort)}
                />
              </div>
            )}

            {/* Effort and Fast: Claude Code only (see above). WHY plain, not
                cards (ui-model-picker-3#MP3-1: "i liked effort being a bare
                header"; no explanation line, no lightning bolt): each is a bare
                heading straight on the menu, the same weight for both, like the
                rows above them. Fast mode keeps the shared switch row (its plain
                `header` form, no icon) so its switch sits where every switch does. */}
            {/* Antigravity's Effort: the SAME control as Claude's, built from the current family's own levels in agy's own words. No Auto and no
                Fast (agy has neither); a family with no levels (the Orchestrators) shows no Effort at all. */}
            {isAgy && agyLevels.length > 0 && (
              <div className="px-3 pt-1 pb-3">
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-fg">Effort</span>
                  {/* WHY snug, like the built-in chats' row: each tab as wide as its word, so the family's whole level list fits without scrolling. */}
                  <SegmentedTabs
                    variant="nested"
                    snug
                    aria-label="Effort"
                    value={pickedAgyLevel ?? agyLevel ?? ''}
                    onChange={(id) => { void applyAgyEffort(id); }}
                    tabs={agyLevels.map((l) => ({ id: l.value, label: l.name }))}
                  />
                </div>
              </div>
            )}

            {!isNative && !isAgy && (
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
