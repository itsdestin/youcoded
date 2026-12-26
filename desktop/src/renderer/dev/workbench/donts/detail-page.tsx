/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Detail page
 * @picture dont/detail-page
 * @mistake The facts in one row are different sizes.
 * @said “the chips are differnt sizes for some reason (install is tiny)” (marketplace-detail-1#MD-1)
 * @copy template/detail-page
 */
import { Button, Chip, Pill } from '../../../components/ui';
import { DetailActions, DetailIdentity, DetailPage } from '../../../components/marketplace/DetailPage';

export function DontDetailPage({ onClose }: { onClose: () => void }) {
  return (
    <DetailPage title="Voice details" screen="dont/detail-page" onClose={onClose}
      identity={
        <DetailIdentity name="Amber" quickActions={<span className="flex mx-1"><Pill tone="ok">Installed</Pill></span>}
          description={<>
            <span className="flex items-center gap-1.5 mb-2">
              <Chip className="text-sm">@maya</Chip><Chip>English</Chip>
              <span className="text-3xs text-fg-muted">1,204 installs</span>
              <Pill>82 MB</Pill>
            </span>
            A calm, warm voice for reading long replies aloud.
          </>}
          actions={<DetailActions><Button variant="secondary">Remove</Button><Button>Use this voice</Button></DetailActions>} />
      }
      sections={[{ id: 'about', label: 'About', node: <p className="text-sm text-fg-2 leading-relaxed">Amber was recorded by one speaker over twelve hours, mostly from essays and letters.</p> }]} />
  );
}
