// The anonymous-analytics opt-out (About → Privacy). This is the HOST's own telemetry switch, never
// served to a phone (`remoteAllowed: false`).
import { IPC } from '../../shared/backend-contract';
import { getOptIn, setOptIn } from '../analytics-service';
import { defineChannel, type MainChannelDef } from './channel-def';

export const analyticsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.ANALYTICS_GET_OPT_IN, kind: 'handle', remoteAllowed: false, handler: () => getOptIn() }),
  defineChannel({
    name: IPC.ANALYTICS_SET_OPT_IN, kind: 'handle', remoteAllowed: false,
    // The renderer flips optimistically and reverts on failure, so nothing is returned.
    handler: (payload) => { setOptIn(Boolean(payload?.enabled)); },
  }),
];
