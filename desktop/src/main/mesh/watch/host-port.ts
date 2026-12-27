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
  /** Destin, watching deck W-13: full parity. The version id (hex wire id) of a chat, once this device has it ingested, or null. Needed so a watcher can follow a `/clear` to the chat's NEW conversation. */
  versionOfChat?(chatId: string): string | null;
  /** How long to wait for the new conversation after a /clear, and how often to look (a test shortens both). */
  followWaitMs?: number;
  /** How long a native chat's clear looks for a NEW chat id before deciding it kept its own (a test shortens it). */
  nativeClearLookMs?: number;
  sleep?(ms: number): Promise<void>;
  /** A line for the app log (ids / reasons only, never chat text). */
  log?(line: string): void;
}

/** What this device offers for a chat's model (its own `models:available` answer). */
interface HostModels { provider?: string; claudeAliases?: string[]; native?: Array<{ providerId: string; modelId: string }> }
/** WHY a failed read is its own answer (not "no models"): a device that could not be asked has not said it lacks the model, so the caller refuses `host-error` ("could not be reached"), never `model-not-available`. */
async function hostModels(app: MeshHostApp, peer: PeerContext, sessionId: string): Promise<HostModels | null> {
  let m: unknown;
  try { m = await app.call(peer, 'models:available', { sessionId }); } catch (cause) { throw Object.assign(new Error('models-unreadable', { cause }), { refusal: 'host-error' }); }
  return m && typeof m === 'object' ? (m as HostModels) : null;
}
async function hostHasClaudeModel(app: MeshHostApp, peer: PeerContext, sessionId: string, name: unknown): Promise<boolean> {
  const m = await hostModels(app, peer, sessionId);
  return typeof name === 'string' && !!m?.claudeAliases?.includes(name);
}
async function hostHasNativeModel(app: MeshHostApp, peer: PeerContext, sessionId: string, b: { providerId: string; modelId: string }): Promise<boolean> {
  const m = await hostModels(app, peer, sessionId);
  // An empty model = an Antigravity level or mode change (policy.ts): only for a chat that really is Antigravity's here.
  if (b.modelId === '') return m?.provider === 'antigravity';
  return !!m?.native?.some((x) => x.providerId === b.providerId && x.modelId === b.modelId);
}

/** `/clear` makes a NEW conversation id on this device. Wait until the app maps the session to it AND this device hosts it (the claim exists), and answer its version, so the watching window can move to it. null = not seen in time. */
async function followAfterClear(d: HostPortDeps, app: MeshHostApp, sessionId: string, oldChat: string | null, maxWaitMs = d.followWaitMs ?? 20_000, sameIsFine = false): Promise<{ version: string } | null | 'same'> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = Date.now() + maxWaitMs;
  // WHY the reason is remembered (Mesh live check: "Can't tell if /clear went through" once, with no trace): a null answer has three causes that look the same to the watcher. Each now leaves one log line, ids and words only.
  let last = 'session-has-no-chat';
  for (;;) {
    const chat = app.chatIdForSession(sessionId);
    if (!chat) last = 'session-has-no-chat';
    else if (chat === oldChat) last = 'conversation-unchanged';
    if (chat && chat !== oldChat) {
      const v = d.versionOfChat?.(chat) ?? null;
      if (v && d.hostEntryOfChat(chat)) return { version: v };
      last = !v ? 'new-conversation-not-yet-known-to-the-mesh' : 'new-conversation-not-yet-claimed-here';
    }
    if (Date.now() >= end) {
      if (sameIsFine && app.chatIdForSession(sessionId) === oldChat) return 'same';
      d.log?.(`clear follow: gave up after ${maxWaitMs} ms (${last})`);
      return null;
    }
    await sleep(150);
  }
}
const clearAccepted = (r: unknown): boolean => { const st = (r as { status?: unknown } | null)?.status; return st === 'accepted' || st === 'done'; };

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
    openKeyOf(version) {
      const s = sessionOf(version);
      return s ? `${s.sessionId}|${s.app.instanceOf?.(s.sessionId) ?? ''}` : null;
    },
    saidOf(version) {
      const s = sessionOf(version);
      return s?.app.saidOf?.(s.sessionId);
    },
    terminal(version) {
      const s = sessionOf(version);
      return s?.app.terminalScreen?.(s.sessionId) ?? null;
    },
    lendWidth(version, cols) {
      const s = sessionOf(version); const lend = s?.app.lendWidth?.bind(s.app);
      if (!s || !lend) return null;
      lend(s.sessionId, cols);
      return () => lend(s.sessionId, null);
    },
    async open(version) {
      const s = sessionOf(version);
      // WHY an INFO line either way (live bug: a stale tab on the other device could not be traced): which session answered, and whether this device knew the chat at all. Ids cut short, no chat words.
      d.log?.(`serving watch: version ${version.slice(0, 8)}, chat known ${d.chatOfVersion(version) ? 'yes' : 'no'}, session ${s ? s.sessionId.slice(0, 8) : 'none'}`);
      if (!s) return { ok: false, gone: true };
      // the peer is not known to `open` (the snapshot is the same for every watcher); the app serves it as a remote reader that holds no socket audience
      const reply = (await s.app.open(s.sessionId, { door: 'remote', peer: true, deviceId: '', name: '', audienceId: 0 })) as { ok?: boolean; gone?: boolean };
      // WHY hostSessionId rides along: the events in the snapshot and the live stream name the host's session id; the watching window needs that id to file them under (see OpenReply)
      return reply && reply.ok === false ? { ok: false, gone: reply.gone === true } : { ok: true, reply: { ...(reply as object), hostSessionId: s.sessionId, ...(s.app.instanceOf?.(s.sessionId) ? { hostInstance: s.app.instanceOf(s.sessionId), hostSaid: s.app.saidOf?.(s.sessionId) ?? 0 } : {}) } };
    },
    async call(peer, version, channel, payload) {
      const s = sessionOf(version);
      if (!s) throw new Error('not-hosted');
      // WHY (review): a watcher that does not know which OPEN it shows (a stale token) must still be able to close the chat. The running device closes ITS current open of this chat itself, with the app's own teardown; nothing from the peer is trusted but the request.
      if (channel === 'mesh:close-chat') {
        const chat = d.chatOfVersion(version); const open = s.app.instanceOf?.(s.sessionId) ?? null;
        if (!chat || !open || !s.app.closeChat) throw Object.assign(new Error('not-for-peers'), { refusal: 'not-for-peers' });
        d.log?.(`close asked by a watching device: ending open ${open.slice(0, 8)}`);
        await s.app.closeChat(chat, [open]);
        return { ok: true };
      }
      // the watcher names the CHAT (by version); the app's own handlers want the app's session id, put in here and never taken from the peer
      if (channel === 'session:claude-control') {
        const req = payload as { kind?: string; command?: string; args?: string };
        // Destin, watching deck W-13: full parity. A model asked for from another device is checked against what THIS device offers; a name it does not have is refused by name, never passed to Claude Code to guess at.
        if (req.kind === 'command' && req.command === 'model' && !(await hostHasClaudeModel(s.app, peer, s.sessionId, req.args))) throw Object.assign(new Error('model-not-available'), { refusal: 'model-not-available' });
        // WHY the same @-mention check as the queue and the assistant send: typed text reaches the chat's own terminal, where an @file is read by this device, so a watching device may only name files this chat may read
        if (req.kind === 'send-text') { const t = (payload as { text?: unknown }).text; if (typeof t === 'string') await requireMentionsAllowed([t], s.app.projectDir?.(s.sessionId), s.app.attachmentRoots?.(s.sessionId) ?? [], s.app.attachmentDenied); }
        const out = await s.app.call(peer, channel, { sessionId: s.sessionId, request: payload });
        // /clear: the chat gets a NEW conversation here; tell the watcher which one, so it moves there and never types into the old one
        if (req.kind === 'command' && req.command === 'clear' && clearAccepted(out)) return { ...(out as object), follow: await followAfterClear(d, s.app, s.sessionId, d.chatOfVersion(version)) };
        return out;
      }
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
        'session:get-meta': () => ({ sessionId: id }),
        'artifacts:list-session': () => ({ sessionId: id }),
        'session:set-flag': () => ({ sessionId: id, flag: p.flag, value: p.value }),
        'session:set-tag': () => ({ sessionId: id, tagId: p.tagId, value: p.value }),
        'session:set-note': () => ({ sessionId: id, note: p.note }),
        'session-naming:rename': () => ({ sessionId: id, title: p.title }),
        'prompt:menu': () => ({ sessionId: id, requestId: p.requestId }),
        'native:switch-model': async () => {
          const b = p.binding as { providerId: string; modelId: string };
          if (!(await hostHasNativeModel(s.app, peer, id, b))) throw Object.assign(new Error('model-not-available'), { refusal: 'model-not-available' });
          return { sessionId: id, binding: b, ...(p.summarize === undefined ? {} : { summarize: p.summarize }) };
        },
        'models:available': () => ({ sessionId: id }),
        // WHY by the chat's kind: these are the assistant's modes; an Antigravity chat's mode is agy's own and changes through switch-model
        'native:set-permission-mode': async () => {
          if ((await hostModels(s.app, peer, id))?.provider === 'antigravity') throw Object.assign(new Error('bad-request'), { refusal: 'bad-request' });
          return { sessionId: id, mode: p.mode };
        },
        'native:get-permission-mode': () => ({ sessionId: id }),
        'mode:cycle': () => ({ sessionId: id }),
        'session:terminal-key': () => ({ sessionId: id, key: p.key }),
        'browser:answer': () => ({ sessionId: id, promptId: p.promptId, answer: p.answer }),
        'mode:set': () => ({ sessionId: id, setting: p.setting, value: p.value }),
        'native:clear': () => ({ sessionId: id }),
        'native:compact': () => ({ sessionId: id, ...(p.focus === undefined ? {} : { focus: p.focus }) }),
        'native:invoke-skill': () => ({ sessionId: id, skill: p.skill, ...(p.args === undefined ? {} : { args: p.args }) }),
        // a helper is steered by ITS id inside THIS chat (the runtime checks the helper belongs to the session id given)
        'specialists:steer': () => ({ sessionId: id, childId: p.childId, text: p.text }),
        'specialists:interrupt': () => ({ sessionId: id, childId: p.childId }),
        'session:limit-resume': () => ({ sessionId: id, action: p.action }),
        'native:set-effort': () => ({ sessionId: id, effort: p.effort }),
        'native:interrupt': () => ({ sessionId: id }),
        'native:retry': () => ({ sessionId: id }),
        'native:continue-turn': () => ({ sessionId: id }),
        'native:kill-shell': () => ({ sessionId: id, shellId: p.shellId }),
        'native:queue-remove': () => ({ sessionId: id, queueId: p.queueId }),
        'native:queue-send-now': () => ({ sessionId: id, queueId: p.queueId }),
        'session:send-outcomes': () => ({ sessionId: id, ids: p.ids, ...(p.epoch === undefined ? {} : { epoch: p.epoch }) }),
      };
      if (!Object.prototype.hasOwnProperty.call(build, channel)) throw new Error('not-for-peers');
      const result = await s.app.call(peer, channel, await build[channel]());
      // A native chat's clear: normally the chat keeps its id; if the running device gave it a NEW one, tell the watcher which, exactly as for /clear on a Claude Code chat (a short look: an unchanged id is the usual case).
      if (channel === 'native:clear' && result && typeof result === 'object' && (result as { ok?: unknown }).ok !== false) {
        const f = await followAfterClear(d, s.app, id, d.chatOfVersion(version), d.nativeClearLookMs ?? 1500, true);
        return f === 'same' ? result : { ...(result as object), follow: f };
      }
      if (channel === 'session:queue-action' && p.action?.kind === 'clear' && clearAccepted(result)) return { ...(result as object), follow: await followAfterClear(d, s.app, id, d.chatOfVersion(version)) };
      return result;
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
