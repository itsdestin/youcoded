// The "Reduce visual effects" switch row: ONE component, shown in Settings → Appearance and in the offer window,
// under its message and above its buttons (LighterEffectsOffer.tsx). WHY shared (Destin, lighter-effects deck P-15, 2026-12-13: "put the whole
// toggle switch from settings/appearance at the top of the reduce effects popup"): the two must never drift apart.
import { SettingRow, Toggle } from '../ui';

export function ReduceEffectsRow({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) {
  return (
    <SettingRow
      variant="item"
      title="Reduce visual effects"
      description="Improves performance by making panels solid and turning off particles, blur and animations"
      control={<Toggle checked={checked} onChange={onChange} aria-label="Reduce visual effects" />}
    />
  );
}
