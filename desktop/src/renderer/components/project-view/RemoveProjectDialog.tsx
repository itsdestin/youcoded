// "Remove project" confirm, from the switcher's bin or the hero. It says what removing does, since
// the three kinds differ (folders-service.ts):
//  - a plain folder leaves the saved-folders list;
//  - a synced project stops syncing and leaves every device's lists; devices keep their copies and
//    the GitHub backup stays (sync-spaces `syncSpacesRemoveProject`);
//  - a project whose folder is gone just leaves the list.
// No folder or user file is deleted; the one opt-in is YouCoded's history record
// (.youcoded/artifacts.json).
import { useState } from 'react';
import { Button, ConsentRow, Dialog, FieldError, OneJobCard, OneJobText } from '../ui';
import { featureWorks } from '../../feature-gate';
import { GithubBackupNote } from '../GithubBackupNote';

type RemoveKind = 'folder' | 'synced' | 'missing';

export function RemoveProjectDialog({ name, kind, githubUrl, error, onConfirm, onCancel }: {
  /** What the switcher shows (a synced project's display name). */
  name: string;
  kind: RemoveKind;
  /** A synced project's GitHub page (its sync remote). Null: it never had a GitHub backup, so none is mentioned. */
  githubUrl?: string | null;
  /** Why the last try failed, in the service's own words (never a guessed cause). */
  error?: string | null;
  /** Settles when the removal is over, however it ended. */
  onConfirm: (alsoDeleteHistory: boolean) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [alsoDeleteHistory, setAlsoDeleteHistory] = useState(false);
  // One screen name per kind so each wording can be photographed.
  const screen = kind === 'folder' ? 'projects/remove' : `projects/remove/${kind}`;
  // Removing a synced project takes a while: say so, and take no second press.
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try { await onConfirm(kind !== 'missing' && alsoDeleteHistory); } finally { setBusy(false); }
  };
  const confirmButtons = (
    <>
      <Button variant="danger" disabled={busy} onClick={() => void confirm()}>
        {busy ? 'Removing…' : kind === 'synced' ? 'Remove from all devices' : 'Remove'}
      </Button>
      <Button variant="secondary" disabled={busy} onClick={onCancel}>
        Cancel
      </Button>
    </>
  );
  return (
    // One size for every kind.
    <Dialog open onClose={onCancel} busy={busy} layer={3} destructive size="panel" title="Remove project" screen={screen}>
      {/* The shared one-job card with stacked buttons (red on top). */}
      {/* A missing folder's two sentences are boxed too. */}
      {kind === 'missing' ? (
        <OneJobCard actions={confirmButtons}>
          <OneJobText>
            <p>
              YouCoded can't find this folder any more — it was moved or deleted outside the app.
              Removing only takes “<span className="font-medium text-fg">{name}</span>” off your list.
            </p>
          </OneJobText>
          {error && <FieldError>{error}</FieldError>}
        </OneJobCard>
      ) : (
        <OneJobCard actions={confirmButtons}>
          <OneJobText>
            {kind === 'folder' && (
              <>
                <p>
                  “<span className="font-medium text-fg">{name}</span>” leaves your project list and the
                  folder list for new conversations.
                </p>
                <p>The folder and its files stay where they are. Add it back any time with Add a project.</p>
              </>
            )}
            {kind === 'synced' && (
              // Say plainly that no device loses its files.
              <>
                <p>
                  “<span className="font-medium text-fg">{name}</span>” stops syncing and leaves your
                  project lists on all your devices.
                </p>
                <p>
                  Every device keeps its copy of the folder and its files in YouCoded › Projects.
                  Syncing can't be turned back on for it; Add a project lists it on one computer again.
                </p>
              </>
            )}
          </OneJobText>
          {kind === 'synced' && githubUrl && <GithubBackupNote url={githubUrl} />}
          {/* A tick before an action is the whole-line box. */}
          {featureWorks('forget-project-files') && <ConsentRow checked={alsoDeleteHistory} onChange={setAlsoDeleteHistory}>
            Also delete YouCoded's file history for this project
            <span className="block text-3xs text-fg-muted">Which files the assistant made or changed here. Your files stay.</span>
          </ConsentRow>}
          {error && <FieldError>{error}</FieldError>}
        </OneJobCard>
      )}
    </Dialog>
  );
}
