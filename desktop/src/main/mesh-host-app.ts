// mesh-host-app.ts — what the app tells the Mesh about its own sessions (the app side of mesh/watch/app-bridge.ts).
//
// The mesh must not import the session manager or the channel table, so this file (outside mesh/) builds the small `MeshHostApp` the mesh asks for. It is bound once
// by ipc-handlers.ts. Every peer call goes through the CHANNEL TABLE with a `peer` context: only entries marked `peerAllowed` run (channel-table.ts), so the same
// handlers a window or phone uses answer another device, with the same checks, and nothing else can be reached.
import type { RemoteNativeRuntime } from './create-runtime';
import type { MeshHostApp } from './mesh/watch/app-bridge';
import { findChannel, serveRemoteChannel } from './ipc/channel-table';

export interface MeshHostAppDeps {
  /** Is this app session alive (not destroyed)? */
  isLive(sessionId: string): boolean;
  /** 'native' for the assistant's own sessions, anything else is Claude Code. */
  providerOf(sessionId: string): string | undefined;
  /** App session id -> the Claude Code conversation id (sessionIdMap). */
  claudeIdOf(sessionId: string): string | undefined;
  /** Every (app session id, Claude conversation id) pair. */
  claudePairs(): Iterable<[string, string]>;
  runtime(): RemoteNativeRuntime | null;
  broadcast(channel: string, payload: unknown): void;
}

export function makeMeshHostApp(d: MeshHostAppDeps): MeshHostApp {
  const serve = async (channel: string, payload: unknown, peer: { deviceId: string; audienceId: number }): Promise<unknown> => {
    const def = findChannel(channel);
    if (!def) throw new Error('no-such-channel');
    const out = await serveRemoteChannel(def, payload, {
      door: 'remote', runtime: d.runtime(), peer: true, deviceId: peer.deviceId,
      // WHY the audience id is left out for session:open: with one, the handler would register this device as a PHONE socket of the session (held pushes, the phone's
      // delivery list). A watching device is fed by the mesh router instead, so it must not be in the phones' audience.
      ...(channel === 'session:open' ? {} : { audienceId: peer.audienceId }),
      broadcast: d.broadcast,
    });
    return out.reply ? out.payload : null;
  };
  return {
    sessionIdForChat(chatId) {
      const i = chatId.indexOf(':'); if (i < 0) return null;
      const kind = chatId.slice(0, i); const id = chatId.slice(i + 1);
      if (kind === 'native') return d.isLive(id) && d.providerOf(id) === 'native' ? id : null;
      for (const [desktopId, claudeId] of d.claudePairs()) if (claudeId === id && d.isLive(desktopId) && d.providerOf(desktopId) !== 'native') return desktopId;
      return null;
    },
    chatIdForSession(sessionId) {
      if (!d.isLive(sessionId)) return null;
      if (d.providerOf(sessionId) === 'native') return `native:${sessionId}`;
      const claude = d.claudeIdOf(sessionId);
      return claude ? `claude-code:${claude}` : null;
    },
    open: (sessionId, peer) => serve('session:open', { sessionId }, peer),
    call: (peer, channel, payload) => serve(channel, payload, peer),
  };
}
