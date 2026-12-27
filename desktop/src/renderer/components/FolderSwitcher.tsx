// The session picker's folder dropdown. It ONLY picks: add, import, rename and
// remove live in Project View ("Manage projects…"); no per-row hover actions.
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useScrollFade } from '../hooks/useScrollFade';
import { useEscClose } from '../hooks/use-esc-close';
import { syncDotFor, findSpaceFor, type SyncStatusData } from './sync-dot-state';
import { useReach } from './mesh/reach';
import { fieldClasses, Pill, Tooltip, ErrorState } from './ui';
import { FIELD_TRIGGER_STATES } from './ui/field';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { NO_FOLDER_CWD, NO_FOLDER_DIR_NAME } from '../../shared/no-folder';
import { POPOVER_Z } from './overlays/Overlay';
import { reportFailure } from '../utils/report-failure';

interface SavedFolder {
  path: string;
  nickname: string;
  addedAt: number;
  exists: boolean;
  // Mirrors the FOLDERS_LIST payload; unused here.
  managed?: boolean;
}

interface Props {
  /** Currently selected folder path */
  value: string;
  /** Called when user selects a folder */
  onChange: (path: string) => void;
  /** Auto-select the first saved folder when value is empty (default: true) */
  autoSelect?: boolean;
  /** Opens Project View ("Manage projects…"). Omitted where Project View
   *  doesn't exist (the buddy window) — the footer row hides itself. */
  onManageProjects?: () => void;
  /** Assistant settings only: the list matches the control's width and rows are
   *  one line. Elsewhere a fixed 320px, centred and overhanging its host. */
  panelMatchesTrigger?: boolean;
  /** Told the chosen folder while it is missing, else null, so a form can hold back Create. */
  onMissing?: (path: string | null) => void;
  /** Another device's projects: listed in place of this device's, with nothing that opens or adds a folder here. */
  hostFolders?: SavedFolder[];
}

// Status colours are theme-independent.
const DOT_CLASS: Record<'green' | 'red' | 'gray', string> = {
  green: 'bg-[#44A05C]',
  red: 'bg-[#DD4444]',
  gray: 'bg-fg-faint',
};

export default function FolderSwitcher({ value, onChange, autoSelect = true, onManageProjects, panelMatchesTrigger = false, onMissing, hostFolders }: Props) {
  const [ownFolders, setFolders] = useState<SavedFolder[]>([]);
  const folders = hostFolders ?? ownFolders;
  // The last read failed. Shown only when there is no list to show (see the panel below).
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useReach(); // a waiting project's words follow the network
  const [syncStatus, setSyncStatus] = useState<SyncStatusData | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The panel is portaled, so the outside-click check needs its own ref.
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useScrollFade<HTMLDivElement>();
  const [panelPos, setPanelPos] = useState<{ top?: number; bottom?: number; left: number; maxHeight: number; width: number } | null>(null);

  const away = !!hostFolders;
  const load = useCallback(async () => {
    if (away) return;
    try {
      const list = await window.claude.folders.list();
      if (!Array.isArray(list)) throw new Error('folders.list did not answer a list');
      setFolders(list);
      setLoadFailed(false);
    } catch {
      // Keep any list shown, and say it failed: an empty picker looks like no projects.
      setLoadFailed(true);
    }
  }, [away]);

  useEffect(() => { load(); }, [load]);

  // Auto-select the first folder (home) when no value is set. Never a missing one: a new chat there is refused.
  // WHY an effect, not inside load: a form's own "no saved folder" can be applied in the same pass and undo the pick.
  useEffect(() => {
    const first = folders.find((f) => f.exists !== false);
    if (autoSelect && !value && first) onChange(first.path);
  }, [folders, value, onChange, autoSelect]);

  // Ask again on each open and after a remote reconnect: one request lost while a
  // phone slept left the picker empty. Through a ref, so a new `load` identity
  // doesn't re-run these.
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => { if (open) void loadRef.current(); }, [open]);
  useOnRemoteReconnect(() => { void loadRef.current(); });

  // catch → null: hosts with no syncspaces handlers render no dot.
  useEffect(() => {
    if (!open || away) return;
    let cancelled = false;
    (window as any).claude.syncSpaces.status()
      .then((s: SyncStatusData) => { if (!cancelled) setSyncStatus(s); })
      .catch(() => { if (!cancelled) setSyncStatus(null); });
    return () => { cancelled = true; };
  }, [open, away]);

  // Refresh when a project synced from another device appears while open.
  useEffect(() => {
    if (!open) return;
    const unsubscribe = (window as any).claude.syncSpaces.onEvent?.((e: any) => {
      if (e?.type !== 'projects-changed') return;
      void load();
      // the dots too: what a project's sync says may be what changed
      void (window as any).claude.syncSpaces.status().then((st: SyncStatusData) => setSyncStatus(st), () => { /* benign: the dots stay as they were */ });
    });
    return () => { if (typeof unsubscribe === 'function') unsubscribe(); };
  }, [open, load]);

  // Portaled with fixed positioning: the host menu's overflow-hidden would clip it.
  // PANEL_WIDTH must match the panel's `w-80`; wider than the host menu on purpose.
  const PANEL_WIDTH = 320;
  const measure = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const margin = 8;
    // Never wider than the window less its margins (the buddy window is narrow).
    const width = Math.min(panelMatchesTrigger ? rect.width : PANEL_WIDTH, window.innerWidth - margin * 2);
    const left = panelMatchesTrigger
      ? Math.min(Math.max(rect.left, margin), Math.max(window.innerWidth - width - margin, margin))
      : Math.min(
          Math.max(rect.left + rect.width / 2 - width / 2, margin),
          window.innerWidth - width - margin,
        );
    const top = rect.bottom + 4;
    // Never past the viewport bottom.
    const below = window.innerHeight - top - margin;
    // Too little room below and more above: open upward.
    const above = rect.top - 4 - margin;
    if (below < 200 && above > below) {
      setPanelPos({ bottom: window.innerHeight - rect.top + 4, left, maxHeight: above, width });
      return;
    }
    const maxHeight = Math.max(below, 120);
    setPanelPos({ top, left, maxHeight, width });
  }, [panelMatchesTrigger]);

  useLayoutEffect(() => {
    if (!open) { setPanelPos(null); return; }
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open, measure]);

  // "Inside" is the trigger wrapper OR the portaled panel.
  useEffect(() => {
    if (!open) return;
    const handler = (e: Event) => {
      const t = e.target as Node;
      if (wrapperRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [open]);

  // Escape goes through the central useEscClose stack.
  const handleEscClose = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);
  useEscClose(open, handleEscClose);

  const handleSelect = useCallback((path: string) => {
    onChange(path);
    setOpen(false);
    triggerRef.current?.focus();
  }, [onChange]);

  // The list is portaled to the end of the page, out of Tab's reach from the field: opening it moves focus onto the chosen row.
  const shownPanel = open && !!panelPos;
  useEffect(() => {
    if (!shownPanel) return;
    const rows = panelRef.current;
    (rows?.querySelector<HTMLElement>('[aria-current="true"]') ?? rows?.querySelector<HTMLElement>('button'))?.focus();
  }, [shownPanel]);

  // Find nickname for current value
  const currentFolder = folders.find(f => f.path === value);
  const missingPath = currentFolder?.exists === false ? value : null;
  useEffect(() => { onMissing?.(missingPath); }, [missingPath, onMissing]);
  const displayLabel = currentFolder
    ? currentFolder.nickname
    : value === NO_FOLDER_CWD
      ? NO_FOLDER_DIR_NAME
      : value
        ? value.replace(/\\/g, '/').split('/').pop() || value
        : 'Select folder...';

  return (
    <div ref={wrapperRef} className="relative">
      {/* Shares the compact field (ui/field sm) with the Selects beside it. */}
      <button
        ref={triggerRef}
        onClick={() => setOpen(!open)}
        className={fieldClasses('sm', `w-full text-left truncate flex items-center gap-1.5 justify-between ${FIELD_TRIGGER_STATES}`)}
      >
        <svg className="w-3 h-3 shrink-0 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
        </svg>
        <span className="flex-1 truncate">{displayLabel}</span>
        {/* Said on the closed field too: the list is usually never opened. */}
        {currentFolder?.exists === false && <Pill tone="warning">Missing</Pill>}
        <svg className={`w-3 h-3 shrink-0 text-fg-faint transition-transform ${open ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>


      {/* Portaled (see `measure`). POPOVER_Z because the hosting SessionStrip menu
          is the z-[9000] exception (PITFALLS → Overlays). */}
      {open && panelPos && createPortal(
        <div
          ref={panelRef}
          // Host menus' outside-click handlers look for this; contains() can't see a
          // portal, so without it the host closes on mousedown and the click is lost.
          data-folder-switcher-portal=""
          className="layer-surface fixed overflow-hidden flex flex-col"
          style={{ top: panelPos.top, bottom: panelPos.bottom, left: panelPos.left, width: panelPos.width, maxHeight: panelPos.maxHeight, zIndex: POPOVER_Z, animation: 'dropdown-in 120ms cubic-bezier(0.16, 1, 0.3, 1) both' }}
        >
          {/* "No folder" is always first; main swaps the sentinel for the app-owned
              empty folder (shared/no-folder.ts), on the phone too. */}
          <div className="py-1 border-b border-edge-dim">
            <button
              type="button"
              onClick={() => handleSelect(NO_FOLDER_CWD)}
              data-no-folder-row=""
              aria-current={value === NO_FOLDER_CWD || undefined}
              className={`w-full text-left flex items-center gap-1.5 px-2.5 py-1.5 cursor-pointer transition-colors ${
                value === NO_FOLDER_CWD ? 'bg-accent/10 text-fg' : 'text-fg-2 hover:bg-inset hover:text-fg'
              }`}
            >
              <svg className="w-3 h-3 shrink-0 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M8 12h8M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <div className="flex-1 min-w-0">
                <div className="text-xs truncate">{NO_FOLDER_DIR_NAME}</div>
                <div className="text-3xs text-fg-muted truncate">Just chat — no files, no instructions</div>
              </div>
            </button>
          </div>
          {loadFailed && folders.length === 0 && (
            <div className="p-2">
              <ErrorState variant="inline" message="Couldn't load your projects." onRetry={() => { void load(); }} />
            </div>
          )}
          {/* min-h-0 lets the list shrink first when the panel is clamped. */}
          {folders.length > 0 && (
            <div ref={listRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none max-h-48">
              <div className="py-1">
              {folders.map((f) => {
                const isSelected = f.path === value;
                const dot = syncDotFor(f.path, syncStatus);
                // The synced display name wins over the local nickname.
                const shown = ((findSpaceFor(f.path, syncStatus) as any)?.displayName as string | undefined) || f.nickname;

                return (
                  <button
                    type="button"
                    key={f.path}
                    onClick={() => handleSelect(f.path)}
                    aria-current={isSelected || undefined}
                    className={`w-full text-left flex items-center gap-1.5 px-2.5 py-1.5 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-accent/10 text-fg'
                        : f.exists
                          ? 'text-fg-2 hover:bg-inset hover:text-fg'
                          : 'text-fg-muted hover:bg-inset'
                    }`}
                  >
                    <svg className={`w-3 h-3 shrink-0 ${f.exists ? 'text-fg-muted' : 'text-red-400/60'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                    </svg>

                    {/* No rename/remove actions here; don't re-add. */}
                    {panelMatchesTrigger ? (
                      // Name and path on one line.
                      <div className="flex-1 min-w-0 flex items-baseline gap-1.5">
                        <span className="text-xs shrink-0">{shown}</span>
                        <Tooltip text={f.path}>
                          <span className="text-3xs text-fg-muted truncate">{f.path}</span>
                        </Tooltip>
                      </div>
                    ) : (
                      <div className="flex-1 min-w-0">
                        <div className="text-xs truncate">{shown}</div>
                        <Tooltip text={f.path}>
                          <div className="text-3xs text-fg-muted truncate">
                            {f.path}
                          </div>
                        </Tooltip>
                      </div>
                    )}

                    {/* A tinted amber pill, not red words. */}
                    {!f.exists && (
                      <Tooltip text="Directory not found">
                        <span className="shrink-0"><Pill tone="warning">Missing</Pill></span>
                      </Tooltip>
                    )}

                    {isSelected && (
                      <svg className="w-3 h-3 shrink-0 text-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    )}

                    {/* Only when syncSpaces.status() resolved. */}
                    {dot && (
                      <Tooltip text={dot.label}>
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${DOT_CLASS[dot.color]}`}
                        aria-label={dot.label}
                      />
                      </Tooltip>
                    )}
                  </button>
                );
              })}
              </div>
            </div>
          )}

          {/* The only action: everything else lives in Project View. */}
          {away ? null : onManageProjects ? (
            <div className="border-t border-edge">
              <button
                onClick={() => { setOpen(false); onManageProjects(); }}
                className="w-full px-2.5 py-2 text-xs text-fg-dim hover:bg-inset hover:text-fg transition-colors flex items-center justify-center gap-1.5"
              >
                Manage projects…
              </button>
            </div>
          ) : (
            // Only where Project View doesn't exist (buddy window): the only way to add a folder there.
            <div className="border-t border-edge">
              <button
                onClick={async () => {
                  try {
                    const folder = await window.claude.dialog.openFolder();
                    if (!folder) return; // Cancel
                    // Picked first: saving it to the list can fail on its own and must not lose the pick.
                    onChange(folder);
                    setOpen(false);
                    // The list is read again the next time it opens, so no reload is needed here.
                    await window.claude.folders.add(folder);
                  } catch (e) {
                    reportFailure({ what: 'add that folder to your list', cause: e, where: 'FolderSwitcher.browse', show: 'toast' });
                  }
                }}
                className="w-full px-2.5 py-2 text-xs text-fg-dim hover:bg-inset hover:text-fg transition-colors flex items-center justify-center gap-1.5"
              >
                Browse for folder…
              </button>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
