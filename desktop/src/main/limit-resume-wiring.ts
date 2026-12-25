// What limit-resume.ts needs from the running app, and the one way it may send "continue".
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { LimitResume, limitResumeFile, type LimitEngine, type UsageWindows } from './limit-resume';
import { messageBoxText } from '../shared/cc-input-focus';
import { IPC } from '../shared/backend-contract';
import { isClaudeCode } from '../shared/session-capabilities';
import { reportFailure } from './report-failure';
import type { ConversationQueueBridge } from '../shared/conversation-queue-channel-types';
import type { ChatGptAccountStatus } from '../shared/chatgpt-types';
import type { SessionManager } from './session-manager';
import type { SessionRecords } from './session-record';
import type { SessionScreens } from './session-screens';
import type { Publish } from './publish';

const CONTINUE = 'continue';

export interface ClaudeContinueDeps {
  /** SessionScreens.queueInputSafe: the message box holds the keyboard, with no question or pop-up. */
  inputSafe(sessionId: string): boolean;
  screen(sessionId: string): string | null;
  working(sessionId: string): boolean;
  queue?: ConversationQueueBridge['action'];
  write(sessionId: string, text: string): boolean;
}

/**
 * Type "continue" into an idle Claude Code chat, or do nothing and say so. It never answers anything on screen:
 * a menu, a permission question or a half-typed message each refuse. Goes through the chat's own send queue
 * (which waits for proof the line arrived); typed directly only where there is no queue.
 * The Inbox sends a late answer (`text`) through the same guards.
 */
export async function continueClaude(sessionId: string, deps: ClaudeContinueDeps, text: string = CONTINUE): Promise<boolean> {
  const idle = () => {
    if (deps.working(sessionId) || !deps.inputSafe(sessionId)) return false;
    const box = messageBoxText(deps.screen(sessionId) ?? '');
    // `Try "…"` is Claude Code's own grey hint in an empty box.
    return box === '' || (box !== null && /^Try ".*"$/.test(box));
  };
  if (!idle()) return false;
  if (deps.queue) {
    const identity = await deps.queue(sessionId, { kind: 'identity' });
    if (identity.status === 'identity') {
      if (!idle()) return false;
      const reply = await deps.queue(sessionId, { kind: 'enqueue', queueId: identity.identity.queueId,
        payload: { sendEpoch: identity.identity.sendEpoch, sendId: randomUUID(), originalText: text, displayContent: text, attachments: [] } });
      // 'unknown' may have been taken: counted as sent, so it can never go twice.
      return reply.status === 'queued' || reply.status === 'unknown';
    }
    if (identity.status !== 'unavailable') return false;
    if (!idle()) return false;
  }
  return deps.write(sessionId, `${text}\r`);
}

export interface LimitResumeWiring {
  userData: string;
  publish: Publish;
  records: Pick<SessionRecords, 'openPrompts' | 'facts'>;
  sessions: Pick<SessionManager, 'getSession' | 'listSessions' | 'sendInput'>;
  claudeIds: ReadonlyMap<string, string>;
  screens: Pick<SessionScreens, 'screenText' | 'queueInputSafe' | 'noteInput'>;
  claudeQueue?: ConversationQueueBridge['action'];
  nativeContinue(sessionId: string): boolean;
  chatgptStatus(): ChatGptAccountStatus | null;
  /** The Inbox, which shows the stop and owns what may carry on by itself (main/inbox/). */
  inbox?: () => Pick<import('./inbox/inbox-service').InboxService, 'limitNoted' | 'typed' | 'carry'> | null;
}

/** Claude Code's plan numbers, as its status line saved them (hook-scripts/statusline.sh). */
async function claudeUsage(): Promise<UsageWindows | null> {
  try {
    return JSON.parse(await fs.promises.readFile(path.join(os.homedir(), '.claude', '.usage-cache.json'), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') reportFailure({ where: 'LimitResume', what: 'read the plan usage', cause: e });
    return null;
  }
}

export function wireLimitResume(w: LimitResumeWiring): LimitResume {
  const engine = (id: string): LimitEngine | null => {
    const session = w.sessions.getSession(id);
    if (!session) return null;
    if (isClaudeCode(session.provider)) return 'claude';
    switch (session.provider) {
      case 'native': return 'native';
      default: return null; // Antigravity and plain shells are not covered
    }
  };
  /** The id a chat keeps across restarts: Claude Code's own, or the built-in assistant's. */
  const conversationOf = (id: string, kind: LimitEngine): string | undefined => {
    switch (kind) {
      case 'claude': return w.claudeIds.get(id);
      case 'native': return id;
    }
  };
  const working = (id: string) => w.records.facts(id)?.working === true;
  const typeContinue = (id: string) => continueClaude(id, {
    inputSafe: (s) => w.screens.queueInputSafe(s),
    screen: (s) => w.screens.screenText(s),
    working,
    queue: w.claudeQueue,
    write: (s, text) => { const ok = w.sessions.sendInput(s, text); if (ok) w.screens.noteInput(s, text); return ok; },
  });
  return new LimitResume({
    noted: (id, note) => w.inbox?.()?.limitNoted(id, note),
    typed: (id) => w.inbox?.()?.typed(id),
    mayArm: (id) => w.inbox?.()?.carry.mayArm(id) ?? false,
    claim: (id, auto) => { const inbox = w.inbox?.(); return inbox ? !!inbox.carry.claim(id, auto) : !auto; },
    engine,
    working,
    store: limitResumeFile(path.join(w.userData, 'limit-resume.json')),
    publish: (id, limit) => w.publish(id, IPC.SESSION_LIVE, { sessionId: id, kind: 'limit-resume', limit }),
    liveChats: () => w.sessions.listSessions().flatMap((s) => {
      const kind = engine(s.id);
      const conversation = kind && conversationOf(s.id, kind);
      return kind && conversation ? [{ sessionId: s.id, key: `${kind}:${conversation}` }] : [];
    }),
    usage: async (kind) => {
      switch (kind) {
        case 'claude': return claudeUsage();
        case 'native': {
          const status = w.chatgptStatus();
          return status?.state === 'signed-in' ? status.usage ?? null : null;
        }
      }
    },
    screen: (id) => w.screens.screenText(id),
    cardOpen: (id) => w.records.openPrompts(id).length > 0,
    send: async (id) => {
      switch (engine(id)) {
        // A built-in assistant chat carries on from its history, as "Try again" does: no message is made up.
        case 'native': return w.nativeContinue(id);
        case 'claude': return typeContinue(id);
        default: return false; // gone, or a kind this does not cover
      }
    },
  });
}
