import { useState, useEffect, useRef, useMemo } from 'react';
import { useUpdates } from '../state/updates-store';
import UpdateCount from './marketplace/UpdateCount';
import { announceFailed } from '../utils/announce';
import { memoWhileClosed } from './memo-while-closed';
import type { SkillEntry, CommandEntry } from '../../shared/types';
import SkillCard from './SkillCard';
import { withStoreNames } from './marketplace/store-names';
import { askToMakeSkill } from './marketplace/ask-assistant';
import { useSkills } from '../state/skill-context';
import { useSessionSelector } from '../state/chat-context';
import type { SessionChatState, SessionContextSkill } from '../state/chat-types';
import { useMarketplace } from '../state/marketplace-context';
import { useScrollFade } from '../hooks/useScrollFade';
import { useDrawerResize } from '../hooks/useDrawerResize';
import { useEscClose } from '../hooks/use-esc-close';
import { CARD_LEVEL_1, EmptyState, ErrorState, FilterChip, SectionLabel } from './ui';
import { useDrawerFilter, type DrawerFilterStore, type DrawerKey } from '../state/drawer-filter-store';
import { ScreenMark } from '../shoot-mode';
import { prefersTouchInput } from '../utils/touch-input';
import { Tooltip } from './ui';
import { commandOfferedIn, skillUnavailableReason } from '../utils/drawer-availability';
import { useAgySide } from '../state/agy-side-store';
import { agyCommandEntries } from '../state/agy-side-feed';

interface Props {
  open: boolean;
  searchMode: boolean;
  // WHY: App passes the filter as a store the drawer subscribes to, instead of
  // the string itself, so typing after "/" re-renders only this drawer and not
  // the whole App shell (see state/drawer-filter-store.ts).
  filterStore?: DrawerFilterStore;
  onSelect: (skill: SkillEntry) => void;
  onSelectCommand: (entry: CommandEntry) => void;
  /** The open chat's kind ('native' = a YouCoded-runtime chat). Commands that can't run there are left out and skills that can't start there are greyed (waiting-notice T5). */
  provider?: string;
  /** The open chat's id: an Antigravity chat lists ITS OWN commands (from agy:side-update) instead of Claude Code's and YouCoded's. */
  sessionId?: string | null;
  onClose: () => void;
  onOpenManager: () => void;
  onOpenMarketplace: () => void;
  // Optional Library entry, rendered only when provided.
  onOpenLibrary?: () => void;
  // Jumps to the marketplace with a specific plugin's detail overlay
  // already open. Wired from the plugin-name badge on each SkillCard.
  onOpenMarketplaceDetail?: (pluginId: string) => void;
}

const NO_MATCH = 3;
/** How well what was typed after "/" matches one of an entry's names: 0 the whole name, 1 its start, 2 inside it. */
function nameRank(query: string, names: string[]): number {
  const q = query.toLowerCase();
  return Math.min(NO_MATCH, ...names.map((raw) => {
    const n = raw.toLowerCase().replace(/^\//, '');
    return n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : NO_MATCH;
  }));
}
/** A skill's shown name, its "/" name (after "plugin:"), and the command its prompt starts with. */
function skillNames(s: SkillEntry): string[] {
  const slash = s.prompt?.startsWith('/') ? [s.prompt.split(/\s/)[0]] : [];
  return [s.displayName, s.id.slice(s.id.lastIndexOf(':') + 1), ...slash];
}

const categoryChips = ['personal', 'work', 'development', 'admin', 'other'] as const;
type CategoryChip = typeof categoryChips[number];

const contextOf = (s: SessionChatState) => s.sessionContext;

/** Installed skills plus this chat's `.claude/skills`, which run as /name. */
function withProjectSkills(installed: SkillEntry[], inChat: SessionContextSkill[] | null | undefined): SkillEntry[] {
  const own = (inChat ?? []).filter((s) => s.scope === 'project').map((s): SkillEntry => ({
    id: s.id, displayName: s.label.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '), description: s.description ?? '',
    category: 'other', prompt: `/${s.id}`, source: 'project', type: 'plugin', visibility: 'private',
  }));
  // A project skill replaces an installed one of the same name: it is what /name runs here.
  return own.length ? [...own, ...installed.filter((s) => !own.some((o) => o.id === s.id))] : installed;
}

function CommandDrawer({ open, searchMode, filterStore, onSelect, onSelectCommand, provider, sessionId, onClose, onOpenManager, onOpenMarketplace, onOpenLibrary, onOpenMarketplaceDetail }: Props) {
  const updates = useUpdates();
  const { drawerSkills: installedSkills, drawerCommands: ownCommands, favorites, setFavorite, loadError, retryLoad, refreshCommands } = useSkills();
  // The open chat's project skills come with what the chat was given at start: the installed list is global.
  const context = useSessionSelector(sessionId ?? null, contextOf, null);
  const listed = useMemo(() => withProjectSkills(installedSkills, context?.skills), [installedSkills, context]);
  // WHY the agent's own list replaces ours for Antigravity: Claude Code's and YouCoded's commands do not exist in an agy chat, and the agent
  // advertises exactly which ones it runs (available_commands_update). Skills stay (they are plain prompts the chat can send).
  const agySide = useAgySide(provider === 'antigravity' ? sessionId ?? null : null);
  // WHY /clear is added: agy has no such command, but a YouCoded chat can always be cleared, and the other chats' drawers list it.
  const clearEntry = ownCommands.find((c) => c.name === '/clear');
  const agyCommands = useMemo(() => {
    const own = agyCommandEntries(agySide.commands);
    return clearEntry && !own.some((c) => c.name === '/clear') ? [...own, clearEntry] : own;
  }, [agySide.commands, clearEntry]);
  const drawerCommands = provider === 'antigravity' ? agyCommands : ownCommands;
  // WHY: the command list was fetched once at app start, before any chat
  // existed, so project commands never showed. Re-fetch each time it opens.
  useEffect(() => { if (open) refreshCommands?.(); }, [open, refreshCommands]);
  // Mounted under every session whether or not it is showing, so only OPENING
  // it asks the marketplace to load (audit W16); the plugin-name badges fill
  // in a beat after the first open.
  const mp = useMarketplace(open);
  const drawerSkills = useMemo(() => withStoreNames(listed, mp.skillEntries), [listed, mp.skillEntries]);
  const externalFilter = useDrawerFilter(filterStore); // InputBar's text after "/"
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<CategoryChip | null>(null);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useScrollFade<HTMLDivElement>();

  // Derive favorite id set for O(1) lookups
  const skillFavSet = useMemo(() => new Set(favorites), [favorites]);

  // Marketplace plugin lookup: maps pluginId → displayName for the plugin-
  // name badge on each skill card. Built from mp.skillEntries (which is the
  // plugin-granular marketplace registry). A skill whose pluginName isn't
  // in the registry gets no badge and falls back to the source tag.
  const pluginDisplayNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const entry of mp.skillEntries) {
      m.set(entry.id, entry.displayName);
    }
    return m;
  }, [mp.skillEntries]);

  // Effective query: in search mode (slash-triggered), the InputBar drives
  // the filter via externalFilter; in browse mode, the drawer's own input does
  const effectiveQuery = searchMode ? (externalFilter ?? '') : search;
  const isSearching = effectiveQuery.trim().length > 0;

  const resize = useDrawerResize(open, onClose);

  // Focus internal search on open — only in browse mode (compass button).
  // In search mode the InputBar keeps focus so the user sees the "/" prefix.
  // On Android (and remote-browser touch devices), focusing the search input
  // pops the soft keyboard, which collides with the drawer animation and
  // looks janky. Touch users can tap the search field if they want to type;
  // the auto-focus is desktop ergonomics only.
  useEffect(() => {
    if (!open || searchMode) return;
    setSearch('');
    // prefersTouchInput, not isAndroid(): a touchscreen laptop's on-screen keyboard covers half the list too.
    if (prefersTouchInput()) return;   // already true in the phone app (utils/touch-input.ts)
    // Small delay to let the transition start before focusing
    const t = setTimeout(() => searchRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, [open, searchMode]);

  useEscClose(open, onClose);

  // Search mode: flat list matching the query (preserves original behavior).
  const searchFiltered = useMemo(() => {
    if (!isSearching) return drawerSkills;
    const q = effectiveQuery.toLowerCase();
    return drawerSkills.filter(
      (s) =>
        s.displayName.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q),
    );
  }, [drawerSkills, effectiveQuery, isSearching]);

  // Search mode: slash-command matches (native YC commands + filesystem-
  // scanned commands + CC built-ins). Rendered alongside skill matches.
  const commandSearchFiltered = useMemo(() => {
    if (!isSearching) return [] as CommandEntry[];
    const q = effectiveQuery.toLowerCase();
    return drawerCommands
      // WHY first: a command this kind of chat can't run is not offered at all (typed anyway, the chat's strip explains).
      .filter((c) => commandOfferedIn(c, provider))
      .filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [drawerCommands, effectiveQuery, isSearching, provider]);

  // "/" alone: the person's commands (their own and their plugins'), not the long built-in list.
  const bareCommands = useMemo(() => (!searchMode || isSearching || categoryFilter || favoritesOnly ? [] : drawerCommands
    .filter((c) => c.source === 'filesystem' && commandOfferedIn(c, provider))
    .sort((a, b) => a.name.localeCompare(b.name))), [drawerCommands, searchMode, isSearching, categoryFilter, favoritesOnly, provider]);

  // Arrows, Enter and Tab typed in the message box work this list (InputBar hands them over through filterStore).
  // The best NAME match is outlined and Tab takes it; typing arguments (a space) is not choosing. Enter takes a match
  // only after the arrows moved the outline: Claude Code has commands this list does not know (/plan), so anything
  // typed may be a command of its own and must be sent as typed.
  const [moved, setMoved] = useState<{ query: string; index: number } | null>(null);
  const choosing = searchMode && isSearching && !/\s/.test(effectiveQuery);
  const pickable = choosing ? [
    ...searchFiltered.filter((s) => !skillUnavailableReason(s, provider)).map((s) => ({ id: s.id, pick: () => onSelect(s), rank: nameRank(effectiveQuery, skillNames(s)) })),
    ...commandSearchFiltered.filter((c) => c.clickable).map((c) => ({ id: `cmd:${c.name}`, pick: () => onSelectCommand(c), rank: nameRank(effectiveQuery, [c.name]) })),
  ] : [];
  const bestRank = Math.min(...pickable.map((p) => p.rank), NO_MATCH);
  const chosen = moved && moved.query === effectiveQuery ? moved.index
    : bestRank === NO_MATCH ? -1 : pickable.findIndex((p) => p.rank === bestRank);
  const highlightedId = pickable[chosen]?.id;

  const onKeyRef = useRef<(k: DrawerKey) => boolean>(() => false);
  onKeyRef.current = (k) => {
    const n = pickable.length;
    if (n === 0) return false;
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      const index = k === 'ArrowDown' ? (chosen + 1) % n : chosen <= 0 ? n - 1 : chosen - 1;
      setMoved({ query: effectiveQuery, index });
      return true;
    }
    if (chosen < 0 || (k === 'Enter' && moved?.query !== effectiveQuery)) return false;
    pickable[chosen].pick();
    return true;
  };
  useEffect(() => {
    if (!open || !searchMode || !filterStore) return;
    return filterStore.onKey((k) => onKeyRef.current(k));
  }, [open, searchMode, filterStore]);
  useEffect(() => { if (!open) setMoved(null); }, [open]);
  useEffect(() => {
    if (highlightedId) scrollRef.current?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest' });
  }, [highlightedId, scrollRef]);

  // Browse mode: apply category chip filter, then split into favorites / others.
  const categoryFiltered = useMemo(() => {
    if (!categoryFilter) return drawerSkills;
    return drawerSkills.filter((s) => (s.category ?? 'other') === categoryFilter);
  }, [drawerSkills, categoryFilter]);

  const favsSorted = useMemo(() =>
    categoryFiltered
      .filter((s) => skillFavSet.has(s.id) || (s.pluginName != null && skillFavSet.has(s.pluginName)))
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [categoryFiltered, skillFavSet],
  );

  const othersSorted = useMemo(() =>
    categoryFiltered
      .filter((s) => !skillFavSet.has(s.id) && !(s.pluginName != null && skillFavSet.has(s.pluginName)))
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [categoryFiltered, skillFavSet],
  );

  // Which browse-mode section is LAST on screen: "Add skills" is the final card of that section's grid so it
  // fills the row's empty slot. When neither shows, the body needs an empty state (see the JSX).
  const showOthers = !favoritesOnly && othersSorted.length > 0;
  const showFavs = favsSorted.length > 0;
  const addSkillsIn: 'others' | 'favorites' | null = showOthers ? 'others' : showFavs ? 'favorites' : null;
  const openMarketplace = () => { onClose(); onOpenMarketplace(); };
  const makeOwn = () => { onClose(); askToMakeSkill(); };
  const addCards = <><MakeOwnCard onClick={makeOwn} /><AddSkillsCard onClick={openMarketplace} /></>;

  // Render a slash-command card in search results. Unclickable CC built-ins
  // show greyed-out with a "run in terminal view" style disabledReason.
  const renderCommandCard = (entry: CommandEntry) => {
    const clickable = entry.clickable;
    return (
      <Tooltip key={`cmd:${entry.name}`} text={(!clickable ? entry.disabledReason : undefined) ?? ''}>
        <button
          type="button"
          onClick={clickable ? () => onSelectCommand(entry) : undefined}
          disabled={!clickable}
          aria-current={highlightedId === `cmd:${entry.name}` || undefined}
          // Command cards share the grid with SkillCard, so keep the same surface (CARD_LEVEL_1) or the grid splits
          // into two card species.
          className={`${CARD_LEVEL_1} p-3 text-left flex flex-col focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${highlightedId === `cmd:${entry.name}` ? 'ring-2 ring-accent ' : ''}${
            clickable
              ? 'card-interactive cursor-pointer'
              : 'opacity-50 cursor-not-allowed'
          }`}
        >
          <span className="font-mono text-sm text-fg">{entry.name}</span>
          <span className="text-xs text-fg-muted mt-1 line-clamp-2">
            {entry.description || (clickable ? '' : entry.disabledReason)}
          </span>
        </button>
      </Tooltip>
    );
  };

  // Render a single skill card with favorite star + plugin-name badge.
  // The badge replaces the generic source tag (YC/Plugin/Prompt) with the
  // real marketplace displayName when the skill's pluginName resolves to a
  // registry entry; clicking the badge navigates to that plugin's detail
  // page in the marketplace. Skills whose plugin isn't in the registry
  // (user-authored, or bare skills outside any plugin) keep the source tag.
  const renderSkillCard = (skill: SkillEntry) => {
    const isFav = skillFavSet.has(skill.id) || (skill.pluginName != null && skillFavSet.has(skill.pluginName));
    const favId = skill.pluginName && skillFavSet.has(skill.pluginName) ? skill.pluginName : skill.id;

    const pluginId = skill.pluginName;
    const pluginName = pluginId ? pluginDisplayNames.get(pluginId) : undefined;
    const pluginBadge = pluginId && pluginName && onOpenMarketplaceDetail
      ? {
          name: pluginName,
          onClick: () => {
            onClose();
            onOpenMarketplaceDetail(pluginId);
          },
        }
      : undefined;

    return (
      <SkillCard
        key={skill.id}
        skill={skill}
        onClick={onSelect}
        favorite={{ filled: isFav, onToggle: () => { void setFavorite(favId, !isFav).catch((e) => announceFailed('change your favorites', e)); } }}
        pluginBadge={pluginBadge}
        unavailable={skillUnavailableReason(skill, provider)}
        highlighted={highlightedId === skill.id}
      />
    );
  };

  return (
    <>
          {/* Backdrop — L1 drawer scrim via layer-scrim class (theme-tinted). */}
      {/* visibility as well as opacity: this scrim is ALWAYS mounted, and on wallpaper themes .layer-scrim has a
          backdrop blur that Chromium can still paint at opacity 0. */}
      <div
        className={`layer-scrim ${open ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        data-layer={1}
        style={{
          zIndex: 40,
          visibility: open ? 'visible' : 'hidden',
          transition: 'opacity 300ms, visibility 300ms',
        }}
        onClick={onClose}
      />

      {/* Drawer — overflow-hidden clips the scrolling list to the rounded-t-xl
          corners.

          `command-drawer` is a STYLING HOOK, not decoration: globals.css uses it
          to cancel the backdrop-filter that theme-engine puts on every
          .layer-surface under [data-wallpaper]. Every tile below is a
          .layer-surface, so without it each one becomes its own live blur
          compositing layer inside this overflow-hidden, transform-animating
          box — and Windows Electron drops their paint (cards blink in and out).
          Removing this class silently reopens that bug; guarded by
          tests/drawer-card-glass.test.ts. */}
      <div
        ref={resize.drawerRef}
        // Closed, it is only slid off screen: inert keeps its buttons out of the Tab order.
        inert={!open}
        className={`command-drawer fixed bottom-0 left-0 right-0 z-50 flex flex-col bg-panel border-t border-edge-dim rounded-t-xl overflow-hidden transition-transform duration-300 ease-out`}
        // A set height, not a 45vh cap: it opens at 70%, the handle moves it, and the box keeps its height when
        // few skills are listed. Laid out at FULL height and slid down (useDrawerResize.ts).
        style={resize.style}
      >
        {open && !searchMode && <ScreenMark name="chat/skills" />}
        {open && searchMode && <ScreenMark name="chat/commands" />}
        {/* Grab handle — drag to resize, click (or Enter) for full height and back,
            drag far down to close. touch-none so a finger drag isn't read as a scroll. */}
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={resize.isMax ? 'Resize drawer — press Enter for the default height' : 'Resize drawer — press Enter for full height'}
          tabIndex={0}
          className="shrink-0 flex justify-center py-2 cursor-ns-resize touch-none select-none group focus:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-t-xl"
          {...resize.handleProps}
        >
          <div className="w-8 h-1 rounded-full bg-fg-faint group-hover:bg-fg-muted transition-colors" />
        </div>

        {/* Search bar — read-only mirror in search mode (InputBar drives the
             filter), interactive in browse mode (compass button).
             Deliberately NOT migrated to <InputGroup> (change 77): this is a
             mode-switching composite, not a field with a submit. In search mode
             the <input> is swapped for a read-only <span> mirror and the wrapper
             takes an onClick, neither of which InputGroup models; and the two
             trailing icon buttons are navigation (Library, Marketplace), not
             field actions. Left hand-rolled on purpose — revisit only with a
             deliberate design decision, not as a sweep. */}
        <div className="shrink-0 px-4 pb-3">
          <div
            className="flex items-center gap-2 bg-well rounded-lg px-3 py-2 border border-edge-dim"
            {...(searchMode ? { onClick: () => {/* no-op: keep focus in InputBar */} } : {})}
          >
            <svg className="w-4 h-4 text-fg-muted shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <circle cx="11" cy="11" r="7" />
              <path d="M21 21l-4.35-4.35" strokeLinecap="round" />
            </svg>
            {searchMode ? (
              /* Read-only mirror showing what the user typed after "/" */
              <span className="flex-1 text-sm text-fg-dim truncate select-none">
                {externalFilter ? `/${externalFilter}` : '/'}
              </span>
            ) : (
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search skills and commands..."
                className="flex-1 bg-transparent text-sm text-fg placeholder-fg-muted outline-none"
              />
            )}
            {/* Pencil — opens Your library (favorites/installed management).
                Falls back to the legacy Skill Manager when the redesign flag
                is off; onOpenLibrary is only supplied in that mode. */}
            <Tooltip text={onOpenLibrary ? "Your library — favorites & installed" : "Manage skills"}>
              <button
                onClick={() => { onClose(); (onOpenLibrary ?? onOpenManager)(); }}
                className="shrink-0 p-1 rounded-sm hover:bg-inset text-fg-muted hover:text-fg transition-colors"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </Tooltip>
            {/* Market stall — jump straight to the marketplace discovery
                view. Heroicons "building-storefront" outline. */}
            <Tooltip text="Open marketplace">
              <button
                onClick={() => { onClose(); onOpenMarketplace(); }}
                className="relative shrink-0 p-1 rounded-sm hover:bg-inset text-fg-muted hover:text-fg transition-colors"
              >
                <UpdateCount count={updates.length} />
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 21v-7.5a.75.75 0 0 1 .75-.75h3a.75.75 0 0 1 .75.75V21m-4.5 0H2.36m11.14 0H18m0 0h3.64m-1.39 0V9.349M3.75 21V9.349m0 0a3.001 3.001 0 0 0 3.75-.615A2.993 2.993 0 0 0 9.75 9.75c.896 0 1.7-.393 2.25-1.016a2.993 2.993 0 0 0 2.25 1.016c.896 0 1.7-.393 2.25-1.016a3.001 3.001 0 0 0 3.75.614m-16.5 0a3.004 3.004 0 0 1-.621-4.72l1.189-1.19A1.5 1.5 0 0 1 5.378 3h13.243a1.5 1.5 0 0 1 1.06.44l1.19 1.189a3 3 0 0 1-.621 4.72M6.75 18h3.75a.75.75 0 0 0 .75-.75V13.5a.75.75 0 0 0-.75-.75H6.75a.75.75 0 0 0-.75.75v3.75c0 .414.336.75.75.75Z" />
                </svg>
              </button>
            </Tooltip>
          </div>
        </div>

            {/* Scrollable content.
                 "Add skills +" is the last box of whatever list is showing, so the
                 marketplace is always one click away. When a search has zero matches
                 it stands alone; when NOTHING is listed in browse mode an <EmptyState>
                 with a "Browse the Marketplace" button takes its place (P-9 #3). */}
        {/* Padding lives on an inner wrapper so the scrolling element itself has
            no padding — the fade then meets the drawer's outer edges.
            The drawer's own overflow:hidden + rounded-t-xl clips the top corners. */}
        <div
          ref={scrollRef}
          className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1"
          // WHY: the drawer's bottom `hiddenPx` is below the screen (it slides rather than resizing), so the list is
          // padded by that much to end on screen, and its fade ends at the screen's edge. While a drag reveals more,
          // the fade's strip is dropped so the cards coming into view are not hidden under it until the finger lifts.
          style={{ paddingBottom: resize.hiddenPx, scrollPaddingBottom: resize.hiddenPx, ['--scroll-mask-under' as string]: `${resize.dragging ? 0 : resize.hiddenPx}px` }}
        >
          <div className="pb-4">
          {isSearching ? (
            // Search mode: flat filtered list of skills + commands, no chip row
            <div className="px-4 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
              {searchFiltered.map(renderSkillCard)}
              {commandSearchFiltered.map(renderCommandCard)}
              {addCards}
            </div>
          ) : (
            // Browse mode: sticky category chip row + two flat sections
            <>
              {/* Sticky filter chip row: category filters + favorites-only toggle. Every pill is the shared
                  <FilterChip>, as in the Marketplace; favorites-only sits after the last category and lights like any
                  applied filter (its ★ marks it). */}
              <div className="sticky top-0 z-10 bg-panel px-2 py-1.5 border-b border-edge-dim flex flex-wrap gap-1.5">
                {categoryChips.map((c) => (
                  <FilterChip
                    key={c}
                    active={categoryFilter === c}
                    onClick={() => setCategoryFilter((prev) => prev === c ? null : c)}
                  >
                    {c.charAt(0).toUpperCase() + c.slice(1)}
                  </FilterChip>
                ))}
                <FilterChip
                  active={favoritesOnly}
                  onClick={() => setFavoritesOnly((v) => !v)}
                  aria-label="Favorites only"
                >
                  ★ Favorites only
                </FilterChip>
              </div>

              {/* Skills from elsewhere (this project's) can be listed while the installed ones failed to load. */}
              {loadError && drawerSkills.length > 0 && (
                <ErrorState className="mx-2 mt-3" message={`Couldn't load your skills: ${loadError}`} onRetry={retryLoad} />
              )}

              {bareCommands.length > 0 && (
                <section className="px-2 pt-2">
                  <SectionLabel className="mb-1">Your commands</SectionLabel>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5">
                    {bareCommands.map(renderCommandCard)}
                  </div>
                </section>
              )}

              {/* Favorites section. Hosts "Add skills" only when it is the last
                  section on screen (favorites-only on, or nothing else installed). */}
              {showFavs && (
                <section className="px-2 pt-2">
                  {/* SectionLabel: the design guide's section heading.
                      No px-1 — SectionLabel owns its spacing (design lint
                      no-restyle) and the parent <section> already has px-2. */}
                  <SectionLabel className="mb-1">Favorites</SectionLabel>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5">
                    {favsSorted.map(renderSkillCard)}
                    {addSkillsIn === 'favorites' && addCards}
                  </div>
                </section>
              )}

              {/* All installed (non-favorites) — hidden when favoritesOnly toggle is on.
                  P-9 #3: "Add skills" is the last card IN this grid, so it takes the
                  spare slot at the end of the row rather than a row of its own. */}
              {showOthers && (
                <section className="px-2 pt-3">
                  <SectionLabel className="mb-1">All installed</SectionLabel>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5">
                    {othersSorted.map(renderSkillCard)}
                    {addCards}
                  </div>
                </section>
              )}

              {/* Nothing to list. Three reasons, told apart in plain words —
                  before P-9 #3 all three showed one dashed "Add skills" card
                  hugging the left edge, which read as a broken grid. */}
              {addSkillsIn === null && !(loadError && drawerSkills.length > 0) && (
                drawerSkills.length === 0 && loadError ? (
                  // Before the empty case: drawerSkills is [] on a failed load too, which must offer Retry, never
                  // "No skills installed yet." mx-2 mt-3 matches the skill sections' px-2 pt-3.
                  <ErrorState className="mx-2 mt-3" message={`Couldn't load your skills: ${loadError}`} onRetry={retryLoad} />
                ) : drawerSkills.length === 0 ? (
                  // Truly nothing installed: the standard empty state, with the same two ways out as the grid's tiles.
                  <EmptyState
                    className="px-4"
                    message="No skills installed yet."
                    action={{ label: 'Make your own', onClick: makeOwn }}
                    secondAction={{ label: 'Browse the Marketplace', onClick: openMarketplace }}
                  />
                ) : favoritesOnly ? (
                  // Favorites-only is on but nothing is starred (in this
                  // category, if one is picked). No action: the fix is a star
                  // on a card, and the toggle is right above.
                  <EmptyState
                    className="px-4"
                    message={categoryFilter ? 'No favorites in this category yet.' : 'No favorites yet.'}
                  />
                ) : (
                  // A category is picked and nothing installed matches it.
                  <EmptyState
                    className="px-4"
                    message={`No ${categoryFilter} skills installed yet.`}
                    action={{ label: 'Browse the Marketplace', onClick: openMarketplace }}
                  />
                )
              )}
            </>
          )}
          </div>
        </div>
      </div>
    </>
  );
}

// Persistent "Add skills +" and "Make your own" tiles — SkillCard's drawer dimensions, so they sit naturally at the
// end of the grid. Dashed border + accent color read as an action, not a skill.
function ActionCard({ title, hint, onClick }: { title: string; hint: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      // Keeps the dashed border (the "add something here" affordance) over CARD_LEVEL_1's solid outline.
      className={`${CARD_LEVEL_1} !border-dashed !border-edge card-interactive p-3 text-left hover:!border-accent transition-colors flex flex-col items-center justify-center text-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
    >
      <span className="text-lg font-medium leading-none">+</span>
      <span className="text-sm font-medium mt-1">{title}</span>
      <span className="text-2xs text-fg-muted mt-1">{hint}</span>
    </button>
  );
}
const AddSkillsCard = ({ onClick }: { onClick: () => void }) => <ActionCard title="Add skills" hint="Browse marketplace" onClick={onClick} />;
const MakeOwnCard = ({ onClick }: { onClick: () => void }) => <ActionCard title="Make your own" hint="With your assistant" onClick={onClick} />;

// Mounted under every session, so a switch must not rebuild every SkillCard of a closed drawer (memo-while-closed.ts).
export default memoWhileClosed(CommandDrawer);
