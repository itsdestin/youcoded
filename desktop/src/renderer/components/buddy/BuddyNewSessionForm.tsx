import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, FieldError } from '../ui';
import type { ModelChoice } from '../model/ModelPicker';
import { NewSessionFields, useNewSessionForm } from '../NewSessionForm';
import { AgyNoticeDeclined, createWithAgyNotice } from '../../state/agy-notice';
import { buildSessionCreateArgs } from '../../../shared/session-create-args';
import { AgyStartError } from '../AgyStartError';
import { agyErrorCopy } from '../../utils/agy-error-copy';
import { plainMessage } from '../../utils/ipc-error';

interface Props {
  /** `info` is the whole SessionInfo, for a host that adopts the session itself. */
  onCreated: (sessionId: string, info: unknown) => void;
  /** Cancel, Escape or click-away. */
  onCancel: () => void;
  /** Waiting in the composer, not sent. */
  initialInput?: string;
  initialCwd?: string;
  /** Only where there is a Project View to send people to. */
  onManageProjects?: () => void;
  /** `sm` for the 320px buddy window, `md` in main-window dialogs. */
  size?: 'sm' | 'md';
}

/**
 * The new-chat form of BuddyWelcome and PageCreateDialog: fields from NewSessionForm, own
 * buttons and create call. The buddy has no ArtifactProvider, so no `onManageProjects`.
 */
export function BuddyNewSessionForm({ onCreated, onCancel, initialInput, initialCwd, onManageProjects, size = 'sm' }: Props) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // `layer: 3`: Pages shows this inside a layer-3 popup.
  const form = useNewSessionForm({ active: true, warning: { layer: 3 } });
  const { cwd, runtime, nb, willSkip, load } = form;
  // What the folder box holds when the defaults arrive: it picks one itself, and may get there first.
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  // Read defaults once, when the form opens.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const defaults = await window.claude.defaults?.get?.();
        if (cancelled) return;
        load({ cwd: initialCwd || defaults?.projectFolder || cwdRef.current, skipPermissions: defaults?.skipPermissions, model: defaults?.model, startModel: defaults?.startModel as ModelChoice | undefined });
      } catch {
      }
    })();
    return () => { cancelled = true; };
    // Mount-only, or it would stomp the person's pick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
  /** What the form asks for now (null once closed), for a start that waits on the Antigravity notice. */
  const asksFor = useRef<string | null>(null);
  useEffect(() => { asksFor.current = requestKey; return () => { asksFor.current = null; }; }, [requestKey]);

  const submit = useCallback(async () => {
    if (creating) return;
    if (runtime === 'native' && !nb.effectiveBinding) return; // also guarded by `disabled`
    setCreating(true);
    setError(null);
    askedFor.current = requestKey;
    try {
      const info = await createWithAgyNotice(request, () => asksFor.current === requestKey);
      if (info?.id) onCreated(info.id, info);
      else {
        // The cause is unknown here (docs/error-message-standards.md).
        setError("Couldn't start a session.");
        setCreating(false);
      }
    } catch (e: any) {
      if (!(e instanceof AgyNoticeDeclined)) setError(plainMessage(e, 'Could not start a session.'));
      setCreating(false);
    }
    // requestKey, not request: request is new every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creating, cwd, runtime, nb.effectiveBinding, requestKey, onCreated]);
  // Folder check before the explainer.
  const press = () => {
    // On another device the folder is that device's own, and nothing is started here.
    if (!cwd && !form.away) setError('Pick a project folder first.');
    else form.create(() => { void submit(); }, undefined, (id) => (id ? onCreated(id, undefined) : onCancel()));
  };

  // May only start the chat Create was pressed for; if anything changed, wait for Create again.
  const signedIn = () => { if (requestKey === askedFor.current) void submit(); else setError(null); };

  const agyError = agyErrorCopy(error);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <NewSessionFields form={form} onManageProjects={onManageProjects} thisDeviceOnly={initialInput !== undefined} />
      {form.warnings}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
        <Button
          onClick={press}
          disabled={creating || form.createBlocked}
          variant={willSkip ? 'danger' : 'primary'}
          size={size}
          className="w-full"
        >
          {creating || form.away?.busy ? 'Creating…' : willSkip ? 'Create (dangerous)' : 'Create session'}
        </Button>
        <Button variant="secondary" size={size} className="w-full" onClick={onCancel} disabled={creating}>
          Cancel
        </Button>
      </div>
      {/* Antigravity's failures arrive as a code and use the notice with sign-in in it. */}
      {error && (agyError ? <AgyStartError copy={agyError} onRetry={press} onSignedIn={signedIn} /> : <FieldError as="p">{error}</FieldError>)}
    </div>
  );
}
