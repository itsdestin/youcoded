import PluginTurnedOffNotice from './PluginTurnedOffNotice';
import SettingsRepairNotice from './SettingsRepairNotice';
import { MeshCopySwitchGate, MeshNoticeGate } from './mesh/mesh-gate';

// The one-time heads-ups raised at start-up, mounted together so App.tsx stays under its line budget.
// Each renders nothing itself; it raises a toast once (plugin turned off, damaged settings file replaced, a device added or removed by another of your devices: that one only with the Mesh on).
export default function StartupNotices() {
  return <><PluginTurnedOffNotice /><SettingsRepairNotice /><MeshNoticeGate /><MeshCopySwitchGate /></>;
}
