// update.ts — the app's own update channels, one body for both doors.
//
// Anything that opens, installs or relaunches THIS computer is refused to a phone; the two update
// settings are open to it.
import { IPC } from '../../shared/backend-contract';
import type { UpdateRestartResult } from '../../shared/update-install-types';
import { getChangelog } from '../changelog-service';
import { getUpdateService } from '../update-service';
import { defineChannel, type MainChannelDef } from './channel-def';

// Restart to update needs main.ts's windows and close-request queue, so main binds it at startup.
let restartToUpdate: ((from?: number) => Promise<UpdateRestartResult>) | null = null;
export function bindUpdateRestart(fn: (from?: number) => Promise<UpdateRestartResult>): void { restartToUpdate = fn; }

export const updateChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.UPDATE_CHANGELOG, kind: 'handle', remoteAllowed: false,
    handler: (payload) => getChangelog({ forceRefresh: !!payload?.forceRefresh }),
  }),
  defineChannel({ name: IPC.UPDATE_DOWNLOAD, kind: 'handle', desktopOnly: true, handler: () => getUpdateService().download() }),
  defineChannel({ name: IPC.UPDATE_CANCEL, kind: 'handle', desktopOnly: true, handler: (payload) => getUpdateService().cancel(payload.jobId) }),
  // Installs and relaunches this computer: never from a phone.
  defineChannel({ name: IPC.UPDATE_LAUNCH, kind: 'handle', desktopOnly: true, handler: (payload) => getUpdateService().launch(payload) }),
  defineChannel({ name: IPC.UPDATE_GET_CACHED_DOWNLOAD, kind: 'handle', desktopOnly: true, handler: (payload) => getUpdateService().getCachedDownload(payload.version) }),
  defineChannel({ name: IPC.UPDATE_GET_BETA_CHANNEL, kind: 'handle', handler: () => getUpdateService().betaChannelState() }),
  defineChannel({
    name: IPC.UPDATE_SET_BETA_CHANNEL, kind: 'handle',
    handler: (payload) => getUpdateService().setBetaChannel(payload?.enabled),
    // The phone always got `{ok:false,error}` here when the save failed.
    remoteOnError: (error) => ({ ok: false, error: String((error as Error)?.message ?? error) }),
  }),
  // Installs and reopens THIS computer: never from a phone.
  defineChannel({ name: IPC.UPDATE_RESTART_TO_UPDATE, kind: 'handle', desktopOnly: true, handler: (_payload, ctx) => (restartToUpdate ? restartToUpdate(ctx.sender?.id) : Promise.resolve({ restarting: false })) }),
  // Open to a phone like the beta channel. {supported:false} where there is no in-app updater.
  defineChannel({ name: IPC.UPDATE_GET_AUTO_INSTALL, kind: 'handle', handler: () => getUpdateService().getAutoInstall() }),
  defineChannel({
    name: IPC.UPDATE_SET_AUTO_INSTALL, kind: 'handle',
    handler: (payload) => getUpdateService().setAutoInstall(payload?.enabled),
    // No remoteOnError: a failed save must reach the phone as a rejection so the switch reverts.
  }),
];
