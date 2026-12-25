import type { ConversationQueueAction } from '../../shared/conversation-queue-channel-types';
type Request = Extract<ConversationQueueAction,{kind:'enqueue'}>;
const prefix=(sessionId:string)=>'youcoded:pending-queue-send:'+encodeURIComponent(sessionId)+':';
const key=(sessionId:string,request:Request)=>prefix(sessionId)+request.payload.sendId;
/** Persist BEFORE IPC: a lost reply or reload must not give the same draft a new send id. */
export function pendingQueueSend(sessionId:string,text?:string,files?:string[],inFlight?:ReadonlySet<string>): Request | undefined {
 const storage=window.localStorage;if(!storage)return;
 const requests:Request[]=[];
 for(let n=0;n<storage.length;n++){
  const k=storage.key(n);if(!k?.startsWith(prefix(sessionId)))continue;
  let r:Request|undefined;try{r=JSON.parse(storage.getItem(k)!) as Request;}catch{r=undefined;}
  // Skip an unreadable saved send, never throw: it would refuse every later message.
  if(!r||r.kind!=='enqueue'||typeof r.queueId!=='string'||typeof r.payload?.sendEpoch!=='string'||typeof r.payload.sendId!=='string'||typeof r.payload.originalText!=='string'||!Array.isArray(r.payload.attachments))continue;
  // A send still in flight is a separate intent, not a lost reply.
  if(!inFlight?.has(r.payload.sendId))requests.push(r);
 }
 // Reuse a saved request only for the SAME draft (same sendId, so no double delivery); a
 // different one must not wait on it.
 return requests.find(r=>r.payload.originalText===text&&JSON.stringify(r.payload.attachments)===JSON.stringify(files));
}
/** Every saved unanswered send; unreadable rows are skipped. */
export function allPendingQueueSends(): Array<{ sessionId: string; request: Request }> {
 const storage=window.localStorage;if(!storage)return [];
 const out: Array<{ sessionId: string; request: Request }> = [];
 for(let n=0;n<storage.length;n++){
  const k=storage.key(n);const m=k?.match(/^youcoded:pending-queue-send:([^:]*):/);if(!m)continue;
  try{const r=JSON.parse(storage.getItem(k!)!) as Request;if(r?.kind==='enqueue'&&typeof r.payload?.sendId==='string')out.push({sessionId:decodeURIComponent(m[1]),request:r});}catch{/* skipped */}
 }
 return out;
}
export function savePendingQueueSend(sessionId:string,request:Request):void {window.localStorage.setItem(key(sessionId,request),JSON.stringify(request));}
export function clearPendingQueueSend(sessionId:string,request:Request):void {
 // A late acknowledgement must not clear a newer request.
 if(window.localStorage.getItem(key(sessionId,request))===JSON.stringify(request))window.localStorage.removeItem(key(sessionId,request));
}
