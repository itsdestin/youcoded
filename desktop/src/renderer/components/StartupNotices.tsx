import PluginTurnedOffNotice from './PluginTurnedOffNotice';
import SettingsRepairNotice from './SettingsRepairNotice';
import { MeshCopySwitchGate, MeshNoticeGate } from './mesh/mesh-gate';
import { LighterEffectsOffer } from './LighterEffectsOffer';

// One-time start-up heads-ups, mounted together; each renders nothing and raises a toast once.
// MeshNoticeGate / MeshCopySwitchGate speak only with the Mesh on (a device added or removed elsewhere).
export default function StartupNotices() {
  return <><PluginTurnedOffNotice /><SettingsRepairNotice /><LighterEffectsOffer /><MeshNoticeGate /><MeshCopySwitchGate /></>;
}
