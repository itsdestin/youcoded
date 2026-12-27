// The "Add a project" popup: a thin router over existing flows (no new main-process work).
//   Start something new        → syncSpaces.createProject(name)
//   Use existing → keep        → folders.add(path)
//   Use existing → move+sync   → ImportProjectModal (consent + move)
//   Folders you have worked in → folders.add(path), from past chats
//   Import chats               → ImportChatsModal (computer only)
// New or existing is asked first; the sync decision is its own step with its consequence.
import { useState, useEffect, useRef, useCallback, type ReactNode } from 'react';
import { useMeshPaired } from '../mesh/use-mesh-paired';
import ImportProjectModal from '../ImportProjectModal';
import ImportChatsModal from '../ImportChatsModal';
import { useWorkedFolders } from './use-worked-folders';
// "this computer" reads wrong on a phone, hence deviceNoun.
import { deviceNoun, getCapabilities, isRemoteMode } from '../../platform';
import { plainMessage } from '../../utils/ipc-error';
import { Button, Callout, CARD_LEVEL_1, Dialog, FieldError, InputGroup } from '../ui';

/** Over remote access the folder is on the computer being watched, not the device in hand. */
const thisDevice = () => (isRemoteMode() ? 'your computer' : `this ${deviceNoun()}`);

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

/** A choice card's two lines. */
function ChoiceText({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="text-sm-tight font-semibold text-fg">{title}</div>
      <div className="mt-0.5 text-xs text-fg-dim">{children}</div>
    </>
  );
}

export default function AddProjectModal({ onClose, onAdded, startAt }: Props) {
  const [step, setStep] = useState<Step>({ kind: startAt ?? 'choose' });
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // With global Sync off, every sync promise softens to "once you turn on Sync". null = unknown
  // (no syncspaces handlers) — show no note.
  const [syncEnabled, setSyncEnabled] = useState<boolean | null>(null);
  const [home, setHome] = useState<string | null>(null);
  const cancelledRef = useRef(false);
  const inFlightRef = useRef(false);
  const worked = useWorkedFolders();

  useEffect(() => {
    cancelledRef.current = false;
    (window as any).claude.syncSpaces.status()
      .then((s: any) => { if (!cancelledRef.current) { setSyncEnabled(!!s?.enabled); setHome(s?.home ?? null); } })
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

  const addInPlace = useCallback(async (path: string) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await window.claude.folders.add(path);
      if (!cancelledRef.current) onAdded(path);
    } catch (err: any) {
      if (!cancelledRef.current) setError(plainMessage(err));
    } finally {
      inFlightRef.current = false;
      if (!cancelledRef.current) setBusy(false);
    }
  }, [onAdded]);

  // The shared notice box.
  const paired = useMeshPaired(); // paired devices sync without the GitHub switch: the line would be false
  const syncOffNote = syncEnabled === false && paired === false && (
    <Callout tone="info">
      Sync is currently turned off. This project will start syncing once you enable Sync in Settings.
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
      title={existing ? `Choose how “${existing.baseName}” works` : 'Add a project'}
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
              {/* The sync promise drops where sync cannot run. */}
              <ChoiceText title="Start something new">
                {getCapabilities().cloudSync ? 'Creates an empty project in YouCoded that syncs across your devices.' : 'Creates an empty project in YouCoded.'}
              </ChoiceText>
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

            {/* A phone's own backend has no folder picker, so the choice is hidden there. */}
            {getCapabilities().pickHostFiles && (
              <button onClick={() => void pickExisting()} disabled={busy} className={CHOICE}>
                <ChoiceText title={`Use a folder already on ${thisDevice()}`}>Pick any folder — you'll choose whether it syncs next.</ChoiceText>
              </button>
            )}

            {getCapabilities().pickHostFiles && worked.length > 0 && (
              <div className={`${CARD_LEVEL_1} p-3`}>
                <ChoiceText title="Folders you have worked in">Add one as a project. It stays where it is.</ChoiceText>
                <div className="scroll-mask mt-2 max-h-48 overflow-y-auto">
                  {worked.map((f) => (
                    <div key={f.path} className="flex items-center gap-2 py-1">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-fg">{f.name}</span>
                        <span className="block truncate font-mono text-2xs text-fg-muted">{f.path}</span>
                      </span>
                      <Button size="sm" variant="secondary" aria-label={`Add ${f.name}`} disabled={busy} onClick={() => void addInPlace(f.path)}>Add</Button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {getCapabilities().openInOs ? (
              <button onClick={() => { setError(null); setStep({ kind: 'import-chats' }); }} disabled={busy} className={CHOICE}>
                <ChoiceText title="Import chats from ChatGPT or Claude">Bring your past chats in as files you can read and ask about.</ChoiceText>
              </button>
            ) : (
              <div className={`${CARD_LEVEL_1} p-3`}>
                <ChoiceText title="Import chats from ChatGPT or Claude">This is done in YouCoded on your computer.</ChoiceText>
              </div>
            )}
          </>
        ) : (
          <>
            <button onClick={() => void addInPlace(existing.path)} disabled={busy} className={CHOICE}>
              <ChoiceText title="Keep it where it is">Only on {thisDevice()}. The folder doesn't move and nothing changes.</ChoiceText>
            </button>

            {/* The home folder is never synced, so it is never offered. */}
            {existing.path !== home && <button
              // Drop a stale error so it does not reappear after cancelling ImportProjectModal.
              onClick={() => { setError(null); setStep({ kind: 'move', path: existing.path, baseName: existing.baseName }); }}
              disabled={busy}
              className={CHOICE}
            >
              <ChoiceText title="Move it into YouCoded so it syncs">The folder moves to ~/YouCoded/Projects/ and syncs across your devices. Anything pointing at the old location (shortcuts, open terminals) will need the new path.</ChoiceText>
            </button>}
          </>
        )}
        {/* The design guide's error line. */}
        {error && <FieldError as="div">{error}</FieldError>}
        {syncOffNote}
      </div>
    </Dialog>
  );
}
