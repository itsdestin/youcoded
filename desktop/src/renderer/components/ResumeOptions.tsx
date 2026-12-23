// The relaunch controls (model picker, launch switches, Resume), shared by the Resume browser and
// the Projects preview so they can't drift.
import { openModelSettings } from './model/ChooseHowPowered';
import { useState } from 'react';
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

/** App's resume entry point. `false` = did not launch; the caller stays open. */
export type ResumeHandler = (
  sessionId: string, projectSlug: string, projectPath: string, model: string, dangerous: boolean,
  launchInNewWindow?: boolean, provider?: string, nativeBinding?: ModelBinding, savedName?: string,
) => void | boolean | Promise<void | boolean>;

/** Launch choices, held as long as the host is open. */
export function useResumeOptions(defaultModel?: string, skipUnlocked?: boolean) {
  const [model, setModel] = useState<string>(defaultModel || 'sonnet');
  // `skipUnlocked` (Settings) shows the switch, which starts off; with the unlock off nothing skips.
  const [skipSwitch, setDangerousRaw] = useState(false);
  const dangerous = !!skipUnlocked && skipSwitch;
  // First-time Skip permissions warning.
  const { gate, dialog } = useFirstTimeGate('skip-permissions');
  // Never auto-launch a native binding. Owned by its conversation, else the next picker won't
  // pre-fill.
  const [binding, setBinding] = useState<{ sessionId: string; binding: ModelBinding } | null>(null);
  const [newWindow, setNewWindow] = useState(false);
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
    setNewWindow(false);
    setBinding(null);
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
    else if (c.runtime === 'claude') setModel(c.alias);
    // The picker never offers Antigravity (includeAntigravity off).
  };

  // Turning Skip permissions on warns the first time.
  const setDangerous = (next: boolean) => (next ? gate(() => setDangerousRaw(true)) : setDangerousRaw(false));

  /** Resolves to whether it launched. Native sessions ignore the Claude model and Skip
   *  permissions; provider and binding route App down the native path. */
  const resume = async (s: PastSession, onResume: ResumeHandler): Promise<boolean> => {
    setResumingId(s.sessionId);
    try {
      // Show the saved title while the backend keeps its placeholder for auto-naming.
      const result = await onResume(s.sessionId, s.projectSlug, s.projectPath, model, dangerous, newWindow, s.provider, bindingFor(s) ?? undefined, s.name);
      return result !== false; // undefined (non-awaiting wiring) counts as launched
    } finally {
      setResumingId(null);
    }
  };

  return { choiceFor, select, skipUnlocked: !!skipUnlocked, dangerous, setDangerous, newWindow, setNewWindow, bindingFor, resumingId, resume, resetFor, dialog };
}

export type ResumeOptionsApi = ReturnType<typeof useResumeOptions>;

export function ResumeOptionsForm({ session: s, options, onResume, flush, allowNewWindow = true }: {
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
  const dangerous = isClaudeCode(s.provider) && options.dangerous; // a Claude Code switch
  // Never resume native with no model binding.
  const nativeNeedsPick = s.provider === 'native' && !options.bindingFor(s);
  const busy = options.resumingId === s.sessionId;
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
            <div className="flex items-center justify-between">
              {/* Same words in the aria-label, titles and hints. */}
              <label className="text-xs font-medium text-fg-muted inline-flex items-center">
                Skip permissions
                <SkipPermissionsInfoTooltip />
              </label>
              {/* "danger" tone so themes can restyle the red. */}
              <Toggle checked={options.dangerous} onChange={options.setDangerous} tone="danger" aria-label="Skip permissions" />
            </div>
            {options.dangerous && <SkipPermissionsCaption />}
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
        <Button
          variant={dangerous ? 'danger' : 'primary'}
          size="lg"
          onClick={onResume}
          disabled={nativeNeedsPick || busy}
          className="w-full py-1.5"
        >
          {busy ? 'Resuming…' : dangerous ? 'Resume (dangerous)' : 'Resume session'}
        </Button>
      </div>
    </div>
  );
}
