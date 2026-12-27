import type { ChatAction, SessionChatState } from './chat-types';
import type { InputBarHandle } from '../components/InputBar';
import type { ToastAction } from '../components/ui/Toast';
import { createQueuedEditActions } from './queued-edit-actions';
import { queueEditStorage } from './queue-transfer-storage';
import { RESTORE_UNSENT_EVENT, sendToClaudeCode, sendToNative } from './submit-outgoing';
import { sendsThroughNativeChannel } from '../../shared/session-capabilities';
import { forgetUnsent, unsentRow, UNSENT_PREFIX } from './unsent-here';
import { getWatchState } from './watch-state';
import { noteNotSent } from './watch-not-sent';
import type { SessionProvider } from '../../shared/types';
import { nativeQueuedDraft } from '../components/native-send';
import { raiseNotice } from './raise-notice';
import { QUEUE_ACTION_UNSURE, QUEUE_EDIT_DONE, QUEUE_EDIT_UNSURE, QUEUE_TOO_LATE } from '../utils/notice-words';
import { refusedWhileDisconnected } from './not-connected';
import { buildOutgoingMessage } from '../components/outgoing-message';
import { newSendId, KEPT_ID_PREFIX } from './send-ids';
interface Options {
 provider(id: string): string | undefined;
 composer(): InputBarHandle | null;
 session(id: string): SessionChatState | undefined;
 dispatch(action: ChatAction): void;
 toast(value: string | { message: string; durationMs?: number; actions?: ToastAction[] }): void;
}
/** Existing strip callbacks, shared provider delegation and lossless Claude checkout; no second queue UI. */
export function createConversationQueueActions(o: Options) {
 const action = (sid: string,a: Parameters<Window['claude']['session']['queue']['action']>[1]) => window.claude.session.queue.action(sid,a);
 const edits = createQueuedEditActions({ storage:queueEditStorage, api: {
  checkout: async (sid,itemId,token) => { const r=await action(sid,{kind:'checkout',itemId,token}); if(r.status==='reserved')return r; if(r.status==='unavailable')return r; throw Error('message' in r?r.message:'Checkout was not confirmed'); },
  ack: async (sid,token) => { const r=await action(sid,{kind:'ack',token}); if(r.status!=='done')throw Error('Edit acknowledgement unconfirmed'); },
  cancel: async (sid,token) => { const r=await action(sid,{kind:'cancel',token}); if(r.status!=='done')throw Error('Edit cancellation unconfirmed'); },
 }, composer: { snapshot:()=>o.composer()?.queueDraftSnapshot(), fillIfCurrent:(before,text,files)=>o.composer()?.fillQueuedDraftIfCurrent(before,text,files)??false } });
 // The computer's error text goes to the console; the person sees one plain sentence in
 // the chat the queued message belongs to, not whichever chat is open.
 const failure = (sid: string, e: unknown) => { console.warn('[queue-action] not confirmed:', e); raiseNotice(sid,'warn','queue-action-unconfirmed',QUEUE_ACTION_UNSURE); };
 const DRAFT_IN_THE_WAY = 'Finish or clear your current draft first.';
 // Antigravity never reaches here: its waiting rows have no Cancel / Edit / Send now.
 // Not a failure to confirm: the computer answered that the message already left the queue. Same place (the chat's strip), true words.
 const tooLate = (sid: string, words: string) => raiseNotice(sid,'warn','queue-action-unconfirmed',words);
 // The built-in assistant's Cancel and Edit: true = taken off the queue, false = it was already sending, null = no answer.
 const removeNative = async (sid: string, id: string): Promise<boolean | null> => {
  let ok: boolean | null = null;
  try { ok = (await window.claude.native.queueRemove(sid, id)) ?? null; } catch (e) { failure(sid, e); return null; }
  if (ok === null) failure(sid, 'native queueRemove: no answer');
  else o.dispatch({ type: 'QUEUED_MESSAGE_REMOVED', sessionId: sid, queueId: id });
  return ok;
 };
 // Each refuses while disconnected: the bridge would hold the press and run it on reconnect, long after.
 // A message kept here for a chat that runs elsewhere (state/unsent-here.ts): it is in no queue of the running device.
 const sendKept = async (sid: string,id: string) => {
  const row=unsentRow(sid,id); if(!row)return;
  if(getWatchState(sid)?.state!=='live'){noteNotSent(sid,'host-offline');return;}
  // WHY the kept message's own id: the computer that runs the chat may hold a copy of it too, and must send it once (main/mesh/waiting-words.ts).
  const send={sessionId:sid,sendId:row.id,provider:o.provider(sid) as SessionProvider|undefined,ptyText:row.text,originalText:row.text,content:row.content,paths:row.attachments,dispatch:o.dispatch};
  if(sendsThroughNativeChannel(o.provider(sid))){if((await sendToNative(send)).status==='failed')return;}else sendToClaudeCode(send);
  await forgetUnsent(sid,id);
 };
 return {
  cancel: async (sid: string,id: string) => {
   if(id.startsWith(UNSENT_PREFIX)){await forgetUnsent(sid,id);return;}
   if(refusedWhileDisconnected())return;
   if(o.provider(sid)==='native'){if(await removeNative(sid,id)===false)tooLate(sid,QUEUE_TOO_LATE.cancel);return;}
   try{const kind=o.session(sid)?.queuedMessages.find(q=>q.queueId===id)?.status==='uncertain'?'dismiss':'remove';const r=await action(sid,{kind,itemId:id});if(r.status==='rejected'&&r.reason==='not-waiting'){tooLate(sid,QUEUE_TOO_LATE.cancel);return;}if(r.status!=='done')throw Error('message'in r?r.message:'Queue removal was not confirmed.');
    // A dismissed unconfirmed message goes back into this screen's empty message box.
    if(r.restore){const detail:{sessionId:string;text:string;paths:string[];restored?:boolean}={sessionId:sid,text:r.restore.text,paths:[...r.restore.attachments]};window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT,{detail}));
     // The box holds a draft (never overwritten), or the chat is not on screen: keep the words and files as a message.
     const kept=detail.restored?null:buildOutgoingMessage(detail.text,detail.paths);
     if(kept)o.dispatch({type:'UNSENT_RETAINED',sessionId:sid,content:kept.content,timestamp:Date.now(),attachments:detail.paths,sendId:KEPT_ID_PREFIX+newSendId(),note:'unsure'});}}catch(e){failure(sid,e);}
  },
  edit: async (sid: string,id: string,text: string) => {
   if(id.startsWith(UNSENT_PREFIX)){
    const row=unsentRow(sid,id); if(!row)return;
    const detail:{sessionId:string;text:string;paths:string[];restored?:boolean}={sessionId:sid,text:row.text,paths:[...row.attachments]};window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT,{detail}));
    if(detail.restored)await forgetUnsent(sid,id);else o.toast('Finish or clear your current draft first.');
    return;
   }
   if(refusedWhileDisconnected())return;
   if(o.provider(sid)==='native'){
    if(o.composer()?.hasDraft()){o.toast(DRAFT_IN_THE_WAY);return;}
    // The strip's text has file paths joined in front: split them so files return as chips.
    const draft=nativeQueuedDraft(text,o.session(sid)?.queuedMessages.find(q=>q.queueId===id)?.attachments);
    const words=draft.paths.length?draft.text:text;
    const before=o.composer()?.queueDraftSnapshot?.();
    const ok=await removeNative(sid,id);
    if(ok===false){o.toast('Already sending — too late to edit.');return;}
    const composer=o.composer();const now=composer?.queueDraftSnapshot?.();
    // No answer (it may be gone already), another chat on screen, or something typed meanwhile: hand the words
    // back to that chat's own box rather than lose them or write over what is there.
    if(ok===null||(now&&(now.sessionId!==sid||now.revision!==before?.revision))){composer?.returnToDraft(sid,words,draft.paths);return;}
    if(draft.paths.length)composer?.fillDraft(words,draft.paths);else composer?.fillDraft(words);return;
   }
   const item=o.session(sid)?.queuedMessages.find(q=>q.queueId===id);
   const epoch=(item as {sendEpoch?:string}|undefined)?.sendEpoch;
   const outcome=await edits.edit(sid,id,epoch);
   if(outcome==='edited')return;
   if(outcome==='unknown')o.toast({message:QUEUE_EDIT_UNSURE,durationMs:15000,actions:[{label:'Try again',onClick:()=>{void edits.edit(sid,id,epoch).then(r=>o.toast(r==='edited'?QUEUE_EDIT_DONE:QUEUE_EDIT_UNSURE));}}]});
   else o.toast(outcome==='draft-busy'?DRAFT_IN_THE_WAY:outcome==='draft-changed'?'Your draft changed. It was not overwritten.':'The queued message could not be edited.');
  },
  sendNow: async (sid: string,id: string) => {
   if(refusedWhileDisconnected())return;
   if(id.startsWith(UNSENT_PREFIX)){await sendKept(sid,id);return;}
   if(o.provider(sid)==='native'){const ok=await window.claude.native.queueSendNow(sid,id).catch(()=>null);if(ok===false)tooLate(sid,QUEUE_TOO_LATE.send);else if(ok!==true)failure(sid,'native queueSendNow not confirmed');return;}
   try{const r=await action(sid,{kind:'send-now',itemId:id});if(r.status==='rejected'&&r.reason==='not-waiting'){tooLate(sid,QUEUE_TOO_LATE.send);return;}if(r.status!=='done')throw Error('message'in r?r.message:'Send now was not confirmed.');}catch(e){failure(sid,e);}
  },
 };
}
