/**
 * @name Card grid
 * @kind surface template
 * @job Things you open or install, as raised cards: name and status, one row of facts, two lines of description.
 * @picture template/card-grid
 * @instead Facts that wrap onto a second line, flat cards, or a description of any length
 * @surfaces library, marketplace/skills
 * @dont dont/card-grid
 * @question Status beside the name, or at the far right? (question/status-beside-name, question/status-far-right)
 */
import { useState } from 'react';
import { Button, Chip, Pill } from '../../../components/ui';
import { ChipRow, CountChip } from '../../../components/marketplace/FactChips';
import MarketplaceGrid from '../../../components/marketplace/MarketplaceGrid';
import { StarIcon } from '../../../components/marketplace/MarketplaceDetailOverlay';

export interface Voice { id: string; name: string; author: string; language: string; installs: number; size: string; description: string; installed?: boolean }

/** `compact` is set by the grid at phone width. */
function VoiceCard({ voice, onOpen, compact = false }: { voice: Voice; onOpen: (id: string) => void; compact?: boolean }) {
  const [favorite, setFavorite] = useState(false);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpen(voice.id)}
      // The star inside the card takes its own keys.
      onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(voice.id); } }}
      className={`layer-surface card-raised hover-lift ${compact ? 'p-3' : 'p-4'} flex flex-col gap-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <h3 className="flex-1 min-w-0 truncate text-base font-medium text-fg">{voice.name}</h3>
        {voice.installed && <Pill tone="ok">Installed</Pill>}
        <Button size="icon-sm" variant="ghost" aria-label={`Add ${voice.name} to favorites`} aria-pressed={favorite}
          onClick={(e) => { e.stopPropagation(); setFavorite(!favorite); }}><StarIcon filled={favorite} /></Button>
      </div>
      <div className="flex min-w-0">
        <ChipRow><Chip>{voice.author}</Chip><Chip>{voice.language}</Chip><CountChip n={voice.installs} word="install" /><Chip>{voice.size}</Chip></ChipRow>
      </div>
      <p className="text-xs text-fg-2 line-clamp-2 min-h-[2rem]">{voice.description}</p>
    </div>
  );
}

export function VoiceGrid({ title, voices, onOpen }: { title: string; voices: Voice[]; onOpen: (id: string) => void }) {
  return (
    <section>
      <h2 className="text-base font-medium text-fg px-1 mb-2">{title}</h2>
      <MarketplaceGrid>
        {voices.map((v) => <VoiceCard key={v.id} voice={v} onOpen={onOpen} />)}
      </MarketplaceGrid>
    </section>
  );
}
