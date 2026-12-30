// SyncProblems.tsx — a project's sync problem as a notice in the open chat, and the list it opens (a project's own page says it on its sync label instead). Never on a Resume card: cards carry no warning lines.
// Built from the app's shared pieces (Dialog, Button, CARD_LEVEL_1, ErrorState) so it looks like the rest of the app. Sentences live in mesh-words.ts (problemWords).
import { useCallback, useMemo, useState } from 'react';
import { useScreenOpen } from '../../shoot-mode';
import { Button, CARD_LEVEL_1, Dialog, ErrorState } from '../ui';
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
  return (
    <Dialog open onClose={onClose} busy={busy} layer={3} size="panel" title={W.renameTitle(changes.length)} screen="projects"
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button><Button onClick={() => void go()} disabled={busy}>{W.renameTitle(changes.length)}</Button></div>}>
      {problem && <div className="mb-2"><ErrorState variant="inline" message={problem} onRetry={() => void go()} busy={busy} /></div>}
      <div className="text-xs text-fg-2 leading-relaxed">{W.renameBody}</div>
      <div className="mt-3 grid grid-cols-2 gap-x-3 text-3xs font-bold uppercase text-fg-muted"><span>{W.renameNow}</span><span>{W.renameNew}</span></div>
      {changes.map((c) => (
        <div key={c.path} className="grid grid-cols-2 gap-x-3 py-2 text-xs border-b border-edge-dim last:border-b-0">
          <span className="text-fg-muted break-all">{c.path}</span><span className="text-fg break-all">{c.to}</span>
        </div>
      ))}
    </Dialog>
  );
}

const Card = ({ p, canResetup, deviceNames, onSetUp }: { p: MeshSyncProblemProject; canResetup: boolean; deviceNames: ReadonlyMap<string, string>; onSetUp: (p: MeshSyncProblemProject) => void }) => {
  const [renaming, setRenaming] = useState(false);
  const renames = nameChanges(p).length;
  const lines = distinctLines(p, deviceNames);
  const stopped = lines.some((l) => l.stopped);
  return (
    <div className={`${CARD_LEVEL_1} rounded-lg p-3 space-y-1.5`} data-sync-problem={p.project}>
      <div className="text-xs font-bold text-fg">{p.name}</div>
      {lines.map((l) => <div key={l.key} className="text-xs text-fg-2 leading-relaxed">{l.line}</div>)}
      {/* WHY only when the engine can do it (Q-5): a button for something that cannot happen would be a lie */}
      {stopped && canResetup && <Button size="sm" variant="secondary" onClick={() => onSetUp(p)}>{W.setUp}</Button>}
      {/* the way out of "These copies have diverged": nothing is combined until the person answers */}
      {p.items.some((i) => i.reason === DIVERGED) && canResetup && <Button size="sm" variant="secondary" onClick={() => onSetUp(p)}>{SW.title}</Button>}
      {renames > 0 && <Button size="sm" variant="secondary" onClick={() => setRenaming(true)}>{renames > 1 ? W.renameAll : W.renameOne}</Button>}
      {renaming && <RenameNamesDialog project={p} onClose={() => setRenaming(false)} />}
    </div>
  );
};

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
      <Dialog open onClose={onClose} busy={busy} layer={3} size="panel" title={SW.title} screen="chat/resume/sync-problems-confirm">
        {/* "No" changes nothing: both copies stay as they are, and the problem stays listed */}
        <SameProjectCard name={project.name} device={(apart.device && deviceNames.get(apart.device)) || copyWords.anotherDevice} copying={false} busy={busy} onYes={() => void go()} onNo={onClose}
          error={failed ? { message: W.setUpFailed, onRetry: () => void go() } : undefined} />
      </Dialog>
    );
  }
  return (
    <Dialog open onClose={onClose} busy={busy} layer={3} size="panel" title={W.confirmTitle} screen="chat/resume/sync-problems-confirm"
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button><Button onClick={() => void go()} disabled={busy}>{W.setUp}</Button></div>}>
      <div className="text-xs text-fg-2 leading-relaxed">{W.confirmBody(project.name)}</div>
      {failed && <div className="mt-2"><ErrorState message={W.setUpFailed} onRetry={() => void go()} busy={busy} /></div>}
    </Dialog>
  );
}

/** The list popup. `projectName` narrows it to one project (the mark on a row opens its own project first); without it every project with a problem is shown. */
export function SyncProblemsDialog({ open, onClose, only, startConfirm }: { open: boolean; onClose: () => void; only?: string; /** photo-only build: open straight on the set-up-again question */ startConfirm?: boolean }) {
  const { projects, canResetup, deviceNames } = useSyncProblems();
  const [shown, setShown] = useState(PROBLEM_CHUNK);
  const [confirm, setConfirm] = useState<MeshSyncProblemProject | null>(() => (startConfirm ? projects.find((p) => p.items.some((i) => i.reason === STOPPED || i.reason === DIVERGED)) ?? null : null));
  const rows = useMemo(() => (only !== undefined ? projects.filter((p) => pathKey(p.folder) === only) : projects), [projects, only]);
  return (
    <>
    <Dialog open={open} onClose={onClose} size="panel" title={W.title} screen="chat/resume/sync-problems">
      <div className="space-y-2">
        {rows.slice(0, shown).map((p) => <Card key={p.project} p={p} canResetup={canResetup} deviceNames={deviceNames} onSetUp={setConfirm} />)}
        {rows.length > shown && <Button size="sm" variant="secondary" onClick={() => setShown((n) => n + PROBLEM_CHUNK)}>Show more</Button>}
      </div>
    </Dialog>
      {confirm && <SetUpQuestion project={confirm} onClose={() => setConfirm(null)} />}
    </>
  );
};

/** Only what the person alone can put right is said in a chat; what the app retries by itself stays on the project's own page. */
const needsPerson = (reason: string): boolean => reason === 'windows-name' || reason === 'capitals-name' || reason === DIVERGED
  || (reason.startsWith('project-root-gone') && reason !== 'project-root-gone:unreadable');

/** In the open chat: the sentence, and a button to the list with its fixes. Draws nothing otherwise. */
export function SyncProblemNotice({ projectPath, chatId }: { projectPath: string; /** the tab's chat id: a chat that belongs to a local project with a problem (exact id, never a name) */ chatId?: string }) {
  const { projects, deviceNames } = useSyncProblems();
  const name = pathKey(projectPath);
  const [open, setOpen] = useState<false | 'list' | 'confirm'>(false);
  const troubled = projects.filter((p) => p.items.some((i) => needsPerson(i.reason)));
  const project = troubled.find((p) => !!chatId && p.chatIds?.includes(chatId)) ?? troubled.find((p) => pathKey(p.folder) === name);
  const item = project?.items.find((i) => needsPerson(i.reason));
  // WHY two screen openers (photo-only build, no-ops otherwise): `shoot` opens the list and its set-up-again question by name
  useScreenOpen('chat/resume/sync-problems', () => setOpen('list'), undefined, !!item);
  useScreenOpen('chat/resume/sync-problems-confirm', () => setOpen('confirm'), undefined, !!item);
  if (!project || !item) return null;
  return (
    <div className="px-2 sm:px-3 pb-1.5" data-sync-problem-notice="">
      <StatusStrip tone="warn" action={<Button variant="secondary" size="sm" className="shrink-0" onClick={() => setOpen('list')}>{W.mark}</Button>}>
        {problemLine(item.reason, item.device ? deviceNames.get(item.device) : undefined, item)}
      </StatusStrip>
      {open && <SyncProblemsDialog open onClose={() => setOpen(false)} only={pathKey(project.folder)} startConfirm={open === 'confirm'} />}
    </div>
  );
}
