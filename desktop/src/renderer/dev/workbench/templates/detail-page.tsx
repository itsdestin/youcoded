/**
 * @name Detail page
 * @kind surface template
 * @job What opens from a card: a top card with name, status at the top right, facts and buttons, then two columns.
 * @picture template/detail-page
 * @instead The item’s name as the popup title, chips of different sizes, or one long column on a computer
 * @surfaces marketplace/detail, marketplace/integration-detail
 * @dont dont/detail-page
 * @approved yes
 */
import { useState } from 'react';
import { Button, Chip, Pill } from '../../../components/ui';
import { DetailActions, DetailIdentity, DetailPage } from '../../../components/marketplace/DetailPage';
import { CountChip } from '../../../components/marketplace/FactChips';
import { ShareIcon, StarIcon } from '../../../components/marketplace/MarketplaceDetailOverlay';

export function VoiceDetailPage({ onUse, onRemove, onShare, onClose }: { onUse: () => void; onRemove: () => void; onShare: () => void; onClose: () => void }) {
  const [favorite, setFavorite] = useState(false);
  return (
    <DetailPage
      title="Voice details"
      screen="template/detail-page"
      onClose={onClose}
      identity={
        <DetailIdentity
          name="Amber"
          quickActions={<>
            <Button size="icon" variant="ghost" aria-label="Add to favorites" aria-pressed={favorite} onClick={() => setFavorite(!favorite)}><StarIcon filled={favorite} /></Button>
            <Button size="icon" variant="ghost" aria-label="Share" onClick={onShare}><ShareIcon /></Button>
            {/* Last, so it ends at the card's right padding: the slot reaches 4px past it. */}
            <span className="flex mx-1"><Pill tone="ok">Installed</Pill></span>
          </>}
          chips={<><Chip>@maya</Chip><Chip>English</Chip><CountChip n={1204} word="install" /><Chip>82 MB</Chip></>}
          description="A calm, warm voice for reading long replies aloud."
          actions={
            <DetailActions>
              <Button variant="secondary" onClick={onRemove}>Remove</Button>
              <Button onClick={onUse}>Use this voice</Button>
            </DetailActions>
          }
        />
      }
      sections={[
        { id: 'about', label: 'About', node: (
          <div className="text-sm text-fg-2 leading-relaxed space-y-3">
            <p>Amber was recorded by one speaker over twelve hours, mostly from essays and letters. It keeps an even pace, so it suits articles, notes and long answers.</p>
            <p>It reads English. Names and short phrases in Spanish and French also come out clearly.</p>
          </div>
        ) },
        { id: 'use', label: 'Where it is used', side: true, node: (
          <ul className="text-sm text-fg-2 space-y-1.5">
            <li>Read aloud</li>
            <li>Voice typing</li>
          </ul>
        ) },
        { id: 'source', label: 'Source', side: true, node: (
          <dl className="text-sm text-fg-2 space-y-1.5">
            <div className="flex justify-between gap-3"><dt>License</dt><dd className="text-fg-muted">MIT</dd></div>
            <div className="flex justify-between gap-3"><dt>Version</dt><dd className="text-fg-muted">1.4</dd></div>
          </dl>
        ) },
      ]}
    />
  );
}
