// SyncProblems.tsx — a project's sync problem as a notice in the open chat, and the windows its sync box opens. Never on a Resume card: cards carry no warning lines.
// Built from the app's shared pieces (Dialog, Button, CARD_LEVEL_1, ErrorState) so it looks like the rest of the app. Sentences live in mesh-words.ts (problemWords).
import { useCallback, useState } from 'react';
import { showProject } from '../../state/show-project';
import { Button, Dialog, ErrorState, SettingRow } from '../ui';
import { StatusStrip } from '../ui/StatusStrip';
import { SameProjectCard } from './SameProjectCard';
import { copyWords, QUIET_PROBLEMS, problemLine, problemWords as W, sameProjectWords as SW } from './mesh-words';
import { pathKey, refreshSyncProblems, useSyncProblems } from '../../state/sync-problems';
import type { MeshSyncProblemProject } from '../../../shared/mesh-devices-types';

/** A list of the user's own things is drawn one chunk at a time (renderer-lists rule): 50, then a button for more. */
export const PROBLEM_CHUNK = 50;
const STOPPED = 'project-root-gone:history-gone';

/** What this project's own label and box say: every sentence, whether any of them turns the label red, and which way out applies. */
export function projectProblems(all: readonly MeshSyncProblemProject[], folder: string, deviceNames: ReadonlyMap<string, string>) {
  const key = pathKey(folder);
  const project = all.find((p) => pathKey(p.folder) === key && p.items.length > 0);
  if (!project) return null;
  return {
    project,
    lines: distinctLines(project, deviceNames).map((l) => l.line),
    red: project.items.some((i) => !QUIET_PROBLEMS.has(i.reason)),
    setUp: project.items.some((i) => i.reason === STOPPED),
    diverged: project.items.some((i) => i.reason === DIVERGED),
    missing: project.items.every((i) => i.reason === 'project-root-gone:missing'),
    // newer files sit on a device that is off: the project's own label says so, in place of "Synced"
    behind: project.items.filter((i) => i.reason === 'newer-files-elsewhere').map((i) => problemLine(i.reason, i.device ? deviceNames.get(i.device) : undefined))[0],
    unknown: project.items.some((i) => i.reason !== CAPITALS_RENAME && problemLine(i.reason, undefined, i) === W.general),
    renames: nameChanges(project),
  };
}

/** One sentence per distinct thing, in the order the engine gave them (the same reason for ten files is said once; two different devices are two sentences). */
function distinctLines(p: MeshSyncProblemProject, deviceNames: ReadonlyMap<string, string>): Array<{ key: string; line: string; stopped: boolean }> {
  const seen = new Set<string>(); const out: Array<{ key: string; line: string; stopped: boolean }> = [];
  const unsavable = p.items.filter((i) => i.reason === 'windows-name').length;
  for (const it of p.items) {
    if (it.reason === CAPITALS_RENAME) continue;   // said by its pair's line; this one only feeds "Rename all"
    if (it.reason === 'windows-name' && unsavable > 1) {
      if (!seen.has(it.reason)) { seen.add(it.reason); out.push({ key: it.reason, line: W.windowsNames(unsavable), stopped: false }); }
    } else if (it.reason === 'windows-name') out.push({ key: it.path ?? it.reason, line: problemLine(it.reason, undefined, it), stopped: false });
    if (it.reason === 'windows-name') {
      const on = !it.to && it.device ? deviceNames.get(it.device) : undefined;
      if (on && !seen.has('rename-there')) { seen.add('rename-there'); out.push({ key: 'rename-there', line: W.renameThere(unsavable, on), stopped: false }); }
      continue;
    }
    const line = problemLine(it.reason, it.device ? deviceNames.get(it.device) : undefined, it);
    if (!seen.has(line)) { seen.add(line); out.push({ key: line, line, stopped: it.reason === STOPPED }); }
    const there = (it.reason === 'capitals-name' || it.reason === 'capitals-folders') && it.device ? deviceNames.get(it.device) : undefined;
    if (there && !seen.has('rename-there')) { seen.add('rename-there'); out.push({ key: 'rename-there', line: W.renameThere(2, there), stopped: false }); }
  }
  return out;
}

const DIVERGED = 'diverged';

const CAPITALS_RENAME = 'capitals-rename';

/** The files to give another name, each with the name suggested for it. */
const nameChanges = (p: MeshSyncProblemProject): Array<{ path: string; to: string }> => p.items.flatMap((i) => ((i.reason === 'windows-name' || i.reason === CAPITALS_RENAME) && i.path && i.to ? [{ path: i.path, to: i.to }] : []));

/** Old and new names side by side; one press renames them all. */
export function RenameNamesDialog({ project, onClose }: { project: MeshSyncProblemProject; onClose: () => void }) {
  const [changes, setChanges] = useState(() => nameChanges(project));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const go = async () => {
    setBusy(true); setProblem(null);
    try {
      const r = await window.claude?.mesh?.renameForWindows?.({ project: project.project, changes });
      if (!r?.ok) setProblem(W.renameFailed);
      else {
        await refreshSyncProblems();
        const left = changes.filter((c) => r.left.includes(c.path));
        if (left.length === 0) { onClose(); return; }
        setChanges(left); setProblem(W.renameLeft(left.length));
      }
    } catch (cause) { console.warn('[sync-problems] rename failed', cause); setProblem(W.renameFailed); }
    setBusy(false);
  };
  const [shown, setShown] = useState(PROBLEM_CHUNK);
  return (
    <Dialog open onClose={onClose} busy={busy} layer={3} size="panel" title={W.renameTitle(changes.length)} subtitle={W.renameBody} screen="projects"
      // a failure's notice carries Try again, so there is never a second button for the same press
      footer={problem ? undefined : <Button className="w-full" onClick={() => void go()} disabled={busy}>{W.renameTitle(changes.length)}</Button>}>
      <div className="space-y-2">
        {problem && <ErrorState variant="inline" message={problem} onRetry={() => void go()} busy={busy} />}
        {changes.slice(0, shown).map((c) => <SettingRow key={c.path} variant="item" title={<span className="break-all">{c.path}</span>} description={<span className="break-all">{W.renameNewName(c.to)}</span>} />)}
        {changes.length > shown && <Button className="w-full" variant="secondary" onClick={() => setShown((n) => n + PROBLEM_CHUNK)}>Show more</Button>}
      </div>
    </Dialog>
  );
}

/** The question asked before sync is set up again, and "is this the same project?" for two copies that have gone apart. Nothing changes until it is answered. */
export function SetUpQuestion({ project, onClose }: { project: MeshSyncProblemProject; onClose: () => void }) {
  const { deviceNames } = useSyncProblems();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const apart = project.items.find((i) => i.reason === DIVERGED);
  const go = useCallback(async () => {
    setBusy(true); setFailed(false);
    try {
      const r = await window.claude?.mesh?.resetupProject?.({ project: project.project });
      if (r?.ok) { onClose(); await refreshSyncProblems(); } else setFailed(true);
    } catch (cause) { console.warn('[sync-problems] set up again failed', cause); setFailed(true); }
    setBusy(false);
  }, [project, onClose]);
  if (apart) {
    return (
      <Dialog open onClose={onClose} busy={busy} layer={3} size="panel" title={SW.title} screen="projects">
        {/* "No" changes nothing: both copies stay as they are, and the problem stays listed */}
        <SameProjectCard name={project.name} device={(apart.device && deviceNames.get(apart.device)) || copyWords.anotherDevice} copying={false} busy={busy} onYes={() => void go()} onNo={onClose}
          error={failed ? { message: W.setUpFailed, onRetry: () => void go() } : undefined} />
      </Dialog>
    );
  }
  return (
    <Dialog open onClose={onClose} busy={busy} layer={3} size="panel" title={W.confirmTitle} screen="projects"
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button><Button onClick={() => void go()} disabled={busy}>{W.setUp}</Button></div>}>
      <div className="text-xs text-fg-2 leading-relaxed">{W.confirmBody(project.name)}</div>
      {failed && <div className="mt-2"><ErrorState message={W.setUpFailed} onRetry={() => void go()} busy={busy} /></div>}
    </Dialog>
  );
}

/** Only what the person alone can put right is said in a chat; what the app retries by itself stays on the project's own page. */
const needsPerson = (reason: string): boolean => reason === 'windows-name' || reason === 'capitals-name' || reason === DIVERGED
  || (reason.startsWith('project-root-gone') && reason !== 'project-root-gone:unreadable');

/** In the open chat: one sentence, and Fix, which opens the project with its sync box, where the way out is. Draws nothing otherwise. */
export function SyncProblemNotice({ projectPath, chatId }: { projectPath: string; /** the tab's chat id: a chat that belongs to a local project with a problem (exact id, never a name) */ chatId?: string }) {
  const { projects } = useSyncProblems();
  const name = pathKey(projectPath);
  const troubled = projects.filter((p) => p.items.some((i) => needsPerson(i.reason)));
  const project = troubled.find((p) => !!chatId && p.chatIds?.includes(chatId)) ?? troubled.find((p) => pathKey(p.folder) === name);
  if (!project) return null;
  // one file only when every fault names it: anything unnamed could be any number of files
  const faults = project.items.filter((i) => !QUIET_PROBLEMS.has(i.reason));
  const oneFile = faults.every((i) => !!i.path) && new Set(faults.map((i) => i.path)).size === 1;
  return (
    <div className="px-2 sm:px-3 pb-1.5" data-sync-problem-notice="">
      <StatusStrip tone="warn" action={<Button variant="primary" size="sm" className="shrink-0" onClick={() => showProject(project.folder, { syncBox: true })}>{W.fix}</Button>}>
        {oneFile ? W.notSyncingOne : W.notSyncing}
      </StatusStrip>
    </div>
  );
}
