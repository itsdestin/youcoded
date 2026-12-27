// Consent and name-confirm for both project import flows. The folder itself MOVES, and the
// copy says so before anything happens.
import { useMeshPaired } from './mesh/use-mesh-paired';
import { useState, useEffect, useRef, useCallback } from 'react';
import { Button, Callout, Dialog, ErrorState, FieldError, OneJobCard, OneJobLabel, OneJobText, TextInput } from './ui';
import { plainMessage } from '../utils/ipc-error';

interface Props {
  sourcePath: string;
  defaultName: string;
  onClose: () => void;
  onDone: (newPath: string) => void;
}

export default function ImportProjectModal({ sourcePath, defaultName, onClose, onDone }: Props) {
  const [name, setName] = useState(defaultName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // With Sync off, sync promises soften. This modal is also reached directly, so it carries
  // the note itself. null = unknown (Android) → no note.
  const [syncEnabled, setSyncEnabled] = useState<boolean | null>(null);
  // Stay open on warnings, or "delete the old copy manually" is never seen.
  const [doneWarnings, setDoneWarnings] = useState<string[] | null>(null);
  const [donePath, setDonePath] = useState<string | null>(null);

  // Turning sync back on failed: where the folder is now (it may have moved first) and what Try again acts on.
  const [failed, setFailed] = useState<{ path: string; error: string } | null>(null);
  const folder = failed?.path ?? sourcePath;
  const moveWarnings = useRef<string[]>([]);

  // null until answered: the window says nothing about moving before it knows (a stopped project already in Projects stays where it is)
  const [staysPut, setStaysPut] = useState<boolean | null>(null);
  useEffect(() => {
    let dropped = false;
    void (async () => (window as any).claude.syncSpaces.status({ sourcePath: folder, name: name.trim() }))()
      .then((s: any) => { if (!dropped) setStaysPut(s?.staysPut === true); }, () => { if (!dropped) setStaysPut(false); });
    return () => { dropped = true; };
  }, [folder, name]);

  // No setState after unmount from the async import.
  const cancelledRef = useRef(false);
  useEffect(() => {
    cancelledRef.current = false;
    (window as any).claude.syncSpaces.status()
      .then((s: any) => { if (!cancelledRef.current) setSyncEnabled(!!s?.enabled); })
      .catch(() => { if (!cancelledRef.current) setSyncEnabled(null); });
    return () => { cancelledRef.current = true; };
  }, []);

  // A ref, not state: held-Enter can fire confirm() twice before `busy` re-renders, and the
  // move is not idempotent.
  const inFlightRef = useRef(false);

  // After a successful move EVERY dismissal goes through onDone: the old path is gone.
  const movedTo = donePath ?? (folder !== sourcePath ? folder : null);
  const dismiss = movedTo ? () => onDone(movedTo) : onClose;

  // The Dialog's `busy` blocks dismissal mid-move.

  const confirm = useCallback(async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    // The phone's own bridge refuses at once: show the sentence inline.
    try {
      const r = await (window as any).claude.syncSpaces.importProject(folder, trimmed);
      if (cancelledRef.current) return;
      moveWarnings.current.push(...(r?.warnings ?? []));
      if (r?.ok) {
        if (moveWarnings.current.length) { setDoneWarnings(moveWarnings.current); setDonePath(r.path); }
        else onDone(r.path);
      } else if (r?.path || failed) {
        // The box is the only way on once it shows, so a later refusal is said in it too.
        setFailed({ path: r?.path ?? folder, error: r?.error ?? 'Unable to turn on sync.' });
      } else {
        setError(r?.error ?? 'Could not move the folder');
      }
    } catch (err: any) {
      if (cancelledRef.current) return;
      if (failed) setFailed({ path: folder, error: plainMessage(err) });
      else setError(plainMessage(err));
    } finally {
      inFlightRef.current = false;
      if (!cancelledRef.current) setBusy(false);
    }
  }, [name, busy, folder, failed, onDone]);

  // Shown only before the move.
  // WHY not for paired devices: their projects travel between them without GitHub sync, so the line would be false
  const paired = useMeshPaired();
  const syncOffNote = syncEnabled === false && paired === false && (
    <Callout tone="info">
      Sync is currently turned off. This project will start syncing once you enable Sync in Settings.
    </Callout>
  );

  return (
    <Dialog
      open
      onClose={dismiss}
      busy={busy}
      title={doneWarnings ? 'Folder moved' : staysPut ? 'Enable sync' : 'Move files and enable sync?'}
      size="panel"
      screen="projects/turn-on-sync"
    >
      {doneWarnings ? (
        <OneJobCard actions={<Button onClick={() => onDone(donePath!)}>Done</Button>}>
          <OneJobText>
            <p>The folder now lives at <span className="text-fg break-all">{donePath}</span> and will sync across your devices. A couple of things need your attention:</p>
            <ul className="space-y-1 list-disc pl-4">
              {doneWarnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          </OneJobText>
        </OneJobCard>
      ) : (
        <OneJobCard actions={<>
          {!failed && <Button onClick={() => void confirm()} disabled={busy || !name.trim() || staysPut === null}>
            {staysPut ? 'Enable sync' : busy ? 'Moving…' : 'Move and sync'}
          </Button>}
          <Button variant="secondary" onClick={dismiss} disabled={busy}>Cancel</Button>
        </>}>
          <div>
            <OneJobLabel htmlFor="import-project-name">Project name</OneJobLabel>
            <TextInput
              id="import-project-name"
              value={name}
              // Once the folder has moved, its name is the folder's.
              readOnly={folder !== sourcePath}
              onChange={e => setName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void confirm(); }}
              className="w-full"
              autoFocus
            />
            {error && <FieldError as="div" className="mt-1.5">{error}</FieldError>}
          </div>
          {staysPut === false && (
            <OneJobText under>
              <p>
                YouCoded will move <span className="font-bold text-fg break-all">{sourcePath}</span> to{' '}
                <span className="font-bold text-fg break-all">~/YouCoded/Projects/{name.trim() || '…'}/</span> so it can sync across your devices.
              </p>
              <p>
                The folder itself moves — anything pointing at the old location (shortcuts, open terminals, editors) will need the new path.
              </p>
            </OneJobText>
          )}
          {failed && <ErrorState mode="recoverable" message={failed.error} onRetry={() => void confirm()} busy={busy} />}
          {syncOffNote}
        </OneJobCard>
      )}
    </Dialog>
  );
}
