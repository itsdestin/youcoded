// Settings → Backup & sync → "Removed projects". Removing a synced project never deletes its
// GitHub copy; this is where to find it and how to delete it. Closed fold, shown only when
// non-empty.
import { Button, CARD_LEVEL_2, FoldRow } from './ui';
import { GithubBackupNote } from './GithubBackupNote';
import type { SyncStatusData } from './sync-dot-state';

export function RemovedProjectsCard({ removed }: { removed: SyncStatusData['removed'] }) {
  if (!removed?.length) return null;
  // only a project with a GitHub page ever had a backup to speak of
  const backedUp = removed.some((r) => r.githubUrl);
  return (
    <FoldRow title="Removed projects" description={`${removed.length} ${removed.length === 1 ? 'project' : 'projects'}${backedUp ? ', with their GitHub backups' : ''}`}>
      <div className="space-y-2">
        <p className="text-2xs text-fg-muted leading-relaxed">
          These no longer sync and are off your project lists. Every device kept its copy of the files.
        </p>
        <div className={`${CARD_LEVEL_2} px-3 py-1`}>
          {removed.map((r) => (
            <div key={r.name} className="flex items-center justify-between gap-3 py-1.5">
              <span className="text-xs text-fg truncate">{r.displayName}</span>
              {r.githubUrl && (
                <Button variant="secondary" size="sm" onClick={() => void window.claude.shell.openExternal(r.githubUrl!)}>
                  Open on GitHub
                </Button>
              )}
            </div>
          ))}
        </div>
        {backedUp && <GithubBackupNote url={null} />}
      </div>
    </FoldRow>
  );
}
