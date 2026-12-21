import { useCallback, useEffect, useRef, useState } from 'react';
import FolderSwitcher from '../FolderSwitcher';
import { Button, FieldError, Toggle } from '../ui';
import { SkipPermissionsCaption } from '../SkipPermissionsCaption';
import ModelPicker, { type ModelChoice } from '../model/ModelPicker';
import {
  NativeExtras, defaultRuntime, loadLastBinding, persistLastBinding, useNativeBinding, usePreset,
  type Binding, type Runtime,
} from '../RuntimeBinding';
import { AgyNoticeDeclined, createWithAgyNotice } from '../../state/agy-notice';
import { buildSessionCreateArgs } from '../../../shared/session-create-args';
import { AgyStartError } from '../AgyStartError';
import { agyErrorCopy } from '../../utils/agy-error-copy';

interface Props {
  /** Invoked with the new session id after session.create resolves. `info` is
   *  the whole SessionInfo, for a host that adopts the session itself (the
   *  main window's Pages dialog goes through App.adoptCreatedSession). */
  onCreated: (sessionId: string, info: unknown) => void;
  /** User-initiated dismissal (Cancel button, Escape, click-away). */
  onCancel: () => void;
  /** Text waiting in the composer when the conversation opens — not sent.
   *  Pages' "Create a page" starts the page-builder this way. */
  initialInput?: string;
  /** Start on this folder instead of the saved default (editing a project
   *  page starts in that project). */
  initialCwd?: string;
  /** Passed to FolderSwitcher when the host HAS a Project View to send people
   *  to; the buddy window leaves it off (see the WHY at the render site). */
  onManageProjects?: () => void;
  /** Button size: the buddy window is 320px wide and uses `sm`; the main
   *  window's dialogs stack full-width `md` actions. */
  size?: 'sm' | 'md';
}

/**
 * Shared new-session form, used in two places:
 *   1. BuddyWelcome expanded state (the buddy chat with no active session)
 *   2. PageCreateDialog (Pages → Create a page)
 * The buddy's own "New session" with a session open comes from SessionStrip, as in the main window.
 *
 * WHY THE 2026-09-10 REWRITE. This form used to be a hand-copy of the welcome
 * form's fields, and its own comment pointed at App.tsx line numbers that had
 * drifted ~2,000 lines. In the gap the main form replaced its four-alias button
 * row with <ModelPicker>, its hand-rolled 32x18 red track with <Toggle
 * tone="danger">, and its inline-styled buttons with <Button>. The buddy kept
 * all three hand-rolled, so its Skip permissions track was a literal #DD4444
 * that no theme pack could restyle — and, worse, it hardcoded provider
 * 'claude'. ChatGPT and local models were unreachable from the floater, and a
 * saved non-Claude default was silently swapped for Claude Sonnet with nothing
 * on screen saying so.
 *
 * The fix is to hand-copy NOTHING. Every control here is the shared component
 * the main form uses, the runtime is DERIVED from the model pick through the
 * same useNativeBinding/usePreset hooks, and the create payload is built by
 * shared/session-create-args.ts. Only the wrapper layout is buddy-specific,
 * because the window is 320px wide.
 */
export function BuddyNewSessionForm({ onCreated, onCancel, initialInput, initialCwd, onManageProjects, size = 'sm' }: Props) {
  const [cwd, setCwd] = useState('');
  const [dangerous, setDangerous] = useState(false);
  const [model, setModel] = useState<string>('sonnet');
  // Antigravity's own model id (undefined = its default). Apart from the Claude alias, so neither can ride into the other's create.
  const [agyModel, setAgyModel] = useState<string | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Runtime + native binding, exactly as both main-window forms do it. `active`
  // is true because this component only exists while its form is open — the
  // main forms pass their own open-flag because their state outlives the form.
  const [runtime, setRuntime] = useState<Runtime>(() => defaultRuntime());
  const [binding, setBinding] = useState<Binding | null>(() => loadLastBinding());
  const nb = useNativeBinding({ active: true, runtime, binding, setBinding });
  const { preset, setPreset } = usePreset({ active: true, cwd });

  // Same bridge the welcome form uses: the picker speaks ModelChoice, the create
  // call speaks runtime + alias-or-binding. Derived, not stored, so there is
  // only ever one answer to "what will this launch".
  const modelChoice: ModelChoice | null = runtime === 'antigravity' ? { runtime: 'antigravity', ...(agyModel ? { modelId: agyModel } : {}) } : runtime === 'native'
    ? (nb.effectiveBinding
        ? { runtime: 'native', providerId: nb.effectiveBinding.providerId, modelId: nb.effectiveBinding.modelId }
        : null)
    : { runtime: 'claude', alias: model };

  const applyModelChoice = useCallback((c: ModelChoice) => {
    if (c.runtime === 'claude') {
      setRuntime('claude');
      setModel(c.alias);
    } else if (c.runtime === 'antigravity') {
      setRuntime('antigravity');
      setAgyModel(c.modelId);
    } else {
      setRuntime('native');
      nb.setBinding({ providerId: c.providerId, modelId: c.modelId });
    }
  }, [nb]);

  // Hydrate defaults once on mount. We read lazily (not in a parent effect)
  // because the form is conditionally rendered and we only care about the
  // defaults *at the moment it opens*.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const defaults = await window.claude.defaults?.get?.();
        if (cancelled) return;
        setCwd(initialCwd || (defaults?.projectFolder ?? ''));
        setDangerous(defaults?.skipPermissions ?? false);
        setModel(defaults?.model ?? 'sonnet');
        // WHY startModel and not just `model`: `defaults.model` only ever holds
        // a CLAUDE alias, so reading it alone is what made a saved ChatGPT or
        // local default open a Claude Sonnet session instead. startModel is the
        // portable ref that actually records the pick; routing it through the
        // picker's own setter moves the runtime with it.
        if (defaults?.startModel) applyModelChoice(defaults.startModel as ModelChoice);
      } catch {
        // Defaults are best-effort — FolderSwitcher will still auto-select
        // the first known folder via its own load() on mount.
      }
    })();
    return () => { cancelled = true; };
    // Mount-only on purpose: applyModelChoice closes over nb, which changes every
    // render, and re-running this would stomp the user's own pick with the default.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The chat this form asks for as it stands now. */
  const request = buildSessionCreateArgs({
    name: 'New Session',
    cwd,
    runtime,
    model: runtime === 'antigravity' ? agyModel : model,
    skipPermissions: dangerous,
    binding: nb.effectiveBinding,
    preset,
    initialInput,
  });
  const requestKey = JSON.stringify(request);
  const askedFor = useRef<string | null>(null);
  /** What the form asks for now; null once it is closed. For a start that waits on the notice about Antigravity. */
  const asksFor = useRef<string | null>(null);
  useEffect(() => { asksFor.current = requestKey; return () => { asksFor.current = null; }; }, [requestKey]);

  const submit = useCallback(async () => {
    if (creating) return;
    if (!cwd) {
      setError('Pick a project folder first.');
      return;
    }
    if (runtime === 'native' && !nb.effectiveBinding) return; // guarded by `disabled` too
    setCreating(true);
    setError(null);
    askedFor.current = requestKey;
    try {
      if (runtime === 'native' && nb.effectiveBinding) persistLastBinding(nb.effectiveBinding);
      const info = await createWithAgyNotice(request, () => asksFor.current === requestKey);
      if (info?.id) onCreated(info.id, info);
      else {
        // The create never acked. Non-committal per docs/error-message-standards.md
        // — the cause isn't known on this side.
        setError("Couldn't start a session.");
        setCreating(false);
      }
    } catch (e: any) {
      if (!(e instanceof AgyNoticeDeclined)) setError(e?.message ?? 'Could not start a session.');
      setCreating(false);
    }
    // WHY requestKey and not request: request is a new object on every render; the key changes only when what it asks for does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creating, cwd, runtime, nb.effectiveBinding, requestKey, onCreated]);

  // WHY not submit() straight away: nobody presses anything here, so it may only start the chat that Create was pressed for. Anything picked
  // while the browser page was open makes it a different chat: the notice goes, and the form waits for Create.
  const signedIn = () => { if (requestKey === askedFor.current) void submit(); else setError(null); };

  // Skip permissions is CLAUDE-CODE ONLY — it bypasses the CLI's permission
  // flow, and a native session has neither a PTY nor that flow. Same gate as
  // the welcome form, SessionStrip's form and the Resume Browser's per-row one.
  // WHY ===: Antigravity has no such switch either.
  const showSkipPermissions = runtime === 'claude';
  const agyError = agyErrorCopy(error);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div>
        {/* WHY: field captions drop the spaced-caps eyebrow + sentence case
            (labels batch, guide: no spaced capitals). */}
        <label className="text-xs font-medium text-fg-muted mb-1 block">
          Project folder
        </label>
        {/* No onManageProjects on purpose: the buddy window has no
            ArtifactProvider and so no Project View to send anyone to.
            FolderSwitcher renders its "Add a folder…" escape hatch instead
            precisely when this prop is absent (see the WHY there). */}
        <FolderSwitcher value={cwd} onChange={setCwd} onManageProjects={onManageProjects} />
      </div>
      <div>
        <label className="text-xs font-medium text-fg-muted mb-1 block">
          Model
        </label>
        <ModelPicker value={modelChoice} onSelect={applyModelChoice} includeAntigravity />
      </div>
      {/* Native-only extras that are NOT model selection (harness preset,
          local-engine memory-fit warning). They appear because a native model
          was picked, not because a runtime was declared. */}
      {runtime === 'native' && nb.nativeSupported && (
        <NativeExtras nb={nb} preset={preset} onPreset={setPreset} />
      )}
      {showSkipPermissions && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            {/* WHY "Skip permissions": sentence case like every other label (Destin, 2026-09-29), and the same words in its aria-label, titles and hints. */}
            <label className="text-xs font-medium text-fg-muted">
              Skip permissions
            </label>
            {/* Was a hand-rolled 32x18 track with a raw #DD4444 on-state and a
                literal #fff knob. The shared Toggle on the danger tone lets
                theme packs restyle it, same as the main form. The <label>
                beside it isn't bound to this control, so it carries its own
                aria-label. */}
            <Toggle
              checked={dangerous}
              onChange={setDangerous}
              tone="danger"
              aria-label="Skip permissions"
            />
          </div>
          {dangerous && <SkipPermissionsCaption />}
        </>
      )}
      {/* WHY stacked, filled on top (decisions "Applied from earlier rules": the buddy's
          new-session form stacks its buttons; "Button arrangement by width" + "Stacked order":
          two actions in a narrow popup stack full width, the filled one on top). The buddy
          chat is a 320px window. Copies BuddyWelcome's own stacked New session / Resume pair. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
        <Button
          onClick={submit}
          disabled={creating || nb.nativeCreateBlocked}
          variant={dangerous && showSkipPermissions ? 'danger' : 'primary'}
          size={size}
          className="w-full"
        >
          {creating ? 'Creating…' : (dangerous && showSkipPermissions) ? 'Create (dangerous)' : 'Create session'}
        </Button>
        <Button variant="secondary" size={size} className="w-full" onClick={onCancel} disabled={creating}>
          Cancel
        </Button>
      </div>
      {/* WHY FieldError, not a grey line (decisions "Fix batch: error lines, buttons, notices":
          a short error line is the small tinted box, the danger notice in miniature). The way to
          try again is the Create session button just above, so it carries no button of its own.
          Same piece BuddyResumeList already uses for its warning. */}
      {/* WHY not FieldError for Antigravity's own failures: they arrive as a code, and this is the notice every other form shows for it, with
          the sign-in in it. */}
      {error && (agyError ? <AgyStartError copy={agyError} onRetry={() => { void submit(); }} onSignedIn={signedIn} /> : <FieldError as="p">{error}</FieldError>)}
    </div>
  );
}
