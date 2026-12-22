// Sticky filter bar. Wide: one row (type switch, two dropdowns, search). Narrow: the search
// pill, a type row, and a filter sheet. The Filters count excludes the query (already visible).

import React, { useState } from "react";
import { Scrim, OverlayPanel } from "../overlays/Overlay";
import { Button, SearchFilterPill, SectionLabel, SegmentedTabs, SegmentedTabLabel, PaletteIcon, Select } from "../ui";
import { CATALOG_ITEM_TYPES, CATALOG_TYPE_LABEL, catalogType, type CatalogItemType } from "../../../shared/catalog-types";
import { typeIcon } from "./type-icons";
import { useMarketplace } from "../../state/marketplace-context";
import { useEscClose } from "../../hooks/use-esc-close";
import { useNarrowViewport } from "../../hooks/use-narrow-viewport";

// "skill" is an actual skill; "plugin" is the bundle.
export type TypeChip = CatalogItemType | "theme";

const VIBES = ["school", "work", "creative", "health", "personal", "finance", "home"] as const;
type VibeChip = typeof VIBES[number];

/** Pick-one: everything, curated picks, newest, or most installed. */
type ViewChip = "all" | "picks" | "new" | "popular";

const VIBE_OPTIONS = [
  { value: "", label: "Any vibe" },
  ...VIBES.map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1) })),
];

const VIEW_OPTIONS: Array<{ value: ViewChip; label: string }> = [
  { value: "all", label: "Everything" },
  { value: "picks", label: "Featured picks" },
  { value: "new", label: "Newest first" },
  { value: "popular", label: "Most installed" },
];

export interface FilterState {
  type: TypeChip | null;
  vibe: VibeChip | null;
  view: ViewChip;
  query: string;
}

export function emptyFilter(): FilterState {
  return { type: null, vibe: null, view: "all", query: "" };
}

export function isActive(f: FilterState): boolean {
  return f.type !== null || f.vibe !== null || f.view !== "all" || f.query.trim().length > 0;
}

function activeFilterCount(f: FilterState): number {
  return (f.type !== null ? 1 : 0) + (f.vibe !== null ? 1 : 0) + (f.view !== "all" ? 1 : 0);
}

// One segment per kind, counting every row of that kind INCLUDING bundle members; "All" counts
// only what the grouped grid shows. Same pill as the Library's switcher.
// `pagesTab`: an extra "Pages" choice only the photo-only pages-sharing drawing passes; the real marketplace is unchanged.
export interface PagesTab { active: boolean; count: number; icon: React.ReactNode; onPick(): void }
function useTypeTabs(active: string, pagesTab?: PagesTab) {
  const mp = useMarketplace();
  const counts: Record<CatalogItemType, number> = { plugin: 0, skill: 0, specialist: 0, tool: 0, prompt: 0 };
  let grouped = 0;
  for (const s of mp.skillEntries) {
    counts[catalogType(s.catalog)] += 1;
    if (!s.catalog?.partOf) grouped += 1;
  }
  const themes = mp.themeEntries.length;
  return [
    { id: "all", label: <SegmentedTabLabel icon={null} text="All" count={grouped + themes} active={active === "all"} /> },
    ...CATALOG_ITEM_TYPES.map((t) => ({
      id: t,
      label: <SegmentedTabLabel icon={typeIcon(t)} text={CATALOG_TYPE_LABEL[t].many} count={counts[t]} active={active === t} />,
    })),
    ...(pagesTab ? [{ id: "page", label: <SegmentedTabLabel icon={pagesTab.icon} text="Pages" count={pagesTab.count} active={pagesTab.active} /> }] : []),
    { id: "theme", label: <SegmentedTabLabel icon={<PaletteIcon />} text="Themes" count={themes} active={active === "theme"} /> },
  ];
}

interface Props {
  value: FilterState;
  onChange(next: FilterState): void;
}

export default function MarketplaceFilterBar({ value, onChange, pagesTab }: Props & { pagesTab?: PagesTab }) {
  const compact = useNarrowViewport();
  const [sheetOpen, setSheetOpen] = useState(false);
  const shown = pagesTab?.active ? "page" : (value.type ?? "all");
  const typeTabs = useTypeTabs(shown, pagesTab);

  // "all" → null, so isActive() / activeFilterCount() see no type filter.
  const setTypeTab = (id: string) => {
    if (id === "page") { pagesTab?.onPick(); return; }
    onChange({ ...value, type: id === "all" ? null : (id as TypeChip) });
  };
  const setVibe = (v: string) => onChange({ ...value, vibe: (v || null) as VibeChip | null });
  const setView = (v: string) => onChange({ ...value, view: v as ViewChip });

  if (compact) {
    const count = activeFilterCount(value);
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
            setVibe={setVibe}
            setView={setView}
          />
        )}
      </>
    );
  }

  // One row, never wraps; the search shrinks first.
  return (
    <div className="layer-surface sticky top-0 z-20 flex flex-nowrap items-center gap-2 p-3">
      {/* Fixed-width boxes around the dropdowns: they draw full-width and would squeeze the switch. */}
      <div className="shrink-0">
        <SegmentedTabs
          variant="pill"
          tabs={typeTabs}
          value={shown}
          onChange={setTypeTab}
          aria-label="Type"
        />
      </div>
      <Divider />
      <div className="w-32 shrink-0"><Select size="sm" aria-label="Vibe" options={VIBE_OPTIONS} value={value.vibe ?? ""} onChange={setVibe} /></div>
      <div className="w-40 shrink-0"><Select size="sm" aria-label="Show" options={VIEW_OPTIONS} value={value.view} onChange={setView} /></div>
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
  );
}

// Changes apply live; "Apply" just closes.
function FilterSheet({
  value, onChange, onClose, setTypeTab, setVibe, setView,
}: {
  value: FilterState;
  onChange(next: FilterState): void;
  onClose(): void;
  setTypeTab(id: string): void;
  setVibe(v: string): void;
  setView(v: string): void;
}) {
  // The Esc stack closes the sheet before the screen.
  useEscClose(true, onClose);
  const typeTabs = useTypeTabs(value.type ?? "all");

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
                <Button key={t.id} type="button" size="sm" variant={(value.type ?? "all") === t.id ? "primary" : "secondary"}
                  aria-pressed={(value.type ?? "all") === t.id} onClick={() => setTypeTab(t.id)} className="!w-auto">
                  {t.label}
                </Button>
              ))}
            </div>
          </SheetGroup>
          <SheetGroup label="Vibe">
            <Select size="md" aria-label="Vibe" options={VIBE_OPTIONS} value={value.vibe ?? ""} onChange={setVibe} />
          </SheetGroup>
          <SheetGroup label="Show">
            <Select size="md" aria-label="Show" options={VIEW_OPTIONS} value={value.view} onChange={setView} />
          </SheetGroup>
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

function Divider() {
  return <span className="w-px h-5 bg-edge-dim mx-1 shrink-0" aria-hidden />;
}
