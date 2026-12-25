import { continueHereAsking, holdPick } from './mesh/model-ask';
import { resumeModelArg } from '../../shared/model-ids';
import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { memoWhileClosed } from './memo-while-closed';
import { createPortal } from 'react-dom';
import { Scrim, OverlayPanel, CONTENT_Z } from './overlays/Overlay';
import { ScreenNotice, type ScreenNoticeData } from './ScreenNotice';
import { Button, Dialog, Toggle, LoadingState, EmptyState, ErrorState, FilterChip, FilterMenuChip, Checkbox, CheckboxMark, SearchFilterPill, SectionLabel } from './ui';
import SessionRenameDialog from './SessionRenameDialog';
import { namingApi } from './assistant-settings/naming-api';
import { useRenamedSessions } from './assistant-settings/use-renamed-sessions';
import { useScrollFade } from '../hooks/useScrollFade';
import { useEscClose } from '../hooks/use-esc-close';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { useChunkedReveal } from '../hooks/use-chunked-reveal';
import { onePaneLayout } from '../device';
import SessionPreviewPane from './SessionPreviewPane';
import { SecondVersion } from './mesh/SecondVersion';
import { previewLaneFor, type ChatsearchProvider } from '../../shared/chatsearch-refs';
import { ResumeFilterPopover } from './ResumeFilterPopover';
import {
  applyFilters,
  sortSessions,
  groupSessions,
  getAvailableProjects,
  pickLabel,
  type FilterState,
  type FlagName,
} from './resume-browser-filters';
import { useTagRegistry, refreshTagRegistry } from '../hooks/useTagRegistry';
import { SessionDetails } from './tags/SessionDetails';
import { PinIcon } from './tags/PinIcon';
import { TagChip } from './tags/TagChip';
import { SyncProblemMark } from './mesh/SyncProblems';
import { failureWords, stuckWords, watchWords } from './mesh/mesh-words';
import { announce } from '../utils/announce';
import { SessionCardTags, SessionCardMeta, CompleteToggle, SESSION_CARD_SURFACE_BASE } from './SessionCardDetails';
import { TagGlyph } from './tags/glyphs';
import { useResumeOptions, ResumeOptionsForm, type ResumeHandler } from './ResumeOptions';
import './ResumeBrowser.css';
import { resolveNativeBinding } from '../state/welcome-back';
import { ScreenMark, useScreenOpen } from '../shoot-mode';
import { prefersTouchInput } from '../utils/touch-input';
import { Tooltip } from './ui';
import { TalkOnlyOfferFlow, type OfferTarget } from './mesh/TalkOnlyOffer';
import { reportContinueFailure } from './mesh/continue-failure';
import { ProjectName } from './ProjectName';
import { SignInHere } from './mesh/MoveChat';
import { onWanted, takeWanted } from './mesh/resume-elsewhere';
import { beginOpening } from './mesh/chat-opening';
import { DeviceChip, DownloadLine, MeshPromptDialog, continueFailure, resumeRoute, meshOpenStep, meshPreviewWords, type MeshPrompt } from './MeshChatBits';
import { continueWhenArrived, stopFlag } from './mesh/continue-wait';
import type { MeshContinueResult } from '../../shared/mesh-devices-types';
import { reportFailure } from '../utils/report-failure';
import { confirmStarted } from './mesh/confirm-started';
import { usePreviewPanes } from './resume-browser/use-preview-panes';

// ── The conversation preview panel ──────────────────────────────────────────
// The list keeps its cards and never collapses or hides (the right half stays one line of text until a row is
// clicked). The sheet is one inset surface with window all round; its header is the list's card, floating at the
// top; the action card sits at its foot, stacked, reusing the resume block, stays open while reading, with no
// folder chip. The whole sheet arrives on a jump.

// Filter menu rows and footer (design guide: 28px rows of mark · label · count at text-xs; actions in a footer
// under a hairline). One recipe for the Projects and Tags menus so they cannot drift.
const MENU_ROW = 'w-full h-7 px-3 text-xs flex items-center gap-2 text-left text-fg-2 hover:bg-inset transition-colors';
const MENU_FOOTER = 'border-t border-edge flex divide-x divide-edge';
const MENU_FOOTER_ACTION = 'flex-1 px-2.5 py-2 text-xs whitespace-nowrap text-fg-dim hover:bg-inset hover:text-fg transition-colors disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-fg-dim';

// Renders pickLabel()'s answer: the text, and a muted numeral when there is one.
function PickLabel({ text, count }: { text: string; count?: number }) {
  return count ? <>{text} <span className="opacity-70 tabular-nums">{count}</span></> : <>{text}</>;
}

// The sort chip's glyph: three bars with a down arrow, wide-to-narrow for newest first, reversed for oldest.
function SortArrow({ muted, up }: { muted: boolean; up: boolean }) {
  return (
    <svg
      className={`w-3.5 h-3.5 shrink-0 ${muted ? 'text-fg-muted' : ''}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d={up ? 'm3 16 4 4 4-4M7 20V4M11 4h4M11 8h7M11 12h10' : 'm3 16 4 4 4-4M7 20V4M11 4h10M11 8h7M11 12h4'}
      />
    </svg>
  );
}

// State updater that returns the PREVIOUS position object when the new one has
// the same numbers, so React bails out instead of re-rendering — required by the
// layout effect below, which depends on one of these positions.
function samePos<T extends Record<string, number>>(next: T | null): (prev: T | null) => T | null {
  return (prev) => {
    if (!next || !prev) return next;
    for (const k of Object.keys(next)) if (next[k] !== prev[k]) return next;
    return prev;
  };
}

// Compute fixed-position coords for a portaled dropdown anchored just below a
// trigger button. Clamps the left coordinate so a wide dropdown near the right
// edge of the viewport shifts left rather than overflowing off-screen. Pure;
// callers invoke it synchronously inside the click handler so the dropdown can
// render in the same React commit as `openPill` flipping (no two-render lag).
function measureDropdown(
  triggerRef: React.RefObject<HTMLButtonElement | null>,
  dropdownWidthPx: number,
  boundsRef?: React.RefObject<HTMLElement | null>,
): { top: number; left: number } | null {
  const el = triggerRef.current;
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  // Clamp so the dropdown stays inside the row it hangs from and at least 8px inside the viewport.
  const bounds = boundsRef?.current?.getBoundingClientRect();
  const rightLimit = Math.min(window.innerWidth - 8, bounds ? bounds.right : Infinity);
  const maxLeft = Math.max(8, rightLimit - dropdownWidthPx);
  return {
    top: rect.bottom + 4,
    left: Math.min(rect.left, maxLeft),
  };
}

// While a dropdown is open, re-measure the trigger on window resize / scroll
// so the dropdown stays anchored as the viewport changes. The initial position
// is captured synchronously in the pill's click handler — this hook only
// handles updates after open, not the open itself.
function useDropdownReposition(
  isOpen: boolean,
  triggerRef: React.RefObject<HTMLButtonElement | null>,
  dropdownWidthPx: number,
  setPosition: React.Dispatch<React.SetStateAction<{ top: number; left: number } | null>>,
  boundsRef?: React.RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!isOpen) return;
    const remeasure = () => {
      const next = measureDropdown(triggerRef, dropdownWidthPx, boundsRef);
      if (next) setPosition(next);
    };
    window.addEventListener('resize', remeasure);
    // Capture-phase scroll listener catches scroll on any ancestor, not just
    // window — needed if a scrollable parent moves the trigger.
    window.addEventListener('scroll', remeasure, true);
    return () => {
      window.removeEventListener('resize', remeasure);
      window.removeEventListener('scroll', remeasure, true);
    };
  }, [isOpen, triggerRef, dropdownWidthPx, setPosition, boundsRef]);
}

// Right padding reserved on a card's upper rows for the absolutely-positioned
// icon cluster. Derived, not eyeballed: cluster pr-2 (8) + two px-1 buttons
// around 16px icons (24 each) = 56px = pr-14. The BOTTOM row deliberately omits
// it so the timestamp reaches the card's own right padding. If the cluster's
// padding or its button count changes, this changes with it.
const ICON_GUTTER = 'pr-14';

// List items materialize in chunks (hooks/use-chunked-reveal.ts). Rendering every row of a few thousand
// conversations (~23 DOM nodes per card) takes about a second to open and half a second per search keystroke.
// Not true virtualization: rows are variable-height, grow when a pane opens, and the scroll-fade hook reads real
// content height. The trade: the scrollbar is proportional to what is revealed, and deep scrolling re-accumulates
// DOM.

// One entry in the flattened list. Grouped mode interleaves project headers
// with rows, so both modes reduce to a single ordered array — that is what lets
// one slice() bound the whole list regardless of which mode is active.
// Rows carry no `key` here on purpose — renderSessionRow already returns an
// element keyed by sessionId, so a second copy would be dead data.
type ListItem =
  | { kind: 'header'; key: string; label: string; missing?: boolean; first: boolean }
  | { kind: 'row'; session: PastSession; showPath: boolean };

// FlagName comes from resume-browser-filters.ts (kept in step with SESSION_FLAG_NAMES in shared/types.ts).
// The two reserved flags are not drawn as generic "flags": priority is the Pin to top switch and complete is the
// card's hide icon, so each carries its own label.

interface PastSession {
  sessionId: string;
  name: string;
  projectSlug: string;
  projectPath: string;
  lastModified: number;
  size: number;
  // Reserved flags — multiple allowed. `complete` hides unless Show complete
  // is on; `priority` pins the session to the top of its project group.
  flags?: Partial<Record<FlagName, boolean>>;
  tags?: string[];   // applied custom-tag ids
  note?: string;
  // Which runtime owns this session: 'claude' = a Claude Code transcript; 'native' = a YouCoded harness session
  // (skips the CC-only resume options). Typed `string`: Conversation-Store rows populate it from a stored string.
  provider?: string;
  // Native runtime only: the stored harness preset id ('assistant' | 'coder' |
  // legacy 'chat'). Currently unread here — it drove the "Coder"/"Assistant"
  // badge the model chip replaced. Kept because session.browse() returns it and
  // dropping it from the shape would hide it from any future surface.
  harnessId?: string;
  // Conversation Store fields, present on store-fed rows only.
  device?: string;   // last device that ran a turn
  // True when the conversation's project folder is not on THIS device (synced
  // in from elsewhere). Resume is disabled — there's no cwd to resume into.
  missingProject?: boolean;
  // True when the folder IS here but the transcript hasn't been materialized
  // into ~/.claude/projects yet (sync in flight). Resume is disabled too —
  // distinct flag so the note can say so accurately.
  notSyncedYet?: boolean;
  // Portable reference to the model this conversation last ran with: pre-fills the resume selector when it
  // matches a model on THIS device, and drives the model chip. Native rows get it from noteModelUsed
  // (main/conversations/service.ts); Claude Code rows from session-browser's scan of the transcript's
  // `message.model`. Absent when the transcript records no real model (`<synthetic>` lines are skipped). Do NOT
  // fall back to the app default: that would print a guess as history.
  lastUsedModel?: import('../../shared/types').PortableModelRef;
  // Mesh only: which device runs this chat and whether it is here. Absent unless this device is paired with another (then every row carries it).
  mesh?: import('../../shared/mesh-devices-types').MeshChatFact;
}

/** A chat with nothing to read in the list's preview: its contents are not all here yet. */
const meshNoPreview = (s: { mesh?: { contents: string } } | null | undefined): boolean =>
  !!s?.mesh && s.mesh.contents !== 'here';

interface Props {
  open: boolean;
  onClose: () => void;
  // Returns whether a resume actually launched; the browser closes ONLY on success, so a failed create leaves it
  // open to retry. `void` is kept for non-awaiting wiring (defaults to "close").
  onResume: ResumeHandler;
  defaultModel?: string;
  defaultSkipPermissions?: boolean;
  /** Present = the Welcome back screen: the same browser, limited to the
   *  conversations that were open when the app last closed. */
  welcomeBack?: WelcomeBackMode;
  /** A failure raised by this screen's own actions, shown on the screen itself, never in a chat's strip. */
  notice?: ScreenNoticeData | null;
  onNoticeDismiss?: () => void;
}

/** What one Resume press on Welcome back did. `needModel`: rows skipped because
 *  their last model is not set up on this device — reported by the resume itself
 *  so the status line never depends on the earlier (asynchronous) needs-model
 *  check having finished before the press. */
interface WelcomeBackResumeResult { launched: string[]; needModel: string[] }

/** The Welcome back screen: this browser (not a new screen, so tags, notes, renames and preview all work) with a
 *  tick box on each row and a Resume / Start fresh footer. It replaces the start screen until you choose and
 *  cannot be dismissed by accident. */
interface WelcomeBackMode { // not exported: only this file's own prop type uses it (knip)
  /** Conversation ids that were open in the strip at the last shutdown. */
  ids: readonly string[];
  /** Resume these rows in one go; resolves to the ids that actually launched.
   *  A row left out (e.g. its model is not on this device) stays on the list. */
  onResumeMany: (rows: PastSession[]) => Promise<WelcomeBackResumeResult>;
  /** Leave the screen: forget whatever is left (Q-leftover: "forget them"). */
  onDone: () => void;
}

// How many previewed conversations stay built, and how long the pointer must rest on a row before its
// conversation starts building (long enough that a sweep warms nothing).
// How long the list may load before the spinner says it still is; a few seconds is normal on a large history.
const SLOW_LOAD_MS = 6000;
const WARM_AFTER_MS = 150;

type RowActions = {
  select: (s: PastSession) => void;
  toggleFlag: (sessionId: string, flag: FlagName, next: boolean) => unknown;
  warmSoon: (s: PastSession, e: React.PointerEvent) => void;
  warmNow: (s: PastSession) => void;
  cancelWarm: () => void;
};

// A list card that re-renders only when something it draws changes. `deps` is the complete list of what a CLOSED
// card reads from the browser's state (rowDeps); handlers go through a ref (rowActions), so a skipped render
// cannot leave a card calling an old function.
const RowMemo = React.memo(
  function RowMemo({ render }: { render: () => React.ReactNode; deps: readonly unknown[] }) {
    return <>{render()}</>;
  },
  (a, b) => a.deps.length === b.deps.length && a.deps.every((d, i) => Object.is(d, b.deps[i])),
);

// One previewed conversation, kept built. A hidden layer uses `visibility`, not
// unmounting or display:none — the choice ChatView makes for background
// sessions (ChatView.tsx): its bubbles stay formatted and laid out, so bringing
// it on screen is a paint, and hidden text is out of tab order and
// find-in-page. Addressed by primitives so a keystroke in the search box
// re-renders no layer — and so re-reads nothing.
const PreviewLayer = React.memo(function PreviewLayer({ id, provider, title, projectSlug, visible, onSettled, onGone, topInset, onTopReserved }: {
  id: string;
  provider: ChatsearchProvider;
  title: string;
  projectSlug?: string;
  visible: boolean;
  onSettled: (id: string) => void;
  onGone: (id: string) => void;
  /** The floating card's measured height (see SessionPreviewPane). */
  topInset: number;
  onTopReserved: (id: string, reserved: boolean) => void;
}) {
  useEffect(() => () => onGone(id), [id, onGone]);
  const onReserved = useCallback((reserved: boolean) => onTopReserved(id, reserved), [id, onTopReserved]);
  return (
    // data-preview-id: lets the header card's scroll handler tell the layer on
    // screen from the hidden ones (see onPreviewScroll).
    <div className="absolute inset-0 flex flex-col" data-preview-id={id} style={{ visibility: visible ? 'visible' : 'hidden' }}>
      {visible && <ScreenMark name="chat/resume/preview" />}
      <SessionPreviewPane provider={provider} id={id} title={title} projectSlug={projectSlug} onSettled={onSettled} backdrop={false} topInset={topInset} onTopReserved={onReserved} active={visible} />
    </div>
  );
});

function ResumeBrowser({ open, onClose, onResume, defaultModel, defaultSkipPermissions, welcomeBack, notice, onNoticeDismiss }: Props) {
  const wb = welcomeBack;
  // Welcome back: which rows are ticked, and which already launched from this
  // screen (they leave the list — they are open tabs now).
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [launched, setLaunched] = useState<Set<string>>(new Set());
  const [resumingMany, setResumingMany] = useState(false);
  // Native rows whose last model is not set up on this device. Worked out BEFORE the press and said on the row.
  const [needsModel, setNeedsModel] = useState<Set<string>>(new Set());
  // A Resume press that reopens only some ticked rows must say so. Set per press in resumeTicked; cleared on the
  // next Resume or Start fresh press, never by a timer.
  const [resumeStatus, setResumeStatus] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const tickSeeded = useRef(false);
  // Live tag registry — drives the Tag Picker, chips, and custom-tag filter.
  const registry = useTagRegistry();
  // WHY on open, not mount: this browser stays mounted while closed, so the
  // shared store's one first read would be the only read. Each open re-reads in
  // the background (tags made or renamed on another device arrive by sync pull,
  // which sends no push); the cached tags draw first and an unchanged answer
  // redraws nothing.
  useEffect(() => { if (open) refreshTagRegistry(); }, [open]);
  const [sourceSessions, setSessions] = useState<PastSession[]>([]);
  const sourceNames = useMemo(() => Object.fromEntries(sourceSessions.map((s) => [s.sessionId, s.name])), [sourceSessions]);
  const previewNames = useRenamedSessions(sourceNames);
  const sessions = useMemo(() => sourceSessions.map((s) => previewNames[s.sessionId] === undefined
    ? s : { ...s, name: previewNames[s.sessionId] }), [sourceSessions, previewNames]);
  // Read by the settle effect below, which must not re-run every time the list
  // re-renders — only when the row it is about to show changes.
  const sessionsRef = useRef<PastSession[]>([]);
  sessionsRef.current = sessions;
  // the person's own change to a row (optimistic): counted so a quiet re-read that began before it is not applied over it
  const editGen = useRef(0);
  const editSessions: typeof setSessions = (u) => { editGen.current++; setSessions(u); };
  const [renameSession, setRenameSession] = useState<PastSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  // The shared search pill forwards its wrapper, not the input, so autofocus
  // reaches the field through it (see the open-effect below).
  const searchRef = useRef<HTMLDivElement>(null);
  const listRef = useScrollFade<HTMLDivElement>();
  // A row that grows (tag/note sheet, resume options) can push partly behind Welcome back's fixed footer, so it
  // is scrolled into view. Keyed by session id since any row can open.
  const rowElRefs = useRef(new Map<string, HTMLDivElement>());
  // Wraps the filter pill row so outside-click can close the active dropdown.
  const filterRowRef = useRef<HTMLDivElement>(null);
  // The chips row scrolls sideways at phone width; the fade says so (design guide §4.8).
  useScrollFade(filterRowRef);
  // Trigger refs for portal positioning + dropdown refs so the outside-click
  // handler can recognize clicks inside the portaled dropdown body (which is
  // no longer a child of filterRowRef).
  const projectsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const tagsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const projectsDropdownRef = useRef<HTMLDivElement | null>(null);
  const tagsDropdownRef = useRef<HTMLDivElement | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // The header clone's own tags/note sheet (see renderSessionRow).
  const [cloneOrganizeId, setCloneOrganizeId] = useState<string | null>(null);
  const { settledRef, shownIdRef, reveal, warmPane, onPreviewSettled, onPreviewGone, onPreviewScroll, headerStripRef, onTopReserved, previewId, setPreviewId, shownId, arrival, headerTucked, setHeaderTucked, paneIds, headerHeight } = usePreviewPanes(open, cloneOrganizeId);
  // WHY: the recovery fixture opens itself; register its own verified capture without opening the everyday browser.
  useScreenOpen('welcome/back', () => {}, undefined, !!welcomeBack);
  // Photo-only build: `shoot` previews the first conversation (the everyday browser only).
  useScreenOpen('chat/resume/preview', () => { const first = filteredRef.current[0]; if (first) handleSelectRef.current?.(first); }, undefined, !welcomeBack);
  const filteredRef = useRef<PastSession[]>([]);
  const handleSelectRef = useRef<((s: PastSession) => void) | null>(null);
  // Cards are memoised (RowMemo), so they reach this render's handlers through
  // a ref that is reassigned every render, never through a captured closure.
  const rowActions = useRef<RowActions | null>(null);
  const warmTimer = useRef<number | null>(null);
  useEffect(() => () => { if (warmTimer.current !== null) clearTimeout(warmTimer.current); }, []);
  // The resume controls belong to the row the action card is about to show, so
  // they are derived here rather than on the click — otherwise the card spent
  // the read showing the OLD conversation's name over the NEW one's model.
  useEffect(() => {
    if (!shownId) return;
    const s = sessionsRef.current.find((r) => r.sessionId === shownId);
    if (!s) return;
    resumeOptions.resetFor(s);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetFor is
    // redefined every render; the row id is what actually changes here.
  }, [shownId, defaultSkipPermissions]);

  const narrowViewport = useNarrowViewport();
  // Two reasons the browser stays single-column, and they are different:
  //  · narrow — a 390px screen cannot hold a list AND a transcript. 640px is
  //    the app's one breakpoint (.claude/rules/narrow-viewport.md); do not
  //    invent a second.
  //  · the phone app — onePaneLayout() (device.ts) forces one column there
  //    even on a foldable or tablet wide enough to pass the width test. The
  //    list is fully usable without the panel, which is what
  //    makes hiding it legitimate rather than a narrow "fix" that removes the
  //    only route to something.
  const previewOn = !onePaneLayout(narrowViewport);   // device.ts
  // Model, Skip permissions, new window and the in-flight resume — shared with
  // the Projects page's preview (ResumeOptions.tsx).
  const resumeOptions = useResumeOptions(defaultModel, defaultSkipPermissions);
  // read at the moment of a press inside a row that was not redrawn
  const boxRef = useRef(resumeOptions); boxRef.current = resumeOptions;
  // Show complete: completed sessions are hidden by default. Deliberately NOT persisted; resets on every open
  // like the project/tag filters.
  const [showComplete, setShowComplete] = useState(false);

  // Sessions the user flagged Complete during the current open. They stay
  // visible until the menu is closed and reopened, so the row doesn't vanish
  // mid-interaction when Show complete is off. Reset on every open.
  const [stickyComplete, setStickyComplete] = useState<Set<string>>(new Set());
  /** Non-null when the last load FAILED. Empty string = it failed and said no reason. */
  const [loadError, setLoadError] = useState<string | null>(null);

  // New filter state — all reset on each open (no localStorage). Default values
  // (empty Sets, sortDir='desc') produce identical behaviour to the prior
  // hard-coded filter pipeline.
  const [selectedProjects, setSelectedProjects] = useState<Set<string>>(new Set());
  const [selectedTagIds, setSelectedTagIds] = useState<Set<string>>(new Set());
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Tracks which filter pill's dropdown is currently open. null = both closed.
  // Single state instead of two booleans so the dropdowns are mutually exclusive.
  const [openPill, setOpenPill] = useState<'projects' | 'tags' | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Below 640px the chips give way to a filter button in the search pill: one popover holds all three.
  const narrow = useNarrowViewport();
  useEffect(() => { if (!narrow) setFiltersOpen(false); }, [narrow]);
  const filtersPopoverRef = useRef<HTMLDivElement | null>(null);
  const [filtersPos, setFiltersPos] = useState<{ top: number; right: number } | null>(null);
  const measureFilters = () => {
    const r = searchRef.current?.getBoundingClientRect();
    return r ? { top: r.bottom + 8, right: Math.max(8, window.innerWidth - r.right) } : null;
  };

  // Which card's Organize popover is open (session id) plus its anchor. A popover, not the expanded row:
  // organizing is a different job from resuming, and works on rows that cannot be resumed here.
  const [organizeId, setOrganizeId] = useState<string | null>(null);

  // U1: whichever row just opened its Organize sheet or its resume-options
  // panel scrolls into view — see the rowElRefs comment above. Only Welcome
  // back's list shares its column with a footer tall enough to squeeze it;
  // the everyday Resume session screen has no such fixed footer to hide
  // behind, so this is deliberately scoped to `wb` rather than changing that
  // screen's already-approved scroll behavior.
  useEffect(() => {
    if (!wb) return;
    const openId = organizeId ?? expandedId;
    if (!openId) return;
    rowElRefs.current.get(openId)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [wb, organizeId, expandedId]);

  // Fetch sessions when opened. A failed load is not an empty list: never turn an error into "No previous
  // sessions found".
  // Past SLOW_LOAD_MS the spinner gains a "still loading" line. loadGen restarts the wait on "Try again", which
  // starts a new load while `loading` is already true.
  const [loadSlow, setLoadSlow] = useState(false);
  const [loadGen, setLoadGen] = useState(0);
  useEffect(() => {
    setLoadSlow(false);
    if (!loading) return;
    const t = setTimeout(() => setLoadSlow(true), SLOW_LOAD_MS);
    return () => clearTimeout(t);
  }, [loading, loadGen]);

  // WHY one increasing number for every read of the list (R2): an older answer must never overwrite a newer one. `editGen` counts the person's own edits (pin, tag, note, complete) so a quiet read that started before one is not applied over it.
  const readNo = useRef(0);
  const loadingNow = useRef(false);
  const loadSessions = useCallback(() => {
    const mine = ++readNo.current;
    loadingNow.current = true;
    setLoadGen((g) => g + 1);
    setLoading(true);
    setLoadError(null);
    window.claude.session.browse()
      .then((list: PastSession[]) => { if (mine !== readNo.current) return; setSessions(list); setLoadError(null); setLoadedOnce(true); })
      .catch((err: any) => {
        if (mine !== readNo.current) return;
        setSessions([]);
        // The real message when there is one; never a guess about the cause.
        setLoadError(err?.message ? String(err.message) : '');
      })
      .finally(() => { if (mine === readNo.current) { loadingNow.current = false; setLoading(false); } });
  }, []);

  useEffect(() => {
    if (open) {
      setSearch('');
      setExpandedId(null);
      resumeOptions.resetFor(null);
      setOrganizeId(null);
      // Reset the sticky-visible set each open — previously kept rows drop out.
      setStickyComplete(new Set());
      // Show complete resets to off each open — the component stays mounted
      // across opens, so the useState initializer alone would never re-run.
      setShowComplete(false);
      // Reset filter pills each open — current spec: no persistence.
      setSelectedProjects(new Set());
      setSelectedTagIds(new Set());
      setSortDir('desc');
      triedMissing.current.clear();   // a fresh open asks about every unknown chat again (R1)
      loadSessions();
      // No autofocus on touch: the on-screen keyboard covers half the list.
      if (prefersTouchInput()) return;
      const t = setTimeout(() => searchRef.current?.querySelector('input')?.focus(), 50);
      return () => clearTimeout(t);
    }
  }, [open]);

  // Layered ESC: close an open Organize popover, then an
  // open filter dropdown, then collapse the expanded row, then close the
  // browser. Each ESC press peels one layer.
  const handleEscClose = useCallback(() => {
    if (organizeId) setOrganizeId(null);
    else if (openPill) setOpenPill(null);
    else if (expandedId) setExpandedId(null);
    // Welcome back is left only through its own buttons (Q-where).
    else if (!wb) onClose();
  }, [organizeId, openPill, expandedId, onClose, wb]);
  useEscClose(open && !renameSession, handleEscClose);

  // Close the active filter dropdown on outside click, counting the portaled dropdowns (in document.body) as
  // inside. A tap that only closed a menu must not travel on to the scrim and close the browser: the closing
  // mousedown arms a one-shot capture listener that swallows the click.
  const swallowNextClick = useRef(false);
  useEffect(() => {
    const swallow = (e: MouseEvent) => {
      if (!swallowNextClick.current) return;
      swallowNextClick.current = false;
      e.stopPropagation();
      e.preventDefault();
    };
    document.addEventListener('click', swallow, true);
    return () => document.removeEventListener('click', swallow, true);
  }, []);
  // WHY: a press that closes a menu may never produce a click (right-click,
  // drag off and release, scroll-bar press, touch scroll). Without a reset the
  // flag stayed armed and ate the user's next real click. A click, when there
  // is one, arrives right after the release, so the flag is cleared just after
  // mouseup or contextmenu. A press that never releases (scroll bar, release
  // outside the window) is cleared by the NEXT press or key, which proves the
  // old press is over. No timer for mouse presses: a timer from the press
  // would expire during a slow press and let the release click through.
  // A touch tap has no such tell (its mouse events are made up after the
  // touch), so touch keeps a short timer.
  const armSwallow = (armedBy: Event) => {
    swallowNextClick.current = true;
    const isTouch = armedBy.type === 'touchstart';
    const disarm = () => {
      document.removeEventListener('mouseup', onUp, true);
      document.removeEventListener('contextmenu', disarm, true);
      document.removeEventListener('mousedown', onNextPress, true);
      document.removeEventListener('touchstart', onNextTouch, true);
      document.removeEventListener('keydown', disarm, true);
      clearTimeout(timer);
      swallowNextClick.current = false;
    };
    const onUp = () => { setTimeout(disarm, 0); };
    // Touch taps are followed by a made-up mousedown for the same tap; ignore it.
    const onNextPress = (e: Event) => { if (e !== armedBy && !isTouch) disarm(); };
    const onNextTouch = (e: Event) => { if (e !== armedBy) disarm(); };
    const timer = isTouch ? setTimeout(disarm, 1000) : undefined; // WHY: touch-only fallback
    document.addEventListener('mouseup', onUp, true);
    document.addEventListener('contextmenu', disarm, true);
    document.addEventListener('mousedown', onNextPress, true);
    // WHY passive: this listener never cancels the touch, and a passive one cannot make a scroll wait for it.
    document.addEventListener('touchstart', onNextTouch, { capture: true, passive: true });
    document.addEventListener('keydown', disarm, true);
  };
  useEffect(() => {
    if (!openPill) return;
    const handler = (e: Event) => {
      const target = e.target as Node;
      if (filterRowRef.current?.contains(target)) return;
      if (projectsDropdownRef.current?.contains(target)) return;
      if (tagsDropdownRef.current?.contains(target)) return;
      // Inside the phone panel the panel itself stays; the click is still spent.
      armSwallow(e);
      setOpenPill(null);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [openPill]);
  // The phone popover closes on a tap outside it, its pill, and the menus that
  // open from the chips inside it (those are portaled, so not its descendants).
  useEffect(() => {
    if (!filtersOpen) return;
    const handler = (e: Event) => {
      const target = e.target as Node;
      if (searchRef.current?.contains(target)) return;
      if (filtersPopoverRef.current?.contains(target)) return;
      if (projectsDropdownRef.current?.contains(target)) return;
      if (tagsDropdownRef.current?.contains(target)) return;
      armSwallow(e);
      setFiltersOpen(false);
      setOpenPill(null);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [filtersOpen]);



  const organizeTarget = (organizeId ?? cloneOrganizeId) ? sessions.find((x) => x.sessionId === (organizeId ?? cloneOrganizeId)) ?? null : null;
  useScreenOpen('chat/resume/organize', () => { const first = filteredRef.current[0]; if (first) setOrganizeId(first.sessionId); }, undefined, !welcomeBack);

  const filtered = useMemo(() => {
    // Welcome back shows exactly the conversations that were open — completed
    // ones included, since marking one complete here must not make it vanish
    // mid-choice — minus any already resumed from this screen.
    if (wb) return sessions.filter((s) => wb.ids.includes(s.sessionId) && !launched.has(s.sessionId));
    // Filter pipeline lives in resume-browser-filters.ts so it can be unit tested.
    // Order: Show complete + sticky → project → tag → search.
    const state: FilterState = {
      search,
      showComplete,
      stickyComplete,
      selectedProjects,
      selectedTagIds,
      tagLabelById: Object.fromEntries(registry.tags.map((t) => [t.id, t.label])),
    };
    return applyFilters(sessions, state);
  }, [wb, launched, sessions, search, showComplete, stickyComplete, selectedProjects, selectedTagIds, registry.tags]);

  // Every resumable row starts ticked (Q-ticks: "All ticked"), once, when the
  // list first arrives. A row that cannot be resumed here (folder not on this
  // device, transcript still syncing) starts unticked and cannot be ticked.
  useEffect(() => {
    if (!wb || tickSeeded.current || loading || !loadedOnce) return;
    tickSeeded.current = true;
    setTicked(new Set(filtered.filter((s) => !s.missingProject && !s.notSyncedYet && !s.flags?.complete).map((s) => s.sessionId)));
  }, [wb, loading, loadedOnce, filtered]);
  filteredRef.current = filtered;   // photo-only build: the preview opener picks the first row
  useEffect(() => {
    if (!wb || !loadedOnce) return;
    const native = sessions.filter((s) => wb.ids.includes(s.sessionId) && s.provider === 'native');
    if (native.length === 0) return;
    let alive = true;
    void Promise.all([window.claude.providers.list(), window.claude.providers.catalog()])
      .then(([providers, catalog]: [any, any]) => {
        if (!alive) return;
        setNeedsModel(new Set(native
          .filter((s) => !resolveNativeBinding(s.lastUsedModel, providers ?? [], catalog ?? []))
          .map((s) => s.sessionId)));
      })
      // Unknown is not "missing": say nothing, and the row's own picker asks.
      .catch(() => {});
    return () => { alive = false; };
  }, [wb, loadedOnce, sessions]);
  const tickedRows = wb ? filtered.filter((s) => ticked.has(s.sessionId)) : [];
  const resumeLabel = resumingMany ? 'Reopening…'
    : tickedRows.length === 0 ? 'Resume'
    : tickedRows.length === filtered.length && filtered.length > 1 ? `Resume all ${tickedRows.length}`
    : `Resume ${tickedRows.length}`;
  // Nothing left to choose from: the screen has done its job.
  useEffect(() => {
    if (wb && tickSeeded.current && !loading && filtered.length === 0) wb.onDone();
  }, [wb, loading, filtered.length]);
  const setTick = (id: string, next: boolean) => setTicked((prev) => {
    const ns = new Set(prev);
    if (next) ns.add(id); else ns.delete(id);
    return ns;
  });
  const resumeTicked = async () => {
    if (!wb || tickedRows.length === 0) return;
    setResumingMany(true);
    setResumeStatus(null); // U2: this press's own result replaces any earlier one
    try {
      const result = await wb.onResumeMany(tickedRows);
      const done = result.launched;
      // The resume itself knows which rows it skipped for want of a model; fold
      // them into needsModel too, so their cards say so even if the up-front
      // check had not finished when Resume was pressed.
      if (result.needModel.length > 0) setNeedsModel((prev) => new Set([...prev, ...result.needModel]));
      setLaunched((prev) => new Set([...prev, ...done]));
      // Open the first row that could not go by itself, so its model picker is
      // on screen — the footer line says why — instead of a button that
      // silently does nothing when pressed again.
      const first = tickedRows.find((r) => !done.includes(r.sessionId));
      if (first) rowActions.current?.select(first);
      setTicked((prev) => new Set([...prev].filter((id) => !done.includes(id))));
      // A partial resume must say why. The reason comes from the resume's own result (`needModel`, not the up-front
      // check, which may still be loading); any other failure gets a plain "didn't reopen", never a guessed cause.
      const remaining = tickedRows.filter((r) => !done.includes(r.sessionId));
      if (remaining.length === 0) return;
      const reopenedPart = done.length === 0 ? 'None reopened.' : `${done.length} reopened.`;
      const allNeedModel = remaining.every((r) => result.needModel.includes(r.sessionId));
      const leftPart = remaining.length === 1
        ? (allNeedModel ? 'The one left needs a model picked first.' : 'The one left didn’t reopen.')
        : (allNeedModel ? `The ${remaining.length} left need a model picked first.` : `The ${remaining.length} left didn’t reopen.`);
      setResumeStatus(`${reopenedPart} ${leftPart}`);
    } finally {
      setResumingMany(false);
    }
  };

  // What the sheet is currently showing — it lags the clicked row (previewId,
  // which drives the list's highlight) until that conversation has been read.
  // Looked up in `filtered`, so a search that hides it empties the sheet.
  const previewSession = previewOn && shownId
    ? filtered.find((r) => r.sessionId === shownId) ?? null
    : null;
  // A chat picked while it was still arriving was shown with no conversation built (handleSelectSession), so it is built
  // once the list learns the chat is all here.
  const arrivedPreviewId = previewSession?.mesh && !meshNoPreview(previewSession) && !previewSession.notSyncedYet ? previewSession.sessionId : null;
  useEffect(() => { if (arrivedPreviewId) warmPane(arrivedPreviewId); }, [arrivedPreviewId, warmPane]);
  // The layers look their rows up in ALL sessions, not `filtered`: a search
  // that hides a row must not throw away its built conversation.
  const sessionsById = useMemo(() => new Map(sessions.map((r) => [r.sessionId, r])), [sessions]);

  // Group by project path ONLY when the user has narrowed via the Projects
  // pill — the default view is pure chronological (each row carries its own
  // project label instead). Within-group sort is priority-pinned + lastModified
  // by sortDir; between-group order also follows sortDir. Search always stays
  // flat so results read as one ranked list.
  const filtersActive = selectedProjects.size > 0 || selectedTagIds.size > 0;
  // The way out of an empty list names what emptied it (design guide G-18).
  const emptyAction = search.trim() && filtersActive
    ? { label: 'Clear search and filters', onClick: () => { setSearch(''); setSelectedProjects(new Set()); setSelectedTagIds(new Set()); } }
    : search.trim() ? { label: 'Clear search', onClick: () => setSearch('') }
    : filtersActive ? { label: 'Clear filters', onClick: () => { setSelectedProjects(new Set()); setSelectedTagIds(new Set()); } }
    : undefined;
  // One project picked needs no group header: it would repeat the chip's label.
  const grouped = useMemo(() => {
    if (search.trim() || selectedProjects.size <= 1) return null;
    return groupSessions(filtered, sortDir);
  }, [filtered, search, selectedProjects, sortDir]);

  // Flat list (default + search modes) — priority-pinned, lastModified by sortDir.
  const flatSorted = useMemo(() => {
    return sortSessions(filtered, sortDir);
  }, [filtered, sortDir]);

  // Both modes flatten into ONE ordered list of headers + rows, so the reveal window is mode-agnostic.
  const items = useMemo<ListItem[]>(() => {
    if (grouped) {
      const out: ListItem[] = [];
      for (const [projectPath, rows] of grouped.entries()) {
        out.push({
          kind: 'header',
          key: `header:${projectPath}`,
          label: projectPath.replace(/\\/g, '/').split('/').pop() || projectPath,
          // WHY the mark on the header (owner deck mesh-sync-talk-only-offer): every chat of a group shares the project, so one mark here says it for the group
          missing: !!rows[0]?.missingProject,
          first: out.length === 0,
        });
        // No project label on the row: the header directly above names it.
        for (const s of rows) out.push({ kind: 'row', session: s, showPath: false });
      }
      return out;
    }
    return flatSorted.map((s) => ({ kind: 'row' as const, session: s, showPath: true }));
  }, [grouped, flatSorted]);

  // Reset the window to the top whenever the user changes WHAT THEY ARE LOOKING
  // FOR — a new search, filter, or sort order is a new list, and it should start
  // at the top and cost one chunk to draw.
  //
  // Keyed on the query VALUES, deliberately not on `items`' identity. `items`
  // also changes when a session mutates (tagging a row, marking one complete,
  // saving a note all rewrite `sessions`), and resetting on those would collapse
  // the list back to 50 rows under a user who had scrolled down to organize
  // something — yanking their scroll position as a side effect of tagging.
  const queryKey = useMemo(() => JSON.stringify([
    search.trim(), sortDir, showComplete,
    [...selectedProjects].sort(), [...selectedTagIds].sort(),
  ]), [search, sortDir, showComplete, selectedProjects, selectedTagIds]);

  // The reveal window is shared by every long list (hooks/use-chunked-reveal.ts).
  const { visible: visibleItems, hasMore, sentinelRef } =
    useChunkedReveal(items, { resetKey: queryKey, rootRef: listRef, active: open });

  // Distinct projects with counts for the Projects dropdown, from the unfiltered list so narrowing never hides a
  // project. Counts follow Show complete: a project with only finished conversations is not offered.
  const countable = useMemo(
    () => (showComplete ? sessions : sessions.filter((s) => !s.flags?.complete || stickyComplete.has(s.sessionId))),
    [sessions, showComplete, stickyComplete],
  );
  const availableProjects = useMemo(() => getAvailableProjects(countable), [countable]);
  const tagCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of countable) for (const id of s.tags ?? []) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [countable]);

  // Chip labels: nothing picked → the category; one picked → its name; more →
  // the category and a count (design guide G-19: label, space, numeral — never
  // parentheses). The old 2–3 → comma-joined names made one chip as wide as the
  // whole row on a phone.
  // A picked project that the menu no longer offers (all its conversations are
  // finished and Show complete is off) still names itself from its path.
  const projectsLabel = useMemo((): React.ReactNode => {
    const picked = [...selectedProjects].map((path) => availableProjects.find((p) => p.path === path)?.label ?? path.split(/[\\/]/).filter(Boolean).pop() ?? path);
    return <PickLabel {...pickLabel('Projects', picked)} />;
  }, [selectedProjects, availableProjects]);
  const liveTags = useMemo(() => registry.tags.filter((t) => !t.archived), [registry.tags]);
  const tagsLabel = useMemo((): React.ReactNode => {
    const picked = [...selectedTagIds].map((id) => liveTags.find((t) => t.id === id)?.label ?? id);
    return <PickLabel {...pickLabel('Tags', picked)} />;
  }, [selectedTagIds, liveTags]);

  // Portal-anchored dropdown positions. Dropdown widths match the className
  // (Projects: w-64 = 256px, Tags: w-52 = 208px). Keep these in sync if the
  // className width changes.
  // The position is captured synchronously inside each pill's onClick handler
  // (not via useLayoutEffect) so the dropdown can render in the same React
  // commit as `openPill` flipping — eliminates the two-render lag the prior
  // implementation had between pill click and dropdown appearing.
  const [projectsDropdownPos, setProjectsDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const [tagsDropdownPos, setTagsDropdownPos] = useState<{ top: number; left: number } | null>(null);
  // Reposition while open (resize / scroll updates only — not the initial
  // measurement, which is sync in the click handler).
  useDropdownReposition(openPill === 'projects', projectsTriggerRef, 256, setProjectsDropdownPos, filterRowRef);
  useDropdownReposition(openPill === 'tags', tagsTriggerRef, 208, setTagsDropdownPos, filterRowRef);
  // The panel re-centres when a pick changes the list height, moving the chips with no scroll or resize event, so
  // menus are re-placed. Every setter keeps the previous object when nothing moved: this effect depends on
  // filtersPos (phone menus live inside the panel), and a fresh object each run loops forever.
  useLayoutEffect(() => {
    if (openPill === 'projects') setProjectsDropdownPos(samePos(measureDropdown(projectsTriggerRef, 256, filterRowRef)));
    if (openPill === 'tags') setTagsDropdownPos(samePos(measureDropdown(tagsTriggerRef, 208, filterRowRef)));
    if (filtersOpen) setFiltersPos(samePos(measureFilters()));
  }, [openPill, filtersOpen, filtered.length, filtersPos]);
  useEffect(() => {
    if (!filtersOpen) return;
    const remeasure = () => setFiltersPos(measureFilters());
    window.addEventListener('resize', remeasure);
    return () => window.removeEventListener('resize', remeasure);
  }, [filtersOpen]);

  // Clear stale position state when the dropdown closes via outside-click or
  // ESC (the click handlers do this themselves, but those external paths
  // don't). Saves a tiny amount of memory and prevents a stale position from
  // briefly flashing if the same pill reopens before useDropdownReposition
  // has a chance to update.
  useEffect(() => {
    if (openPill !== 'projects' && projectsDropdownPos !== null) setProjectsDropdownPos(null);
    if (openPill !== 'tags' && tagsDropdownPos !== null) setTagsDropdownPos(null);
  }, [openPill, projectsDropdownPos, tagsDropdownPos]);

  // Optimistically flip a flag in local state, then persist via IPC. On failure
  // we revert. A meta-changed push from other tabs/devices also refreshes the
  // list — see the subscription effect below.
  const toggleFlag = async (sessionId: string, flag: FlagName, next: boolean) => {
    const apply = (val: boolean) => editSessions((prev) => prev.map((s) =>
      s.sessionId === sessionId ? { ...s, flags: { ...(s.flags || {}), [flag]: val } } : s,
    ));
    apply(next);
    // Welcome back: finished work is not work to reopen, so Complete unticks it.
    if (wb && flag === 'complete' && next) setTick(sessionId, false);
    // Pin just-flagged-Complete rows visible for the remainder of this open.
    const pinned = flag === 'complete' && next && !showComplete;
    if (pinned) {
      setStickyComplete((prev) => {
        const ns = new Set(prev);
        ns.add(sessionId);
        return ns;
      });
    }
    // Reverting has to undo the STICKY PIN too, not just the flag — otherwise a
    // refused write leaves the row pinned as if Complete had been applied.
    const revert = () => {
      apply(!next);
      if (pinned) setStickyComplete((prev) => {
        const ns = new Set(prev);
        ns.delete(sessionId);
        return ns;
      });
    };
    try {
      const res: any = await window.claude.session.setFlag(sessionId, flag, next);
      if (res && res.ok === false) revert();
    } catch {
      revert();
    }
  };

  // Apply/remove a custom tag on a past session (optimistic + persist).
  // Mirrors toggleFlag's revert-on-ok:false — without it a refused write (native
  // session) left the tag showing until the next browse, which read as "saved".
  const toggleTag = async (sessionId: string, tagId: string, next: boolean) => {
    const apply = (val: boolean) => editSessions((prev) => prev.map((s) =>
      s.sessionId === sessionId
        ? { ...s, tags: val ? [...new Set([...(s.tags ?? []), tagId])] : (s.tags ?? []).filter((t) => t !== tagId) }
        : s));
    apply(next);
    try {
      const res: any = await window.claude.session.setTag(sessionId, tagId, next);
      if (res && res.ok === false) apply(!next);
    } catch (e) { apply(!next); console.error('resume: setTag failed', e); }
  };

  const saveNote = async (sessionId: string, note: string) => {
    const prev = sessions.find((s) => s.sessionId === sessionId)?.note ?? '';
    const apply = (text: string) => editSessions((list) =>
      list.map((s) => s.sessionId === sessionId ? { ...s, note: text } : s));
    apply(note);
    try {
      const res: any = await window.claude.session.setNote(sessionId, note);
      if (res && res.ok === false) apply(prev);
    } catch (e) { apply(prev); console.error('resume: setNote failed', e); }
  };

  // Listen for cross-tab / cross-device meta changes while the browser is open.
  useEffect(() => {
    if (!open) return;
    const sub = window.claude?.on?.sessionMetaChanged;
    if (!sub) return;
    const off = sub((sid: string, meta: { flag?: string; value?: boolean; note?: string; title?: string }) => {
      editSessions((prev) => prev.map((s) => {
        if (s.sessionId !== sid) return s;
        let next = s;
        if (meta.flag && meta.flag.startsWith('tag:')) {
          const id = meta.flag.slice(4);
          const tags = meta.value ? [...new Set([...(s.tags ?? []), id])] : (s.tags ?? []).filter((t) => t !== id);
          next = { ...next, tags };
        } else if (meta.flag === 'priority' || meta.flag === 'complete') {
          next = { ...next, flags: { ...(next.flags || {}), [meta.flag]: !!meta.value } };
        }
        if (typeof meta.note === 'string') next = { ...next, note: meta.note };
        if (typeof meta.title === 'string') next = { ...next, name: meta.title };
        return next;
      }));
    });
    // Both preload and remote-shim return an unsubscribe fn for this channel,
    // so calling off() actually removes the listener (no per-open leak).
    return () => {
      try { if (typeof off === 'function') off(); } catch {}
    };
  }, [open]);

  // Which Claude alias a row's dropdown should OPEN on.
  //
  // Takes the whole row, not just its id: the expanded pane's model dropdown
  // starts on the model THIS conversation last ran on, which only the row
  // knows. See useResumeOptions' modelForRow.
  const handleSelectSession = (s: PastSession) => {
    // With the panel open, clicking a row PREVIEWS it (and
    // re-clicking the same row does nothing, because collapsing the panel would
    // leave the right half empty for no reason the user asked for). The resume
    // controls live in the transcript pane, so the card itself never expands.
    if (previewOn) {
      setPreviewId(s.sessionId);
      setCloneOrganizeId(null);
      setOrganizeId(null);
      // WHY (Mesh): a chat with nothing on this device to read has no layer to build or wait for; its card shows at once and the middle says why (chats-3 D-1/D-2, the app's own empty state).
      if (meshNoPreview(s)) { reveal(s.sessionId); return; }
      warmPane(s.sessionId);
      // Already built — warmed by a resting pointer, or previewed recently:
      // there is nothing to wait for, so it arrives on this click. Otherwise
      // onPreviewSettled brings it on screen when its read finishes.
      if (settledRef.current.has(s.sessionId) && shownIdRef.current !== s.sessionId) reveal(s.sessionId);
      // NOT the resume state — the action card still belongs to the
      // conversation on screen until this one has loaded. It is reset in the
      // settle effect below, with the row the card is about to show.
      return;
    }
    if (expandedId === s.sessionId) {
      setExpandedId(null);
    } else {
      setExpandedId(s.sessionId);
      // Other half of the mutual exclusion (the tag button does the reverse):
      // a card shows the resume pane OR the tag sheet, never both. Clears any
      // card's open sheet, not just this one — two cards' panes open at once
      // would be the same stacking problem spread across rows.
      setOrganizeId(null);
      resumeOptions.resetFor(s);
    }
  };
  handleSelectRef.current = handleSelectSession;   // photo-only build: the preview opener's route in

  const clearWarmTimer = () => {
    if (warmTimer.current !== null) { clearTimeout(warmTimer.current); warmTimer.current = null; }
  };
  rowActions.current = {
    select: handleSelectSession,
    toggleFlag,
    // Resting the pointer on a row starts building its conversation, so the
    // click that follows finds it ready. Touch has no hover — a finger warms on
    // press instead (warmNow), which still starts the read before the click.
    warmSoon: (s, e) => {
      if (!previewOn || s.notSyncedYet || meshNoPreview(s) || e.pointerType === 'touch') return;
      clearWarmTimer();
      warmTimer.current = window.setTimeout(() => { warmTimer.current = null; warmPane(s.sessionId); }, WARM_AFTER_MS);
    },
    warmNow: (s) => {
      if (!previewOn || s.notSyncedYet || meshNoPreview(s)) return;
      clearWarmTimer();
      warmPane(s.sessionId);
    },
    cancelWarm: clearWarmTimer,
  };
  // Everything a CLOSED list card reads from this component, for RowMemo.
  // An OPEN card — its tag sheet or resume options showing — reads a great deal
  // more, so it gets a value that differs every render and is never skipped.
  // Adding a read of component state to renderSessionRow means adding it here.
  const renderStamp = {};
  const rowDeps = (s: PastSession, showPath: boolean): readonly unknown[] => {
    const opened = organizeId === s.sessionId || expandedId === s.sessionId;
    return [s, showPath, previewOn, previewOn && previewId === s.sessionId, registry.byId, !!namingApi(), opened ? renderStamp : null, ticked.has(s.sessionId), needsModel.has(s.sessionId)];
  };

  const listOpen = useRef(open);
  listOpen.current = open;

  // ── Mesh: Resume for a chat that runs on another device (owner decks chats / chats-3) ──
  // WHY the same button for every case: a chat whose device is on opens here to watch and type; a chat whose device is off, or that only an off device holds, shows ONE popup first (chats-3 O-1, D-2).
  // MESH-VERSIONS-SEAM: a chat with several versions shows nothing extra on its row or card yet (owner, chats-3 V-1: "need to come back to versions/forking, this is not yet final"); Resume opens the version the engine calls main. The Version box goes here when he decides it.
  const [meshPrompt, setMeshPrompt] = useState<MeshPrompt | null>(null);
  // The offer for a chat whose project is not on this device (owner deck mesh-sync-talk-only-offer); `row` is the Resume row to mark as launched in Welcome back.
  const [offer, setOffer] = useState<{ target: OfferTarget; rowId: string } | null>(null);
  const handleMeshResume = async (s: PastSession): Promise<boolean> => {
    const f = s.mesh;
    const route = resumeRoute(f);
    if (!f || route === 'normal') return false;
    if (route === 'offline' || route === 'away') { setMeshPrompt({ kind: route, fact: f }); return true; }
    const open = () => (window as any).claude.mesh?.openChat(f.chatId);
    const run = beginOpening(f.chatId);
    if (!run) return true;
    let r = await open().finally(() => run.done());
    if (run.stopped && !r?.ok) return true;   // the card was closed while it waited
    // A chat whose messages are still coming is asked for again by itself, as the Continue here bar does; closing the list stops it.
    if (meshOpenStep(r, !!wb) === 'checking') {
      meshPress.current.stopped = true;
      const mine = meshPress.current = stopFlag();
      r = await continueWhenArrived<any>(open, { notYet: (x) => meshOpenStep(x, !!wb) === 'checking', flag: mine, alsoStopped: () => !listOpen.current, waiting: () => announce(stuckWords.downloading, { durationMs: 3000 }) });
      if (r === 'stopped') return true;
    }
    // WHY the step comes from meshOpenStep: in Welcome back the row must be marked launched (like the bulk Resume does); closing did nothing there and the click looked dead.
    const step = meshOpenStep(r, !!wb);
    if (step === 'close-list' || step === 'mark-launched') holdPick(f.chatId, null);   // opened to watch: that resume is over
    if (step === 'close-list') { onClose(); return true; }
    if (step === 'mark-launched') { setLaunched((prev) => new Set(prev).add(s.sessionId)); return true; }
    // the device went off after the list was drawn: say so with the same popup rather than a failure
    if (step === 'offline-popup') { setMeshPrompt({ kind: 'offline', fact: { ...f, deviceOnline: false } }); return true; }
    if (step === 'checking') { const w = failureWords({ reason: 'chat-checking' }); if ('message' in w) announce(w.message); return true; }
    reportFailure({ what: 'open this chat', cause: r?.reason, where: 'ResumeBrowser.meshOpen', show: 'toast' });
    return true;
  };
  const [signInStop, setSignInStop] = useState<false | 'signed-out' | 'claude-missing'>(false);
  // WHY: a resume the start gate refused (from anywhere in the app) ends up here, on the same popup a click on the row would show (components/mesh/resume-elsewhere.ts)
  const [wantedTick, setWantedTick] = useState(0);
  useEffect(() => onWanted(() => setWantedTick((n) => n + 1)), []);
  useEffect(() => {
    const row = open ? takeWanted(sessions) : null;
    if (!row) return;
    if (row.confirmed && row.mesh) { void handleMeshContinue({ kind: 'offline', fact: row.mesh }); return; }
    // (a chat this device runs whose project is not here gets the offer a press of its Resume gives)
    if (row.mesh && row.missingProject && row.mesh.runtime !== 'antigravity' && resumeRoute(row.mesh) === 'normal') setOffer({ target: { chatId: row.mesh.chatId }, rowId: row.sessionId });
    else void handleMeshResume(row);
  }, [open, sessions, wantedTick]);
  // the press being waited on; closing its popup stops it
  const meshPress = useRef(stopFlag());
  const handleMeshContinue = async (given?: MeshPrompt) => {
    const mine = meshPress.current = stopFlag();
    const p = given ?? meshPrompt; const s = p ? sessions.find((r) => r.sessionId === p.fact.sessionId) : null;
    if (!p) return;
    // WHY shown: the row can leave the list while the popup is open (a quiet re-read); the press must not do nothing
    if (!s) { setMeshPrompt({ ...p, busy: false, failure: continueFailure({ reason: 'error' }, p.fact.deviceName) }); return; }
    setMeshPrompt({ ...p, busy: true, failure: undefined });
    // WHY the sign-in stop before taking the chat over (DECISIONS §4; two-computer test: a device with no Claude sign-in took the chat and stalled at Claude's theme chooser). The same question the other "Continue here" asks.
    try {
      const mesh = (window as any).claude.mesh;
      const here = (await mesh?.state?.())?.devices?.find((d: { isThis?: boolean }) => d.isThis);
      const facts = here ? await mesh?.moveFacts?.({ chatId: p.fact.chatId, to: here.id }) : null;
      const why = facts?.ok ? facts.facts?.targetRefuses : null;
      // WHY the pick is dropped only where the press ends: any other answer goes on, and `model-missing` is exactly what the pick answers
      if (why === 'signed-out' || why === 'claude-missing') { holdPick(p.fact.chatId, null); setMeshPrompt(null); setSignInStop(why); return; }
      if (why?.startsWith('agy-')) { holdPick(p.fact.chatId, null); setMeshPrompt(null); reportContinueFailure({ reason: why }, 'ResumeBrowser.meshContinue'); return; }
    } catch { /* benign: a failed check claims nothing; the takeover's own checks still run */ }
    const r = await continueWhenArrived<MeshContinueResult | undefined>(async (press) => continueHereAsking({ chatId: p.fact.chatId, press }), {
      flag: mine, cancel: (press, look) => (window as any).claude.mesh?.cancelMove?.({ chatId: p.fact.chatId, press, look }), handedOver: () => setMeshPrompt((m) => (m && !m.tooLate ? { ...m, tooLate: true } : m)),
      // (a popup closed after the hand-over stays closed while the chat is finished)
      waiting: () => { if (!mine.stopped) setMeshPrompt((m) => m && { ...m, busy: true, waiting: true, failure: undefined }); },
    });
    if (r === 'stopped') return;
    if (r && !r.ok && r.failure.reason === 'cancelled') { setMeshPrompt(null); return; }
    // WHY the offer instead of the dead end: the chat can still continue here without its project
    if (!r?.ok && r?.failure?.reason === 'project-missing') { setMeshPrompt(null); setOffer({ target: { chatId: p.fact.chatId }, rowId: s.sessionId }); return; }
    if (!r?.ok) { setMeshPrompt({ ...p, busy: false, failure: continueFailure(r?.failure ?? { reason: 'error' }, p.fact.deviceName) }); return; }
    // the chat is this device's now: resume it like any chat here (under the id the engine says; a fresh one when its file was placed beside an older one)
    setMeshPrompt(null);
    // WHY the engine's model unless the box was changed: it names one picked a moment ago, and the box's default may be a model this computer lacks
    const boxed = resumeOptions.pickedFor(s);
    const own = r.resume?.provider === 'claude' && !boxed ? resumeModelArg(r.resume.model) : undefined;
    const here = () => resumeOptions.resume({ ...s, sessionId: r.sessionId, mesh: undefined }, onResume, own, r.resume?.binding ?? (boxed && 'binding' in boxed ? boxed.binding : undefined));
    if (await here()) {
      confirmStarted({ chatId: p.fact.chatId }, r.sessionId, here);
      if (wb) setLaunched((prev) => new Set(prev).add(s.sessionId)); else onClose();
    }
  };

  // A quiet re-read of the list: no loading state, no spinner, no new load number, so the list stays mounted and the reader keeps their place (the chunked reveal's reset key holds query/filter/sort only, never the rows).
  // WHY one at a time: the poke can come in bursts; a read already running answers them all.
  const quietReloading = useRef(false);
  // chats a quiet read was started for and that STILL had no row when its answer arrived (so they are not asked about again at every poke); cleared each time the list opens
  const triedMissing = useRef(new Set<string>());
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // chats waiting for the one retry; the timer drains the whole set (Y2: a second chat found missing within the 3 s used to be marked tried and never retried)
  const pendingRetry = useRef(new Set<string>());
  // WHY a ref (Y2): the quiet read's answer and its timers can arrive after the list was closed; they must then do nothing at all
  const openNow = useRef(open); openNow.current = open;
  const reloadQuietly = useCallback((wanted: string[], isRetry = false, again = true) => {
    // closed means nothing is read and no timer is armed (Y2)
    if (!openNow.current) return;
    // hidden means idle (R3): nothing is read and nothing is marked; the list asks again when it is visible
    if (document.hidden || quietReloading.current || loadingNow.current) {
      // WHY un-marked (Y2): a retry that could not run must not leave its chats marked as tried, or no poke would ever ask for them again
      if (isRetry) for (const id of wanted) triedMissing.current.delete(id);
      return;
    }
    quietReloading.current = true;
    const mine = ++readNo.current; const edits = editGen.current;
    const retryOnce = (ids: string[]): void => {
      if (isRetry || ids.length === 0 || !openNow.current) return;
      for (const id of ids) pendingRetry.current.add(id);
      if (retryTimer.current) return;                         // the timer already armed will drain the set, this chat included
      retryTimer.current = setTimeout(() => {
        retryTimer.current = null;
        const ids2 = [...pendingRetry.current]; pendingRetry.current.clear();
        reloadQuietly(ids2, true);
      }, 3000);
    };
    (window as any).claude.session.browse()
      .then((list: PastSession[]) => {
        if (mine !== readNo.current || !openNow.current) return; // an older answer never lands over a newer one (R2); a closed list takes no answer (Y2)
        if (edits !== editGen.current) { if (again) setTimeout(() => reloadQuietly(wanted, isRetry, false), 0); return; }   // the person changed a row meanwhile: this answer would flip it back, so read once more (reloadQuietly itself stops if the list was closed)
        setSessions(list);
        const have = new Set<string>();
        for (const r of list) { have.add(r.sessionId); if (r.mesh) have.add(r.mesh.sessionId); }
        const still = wanted.filter((id) => !have.has(id));
        // WHY marked only now (R1): a chat is "tried" once an answer has really arrived without it, never at the start (a failed or shared older answer must not hide it)
        for (const id of still) triedMissing.current.add(id);
        retryOnce(still);
      })
      .catch(() => retryOnce(wanted) /* benign: the rows already shown stay; one more try shortly */)
      .finally(() => { quietReloading.current = false; });
  }, []);
  // Re-ask the engine for the facts of the rows that came from the mesh and put them in place (where a chat runs, whether it is here, how much has arrived).
  const refreshMeshFacts = useCallback(() => {
    void (window as any).claude.mesh?.chats().then((facts: Array<import('../../shared/mesh-devices-types').MeshChatFact>) => {
      const byId = new Map(facts.map((f) => [f.sessionId, f]));
      // WHY (live run: a brand-new chat from the other device did not appear in an open list until it was closed and opened again): a chat with no row was never added here. A fact of ANOTHER device's chat that no row
      // carries (under its own id, its mesh id or the file it was placed as) means the list is out of date, so it is read again. This device's own chats are left out of the test: the list hides the ones open right now.
      const known = new Set<string>();
      for (const r of sessionsRef.current) { known.add(r.sessionId); if (r.mesh) known.add(r.mesh.sessionId); }
      const missing = facts.filter((f) => !f.isThisDevice && !known.has(f.sessionId) && !(f.placedAs && known.has(f.placedAs))).map((f) => f.sessionId);
      // WHY each missing chat is tried once: the list may leave a chat out on purpose, and asking again at every poke for a chat that stays out would read the whole list for nothing
      if (missing.some((id) => !triedMissing.current.has(id))) reloadQuietly(missing);
      setSessions((prev) => prev.filter((r) => {
        // WHY a row built from the mesh alone goes when its chat is gone from the facts (deleted everywhere): it has no file of its own, so nothing would be lost. Never on an empty answer (an engine hiccup must not empty the list).
        return !(facts.length > 0 && r.mesh && r.mesh.transcriptHere === false && !byId.has(r.mesh.sessionId));
      }).map((r) => {
        const f = r.mesh ? byId.get(r.mesh.sessionId) : undefined;
        if (!r.mesh || !f) return r;
        // a row built from the mesh alone has no file, so its size is the chat's (the same number the bar uses)
        return { ...r, mesh: { ...f, transcriptHere: r.mesh.transcriptHere }, ...(r.mesh.transcriptHere === false ? { size: f.bytesTotal ?? f.bytesHere } : {}) };
      }));
    }, () => undefined /* benign: the next tick or poke asks again */);
  }, [reloadQuietly]);
  // WHY (a chat moved while this list was open still said "Mesh A" on the old row until the list was reopened): the app pokes every window when a device list or a chat's host may have changed (boot-hook.ts), and the open list asks again then.
  useEffect(() => {
    if (!open) return;
    // WHY nothing while hidden (R3, performance rule 2): a poke that arrives while nobody is looking is remembered, and answered when the window shows again
    let pending = false;
    const off = (window as any).claude.mesh?.onNoticesChanged?.(() => { if (document.hidden) { pending = true; return; } refreshMeshFacts(); });
    const shown = (): void => { if (!document.hidden && pending) { pending = false; refreshMeshFacts(); } };
    document.addEventListener('visibilitychange', shown);
    return () => { off?.(); document.removeEventListener('visibilitychange', shown); if (retryTimer.current) { clearTimeout(retryTimer.current); retryTimer.current = null; } pendingRetry.current.clear(); };
  }, [open, refreshMeshFacts]);
  // A chat still arriving: ask again every couple of seconds so the numbers move and the Resume button comes back by itself. WHY only while one is arriving: with the Mesh off no row has facts, so nothing is ever asked.
  const arrivingCount = sessions.filter((r) => r.mesh?.contents === 'arriving').length;
  useEffect(() => {
    if (!open || arrivingCount === 0) return;
    const t = setInterval(() => {
      // WHY skip while hidden: nobody is looking at the numbers, so asking again would only wake the engine for nothing (tests/visible-intervals.test.ts).
      if (document.hidden) return;
      refreshMeshFacts();
    }, 2000);
    return () => clearInterval(t);
  }, [open, arrivingCount > 0, refreshMeshFacts]);

  // Photo-only build: the two Mesh popups, opened on the practice chats (a chat whose device is off; one only an off device holds). Not in the real app.
  useScreenOpen('chat/resume/mesh-offline', () => { const f = sessions.find((r) => r.mesh && !r.mesh.deviceOnline && r.mesh.contents === 'here')?.mesh; if (f) setMeshPrompt({ kind: 'offline', fact: f }); });
  useScreenOpen('chat/resume/mesh-away', () => { const f = sessions.find((r) => r.mesh?.contents === 'away')?.mesh; if (f) setMeshPrompt({ kind: 'away', fact: f }); });

  const handleConfirmResume = async (s: PastSession) => {
    // a Mesh chat whose project is not on this device: the offer, never a start in the home folder
    // WHY only the 'normal' route (Y1, live run 17): a chat that RUNS ON AN ONLINE DEVICE opens to watch and type like any other (approved design "looks and works like any other"); the offer used to come first and hid that.
    // The offline / away routes reach the same offer through handleMeshContinue when Continue here answers project-missing.
    if (s.mesh && s.mesh.runtime !== 'antigravity' && s.missingProject && resumeRoute(s.mesh) === 'normal') { setOffer({ target: { chatId: s.mesh.chatId }, rowId: s.sessionId }); return; }
    if (s.mesh && await handleMeshResume(s)) return;
    // Close ONLY when it actually launched; a create that never acked returns false, so keep the browser open to
    // retry. Welcome back stays up for the rest of the list; the resumed row leaves it.
    if (await resumeOptions.resume(s, onResume)) {
      if (wb) setLaunched((prev) => new Set(prev).add(s.sessionId));
      else onClose();
    }
  };

  if (!open) return null;

  // The expanded panel is INSIDE the card, so no border/fill of its own. No `bg-inset/50`: an opacity modifier is
  // a different class that the overlay opacity cascade (globals.css `.layer-surface .bg-inset`) misses, so it
  // goes translucent on wallpaper themes.
  // The panel answers only "how do I relaunch this?": model, two toggles, Resume.
  const renderExpandedOptions = (s: PastSession, opts?: { flush?: boolean }) => (
    // Mesh (chats-3 D-1 a): a chat still arriving shows the copy line where Resume is; the Resume button comes back when it has arrived.
    <ResumeOptionsForm session={s} options={resumeOptions} onResume={() => handleConfirmResume(s)} flush={opts?.flush}
      instead={s.mesh?.updateNeeded ? <p className="text-xs text-fg-muted py-1.5">{watchWords.updateNeeded}</p> : s.mesh && !s.mesh.isThisDevice && s.mesh.contents === 'arriving' ? <DownloadLine fact={s.mesh} /> : undefined} />
  );

  // `clone`: the preview's header is this same card drawn a
  // second time. Both copies are on screen at once, so the tag/note sheet needs
  // its own open-id per copy — sharing one made pressing Tag in the header also
  // expand the card in the list and shove the rest of the list down.
  const renderSessionRow = (s: PastSession, showPath?: boolean, clone?: boolean) => {
    const orgId = clone ? cloneOrganizeId : organizeId;
    const setOrg = clone ? setCloneOrganizeId : setOrganizeId;
    const isExpanded = expandedId === s.sessionId;
    // With the resume controls out of the card, the accent border
    // is the ONLY thing left saying which row the right panel is showing, so
    // the previewed row has to claim it whether or not anything expanded.
    const isSelected = isExpanded || (previewOn && previewId === s.sessionId);
    // Unresumable rows are inert: no card hover, no expand. See the note on the
    // click handler below for the two reasons a row lands here.
    // Resume needs the project folder AND the transcript; a PREVIEW needs only
    // the transcript. So `missingProject` (synced in from another device, folder
    // not here) is readable and is no longer inert once the panel is open —
    // reading a conversation you cannot resume on this machine is most of why
    // the panel exists. `notSyncedYet` stays inert either way: the transcript
    // itself has not arrived, so there is nothing to show.
    // WHY a Mesh chat without its project is resumable: pressing Resume shows the offer ("Continue on this device")
    const canResume = (!s.missingProject || !!s.mesh) && !s.notSyncedYet;
    const inert = previewOn ? !!s.notSyncedYet : !canResume;
    // px-4 matches the search bar and the project group headers above, so the
    // card's outer edge lines up with the rest of the panel.
    return (
    <div
      key={s.sessionId}
      // U1: not on the clone (the preview header redraws the same session id
      // a second time — see the comment on renderSessionRow's `clone` param —
      // and only the real list row sits inside the scrollable column).
      ref={clone ? undefined : (el) => {
        if (el) rowElRefs.current.set(s.sessionId, el);
        else rowElRefs.current.delete(s.sessionId);
      }}
      className="px-4 pb-2"
    >
      {/* Expandable card: `bg-inset` + `border-edge-dim`, NOT `.layer-surface`. That is the FLOATING surface and
          must appear ONCE per stack: nested, a second helping of --panel (under [data-wallpaper]) makes cards glow
          brighter than the panel holding them. `bg-inset` is what other items nested in overlays use, and the
          protection cascade (`.layer-surface .bg-inset`) keeps it opaque in a glass panel; the `bg-inset/50` ROW
          surface elsewhere falls outside it (not to be "fixed" from here), but a card gets the full fill.
          `card-interactive` is deliberately absent: it is for `.layer-surface` cards and its hover is a no-op on an
          inset base, so hover moves the border. The card wraps the trigger AND the expanded panel so an open row
          reads as one object. */}
      <div
        // Start building this conversation before the click lands (warmSoon /
        // warmNow). Not on the header clone: its conversation is already shown.
        {...(clone ? {} : {
          onPointerEnter: (e: React.PointerEvent) => rowActions.current?.warmSoon(s, e),
          onPointerLeave: () => rowActions.current?.cancelWarm(),
          onPointerDown: () => rowActions.current?.warmNow(s),
        })}
        // `relative` is load-bearing: the icon cluster is positioned against
        // this card, not the panel. The icon buttons are SIBLINGS of the expand
        // trigger, never nested — a button inside a button is invalid HTML and
        // the inner one would never receive its own click.
        // Surface shared with the Projects → Conversations card
        // (SessionCardDetails.tsx); only the border colour is this card's own.
        className={`relative overflow-hidden ${SESSION_CARD_SURFACE_BASE} ${
          isSelected ? 'border-accent' : inert ? 'border-edge-dim' : 'border-edge-dim hover:border-edge'
        }`}
      >
      {/* WHY: match SessionDrawer's filename rename classes and Ic pencil, not
          the organize icons. Keep the viewer unchanged and retain this dialog's
          separate keyboard handling. R5-1 keeps both edit cues visible even at rest. */}
      <div
        className={`flex items-center gap-1 px-3 pt-2 ${ICON_GUTTER}`}
        // The empty space between name and icons must also select. Clicks INSIDE a button are left to that
        // button, or the no-rename fallback selects twice and a narrow screen expands then collapses.
        onClick={(e) => {
          if (inert || (e.target as HTMLElement).closest('button')) return;
          rowActions.current?.select(s);
        }}
      >
        {/* Welcome back: the tick that says "reopen this one". Not on the
            preview's header copy — one tick per conversation, in the list. */}
        {wb && !clone && (
          <Checkbox
            checked={ticked.has(s.sessionId)}
            disabled={!canResume}
            onChange={(next) => setTick(s.sessionId, next)}
            aria-label={`Reopen ${s.name}`}
            // 14px box + 10px = the 24px that pl-9 adds back under the name, so tags and folder line align.
            className="mr-2.5"
          />
        )}
        {namingApi() ? <Button variant="ghost" size="sm"
          // -ml-2 cancels the button's own px-2 so the NAME's first letter lands
          // on the same left edge as the metadata line below it, while the hover
          // background keeps its padding. Without it the title sat 8px right of
          // everything else in the card and the row read as indented.
          className="group flex items-center justify-start gap-1.5 min-w-0 -ml-2 px-2 py-1 rounded-md cursor-text hover:bg-well transition-colors"
          aria-label={`Rename ${s.name}`} aria-haspopup="dialog"
          onKeyDown={(e) => {
            // WHY: Enter did not synthesize a click in the isolated workbench
            // keyboard check; activate it explicitly. Space stays native.
            if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setRenameSession(s); }
          }}
          onClick={(e) => { e.stopPropagation(); setRenameSession(s); }}>
          <span className="text-sm-tight font-semibold text-fg truncate decoration-dotted underline-offset-[3px] underline decoration-fg-muted">{s.name}</span>
          <span className="text-fg-muted shrink-0">
            <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
          </span>
        </Button> : <button type="button" className="text-sm truncate text-left min-w-0 focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => { if (!inert) rowActions.current?.select(s); }} aria-disabled={inert || undefined}>
          {s.name}
        </button>}
      </div>
      <button
        // Resume is disabled for conversations whose project folder isn't on
        // this device (synced in from elsewhere) OR whose transcript hasn't
        // synced here yet — either way there's nothing to resume into, so the
        // row shows a plain-words note instead of expanding.
        onClick={() => { if (!inert) rowActions.current?.select(s); }}
        aria-disabled={inert || undefined}
        aria-expanded={inert ? undefined : isExpanded}
        // Explicit label: the session name is in the rename control, so this button would announce only metadata.
        aria-label={s.name}
        className={`w-full text-left px-3 ${wb && !clone ? 'pl-9 ' : ''}pb-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          inert ? 'text-fg-dim cursor-default' : isSelected ? 'text-fg' : 'text-fg-dim'
        }`}
      >
        <div className="min-w-0">
              {/* ICON_GUTTER on the two upper rows, none on the bottom one — that
                  asymmetry is the whole point. The icon buttons are absolutely
                  positioned over the card's top-right corner, so the trigger can
                  span the FULL card width and the timestamp on the bottom row lands
                  flush with the card's right padding. Laying the icons out as flex
                  siblings instead (as this did) shortened the trigger by their
                  width, which left the date visibly short of the right edge. */}
              {/* Title only. The "YouCoded" + "Coder"/"Assistant" badges that used
                  to lead this line are gone: they named the RUNTIME and the harness
                  preset, which is internal vocabulary, and they pushed the actual
                  conversation title right on every native row. The model chip on
                  the line below says the same thing in the user's terms — a model
                  name — and says it for Claude Code rows too. */}
          {/* Tag chips after the name. Pinned (the Priority flag) is the pin in the
              corner icons, not a chip. Complete has no chip: its state is the hide
              icon on the right of this row. */}
          <SessionCardTags session={s} tagsById={registry.byId} className={ICON_GUTTER} />
          {/* Bottom line: one dotted trail of context (project, model, size) on the left, timestamp on the right.
              The model sits inside the trail because it is a fact about the conversation, not part of the timestamp.
              Segments joined by "·" rather than a template string, because two are conditional. The timestamp is
              not on the title line: the two icon buttons own the top-right corner. */}
          <SessionCardMeta session={s} showProject={!!showPath} device={s.mesh ? <DeviceChip fact={s.mesh} /> : undefined} />
          {/* Sync problem mark (owner deck project-copy-3 Q-1): a quiet line under the project, only for a project the engine says needs a person (on this device's own rows too: the engine's list is per device); draws nothing when sync is off */}
          <SyncProblemMark projectPath={s.projectPath} chatId={s.mesh?.chatId} />
          {/* Welcome back: said before Resume is pressed, not after. */}
          {wb && !clone && needsModel.has(s.sessionId) && (
            <p className="text-2xs text-fg-muted mt-1">Its last model isn't set up here — Resume will ask you to pick one.</p>
          )}
        </div>
      </button>
      {/* The two icon buttons, overlaid on the card's top-right corner rather
          than laid out beside the trigger. Order is TAG then COMPLETE, so
          Complete — the one that changes what the list shows — sits outermost
          and lands on the same vertical line as the timestamp below it.
          Padding is what sets both the outer alignment and the space between
          the pair: py-1.5/px-1 buttons put 8px between the two icons (4 + 4)
          while the cluster's pr-2 puts the last icon's right edge 12px from the
          card edge, matching the trigger's p-3. */}
      <div className="absolute top-0 right-0 pt-1.5 pl-1.5 pr-2 flex items-start">
      {/* Pinned: the pin sits with the card's corner icons, as it sits by the status
          pill in the sessions menu (pick-menus-4#PM4-3) — no longer an amber tag. */}
      {s.flags?.priority && (
        <Tooltip text="Pinned to top">
          <span className="px-1 py-2 flex items-center"><PinIcon className="w-3 h-3 text-fg-2" /></span>
        </Tooltip>
      )}
      {!!s.mesh?.secondVersions?.length && previewLaneFor(s.provider) && (
        <SecondVersion versions={s.mesh.secondVersions} chatId={s.mesh.chatId} provider={previewLaneFor(s.provider)!} id={s.sessionId} title={s.name} name={s.name} boxPick={() => boxRef.current.pickedFor(s)} />
      )}
      {/* Tags and note. Always visible rather than hover-revealed — a
          hover-only affordance is invisible on touch and undiscoverable on
          desktop, and this is the ONLY route to tagging. Rendered for inert
          rows too: the metadata is Conversation Store-backed, so a conversation
          synced in from another device can be organized here even though it
          can't be resumed on this one. */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          // Opens Session details as a popup over Resume: an inline sheet does not fit the narrow card.
          setOrg(s.sessionId);
        }}
        aria-label={`Organize ${s.name}`}
        aria-haspopup="dialog"
        aria-expanded={orgId === s.sessionId}
        className={`px-1 py-1.5 rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          orgId === s.sessionId ? 'text-fg' : 'text-fg-faint hover:text-fg-2'
        }`}
      >
        {/* A tag, not a generic dots menu — it names what the sheet holds.
            Shared with the close prompt's summary (tags/glyphs.tsx) so the mark
            can't drift between the two surfaces that draw it. */}
        <TagGlyph className="w-4 h-4" />
      </button>
      {/* Complete. It sits on the card rather than inside the tag sheet because
          finishing with a conversation is a one-click action, and costing a
          menu-open for it is what made the old flag row feel buried. Hover copy
          is a question ("Mark this session complete?") so the icon reads as an
          action, not a status badge. */}
      <CompleteToggle
        done={!!s.flags?.complete}
        name={s.name}
        onToggle={(next) => rowActions.current?.toggleFlag(s.sessionId, 'complete', next)}
        className="px-1 py-1.5"
      />
      </div>
      {/* flush: no line across the card above the Model / Resume panel either (guide: no
          full-width line in a card; resume-sheet-2). */}
      {isExpanded && renderExpandedOptions(s, { flush: true })}
      </div>
    </div>
    );
  };


  // The action card at the FOOT of the sheet, where a conversation has its message box. ResumeOptionsForm
  // verbatim (as the list's expanded card and the previews draw it), so those surfaces cannot drift. `flush`
  // only drops the top hairline that would double the card's border.
  const renderActionCard = (s: PastSession) => (
    <div className="shrink-0 p-3 pt-0">
      <div className="rounded-lg border border-edge bg-panel shadow-[0_4px_16px_rgba(0,0,0,0.18)]">
        {/* Readable but not resumable here. The row's own card carries the same
            sentence; repeating it at the foot is the answer to "so why is there
            no Resume button?", asked at the moment it is asked. */}
        {s.missingProject && !s.mesh ? (
          <div className="px-3 py-2.5 text-2xs text-fg-muted">
            Project folder not on this device — you can read this conversation, but it has to be resumed where its folder lives.
          </div>
        ) : (<>
        {/* No folder chip: the header card at the top of the sheet already names the folder. */}
        {renderExpandedOptions(s, { flush: true })}
        </>)}
      </div>
    </div>
  );

  // The filter row: three chips, under the search box at desktop width and inside the phone popover below 640px.
  const chipsRow = (
        <div ref={filterRowRef} className={narrow ? 'flex flex-wrap items-center gap-2' : 'flex items-center gap-2 mt-2 scroll-mask scroll-mask--chips relative overflow-x-auto overflow-y-hidden scrollbar-none'}>
          {/* Projects: pick-any menu over the distinct project paths in the loaded
              sessions. The menu is portaled to document.body so it escapes the
              OverlayPanel's overflow:hidden clipping (lets it overlap the panel edge). */}
          <FilterMenuChip
            buttonRef={projectsTriggerRef}
            active={selectedProjects.size > 0}
            open={openPill === 'projects'}
            className="shrink-0 max-w-[7rem]"
            onClick={(e) => {
              e.stopPropagation();
              // Measure synchronously so the dropdown renders with its final
              // position in the same commit as openPill flipping. Avoids the
              // two-render lag the prior useLayoutEffect approach had.
              if (openPill === 'projects') {
                setOpenPill(null);
                setProjectsDropdownPos(null);
              } else {
                setProjectsDropdownPos(measureDropdown(projectsTriggerRef, 256, filterRowRef));
                setOpenPill('projects');
              }
            }}
          >
            {projectsLabel}
          </FilterMenuChip>
          {openPill === 'projects' && projectsDropdownPos && createPortal(
            <div
              ref={projectsDropdownRef}
              className="layer-surface w-64 max-w-[calc(100vw-1rem)] overflow-hidden"
              style={{ position: 'fixed', top: projectsDropdownPos.top, left: projectsDropdownPos.left, zIndex: 60 }}
            >
              {/* The list scrolls; the footer stays put, so Clear never leaves
                  the screen behind a long list of projects. */}
              <div role="listbox" aria-multiselectable aria-label="Filter by project" className="scroll-mask max-h-56 overflow-y-auto py-1">
                {availableProjects.map((p) => {
                  const checked = selectedProjects.has(p.path);
                  return (
                    <button
                      key={p.path}
                      type="button"
                      role="option"
                      aria-selected={checked}
                      onClick={() => {
                        setSelectedProjects((prev) => {
                          const next = new Set(prev);
                          if (next.has(p.path)) next.delete(p.path);
                          else next.add(p.path);
                          return next;
                        });
                      }}
                      className={MENU_ROW}
                    >
                      <CheckboxMark checked={checked} />
                      <Tooltip text={p.path}>
                        <span className="flex-1 truncate">{p.label}</span>
                      </Tooltip>
                      <span className="text-2xs text-fg-muted shrink-0 tabular-nums">{p.count}</span>
                    </button>
                  );
                })}
              </div>
              {/* Clear empties the selection, which the data model treats as
                  "filter inactive". Dimmed rather than hidden when there is
                  nothing to clear, so the menu's height never jumps. */}
              <div className={MENU_FOOTER}>
                <button
                  type="button"
                  disabled={selectedProjects.size === 0}
                  onClick={() => { setSelectedProjects(new Set()); setOpenPill(null); setProjectsDropdownPos(null); }}
                  className={MENU_FOOTER_ACTION}
                >
                  Clear
                </button>
              </div>
            </div>,
            document.body,
          )}

          {/* Tags: pick-any menu over the user's tags. Portaled for the same reason. */}
          <FilterMenuChip
            buttonRef={tagsTriggerRef}
            active={selectedTagIds.size > 0}
            open={openPill === 'tags'}
            className="shrink-0 max-w-[7rem]"
            onClick={(e) => {
              e.stopPropagation();
              if (openPill === 'tags') { setOpenPill(null); setTagsDropdownPos(null); }
              else { setTagsDropdownPos(measureDropdown(tagsTriggerRef, 208, filterRowRef)); setOpenPill('tags'); }
            }}
          >
            {tagsLabel}
          </FilterMenuChip>
          {openPill === 'tags' && tagsDropdownPos && createPortal(
            <div
              ref={tagsDropdownRef}
              className="layer-surface w-52 max-w-[calc(100vw-1rem)] overflow-hidden"
              style={{ position: 'fixed', top: tagsDropdownPos.top, left: tagsDropdownPos.left, zIndex: 60 }}
            >
              {/* A failed tag read is not "No tags yet". */}
              {registry.error && registry.tags.length === 0 ? (
                <div className="px-3 py-3">
                  <ErrorState variant="inline" message={`Couldn't load your tags: ${registry.error}`} onRetry={registry.reload} />
                </div>
              ) : liveTags.length === 0 ? (
                <div className="px-3 py-3">
                  <EmptyState variant="inline" message="No tags yet" />
                </div>
              ) : (
                <div role="listbox" aria-multiselectable aria-label="Filter by tag" className="scroll-mask max-h-64 overflow-y-auto py-1">
                  {liveTags.map((t) => {
                    const checked = selectedTagIds.has(t.id);
                    return (
                      <button
                        key={t.id}
                        type="button"
                        role="option"
                        aria-selected={checked}
                        onClick={() => setSelectedTagIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(t.id)) next.delete(t.id); else next.add(t.id);
                          return next;
                        })}
                        className={MENU_ROW}
                      >
                        <CheckboxMark checked={checked} />
                        <TagChip tag={t} />
                        <span className="ml-auto text-2xs text-fg-muted shrink-0 tabular-nums">{tagCounts.get(t.id) ?? 0}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {/* Footer: Clear only. */}
              <div className={MENU_FOOTER}>
                <button
                  type="button"
                  disabled={selectedTagIds.size === 0}
                  onClick={() => { setSelectedTagIds(new Set()); setOpenPill(null); setTagsDropdownPos(null); }}
                  className={MENU_FOOTER_ACTION}
                >
                  Clear
                </button>
              </div>
            </div>,
            document.body,
          )}

          {/* Sort — one tap flips the order and the arrow turns with it. Lit,
              like a narrowing filter, only when the order is not the default,
              so the row says at a glance that the list is not newest-first.
              Priority-pin still wins over the sort. */}
          <FilterChip
            kind="toggle"
            active={sortDir !== 'desc'}
            onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
            className="inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
          >
            <span className="grid">
              <span className="col-start-1 row-start-1">{sortDir === 'desc' ? 'Most recent' : 'Oldest first'}</span>
              {/* The other label, invisible, so the chip keeps one width when it flips and the row doesn't nudge. */}
              <span className="col-start-1 row-start-1 invisible" aria-hidden="true">{sortDir === 'desc' ? 'Oldest first' : 'Most recent'}</span>
            </span>
            <SortArrow muted={sortDir === 'desc'} up={sortDir === 'asc'} />
          </FilterChip>
        </div>  );

  return (
    <>
      {/* Session details for the conversation whose tag icon was pressed — the same popup as
          the status bar's, over Resume (L2 over its L1). */}
      {organizeTarget && (
        <Dialog screen="chat/resume/organize" open onClose={() => { setOrganizeId(null); setCloneOrganizeId(null); }} title="Session details" size="panel">
          <SessionDetails
            name={organizeTarget.name || 'Untitled'}
            onRename={() => setRenameSession(organizeTarget)}
            appliedIds={new Set(organizeTarget.tags ?? [])}
            onToggleTag={(tagId, next) => toggleTag(organizeTarget.sessionId, tagId, next)}
            registry={registry}
            note={organizeTarget.note ?? ''}
            onNote={(text) => saveNote(organizeTarget.sessionId, text)}
            // Stored as the `priority` flag, not a registry tag — the sort reads one known key.
            pin={{ pinned: !!organizeTarget.flags?.priority, onPin: (next) => toggleFlag(organizeTarget.sessionId, 'priority', next) }}
            // Resume's own toggle: a newly-completed row stays in view until the list changes (stickyComplete).
            complete={{ done: !!organizeTarget.flags?.complete, onComplete: (next) => toggleFlag(organizeTarget.sessionId, 'complete', next) }}
          />
        </Dialog>
      )}
      {renameSession && <SessionRenameDialog id={renameSession.sessionId} name={renameSession.name} onClose={() => setRenameSession(null)} />}
      {resumeOptions.dialog}
      {/* L1 drawer-style modal — theme-driven via Scrim/OverlayPanel. */}
      {/* WHY: recovery focuses the popup, including on solid themes; reuse the shared scrim effect. */}
      <Scrim layer={1} blurBackground={!!wb} onClick={wb ? undefined : onClose} />
      <div className="fixed inset-0 flex items-center justify-center p-4 pointer-events-none" style={{ zIndex: CONTENT_Z[1] }}>
        <OverlayPanel
          layer={1}
          // max-sm: a phone may use the screen minus a scrim margin. Preview mode needs a DEFINITE height: with
          // only max-height a flex-1 child does not grow in Chromium, and the transcript column must scroll inside.
          className={`w-full pointer-events-auto flex flex-col ${previewOn
            ? 'max-w-[1000px] h-[76vh]'
            : 'max-w-md max-h-[70vh] max-sm:max-h-[calc(100dvh-3rem)]'}`}
          style={{ position: 'relative', zIndex: 'auto' }}
          onClick={(e) => e.stopPropagation()}
        >
          <ScreenMark name="chat/resume" />
        {/* The body row. `contents` when there is no preview so the header and
            list stay DIRECT flex children of the panel, and the single-column
            browser (narrow, or Android) renders exactly as it always has. */}
        <div className={previewOn ? 'flex-1 min-h-0 flex' : 'contents'}>
        {/* List column. */}
        <div className={previewOn
          ? 'w-[420px] shrink-0 min-w-0 flex flex-col min-h-0 border-r border-edge overflow-hidden'
          : 'contents'}>
          <div className={previewOn ? 'w-[420px] flex flex-col h-full min-h-0' : 'contents'}>
          {/* Header */}
          {/* The tapered line and title styling are CSS scoped to this list column, not the transcript pane. */}
          <div data-resume-header className="px-4 pt-4 pb-3 shrink-0 relative">
            {wb ? (
              // Welcome back: a heading that says why this appeared, and none of
              // the search/filter row — the list is only what was open, a handful
              // of rows, and there is nothing to narrow.
              <div className="select-none">
                <h2 className="text-sm font-bold text-fg">Welcome back</h2>
                <p className="text-xs text-fg-muted mt-1">
                  {filtered.length === 1
                    ? 'This session was open when YouCoded closed.'
                    : 'These sessions were open when YouCoded closed. Pick the ones to reopen.'}
                </p>
                {/* U2: says what a partial Resume press actually did, so it
                    never reads as the click doing nothing (or losing rows).
                    role="status" so a screen reader hears it too, the same
                    moment the heading above quietly goes plural to singular. */}
                {resumeStatus && (
                  <p role="status" className="text-xs text-fg-muted mt-1">{resumeStatus}</p>
                )}
              </div>
            ) : (<>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-base font-medium text-fg">Resume session</h2>
              {/* Show complete — same toggle pattern as Skip permissions
                  in SessionStrip, but accent-colored to signal "on" rather than "danger". */}
              <div className="flex items-center gap-2">
                {/* Field caption in sentence case, not spaced capitals; "Show complete" uses the same words in its
                    aria-label, titles and hints. */}
                <label className="text-xs font-medium text-fg-muted">Show complete</label>
                {/* Shared Toggle (change 15). role="switch" + aria-checked comes
                    from the primitive, which is strictly better than the
                    aria-pressed this used to carry. */}
                <Toggle
                  checked={showComplete}
                  onChange={setShowComplete}
                  aria-label="Show complete"
                />
              </div>
            </div>
            {/* Phones get the shared search pill with its docked filter button (opens the filter panel); desktop
                keeps the box, with the chips on the next row. */}
            {narrow ? (
              <SearchFilterPill
                ref={searchRef}
                value={search}
                onChange={setSearch}
                placeholder="Search sessions..."
                inputAriaLabel="Search sessions"
                activeFilters={selectedProjects.size + selectedTagIds.size}
                filterOpen={filtersOpen}
                onToggleFilter={() => {
                  if (filtersOpen) { setFiltersOpen(false); setOpenPill(null); setFiltersPos(null); }
                  else { setFiltersPos(measureFilters()); setFiltersOpen(true); }
                }}
                filterLabel="Filters"
              />
            ) : (
              // Its own box, not the shared search pill (deliberate).
              <div ref={searchRef} className="flex items-center gap-2 bg-inset rounded-lg px-3 py-2 border border-edge-dim">
                <svg className="w-4 h-4 text-fg-muted shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <circle cx="11" cy="11" r="7" />
                  <path d="M21 21l-4.35-4.35" strokeLinecap="round" />
                </svg>
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search sessions..."
                  aria-label="Search sessions"
                  className="flex-1 bg-transparent text-sm text-fg placeholder-fg-muted outline-none"
                />
              </div>
            )}
            {narrow && filtersOpen && filtersPos && createPortal(
              <ResumeFilterPopover
                ref={filtersPopoverRef}
                anchor={filtersPos}
                filtersActive={filtersActive}
                onClear={() => { setSelectedProjects(new Set()); setSelectedTagIds(new Set()); }}
                onClose={() => { setFiltersOpen(false); setOpenPill(null); setFiltersPos(null); }}
              >
                {chipsRow}
              </ResumeFilterPopover>,
              document.body,
            )}
            {!narrow && chipsRow}
            </>)}
            {/* No divider element: ResumeBrowser.css draws the tapered line on [data-resume-header]. */}
          </div>

          {/* Between filters and list, where the person is looking when a Resume press fails. */}
          {notice && <ScreenNotice className="px-4 pb-2" notice={notice} onDismiss={onNoticeDismiss} />}

              {/* Session list */}
              {/* No flex-1: OverlayPanel only has max-h (indefinite height), which breaks
                  flex-grow in Chromium. Using default flex: 0 1 auto lets flex-shrink
                  clamp this div when content exceeds max-h so overflow-y: auto engages
                  and the list really scrolls (and fades). */}
          {/* WHY: the app's one content fade (.scroll-mask), not a painted band on
              glass. Keep the scroll container unpadded and the inner wrapper
              padded so the fade meets the list edge. */}
          <div ref={listRef} data-resume-list className={previewOn ? 'scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1' : 'scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none'}>
            <div className="py-2">
              {loading ? (
                <div className="flex flex-col items-center">
                  <LoadingState what="sessions" />
                  {/* A spinner alone never says whether anything is still happening; after a few seconds offer a
                      fresh try. No cause is claimed (docs/error-message-standards.md). */}
                  {loadSlow && (
                    <div className="flex flex-col items-center gap-2 -mt-4 pb-6">
                      <span className="text-xs text-fg-muted">Still loading — this is taking longer than usual.</span>
                      {/* Filled: Try again is the only, and main, action. */}
                      <Button variant="primary" size="sm" onClick={loadSessions}>Try again</Button>
                    </div>
                  )}
                </div>
              ) : loadError !== null ? (
                // mx-4: the list has no side padding, so this lines the box up with the search and filters.
                loadError ? (
                  <ErrorState className="mx-4" mode="recoverable" message={`Couldn\u2019t load your conversations: ${loadError}`} onRetry={loadSessions} variant="inline" />
                ) : (
                  <ErrorState className="mx-4" mode="recoverable" message="Couldn\u2019t load your conversations." onRetry={loadSessions} variant="inline" />
                )
              ) : filtered.length === 0 ? (
                <EmptyState
                  message={search.trim() || filtersActive ? 'No matching sessions' : 'No previous sessions found'}
                  action={emptyAction}
                />
              ) : (
                // ONE list for both modes — grouped (project header + its rows,
                // only when the Projects filter is active) and flat chronological
                // (default view + search results, each row showing its own
                // project label). Bounded by useChunkedReveal's window; the
                // sentinel below extends it as the user scrolls.
                //
                // The per-group wrapper this replaced carried `mb-2` for the gap
                // between groups; a flat list has no wrapper to hang that on, so
                // the spacing moves to a top margin on every header after the
                // first — same 8px between groups.
                <>
                  {visibleItems.map((item) => (
                    item.kind === 'header' ? (
                      <div key={item.key} className={`px-4 py-1 ${item.first ? '' : 'mt-2'}`}>
                        {/* WHY SectionLabel, not the old spaced-caps eyebrow
                            (labels batch, guide: no spaced capitals). */}
                        <SectionLabel>
                          {item.missing ? <ProjectName name={item.label} missing /> : item.label}
                        </SectionLabel>
                      </div>
                    ) : (
                      <RowMemo
                        key={item.session.sessionId}
                        render={() => renderSessionRow(item.session, item.showPath)}
                        deps={rowDeps(item.session, item.showPath)}
                      />
                    )
                  ))}
                  {/* Top-up trigger. Rendered only while rows remain, so the
                      observer effect above tears down once the list is whole. */}
                  {hasMore && <div ref={sentinelRef} aria-hidden className="h-px" />}
                </>
              )}
            </div>
          </div>
          {/* Welcome back's two ways out. Start fresh forgets the list (the
              sessions stay in Resume session as always); Resume opens every
              ticked row. The count is in the button so it says exactly what
              one press will do. */}
          {wb && (
            <div className="shrink-0 relative px-4 py-3 flex flex-col gap-2">
              {/* 16px insets + 8% taper: the same divider as this list's header line (ResumeBrowser.css). */}
              <div
                aria-hidden
                className="absolute inset-x-4 top-0 h-px"
                style={{ background: 'linear-gradient(to right, transparent, var(--edge-card) 8%, var(--edge-card) 92%, transparent)' }}
              />
              {/* Stacked, full width, primary over secondary, like the app's dialog footer. */}
              <Button variant="primary" className="w-full py-2.5" onClick={resumeTicked} disabled={tickedRows.length === 0 || resumingMany}>{resumeLabel}</Button>
              {/* U2: Start fresh also retires the last press's status line —
                  it is a fresh choice, not a continuation of the last one. */}
              <Button variant="secondary" className="w-full py-2.5" onClick={() => { setResumeStatus(null); wb.onDone(); }} disabled={resumingMany}>Start fresh</Button>
            </div>
          )}
          </div>
        </div>
        {/* The transcript column. */}
        {previewOn && (() => {
          // `s` is what the sheet SHOWS; null until a picked conversation has
          // been read, and null again if a search hides it. The sheet is
          // mounted either way — its layers do the reading, including warming
          // a row before anything is picked, so they cannot wait for a pick.
          // It just stays invisible, with the empty state over it, until there
          // is something to show. Plain words, no invented benefit: the panel
          // is empty because nothing is picked, and that is the whole message.
          const s = previewSession;
          return (
            <div className="relative flex-1 min-w-0 flex flex-col min-h-0 p-3">
              {!s && (
                <div className="absolute inset-0 flex items-center justify-center px-8">
                  <EmptyState message="Pick a conversation to read it here before you resume." />
                </div>
              )}
              {/* preview-backdrop on the WHOLE sheet, not per pane (backdrop={false}): the action card sits below
                  the conversation, and a pane-only surface leaves plain sheet around it. */}
              <div className={`relative flex-1 min-h-0 flex flex-col overflow-hidden rounded-lg border border-edge-dim preview-backdrop${
                !s || arrival === 'staged' ? ' opacity-0' : arrival === 'run' ? ' switch-arrival' : ''
              }`}>
                {s && (
                  <>
                    {/* Mesh (chats-3 D-1/D-2): a chat that is not all here yet, said with the app's own empty state (the sentences in the drawings he answered). Every other chat is read, from the Mesh when there is no file here. */}
                    {meshNoPreview(s) && s.mesh && (
                      // WHY pointer-events-none: this message box fills the whole sheet and sat ON TOP of the action card below the conversation (Model, Skip permissions, "Resume session"), so a click on
                      // "Resume session" for a chat held by another device hit the message and did nothing. The message is only words; clicks must reach the button under it.
                      <div className="absolute inset-0 flex items-center justify-center px-8 pointer-events-none">
                        <ScreenMark name="chat/resume/preview" />
                        <EmptyState message={meshPreviewWords(s.mesh)} />
                      </div>
                    )}
                    {/* The header is the list's card drawn again, floating so older messages pass under it.
                        pointer-events-none on the strip and auto on the card, so the gutter beside it does not
                        swallow scroll wheels. preview-header-slide / data-tucked slides it away while scrolling
                        back (onPreviewScroll); data-still on the staged frame stops a card for a newly picked
                        conversation sliding in. The open tags/note sheet holds it on screen. */}
                    <div
                      ref={headerStripRef}
                      className="preview-header-slide absolute inset-x-0 top-0 z-10 pt-2 pointer-events-none"
                      data-tucked={headerTucked && !cloneOrganizeId ? '' : undefined}
                      data-still={arrival === 'staged' ? '' : undefined}
                    >
                      {/* PERF: box-shadow, not `drop-shadow-[…]`. drop-shadow is a CSS
                          FILTER — it traces the alpha of the whole subtree and re-runs
                          on every paint, and this card floats over a scrolling
                          transcript, so it repaints constantly.
                          onFocusCapture: Tab can still land on a tucked card's
                          buttons, so focus brings it back into view. */}
                      <div className="pointer-events-auto [&>div>div]:shadow-[0_6px_16px_rgba(0,0,0,0.35)]" onFocusCapture={() => setHeaderTucked(false)}>
                        {renderSessionRow(s, true, true)}
                      </div>
                    </div>
                  </>
                )}
                <div className="relative flex-1 min-h-0" onScrollCapture={onPreviewScroll}>
                  {paneIds.map((id) => {
                    const r = sessionsById.get(id);
                    const lane = r ? previewLaneFor(r.provider) : null;
                    return r && lane ? (
                      <PreviewLayer
                        key={id}
                        id={id}
                        // WHY previewLaneFor (was: native, else Claude): an Antigravity row previews its own lane; an unknown provider shows no preview.
                        provider={lane}
                        title={r.name}
                        projectSlug={r.projectSlug || undefined}
                        visible={id === shownId}
                        onSettled={onPreviewSettled}
                        onGone={onPreviewGone}
                        topInset={headerHeight}
                        onTopReserved={onTopReserved}
                      />
                    ) : null;
                  })}
                </div>
                {s && renderActionCard(s)}
              </div>
            </div>
          );
        })()}
        </div>
        </OverlayPanel>
      </div>
      {/* Mesh: the one popup for a chat whose device is off (chats-3 O-1 / D-2). Drawn only when asked, so with the Mesh off nothing of it exists. */}
      <MeshPromptDialog prompt={meshPrompt} onContinue={() => { void handleMeshContinue(); }} onClose={() => { meshPress.current.stopped = true; if (meshPrompt) holdPick(meshPrompt.fact.chatId, null); setMeshPrompt(null); }} />
      {signInStop && <SignInHere missing={signInStop === 'claude-missing'} onClose={() => setSignInStop(false)} />}
      <TalkOnlyOfferFlow target={offer?.target ?? null} onClose={() => setOffer(null)}
        onStarted={() => { const id = offer?.rowId; if (wb && id) setLaunched((prev) => new Set(prev).add(id)); else onClose(); }}
        onFailed={(f) => reportContinueFailure(f, 'ResumeBrowser.talkOnlyOffer')} />

    </>
  );
}

// Mounted by the shell all the time; memoWhileClosed ignores prop changes until `open` flips.
export default memoWhileClosed(ResumeBrowser);
