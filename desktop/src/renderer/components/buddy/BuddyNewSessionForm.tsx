import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, FieldError } from '../ui';
import type { ModelChoice } from '../model/ModelPicker';
import { NewSessionFields, useNewSessionForm } from '../NewSessionForm';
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
 * The new-chat form of the buddy's empty screen (BuddyWelcome) and of Pages' "Create a page" (PageCreateDialog).
 * Its choices and fields are NewSessionForm's; the buttons and the create call are its own. The buddy window is
 * 320px wide, and it has no ArtifactProvider, so no `onManageProjects` there.
 */
export function BuddyNewSessionForm({ onCreated, onCancel, initialInput, initialCwd, onManageProjects, size = 'sm' }: Props) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Layer 3: Pages shows this form inside a layer-3 popup. `active`: the form exists only while open.
  const form = useNewSessionForm({ active: true, warning: { layer: 3 } });
  const { cwd, runtime, nb, willSkip, load } = form;

  // Hydrate defaults once on mount. We read lazily (not in a parent effect)
  // because the form is conditionally rendered and we only care about the
  // defaults *at the moment it opens*.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const defaults = await window.claude.defaults?.get?.();
        if (cancelled) return;
        load({ cwd: initialCwd || (defaults?.projectFolder ?? ''), skipPermissions: defaults?.skipPermissions, model: defaults?.model, startModel: defaults?.startModel as ModelChoice | undefined });
      } catch {
        // Defaults are best-effort — FolderSwitcher will still auto-select
        // the first known folder via its own load() on mount.
      }
    })();
    return () => { cancelled = true; };
    // Mount-only: re-running this would stomp the person's own pick with the default.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The chat this form asks for as it stands now. */
  const request = buildSessionCreateArgs({
    name: 'New Session',
    cwd,
    runtime,
    model: runtime === 'antigravity' ? form.agyModel : form.model,
    skipPermissions: form.dangerous,
    binding: nb.effectiveBinding,
    preset: form.preset,
    initialInput,
  });
  const requestKey = JSON.stringify(request);
  const askedFor = useRef<string | null>(null);
  /** What the form asks for now; null once it is closed. For a start that waits on the notice about Antigravity. */
  const asksFor = useRef<string | null>(null);
  useEffect(() => { asksFor.current = requestKey; return () => { asksFor.current = null; }; }, [requestKey]);

  const submit = useCallback(async () => {
    if (creating) return;
    if (runtime === 'native' && !nb.effectiveBinding) return; // guarded by `disabled` too
    setCreating(true);
    setError(null);
    askedFor.current = requestKey;
    try {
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
  // The folder check comes before the explainer, so nobody is asked about a chat that cannot start.
  const press = () => {
    if (!cwd) setError('Pick a project folder first.');
    else form.create(() => { void submit(); });
  };

  // WHY not submit() straight away: nobody presses anything here, so it may only start the chat that Create was pressed for. Anything picked
  // while the browser page was open makes it a different chat: the notice goes, and the form waits for Create.
  const signedIn = () => { if (requestKey === askedFor.current) void submit(); else setError(null); };

  const agyError = agyErrorCopy(error);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* The buddy window has no Project View, so it passes no onManageProjects. */}
      <NewSessionFields form={form} onManageProjects={onManageProjects} />
      {form.warnings}
      {/* WHY stacked, filled on top (decisions "Applied from earlier rules": the buddy's
          new-session form stacks its buttons; "Button arrangement by width" + "Stacked order":
          two actions in a narrow popup stack full width, the filled one on top). The buddy
          chat is a 320px window. Copies BuddyWelcome's own stacked New session / Resume pair. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
        <Button
          onClick={press}
          disabled={creating || nb.nativeCreateBlocked}
          variant={willSkip ? 'danger' : 'primary'}
          size={size}
          className="w-full"
        >
          {creating ? 'Creating…' : willSkip ? 'Create (dangerous)' : 'Create session'}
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
      {error && (agyError ? <AgyStartError copy={agyError} onRetry={press} onSignedIn={signedIn} /> : <FieldError as="p">{error}</FieldError>)}
    </div>
  );
}
