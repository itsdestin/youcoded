// Sticky filter bar. Wide: type switch, dropdowns and search. Narrow: the search
// pill, a type row, and a filter sheet. The Filters count excludes the query (already visible).

import React, { useState } from "react";
import { Scrim, OverlayPanel } from "../overlays/Overlay";
import { Button, SearchFilterPill, SectionLabel, SegmentedTabs, SegmentedTabLabel, PaletteIcon, Select } from "../ui";
import { CATALOG_ITEM_TYPES, CATALOG_TYPE_LABEL, catalogType, type CatalogItemType } from "../../../shared/catalog-types";
import { typeIcon } from "./type-icons";
import { useMarketplace } from "../../state/marketplace-context";
import { AREAS, JOBS, type Area, type Job, type SortKey } from "../../../shared/marketplace-finding";
import { useEscClose } from "../../hooks/use-esc-close";
import { useScreenOpen, ScreenMark } from "../../shoot-mode";
import { useNarrowViewport } from "../../hooks/use-narrow-viewport";

// "skill" is an actual skill; "plugin" is the bundle.
export type TypeChip = CatalogItemType | "theme";

// Browsing opens on everyday things, with coding one choice away.
type Audience = "everyday" | "coding" | "all";
type ViewChip = "all" | "picks";

const AUDIENCE_OPTIONS = [
  { value: "everyday", label: "Everyday" },
  { value: "coding", label: "Coding" },
  { value: "all", label: "Everyday and coding" },
];
const JOB_OPTIONS = [{ value: "", label: "Does anything" }, ...JOBS.map((v) => ({ value: v, label: v }))];
const AREA_OPTIONS = [{ value: "", label: "For anyone" }, ...AREAS.map((v) => ({ value: v, label: v }))];
const SORT_OPTIONS: Array<{ value: SortKey | "picks"; label: string }> = [
  { value: "recommended", label: "Recommended" },
  { value: "installs", label: "Most installed" },
  { value: "rating", label: "Best rated" },
  { value: "newest", label: "Newest" },
  { value: "picks", label: "Featured picks" },
];

export interface FilterState {
  type: TypeChip | null;
  audience: Audience;
  job: Job | null;
  area: Area | null;
  view: ViewChip;
  sort: SortKey;
  query: string;
}

export function emptyFilter(): FilterState {
  return { type: null, audience: "everyday", job: null, area: null, view: "all", sort: "recommended", query: "" };
}

export function isActive(f: FilterState): boolean {
  return activeFilterCount(f) > 0 || f.query.trim().length > 0;
}

function activeFilterCount(f: FilterState): number {
  return [f.type !== null, f.audience !== "everyday", f.job !== null, f.area !== null, f.view !== "all", f.sort !== "recommended"].filter(Boolean).length;
}

// One segment per kind, counting every row of that kind INCLUDING bundle members; "All" counts
// only what the grouped grid shows. Same pill as the Library's switcher.
// `pagesTab`: the "Pages" choice, where Pages are offered. `count: null` = not known, so no number is shown.
export interface PagesTab { active: boolean; count: number | null; icon: React.ReactNode; onPick(): void; onLeave?(): void }
function useTypeTabs(active: string, pagesTab?: PagesTab, countsUnknown?: boolean) {
  const mp = useMarketplace();
  const counts: Record<CatalogItemType, number> = { plugin: 0, skill: 0, specialist: 0, tool: 0, prompt: 0 };
  let grouped = 0;
  for (const s of mp.skillEntries) {
    counts[catalogType(s.catalog)] += 1;
    if (!s.catalog?.partOf) grouped += 1;
  }
  const themes = mp.themeEntries.length;
  const shown = (n: number) => (countsUnknown ? null : n);
  return [
    { id: "all", label: <SegmentedTabLabel icon={null} text="All" count={shown(grouped + themes)} active={active === "all"} /> },
    ...CATALOG_ITEM_TYPES.map((t) => ({
      id: t,
      label: <SegmentedTabLabel icon={typeIcon(t)} text={CATALOG_TYPE_LABEL[t].many} count={shown(counts[t])} active={active === t} />,
    })),
    ...(pagesTab ? [{ id: "page", label: <SegmentedTabLabel icon={pagesTab.icon} text="Pages" count={pagesTab.count} active={pagesTab.active} /> }] : []),
    { id: "theme", label: <SegmentedTabLabel icon={<PaletteIcon />} text="Themes" count={shown(themes)} active={active === "theme"} /> },
  ];
}

interface Props {
  value: FilterState;
  onChange(next: FilterState): void;
}

/** `countsUnknown`: the catalog has not been read, so no kind shows a number. */
export default function MarketplaceFilterBar({ value, onChange, pagesTab, countsUnknown }: Props & { pagesTab?: PagesTab; countsUnknown?: boolean }) {
  const compact = useNarrowViewport();
  const [sheetOpen, setSheetOpen] = useState(false);
  const shown = pagesTab?.active ? "page" : (value.type ?? "all");
  // WHY (screen coverage): photo-only build, `shoot` opens the phone filter sheet by name — what the Filters button does.
  useScreenOpen('marketplace/skills/filters', () => setSheetOpen(true));
  const typeTabs = useTypeTabs(shown, pagesTab, countsUnknown);

  // "all" → null, so isActive() / activeFilterCount() see no type filter.
  const setTypeTab = (id: string) => {
    if (id === "page") { pagesTab?.onPick(); return; }
    pagesTab?.onLeave?.();
    onChange({ ...value, type: id === "all" ? null : (id as TypeChip) });
  };
  const selects = pagesTab?.active ? [] : filterSelects(value, onChange);

  if (compact) {
    // Filters that do not apply to pages are not counted there.
    const count = pagesTab?.active ? 0 : activeFilterCount(value);
    return (
      <>
        <div className="layer-surface sticky top-0 z-20 p-2">
          <SearchFilterPill
            value={value.query}
            onChange={(q) => onChange({ ...value, query: q })}
            placeholder="Search…"
            inputAriaLabel="Search the marketplace"
            activeFilters={count}
            filterOpen={sheetOpen}
            onToggleFilter={() => setSheetOpen(true)}
            filterLabel="Filters"
          />
          {/* On a phone the kinds are one swipe away under the search, with the picked one scrolled into view. */}
          <div className="scroll-mask scroll-mask--chips w-full overflow-x-auto mt-2 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <TypeRow tabs={typeTabs} value={shown} onChange={setTypeTab} />
          </div>
        </div>
        {sheetOpen && (
          <FilterSheet
            value={value}
            onChange={onChange}
            onClose={() => setSheetOpen(false)}
            setTypeTab={setTypeTab}
            pagesTab={pagesTab}
            countsUnknown={countsUnknown}
          />
        )}
      </>
    );
  }

  // One row where it fits; otherwise the kinds on top and the dropdowns with the search under them.
  return (
    <div className="layer-surface sticky top-0 z-20 flex flex-wrap items-center gap-2 p-3">
      {/* Fixed-width boxes around the dropdowns: they draw full-width and would squeeze the switch. */}
      {/* WHY it scrolls: with Pages added the kinds are wider than a small window, and Themes was cut off. The
          scrollbar stays visible here, or a mouse with no sideways wheel could not reach it. overflow-y-auto is what
          keeps it: globals.css hides the bar on every box that only scrolls sideways. */}
      <div className="scroll-mask scroll-mask--chips min-w-0 max-w-full overflow-x-auto overflow-y-auto pb-1">
        <TypeRow tabs={typeTabs} value={shown} onChange={setTypeTab} />
      </div>
      {/* WHY one group: with four dropdowns the row no longer fits most windows, and a lone "Recommended" plus the
          search box fell onto a second line. They now move down together. */}
      <div className="flex grow flex-wrap items-center gap-2 min-w-0">
        {selects.map((sel) => (
          <div key={sel.label} className="w-36 shrink-0"><Select size="sm" aria-label={sel.label} options={sel.options} value={sel.value} onChange={sel.set} /></div>
        ))}
        <div className="ml-auto min-w-[9rem] w-56 shrink">
          <SearchFilterPill
            value={value.query}
            onChange={(q) => onChange({ ...value, query: q })}
            placeholder="Search…"
            inputAriaLabel="Search the marketplace"
            className="w-full"
          />
        </div>
      </div>
    </div>
  );
}

// The four dropdowns, shared by the wide row and the phone sheet.
function filterSelects(value: FilterState, onChange: (next: FilterState) => void) {
  return [
    { label: "Everyday or coding", options: AUDIENCE_OPTIONS, value: value.audience as string, set: (v: string) => onChange({ ...value, audience: v as Audience }) },
    { label: "What it does", options: JOB_OPTIONS, value: value.job ?? "", set: (v: string) => onChange({ ...value, job: (v || null) as Job | null }) },
    { label: "Who it's for", options: AREA_OPTIONS, value: value.area ?? "", set: (v: string) => onChange({ ...value, area: (v || null) as Area | null }) },
    {
      label: "Sort", options: SORT_OPTIONS, value: value.view === "picks" ? "picks" : value.sort,
      set: (v: string) => onChange(v === "picks" ? { ...value, view: "picks", sort: "recommended" } : { ...value, view: "all", sort: v as SortKey }),
    },
  ];
}

// Changes apply live; "Apply" just closes.
function FilterSheet({
  value, onChange, onClose, setTypeTab, pagesTab, countsUnknown,
}: {
  pagesTab?: PagesTab;
  countsUnknown?: boolean;
  value: FilterState;
  onChange(next: FilterState): void;
  onClose(): void;
  setTypeTab(id: string): void;
}) {
  // The Esc stack closes the sheet before the screen.
  useEscClose(true, onClose);
  const shown = pagesTab?.active ? "page" : (value.type ?? "all");
  const typeTabs = useTypeTabs(shown, pagesTab, countsUnknown);

  const clearAll = () => {
    // Keeps the query, resets the rest.
    onChange({ ...emptyFilter(), query: value.query });
  };

  return (
    <>
      <Scrim layer={2} onClick={onClose} />
      <OverlayPanel
        layer={2}
        role="dialog"
        aria-modal
        aria-labelledby="marketplace-filter-sheet-title"
        // No overflow on the panel: .layer-surface's unlayered `overflow: hidden` beats it. The groups
        // scroll themselves.
        className="fixed inset-x-2 max-h-[80vh] rounded-2xl flex flex-col"
        style={{ bottom: 'max(0.5rem, env(safe-area-inset-bottom))' }}
      >
        {/* WHY: lets `shoot` prove the sheet is showing; hidden, photo build only. */}
        <ScreenMark name="marketplace/skills/filters" />
        <header className="sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-edge-dim bg-panel">
          <h2 id="marketplace-filter-sheet-title" className="text-base font-semibold text-fg">Filters</h2>
          <button
            type="button"
            onClick={clearAll}
            className="text-sm text-fg-2 hover:text-fg"
          >
            Clear all
          </button>
        </header>
        <div className="scroll-mask flex-1 min-h-0 overflow-y-auto flex flex-col gap-4 p-4">
          <SheetGroup label="Type">
            {/* Wrapped buttons: a sideways row hid Themes off-screen on a phone. */}
            <div role="group" aria-label="Type" className="flex flex-wrap gap-2 !w-full">
              {typeTabs.map((t) => (
                <Button key={t.id} type="button" size="sm" variant={shown === t.id ? "primary" : "secondary"}
                  aria-pressed={shown === t.id} onClick={() => setTypeTab(t.id)} className="!w-auto">
                  {t.label}
                </Button>
              ))}
            </div>
          </SheetGroup>
          {(pagesTab?.active ? [] : filterSelects(value, onChange)).map((sel) => (
            <SheetGroup key={sel.label} label={sel.label}>
              <Select size="md" aria-label={sel.label} options={sel.options} value={sel.value} onChange={sel.set} />
            </SheetGroup>
          ))}
        </div>
        <footer className="sticky bottom-0 z-10 px-4 py-3 border-t border-edge-dim bg-panel">
          <Button
            size="lg"
            type="button"
            onClick={onClose}
            className="w-full"
          >
            Apply
          </Button>
        </footer>
      </OverlayPanel>
    </>
  );
}

function SheetGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <SectionLabel>{label}</SectionLabel>
      <div className="flex flex-wrap gap-2 [&>*]:w-full [&>*]:min-w-0">{children}</div>
    </div>
  );
}

// Brings the picked segment into view.
function TypeRow({ tabs, value, onChange }: { tabs: ReturnType<typeof useTypeTabs>; value: string; onChange(id: string): void }) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    // No-op where scrollIntoView is missing (tests).
    const el = ref.current?.querySelector<HTMLElement>('[aria-selected="true"],[aria-pressed="true"]');
    el?.scrollIntoView?.({ inline: "center", block: "nearest" });
  }, [value]);
  return (
    <div ref={ref} className="w-max min-w-full">
      <SegmentedTabs variant="pill" tabs={tabs} value={value} onChange={onChange} aria-label="Type" />
    </div>
  );
}
