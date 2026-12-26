// Four ways to show a project card's facts and tags with fewer kinds of label. The status is always at the top right.
import type { ReactNode } from 'react';
import { Pill } from '../../../components/ui';
import { ChipRow } from '../../../components/marketplace/FactChips';
import { mix, TagChip, TagIconStack, TagWord } from '../../../components/tags/TagChip';
import type { Project } from '../templates/chips-pills-tags';

export type LabelLook = 'gray-facts' | 'one-style' | 'status-only' | 'two-lines';

/** "9 files" with its number a shade stronger. */
function Facts({ facts }: { facts: string[] }) {
  return (
    <span className="flex-1 min-w-0 truncate text-xs text-fg-muted">
      {facts.map((f, i) => {
        const [, n, word] = f.match(/^(\d+)(.*)$/) ?? [];
        return <span key={f} className={i ? 'ml-3' : ''}>{n ? <><b className="font-semibold text-fg-2">{n}</b>{word}</> : f}</span>;
      })}
    </span>
  );
}

const tagWord = (t: Project['tags'][number]) => <TagWord label={t.label} size={12} iconStyle={{ color: mix(t.color) }} />;

function LabelCard({ project: p, look }: { project: Project; look: LabelLook }) {
  const rows: Record<LabelLook, ReactNode> = {
    'gray-facts': <>
      <div className="w-full flex"><Facts facts={p.facts} /></div>
      <div className="flex items-center gap-1.5">{p.tags.map((t) => <TagChip key={t.label} tag={t} />)}</div>
    </>,
    'one-style': (
      <div className="w-full flex min-w-0"><ChipRow>
        {p.tags.map((t) => <Pill key={t.label} className="gap-1"><TagIconStack tags={[t]} />{t.label}</Pill>)}
        {p.facts.map((f) => <Pill key={f}>{f}</Pill>)}
      </ChipRow></div>
    ),
    'status-only': <>
      <div className="w-full flex"><Facts facts={p.facts} /></div>
      <div className="flex items-center gap-3 text-xs text-fg-2 leading-none">{p.tags.map((t) => <span key={t.label}>{tagWord(t)}</span>)}</div>
    </>,
    'two-lines': (
      <div className="w-full flex items-center gap-3">
        <Facts facts={p.facts} />
        <span className="shrink-0 flex items-center gap-1.5">{p.tags.map((t) => <TagChip key={t.label} tag={t} />)}</span>
      </div>
    ),
  };
  return (
    <button type="button" className="layer-surface card-raised card-interactive w-full min-w-0 p-4 flex flex-col gap-2 text-left">
      <div className="w-full flex items-center gap-2 min-w-0" data-centres-agree="name and status">
        <span className="flex-1 min-w-0 text-base font-medium text-fg truncate">{p.name}</span>
        <Pill tone={look === 'one-style' ? 'neutral' : p.tone} dot className={look === 'one-style' ? DOT_TONE[p.tone] : ''}>{p.status}</Pill>
      </div>
      {rows[look]}
    </button>
  );
}

/** One gray style for every label: the status keeps its color in its dot alone. */
const DOT_TONE: Record<Project['tone'], string> = {
  neutral: '', info: '*:first:bg-accent', ok: '*:first:bg-green-400', warning: '*:first:bg-amber-500', danger: '*:first:bg-destructive',
};

export function LabelCards({ look, projects }: { look: LabelLook; projects: Project[] }) {
  return (
    <div className="w-full max-w-4xl mx-auto p-4 grid sm:grid-cols-2 gap-3">
      {projects.map((p) => <LabelCard key={p.name} project={p} look={look} />)}
    </div>
  );
}
