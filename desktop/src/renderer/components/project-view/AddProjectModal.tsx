// The "Add a project" popup: a thin router over existing flows (no new main-process work).
//   Start something new        → syncSpaces.createProject(name)
//   Use existing → keep        → folders.add(path)
//   Use existing → move+sync   → ImportProjectModal (consent + move)
//   Import chats               → ImportChatsModal (computer only)
// New or existing is asked first; the sync decision is its own step with its consequence.
import { useState, useEffect, useRef, useCallback } from 'react';
import ImportProjectModal from '../ImportProjectModal';
import ImportChatsModal from '../ImportChatsModal';
// "this computer" reads wrong on a phone, hence deviceNoun.
import { deviceNoun, getCapabilities } from '../../platform';
import { plainMessage } from '../../utils/ipc-error';
import { Button, Callout, CARD_LEVEL_1, Dialog, FieldError, InputGroup } from '../ui';

interface Props {
  onClose: () => void;
  /** Called with the project path after ANY successful add path. */
  onAdded: (path: string) => void;
  /** Open straight on the chat import (the screen's own name, for pictures of it). */
  startAt?: 'import-chats';
}

type Step =
  | { kind: 'choose' }
  | { kind: 'existing'; path: string; baseName: string }
  | { kind: 'move'; path: string; baseName: string }
  | { kind: 'import-chats' };

export default function AddProjectModal({ onClose, onAdded, startAt }: Props) {
  const [step, setStep] = useState<Step>({ kind: startAt ?? 'choose' });
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // With global Sync off, every sync promise softens to "once you turn on Sync". null = unknown
  // (no syncspaces handlers) — show no note.
  const [syncEnabled, setSyncEnabled] = useState<boolean | null>(null);
  const cancelledRef = useRef(false);
  const inFlightRef = useRef(false);

  useEffect(() => {
    cancelledRef.current = false;
    (window as any).claude.syncSpaces.status()
      .then((s: any) => { if (!cancelledRef.current) setSyncEnabled(!!s?.enabled); })
      .catch(() => { if (!cancelledRef.current) setSyncEnabled(null); });
    return () => { cancelledRef.current = true; };
  }, []);

    // The move step is ImportProjectModal's; this popup is not drawn then.

  const createNew = useCallback(async () => {
    const trimmed = name.trim();
    if (!trimmed || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    // On the phone the shim refuses at once: show the plain sentence, never the channel id.
    try {
      const r = await (window as any).claude.syncSpaces.createProject(trimmed);
      if (cancelledRef.current) return;
      if (r?.ok) onAdded(r.path);
      else setError(r?.error ?? 'Could not create the project');
    } catch (err: any) {
      if (!cancelledRef.current) setError(plainMessage(err));
    } finally {
      inFlightRef.current = false;
      if (!cancelledRef.current) setBusy(false);
    }
  }, [name, onAdded]);

  const pickExisting = useCallback(async () => {
    try {
      const folder: string | null = await window.claude.dialog.openFolder();
      if (!folder || cancelledRef.current) return;
      const baseName = folder.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
      setError(null);
      setStep({ kind: 'existing', path: folder, baseName });
    } catch (err: any) {
      // Cancel resolves null, so anything caught here is a real failure.
      if (!cancelledRef.current) setError(plainMessage(err));
    }
  }, []);

  const keepInPlace = useCallback(async () => {
    if (step.kind !== 'existing' || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await window.claude.folders.add(step.path);
      if (!cancelledRef.current) onAdded(step.path);
    } catch (err: any) {
      if (!cancelledRef.current) setError(plainMessage(err));
    } finally {
      inFlightRef.current = false;
      if (!cancelledRef.current) setBusy(false);
    }
  }, [step, onAdded]);

  // The shared notice box.
  const syncOffNote = syncEnabled === false && (
    <Callout tone="info">
      Sync is currently turned off. This project will start syncing once you turn on Sync in Settings.
    </Callout>
  );

  // One recipe for every choice: the first-level card.
  const CHOICE = `w-full ${CARD_LEVEL_1} p-3 text-left transition-colors hover:bg-inset disabled:opacity-50`;

  if (step.kind === 'move') {
    return (
      <ImportProjectModal
        sourcePath={step.path}
        defaultName={step.baseName}
        onClose={() => setStep({ kind: 'existing', path: step.path, baseName: step.baseName })}
        onDone={(p) => onAdded(p)}
      />
    );
  }

  if (step.kind === 'import-chats') {
    return <ImportChatsModal onClose={() => setStep({ kind: 'choose' })} onDone={onAdded} />;
  }

  // The second step is a page inside the popup ("Back" is its arrow). ✕ and Esc replace Cancel
  // and stay disabled while busy.
  const existing = step.kind === 'existing' ? step : null;
  return (
    <Dialog
      open
      onClose={onClose}
      title={existing ? `How should “${existing.baseName}” work?` : 'Add a project'}
      onBack={existing ? () => { setError(null); setStep({ kind: 'choose' }); } : undefined}
      size="panel"
      busy={busy}
      screen={existing ? undefined : 'projects/add'}
      noScreen={existing ? 'Reached only after picking a folder in the system folder picker.' : undefined}
    >
      <div className="flex flex-col gap-2">
        {!existing ? (
          <>
            {/* Choice 1: start new (inline name + create) */}
            <div className={`${CARD_LEVEL_1} p-3`}>
              <div className="text-sm-tight font-semibold text-fg">Start something new</div>
              {/* The sync promise drops where sync cannot run. */}
              <div className="mt-0.5 text-xs text-fg-dim">
                {getCapabilities().cloudSync ? 'Creates an empty project in YouCoded that syncs across your devices.' : 'Creates an empty project in YouCoded.'}
              </div>
              {/* Create submits this field, so it sits inside the field. */}
              <InputGroup className="mt-2">
                {/* No autoFocus: it would bias toward create-new and pre-arm Enter. */}
                <InputGroup.Field
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void createNew(); }}
                  placeholder="Project name…"
                  aria-label="Project name"
                />
                <Button
                  size="sm"
                  onClick={() => void createNew()}
                  disabled={busy || !name.trim()}
                >
                  {busy ? 'Creating…' : 'Create'}
                </Button>
              </InputGroup>
            </div>

            {/* Only the computer's own window has a folder picker (a phone's silently gives nothing),
                so hide the choice elsewhere. */}
            {getCapabilities().openInOs && (
              <button onClick={() => void pickExisting()} disabled={busy} className={CHOICE}>
                <div className="text-sm-tight font-semibold text-fg">Use a folder already on this {deviceNoun()}</div>
                <div className="mt-0.5 text-xs text-fg-dim">Pick any folder — you'll choose whether it syncs next.</div>
              </button>
            )}

            {getCapabilities().openInOs ? (
              <button onClick={() => { setError(null); setStep({ kind: 'import-chats' }); }} disabled={busy} className={CHOICE}>
                <div className="text-sm-tight font-semibold text-fg">Import chats from ChatGPT or Claude</div>
                <div className="mt-0.5 text-xs text-fg-dim">Bring your past chats in as files you can read and ask about.</div>
              </button>
            ) : (
              <div className={`${CARD_LEVEL_1} p-3`}>
                <div className="text-sm-tight font-semibold text-fg">Import chats from ChatGPT or Claude</div>
                <div className="mt-0.5 text-xs text-fg-dim">This is done in YouCoded on your computer.</div>
              </div>
            )}
          </>
        ) : (
          <>
            <button onClick={() => void keepInPlace()} disabled={busy} className={CHOICE}>
              <div className="text-sm-tight font-semibold text-fg">Keep it where it is</div>
              <div className="mt-0.5 text-xs text-fg-dim">Only on this {deviceNoun()}. The folder doesn't move and nothing changes.</div>
            </button>

            <button
              // Drop a stale error so it does not reappear after cancelling ImportProjectModal.
              onClick={() => { setError(null); setStep({ kind: 'move', path: existing.path, baseName: existing.baseName }); }}
              disabled={busy}
              className={CHOICE}
            >
              <div className="text-sm-tight font-semibold text-fg">Move it into YouCoded so it syncs</div>
              <div className="mt-0.5 text-xs text-fg-dim">The folder moves to ~/YouCoded/Projects/ and syncs across your devices. Anything pointing at the old location (shortcuts, open terminals) will need the new path.</div>
            </button>
          </>
        )}
        {/* The design guide's error line. */}
        {error && <FieldError as="div">{error}</FieldError>}
        {syncOffNote}
      </div>
    </Dialog>
  );
}
