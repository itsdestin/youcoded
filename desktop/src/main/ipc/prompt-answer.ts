// prompt-answer.ts — "answer this card" as ONE named call (Destin, watching deck W-13: full parity).
//
// A window answers a question card, a plan menu or an AskUserQuestion by typing into its own terminal. A device that only WATCHES a chat has no terminal, and raw typing is
// never for peers (mesh/watch/policy.ts), so it sends the PICK here and the device that RUNS the chat does the typing itself (main/mesh-prompt-answer.ts), against its own card.
import { IPC } from '../../shared/backend-contract';
import type { PromptAnswerRequest, PromptAnswerResult } from '../../shared/prompt-answer-types';
import { defineChannel } from './channel-def';
import { meshMoveHold, movingWords, sessionOpsWhenReady } from './session';
import { respondToAsk } from './permissions';
import { remoteChats } from '../mesh-remote-chats';
import { menuAnswerLock } from '../menu-answer-lock';
import { PromptAnswerer } from '../mesh-prompt-answer';
import { parsePlanMenu, type PlanMenuRead } from '../../renderer/parser/plan-menu-parser';

/** One answerer per app run: it remembers which cards were answered, so the first answer from any device wins. */
let answerer: PromptAnswerer | null = null;

export const promptAnswerChannels = [
  // The plan menu as THIS device's screen shows it, for a watching device that has no terminal of its own. Read-only; only for an ask that is still open here.
  defineChannel({
    name: IPC.PROMPT_MENU, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session',
    handler: async ({ sessionId, requestId }, ctx): Promise<PlanMenuRead> => {
      const ops = await sessionOpsWhenReady(ctx);
      if (!ctx.runtime?.records.askEventOf(sessionId, requestId)) return { status: 'absent' };
      return parsePlanMenu(ops.screens?.visibleScreen(sessionId));
    },
  }),
  defineChannel({
    name: IPC.PROMPT_ANSWER, kind: 'handle', peerAllowed: true, remoteAllowed: false, scope: 'session',
    handler: async ({ sessionId, request }, ctx): Promise<PromptAnswerResult> => {
      // A chat this window only WATCHES: the pick goes to the device running it (never typed into a terminal that does not exist here).
      const watching = remoteChats();
      if (watching?.owns(sessionId)) return watching.promptAnswer(sessionId, request as PromptAnswerRequest);
      { const moving = meshMoveHold(sessionId); if (moving !== null) return { status: 'refused', reason: 'unreachable', message: movingWords(moving) }; }
      const ops = await sessionOpsWhenReady(ctx);
      const records = ctx.runtime?.records; const screens = ops.screens;
      if (!records || !screens) return { status: 'refused', reason: 'unreachable', message: 'This device cannot answer that right now.' };
      answerer ??= new PromptAnswerer({
        read: (sid) => screens.visibleScreen(sid), write: (sid, data) => ops.sessionManager.sendInput(sid, data), settle: (sid, ms) => screens.nextUpdate(sid, ms), now: () => Date.now(),
        lock: menuAnswerLock, promptOf: (sid, id) => records.promptOf(sid, id), askEventOf: (sid, id) => records.askEventOf(sid, id),
        respond: (requestId, decision) => respondToAsk(requestId, decision, ctx),
      });
      // WHY the typed bytes also reach the screens' own bookkeeping: an Enter while a navigated card is up is that card's answer (session-screens noteInput)
      return answerer.answer(sessionId, ctx.deviceId ?? 'this-device', request as PromptAnswerRequest);
    },
  }),
];
