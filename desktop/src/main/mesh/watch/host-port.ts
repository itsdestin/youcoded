// The real HostSessionPort (what the session router needs from the app): the thin translation between "a watcher asked about version V" and the app's own
// sessions. Everything the app knows arrives through `MeshHostApp` (app-bridge.ts); everything the mesh knows (which chat a version is, whether this device
// is the chat's host, whether other devices may type) arrives as a function. No policy lives here: the router and policy.ts already decided before `call` runs.
import type { HostSessionPort } from './router';
import type { MeshHostApp } from './app-bridge';
import type { PeerContext } from './policy';

export interface HostPortDeps {
  app: () => MeshHostApp | null;
  /** The chat id of a version (hex wire id), from the replicator's directory. */
  chatOfVersion(version: string): string | null;
  /** The id of the `claim` entry that makes THIS device the chat's host, or null (not host / no claim yet). Synchronous: the service keeps it up to date from the control log. */
  hostEntryOfChat(chatId: string): string | null;
  /** The host's own "let my other devices type" switch (defaults to false). */
  peerMayType(): boolean;
  note?(peer: PeerContext, version: string, what: string): void;
}

export function makeHostPort(d: HostPortDeps): HostSessionPort {
  const sessionOf = (version: string): { sessionId: string; app: MeshHostApp } | null => {
    const app = d.app(); const chat = d.chatOfVersion(version);
    if (!app || !chat) return null;
    const sessionId = app.sessionIdForChat(chat);
    return sessionId ? { sessionId, app } : null;
  };
  return {
    // hosted = a claim names this device AND the app really runs the chat now (a claim for a chat whose session ended is not served)
    hostEntryOf(version) {
      const chat = d.chatOfVersion(version);
      if (!chat) return null;
      return sessionOf(version) ? d.hostEntryOfChat(chat) : null;
    },
    async open(version) {
      const s = sessionOf(version);
      if (!s) return { ok: false, gone: true };
      // the peer is not known to `open` (the snapshot is the same for every watcher); the app serves it as a remote reader that holds no socket audience
      const reply = (await s.app.open(s.sessionId, { door: 'remote', peer: true, deviceId: '', name: '', audienceId: 0 })) as { ok?: boolean; gone?: boolean };
      // WHY hostSessionId rides along: the events in the snapshot and the live stream name the host's session id; the watching window needs that id to file them under (see OpenReply)
      return reply && reply.ok === false ? { ok: false, gone: reply.gone === true } : { ok: true, reply: { ...(reply as object), hostSessionId: s.sessionId } };
    },
    async call(peer, version, channel, payload) {
      const s = sessionOf(version);
      if (!s) throw new Error('not-hosted');
      // the watcher names the CHAT (by version); the app's own handlers want the app's session id, put in here and never taken from the peer
      if (channel === 'session:claude-control') return s.app.call(peer, channel, { sessionId: s.sessionId, request: payload });
      if (channel === 'permission:respond') {
        const p = payload as { requestId: string; decision: 'allow-once' | 'deny' };
        // the app's own answer shape (ToolCard): allow once or deny, never a grant
        return s.app.call(peer, channel, { requestId: p.requestId, decision: { decision: { behavior: p.decision === 'allow-once' ? 'allow' : 'deny' } } });
      }
      throw new Error('not-for-peers');
    },
    peerMayType: () => d.peerMayType(),
    note: d.note,
  };
}
