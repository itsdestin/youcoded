import PluginTurnedOffNotice from './PluginTurnedOffNotice';
import SettingsRepairNotice from './SettingsRepairNotice';
import { LighterEffectsOffer } from './LighterEffectsOffer';

// One-time start-up heads-ups, mounted together; each renders nothing and raises a toast once.
export default function StartupNotices() {
  return <><PluginTurnedOffNotice /><SettingsRepairNotice /><LighterEffectsOffer /></>;
}
