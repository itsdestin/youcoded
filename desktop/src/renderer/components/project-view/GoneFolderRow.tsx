// The page of a synced project whose folder is gone from this device and is still on another one (simplify#Q-86, B "folder row"): one row with the missing folder, where it was, and the two ways back.
// Restore is the ordinary copy from another device (same ring, Stop, resume, no room); nothing returns by itself. Locate folder (not on phones) takes up a folder the person moved.
import { useState } from 'react';
import type { MeshFetchFailure, MeshOtherProject } from '../../../shared/mesh-devices-types';
import { awayDevice } from '../../state/away-projects';
import { abandonCopy, askCopy, askStopped, dismissCopy, useProjectCopy } from '../../state/project-copy';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { Button, CARD_LEVEL_2, Dialog, ErrorState } from '../ui';
import { BigViewer } from '../mesh/BigFile';
import { SameProjectCard } from '../mesh/SameProjectCard';
import { awayFile, awayWait, stopAway } from '../mesh/away-ring';
import { copyFacts, earlyRefusal, startCopy } from '../mesh/project-copy-actions';
import { copyFailure } from '../mesh/project-copy-failure';
import { goneWords as W, moveWords, problemWords, sameProjectWords, watchWords } from '../mesh/mesh-words';
import { useReach } from '../mesh/reach';
import { isAndroid } from '../../platform';
import { FolderIcon } from './icons';

type LocateProblem = 'other-project' | 'empty' | 'failed';

export function GoneFolderRow({ away, path, onLocated, onAsk }: {
  away: MeshOtherProject; path: string;
  /** Locate folder took up `folder`. */
  onLocated: (folder: string) => void;
  /** The copy would land on a folder that is there: the ordinary window asks what to do. */
  onAsk: () => void;
}) {
  const id = away.chatId;
  const copy = useProjectCopy(id);
  const [refused, setRefused] = useState<MeshFetchFailure | null>(null);
  const [locateProblem, setLocateProblem] = useState<LocateProblem | null>(null);
  // a chosen folder that is not known to be this project: nothing is joined until the person says it is
  const [unsure, setUnsure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reach = useReach();
  const holder = awayDevice(away);
  const coming = copy && copy.phase !== 'failed' && copy.phase !== 'stopped' ? copy : null;
  const offWhy = away.available && reach !== 'offline' ? null : reach === 'offline' ? watchWords.offlineHere : W.off(holder);

  const clear = (): void => { dismissCopy(id); setRefused(null); setLocateProblem(null); };
  const restore = async (): Promise<void> => {
    clear(); setBusy(true);
    const asking = askCopy(id);   // the ring from the tap on: finding the files takes a few seconds
    const facts = await copyFacts({ chatId: id });
    if (askStopped(asking)) { setBusy(false); return; }
    if (!facts.ok) { dismissCopy(id); setRefused(facts.failure); setBusy(false); return; }
    if (facts.facts.existing) { dismissCopy(id); setBusy(false); onAsk(); return; }
    const started = await startCopy(id, facts.facts);
    // Stop pressed while the start was on its way
    if (askStopped(asking)) { if (started.ok) { abandonCopy(id, started.job); void Promise.resolve(window.claude.mesh?.cancelFetchProject?.({ job: started.job })).catch((cause) => console.warn('[gone-folder] Stop did not reach the computer', cause)); } else dismissCopy(id); setBusy(false); return; }
    const early = started.ok ? earlyRefusal(id, started.job) : null;
    const failure = early ?? (started.ok ? null : started.failure);
    if (failure) { dismissCopy(id); setRefused(failure); }
    setBusy(false);
  };
  const locateIn = async (folder: string, confirmed?: boolean): Promise<void> => {
    clear(); setBusy(true);
    const r = await window.claude.mesh?.locateProject?.({ project: id, folder, ...(confirmed ? { confirmed } : {}) })
      .catch(() => ({ ok: false as const, reason: 'failed' as const }));
    setBusy(false); setUnsure(null);
    if (!r) return;
    if (r.ok) onLocated(r.folder);
    else if (r.reason === 'unrelated') setUnsure(folder);
    else setLocateProblem(r.reason === 'off' ? 'failed' : r.reason);
  };
  const locate = async (): Promise<void> => {
    const folder = await window.claude.dialog.openFolder();
    if (folder) await locateIn(folder);
  };
  // photo-only: what a chosen folder can lead to, without the system's folder window
  useScreenOpen('projects/gone/locate', () => void locateIn(`${path}-moved`));

  const failure = refused ?? (copy?.phase === 'failed' ? copy.failure ?? null : null);
  const words = failure ? copyFailure(failure, holder) : null;
  const general = { title: 'Something went wrong', explainer: "This step did not finish and no reason came back. Reporting it sends the app's logs along." };
  return (
    <div className="flex flex-col gap-3">
      <ScreenMark name="projects/gone" />
      <div className={`${CARD_LEVEL_2} rounded-lg p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 sm:min-h-[108px]`} data-gone-folder>
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <span className="shrink-0 inline-flex items-center justify-center w-11 h-11 rounded-lg border-2 border-dashed border-fg-faint text-fg-muted">
            <FolderIcon size={20} strokeWidth={1.5} />
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-sm font-medium text-fg">{W.missing}</span>
            <span className="font-mono text-xs text-fg-muted break-words min-w-0">{path}</span>
            {!coming && offWhy && <span className="text-xs text-fg-muted">{offWhy}</span>}
          </div>
        </div>
        {coming ? (
          <div className="shrink-0 flex flex-col items-center justify-center gap-1">
            <BigViewer file={awayFile(coming)} onStop={() => stopAway(coming)} />
            {awayWait(coming) && <span className="text-xs text-fg-muted">{awayWait(coming)}</span>}
          </div>
        ) : (
          <div className="shrink-0 flex flex-col-reverse sm:flex-row gap-2">
            {/* none on a phone: the Android app has no folder chooser (its backend's dialog always cancels) */}
            {!isAndroid() && <Button variant="secondary" size="lg" disabled={busy} onClick={() => void locate()}>{W.locate}</Button>}
            <Button size="lg" disabled={busy || !!offWhy} onClick={() => void restore()}>{W.restore}</Button>
          </div>
        )}
      </div>
      {words && (words.message ? <ErrorState message={words.message} onRetry={() => void restore()} /> : <ErrorState title={words.title} explainer={words.explainer} onRetry={() => void restore()} />)}
      {locateProblem === 'other-project' && <ErrorState message={W.otherProject} onRetry={() => void locate()} />}
      {locateProblem === 'empty' && <ErrorState message={problemWords.rootEmpty} onRetry={() => void locate()} />}
      {locateProblem === 'failed' && <ErrorState {...general} onRetry={() => void locate()} />}
      {(words || locateProblem) && <ScreenMark name="projects/gone/notice" />}
      {unsure && (
        <Dialog open onClose={() => setUnsure(null)} busy={busy} size="panel" title={sameProjectWords.title} screen="projects/gone/locate">
          <SameProjectCard name={away.name} device={holder} copying={false} busy={busy} onYes={() => void locateIn(unsure, true)} onNo={() => setUnsure(null)} noLabel={moveWords.cancel} />
        </Dialog>
      )}
    </div>
  );
}
