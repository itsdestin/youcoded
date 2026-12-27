// ProjectHero — the top card of Project View: the project name (opens the switcher; it wraps,
// never truncates), path and GitHub links, description, counts, sync pill, management actions
// and New conversation (the card's one accent button).
import { announce, announceFailed } from '../../utils/announce';
import { openFile } from '../../utils/open-file';
import React, { useEffect, useRef, useState } from 'react';
import { useEscClose } from '../../hooks/use-esc-close';
import type { CentralIndexProject } from '../../../shared/artifacts/types';
import { getCapabilities } from '../../platform';
import { type SyncDot } from '../sync-dot-state';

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
  // A `stopped` tombstone: a permanent detach, unlike the global "Sync is off".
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
import { Button, Pill, SectionLabel, TextInput, Textarea } from '../ui';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { OverlayPanel } from '../overlays/Overlay';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
// The cap comes from the shared type.
// the input's cap in lockstep with the shared type instead of re-typing 200.
import { PROJECT_DESCRIPTION_MAX } from '../../../shared/artifacts/types';
import { Tooltip } from '../ui';

const MENU_WIDTH = 240;
const SYNC_POPOVER_WIDTH = 288;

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

  // Stop syncing needs a second click: it detaches every device, keeps local copies, no resume.
  const [confirmingStop, setConfirmingStop] = useState(false);
  useEffect(() => { setConfirmingStop(false); }, [project.path]);
  const commitStop = async () => {
    setConfirmingStop(false);
    if (!syncedFolderName) return;
    await reportOutcome('stop syncing this project', (window.claude as any).syncSpaces.stopProject?.(syncedFolderName), false, true);
    onRenamed(); // optimistic refresh; a Personal `synced` event also refreshes
  };

  // Below 640px the management actions collapse behind a cog, or the name is crushed.
  const narrow = useNarrowViewport();
  const menu = useAnchoredMenu<HTMLButtonElement>(MENU_WIDTH, 'right');
  // The sync pill's popover: left-aligned and wider, since it holds a sentence.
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

  // The pill's five states: `short` on the pill, `detail` and `action` in the popover, so no
  // state's action is unreachable. The dot is the one sanctioned status colour (sync-spaces.md).
  const syncPill: {
    short: string; tone: string;
    detail: string; action: { label: string; onClick: () => void } | null;
  // A missing folder outranks sync state, as in the project switcher.
  } | null = !sync || project.missing ? null
    : sync.dot.color === 'green'
      ? {
          short: sync.lastSynced ? `Synced ${sync.lastSynced}` : 'Synced',
          // The dot carries the colour; the words stay text colour.
          tone: 'text-fg-2',
          detail: 'Syncs across your devices.',
          action: sync.spaceId ? { label: 'Sync now', onClick: () => onSyncNow(sync.spaceId!) } : null,
        }
    : sync.dot.color === 'red'
      ? {
          short: 'Sync problem', tone: 'text-fg-2',
          // The engine's real error, never a guess.
          detail: sync.errorMessage
            ? `Sync isn't working. ${sync.errorMessage}`
            : "Sync isn't working.",
          action: sync.spaceId ? { label: 'Try again', onClick: () => onSyncNow(sync.spaceId!) } : null,
        }
    : sync.spaceId && sync.stopped
      ? {
          short: 'Sync stopped', tone: 'text-fg-dim',
          detail: 'Sync stopped — this project stays on your devices but no longer syncs between them.',
          action: null,  // permanent: no Resume
        }
    : sync.spaceId
      ? {
          short: 'Sync off', tone: 'text-fg-dim',
          detail: 'Sync is turned off — this project will sync once you turn it on in Settings.',
          action: null,  // the global switch lives in Settings
        }
      : {
          // Same wording as the project switcher's pill.
          short: 'Not synced', tone: 'text-fg-2',
          detail: 'This project stays on this computer until you turn on sync for it.',
          action: { label: 'Turn on sync for this project', onClick: onTurnOnSync },
        };

  return (
        // Stacks below 640px. data-guide-anchor: the first-run tour rings this card.
    // once a project exists (a fresh install rings "Add a project" instead).
    <div className="layer-surface p-3 sm:p-5 flex flex-col gap-3 sm:gap-4" data-guide-anchor="project-hero">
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
        )}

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
          {project.missing && (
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

        {/* Stop-syncing confirm: the consequence is too long for a menu row. */}
        {confirmingStop && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-red-400/40 px-3 py-2">
            <span className="text-2xs text-fg-dim max-w-[22rem]">
              Stop syncing “{shownName}”? The folder stays on all your devices, but changes will no longer sync between them. This can’t be undone from here.
            </span>
            <Button variant="danger-outline" size="sm" onClick={() => void commitStop()}>
              Stop syncing
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setConfirmingStop(false)}>
              Cancel
            </Button>
          </div>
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

        </div>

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
                aria-expanded={syncMenu.open}
                aria-label={`Sync status: ${syncPill.short}`}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 transition-colors ${
                  // Unfilled at rest; transparent → bg-inset is the hover that shows in every theme.
                  syncMenu.open
                    ? 'border-edge bg-well'
                    : 'border-edge-dim hover:bg-inset hover:border-edge'
                }`}
              >
                {/* Plain dot, as in ProjectSwitcher. */}
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    sync!.dot.color === 'green' ? 'bg-green-400'
                    : sync!.dot.color === 'red' ? 'bg-red-400'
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

      {/* Sync popover, at every width: the only place for the real error and "Turn on sync". */}
      {syncPill && syncMenu.open && syncMenu.pos && createPortal(
        <OverlayPanel
          ref={syncMenu.menuRef}
          layer={4}
          className="overlay-no-drag fixed p-3"
          style={{ top: syncMenu.pos.top, left: syncMenu.pos.left, width: SYNC_POPOVER_WIDTH, borderRadius: 'var(--radius-lg)' }}
        >
          <div className="flex items-center gap-1.5 mb-1.5">
            {/* Same dot as the pill. */}
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                sync!.dot.color === 'green' ? 'bg-green-400'
                : sync!.dot.color === 'red' ? 'bg-red-400'
                : 'bg-fg-faint'
              }`}
            />
            <span className={`text-2xs font-semibold ${syncPill.tone}`}>{syncPill.short}</span>
          </div>
          <p className="text-xs text-fg-dim leading-snug">{syncPill.detail}</p>
          {syncPill.action && (
            <Button
              variant="secondary"
              size="sm"
              className="mt-2.5 w-full"
              onClick={syncMenu.choose(syncPill.action.onClick)}
            >
              {syncPill.action.label}
            </Button>
          )}
          {/* Only arms the on-card confirm. Absent once stopped. */}
          {syncedFolderName && !sync?.stopped && (
            <>
              <div className="my-2.5 border-t border-edge-dim" />
              <Button
                variant="danger-outline"
                size="sm"
                className="w-full"
                onClick={syncMenu.choose(() => setConfirmingStop(true))}
              >
                Stop syncing
              </Button>
            </>
          )}
        </OverlayPanel>,
        document.body,
      )}
    </div>
  );
}
