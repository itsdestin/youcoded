/**
 * @name Chips, pills and tags in a row
 * @kind surface template
 * @job Small labels lined up: filters beside a search box, a status with its dot, facts, and tags.
 * @picture template/chips-pills-tags
 * @instead Filters shorter than the search box, two sizes of chip in one row, or coloured words
 * @surfaces marketplace/detail, chat/tags, projects/switcher
 * @dont dont/chips-pills-tags
 */
import { useState } from 'react';
import { Chip, FilterChip, Pill, SearchFilterPill } from '../../../components/ui';
import type { PillTone } from '../../../components/ui/Pill';
import { ChipRow } from '../../../components/marketplace/FactChips';
import { TagChip } from '../../../components/tags/TagChip';
import type { TagRecord } from '../../../../shared/tags';

const FILTERS = ['Work', 'School', 'Home'];

/** `items-stretch` makes the filters as tall as the search box. */
export function SearchWithFilters() {
  const [query, setQuery] = useState('');
  const [on, setOn] = useState<string[]>(['Work']);
  const toggle = (f: string) => setOn(on.includes(f) ? on.filter((x) => x !== f) : [...on, f]);
  return (
    <div className="flex flex-col sm:flex-row sm:items-stretch gap-2">
      <SearchFilterPill value={query} onChange={setQuery} placeholder="Search projects…" inputAriaLabel="Search projects" className="sm:flex-1" />
      <div className="flex items-stretch gap-2" data-parts-agree="filters">
        {FILTERS.map((f) => <FilterChip key={f} active={on.includes(f)} onClick={() => toggle(f)}>{f}</FilterChip>)}
      </div>
    </div>
  );
}

export function ProjectCard({ name, status, tone, facts, tags, onOpen }: {
  name: string; status: string; tone: PillTone; facts: string[]; tags: Pick<TagRecord, 'label' | 'color'>[]; onOpen: () => void;
}) {
  return (
    <button type="button" onClick={onOpen} className="layer-surface card-raised card-interactive w-full p-4 flex flex-col gap-2 text-left">
      <div className="flex items-center gap-2 min-w-0" data-centres-agree="name and status">
        <span className="text-base font-medium text-fg truncate">{name}</span>
        <Pill tone={tone} dot>{status}</Pill>
      </div>
      <div className="w-full flex min-w-0"><ChipRow>{facts.map((f) => <Chip key={f}>{f}</Chip>)}</ChipRow></div>
      <div className="flex items-center gap-1.5" data-parts-agree="tags">{tags.map((t) => <TagChip key={t.label} tag={t} />)}</div>
    </button>
  );
}
