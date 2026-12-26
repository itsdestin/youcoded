// Joins the Inbox service to the app: the open chats, and how a late answer gets into one.
import path from 'path';
import { RESUMING_CLAUDE, RESUMING_NATIVE } from '../../shared/session-title';
import type { SessionInfo } from '../../shared/types';
import type { InboxProvider, InboxSnapshot } from '../../shared/inbox-types';
import type { ConversationQueueBridge } from '../../shared/conversation-queue-channel-types';
import type { SessionRecords } from '../session-record';
import type { SessionManager } from '../session-manager';
import type { SessionScreens } from '../session-screens';
import type { NativeSessionHost } from '../harness/native-session-host';
import type { AgyManager } from '../agy/manager';
import { continueClaude } from '../limit-resume-wiring';
import { reportFailure } from '../report-failure';
import { InboxStore } from './inbox-store';
import { InboxService, setInboxService, type InboxSession } from './inbox-service';
import { ccTranscriptPath, replyFinished } from './cut-off';
import { checkInternet } from '../network-check';
import type { LimitResume } from '../limit-resume';

/** How long a reopened chat gets to be ready for the answer. Under a phone's 30 s wait for a reply. */
const READY_WAIT_MS = 20_000;
const RETRY_MS = 500;

export interface InboxWiring {
  userData: string;
  records: SessionRecords;
  sessions: Pick<SessionManager, 'listSessions' | 'getSession' | 'sendInput'>;
  claudeIds: ReadonlyMap<string, string>;
  screens: Pick<SessionScreens, 'screenText' | 'queueInputSafe' | 'noteInput'>;
  claudeQueue?: ConversationQueueBridge['action'];
  nativeHost: Pick<NativeSessionHost, 'getBinding' | 'send' | 'continueTurn' | 'interrupt'>;
  agy: Pick<AgyManager, 'send' | 'stop'>;
  limit: Pick<LimitResume, 'action' | 'noteTyped'>;
  /** A refusal (the chat is open on another device) has no id. */
  createSession(opts: Parameters<SessionManager['createSession']>[0]): Promise<{ id: string } | { status: string }>;
  push(snapshot: InboxSnapshot): void;
}

const providerOf = (s: SessionInfo): InboxProvider | null => {
  switch (s.provider ?? 'claude') {
    case 'claude': return 'claude';
    case 'native': return 'native';
    case 'antigravity': return 'antigravity';
    default: return null; // a plain terminal has nothing to say
  }
};

/** Try until it takes or the chat has had long enough. */
async function until(attempt: () => Promise<'sent' | 'no' | 'not-yet'>): Promise<boolean> {
  const end = Date.now() + READY_WAIT_MS;
  for (;;) {
    const result = await attempt();
    if (result !== 'not-yet') return result === 'sent';
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}

export function wireInbox(w: InboxWiring): InboxService {
  const sessions = (): InboxSession[] => w.sessions.listSessions().flatMap((s) => {
    const provider = providerOf(s);
    if (!provider || s.status === 'destroyed') return [];
    // The built-in assistant's and Antigravity's chat ids are their conversation ids.
    const conversationId = w.claudeIds.get(s.id) ?? (provider === 'claude' ? null : s.id);
    const binding = w.nativeHost.getBinding(s.id); // null for any chat the built-in assistant does not run
    return [{ id: s.id, conversationId, name: s.name, cwd: s.cwd, provider, ...(binding ? { binding: { providerId: binding.providerId, modelId: binding.modelId } } : {}) }];
  });

  /** Type into an idle Claude Code chat through every guard continueClaude has. */
  const typeInto = (sessionId: string, text?: string) => continueClaude(sessionId, {
    inputSafe: (s) => w.screens.queueInputSafe(s),
    screen: (s) => w.screens.screenText(s),
    working: (s) => w.records.facts(s)?.working === true,
    queue: w.claudeQueue,
    write: (s, t) => { const ok = w.sessions.sendInput(s, t); if (ok) w.screens.noteInput(s, t); return ok; },
  }, text);
  const key = (sessionId: string, bytes: string) => { const ok = w.sessions.sendInput(sessionId, bytes); if (ok) w.screens.noteInput(sessionId, bytes); return ok; };

  const service = new InboxService({
    records: w.records,
    sessions,
    store: new InboxStore(path.join(w.userData, 'inbox.json')),
    push: w.push,
    reopen: async (saved) => {
      try {
        // Permissions are never skipped on a chat the Inbox reopens: it may ask again rather than act unasked.
        const info = await w.createSession({
          name: saved.provider === 'claude' ? RESUMING_CLAUDE : RESUMING_NATIVE,
          cwd: saved.cwd, provider: saved.provider, resumeSessionId: saved.conversationId, skipPermissions: false,
          ...(saved.binding ? { binding: saved.binding } : {}),
        });
        return 'id' in info ? info.id : null;
      } catch (e) {
        reportFailure({ where: 'Inbox', what: 'reopen a chat to answer it', cause: e });
        return null;
      }
    },
    send: (sessionId, provider, text) => {
      switch (provider) {
        case 'native':
          return until(async () => {
            const r = w.nativeHost.send(sessionId, text);
            if (r.status !== 'failed') return 'sent';
            return r.reason === 'initializing' ? 'not-yet' : 'no';
          });
        case 'antigravity':
          return w.agy.send(sessionId, text, []).then((r) => r.status === 'delivered' || r.status === 'uncertain');
        case 'claude':
          return until(async () => (await typeInto(sessionId, text)) ? 'sent' : 'not-yet');
      }
    },
    stopped: {
      online: () => checkInternet(),
      carryOn: async (sessionId, provider) => {
        switch (provider) {
          case 'native': return w.nativeHost.continueTurn(sessionId); // from its history: no message is made up
          case 'claude': return typeInto(sessionId);
          case 'antigravity': return false;
        }
      },
      interrupt: (sessionId, provider) => {
        switch (provider) {
          case 'native': w.nativeHost.interrupt(sessionId); return;
          case 'antigravity': void w.agy.stop(sessionId); return;
          case 'claude': key(sessionId, '\x1b'); return;
        }
      },
      limit: async (sessionId, action) => (await w.limit.action(sessionId, action)).ok,
      limitTyped: (sessionId) => w.limit.noteTyped(sessionId),
      screen: (sessionId) => w.screens.screenText(sessionId),
      escape: (sessionId) => key(sessionId, '\x1b'),
      replyFinished: (conversationId, cwd) => replyFinished(ccTranscriptPath(conversationId, cwd)),
    },
  });
  setInboxService(service);
  void service.start().catch((e) => reportFailure({ where: 'Inbox', what: 'start', cause: e }));
  return service;
}
