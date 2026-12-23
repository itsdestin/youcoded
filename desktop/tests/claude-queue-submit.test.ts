// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
beforeEach(()=>Object.defineProperty(window,'localStorage',{value:queueBrowserStorage(),configurable:true}));
import { sendToClaudeCode, settleSavedQueueSends, RESTORE_UNSENT_EVENT } from '../src/renderer/state/submit-outgoing';
import { pendingQueueSend } from '../src/renderer/state/pending-queue-send';
import { announce } from '../src/renderer/utils/announce';
vi.mock('../src/renderer/utils/announce',()=>({announce:vi.fn()}));
afterEach(()=>{delete(window as any).claude;window.localStorage.clear();vi.mocked(announce).mockClear();});
describe('host queued Claude submission',()=>{
 it('draws an idle send at once as a queue bubble, takes it down if the queue refuses, and never draws a slash command',async()=>{
  let refuse=false;const action=vi.fn(async(_sid:string,a:any)=>a.kind==='identity'?{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}}:refuse?{status:'rejected',message:'Queue full'}:{status:'queued',identity:{queueId:'root',sendEpoch:'epoch'},itemId:'item',sendId:a.payload.sendId});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const dispatch=vi.fn();
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'hi',content:'hi',paths:[],dispatch,drawNow:true});
  // Drawn before the queue has answered anything.
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({type:'USER_PROMPT',content:'hi',sendTransport:'queue'}));
  await vi.waitFor(()=>expect(action).toHaveBeenCalledTimes(2));
  expect(dispatch.mock.calls.some(([a])=>a.type==='SEND_DISCARD')).toBe(false);
  refuse=true;const refused=vi.fn();
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'no room',content:'no room',paths:[],dispatch:refused,drawNow:true});
  await vi.waitFor(()=>expect(refused).toHaveBeenCalledWith(expect.objectContaining({type:'SEND_DISCARD'})));
  const slash=vi.fn();sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'/compact',content:'/compact',paths:[],dispatch:slash,drawNow:true});
  expect(slash).not.toHaveBeenCalled();
 });
 it('captures root/epoch once, preserves original text/files and draws no premature or transformed-wire bubble',async()=>{
  const dispatch=vi.fn(),sendInput=vi.fn();const action=vi.fn(async(_sid:string,a:any)=>a.kind==='identity'?{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}}:{status:'queued',identity:{queueId:'root',sendEpoch:'epoch'},itemId:'item',sendId:a.payload.sendId});
  (window as any).claude={session:{queue:{action},sendInput}};
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'sanitized',originalText:'é\nexact @file',content:'display',paths:['/tmp/image'],dispatch});
  await vi.waitFor(()=>expect(action).toHaveBeenCalledTimes(2));
  expect(action.mock.calls[1][1]).toMatchObject({queueId:'root',payload:{sendEpoch:'epoch',originalText:'é\nexact @file',attachments:['/tmp/image'],displayContent:'display'}});
  expect(dispatch).not.toHaveBeenCalled();expect(sendInput).not.toHaveBeenCalled();
 });
 it('keeps identical rapid user intents distinct while the first enqueue acknowledgement is pending',async()=>{
  const requests:any[]=[];const releases:(()=>void)[]=[];
  const action=vi.fn(async(_sid:string,a:any)=>{if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};requests.push(structuredClone(a));await new Promise<void>(r=>releases.push(r));return{status:'queued'};});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const outgoing={sessionId:'rapid',provider:'claude' as const,ptyText:'hi',content:'hi',paths:[],dispatch:vi.fn()};
  sendToClaudeCode(outgoing);await vi.waitFor(()=>expect(requests).toHaveLength(1));
  sendToClaudeCode(outgoing);await vi.waitFor(()=>expect(requests).toHaveLength(2));
  const ids=requests.map(r=>r.payload.sendId);
  releases.forEach(r=>r());await vi.waitFor(()=>expect(pendingQueueSend('rapid')).toBeUndefined());
  expect(new Set(ids).size).toBe(2);
 });
 it('persists an uncertain enqueue across renderer reload and retries the identical root epoch send ID and files',async()=>{
  const requests:any[]=[];const action=vi.fn(async(_sid:string,a:any)=>{if(a.kind==='identity')return{status:'identity',identity:{queueId:'original-root',sendEpoch:'original-epoch'}};requests.push(structuredClone(a));if(requests.length===1)throw Error('lost ack');return{status:'queued'};});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const outgoing={sessionId:'s',provider:'claude' as const,ptyText:'exact',content:'display',paths:['/tmp/image'],dispatch:vi.fn()};sendToClaudeCode(outgoing);
  await vi.waitFor(()=>expect(requests).toHaveLength(1));expect(pendingQueueSend('s','exact',['/tmp/image'])?.payload.sendEpoch).toBe('original-epoch');
  vi.resetModules();const reloaded=await import('../src/renderer/state/submit-outgoing');reloaded.sendToClaudeCode(outgoing);
  await vi.waitFor(()=>expect(requests).toHaveLength(2));expect(requests[1]).toEqual(requests[0]);expect(action.mock.calls.filter(([,a])=>a.kind==='identity')).toHaveLength(1);
  await vi.waitFor(()=>expect(pendingQueueSend('s','exact',['/tmp/image'])).toBeUndefined());
 });
 it('a different message is not held back by an earlier unconfirmed one, which is then settled by asking the queue',async()=>{
  // A lost first answer must not make the phone refuse every other message.
  const enqueues:any[]=[];let lookups=0;
  const action=vi.fn(async(_sid:string,a:any)=>{
   if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};
   if(a.kind==='lookup'){lookups++;return{status:'lookup',identity:{queueId:'root',sendEpoch:'epoch'},found:true};}
   enqueues.push(a);if(enqueues.length===1)throw Error('lost ack');return{status:'queued'};});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'first',content:'first',paths:[],dispatch:vi.fn()});
  await vi.waitFor(()=>expect(pendingQueueSend('s','first',[])).toBeDefined());
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'second',content:'second',paths:[],dispatch:vi.fn()});
  await vi.waitFor(()=>expect(enqueues.map(e=>e.payload.originalText)).toEqual(['first','second']));
  await vi.waitFor(()=>expect(lookups).toBe(1));
  expect(pendingQueueSend('s','first',[])).toBeUndefined();     // the queue had it: forgotten, nothing restored
 });
 it('an earlier message the queue never got comes back to the empty message box, and only then is forgotten',async()=>{
  const action=vi.fn(async(_sid:string,a:any)=>{
   if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};
   if(a.kind==='lookup')return{status:'lookup',identity:{queueId:'root',sendEpoch:'epoch'},found:false};
   throw Error('lost ack');});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const { settleSavedQueueSends, RESTORE_UNSENT_EVENT }=await import('../src/renderer/state/submit-outgoing');
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'lost words',content:'lost words',paths:[],dispatch:vi.fn()});
  await vi.waitFor(()=>expect(pendingQueueSend('s','lost words',[])).toBeDefined());
  let boxEmpty=false;const restored:string[]=[];
  const listener=(e:Event)=>{const d=(e as CustomEvent).detail;if(!boxEmpty)return;restored.push(d.text);d.restored=true;};
  window.addEventListener(RESTORE_UNSENT_EVENT,listener);
  try{
   await settleSavedQueueSends();
   expect(pendingQueueSend('s','lost words',[])).toBeDefined();  // box busy: kept, never lost
   boxEmpty=true;await settleSavedQueueSends();
   expect(restored).toEqual(['lost words']);
   expect(pendingQueueSend('s','lost words',[])).toBeUndefined();
  }finally{window.removeEventListener(RESTORE_UNSENT_EVENT,listener);}
 });
 it('with no answer from the computer, a saved send is left exactly as it was',async()=>{
  const action=vi.fn(async(_sid:string,a:any)=>{if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};throw Error('no connection');});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const { settleSavedQueueSends }=await import('../src/renderer/state/submit-outgoing');
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'kept',content:'kept',paths:[],dispatch:vi.fn()});
  await vi.waitFor(()=>expect(pendingQueueSend('s','kept',[])).toBeDefined());
  await settleSavedQueueSends();
  expect(pendingQueueSend('s','kept',[])).toBeDefined();
 });
 it.each([
  ['a computer older than the lookup', { status: 'rejected', message: 'Invalid queue action.' }],
  ['a conversation whose queue is not set up again yet', { status: 'unavailable' }],
 ])('when %s cannot say, a saved send is kept and its words are not put back',async(_why,answer)=>{
  // Putting the words back clears the saved send, and with it the id that stops the same words arriving twice.
  const action=vi.fn(async(_sid:string,a:any)=>{if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};
   if(a.kind==='lookup')return answer;throw Error('lost ack');});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const { settleSavedQueueSends, RESTORE_UNSENT_EVENT }=await import('../src/renderer/state/submit-outgoing');
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'maybe sent',content:'maybe sent',paths:[],dispatch:vi.fn()});
  await vi.waitFor(()=>expect(pendingQueueSend('s','maybe sent',[])).toBeDefined());
  const restored:string[]=[];const listener=(e:Event)=>{const d=(e as CustomEvent).detail;restored.push(d.text);d.restored=true;};
  window.addEventListener(RESTORE_UNSENT_EVENT,listener);
  try{
   await settleSavedQueueSends();
   expect(restored).toEqual([]);
   expect(pendingQueueSend('s','maybe sent',[])).toBeDefined();
  }finally{window.removeEventListener(RESTORE_UNSENT_EVENT,listener);}
 });
 it('never falls back to CR or creates a pending transcript bubble after an uncertain enqueue',async()=>{
  const dispatch=vi.fn(),sendInput=vi.fn();const action=vi.fn(async(_sid:string,a:any)=>{if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};throw Error('receipt lost');});
  (window as any).claude={session:{queue:{action},sendInput}};
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'keep',content:'keep',paths:[],dispatch});
  await vi.waitFor(()=>expect(action).toHaveBeenCalledTimes(2));
  expect(sendInput).not.toHaveBeenCalled();
  // No bubble waiting for a transcript echo; nobody took the words back, so they stay as an unconfirmed message.
  await vi.waitFor(()=>expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({type:'UNSENT_RETAINED',note:'unsure'})));
  expect(dispatch.mock.calls.some(([a])=>a.type==='USER_PROMPT')).toBe(false);
 });
 it('waits out a queue that is not ready yet instead of refusing the message',async()=>{
  // The helper inside Claude Code catching up after the computer wakes answered "not ready" once, and that one answer refused the send.
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  try{
   let asks=0;const action=vi.fn(async(_sid:string,a:any)=>a.kind==='identity'?(++asks<3?{status:'unknown',message:'The queue connection is no longer ready.',retryable:true}:{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}}):{status:'queued',identity:{queueId:'root',sendEpoch:'epoch'},itemId:'item',sendId:a.payload.sendId});
   (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};const dispatch=vi.fn();
   sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'after waking',content:'after waking',paths:[],dispatch,drawNow:true});
   await vi.advanceTimersByTimeAsync(2500);
   await vi.waitFor(()=>expect(action.mock.calls.some(([,a])=>a.kind==='enqueue')).toBe(true));
   expect(dispatch.mock.calls.some(([a])=>a.type==='SEND_DISCARD')).toBe(false);expect(announce).not.toHaveBeenCalled();
  }finally{vi.useRealTimers();}
 });
 it('says so in plain words when the queue stays not ready, and gives the words back',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  try{
   const action=vi.fn(async()=>({status:'rejected',message:'Conversation queue is still starting.',retryable:true}));
   (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};const dispatch=vi.fn();const restored=vi.fn();
   const { RESTORE_UNSENT_EVENT }=await import('../src/renderer/state/submit-outgoing');window.addEventListener(RESTORE_UNSENT_EVENT,restored);
   try{
    sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'stuck',content:'stuck',paths:[],dispatch,drawNow:true});
    await vi.advanceTimersByTimeAsync(12000);
    await vi.waitFor(()=>expect(announce).toHaveBeenCalledWith("Claude Code isn't answering in this chat yet. Your message wasn't sent."));
    expect(restored).toHaveBeenCalledTimes(1);expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({type:'SEND_DISCARD'}));
    expect(action.mock.calls.length).toBeGreaterThan(5);expect(action.mock.calls.every(([,a]:any)=>a.kind==='identity')).toBe(true);
   }finally{window.removeEventListener(RESTORE_UNSENT_EVENT,restored);}
  }finally{vi.useRealTimers();}
 });
 it('an unreadable saved send never blocks later messages in the conversation',async()=>{
  window.localStorage.setItem('youcoded:pending-queue-send:s:broken','{not json');
  window.localStorage.setItem('youcoded:pending-queue-send:s:odd',JSON.stringify({kind:'enqueue',queueId:'root'}));
  const action=vi.fn(async(_sid:string,a:any)=>a.kind==='identity'?{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}}:{status:'queued',identity:{queueId:'root',sendEpoch:'epoch'},itemId:'item',sendId:a.payload.sendId});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'still works',content:'still works',paths:[],dispatch:vi.fn()});
  await vi.waitFor(()=>expect(action.mock.calls.some(([,a])=>a.kind==='enqueue'&&a.payload.originalText==='still works')).toBe(true));
  expect(announce).not.toHaveBeenCalled();
 });
 it('answers a lasting refusal at once instead of waiting',async()=>{
  const action=vi.fn(async()=>({status:'rejected',message:'Queue already bound to another live incarnation'}));
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'x',content:'x',paths:[],dispatch:vi.fn()});
  await vi.waitFor(()=>expect(announce).toHaveBeenCalledWith("This chat couldn't take your message. Your message wasn't sent."));
  expect(action).toHaveBeenCalledTimes(1);
 });
 it('sends pressed while the queue is catching up share one wait and go out in order',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  try{
   let ready=false;const order:string[]=[];
   const action=vi.fn(async(_sid:string,a:any)=>{if(a.kind==='identity')return ready?{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}}:{status:'unknown',message:'not yet',retryable:true};order.push(a.payload.originalText);return{status:'queued',identity:{queueId:'root',sendEpoch:'epoch'},itemId:'i',sendId:a.payload.sendId};});
   (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
   sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'one',content:'one',paths:[],dispatch:vi.fn()});
   sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'two',content:'two',paths:[],dispatch:vi.fn()});
   await vi.advanceTimersByTimeAsync(2500);
   const asked=action.mock.calls.length;ready=true;
   await vi.advanceTimersByTimeAsync(1500);
   await vi.waitFor(()=>expect(order).toEqual(['one','two']));
   expect(asked).toBeLessThanOrEqual(3); // one shared wait asking once a second, not one per press
  }finally{vi.useRealTimers();}
 });
 it('a refused send the message box does not take back stays on screen as a did-not-send message with its files',async()=>{
  // Moved on to another chat or started the next draft: nobody restores the words.
  const action=vi.fn(async(_sid:string,a:any)=>a.kind==='identity'?{status:'rejected',message:'Conversation not ready'}:{status:'queued'});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const dispatch=vi.fn();
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'keep me',content:'/tmp/a keep me',paths:['/tmp/a'],dispatch});
  await vi.waitFor(()=>expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({type:'UNSENT_RETAINED',content:'/tmp/a keep me',attachments:['/tmp/a'],note:'not-sent'})));
 });
 it('a refused send is not asked for again under its old request: the next press gets a fresh identity',async()=>{
  // The queue never took it, so reusing the saved id would refuse the same words forever.
  let epoch=0;const action=vi.fn(async(_sid:string,a:any)=>a.kind==='identity'
   ?{status:'identity',identity:{queueId:'root',sendEpoch:'e'+(++epoch)}}
   :a.payload.sendEpoch==='e1'?{status:'rejected',message:'Conversation identity changed.'}:{status:'queued'});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const outgoing={sessionId:'s',provider:'claude' as const,ptyText:'again',content:'again',paths:[],dispatch:vi.fn()};
  sendToClaudeCode(outgoing);
  await vi.waitFor(()=>expect(outgoing.dispatch).toHaveBeenCalledWith(expect.objectContaining({type:'UNSENT_RETAINED'})));
  expect(pendingQueueSend('s','again',[])).toBeUndefined();
  sendToClaudeCode(outgoing);
  await vi.waitFor(()=>expect(action.mock.calls.map(([,a])=>a.kind)).toEqual(['identity','enqueue','identity','enqueue']));
 });
 it('a passing refusal after a lost answer keeps the saved send, so the next press cannot queue it twice',async()=>{
  // First answer lost (the computer may hold it), then "queue is still starting": a new id would deliver it twice.
  const requests:any[]=[];vi.spyOn(console,'warn').mockImplementation(()=>{});
  const action=vi.fn(async(_sid:string,a:any)=>{
   if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};
   if(a.kind==='lookup')return{status:'unavailable'};
   requests.push(structuredClone(a));
   if(requests.length===1)throw Error('lost ack');
   if(requests.length===2)return{status:'rejected',message:'Conversation queue is still starting.',retryable:true};
   return{status:'queued'};});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const outgoing={sessionId:'s',provider:'claude' as const,ptyText:'once',content:'once',paths:[],dispatch:vi.fn()};
  sendToClaudeCode(outgoing);await vi.waitFor(()=>expect(outgoing.dispatch).toHaveBeenCalledTimes(1));
  sendToClaudeCode(outgoing);await vi.waitFor(()=>expect(outgoing.dispatch).toHaveBeenCalledTimes(2));
  expect(pendingQueueSend('s','once',[])?.payload.sendId).toBe(requests[0].payload.sendId);
  // The earlier attempt may have arrived, so nothing may claim this one "wasn't sent".
  expect(outgoing.dispatch.mock.calls[1][0]).toMatchObject({type:'UNSENT_RETAINED',note:'unsure'});
  expect(announce).not.toHaveBeenCalled();
  sendToClaudeCode(outgoing);await vi.waitFor(()=>expect(requests).toHaveLength(3));
  expect(requests[2]).toEqual(requests[0]);
 });
 it('a lasting refusal after a lost answer drops the old request but still does not claim it was not sent',async()=>{
  let enqueues=0;vi.spyOn(console,'warn').mockImplementation(()=>{});
  const action=vi.fn(async(_sid:string,a:any)=>{
   if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};
   if(a.kind==='lookup')return{status:'unavailable'};
   if(++enqueues===1)throw Error('lost ack');
   return{status:'rejected',message:'Conversation identity changed.'};});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const outgoing={sessionId:'s',provider:'claude' as const,ptyText:'old',content:'old',paths:[],dispatch:vi.fn()};
  sendToClaudeCode(outgoing);await vi.waitFor(()=>expect(outgoing.dispatch).toHaveBeenCalledTimes(1));
  sendToClaudeCode(outgoing);await vi.waitFor(()=>expect(outgoing.dispatch).toHaveBeenCalledTimes(2));
  expect(pendingQueueSend('s','old',[])).toBeUndefined();
  expect(outgoing.dispatch.mock.calls[1][0]).toMatchObject({type:'UNSENT_RETAINED',note:'unsure'});
  expect(announce).not.toHaveBeenCalled();
 });
 it('an unconfirmed send kept as a message is not also put back in the message box by the later check',async()=>{
  const action=vi.fn(async(_sid:string,a:any)=>{
   if(a.kind==='identity')return{status:'identity',identity:{queueId:'root',sendEpoch:'epoch'}};
   if(a.kind==='lookup')return{status:'lookup',identity:{queueId:'root',sendEpoch:'epoch'},found:false};
   throw Error('lost ack');});
  (window as any).claude={session:{queue:{action},sendInput:vi.fn()}};
  const dispatch=vi.fn();
  sendToClaudeCode({sessionId:'s',provider:'claude',ptyText:'maybe',content:'maybe',paths:[],dispatch});
  await vi.waitFor(()=>expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({type:'UNSENT_RETAINED',note:'unsure'})));
  const restored=vi.fn();window.addEventListener(RESTORE_UNSENT_EVENT,restored);
  try{await settleSavedQueueSends();}finally{window.removeEventListener(RESTORE_UNSENT_EVENT,restored);}
  expect(restored).not.toHaveBeenCalled();
  expect(pendingQueueSend('s','maybe',[])).toBeUndefined();
 });
});

describe('a refusal with a known reason says it', () => {
 it('names the file problem instead of the general sentence', async () => {
  for (const [reason, words] of [
   ['too-many-files', "Too many files at once (32 at most). Your message wasn't sent."],
   ['file-too-large', "A file is too large to send (32 MB at most). Your message wasn't sent."],
   ['file-unreadable', "A file couldn't be read. Your message wasn't sent."],
  ]) {
   vi.mocked(announce).mockClear(); vi.spyOn(console, 'warn').mockImplementation(() => {});
   const action = vi.fn(async (_s: string, a: any) => a.kind === 'identity'
    ? { status: 'identity', identity: { queueId: 'root', sendEpoch: 'epoch' } }
    : { status: 'rejected', message: 'technical text', reason });
   (window as any).claude = { session: { queue: { action }, sendInput: vi.fn() } };
   sendToClaudeCode({ sessionId: 's', provider: 'claude', ptyText: reason, content: reason, paths: [], dispatch: vi.fn() });
   await vi.waitFor(() => expect(announce).toHaveBeenCalledWith(words));
  }
 });
});
