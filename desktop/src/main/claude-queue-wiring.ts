import type { SessionManager } from './session-manager';
import type { SessionScreens } from './session-screens';
import type { SessionRecords } from './session-record';
import type { Publish } from './publish';
import { ClaudeQueueRuntime } from './claude-queue-runtime';
import { randomUUID } from 'node:crypto';
import { IPC } from '../shared/backend-contract';
import { noteMilestone } from './analytics-service';
import { activeMeshUi } from './mesh/active';
import { meshMoveHold } from './ipc/watched';
/** Shared desktop/headless wiring; root getter remains lazy until the first CLI preparation. */
export function wireClaudeQueues(manager: SessionManager, records: SessionRecords, screens: SessionScreens, publish: Publish, root: () => string, keepAttachments?: (sessionId: string, paths: string[]) => void): ClaudeQueueRuntime | undefined {
 const bridge=manager.claudeBridgeForQueues?.(); if(!bridge)return undefined;
 return new ClaudeQueueRuntime({userDataRoot:root,keepAttachments,bridge,manager,inputSafe:id=>screens.queueInputSafe(id),muted:id=>meshMoveHold(id)==='',earlierIds:c=>activeMeshUi()?.earlierIds(c)??[],inputBlock:id=>screens.queueInputBlock(id),waitInputSafe:(id,deadline)=>screens.waitForQueueInputSafe(id,deadline),working:id=>records.facts(id)?.working===true,boxDraft:id=>screens.boxDraft(id),
  turnUserUuid:id=>records.facts(id)?.turnUserUuid,
  // WHY the two routes: with the stopped message's id the chat is told exactly as a confirmed direct Stop is; with none, the same interrupt marker a
  // transcript "[Request interrupted by user]" line produces ends the turn (the reducer needs no id for it).
  stoppedBeforeReply:(id,userUuid)=>userUuid?publish(id,IPC.SESSION_LIVE,{sessionId:id,kind:'stop-confirmed',id:'early-'+randomUUID(),userUuid,at:Date.now()}):publish(id,IPC.TRANSCRIPT_EVENT,{type:'user-interrupt',sessionId:id,uuid:'early-'+randomUUID(),timestamp:Date.now(),data:{kind:'plain'}}),
  publish:(id,body)=>publish(id,IPC.SESSION_LIVE,{sessionId:id,...body}),
  // Chat sends in a Claude Code chat go through this queue, never `session:input`, so the "sent a first
  // message" milestone is noted here.
  noteSend:(id,sendId)=>{records.noteSend(id,sendId);noteMilestone('first_message');}});
}
