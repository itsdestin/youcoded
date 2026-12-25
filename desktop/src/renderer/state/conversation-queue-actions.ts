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
import { QUEUE_ACTION_UNSURE } from '../utils/notice-words';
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
   if(o.provider(sid)==='native'){const ok=await window.claude.native.queueRemove(sid,id);o.dispatch({type:'QUEUED_MESSAGE_REMOVED',sessionId:sid,queueId:id});if(!ok)failure(sid,'native queueRemove: already sending');return;}
   try{const kind=o.session(sid)?.queuedMessages.find(q=>q.queueId===id)?.status==='uncertain'?'dismiss':'remove';const r=await action(sid,{kind,itemId:id});if(r.status!=='done')throw Error('message'in r?r.message:'Queue removal was not confirmed.');
    // A dismissed unconfirmed message goes back into this screen's empty message box.
    if(r.restore){const detail:{sessionId:string;text:string;paths:string[];restored?:boolean}={sessionId:sid,text:r.restore.text,paths:[...r.restore.attachments]};window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT,{detail}));
     // The box holds a draft (never overwritten): keep the words reachable.
     if(!detail.restored&&r.restore.text.trim()){void navigator.clipboard?.writeText(r.restore.text).catch(()=>{});o.toast('Your message box wasn\'t empty, so the dismissed message was copied to the clipboard.');}}}catch(e){failure(sid,e);}
  },
  edit: async (sid: string,id: string,text: string) => {
   if(id.startsWith(UNSENT_PREFIX)){
    const row=unsentRow(sid,id); if(!row)return;
    const detail:{sessionId:string;text:string;paths:string[];restored?:boolean}={sessionId:sid,text:row.text,paths:[...row.attachments]};window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT,{detail}));
    if(detail.restored)await forgetUnsent(sid,id);else o.toast('Finish or clear your current draft first.');
    return;
   }
   if(o.provider(sid)==='native'){
    if(o.composer()?.hasDraft()){o.toast('Finish or clear your current draft first.');return;}
    // The strip's text has file paths joined in front: split them so files return as chips.
    const draft=nativeQueuedDraft(text,o.session(sid)?.queuedMessages.find(q=>q.queueId===id)?.attachments);
    const ok=await window.claude.native.queueRemove(sid,id);o.dispatch({type:'QUEUED_MESSAGE_REMOVED',sessionId:sid,queueId:id});if(!ok){o.toast('Already sending — too late to edit.');return;}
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
   if(id.startsWith(UNSENT_PREFIX)){await sendKept(sid,id);return;}
   if(o.provider(sid)==='native'){const ok=await window.claude.native.queueSendNow(sid,id).catch(()=>null);if(ok!==true)failure(sid,'native queueSendNow not confirmed');return;}
   try{const r=await action(sid,{kind:'send-now',itemId:id});if(r.status!=='done')throw Error('message'in r?r.message:'Send now was not confirmed.');}catch(e){failure(sid,e);}
  },
 };
}
