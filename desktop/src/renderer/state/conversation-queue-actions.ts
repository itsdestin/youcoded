import type { ChatAction, SessionChatState } from './chat-types';
import type { InputBarHandle } from '../components/InputBar';
import type { ToastAction } from '../components/ui/Toast';
import { createQueuedEditActions } from './queued-edit-actions';
import { queueEditStorage } from './queue-transfer-storage';
import { RESTORE_UNSENT_EVENT } from './submit-outgoing';
import { nativeQueuedDraft } from '../components/native-send';
import { raiseNotice } from './raise-notice';
import { QUEUE_ACTION_UNSURE, QUEUE_TOO_LATE } from '../utils/notice-words';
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
 // Antigravity never reaches here: its waiting rows have no Cancel / Edit / Send now.
 // Not a failure to confirm: the computer answered that the message already left the queue. Same place (the chat's strip), true words.
 const tooLate = (sid: string, words: string) => raiseNotice(sid,'warn','queue-action-unconfirmed',words);
 // Takes the row down unless the computer never answered. False = it was already on its way (or the chat is gone).
 const removeNative = async (sid: string, id: string): Promise<boolean | null> => {
   let ok: boolean;
   try { ok = await window.claude.native.queueRemove(sid,id); } catch (e) { failure(sid,e); return null; }
   o.dispatch({type:'QUEUED_MESSAGE_REMOVED',sessionId:sid,queueId:id});
   return ok;
 };
 // Each refuses while disconnected: the bridge would hold the press and run it on reconnect, long after.
 return {
  cancel: async (sid: string,id: string) => {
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
   if(refusedWhileDisconnected())return;
   if(o.provider(sid)==='native'){
    // Words or files, in this chat's box: the queued ones must not join a half-written message.
    const before=o.composer()?.queueDraftSnapshot();
    if(before&&(before.sessionId!==sid||!before.empty)){o.toast('Finish or clear your current draft first.');return;}
    // The strip's text has file paths joined in front: split them so files return as chips.
    const draft=nativeQueuedDraft(text,o.session(sid)?.queuedMessages.find(q=>q.queueId===id)?.attachments);
    const ok=await removeNative(sid,id);if(ok===null)return;if(!ok){o.toast('Already sending — too late to edit.');return;}
    // The answer can be slow: another chat shown or new typing by now means merging into this chat's own draft.
    const now=o.composer()?.queueDraftSnapshot();
    if(now&&(now.sessionId!==sid||!now.empty)){o.composer()?.returnToDraft(sid,draft.paths.length?draft.text:text,draft.paths);return;}
    if(draft.paths.length)o.composer()?.fillDraft(draft.text,draft.paths);else o.composer()?.fillDraft(text);return;
   }
   const item=o.session(sid)?.queuedMessages.find(q=>q.queueId===id);
   const epoch=(item as {sendEpoch?:string}|undefined)?.sendEpoch;
   const outcome=await edits.edit(sid,id,epoch);
   if(outcome==='edited')return;
   if(outcome==='unknown')o.toast({message:'Edit transfer was not confirmed. Your draft and host copy have been kept.',durationMs:15000,actions:[{label:'Try again',onClick:()=>{void edits.edit(sid,id,epoch).then(r=>o.toast(r==='edited'?'Edit transfer confirmed.':'Edit is still unconfirmed; review the draft and queue.'));}}]});
   else o.toast(outcome==='draft-busy'||outcome==='draft-changed'?'Your draft changed. It was not overwritten.':'The queued message could not be edited.');
  },
  sendNow: async (sid: string,id: string) => {
   if(refusedWhileDisconnected())return;
   if(o.provider(sid)==='native'){const ok=await window.claude.native.queueSendNow(sid,id).catch(()=>null);if(ok===false)tooLate(sid,QUEUE_TOO_LATE.send);else if(ok!==true)failure(sid,'native queueSendNow not confirmed');return;}
   try{const r=await action(sid,{kind:'send-now',itemId:id});if(r.status==='rejected'&&r.reason==='not-waiting'){tooLate(sid,QUEUE_TOO_LATE.send);return;}if(r.status!=='done')throw Error('message'in r?r.message:'Send now was not confirmed.');}catch(e){failure(sid,e);}
  },
 };
}
