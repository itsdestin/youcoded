/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Card grid
 * @picture dont/card-grid
 * @mistake The facts wrap onto a second line, so the cards read as clutter.
 * @said “the pills in the marketplace cardds shouldd not wrap. should be a sinlge line/row that fades off at the end.” (guide-2#G-9)
 * @copy template/card-grid
 */
import { Chip, Pill } from '../../../components/ui';
import MarketplaceGrid from '../../../components/marketplace/MarketplaceGrid';
import type { Voice } from '../templates/card-grid';

function Card({ voice }: { voice: Voice }) {
  return (
    <div className="layer-surface card-raised p-4 flex flex-col gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <h3 className="flex-1 min-w-0 truncate text-base font-medium text-fg">{voice.name}</h3>
        {voice.installed && <Pill tone="ok">Installed</Pill>}
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Chip>{voice.author}</Chip><Chip>{voice.language}</Chip><Chip>{voice.installs.toLocaleString()} installs</Chip><Chip>{voice.size}</Chip><Chip>Natural</Chip>
      </div>
      <p className="text-xs text-fg-2 line-clamp-2">{voice.description}</p>
    </div>
  );
}

export function DontCardGrid({ voices }: { voices: Voice[] }) {
  return (
    <section>
      <h2 className="text-base font-medium text-fg px-1 mb-2">Installed</h2>
      <MarketplaceGrid>{voices.map((v) => <Card key={v.id} voice={v} />)}</MarketplaceGrid>
    </section>
  );
}
