// ProjectHero — the top card of Project View: the project name (opens the switcher; it wraps,
// never truncates), path and GitHub links, description, counts, sync pill, management actions
// and New conversation (the card's one accent button).
import type { MeshSyncProblemProject } from '../../../shared/mesh-devices-types';
import { RenameNamesDialog, SetUpQuestion, projectProblems } from '../mesh/SyncProblems';
import { problemWords, sameProjectWords } from '../mesh/mesh-words';
import { useSyncProblems } from '../../state/sync-problems';
import { takeSyncBoxRequest } from '../../state/show-project';
import { announce, announceFailed } from '../../utils/announce';
import { openFile } from '../../utils/open-file';
import React, { useEffect, useRef, useState } from 'react';
import { useEscClose } from '../../hooks/use-esc-close';
import type { CentralIndexProject } from '../../../shared/artifacts/types';
import { getCapabilities } from '../../platform';
import { canKeepProjectFiles } from '../../can-keep-project-files';
import { ONLY_HERE, waitingSentence, type SyncDot } from '../sync-dot-state';
import { useReach } from '../mesh/reach';

// Computed live in ProjectView, not the stored stats.artifactCount.
interface HeroStats {
  // null = gated root (home/drive root: no scan).
  files: number | null;
  importedChats?: number;
  // Discovery hit a cap — render "N+".
  filesTruncated?: boolean;
  // null = the read failed: show "—", never "0".
  conversations: number | null;
  contextFiles: number | null;
  activeLabel: string;
}

/** "N", or "—" when that count could not be read. */
export function formatCount(n: number | null): string {
  return n === null ? '—' : String(n);
}

export function formatFileCount(files: number | null, truncated?: boolean): string {
  if (files === null) return '—';
  return truncated ? `${files.toLocaleString()}+` : String(files);
}
// null when the project folder has no git remote.
interface HeroRepo {
  webUrl?: string;
  owner?: string;
  name?: string;
}

// Per-project sync props, derived in ProjectView from syncSpaces.status().
interface HeroSync {
  dot: SyncDot;
  spaceId: string | null;
  lastSynced: string | null;
  errorMessage: string | null;
  /** The device this project is waiting for; '' when nothing may be said about it. */
  waitingFor?: string | null;
  /** Who does not have the latest yet, as a sentence for the "Synced" box. */
  stillMissing?: string[];
  /** What is not syncing, one row each, for the top of the box. */
  notSynced?: Array<{ name: string; hint: string }>;
  /** Handed to Report bug / Diagnose, never drawn in the box. */
  reportDetail?: string;
  // Stop syncing on this project (until Enable sync is pressed again), unlike the global "Sync is off".
  stopped: boolean;
}


// A refused change must say so. `refused` = the channel answered no. A synced-project call can
// REJECT after writing locally (the push is last), so that is only logged; a plain folder's
// rejection is a real failure.
function refused(r: unknown): { yes: boolean; why?: unknown } {
  if (r === false) return { yes: true };
  if (r && typeof r === 'object' && (r as { ok?: unknown }).ok === false) return { yes: true, why: (r as { error?: unknown }).error };
  return { yes: false };
}
/** `sayWhy`: the computer's refusals for this call are written for the person, so show them as they are. */
async function reportOutcome(what: string, call: Promise<unknown> | undefined, rejectionIsFailure: boolean, sayWhy = false): Promise<void> {
  try {
    const r = refused(await call);
    if (r.yes && sayWhy && typeof r.why === 'string') announce(r.why, { durationMs: 5000 });
    else if (r.yes) announceFailed(what, r.why);
  } catch (e) {
    if (rejectionIsFailure) announceFailed(what, e);
    else console.warn(`[project-hero] ${what}: the call rejected (the change may still have been saved locally):`, e);
  }
}

interface ProjectHeroProps {
  project: CentralIndexProject;
  // Synced name from the cross-device registry; preferred over the folder name.
  displayName?: string | null;
  // Registry description when synced, else the saved-folders one. Empty → "Add a description".
  description?: string | null;
  stats: HeroStats;
  repo: HeroRepo | null;
  onOpenSwitcher: () => void;
  onNewConversation: (cwd: string) => void;
  sync: HeroSync | null;             // null → syncSpaces unavailable: render no sync line
  /** A device that still has this project while its folder is gone here. */
  elsewhere?: string | null;
  /** Set when the folder is gone here and `device` still has the project: the card is then the name, the chip and `row`. */
  gone?: { device: string; row: React.ReactNode } | null;
  onTurnOnSync: () => void;
  onSyncNow: (spaceId: string) => void;
  onRenamed: () => void;             // parent refreshes the list after a rename / stop
  canRemove: boolean;  // synced ones leave this computer's list only
  onRemove: () => void;
}

// lucide-style chevron-down (matches prototype IC.chevDown).
export function ChevronDown({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

import { createPortal } from 'react-dom';
import { FolderIcon, GitHubIcon, CogIcon } from './icons';
import { Button, Callout, Dialog, Pill, SectionLabel, TextInput, Textarea } from '../ui';
import { SyncBox, type SyncBoxState } from './SyncBox';
import { BugReportPopup, type ReportContext } from '../development/BugReportPopup';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { OverlayPanel } from '../overlays/Overlay';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
// The cap comes from the shared type.
// the input's cap in lockstep with the shared type instead of re-typing 200.
import { PROJECT_DESCRIPTION_MAX } from '../../../shared/artifacts/types';
import { Tooltip } from '../ui';
import { useScreenOpen } from '../../shoot-mode';

const MENU_WIDTH = 240;
const SYNC_POPOVER_WIDTH = 320;

/** One cog-menu row. `danger` rows are red at rest. */
interface MenuItem {
  key: string;
  label: string;
  onClick: () => void;
  danger?: boolean;
}

export function ProjectHero({
  project,
  displayName,
  description,
  stats,
  repo,
  onOpenSwitcher,
  onNewConversation,
  sync,
  elsewhere,
  gone,
  onTurnOnSync,
  onSyncNow,
  onRenamed,
  canRemove,
  onRemove,
}: ProjectHeroProps) {
  const showRepoSlug = !!(repo?.webUrl && repo.owner && repo.name);
  // Capability, not a platform-name guess.
  const canOpenInOs = getCapabilities().openInOs;

  // Synced display name wins over the folder name.
  const shownName = displayName || project.name;
  // The folder name is the immutable sync identity; non-null only when synced.
  const syncedFolderName = sync?.spaceId?.startsWith('project:')
    ? sync.spaceId.slice('project:'.length)
    : null;

  // What Stop syncing names: a synced project's folder name, or `mesh:<folder>` for one kept in step only between the person's devices.
  const stopName = syncedFolderName ?? (sync?.spaceId?.startsWith('mesh:') ? sync.spaceId : null);

  // Inline rename, reset when the project changes so a draft cannot bleed into the next.
  const [renaming, setRenaming] = useState(false);
  const [nickname, setNickname] = useState(shownName);
  useEffect(() => { setNickname(shownName); setRenaming(false); }, [project.path, shownName]);
  // Escape goes to the app's listener before the field: register each edit above the Projects screen's own
  // entry, or Escape closes the whole screen. The ref stops the closing field's blur saving what was dropped.
  const dropped = useRef(false);
  useEscClose(renaming, () => { dropped.current = true; setNickname(shownName); setRenaming(false); });
  const startRename = () => { dropped.current = false; setRenaming(true); };
  const commitRename = async () => {
    if (dropped.current) return;
    const n = nickname.trim();
    setRenaming(false);
    if (!n || n === shownName) return;
    if (syncedFolderName) {
      // Changes the synced DISPLAY name on every device; never the folder on disk.
      await reportOutcome('rename this project', (window.claude as any).syncSpaces.renameProject?.(syncedFolderName, n), false);
    } else {
      // Plain folder: a picker nickname only.
      await reportOutcome('rename this project', (window.claude as any).folders.rename(project.path, n), true);
    }
    onRenamed();
  };

  // Description: same inline-edit rules as rename.
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(description ?? '');
  useEffect(() => { setDescDraft(description ?? ''); setEditingDesc(false); }, [project.path, description]);
  // Size the editor to its text. 'auto' first, or it can only ever grow.
  const fitDescHeight = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };

  useEscClose(editingDesc, () => { dropped.current = true; setDescDraft(description ?? ''); setEditingDesc(false); });
  const startDescription = () => { dropped.current = false; setEditingDesc(true); };
  const commitDescription = async () => {
    if (dropped.current) return;
    const d = descDraft.trim();
    setEditingDesc(false);
    if (d === (description ?? '').trim()) return;
    if (syncedFolderName) {
      // Synced: rides the project registry. No `?.`: a missing channel should fail loudly.
      await reportOutcome('save the description', (window.claude as any).syncSpaces.setProjectDescription(syncedFolderName, d), false);
    } else {
      // Plain folder. `d` must stay a string: the handler's trim() has no null guard.
      await reportOutcome('save the description', window.claude.folders.setDescription(project.path, d), true);
    }
    onRenamed();
  };

  // Stop syncing asks first: it detaches every device and keeps local copies.
  const [confirmingStop, setConfirmingStop] = useState(false);
  useReach(); // the waiting sentence is drawn again when the network comes or goes
  useEffect(() => { setConfirmingStop(false); }, [project.path]);
  const commitStop = async () => {
    setConfirmingStop(false);
    if (!stopName) return;
    await reportOutcome('stop syncing this project', (window.claude as any).syncSpaces.stopProject?.(stopName), false, true);
    onRenamed(); // optimistic refresh; a Personal `synced` event also refreshes
  };

  useScreenOpen('projects/stop-sync', () => setConfirmingStop(true)); // photo-only build: `shoot` opens it by name
  // Below 640px the management actions collapse behind a cog, or the name is crushed.
  const narrow = useNarrowViewport();
  const menu = useAnchoredMenu<HTMLButtonElement>(MENU_WIDTH, 'right');
  // The sync pill's popover, left-aligned with it.
  const syncMenu = useAnchoredMenu<HTMLButtonElement>(SYNC_POPOVER_WIDTH, 'left');

  // Sync actions live in the pill's popover at every width; the cog is management only.
  const destructiveAction: MenuItem | null =
    canRemove
      ? { key: 'remove', label: 'Remove from YouCoded', onClick: onRemove, danger: true }
      : null;

  // Path and repo are click targets on the card itself, so not repeated here.
  const menuItems: MenuItem[] = [
    { key: 'rename', label: 'Rename', onClick: startRename },
    ...(destructiveAction ? [destructiveAction] : []),
  ];

  // Try again was pressed for this project and it is still failing.
  const [retried, setRetried] = useState<string | null>(null);
  const [report, setReport] = useState<ReportContext | null>(null);
  useEffect(() => { if (sync?.dot.color === 'green') setRetried(null); }, [sync?.dot.color]);

  // The pill's five states: `short` on the pill, the rest in the box behind it (SyncBox), so no
  // state's action is unreachable. The dot is the one sanctioned status colour (sync-spaces.md).
  const onStop = stopName && !sync?.stopped ? syncMenu.choose(() => setConfirmingStop(true)) : null;
  const spaceId = sync?.spaceId ?? null;
  const syncNow = spaceId ? syncMenu.choose(() => onSyncNow(spaceId)) : null;
  const { projects: troubled, deviceNames, canResetup } = useSyncProblems();
  const [setUpFor, setSetUpFor] = useState<MeshSyncProblemProject | null>(null);
  const [renameFor, setRenameFor] = useState<typeof setUpFor>(null);
  // Stopped on purpose outranks anything the engine remembers.
  const problems = sync?.stopped ? null : projectProblems(troubled, project.path, deviceNames);
  // A missing folder another device still has is not a problem to act on: the label says where the files are.
  const onlyThere = problems?.missing && elsewhere ? elsewhere : null;
  // A missing folder outranks sync state, as in the project switcher.
  const plainPill: { short: string; tone: string; /** null: the chip is a fact, not a button */ box: SyncBoxState | null } | null = !sync || project.missing ? null
    : sync.dot.home ? { short: ONLY_HERE, tone: 'text-fg-2', box: null }
    : sync.dot.color === 'green'
      // The dot carries the colour; the words stay text colour.
      ? { short: sync.lastSynced ? `Synced ${sync.lastSynced}` : 'Synced', tone: 'text-fg-2', box: { kind: 'synced', onSyncNow: syncNow, onStop, missing: sync.stillMissing } }
    : sync.dot.color === 'red'
      ? {
          short: 'Sync problem', tone: 'text-fg-2',
          box: {
            kind: 'failed', detail: sync.errorMessage ?? null, again: retried === project.path, onStop,
            onRetry: syncNow && syncMenu.choose(() => { setRetried(project.path); onSyncNow(spaceId!); }),
            onReport: syncMenu.choose(() => setReport({ surface: 'Projects sync', ...(sync.reportDetail ? { error: sync.reportDetail } : {}) })),
            onDiagnose: syncMenu.choose(() => setReport({ surface: 'Projects sync', diagnose: true, ...(sync.reportDetail ? { error: sync.reportDetail } : {}) })),
          },
        }
    : sync.waitingFor != null
      ? { short: 'Waiting', tone: 'text-fg-2', box: { kind: 'waiting', device: sync.waitingFor, detail: waitingSentence(sync.waitingFor), onStop } }
    // Same words as the project switcher's chip.
    : sync.stopped
      ? { short: 'Sync paused', tone: 'text-fg-2', box: { kind: 'stopped', onTurnOn: syncMenu.choose(onTurnOnSync) } }
    : !sync.spaceId
      ? { short: ONLY_HERE, tone: 'text-fg-2', box: { kind: 'not-synced', onTurnOn: syncMenu.choose(onTurnOnSync) } }
      // The global switch lives in Settings, also for a folder already in YouCoded Projects that never left this device.
      : { short: sync.dot.label === ONLY_HERE ? ONLY_HERE : 'Sync off', tone: sync.dot.label === ONLY_HERE ? 'text-fg-2' : 'text-fg-dim', box: { kind: 'off', onOpenSettings: syncMenu.choose(() => window.dispatchEvent(new CustomEvent('youcoded:open-sync'))) } };
  const red = !!problems?.red && !onlyThere;
  const failedBox = plainPill?.box?.kind === 'failed';
  // the way out of what is wrong, if this device has one
  const problemFix = !red ? null : canResetup && (problems!.setUp || problems!.diverged) ? { label: problems!.diverged ? sameProjectWords.title : problemWords.setUp, onClick: syncMenu.choose(() => setSetUpFor(problems!.project)) }
    : problems!.renames.length > 0 ? { label: problems!.renames.length > 1 ? problemWords.renameAll : problemWords.renameOne, onClick: syncMenu.choose(() => setRenameFor(problems!.project)) } : null;
  const offered: typeof plainPill = onlyThere ? { short: `Only on ${onlyThere}`, tone: 'text-fg-2', box: { kind: 'note', text: problems!.lines.join(' ') } }
    : red && !failedBox ? {
        short: 'Sync problem', tone: 'text-fg-2',
        box: {
          kind: 'problem', message: problems!.lines.join(' '), onStop,
          setUp: problemFix,
          onReport: problems!.unknown ? syncMenu.choose(() => setReport({ surface: 'Projects sync' })) : null,
        },
      }
    : problems?.behind && !failedBox ? { short: problems.behind, tone: 'text-fg-2', box: sync?.notSynced?.length ? { kind: 'note', text: problems.behind } : null }
    : plainPill;
  // Sentences that sit above what the box already offers: the small ones, or those beside a failing save.
  const notices = problems && !onlyThere && offered === plainPill ? problems.lines : [];
  // a failing save keeps its own notice, so the problem's way out sits in the notice above it
  const noticeFix = failedBox && canKeepProjectFiles() ? problemFix : null;
  // Where project files cannot be kept, the chip states the fact and offers nothing (a note has nothing to press).
  const syncPill: typeof plainPill = offered?.box && offered.box.kind !== 'note' && !canKeepProjectFiles() ? { ...offered, box: null } : offered;
  // "Fix" in a chat asked for this box; it waits for the problem list so the box opens with the fix in it
  const canOpenBox = !!syncPill?.box && !!problems;
  const openBoxRef = syncMenu.anchorRef;
  useEffect(() => { if (canOpenBox && takeSyncBoxRequest(project.path)) openBoxRef.current?.click(); }, [canOpenBox, project.path, openBoxRef]);
  const dot = red ? 'red' : onlyThere ? 'gray' : sync?.dot.color;

  return (
        // Stacks below 640px. data-guide-anchor: the first-run tour rings this card.
    // once a project exists (a fresh install rings "Add a project" instead).
    // (on the gone card the name's line box adds space of its own, so a smaller gap than the padding sits the row evenly)
    <div className={`layer-surface p-3 sm:p-5 flex flex-col gap-3 ${gone ? 'sm:gap-3.5' : 'sm:gap-4'}`} data-guide-anchor="project-hero">
      {/* Content column plus the narrow-only cog, top right. */}
      <div className="flex items-start justify-between gap-3">
        {/* flex-1 is load-bearing: without it the column sizes to max-content and opening the
            description <textarea> narrows it, re-wrapping the text. */}
        <div className="flex-1 min-w-0">
        {/* The design guide's section heading. */}
        <SectionLabel className="mb-1.5">
          Project
        </SectionLabel>

        {/* Switcher trigger. The name wraps, never truncates. */}
        {/* Renaming swaps the heading itself for the field. */}
        {renaming ? (
          <TextInput
            size="sm"
            value={nickname}
            autoFocus
            aria-label="Project nickname"
            className="text-2xl font-semibold w-full"
            onChange={(e) => setNickname(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void commitRename(); }}
            onBlur={() => void commitRename()}
          />
        ) : (
          <div className="flex items-center gap-x-3 gap-y-2 flex-wrap">
          <Tooltip text="Switch project">
            <button
              type="button"
              onClick={onOpenSwitcher}
              className="group flex items-start gap-2 text-left rounded-md -ml-1 px-1 py-0.5 hover:bg-inset transition-colors"
            >
              <span className="text-2xl font-semibold text-fg leading-tight whitespace-normal break-words">
                {shownName}
              </span>
              <span className="text-fg-muted group-hover:text-fg shrink-0 mt-1.5">
                <ChevronDown size={18} />
              </span>
            </button>
          </Tooltip>
          {gone && <Pill tone="neutral" dot>Only on {gone.device}</Pill>}
          </div>
        )}

        {!gone && (<>
        {/* Path and owner/name are both click targets. */}
        <div className="flex items-center gap-2 mt-1.5 min-w-0">
          <Tooltip text={canOpenInOs ? 'Show in folder' : project.path}>
            <button
              type="button"
              onClick={canOpenInOs ? () => openFile(project.path, 'open the folder') : undefined}
              disabled={!canOpenInOs}
              className="inline-flex items-center gap-1 min-w-0 text-fg-muted hover:text-fg-2 transition-colors disabled:cursor-default"
            >
              <FolderIcon size={13} />
              <span
                className={`font-mono text-xs truncate ${canOpenInOs ? 'underline decoration-dotted underline-offset-2 decoration-fg-faint hover:decoration-fg-muted' : ''}`}
              >
                {project.path}
              </span>
            </button>
          </Tooltip>
          {project.missing && !onlyThere && (
            <Tooltip text="This folder isn't where it was — it was moved or deleted outside YouCoded.">
              <span className="shrink-0 flex">
                <Pill tone="warning" dot>Folder missing</Pill>
              </span>
            </Tooltip>
          )}
          {showRepoSlug && (
            <>
              <span className="text-fg-faint shrink-0">·</span>
              <Tooltip text={`Open ${repo!.owner}/${repo!.name} on GitHub`}>
                <button
                  type="button"
                  onClick={() => void Promise.resolve(window.claude.shell.openExternal(repo!.webUrl!)).catch((e) => announceFailed('open the page', e))}
                  className="inline-flex items-center gap-1 text-xs text-fg-dim hover:text-fg-2 shrink-0 transition-colors"
                >
                  <GitHubIcon size={13} />
                  <span className="underline decoration-dotted underline-offset-2 decoration-fg-faint hover:decoration-fg-muted">
                    {repo!.owner}/{repo!.name}
                  </span>
                </button>
              </Tooltip>
            </>
          )}
        </div>

        {/* Description, in curly quotes and italics: the user's own words. */}
        {editingDesc ? (
          // A Textarea so the editor wraps like the text it replaces and the card does not
          // jump. Enter still commits.
          <Textarea
            ref={fitDescHeight}
            value={descDraft}
            rows={1}
            autoFocus
            aria-label="Project description"
            placeholder="What is this project?"
            // A plain text box inside the card's margins (no hang, no italics).
            className="mt-1.5 w-full max-w-[46rem] overflow-hidden"
            // Capped as typed, to the main process's own limit.
            maxLength={PROJECT_DESCRIPTION_MAX}
            onChange={(e) => { setDescDraft(e.target.value); fitDescHeight(e.currentTarget); }}
            onKeyDown={(e) => {
              // Commit instead of inserting a newline.
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void commitDescription(); }
            }}
            onBlur={() => void commitDescription()}
          />
        ) : description ? (
          <Tooltip text="Edit description">
            <button
              type="button"
              onClick={startDescription}
              // Hangs into the margin so the words line up with the name.
              className="mt-1.5 block text-left rounded-lg border border-transparent -ml-2.5 px-2.5 py-1.5 hover:bg-inset transition-colors max-w-[46rem]"
            >
              <span className="text-sm italic text-fg-dim">“{description}”</span>
            </button>
          </Tooltip>
        ) : (
          // Dashed outline so it reads as a control, not a label.
          <button
            type="button"
            onClick={startDescription}
            className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-dashed border-edge-dim px-2 py-1 text-xs text-fg-muted hover:text-fg hover:border-edge hover:bg-inset transition-colors"
          >
            <span aria-hidden="true" className="text-sm leading-none">+</span>
            Add a description
          </button>
        )}

        {/* Counts. */}
        <div className="flex flex-wrap gap-4 mt-3 text-xs text-fg-muted">
          <span><b className="text-fg-2 font-semibold">{formatFileCount(stats.files, stats.filesTruncated)}</b> files</span>
          {!(stats.importedChats && !stats.conversations) && (
            <span><b className="text-fg-2 font-semibold">{formatCount(stats.conversations)}</b> conversations</span>
          )}
          {!!stats.importedChats && (
            <span><b className="text-fg-2 font-semibold">{stats.importedChats.toLocaleString()}</b> imported chat{stats.importedChats === 1 ? '' : 's'}</span>
          )}
          <span><b className="text-fg-2 font-semibold">{formatCount(stats.contextFiles)}</b> instructions &amp; memories</span>
          <span>active <b className="text-fg-2 font-semibold">{stats.activeLabel}</b></span>
        </div>
        </>)}

        </div>

        {gone && !narrow && (
          <div className="shrink-0 flex items-center gap-2">
            {!renaming && <Button variant="secondary" size="sm" onClick={startRename}>Rename</Button>}
            {canRemove && <Button variant="danger-outline" size="sm" onClick={onRemove}>Remove from YouCoded</Button>}
          </div>
        )}

        {/* Narrow-only cog. */}
        {narrow && (
          <Tooltip text="Project settings">
            <button
              ref={menu.anchorRef}
              type="button"
              onClick={menu.toggle}
              className={`coarse-hit shrink-0 p-2 rounded-md border border-edge transition-colors ${
                menu.open ? 'bg-inset text-fg' : 'text-fg-muted hover:text-fg hover:bg-inset'
              }`}
              aria-label="Project settings"
              aria-haspopup="menu"
              aria-expanded={menu.open}
            >
              <CogIcon size={16} />
            </button>
          </Tooltip>
        )}
      </div>

      {/* Management actions left, New conversation right (always rendered). */}
      {gone ? gone.row : (
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        {/* The cluster renders at every width because the sync pill is in it; only the
            management buttons move to the cog. Rename is a nickname; its field is at the heading. */}
        {(syncPill || !narrow) && (
          <div className="flex flex-wrap items-center gap-2">
            {/* Sync pill; its popover carries the state's action. */}
            {syncPill && (
              <button
                type="button"
                ref={syncMenu.anchorRef}
                onClick={syncMenu.toggle}
                disabled={!syncPill.box}
                aria-expanded={syncMenu.open}
                aria-label={`Sync status: ${syncPill.short}`}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 transition-colors ${
                  // Unfilled at rest; transparent → bg-inset is the hover that shows in every theme.
                  syncMenu.open
                    ? 'border-edge bg-well'
                    : syncPill.box ? 'border-edge-dim hover:bg-inset hover:border-edge' : 'border-edge-dim'
                }`}
              >
                {/* Plain dot, as in ProjectSwitcher. */}
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    dot === 'green' ? 'bg-green-400'
                    : dot === 'red' ? 'bg-red-400'
                    : 'bg-fg-faint'
                  }`}
                />
                <span className={`text-2xs font-medium ${syncPill.tone}`}>{syncPill.short}</span>
              </button>
            )}
            {!narrow && !renaming && (
              <Button variant="secondary" size="sm" onClick={startRename}>
                Rename
              </Button>
            )}
            {/* danger-outline: destructive actions read as such at rest. */}
            {!narrow && (canRemove ? (
              <Button variant="danger-outline" size="sm" onClick={onRemove}>
                Remove from YouCoded
              </Button>
            ) : syncedFolderName ? (
              // Synced: Stop syncing is in the pill's popover, which also states "stopped".
              null
            ) : (
              // Explains why there is no Remove button.
              <span className="text-2xs text-fg-muted">Managed by sync</span>
            ))}
          </div>
        )}

        {/* sm:ml-auto keeps it right even without the actions cluster. */}
        <Button
          size="lg"
          className="w-full sm:w-auto sm:shrink-0 sm:ml-auto"
          // Started there, the chat would silently open in the home folder instead.
          disabled={project.missing}
          onClick={() => onNewConversation(project.path)}
        >
          New conversation
        </Button>
      </div>
      )}

      {narrow && menu.open && menu.pos && createPortal(
        <OverlayPanel
          ref={menu.menuRef}
          role="menu"
          // The portaled-menu layer, not a hardcoded z-index.
          layer={4}
          className="overlay-no-drag fixed py-1"
          style={{ top: menu.pos.top, left: menu.pos.left, width: MENU_WIDTH, borderRadius: 'var(--radius-lg)' }}
        >
          {menuItems.map((item, i) => (
            <React.Fragment key={item.key}>
              {/* Keeps the destructive item from being hit by muscle memory. */}
              {item.danger && i > 0 && <div className="my-1 border-t border-edge-dim" />}
              <button
                type="button"
                role="menuitem"
                onClick={menu.choose(item.onClick)}
                className={`coarse-roomy w-full text-left px-3 py-2 text-sm-tight transition-colors hover:bg-inset ${
                  item.danger ? 'text-red-400' : 'text-fg-2 hover:text-fg'
                }`}
              >
                {item.label}
              </button>
            </React.Fragment>
          ))}
        </OverlayPanel>,
        document.body,
      )}

      {/* Sync popover, at every width: the only place for the real error and "Enable sync". On <body>,
          so the project card never cuts it off. */}
      {syncPill?.box && syncMenu.open && syncMenu.pos && createPortal(
        <OverlayPanel
          ref={syncMenu.menuRef}
          layer={4}
          className={`overlay-no-drag fixed p-3 ${(syncPill.box.kind === 'synced' || syncPill.box.kind === 'not-synced') && !notices.length && !sync?.notSynced?.length && !sync?.stillMissing?.length ? 'w-max' : 'w-80'}`}
          style={{ top: syncMenu.pos.top, left: syncMenu.pos.left, maxWidth: 'calc(100vw - 1.5rem)', borderRadius: 'var(--radius-lg)' }}
        >
          {notices.length > 0 && <Callout compact tone={noticeFix ? 'danger' : 'info'} className="mb-2"
            actions={noticeFix ? <Button variant="primary" size="sm" onClick={noticeFix.onClick}>{noticeFix.label}</Button> : undefined}>{notices.join(' ')}</Callout>}
          <SyncBox state={syncPill.box} notSynced={sync?.notSynced} />
        </OverlayPanel>,
        document.body,
      )}

      {setUpFor && <SetUpQuestion project={setUpFor} onClose={() => setSetUpFor(null)} />}
      {renameFor && <RenameNamesDialog project={renameFor} onClose={() => setRenameFor(null)} />}

      {confirmingStop && (
        // No onEnter: a destructive action takes a click.
        <Dialog open destructive size="prompt" layer={3} title="Stop syncing" screen="projects/stop-sync" onClose={() => setConfirmingStop(false)}>
          <p className="text-xs text-fg-2 leading-relaxed">The folder stays on all your devices but stops syncing.</p>
          <div className="flex flex-col gap-2">
            <Button variant="danger" size="md" className="w-full" onClick={() => void commitStop()}>Stop syncing “{shownName}”</Button>
            <Button variant="secondary" size="md" className="w-full" onClick={() => setConfirmingStop(false)}>Cancel</Button>
          </div>
        </Dialog>
      )}
      {report && <BugReportPopup open onClose={() => setReport(null)} context={report} />}
    </div>
  );
}
