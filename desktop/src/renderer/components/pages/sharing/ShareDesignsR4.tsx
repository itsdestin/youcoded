// Pages sharing: DESIGN DRAWINGS, round 4 (2026-12-11): where shared pages appear in the marketplace, a plugin's page, and the
// "Notes for the assistant" line in Page settings. Workbench pictures only.
//
// WHY this file exists: the marketplace's browse view, a plugin that comes with a page, and turning a page's notes on again later were
// approved in words but never drawn, so they are not built. These are the options the owner will choose between.
// WHY they cannot reach the real app: nothing here is imported by a real screen. The host at the bottom is mounted only by the
// photo-only build (index.tsx), each drawing opens only by a screen name from the workbench list (dev/workbench/screens/pages.ts,
// "r4-" names), and it reaches a real screen only through a slot (share-drawing-tray.ts) that is always empty outside that build.
// WHY the real screens are underneath: the marketplace band, filter bar, cards, rail and grid, the plugin's detail page, the Pages list
// and Page settings are all the app's own, so a picture shows the change in place. Sample words only; nothing calls a backend.
import React, { useEffect, useState } from 'react';
import { Button, CARD_LEVEL_1, Callout, SectionLabel, SettingRow, Toggle } from '../../ui';
import MarketplaceCard from '../../marketplace/MarketplaceCard';
import MarketplaceFilterBar, { emptyFilter, type PagesTab } from '../../marketplace/MarketplaceFilterBar';
import MarketplaceGrid from '../../marketplace/MarketplaceGrid';
import MarketplaceRail from '../../marketplace/MarketplaceRail';
import MarketplaceAuthChip from '../../marketplace/MarketplaceAuthChip';
import { useMarketplace } from '../../../state/marketplace-context';
import { PagesIcon } from '../page-icons';
import { LibraryIcon } from '../../screen-icons';
import { useScreenOpen, ScreenMark } from '../../../shoot-mode';
import { AddConfirm } from './ShareDesignsR2';
import { setDrawnSlot } from './share-drawing-tray';
import type { SkillEntry } from '../../../../shared/types';
import type { PageConnection } from '../../../../shared/pages-types';

// ── Sample pages other people made ───────────────────────────────────────────────────────────────────────────
const SAMPLE_PAGES = [
  { id: 'r4-money', name: 'Money', description: 'Track your bills, accounts and due dates in one place.', author: 'Sam Rivera' },
  { id: 'r4-meals', name: 'Meal planner', description: 'Plan the week’s meals and build the shopping list.', author: 'Jordan Lee' },
  { id: 'r4-habits', name: 'Habit tracker', description: 'Tick off what you did today and watch your streaks grow.', author: 'Priya Shah' },
  { id: 'r4-reading', name: 'Reading list', description: 'Books to read, books finished and what you thought.', author: 'Maya Chen' },
  { id: 'r4-trip', name: 'Trip budget', description: 'Split trip costs between friends and see who owes what.', author: 'Luis Ortega' },
  { id: 'r4-workout', name: 'Workout log', description: 'Log each session and see the week at a glance.', author: 'Dana Ward' },
];

/** A shared page drawn with the marketplace's OWN card (the way an integration is: a stand-in entry). WHY no install corner: pressing the
 *  card opens the approved listing page, which has the Install button. `chip` is the type word of design B and C. */
function PageCard({ p, chip, onOpen }: { p: (typeof SAMPLE_PAGES)[number]; chip?: boolean; onOpen: () => void }) {
  const entry = { id: p.id, displayName: p.name, description: p.description, author: p.author, category: 'pages', prompt: '', source: 'marketplace', type: 'page', visibility: 'published' } as unknown as SkillEntry;
  return <MarketplaceCard item={{ kind: 'skill', entry }} onOpen={onOpen} suppressCorner statusBadge={chip ? { text: 'Page', tone: 'neutral' } : undefined} />;
}

const noop = () => {};
const PAGES_TAB = (active: boolean): PagesTab => ({ active, count: SAMPLE_PAGES.length, icon: <PagesIcon className="w-4 h-4" />, onPick: noop });

/** The top line of the real marketplace screen (sign-in chip at the left, Your library at the right), so a picture reads as the screen. */
function ToolsRow() {
  return (
    <div className="flex items-center justify-between gap-2 px-3 sm:px-4 pt-3">
      <MarketplaceAuthChip />
      <Button variant="secondary" size="lg" aria-label="Open your library" title="Your library">
        <span className="hidden sm:inline">Your library</span>
        <span className="sm:hidden inline-flex p-0.5" aria-hidden><LibraryIcon /></span>
      </Button>
    </div>
  );
}

/** The body of the marketplace screen. WHY it does not scroll: a drawing is a still picture, and a scroller would need the app's scroll fade. */
function Body({ screen, children }: { screen: string; children: React.ReactNode }) {
  return (
    <div className="relative flex-1 min-h-0 overflow-hidden flex flex-col">
      <ScreenMark name={screen} />
      <ToolsRow />
      {children}
    </div>
  );
}

/** Real catalog cards for the "everything" grid (bundles and single items, as the real "Explore everything" shows). */
function useRealCards(n: number): SkillEntry[] {
  const mp = useMarketplace();
  return mp.skillEntries.filter((s) => !s.catalog?.partOf).slice(0, n);
}
const RealCard = ({ s }: { s: SkillEntry }) => <MarketplaceCard item={{ kind: 'skill', entry: s }} onOpen={noop} />;

// ── A. The marketplace gets a "Pages" choice in its type switch ──────────────────────────────────────────────
function BrowseA({ screen }: { screen: string }) {
  return (
    <Body screen={screen}>
      <div className="px-3 sm:px-4 mt-2"><MarketplaceFilterBar value={emptyFilter()} onChange={noop} pagesTab={PAGES_TAB(true)} /></div>
      <div className="px-3 sm:px-4 mt-2 pb-12">
        <h3 className="text-sm text-fg-dim px-1 mb-2">{SAMPLE_PAGES.length} results</h3>
        <MarketplaceGrid dense>{SAMPLE_PAGES.map((p) => <PageCard key={p.id} p={p} onOpen={noop} />)}</MarketplaceGrid>
      </div>
    </Body>
  );
}

// ── B. Pages are mixed into the main grid, each with a "Page" label ─────────────────────────────────────────
function BrowseB({ screen }: { screen: string }) {
  const real = useRealCards(8);
  // WHY interleaved: a page every third card shows what "mixed in" looks like without hiding the plugins.
  const mixed: React.ReactNode[] = [];
  let pi = 0;
  real.forEach((s, i) => {
    mixed.push(<RealCard key={s.id} s={s} />);
    if (i % 2 === 1 && pi < SAMPLE_PAGES.length) { const p = SAMPLE_PAGES[pi++]; mixed.push(<PageCard key={p.id} p={p} chip onOpen={noop} />); }
  });
  return (
    <Body screen={screen}>
      <div className="px-3 sm:px-4 mt-2"><MarketplaceFilterBar value={emptyFilter()} onChange={noop} /></div>
      <div className="px-3 sm:px-4 mt-2 flex flex-col gap-2 pb-12">
        <h3 className="text-base font-medium text-fg px-1">Explore everything</h3>
        <MarketplaceGrid dense>{mixed}</MarketplaceGrid>
      </div>
    </Body>
  );
}

// ── C. A row of pages at the top, plus the Pages choice in the type switch ──────────────────────────────────
function BrowseC({ screen }: { screen: string }) {
  const real = useRealCards(6);
  return (
    <Body screen={screen}>
      <div className="px-3 sm:px-4 mt-2"><MarketplaceFilterBar value={emptyFilter()} onChange={noop} pagesTab={PAGES_TAB(false)} /></div>
      <div className="px-3 sm:px-4 mt-2 flex flex-col gap-2 pb-12">
        <MarketplaceRail title="Pages" description="Made by other people. Add one to your Pages." onSeeAll={noop}>
          {SAMPLE_PAGES.map((p) => <PageCard key={p.id} p={p} onOpen={noop} />)}
        </MarketplaceRail>
        <section className="flex flex-col gap-2">
          <h3 className="text-base font-medium text-fg px-1">Explore everything</h3>
          <MarketplaceGrid dense>{real.map((s) => <RealCard key={s.id} s={s} />)}</MarketplaceGrid>
        </section>
      </div>
    </Body>
  );
}

// ── A plugin that comes with a page ──────────────────────────────────────────────────────────────────────────
const PLUGIN_PAGE = 'Meeting tracker';
const PLUGIN_NAME = 'Civic Report';
const Tile = () => (
  <span className="inline-flex w-9 h-9 rounded-md bg-inset border border-edge-dim items-center justify-center text-fg-2"><PagesIcon className="w-5 h-5" /></span>
);

/** Plugin option A: a card on the plugin's own detail page ("Includes a page"), with the page's name and Add. */
function PluginPageCard({ screen }: { screen: string }) {
  return (
    <>
      <ScreenMark name={screen} />
      <SettingRow variant="item" icon={<Tile />} title={PLUGIN_PAGE} description="Comes with this plugin. Not added unless you press Add."
        control={<Button size="sm">Add</Button>} />
    </>
  );
}

/** Plugin option B: the update banner's own one-line notice, on the Pages list, once the plugin is installed. */
function PluginNotice({ screen }: { screen: string }) {
  return (
    <div data-plugin-page-notice>
      <ScreenMark name={screen} />
      <Callout tone="info" compact
        actions={<><Button variant="secondary" size="sm">Later</Button><Button size="sm">Add</Button></>}>
        {PLUGIN_NAME} came with a page: {PLUGIN_PAGE}.
      </Callout>
    </div>
  );
}

const CONNECTS: PageConnection[] = [{ id: 'yc', kind: 'youcoded' }];
/** What Add leads to from either: the approved "Add <name>" card (Not reviewed, Connects to, Runs programs), plus where the page came from. */
function PluginAdd({ screen, onClose }: { screen: string; onClose: () => void }) {
  return (
    <AddConfirm name={PLUGIN_PAGE} connects={CONNECTS} programs={['tracker.mjs']} onClose={onClose} onAdd={onClose} screen={screen}
      extra={(
        <section className="flex flex-col gap-2">
          <SectionLabel>Comes from</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3`}>
            <SettingRow variant="item" title={PLUGIN_NAME} description="A plugin you installed. If you remove the plugin, this page stays." />
          </div>
        </section>
      )} />
  );
}

// ── Notes for the assistant, in Page settings (approved in words: S-instructions, 8 Dec) ────────────────────
/** The line Page settings gains: what the notes say about use now, a Read button and the switch. On = the assistant may use them. */
function NotesSettingsLine({ screen }: { screen: string }) {
  const [on, setOn] = useState(true);
  return (
    <section className="flex flex-col gap-2">
      <ScreenMark name={screen} />
      <SectionLabel>Notes for the assistant</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3`}>
        <SettingRow variant="item" title="Use the page’s notes" description={on ? 'Allowed. The assistant reads them in this page’s chat.' : 'Not used. The assistant does not read them.'}
          control={<div className="flex flex-row-reverse items-center gap-2"><Toggle checked={on} onChange={setOn} aria-label="Use the page’s notes" /><Button variant="secondary" size="sm">Read</Button></div>} />
      </div>
    </section>
  );
}

// ── The host: opens a drawing by screen name, in the photo-only build only (index.tsx) ──────────────────────
type View = { slot: string; node: React.ReactNode } | { popup: 'plugin-add'; name: string };
export default function ShareDesignsR4() {
  const [shown, setShown] = useState<View | null>(null);
  // WHY one literal line per name: the screen-list test finds registrations by reading these strings.
  useScreenOpen('marketplace/r4-browse-a', () => setShown({ slot: 'marketplace', node: <BrowseA screen="marketplace/r4-browse-a" /> }));
  useScreenOpen('marketplace/r4-browse-a-phone', () => setShown({ slot: 'marketplace', node: <BrowseA screen="marketplace/r4-browse-a-phone" /> }));
  useScreenOpen('marketplace/r4-browse-b', () => setShown({ slot: 'marketplace', node: <BrowseB screen="marketplace/r4-browse-b" /> }));
  useScreenOpen('marketplace/r4-browse-b-phone', () => setShown({ slot: 'marketplace', node: <BrowseB screen="marketplace/r4-browse-b-phone" /> }));
  useScreenOpen('marketplace/r4-browse-c', () => setShown({ slot: 'marketplace', node: <BrowseC screen="marketplace/r4-browse-c" /> }));
  useScreenOpen('marketplace/r4-browse-c-phone', () => setShown({ slot: 'marketplace', node: <BrowseC screen="marketplace/r4-browse-c-phone" /> }));
  useScreenOpen('marketplace/detail/r4-plugin-a', () => setShown({ slot: 'plugin-page', node: <PluginPageCard screen="marketplace/detail/r4-plugin-a" /> }));
  useScreenOpen('marketplace/detail/r4-plugin-a-phone', () => setShown({ slot: 'plugin-page', node: <PluginPageCard screen="marketplace/detail/r4-plugin-a-phone" /> }));
  useScreenOpen('pages/library/r4-plugin-b', () => setShown({ slot: 'pages-top', node: <PluginNotice screen="pages/library/r4-plugin-b" /> }));
  useScreenOpen('pages/library/r4-plugin-b-phone', () => setShown({ slot: 'pages-top', node: <PluginNotice screen="pages/library/r4-plugin-b-phone" /> }));
  useScreenOpen('pages/library/r4-plugin-add', () => setShown({ popup: 'plugin-add', name: 'pages/library/r4-plugin-add' }));
  useScreenOpen('pages/library/r4-plugin-add-phone', () => setShown({ popup: 'plugin-add', name: 'pages/library/r4-plugin-add-phone' }));
  useScreenOpen('pages/library/settings/r4-notes-line', () => setShown({ slot: 'page-settings', node: <NotesSettingsLine screen="pages/library/settings/r4-notes-line" /> }));
  useScreenOpen('pages/library/settings/r4-notes-line-phone', () => setShown({ slot: 'page-settings', node: <NotesSettingsLine screen="pages/library/settings/r4-notes-line-phone" /> }));
  const slot = shown && 'slot' in shown ? shown.slot : null;
  const node = shown && 'slot' in shown ? shown.node : null;
  useEffect(() => {
    if (!slot) return undefined;
    setDrawnSlot(slot, node);
    return () => setDrawnSlot(slot, null);
  }, [slot, node]);
  // WHY no Escape handler of its own: the Add card is a Dialog, which closes itself on Escape through the app's own close stack (what shoot's
  // Escape check measures); the other drawings fill slots of real screens, which handle Escape themselves.
  // WHY the 'app' slot: the popup must sit inside the app's close-key stack (App.tsx), so Escape closes exactly it.
  const popupName = shown && 'popup' in shown ? shown.name : null;
  useEffect(() => {
    if (!popupName) return undefined;
    setDrawnSlot('app', <PluginAdd screen={popupName} onClose={() => setShown(null)} />);
    return () => setDrawnSlot('app', null);
  }, [popupName]);
  return null;
}
