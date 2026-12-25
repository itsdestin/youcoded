// The one "Reduce visual effects" row, in Appearance and in LighterEffectsOffer.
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
