// RestoreDeletedFiles.tsx — "Restore deleted files" in Settings → Backup & sync (design-2 S-3): ONE fold-out row styled exactly like "Sync log" under History, PHONES only.
// WHY phones only (Destin's earlier decision): a computer keeps removed files in the system Trash; only a phone has no Trash of its own, so the app holds them there for this list.
// WHY its own file: SyncPanel.tsx is at its line budget. The list is grouped by project, with Restore per file and Restore all; a restore that had to keep a file under another name says where it went.
import { useCallback, useState } from 'react';
import { Button, CARD_LEVEL_2, ErrorState, FoldRow } from '../ui';
import { isAndroid } from '../../platform';
import { relativeMs } from '../device-activity-label';
import type { MeshTrashListResult, MeshTrashRestoreResult } from '../../../shared/mesh-devices-types';
import { trashWords as T } from './mesh-words';

type Listed = Extract<MeshTrashListResult, { ok: true }>['projects'];
type Outcome = { restored: Array<{ id: string; path: string; keptAs: string }>; failed: number } | null;

/** One line saying what a restore did; a file kept under another name says where it went. Pure, so the tests read the same sentence. */
export function restoreSummary(restored: Array<{ path: string; keptAs: string }>, failed: number): string[] {
  const lines: string[] = [];
  if (restored.length) lines.push(T.restored(restored.length));
  for (const r of restored) if (r.keptAs !== r.path) lines.push(T.keptAs(r.path, r.keptAs));
  if (failed) lines.push(T.someFailed(failed));
  return lines;
}

export function RestoreDeletedFiles({ now = Date.now() }: { now?: number }) {
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  const [list, setList] = useState<Listed | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const r = await mesh!.trashList!();
      if (r.ok) setList(r.projects); else setFailed(true);
    } catch { setFailed(true); }
  }, [mesh]);
  const run = async (go: () => Promise<MeshTrashRestoreResult>) => {
    setBusy(true);
    try {
      const r = await go();
      if (r.ok) setOutcome({ restored: r.restored, failed: r.failed.length }); else setOutcome({ restored: [], failed: 1 });
    } catch { setOutcome({ restored: [], failed: 1 }); } finally { setBusy(false); await load(); }
  };
  if (!isAndroid() || !mesh?.trashList || !mesh.trashRestore || !mesh.trashRestoreAll) return null;
  const empty = !!list && list.every((p) => p.files.length === 0);
  return (
    <FoldRow className="mb-2" title={T.title} description={T.description} onToggle={(next) => { if (next) void load(); }}>
      <div className="space-y-2">
        {failed && <ErrorState variant="inline" message={T.loadFailed} onRetry={() => void load()} />}
        {outcome && <div className="text-2xs text-fg-muted space-y-0.5" role="status">{restoreSummary(outcome.restored, outcome.failed).map((l) => <p key={l}>{l}</p>)}</div>}
        {list && !empty && <div className="flex justify-end"><Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(() => mesh.trashRestoreAll!())}>{T.restoreAll}</Button></div>}
        {empty && !failed && <div className="text-2xs text-fg-muted px-2 py-3">{T.none}</div>}
        {list?.filter((p) => p.files.length > 0).map((p) => (
          <div key={p.project} className="space-y-1">
            <div className="text-2xs text-fg-muted px-1">{p.name}</div>
            <div className={`${CARD_LEVEL_2} px-3 py-1`}>
              {p.files.map((f) => (
                <div key={f.id} className="flex items-center justify-between gap-3 py-1.5">
                  <span className="min-w-0"><span className="block text-xs text-fg truncate">{f.path}</span><span className="block text-3xs text-fg-muted">{T.removed(relativeMs(f.removedMs, now))}</span></span>
                  <Button size="sm" variant="secondary" disabled={busy} aria-label={`${T.restore} ${f.path}`} onClick={() => void run(() => mesh.trashRestore!([f.id]))}>{T.restore}</Button>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </FoldRow>
  );
}
