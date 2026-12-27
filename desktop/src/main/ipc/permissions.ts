// Answering a permission prompt (permission:respond) and the remembered "Always allow" rules
// (permissions:*), for the computer and a phone. permission:respond is shared by the assistant's own asks
// and Claude Code's hook prompts: native broker first, then the hook relay.
import { IPC } from '../../shared/backend-contract';
import type { HookRelay } from '../hook-relay';
import { defineChannel, type MainChannelDef } from './channel-def';
import { takeCommentAnswer } from '../cc-outside-comments';
import { cleanNote, declinedResult } from '../../shared/declined-result';
import { remoteChats } from '../mesh-remote-chats';
import { activeMeshUi } from '../mesh/active';
import { noteAnswerFromDevice } from '../permission-answer-note';

let hookRelay: HookRelay | undefined;
/** Called by registerIpcHandlers with the hook relay (the same object the phone door holds). It is the
 *  one thing a table handler needs that the runtime does not carry. */
export function bindPermissionHooks(relay: HookRelay | undefined): void { hookRelay = relay; }

/** A No with no reason reaches Claude Code as "Permission denied by hook": say the person chose it, which also
 *  lets the card read as not run (declined-result.ts). */
function withDeclineReason(answer: object): object {
  const outer = answer as { decision?: { behavior?: string; message?: string; note?: unknown } };
  if (!outer.decision) return answer;
  // `note` is this app's own field, so it is always taken out.
  const { note, ...decision } = outer.decision;
  if (decision.behavior !== 'deny') return { ...outer, decision };
  const said = cleanNote(note);
  return { ...outer, decision: { ...decision, message: said ? declinedResult(said) : decision.message ?? declinedResult() } };
}

/** Answer one ask on THIS device: the native broker first, then the Claude Code hook relay. The one body of `permission:respond`, also used when a card answered from another device is carried out here (mesh-prompt-answer.ts). */
export function respondToAsk(requestId: string, decision: object, ctx: { runtime?: { nativeHost: { respondPermission(id: string, d: Record<string, unknown>): boolean }; agy?: { respondPermission(id: string, d: Record<string, unknown>): boolean } } | null }): boolean {
  if (ctx.runtime?.nativeHost.respondPermission(requestId, decision as Record<string, unknown>)) return true;
  // Antigravity asks ('agy-<random>', unique across chats, so routing is exact) answer through their own manager before the hook relay is tried.
  if (ctx.runtime?.agy?.respondPermission(requestId, decision as Record<string, unknown>)) return true;
  // An outside-file comment answer may carry "Allow for this chat"; it is recorded and stripped here, since
  // Claude Code's hook answer has no such field.
  return hookRelay ? hookRelay.respond(requestId, withDeclineReason(takeCommentAnswer(requestId, decision))) : false;
}

export const permissionsChannels: MainChannelDef[] = [
  // Native asks share the channel; their ids are 'native-'-prefixed so routing is exact: the native broker
  // first, then the Claude Code hook relay (absent in a native-only run, which answers false).
  defineChannel({
    name: IPC.PERMISSION_RESPOND, kind: 'handle', peerAllowed: true, scope: 'session',
    // An ask raised in a chat this window only watches goes back to the device running it (allow once / deny only: mesh-remote-chats.ts). Known by the ask, not by a session id.
    watched: ({ requestId, decision }) => { const w = remoteChats(); return w?.hasAsk(requestId) ? w.respond(requestId, decision).then((r) => r === true) : undefined; },
    handler: ({ requestId, decision }, ctx) => {
      // Destin, watching deck W-12: when a paired device answered a request that runs HERE, remember its name so the card can say "Allowed from Phone" when opened.
      // Only a call that came through the Mesh's peer door has `peer`; a phone or this computer's own window never leaves a note.
      if (ctx.peer === true && ctx.deviceId) {
        const device = activeMeshUi()?.deviceName(ctx.deviceId);
        const behavior = (decision as { decision?: { behavior?: unknown } } | null)?.decision?.behavior;
        if (device) noteAnswerFromDevice(requestId, { device, allowed: behavior === 'allow' });
      }
      return respondToAsk(requestId, decision as object, ctx);
    },
  }),
  // list READS the store directly: it only reports what is on disk. No runtime means no grants to show.
  defineChannel({ name: IPC.PERMISSIONS_LIST, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.permissionStore.list() : [] }),
  // remove / remove-project go through nativeHost.revokeRule / revokeProject and NEVER permissionStore.remove:
  // the store touches disk only, while the host also clears the live in-memory rule, so an already-running
  // session stops granting what was just revoked. false = nothing matched (a stale list), which is also the
  // honest answer when the runtime is not wired.
  defineChannel({ name: IPC.PERMISSIONS_REMOVE, kind: 'handle', handler: ({ slug, rule }, ctx) => ctx.runtime ? ctx.runtime.nativeHost.revokeRule(slug, rule) : false }),
  defineChannel({ name: IPC.PERMISSIONS_REMOVE_PROJECT, kind: 'handle', handler: ({ slug }, ctx) => ctx.runtime ? ctx.runtime.nativeHost.revokeProject(slug) : false }),
];
