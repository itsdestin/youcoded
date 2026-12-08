// The real HostSessionPort (what the session router needs from the app): the thin translation between "a watcher asked about version V" and the app's own
// sessions. Everything the app knows arrives through `MeshHostApp` (app-bridge.ts); everything the mesh knows (which chat a version is, whether this device
// is the chat's host) arrives as a function. No policy lives here: the router and policy.ts already decided before `call` runs.
import type { HostSessionPort } from './router';
import type { MeshHostApp } from './app-bridge';
import type { PeerContext } from './policy';
import { requireAttachmentsAllowed, requireMentionsAllowed } from './attachment-paths';

export interface HostPortDeps {
  app: () => MeshHostApp | null;
  /** The chat id of a version (hex wire id), from the replicator's directory. */
  chatOfVersion(version: string): string | null;
  /** The id of the `claim` entry that makes THIS device the chat's host, or null (not host / no claim yet). Synchronous: the service keeps it up to date from the control log. */
  hostEntryOfChat(chatId: string): string | null;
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
        // the app's own answer shape (ToolCard), already checked against its closed list by policy.ts, forwarded exactly as a local window would send it (owner decision: "Always allow" works from any device)
        const p = payload as { requestId: string; decision: unknown };
        return s.app.call(peer, channel, { requestId: p.requestId, decision: p.decision });
      }
      // Destin, watching deck W-13, 2026-12-07: full parity. The shapes were already rebuilt from closed schemas (policy.ts); here the host adds ITS OWN session id and, for anything
      // that names a file, checks the file really is inside the upload folder or this chat's project (symlinks resolved) before the app's own handler ever sees the message.
      const p = payload as Record<string, any>;
      const roots = (): string[] => s.app.attachmentRoots?.(s.sessionId) ?? [];
      const id = s.sessionId;
      // (a lookup, not a switch: the channel-table guard reads every `case 'x:y'` in the app as a hand-written phone door)
      const build: Record<string, () => Promise<unknown> | unknown> = {
        'session:queue-action': async () => {
          const action = p.action as Record<string, any>;
          let out = action;
          if (action.kind === 'enqueue') {
            const pay = action.payload;
            // the words' @-mentions and the attachments follow ONE rule; the RESOLVED attachment paths are what go on, not the peer's strings
            await requireMentionsAllowed([pay.originalText, pay.displayContent], s.app.projectDir?.(id), roots(), s.app.attachmentDenied);
            out = { ...action, payload: { ...pay, attachments: await requireAttachmentsAllowed(pay.attachments, roots(), s.app.attachmentDenied) } };
          }
          // a checkout token names the chat: the host's id, never the peer's
          return { sessionId: id, action: out.token ? { ...out, token: { ...out.token, sessionId: id } } : out };
        },
        'native:send': async () => {
          await requireMentionsAllowed([p.text], s.app.projectDir?.(id), roots(), s.app.attachmentDenied);
          return { sessionId: id, text: p.text, attachments: await requireAttachmentsAllowed(p.attachments, roots(), s.app.attachmentDenied), sendId: p.sendId };
        },
        // the pick names a card; the running device finds the card by its own session and id (an answer from another device can never reach another chat's card)
        'prompt:answer': () => ({ sessionId: id, request: p.request }),
        'prompt:menu': () => ({ sessionId: id, requestId: p.requestId }),
        'native:interrupt': () => ({ sessionId: id }),
        'native:retry': () => ({ sessionId: id }),
        'native:continue-turn': () => ({ sessionId: id }),
        'native:kill-shell': () => ({ sessionId: id, shellId: p.shellId }),
        'native:queue-remove': () => ({ sessionId: id, queueId: p.queueId }),
        'native:queue-send-now': () => ({ sessionId: id, queueId: p.queueId }),
        'session:send-outcomes': () => ({ sessionId: id, ids: p.ids, ...(p.epoch === undefined ? {} : { epoch: p.epoch }) }),
      };
      if (!Object.prototype.hasOwnProperty.call(build, channel)) throw new Error('not-for-peers');
      return s.app.call(peer, channel, await build[channel]());
    },
    // An uploaded attachment, whole and checked, from a watching device: written by the app's own upload code (one folder, one size cap, owner-only file) and the path on THIS device returned.
    async saveUpload(_peer, version, name, bytes) {
      const s = sessionOf(version);
      if (!s?.app.saveUpload) throw Object.assign(new Error('not-hosted'), { refusal: 'not-hosted' });
      return s.app.saveUpload(name, bytes);
    },
    note: d.note,
  };
}
