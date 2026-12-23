// The usage view at the foot of Cloud providers (design 2026-09-29, review C-1): the same view the status bar's
// chips open, under the accounts it describes. Nothing on a phone or browser.
import { SectionLabel } from '../ui';
import { ScreenMark, useScreenOpen } from '../../shoot-mode';
import { usageSupported } from './usage-live';
import { UsageView } from './UsageView';

export function CloudUsageSection() {
  useScreenOpen('settings/assistant/cloud/usage', () => {}); // photo-only build: the section is on the Cloud page already
  if (!usageSupported()) return null;
  return (
    <section className="pt-3 space-y-2">
      <ScreenMark name="settings/assistant/cloud/usage" />
      <SectionLabel>Usage</SectionLabel>
      <UsageView />
    </section>
  );
}
