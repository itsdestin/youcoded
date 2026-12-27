// The relaunch controls (model picker, launch switches, Resume), shared by the Resume browser and
// the Projects preview so they can't drift.
import { openModelSettings } from './model/ChooseHowPowered';
import { useEffect, useState, useRef } from 'react';
import type React from 'react';
import { Button, Toggle } from './ui';
import ModelPicker, { type ModelChoice } from './model/ModelPicker';
import { SkipPermissionsInfoTooltip } from './SkipPermissionsInfoTooltip';
import { SkipPermissionsCaption } from './SkipPermissionsCaption';
import { useFirstTimeGate } from './FirstTimeWarning';
import type { PastSession } from '../../shared/types';
import type { ModelBinding } from '../../shared/provider-types';
import { claudeAliasForModelId } from '../../shared/model-ids';
import { isClaudeCode } from '../../shared/session-capabilities';
import { getCapabilities } from '../platform';
import { noteSkipChoice } from '../state/skip-choice';
import { keepModelPick } from './mesh/model-ask';
import { stopOpening, useOpening } from './mesh/chat-opening';
import { meshKindOf } from '../../shared/mesh-chat-kind';

/** App's resume entry point. `false` = did not launch; the caller stays open. */
export type ResumeHandler = (
  sessionId: string, projectSlug: string, projectPath: string, model: string, dangerous: boolean,
  launchInNewWindow?: boolean, provider?: string, nativeBinding?: ModelBinding, savedName?: string,
) => void | boolean | Promise<void | boolean>;

/** Launch choices, held as long as the host is open. */
export function useResumeOptions(defaultModel?: string, skipUnlocked?: boolean) {
  const [model, setModel] = useState<string>(defaultModel || 'sonnet');
  // `skipUnlocked` (Settings) shows the switch; with the unlock off nothing skips.
  const [skipSwitch, setDangerousRaw] = useState(false);
  // WHY remembered apart from the value: an untouched switch must not override the chat's own permission mode (state/skip-choice.ts).
  const [skipChosen, setSkipChosen] = useState(false);
  // What resuming the shown chat will really do with the switch left alone (null = off). Absent = still being read.
  const [own, setOwn] = useState<{ id: string; skip: boolean | null } | null>(null);
  const dangerous = !!skipUnlocked && skipSwitch;
  // WHY one value for the switch, the button and the resume: the screen must show what will happen. undefined = not known yet, so nothing is shown.
  const shown = (s: PastSession): boolean | undefined =>
    !skipUnlocked ? false : skipChosen ? dangerous : own?.id === s.sessionId ? own.skip ?? false : undefined;
  // First-time Skip permissions warning.
  const { gate, dialog } = useFirstTimeGate('skip-permissions');
  // Never auto-launch a native binding. Owned by its conversation, else the next picker won't
  // pre-fill.
  const [binding, setBinding] = useState<{ sessionId: string; binding: ModelBinding } | null>(null);
  const [newWindow, setNewWindow] = useState(false);
  // the chat whose Claude model the person changed in the box (an untouched box shows a default, not a pick)
  const [modelChosen, setModelChosen] = useState<string | null>(null);
  // Keeps the button busy until App answers.
  const [resumingId, setResumingId] = useState<string | null>(null);

  // The row's last model, else the default. Claude Code rows only: a native id may merely contain
  // "claude" (`anthropic/claude-sonnet-4.5`).
  const modelForRow = (s: PastSession): string => {
    const recorded = isClaudeCode(s.provider) ? s.lastUsedModel?.modelId : undefined; // an Antigravity row's id is not a Claude alias
    return (recorded ? claudeAliasForModelId(recorded) : null) || defaultModel || 'sonnet';
  };

  /** Fresh choices for `s`, or app defaults. */
  const resetFor = (s: PastSession | null) => {
    setModel(s ? modelForRow(s) : (defaultModel || 'sonnet'));
    setDangerousRaw(false);
    setSkipChosen(false);
    setNewWindow(false);
    setBinding(null);
    setModelChosen(null);
  };

  const bindingFor = (s: PastSession): ModelBinding | null =>
    (binding && binding.sessionId === s.sessionId ? binding.binding : null);

  const choiceFor = (s: PastSession): ModelChoice | null => {
    if (s.provider === 'native') {
      const b = bindingFor(s);
      return b ? { runtime: 'native', providerId: b.providerId, modelId: b.modelId } : null;
    }
    // Antigravity resumes on its own agent.
    if (s.provider === 'antigravity') return { runtime: 'antigravity' };
    return model ? { runtime: 'claude', alias: model } : null;
  };

  const select = (s: PastSession, c: ModelChoice) => {
    if (c.runtime === 'native') setBinding({ sessionId: s.sessionId, binding: { providerId: c.providerId, modelId: c.modelId } });
    else if (c.runtime === 'claude') { setModel(c.alias); setModelChosen(s.sessionId); }
    // The picker never offers Antigravity (includeAntigravity off).
  };

  /** The model the person's box holds for `s`, if it is theirs to carry into the resume's questions. */
  const pickedFor = (s: PastSession): { binding: ModelBinding } | { model: string } | null => {
    // only a YouCoded chat's row ever holds a binding
    const b = bindingFor(s);
    if (b) return { binding: b };
    return isClaudeCode(s.provider) && modelChosen === s.sessionId ? { model } : null;
  };

  // Turning Skip permissions on warns the first time.
  const choose = (next: boolean) => { setDangerousRaw(next); setSkipChosen(true); };
  const setDangerous = (next: boolean) => (next ? gate(() => choose(true)) : choose(false));

  /** Resolves to whether it launched. Native sessions ignore the Claude model and Skip
   *  permissions; provider and binding route App down the native path. */
  const resume = async (s: PastSession, onResume: ResumeHandler, keep?: string, keepBinding?: ModelBinding): Promise<boolean> => {
    setResumingId(s.sessionId);
    noteSkipChoice(s.sessionId, skipChosen);
    try {
      // Show the saved title while the backend keeps its placeholder for auto-naming.
      const result = await onResume(s.sessionId, s.projectSlug, s.projectPath, keep ?? model, shown(s) ?? dangerous, newWindow, s.provider, bindingFor(s) ?? keepBinding, s.name);
      return result !== false; // undefined (non-awaiting wiring) counts as launched
    } finally {
      setResumingId(null);
    }
  };

  return { pickedFor, choiceFor, select, shown, setOwn, skipUnlocked: !!skipUnlocked, dangerous, setDangerous, newWindow, setNewWindow, bindingFor, resumingId, resume, resetFor, dialog };
}

export type ResumeOptionsApi = ReturnType<typeof useResumeOptions>;

export function ResumeOptionsForm({ session: s, options, onResume, flush, allowNewWindow = true, instead }: {
  /** Mesh only: takes the Resume button's place (the download line of a chat still arriving; owner deck chats-3 D-1). Absent = today's button. */
  instead?: React.ReactNode;
  session: PastSession;
  options: ResumeOptionsApi;
  onResume: () => void;
  /** False where resume always opens a tab (the side panel). */
  allowNewWindow?: boolean;
  /** No top hairline: the host draws its own border. */
  flush?: boolean;
}) {
  // Single-window on remote/Android, whose shim defines openDetached as a no-op.
  const detachAvailable = allowNewWindow && getCapabilities().nativeWindows && typeof window.claude?.detach?.openDetached === 'function';
  const skip = isClaudeCode(s.provider) ? options.shown(s) : false; // a Claude Code switch
  const dangerous = skip === true;
  const { setOwn, skipUnlocked } = options;
  // WHY asked of the computer: it reads the same records the launch does (main/resume-mode-sources.ts).
  useEffect(() => {
    if (!skipUnlocked || !isClaudeCode(s.provider)) return undefined;
    let current = true;
    setOwn(null);
    const read = window.claude?.session?.resumeMode;
    if (!read) { setOwn({ id: s.sessionId, skip: null }); return undefined; }
    read({ sessionId: s.sessionId, projectPath: s.projectPath })
      .then((r) => { if (current) setOwn({ id: s.sessionId, skip: r?.skipPermissions ?? null }); })
      .catch(() => { if (current) setOwn({ id: s.sessionId, skip: null }); /* benign: an older computer or a failed read: the switch shows the default, and an untouched switch still resumes in the chat's own mode */ });
    return () => { current = false; };
  }, [s.sessionId, s.projectPath, s.provider, setOwn, skipUnlocked]);
  // Never resume native with no model binding.
  const nativeNeedsPick = s.provider === 'native' && !options.bindingFor(s);
  // the chat's id as the other screens know it
  const chat = s.mesh?.chatId ?? `${meshKindOf(s.provider)}:${s.sessionId}`;
  const opening = useOpening(chat);
  const busy = options.resumingId === s.sessionId || opening;
  // closing this box (or moving to another chat) calls off a wait that its own button started
  const pressed = useRef(false);
  useEffect(() => () => { if (pressed.current) { pressed.current = false; stopOpening(chat); } }, [chat]);
  // WHY here: every screen with a model box resumes through this button, so whatever the resume has to ask next carries the box's pick
  const press = () => { pressed.current = true; keepModelPick(chat, options.pickedFor(s)); onResume(); };
  // The session whose last model turned out not to be set up here. Said only once the picker has looked, so the
  // line never flashes while the model is still being filled in.
  const [modelMissingFor, setModelMissingFor] = useState<string | null>(null);
  const greyedReason = !nativeNeedsPick ? null
    : !s.lastUsedModel ? 'Pick a model to resume.'
    : modelMissingFor === s.sessionId ? 'Its last model isn’t set up here. Pick one to resume.'
    : null;
  return (
    <div className={flush ? '' : 'border-t border-edge-dim'}>
      <div className="p-3 flex flex-col gap-2">
        {/* Scoped to the row's runtime (resume can't switch). None for Antigravity. */}
        {s.provider !== 'antigravity' && <div onClick={(e) => e.stopPropagation()}>
          {/* No spaced capitals. */}
          <label className="text-xs font-medium text-fg-muted mb-1 block">Model</label>
          <ModelPicker
            // Keyed: the picker pre-fills once per mount.
            key={s.sessionId}
            value={options.choiceFor(s)}
            onSelect={(c) => options.select(s, c)}
            includeClaude={isClaudeCode(s.provider)}
            includeNative={s.provider === 'native'}
          runsOn="host" // resume runs on the computer, which has the engine
            prefill={s.lastUsedModel}
            onPrefillMissed={() => setModelMissingFor(s.sessionId)}
            onManageModels={openModelSettings}
          />
        </div>}

        {/* Claude Code only, once Settings unlocks it. */}
        {isClaudeCode(s.provider) && options.skipUnlocked && (
          <>
            {/* WHY invisible (not removed) while it is read: no wrong value is shown and nothing jumps; Resume still works. */}
            <div className={`flex items-center justify-between ${skip === undefined ? 'invisible' : ''}`}>
              {/* Same words in the aria-label, titles and hints. */}
              <label className="text-xs font-medium text-fg-muted inline-flex items-center">
                Skip permissions
                <SkipPermissionsInfoTooltip />
              </label>
              {/* "danger" tone so themes can restyle the red. */}
              <Toggle checked={dangerous} onChange={options.setDangerous} tone="danger" aria-label="Skip permissions" />
            </div>
            {dangerous && <SkipPermissionsCaption />}
          </>
        )}

        {detachAvailable && (
          <div className="flex items-center justify-between">
            {/* Same words in the aria-label, titles and hints. */}
            <label className="text-xs font-medium text-fg-muted">Launch in new window</label>
            <Toggle checked={options.newWindow} onChange={options.setNewWindow} aria-label="Launch in new window" />
          </div>
        )}

        {greyedReason && <p className="text-2xs text-fg-muted">{greyedReason}</p>}

        {/* Filled danger when skipping permissions. */}
        {instead ?? (
        <Button
          variant={dangerous ? 'danger' : 'primary'}
          size="lg"
          onClick={press}
          disabled={nativeNeedsPick || busy}
          className="w-full py-1.5"
        >
          {busy ? 'Resuming…' : dangerous ? 'Resume (dangerous)' : 'Resume session'}
        </Button>
        )}
      </div>
    </div>
  );
}
