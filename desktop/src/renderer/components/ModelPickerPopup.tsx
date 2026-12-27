import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { memoWhileClosed } from './memo-while-closed';
import { createPortal } from 'react-dom';
import type { ModelAlias } from './StatusBar';
import { useEscClose } from '../hooks/use-esc-close';
import { Button, Callout, Dialog, FieldError, Toggle, LoadingState, OneJobCard, OneJobText, SegmentedTabs, SettingRow } from './ui';
import { OverlayPanel } from './overlays/Overlay';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import { openModelSettings } from './model/ChooseHowPowered';
import ModelSwitchPrompt, { switchFailureMessage, type ModelSwitchPromptState } from './ModelSwitchPrompt';
import type { NativeSwitchResult, SessionProvider } from '../../shared/types';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { reportFailure } from '../utils/report-failure';
import { plainMessage } from '../utils/ipc-error';
import { getWatchState, useWatchState } from '../state/watch-state';
import { useAgySide } from '../state/agy-side-store';
import { useNativeEffort } from '../hooks/useNativeSessionUsage';
import { REASONING_LEVELS, type ChatEffort } from '../../shared/reasoning-types';

// Memoised: an Effort click re-renders this popup and the unchanged model list
// made each click lag. `value` is compared by content (a fresh object per render).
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

// Model + effort + fast picker (/model, /fast, /effort). Effort and fast are
// local state (Claude Code does not transcribe them), forwarded to the PTY.

const EFFORT_LEVELS = ['low', 'medium', 'high', 'max', 'auto'] as const;
// Built-in chats' Effort row: Off (where allowed), then only the model's levels,
// weakest first. No level list means a plain Off / On switch.
const LEVEL_LABEL: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };
function nativeEffortTabs(e: { levels: readonly string[]; canTurnOff: boolean }): { id: string; label: string }[] {
  const off = e.canTurnOff ? [{ id: 'off', label: 'Off' }] : [];
  if (e.levels.length === 0) return [...off, { id: 'auto', label: 'On' }];
  return [...off, ...REASONING_LEVELS.filter((l) => e.levels.includes(l)).map((l) => ({ id: l, label: LEVEL_LABEL[l] }))];
}
type EffortLevel = typeof EFFORT_LEVELS[number];

// Claude Code rejects `max` elsewhere. Keep in sync with the disable gate and
// the downgrade on switch below.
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
  /** A switch went through. The chat is named: the answer can land after the popup moved to another chat. */
  onNativeModelChanged?: (modelId: string, sessionId: string) => void;
  /** Native only: raise or drop the chat's "compacting"
   *  and its marker lands when it commits. App owns the reducer dispatch. */
  onNativeSummaryPending?: (sessionId: string, pending: boolean, operationId: string) => void;
  /** Guarded PTY sender: while a prompt is pending, a raw send would answer
   *  its menu instead of running the command. Returns false when refused. */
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
  // Name each engine once: a new engine must not silently take another's path.
  const isNative = provider === 'native';
  // Antigravity shows ONLY its own model list here, plus its own Effort row: no Fast, no Claude aliases (those are Claude Code PTY commands).
  const isAgy = provider === 'antigravity';
  // Before any early return: hook order must not depend on `open`.
  const agySide = useAgySide(isAgy ? sessionId : null);
  const [fast, setFast] = useState(false);
  const [effort, setEffort] = useState<EffortLevel>('auto');
  // A save that fails late must only undo ITS OWN change.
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
  // Antigravity's Effort row: the picked level shows at once and gives way to
  // agy's own report, or when the chat or family changes. A refusal puts it back.
  const [pickedAgyLevel, setPickedAgyLevel] = useState<string | null>(null);
  useEffect(() => { setPickedAgyLevel(null); }, [agySide.config?.level?.value, agySide.config?.family.id, sessionId]);
  // A level picked for one chat must not land on another.
  const liveSessionRef = useRef(sessionId);
  liveSessionRef.current = sessionId;
  /** Whether the popup moved to another chat since a request for `sid` was sent: a late answer
   *  must never close, or show under, the popup of the chat now on screen. */
  const movedAway = (sid: string) => liveSessionRef.current !== sid;
  // The switch question and error line belong to the chat they were asked in;
  // a running summary continues there.
  useEffect(() => { setSwitchPrompt(null); setNativeError(null); }, [sessionId]);
  // Enabling fast mode is a paid action (API billing, not Pro/Max subscription) —
  // gate behind an explicit confirmation popup so it can't be flipped accidentally.
  const [fastConfirmOpen, setFastConfirmOpen] = useState(false);
  // Closes on an outside press, except on the chip that opened it, the portaled
  // filter popover, or a dialog this menu opened.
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
  const [nativeBinding, setNativeBinding] = useState<{ providerId: string; modelId: string } | null>(null);
  // A chat another device runs: the models listed are that device's. Null until it has answered.
  const watch = useWatchState(sessionId ?? '');
  const onHost = (isNative || isAgy) && !!watch;
  const [hostLists, setHostLists] = useState<{ providers: any[]; catalog: any[] } | null>(null);
  // WHY closed, not shown: with that device off nothing here can be switched (the chip is dimmed; /model lands here too).
  const hostOff = !!watch && watch.state === 'host-offline';
  useEffect(() => { if (open && hostOff) onClose(); }, [open, hostOff, onClose]);
  // Inline error when a model swap (setBinding) fails — the popup stays open so
  // the user knows the swap did NOT take effect (don't close as if it succeeded).
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [nativeSwapping, setNativeSwapping] = useState(false);
  // The chosen model this chat is too long for, and where the question is.
  // A ref mirrors "closed while summarizing" so the late IPC answer knows the
  // user already chose to stay.
  const [switchPrompt, setSwitchPrompt] = useState<{ choice: Extract<ModelChoice, { runtime: 'native' }>; state: ModelSwitchPromptState } | null>(null);
  const switchAbandoned = useRef(false);
  // Screenshot entries for the children; the popup registers in shoot-app-screens.ts.
  useScreenOpen('chat/model-picker/fast-mode', () => setFastConfirmOpen(true));
  useScreenOpen('chat/model-picker/switch-model', () => setSwitchPrompt({ choice: { runtime: 'native', providerId: 'local', modelId: 'llama3.1:8b' }, state: { kind: 'ask' } }));
  // The shared picker folds its list on every pick. When the switch does NOT
  // happen, remount it, or the dialog is an empty box.
  const [pickerEpoch, setPickerEpoch] = useState(0);

  // Re-fetch when a download lands while the popup is open (the download push;
  // nothing sends `engine.onModelsChanged`).
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const off = window.claude?.models?.onDownloadProgress?.((p: { state?: string }) => {
      if (p?.state === 'done') setReload((n) => n + 1);
    });
    return () => { off?.(); };
  }, []);

  // Reset on OPEN only, apart from the fetch effect: that also re-runs on a
  // download and would erase the typed search.
  useEffect(() => {
    if (!open || (!isNative && !isAgy)) return;
    setNativeError(null);
    setNativeSwapping(false);
    setSwitchPrompt(null);
  }, [open, provider]);

  // agy too: its rows come from this catalog, and labelFor() reads it.
  useEffect(() => {
    if (!open || (!isNative && !isAgy)) return;
    // Destin, watching deck W-13: full parity. A chat another device runs is switched on THAT device, so the list shown is the models that device has (its providers), never this device's own.
    if (sessionId && getWatchState(sessionId)) {
      let live = true;
      let again: ReturnType<typeof setTimeout> | undefined;
      setHostLists(null);
      const ask = (): void => void window.claude.mesh?.watchCall?.(sessionId, 'models:available').then((r) => {
        // no answer = still loading and asked again, never this device's list passed off as the other's
        if (!live) return;
        if (!r.ok) { again = setTimeout(ask, 3000); return; }
        const m = r.result as { native?: Array<{ providerId: string; modelId: string; label: string }>; providerLabels?: Record<string, string>; providerTypes?: Record<string, string>; binding?: { providerId: string; modelId: string } | null } | null;
        const rows = (m?.native ?? []).map((x) => ({ id: x.modelId, providerId: x.providerId, label: x.label }));
        setCatalog(rows);
        setNativeBinding(m?.binding ?? null);
        setHostLists({ catalog: rows, providers: [...new Set(rows.map((x) => x.providerId))].map((id) => ({ id, label: m?.providerLabels?.[id] ?? id, type: m?.providerTypes?.[id] ?? '', ready: true })) });
      });
      ask();
      return () => { live = false; clearTimeout(again); };
    }
    // The provider list can take a second on first launch, so each part fills in
    // as it arrives; `stale` drops answers for a previous open or chat.
    let stale = false;
    window.claude.providers.catalog().catch(() => []).then((cat) => { if (!stale) setCatalog(Array.isArray(cat) ? cat : []); });
    (window.claude.native.sessionsList?.() ?? Promise.resolve([])).catch(() => []).then((sessions) => {
      if (stale) return;
      // Current binding for the highlighted row — sessionsList carries the
      // per-session header binding keyed by sessionId.
      const row = Array.isArray(sessions) ? sessions.find((s: any) => s?.sessionId === sessionId) : null;
      const b = row?.binding;
      setNativeBinding(b && b.providerId && b.modelId ? { providerId: b.providerId, modelId: b.modelId } : null);
    }).catch(() => {});
    return () => { stale = true; };
  }, [open, provider, sessionId, reload, watch?.state]);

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
    const api = window.claude.modes;
    if (!api) {
      setLoaded(true);
      return;
    }
    // WHY the chat's id: Fast mode and effort are per chat (2026-12-18); without it a chat would show the device's last choice instead of its own.
    api.get(sessionId ? { sessionId } : undefined).then((m) => {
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

  /** One entry point for every runtime. The list is already scoped to the
   *  session's runtime; the other arm is written out so a scoping bug
   *  mis-renders rather than mis-dispatches. */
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
      // No choice for the stand-in row: it is agy's default, which already runs.
      if (!c.modelId || !sessionId) { onClose(); return; }
      const sid = sessionId;
      setNativeError(null);
      setNativeSwapping(true);
      // The same channel native uses (native:switch-model); main routes an Antigravity chat to set_config_option (the FAMILY; the level is left to agy). Allowed mid-turn.
      const done: NativeSwitchResult = await window.claude.native.switchModel(sid, { providerId: 'antigravity', modelId: c.modelId }, false)
        .catch((err: any): NativeSwitchResult => ({ status: 'failed', reason: 'error', detail: plainMessage(err) }));
      setNativeSwapping(false);
      // Moved chats: report a success for the chat switched; leave the popup alone.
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
    // Pinned to the chat the pick was made in.
    const switchSid = sessionId!;
    // The fit-checked switch: a chat too long for the chosen model is not
    // switched; the answer is a question for the user instead.
    const result = await requestSwitch(c, false, switchSid);
    setNativeSwapping(false);
    // Moved chats: no close, error line or question here.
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
      return { status: 'failed', reason: 'error', detail: plainMessage(err) };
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
    // The wait card belongs to this request, not whichever summary arrives next.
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
    const api = window.claude.modes;
    // A failed save rolls the switch back and says so.
    Promise.resolve(api?.set({ fast: v, ...(sessionId ? { sessionId } : {}) })).catch((cause: unknown) => {
      if (latestFast.current === v) {
        latestFast.current = !v; setFast(!v);
        // Claude Code already got `/fast <v>`; send the opposite.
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
    const api = window.claude.modes;
    // Roll back and say so, as applyFast.
    Promise.resolve(api?.set({ effort: level, ...(sessionId ? { sessionId } : {}) })).catch((cause: unknown) => {
      if (latestEffort.current === level) {
        latestEffort.current = before; setEffort(before);
        // Put Claude Code back on the level shown.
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


  // agy's own report first, then the chosen id, then agy's default row (what the
  // chat runs before a choice is made).
  const agyModelId = agySide.config?.family.id ?? currentModelId ?? catalog.find((m) => m.providerId === 'antigravity' && m.agy?.current)?.id;
  const agyValue: ModelChoice = agyModelId ? { runtime: 'antigravity', modelId: agyModelId } : { runtime: 'antigravity' };
  // agy's reported levels; until then, the catalog's levels for this family.
  const agyRow = catalog.find((m) => m.providerId === 'antigravity' && m.id === agyModelId);
  const agyLevels = agySide.config?.levels ?? agyRow?.agy?.levels ?? [];
  // An unopened chat reports no level, so the one picked for later shows.
  const agyLevel = agyEffortForLater ?? (agySide.config ? agySide.config.level?.value : agyRow?.agy?.current ? agyRow.agy.defaultLevel : undefined);

  /** Set agy's thinking level through the same channel as the family (binding.effort; main routes it to thought_level). Allowed mid-turn. */
  const applyAgyEffort = async (level: string) => {
    if (!sessionId || level === (pickedAgyLevel ?? agyLevel)) return;
    // An unopened chat has nothing running to tell; keep the level instead.
    if (onPickEffortForLater) { onPickEffortForLater(level); return; }
    const sid = sessionId;
    setNativeError(null);
    setPickedAgyLevel(level);
    const done: NativeSwitchResult = await window.claude.native.switchModel(sid, { providerId: 'antigravity', modelId: '', effort: level }, false)
      .catch((err: any): NativeSwitchResult => ({ status: 'failed', reason: 'error', detail: plainMessage(err) }));
    // The popup moved to another chat meanwhile: this answer is not about the chat on screen (its own pick was reset with the switch).
    if (movedAway(sid)) return;
    // Stay open on success: agy's update already shows the level. The pick ends
    // even then, because agy can accept without reporting and the row must not
    // show a level it never confirmed.
    setPickedAgyLevel((cur) => (cur === level ? null : cur));
    if (done.status === 'switched') return;
    setNativeError(done.status === 'failed' ? done.detail ?? 'Antigravity could not change the effort.' : 'Antigravity could not change the effort.');
  };

  /** The session's current model: the live bound id wins over the persisted
   *  header binding, and the provider comes from the catalog, since the stored
   *  binding may name another model. */
  const nativeValue: ModelChoice | null = (() => {
    const modelId = currentModelId ?? nativeBinding?.modelId;
    if (!modelId) return null;
    // EMPTY provider id, not null: the picker then prints the raw model id rather
    // than "Choose a model…".
    const providerId = catalog.find((m) => m.id === modelId)?.providerId ?? nativeBinding?.providerId ?? '';
    return { runtime: 'native', providerId, modelId };
  })();

  // Just above the status bar's model chip, else bottom-left. Measured once per open.
  const chip = typeof document !== 'undefined' ? document.querySelector('[data-model-chip]')?.getBoundingClientRect() : undefined;
  const menuPos: React.CSSProperties = chip
    ? { left: Math.max(8, Math.min(chip.left, window.innerWidth - 392)), bottom: window.innerHeight - chip.top + 6, maxHeight: chip.top - 16 }
    : { left: 12, bottom: 40 };

  // "max" effort is top-tier-only (Opus 1M + Fable); disable the button otherwise.
  const maxAllowed = currentModel != null && MAX_EFFORT_MODELS.includes(currentModel);

  return createPortal(
    // Overlay layer L2 — theme-driven scrim/surface via Scrim/OverlayPanel.
    <>
      {/* A menu above the model chip, not a centred popup; nothing dims. */}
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
        {!loaded || (onHost && !hostLists) ? (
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
                hideSearch={!isNative}
                onManageModels={onHost ? undefined : openModelSettings}
                hostLists={onHost ? hostLists! : undefined}
              />
              {/* FieldError: the design guide's error line */}
              {nativeError && <FieldError as="p" className="mt-2">{nativeError}</FieldError>}
              {nativeSwapping && <p className="text-xs text-fg-muted mt-2">Switching…</p>}
            </div>

            {/* Only the levels THIS model has; Off only where it can stop thinking; no "Auto". */}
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

            {/* Effort and Fast are Claude Code only here; no card around them, both the same weight. */}
            {/* Antigravity's Effort: the current family's own levels; no Auto, no Fast. */}
            {isAgy && agyLevels.length > 0 && (
              <div className="px-3 pt-1 pb-3">
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-fg">Effort</span>
                  {/* Snug tabs, so the whole level list fits without scrolling. */}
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

            {/* The list holds only this chat's engine, so say where the others are. */}
            <p className="px-3 pb-3 text-3xs text-fg-muted">For other models, start a new chat.</p>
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
            title="Turn on Fast mode?"
            screen="chat/model-picker/fast-mode"
          >
            {/* The shared one-job layout; no badge or glyph. */}
            <OneJobCard actions={<>
              {/* The fixed orange "charge" button. */}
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

// The shell keeps this mounted; memoWhileClosed skips re-renders while closed.
export default memoWhileClosed(ModelPickerPopup);
