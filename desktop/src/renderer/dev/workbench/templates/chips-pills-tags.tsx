/**
 * @name Chips, pills and tags in a row
 * @kind surface template
 * @job Small labels lined up: filters beside a search box, a status with its dot, facts, and tags.
 * @picture template/chips-pills-tags
 * @instead Filters shorter than the search box, two sizes of chip in one row, or colored words
 * @surfaces marketplace/detail, chat/tags, projects/switcher
 * @dont dont/chips-pills-tags
 * @question Is this a component or a surface template?
 * @question Status pills, facts and tags are three heights today. One height for all? (question/heights-today, question/heights-same)
 * @question Status beside the name, or at the far right? (question/status-beside-name, question/status-far-right)
 */
import { useState } from 'react';
import { Chip, FilterChip, Pill, SearchFilterPill } from '../../../components/ui';
import type { PillTone } from '../../../components/ui/Pill';
import { ChipRow } from '../../../components/marketplace/FactChips';
import { TagChip } from '../../../components/tags/TagChip';
import type { TagRecord } from '../../../../shared/tags';

export interface Project { name: string; status: string; tone: PillTone; facts: string[]; tags: Pick<TagRecord, 'label' | 'color'>[] }

/** `items-stretch` makes the filters as tall as the search box. */
export function SearchableProjects({ projects, filters, startWith, onOpen }: { projects: Project[]; filters: string[]; startWith?: string; onOpen: (name: string) => void }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(startWith);
  const shown = projects.filter((p) => p.name.toLowerCase().includes(query.trim().toLowerCase()) && (!filter || p.tags.some((t) => t.label === filter)));
  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-stretch gap-2">
        <SearchFilterPill value={query} onChange={setQuery} placeholder="Search projects…" inputAriaLabel="Search projects" className="sm:flex-1" />
        <div className="flex items-stretch gap-2" data-parts-agree="filters">
          {filters.map((f) => <FilterChip key={f} active={f === filter} onClick={() => setFilter(f === filter ? undefined : f)}>{f}</FilterChip>)}
        </div>
      </div>
      <div className="grid sm:grid-cols-2 gap-3">
        {shown.map((p) => <ProjectCard key={p.name} project={p} onOpen={() => onOpen(p.name)} />)}
      </div>
    </div>
  );
}

export function ProjectCard({ project, onOpen }: { project: Project; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="layer-surface card-raised card-interactive w-full min-w-0 p-4 flex flex-col gap-2 text-left">
      <div className="w-full flex items-center gap-2 min-w-0" data-centres-agree="name and status">
        <span className="text-base font-medium text-fg truncate">{project.name}</span>
        <Pill tone={project.tone} dot>{project.status}</Pill>
      </div>
      <div className="w-full flex min-w-0"><ChipRow>{project.facts.map((f) => <Chip key={f}>{f}</Chip>)}</ChipRow></div>
      <div className="w-full flex flex-wrap items-center gap-1.5" data-parts-agree="tags">{project.tags.map((t) => <TagChip key={t.label} tag={t} />)}</div>
    </button>
  );
}
