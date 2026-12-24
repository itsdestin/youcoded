// Remote-access administration (remote:*). Connection housekeeping and pairing stay in remote-server.ts.
//   - Changing the password or config, renaming and unpairing are refused to phones: they decide who may
//     reach this computer, and a source-address check cannot tell phones apart from the computer.
//   - The reads must answer a phone: its Remote Access screen asks for them together.
//   - remote:disconnect-client has no entry on purpose: released phone builds would read `{ ok:false }` as
//     success, but all reject "unsupported". Pinned by channel-table-policy.test.ts and remote-channel-parity.test.ts.
import { safeOpenExternal } from '../safe-open';
import { IPC } from '../../shared/backend-contract';
import { RemoteConfig, MIN_REMOTE_PASSWORD_LENGTH } from '../remote-config';
import type { RemoteServer } from '../remote-server';
import { defineChannel, type MainChannelCtx, type MainChannelDef, type RemoteHost } from './channel-def';

/** Exported for the tests that pin it. */
export const HOST_ADMIN_REFUSAL = 'Change this on the computer itself.';
const hostAdminRefusal = { kind: 'reply' as const, payload: { ok: false, error: HOST_ADMIN_REFUSAL } };

/** What ipc-handlers.ts hands over: the config and server main built, and the keep-awake timer that lives beside them. */
interface RemoteAdminDeps {
  config: RemoteConfig | undefined;
  server: RemoteServer | undefined;
  applyKeepAwake(hours: number, until?: number): void;
}
let deps: RemoteAdminDeps | null = null;
export function bindRemoteAdmin(next: RemoteAdminDeps): void { deps = next; }
const config = (): RemoteConfig => { if (!deps?.config) throw new Error('remote access is not set up'); return deps.config; };

/** The host a call reads: the one this phone is talking to, or, on the computer, the one main built. */
function hostOf(ctx: MainChannelCtx): RemoteHost {
  if (ctx.remote) return ctx.remote.host;
  const server = deps?.server;
  return {
    config: config(),
    getClientCount: () => server?.getClientCount() ?? 0,
    getStatus: () => server?.getStatus() ?? { state: 'stopped', port: 0, clientCount: 0 },
    getDeviceList: () => server?.getDeviceList() ?? [],
  };
}

export const remoteAdminChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.REMOTE_GET_CONFIG, kind: 'handle',
    handler: (_p, ctx) => { const host = hostOf(ctx); return { ...host.config.toSafeObject(), clientCount: host.getClientCount() }; },
  }),

  defineChannel({
    name: IPC.REMOTE_SET_PASSWORD, kind: 'handle', remoteAllowed: false, refusal: hostAdminRefusal,
    handler: async (password) => {
      // Backstop for the Settings UI's length rule; false lets the UI show its message.
      if (typeof password !== 'string' || password.length < MIN_REMOTE_PASSWORD_LENGTH) return false;
      await config().setPassword(password);
      deps?.server?.invalidateTokens();
      return true;
    },
  }),

  defineChannel({
    name: IPC.REMOTE_SET_CONFIG, kind: 'handle', remoteAllowed: false, refusal: hostAdminRefusal,
    handler: async (updates) => {
      const remoteConfig = config();
      const remoteServer = deps?.server;
      const wasEnabled = remoteConfig.enabled;
      const wasKeepAwake = remoteConfig.keepAwakeHours;
      const wasUntil = remoteConfig.keepAwakeUntil;
      // applyKeepAwake stays inside the try: anything that throws while applying or saving must restore
      // the previous values, and the original error reaches the screen.
      let touchedKeepAwake = false;
      try {
        if (typeof updates.enabled === 'boolean') remoteConfig.enabled = updates.enabled;
        if (typeof updates.keepAwakeHours === 'number') {
          touchedKeepAwake = true;
          remoteConfig.keepAwakeHours = updates.keepAwakeHours;
          deps?.applyKeepAwake(updates.keepAwakeHours);
        }
        remoteConfig.save();
      } catch (err) {
        // Put memory back in step with what is saved. Each step is guarded so it never replaces the original error.
        remoteConfig.enabled = wasEnabled;
        if (touchedKeepAwake) {
          remoteConfig.keepAwakeHours = wasKeepAwake;
          try {
            if (wasUntil) deps?.applyKeepAwake(wasKeepAwake, wasUntil); // the old end time, not a fresh count
            else deps?.applyKeepAwake(wasKeepAwake);
          } catch { /* the original error is the one to report */ }
        }
        try { console.error('[remote] saving the remote access settings failed:', err instanceof Error ? err.message : err); } catch { /* same */ }
        throw err;
      }

      // main.ts starts the server only at boot, so the toggle must start or stop it here. Asking for "on" again also
      // starts it: one switched on before Tailscale was ready may not be listening (start() is a no-op if it is).
      const apply = typeof updates.enabled === 'boolean' && (updates.enabled || updates.enabled !== wasEnabled);
      if (apply && remoteServer) {
        if (remoteConfig.enabled) {
          try {
            await remoteServer.start();
          } catch (err: any) {
            // Roll back, or the toggle reads "on" against a dead server. One already on stays on.
            remoteConfig.enabled = wasEnabled;
            remoteConfig.save();
            // The real OS error, never a guessed cause.
            const detail = err?.message ? String(err.message) : String(err);
            console.error('[remote] start failed:', detail);
            return {
              ...remoteConfig.toSafeObject(),
              error: `Remote access could not start on port ${remoteConfig.port}: ${detail}`,
            };
          }
        } else {
          remoteServer.stop();
        }
      }
      return remoteConfig.toSafeObject();
    },
  }),

  defineChannel({ name: IPC.REMOTE_DETECT_TAILSCALE, kind: 'handle', handler: (_p, ctx) => RemoteConfig.detectTailscale(hostOf(ctx).config.port) }),
  defineChannel({ name: IPC.REMOTE_GET_CLIENT_COUNT, kind: 'handle', handler: (_p, ctx) => hostOf(ctx).getClientCount() }),
  defineChannel({ name: IPC.REMOTE_STATUS, kind: 'handle', handler: (_p, ctx) => hostOf(ctx).getStatus() }),
  // A window gets the bare list; a phone's page reads `{ devices }`.
  defineChannel({
    name: IPC.REMOTE_DEVICES_LIST, kind: 'handle',
    remoteReply: (list) => ({ devices: list }),
    handler: (_p, ctx) => hostOf(ctx).getDeviceList(),
  }),

  defineChannel({
    name: IPC.REMOTE_DEVICES_RENAME, kind: 'handle', remoteAllowed: false, refusal: hostAdminRefusal,
    handler: ({ deviceId, name }) => deps?.server?.renameDevice(deviceId, name) ?? false,
  }),
  defineChannel({
    name: IPC.REMOTE_DEVICES_UNPAIR, kind: 'handle', remoteAllowed: false, refusal: hostAdminRefusal,
    handler: ({ deviceId }) => deps?.server?.unpairDevice(deviceId) ?? false,
  }),

  defineChannel({ name: IPC.REMOTE_INSTALL_TAILSCALE, kind: 'handle', desktopOnly: true, handler: () => RemoteConfig.installTailscale() }),
  defineChannel({
    name: IPC.REMOTE_AUTH_TAILSCALE, kind: 'handle', desktopOnly: true,
    handler: async () => {
      const result = await RemoteConfig.startTailscaleAuth();
      if (result.url) {
        // openExternal rejects when the OS has no handler; the URL is returned either way so it can be copied.
        void safeOpenExternal(result.url).catch(() => {});   // the safe opener: the address is another program's output
      }
      return result;
    },
  }),
];
