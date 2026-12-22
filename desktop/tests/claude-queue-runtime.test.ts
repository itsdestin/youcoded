import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { ClaudeQueue } from '../src/main/claude-queue';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ClaudeQueueRuntime } from '../src/main/claude-queue-runtime';
import type { ClaudeQueueTransport } from '../src/main/claude-queue-transport';
import type { QueueInputBlock } from '../src/main/session-screens';
const roots: string[] = [];
function deferred() { let resolve!: () => void; const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve}; }
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
async function fixture(opts: { inputBlock?: (id: string) => QueueInputBlock | null; working?: () => boolean; boxDraft?: () => string | null; clearConfirmMs?: number; clearSettleMs?: number; settleStopMs?: number; stoppedBeforeReply?: (id: string, uuid: string) => void } = {}) {
 const root = await mkdtemp(join(tmpdir(), 'queue-runtime-')); roots.push(root);
 const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: vi.fn(), setQueueInitializer: vi.fn(), isReady: ():boolean => true, executeQueueClear: vi.fn(async () => ({ status: 'accepted', requestId: 'clear', claudeSessionId: 'new-conversation' })) });
 const manager = { getSession: () => ({ id: 's', cwd: root, provider: 'claude' }), sendInput: vi.fn((_id: string, _text: string) => true), queueWorkerCommand: vi.fn(async (_id: string, command: {type:string}) => ({ status: command.type==='queue-acquire'?'owned':['queue-release','queue-abandon'].includes(command.type)?'released':'revoked' })) };
 const publish = vi.fn(); const noteSend = vi.fn(); let safe = false;
 const runtime = new ClaudeQueueRuntime({ userDataRoot: () => root, bridge: bridge as any, manager: manager as any, inputSafe: () => safe, ...(opts.inputBlock ? { inputBlock: opts.inputBlock } : {}), working: opts.working ?? (() => false), boxDraft: opts.boxDraft ?? (() => ''), ...(opts.settleStopMs ? { settleStopMs: opts.settleStopMs } : {}), ...(opts.stoppedBeforeReply ? { stoppedBeforeReply: opts.stoppedBeforeReply } : {}), ...(opts.clearConfirmMs ? { clearConfirmMs: opts.clearConfirmMs } : {}), ...(opts.clearSettleMs ? { clearSettleMs: opts.clearSettleMs } : {}), publish, noteSend });
 bridge.emit('native-ready', 's', 'inc'); bridge.emit('state', 's', { claudeSessionId: 'conversation', turnId: null });
 await vi.waitFor(async () => expect((await runtime.action('s', { kind: 'identity' })).status).toBe('identity'));
 return { root, bridge, manager, runtime, publish, noteSend, safe: () => { safe = true; }, setSafe: (v: boolean) => { safe = v; } };
}
describe('instance-owned Claude queue runtime', () => {
 it('shows a stalled idle send in the strip after a short while, and says when the terminal box is busy', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
   const f=await fixture(); f.safe(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
   await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'slow',originalText:'hi',displayContent:'hi',attachments:[]}});
   expect(f.publish.mock.lastCall?.[1]).toMatchObject({queue:[]});
   await vi.advanceTimersByTimeAsync(9000);
   expect(f.publish.mock.lastCall?.[1]).toMatchObject({queue:[expect.objectContaining({sendId:'slow'})]});
   const transport=f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;
   await transport.offer('s','inc',{boundaryId:'idle',boundarySeq:1,conversationId:'conversation',turnId:null,kind:'idle',expiresAt:Date.now()+10000,composerBusy:true});
   expect(f.publish.mock.lastCall?.[1]).toMatchObject({queue:[expect.objectContaining({sendId:'slow',notice:expect.stringMatching(/message box in the terminal/)})]});
   await f.runtime.close();
  } finally { vi.useRealTimers(); }
 });
 it('keeps an idle send out of the strip through a brief busy reading, and keeps it in the strip once moved there', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
   const f=await fixture(); f.safe(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
   const send=(sendId:string)=>f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId,originalText:sendId,displayContent:sendId,attachments:[]}});
   const last=()=>f.publish.mock.lastCall?.[1] as {queue:{sendId?:string}[];sending?:string[]};
   await send('a');
   expect(last()).toMatchObject({queue:[],sending:['a']});
   // The terminal reads as not ready for a moment; a second send (not idle, so listed) makes the host publish meanwhile.
   f.setSafe(false); await send('b');
   expect(last().queue.map(q=>q.sendId)).toEqual(['b']);
   expect(last().sending).toEqual(['a']);
   // The reason outlasted the grace: now the strip lists it.
   await vi.advanceTimersByTimeAsync(2100);
   expect(last().queue.map(q=>q.sendId)).toEqual(['a','b']);
   // Ready again: it does not hop back to a hidden bubble.
   f.setSafe(true); await send('c');
   expect(last().queue.map(q=>q.sendId)).toEqual(['a','b','c']);
   await f.runtime.close();
  } finally { vi.useRealTimers(); }
 });
 it('shows an idle send in the strip at once when a question is waiting, without the grace', async () => {
  let block: QueueInputBlock | null = null;
  const f=await fixture({ inputBlock: () => block }); f.safe(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
  const send=(sendId:string)=>f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId,originalText:sendId,displayContent:sendId,attachments:[]}});
  await send('a');
  expect(f.publish.mock.lastCall?.[1]).toMatchObject({queue:[]});
  block='question'; f.setSafe(false); await send('b');
  expect((f.publish.mock.lastCall?.[1] as {queue:{sendId?:string}[]}).queue.map(q=>q.sendId)).toEqual(['a','b']);
  await f.runtime.close();
 });
 it('says whether it ever accepted a send, without sending anything', async () => {
  const f=await fixture(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
  await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'arrived',originalText:'hi',displayContent:'hi',attachments:[]}});
  const enqueues=f.noteSend.mock.calls.length;
  expect(await f.runtime.action('s',{kind:'lookup',queueId:identity.identity.queueId,sendId:'arrived'})).toMatchObject({status:'lookup',found:true,identity:identity.identity});
  expect(await f.runtime.action('s',{kind:'lookup',queueId:identity.identity.queueId,sendId:'never-sent'})).toMatchObject({status:'lookup',found:false});
  expect(await f.runtime.action('s',{kind:'lookup',queueId:'00000000-0000-4000-8000-000000000000',sendId:'arrived'})).toMatchObject({status:'unknown'});
  expect(f.noteSend.mock.calls.length).toBe(enqueues);
  await f.runtime.close();
 });
 it('keeps an idle-ready send quiet until it genuinely waits or becomes unconfirmed', async () => {
  const f=await fixture(); f.safe(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
  await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'quiet',originalText:'hi',displayContent:'hi',attachments:[]}});
  expect(f.publish.mock.lastCall?.[1]).toMatchObject({queue:[]});
  const transport=f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport; await transport.poll('s','inc');
  const pending=transport.offer('s','inc',{boundaryId:'idle',boundarySeq:1,conversationId:'conversation',turnId:null,kind:'idle',expiresAt:Date.now()+10000});
  const staged=await transport.poll('s','inc'); expect(staged.kind).toBe('stage');
  expect(f.publish.mock.lastCall?.[1]).toMatchObject({queue:[]});
  await transport.event('s','inc',{kind:'unknown',attemptId:staged.lease!.attemptId,wireHash:staged.lease!.wireHash}); await pending;
  const row=(f.publish.mock.lastCall?.[1] as {queue:{queueId:string;status:string;content:string;notice?:string}[]}).queue[0];
  expect(row).toMatchObject({status:'uncertain',content:'hi'});
  // The problem is on THIS row as its own sentence, never pasted into the message text.
  expect(row.notice).toMatch(/unconfirmed/i);
  // Dismissing it hands the person's own words back for the message box.
  const dismissing=f.runtime.action('s',{kind:'dismiss',itemId:row.queueId});
  const abandon=await transport.poll('s','inc'); expect(abandon.kind).toBe('abandon');
  await transport.event('s','inc',{kind:'abandoned',attemptId:staged.lease!.attemptId,wireHash:staged.lease!.wireHash});
  expect(await dismissing).toEqual({status:'done',restore:{text:'hi',attachments:[]}});
  await f.runtime.close();
 });
 it('rotates drained full history only on deliberate identity lookup and retires resolved closed namespaces',async()=>{
  const f=await fixture();const old=await f.runtime.action('s',{kind:'identity'});if(old.status!=='identity')throw Error('identity');
  const original=ClaudeQueue.prototype.snapshot;const snapshot=vi.spyOn(ClaudeQueue.prototype,'snapshot').mockImplementation(function(this:ClaudeQueue,id:string){const r=original.call(this,id);r.cancelledCheckouts=Array.from({length:1024},(_,n)=>({checkoutId:'old-'+n,sessionId:'s',draftRevision:0}));return r;});
  let fresh;try{fresh=await f.runtime.action('s',{kind:'identity'});}finally{snapshot.mockRestore();}
  if(fresh.status!=='identity')throw Error('fresh identity');expect(fresh.identity.sendEpoch).not.toBe(old.identity.sendEpoch);
  expect(await f.runtime.action('s',{kind:'enqueue',queueId:old.identity.queueId,payload:{sendEpoch:old.identity.sendEpoch,sendId:'stale',originalText:'old',attachments:[],displayContent:'old'}})).toMatchObject({status:'rejected'});
  const q=await f.runtime.action('s',{kind:'enqueue',queueId:fresh.identity.queueId,payload:{sendEpoch:fresh.identity.sendEpoch,sendId:'new',originalText:'new',attachments:[],displayContent:'new'}});if(q.status!=='queued')throw Error('queued');
  await f.runtime.action('s',{kind:'remove',itemId:q.itemId});await f.runtime.forget('s');
  await expect(readFile(join(f.root,'claude-queues',fresh.identity.queueId+'.json'),'utf8')).rejects.toMatchObject({code:'ENOENT'});await f.runtime.close();
 });
 it('deliberate Stop sends exactly one Escape with an unhealthy bridge without waiting for cleanup', async () => {
  const f=await fixture();vi.spyOn(f.bridge,'isReady').mockReturnValue(false);
  expect(await f.runtime.action('s',{kind:'stop'})).toMatchObject({status:'done'});
  expect(f.manager.sendInput).toHaveBeenCalledExactlyOnceWith('s','\x1b');await f.runtime.close();
 });
 it('send-now waits for classified native cleanup before prioritizing', async () => {
  const f=await fixture();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  const q=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'selected',originalText:'selected',attachments:[],displayContent:'selected'}});if(q.status!=='queued')throw Error('enqueue');
  const transport=f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;
  const barrier=deferred();const revoke=vi.spyOn(transport,'revokeAndWait').mockReturnValue(barrier.promise);const prioritize=vi.spyOn(ClaudeQueue.prototype,'prioritize');
  try {const sending=f.runtime.action('s',{kind:'send-now',itemId:q.itemId});await vi.waitFor(()=>expect(revoke).toHaveBeenCalled());expect(prioritize).not.toHaveBeenCalled();
   barrier.resolve();expect(await sending).toMatchObject({status:'done'});expect(prioritize).toHaveBeenCalledTimes(1);
  }finally{barrier.resolve();revoke.mockRestore();prioritize.mockRestore();await f.runtime.close();}
 });
 it('Send now that still cannot send says why on that message, and says nothing for a reason that passes by itself', async () => {
  let block: QueueInputBlock | null = 'question';
  const f=await fixture({ inputBlock: () => block });const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  const enqueue=async(sendId:string)=>{const q=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId,originalText:sendId,attachments:[],displayContent:sendId}});if(q.status!=='queued')throw Error('enqueue');return q.itemId;};
  const first=await enqueue('first');const second=await enqueue('second');
  const rows=()=>(f.publish.mock.lastCall?.[1] as {queue:{queueId:string;notice?:string}[]}).queue;
  expect(await f.runtime.action('s',{kind:'send-now',itemId:second})).toMatchObject({status:'done'});
  expect(rows().find(r=>r.queueId===second)?.notice).toBe('Waiting for your answer to the question in this chat.');
  expect(rows().find(r=>r.queueId===first)?.notice).toBeUndefined(); // only the message the person pressed
  block='screen';
  expect(await f.runtime.action('s',{kind:'send-now',itemId:first})).toMatchObject({status:'done'});
  expect(rows().find(r=>r.queueId===first)?.notice).toMatch(/terminal has the keyboard/);
  block='updating';
  expect(await f.runtime.action('s',{kind:'send-now',itemId:second})).toMatchObject({status:'done'});
  expect(rows().every(r=>r.notice===undefined)).toBe(true);
  await f.runtime.close();
 });
 it('a Send now note goes away once what blocked it is gone, while the message still waits', async () => {
  let block: QueueInputBlock | null = 'question';
  const f=await fixture({ inputBlock: () => block });const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  const q=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'held',originalText:'held',attachments:[],displayContent:'held'}});if(q.status!=='queued')throw Error('enqueue');
  const rows=()=>(f.publish.mock.lastCall?.[1] as {queue:{queueId:string;notice?:string}[]}).queue;
  await f.runtime.action('s',{kind:'send-now',itemId:q.itemId});
  expect(rows()[0].notice).toMatch(/your answer/);
  block=null;f.safe();          // the question is answered: the screen check now passes
  f.runtime.wake('s');
  await vi.waitFor(()=>expect(rows()[0].notice).toBeUndefined());
  expect(rows()[0].queueId).toBe(q.itemId); // still queued, just no longer claiming a reason that has gone
  await f.runtime.close();
 });
 it('the published queue says how many messages still wait, so a move can wait for them (run 19)', async () => {
  const f = await fixture(); const identity = await f.runtime.action('s', { kind: 'identity' }); if (identity.status !== 'identity') throw Error('identity');
  const p = { sendEpoch: identity.identity.sendEpoch, sendId: 'one', originalText: 'x', attachments: [], displayContent: 'x' };
  expect(await f.runtime.action('s', { kind: 'enqueue', queueId: identity.identity.queueId, payload: p })).toMatchObject({ status: 'queued' });
  expect((f.publish.mock.lastCall?.[1] as { pending?: unknown }).pending).toEqual({ waiting: 1, delivered: 0 });
  await f.runtime.close();
 });
 it('is lazy, receives actual identity and notes durable enqueue without a premature transcript bubble', async () => {
  const f = await fixture(); const identity = await f.runtime.action('s', { kind: 'identity' }); if (identity.status !== 'identity') throw Error('identity');
  const p = { sendEpoch: identity.identity.sendEpoch, sendId: 'one', originalText: 'exact @file', attachments: [], displayContent: 'display' };
  expect(await f.runtime.action('s', { kind: 'enqueue', queueId: identity.identity.queueId, payload: p })).toMatchObject({ status: 'queued' });
  expect(f.noteSend).toHaveBeenCalledWith('s', 'one'); expect(f.publish).toHaveBeenCalledWith('s', expect.objectContaining({ kind: 'queue', queue: [expect.objectContaining({ content: 'display', sendEpoch: p.sendEpoch })] }));
  await f.runtime.close();
 });
 it('lets the chat send again after a Clear that was never confirmed, without sending the old message', async () => {
  const f=await fixture();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  const send=(sendId:string)=>f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId,originalText:sendId,attachments:[],displayContent:sendId}});
  await send('old');
  f.bridge.executeQueueClear.mockResolvedValue({status:'unknown'} as any);
  expect((await f.runtime.action('s',{kind:'clear'})).status).toBe('unknown');
  await send('new');
  const shown=f.publish.mock.lastCall![1].queue;
  expect(shown.map((q: any) => [q.content, q.paused])).toEqual([['old', true], ['new', false]]);
  expect((await f.runtime.action('s',{kind:'send-now',itemId:shown[0].queueId})).status).toBe('done');
  expect((await f.runtime.action('s',{kind:'clear'})).status).toBe('unknown'); // can be asked again
  await f.runtime.close();
 });
 // The clear hook can still be rebinding the queue when the unconfirmed answer arrives, at any point of the rebind.
 it.each([0,1,2,3,5,8,12,20,40,-1,-2,-4])('keeps accepting sends when the clear hook is still running as Clear comes back unconfirmed (delay %i)', async (delay) => {
  const f=await fixture();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  let hook: Promise<unknown> = Promise.resolve();
  f.bridge.executeQueueClear.mockImplementation(async()=>{
   hook=f.runtime.identityChanged('s','clear','new');hook.catch(()=>{});
   for(let i=0;i<delay;i++)await Promise.resolve();
   if(delay<0)await new Promise(r=>setTimeout(r,-delay));
   return {status:'unknown'} as any;
  });
  await f.runtime.action('s',{kind:'clear'});
  await hook;
  const after=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'x',originalText:'x',attachments:[],displayContent:'x'}});
  expect(after).toMatchObject({status:'queued'});
  await f.runtime.close();
 });
 it.each(['startup','resume'].flatMap(source=>[0,12,-1].map(delay=>[source,delay] as const)))('moves to the new conversation when a %s hook lands during an unconfirmed Clear (delay %i)', async (source,delay) => {
  const f=await fixture();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  let hook: Promise<unknown> = Promise.resolve();
  f.bridge.executeQueueClear.mockImplementation(async()=>{
   hook=f.runtime.identityChanged('s',source,'new');hook.catch(()=>{});
   for(let i=0;i<delay;i++)await Promise.resolve();
   if(delay<0)await new Promise(r=>setTimeout(r,-delay));
   return {status:'unknown'} as any;
  });
  await f.runtime.action('s',{kind:'clear'});
  await hook;
  const after=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'x',originalText:'x',attachments:[],displayContent:'x'}});
  expect(after).toMatchObject({status:'queued'});
  await f.runtime.close();
 });
 it('links again after a write failed while the chat was being linked', async () => {
  const failed=vi.spyOn(ClaudeQueue.prototype,'abandonClear').mockRejectedValueOnce(Error('disk full'));
  try {
   const f=await fixture();f.safe();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
   await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'x',originalText:'x',attachments:[],displayContent:'x'}});
   const transport=f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;
   await transport.poll('s','inc');
   void transport.offer('s','inc',{boundaryId:'idle',boundarySeq:1,conversationId:'conversation',turnId:null,kind:'idle',expiresAt:Date.now()+15000});
   expect((await transport.poll('s','inc')).kind).toBe('stage'); // the message is really delivered, not only listed
   await f.runtime.close();
  } finally { failed.mockRestore(); }
 });
 it('after a restart, drops a half-done Clear and an edit held by a chat that is gone', async () => {
  const f=await fixture();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'kept',originalText:'kept',attachments:[],displayContent:'kept'}});
  const item=f.publish.mock.lastCall![1].queue[0].queueId;
  await f.runtime.action('s',{kind:'checkout',itemId:item,token:{checkoutId:'edit',sessionId:'s',draftRevision:0,sendEpoch:identity.identity.sendEpoch}});
  f.bridge.executeQueueClear.mockImplementation(()=>new Promise(()=>{}));
  void f.runtime.action('s',{kind:'clear'}); // still in flight when the app quits
  await vi.waitFor(()=>expect(f.bridge.executeQueueClear).toHaveBeenCalled());
  const bridge=Object.assign(new EventEmitter(),{attachQueueTransport:vi.fn(),setQueueInitializer:vi.fn(),isReady:()=>true});
  const publish=vi.fn();
  const next=new ClaudeQueueRuntime({userDataRoot:()=>f.root,bridge:bridge as any,manager:f.manager as any,inputSafe:()=>false,working:()=>false,publish,noteSend:vi.fn()});
  bridge.emit('native-ready','s2','inc-2');bridge.emit('state','s2',{claudeSessionId:'conversation',turnId:null});
  await vi.waitFor(()=>expect(publish.mock.lastCall?.[1].queue).toEqual([expect.objectContaining({content:'kept',editing:false,paused:true})]));
  expect((await next.action('s2',{kind:'send-now',itemId:item})).status).toBe('done');
  await next.close();
 });
 it('awaits exact native cleanup before one Clear and accepts the authoritative identity hook before its receipt', async () => {
  const f=await fixture();f.safe();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'pending',originalText:'retain me',attachments:[],displayContent:'retain me'}});
  const transport=f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;
  await transport.poll('s','inc'); // enqueue's idle wakeup
  const offered=transport.offer('s','inc',{boundaryId:'idle',boundarySeq:1,conversationId:'conversation',turnId:null,kind:'idle',expiresAt:Date.now()+15000});
  const staged=await transport.poll('s','inc');expect(staged.kind).toBe('stage');
  f.bridge.executeQueueClear.mockImplementation(async()=>{f.bridge.emit('state','s',{claudeSessionId:'new-conversation'});await f.runtime.identityChanged('s','clear','new-conversation');return {status:'accepted',requestId:'clear',claudeSessionId:'new-conversation'};});
  const clearing=f.runtime.action('s',{kind:'clear'});const revoke=await transport.poll('s','inc');expect(revoke.kind).toBe('revoke');expect(f.bridge.executeQueueClear).not.toHaveBeenCalled();
  await transport.event('s','inc',{kind:'revoked',attemptId:staged.lease!.attemptId,wireHash:staged.lease!.wireHash,composerSafe:true,beforeAdmission:true});
  expect(await clearing).toMatchObject({status:'done'});await offered;expect(f.bridge.executeQueueClear).toHaveBeenCalledTimes(1);
  expect(f.publish.mock.lastCall?.[1]).toMatchObject({paused:true,queue:[expect.objectContaining({content:'retain me',status:'waiting'})]});await f.runtime.close();
 });
 it('serializes duplicate Clear hooks, receipt and raw state without freezing the rebound queue again', async () => {
  const f=await fixture();const identity=await f.runtime.action('s',{kind:'identity'});if(identity.status!=='identity')throw Error('identity');
  const queued=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'retained',originalText:'keep',attachments:[],displayContent:'keep'}});if(queued.status!=='queued')throw Error('enqueue');
  const entered=deferred(),releaseRebind=deferred(),releaseDuplicate=deferred();
  const originalFreeze=ClaudeQueue.prototype.freezeForClear,originalRebind=ClaudeQueue.prototype.rebindAfterClear;let freezes=0;
  const freeze=vi.spyOn(ClaudeQueue.prototype,'freezeForClear').mockImplementation(async function(this:ClaudeQueue,...args){if(++freezes>2)await releaseDuplicate.promise;return originalFreeze.apply(this,args);});
  const rebind=vi.spyOn(ClaudeQueue.prototype,'rebindAfterClear').mockImplementation(async function(this:ClaudeQueue,...args){entered.resolve();await releaseRebind.promise;return originalRebind.apply(this,args);});
  try {
   f.bridge.executeQueueClear.mockImplementation(async()=>{
    const hook=f.runtime.identityChanged('s','clear','new-conversation');await entered.promise;
    const duplicate=f.runtime.identityChanged('s','clear','new-conversation');
    f.bridge.emit('state','s',{claudeSessionId:'new-conversation'});
    releaseRebind.resolve();await hook;releaseDuplicate.resolve();await duplicate;
    return {status:'accepted',requestId:'clear',claudeSessionId:'new-conversation'};
   });
   expect(await f.runtime.action('s',{kind:'clear'})).toMatchObject({status:'done'});
   await f.runtime.action('s',{kind:'identity'}); // drain the raw observation through the same binding chain
   const journal=JSON.parse(await readFile(join(f.root,'claude-queues',identity.identity.queueId+'.json'),'utf8'));
   expect(journal).toMatchObject({alias:{conversationId:'new-conversation'},clear:{phase:'rebound'},paused:true,quarantines:[]});
   expect(freezes).toBe(2);
   expect(await f.runtime.action('s',{kind:'send-now',itemId:queued.itemId})).toMatchObject({status:'done'});
   expect(f.publish.mock.lastCall?.[1]).toMatchObject({paused:false});
   // An outside identity change (in-terminal /resume) rebinds rather than freezing the session for good;
   // the retained message is paused again, never auto-delivered into the other conversation.
   await f.runtime.identityChanged('s','resume','external-conversation');
   expect(JSON.parse(await readFile(join(f.root,'claude-queues',identity.identity.queueId+'.json'),'utf8'))).toMatchObject({alias:{conversationId:'external-conversation'},paused:true});
  } finally {releaseRebind.resolve();releaseDuplicate.resolve();freeze.mockRestore();rebind.mockRestore();await f.runtime.close();}
 });
 it('holds a Clear typed right after Stop until Claude Code reports the interrupted turn over', async () => {
  const f=await fixture(); let active=true; (f.bridge as any).turnActive=()=>active;
  expect(await f.runtime.action('s',{kind:'stop'})).toMatchObject({status:'done'});
  // The command records whether Claude Code still had the interrupted turn open at the moment it went out.
  let activeWhenSent: boolean|undefined; f.bridge.executeQueueClear.mockImplementation(async()=>{activeWhenSent=active;return {status:'accepted',requestId:'clear',claudeSessionId:'new-conversation'};});
  // The Clear parks itself on the bridge's turn reports; a Clear that did not wait would never add this listener.
  const listening=f.bridge.listenerCount('state');
  const clearing=f.runtime.action('s',{kind:'clear'});
  await vi.waitFor(()=>expect(f.bridge.listenerCount('state')).toBe(listening+1));
  expect(activeWhenSent).toBeUndefined();
  active=false; f.safe(); f.bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null});
  expect(await clearing).toMatchObject({status:'done'}); expect(activeWhenSent).toBe(false);
  await f.runtime.close();
 });
 it('delivers a message sent while a /clear is held AFTER the clear, never ahead of it', async () => {
  const f=await fixture(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
  let active=true; (f.bridge as any).turnActive=()=>active; const order:string[]=[];
  f.bridge.executeQueueClear.mockImplementation(async()=>{order.push('clear');f.bridge.emit('state','s',{claudeSessionId:'new-conversation'});await f.runtime.identityChanged('s','clear','new-conversation');return {status:'accepted',requestId:'clear',claudeSessionId:'new-conversation'};});
  f.noteSend.mockImplementation(()=>{order.push('send');});
  await f.runtime.action('s',{kind:'stop'});
  const listening=f.bridge.listenerCount('state');
  const clearing=f.runtime.action('s',{kind:'clear'});
  await vi.waitFor(()=>expect(f.bridge.listenerCount('state')).toBe(listening+1));
  const sending=f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'pear',originalText:'pear',attachments:[],displayContent:'pear'}});
  // The message is not accepted while the clear is pending (it cannot jump ahead into the old conversation).
  for(let i=0;i<5;i++)await f.runtime.action('s',{kind:'identity'});
  expect(order).toEqual([]);
  active=false; f.safe(); f.bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null});
  expect(await clearing).toMatchObject({status:'done'}); expect(await sending).toMatchObject({status:'queued'});
  expect(order).toEqual(['clear','send']);
  await f.runtime.close();
 });
 it('does not hold a Clear sent mid-reply when no Stop came first', async () => {
  const f=await fixture(); (f.bridge as any).turnActive=()=>true;
  expect(await f.runtime.action('s',{kind:'clear'})).toMatchObject({status:'done'}); expect(f.bridge.executeQueueClear).toHaveBeenCalledTimes(1);
  await f.runtime.close();
 });
 it('holds a Clear after Stop even when the helper last said no turn is running, while the chat still reads as working', async () => {
  let working=true; const f=await fixture({working:()=>working}); f.safe(); (f.bridge as any).turnActive=()=>false;
  let workingWhenSent: boolean|undefined; f.bridge.executeQueueClear.mockImplementation(async()=>{workingWhenSent=working;return {status:'accepted',requestId:'clear',claudeSessionId:'new-conversation'};});
  await f.runtime.action('s',{kind:'stop'});
  const listening=f.bridge.listenerCount('state'); const clearing=f.runtime.action('s',{kind:'clear'});
  await vi.waitFor(()=>expect(f.bridge.listenerCount('state')).toBe(listening+1));
  expect(workingWhenSent).toBeUndefined();
  working=false; f.bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null});
  expect(await clearing).toMatchObject({status:'done'}); expect(workingWhenSent).toBe(false);
  await f.runtime.close();
 });
 const STOPPED='Claude Code refused: the session was stopped and nobody has sent input since';
 it('types the /clear itself, once, when Claude Code refuses helper commands after a Stop, and a message sent meanwhile waits behind it', async () => {
  const f=await fixture(); f.safe(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
  const order:string[]=[]; f.noteSend.mockImplementation(()=>{order.push('send');});
  f.bridge.executeQueueClear.mockImplementation(async()=>({status:'rejected',message:STOPPED}) as any);
  let confirm!:()=>void; const typedAt=new Promise<void>(r=>{confirm=r;});
  f.manager.sendInput.mockImplementation((_id:string,text:string)=>{ if(text==='/clear\r'){order.push('typed');void typedAt.then(()=>f.runtime.identityChanged('s','clear','new-conversation'));} return true; });
  const clearing=f.runtime.action('s',{kind:'clear'});
  await vi.waitFor(()=>expect(order).toEqual(['typed']));
  const sending=f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId:'pear',originalText:'pear',attachments:[],displayContent:'pear'}});
  for(let i=0;i<5;i++)await f.runtime.action('s',{kind:'identity'});
  expect(order).toEqual(['typed']); // the message has not been accepted ahead of the clear
  confirm();
  expect(await clearing).toMatchObject({status:'done'}); expect(await sending).toMatchObject({status:'queued'});
  expect(order).toEqual(['typed','send']); expect(f.manager.sendInput.mock.calls.filter(c=>c[1]==='/clear\r')).toHaveLength(1);
  expect(f.bridge.executeQueueClear).toHaveBeenCalledTimes(1);
  await f.runtime.close();
 });
 describe('a Stop pressed before any reply', () => {
  it('asks the helper to settle a turn still reported running after Stop, then tells the chat it stopped', async () => {
   const told = vi.fn(); const f=await fixture({settleStopMs:20,stoppedBeforeReply:told});
   (f.bridge as any).turnActive=()=>true; (f.bridge as any).turnUserUuid=()=>'user-1'; (f.bridge as any).settleStop=vi.fn(async()=>({status:'accepted',requestId:'r'}));
   await f.runtime.action('s',{kind:'stop'});
   await vi.waitFor(()=>expect(told).toHaveBeenCalledExactlyOnceWith('s','user-1'));
   expect((f.bridge as any).settleStop).toHaveBeenCalledTimes(1);
   await f.runtime.close();
  });
  it('also acts when the helper reports no turn at all but the chat still shows working (second turn stopped before any reply)', async () => {
   const told = vi.fn(); const f=await fixture({settleStopMs:20,stoppedBeforeReply:told,working:()=>true});
   (f.bridge as any).turnActive=()=>false; (f.bridge as any).turnUserUuid=()=>'user-2'; (f.bridge as any).settleStop=vi.fn(async()=>({status:'accepted',requestId:'r'}));
   await f.runtime.action('s',{kind:'stop'});
   await vi.waitFor(()=>expect(told).toHaveBeenCalledExactlyOnceWith('s','user-2'));
   expect((f.bridge as any).settleStop).toHaveBeenCalledTimes(1);
   await f.runtime.close();
  });
  it('tells the chat about the message the HELPER judged by, even when the record names another or none', async () => {
   const told = vi.fn(); const f=await fixture({settleStopMs:20,stoppedBeforeReply:told,working:()=>true});
   (f.bridge as any).turnActive=()=>false; (f.bridge as any).turnUserUuid=()=>'record-row'; (f.bridge as any).settleStop=vi.fn(async()=>({status:'accepted',requestId:'r',settledUuid:'helper-row'}));
   await f.runtime.action('s',{kind:'stop'});
   await vi.waitFor(()=>expect(told).toHaveBeenCalledExactlyOnceWith('s','helper-row'));
   await f.runtime.close();
  });
  it('with no message id anywhere, still ends the chat (interrupt marker route) instead of leaving it working', async () => {
   const told = vi.fn(); const f=await fixture({settleStopMs:20,stoppedBeforeReply:told,working:()=>true});
   (f.bridge as any).turnActive=()=>false; (f.bridge as any).turnUserUuid=()=>undefined; (f.bridge as any).settleStop=vi.fn(async()=>({status:'accepted',requestId:'r'}));
   await f.runtime.action('s',{kind:'stop'});
   await vi.waitFor(()=>expect(told).toHaveBeenCalledExactlyOnceWith('s',null));
   await f.runtime.close();
  });
  it('repeated Stops keep one pending check, and closing the chat cancels it', async () => {
   const told = vi.fn(); const f=await fixture({settleStopMs:30,stoppedBeforeReply:told,working:()=>true});
   const settle=vi.fn(async()=>({status:'accepted',requestId:'r',settledUuid:'row'}));
   (f.bridge as any).turnActive=()=>true; (f.bridge as any).settleStop=settle;
   vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
   try {
    await f.runtime.action('s',{kind:'stop'}); await f.runtime.action('s',{kind:'stop'}); await f.runtime.action('s',{kind:'stop'});
    expect(vi.getTimerCount()).toBe(1);
    await f.runtime.forget('s'); // closing the chat
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
   } finally { vi.useRealTimers(); }
   expect(settle).not.toHaveBeenCalled(); expect(told).not.toHaveBeenCalled();
   await f.runtime.close();
  });
  it('asks again (three tries at most) when the helper says there is nothing it can safely settle, and never tells the chat', async () => {
   const told = vi.fn(); const f=await fixture({settleStopMs:10,stoppedBeforeReply:told});
   (f.bridge as any).turnActive=()=>true; (f.bridge as any).turnUserUuid=()=>'user-1'; (f.bridge as any).settleStop=vi.fn(async()=>({status:'rejected',message:'Nothing to settle'}));
   await f.runtime.action('s',{kind:'stop'});
   await vi.waitFor(()=>expect((f.bridge as any).settleStop).toHaveBeenCalledTimes(3));
   expect(told).not.toHaveBeenCalled();
   await f.runtime.close();
  });
  it('does nothing when the turn ended by itself, as after an ordinary Stop', async () => {
   const told = vi.fn(); const f=await fixture({settleStopMs:10,stoppedBeforeReply:told});
   (f.bridge as any).turnActive=()=>false; (f.bridge as any).settleStop=vi.fn(async()=>({status:'accepted',requestId:'r'}));
   vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
   try {
    await f.runtime.action('s',{kind:'stop'});
    await vi.advanceTimersByTimeAsync(60); // the check window has passed on the fake clock
   } finally { vi.useRealTimers(); }
   expect((f.bridge as any).settleStop).not.toHaveBeenCalled(); expect(told).not.toHaveBeenCalled();
   await f.runtime.close();
  });
 });
 it('a second /clear asked while the first is typing joins it: one /clear is typed, both get the same outcome', async () => {
  const f=await fixture(); f.safe();
  f.bridge.executeQueueClear.mockImplementation(async()=>({status:'rejected',message:STOPPED}) as any);
  let confirm!:()=>void; const typedAt=new Promise<void>(r=>{confirm=r;});
  f.manager.sendInput.mockImplementation((_id:string,text:string)=>{ if(text==='/clear\r')void typedAt.then(()=>f.runtime.identityChanged('s','clear','new-conversation')); return true; });
  const first=f.runtime.action('s',{kind:'clear'});
  await vi.waitFor(()=>expect(f.manager.sendInput.mock.calls.filter(c=>c[1]==='/clear\r')).toHaveLength(1));
  const second=f.runtime.action('s',{kind:'clear'});
  for(let i=0;i<5;i++)await f.runtime.action('s',{kind:'identity'});
  confirm();
  expect(await first).toMatchObject({status:'done'}); expect(await second).toMatchObject({status:'done'});
  expect(f.manager.sendInput.mock.calls.filter(c=>c[1]==='/clear\r')).toHaveLength(1); expect(f.bridge.executeQueueClear).toHaveBeenCalledTimes(1);
  await f.runtime.close();
 });
 it('lifts the hold on later messages when proof of a typed /clear arrives after the clear gave up waiting', async () => {
  const f=await fixture({clearConfirmMs:30,clearSettleMs:30}); f.safe(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
  f.bridge.executeQueueClear.mockImplementation(async()=>({status:'rejected',message:STOPPED}) as any);
  expect(await f.runtime.action('s',{kind:'clear'})).toMatchObject({status:'unknown'}); // typed, no proof in time
  const mk=(sendId:string)=>({sendEpoch:identity.identity.sendEpoch,sendId,originalText:sendId,attachments:[],displayContent:sendId});
  const held=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:mk('held')}); if(held.status!=='queued')throw Error('enqueue');
  const read=async()=>JSON.parse(await readFile(join(f.root,'claude-queues',identity.identity.queueId+'.json'),'utf8'));
  expect((await read()).items.find((i:any)=>i.sendId==='held').pauseBypass).toBeUndefined();
  // The clear really happened after all: the new conversation id arrives late.
  await f.runtime.identityChanged('s','clear','new-conversation');
  const next=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload:mk('next')}); if(next.status!=='queued')throw Error('enqueue');
  expect((await read()).items.find((i:any)=>i.sendId==='next').pauseBypass).toBe(true); // no longer held: the chat did clear
  await f.runtime.close();
 });
 it('does not type the /clear when the terminal is not at its message box, or the box is not empty, and says it was not confirmed', async () => {
  for (const variant of ['busy','draft'] as const) {
   const f=await fixture({boxDraft:()=>variant==='draft'?'half a thought':''}); if(variant==='draft')f.safe();
   const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
   f.bridge.executeQueueClear.mockImplementation(async()=>{setImmediate(()=>f.bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null}));return {status:'rejected',message:STOPPED} as any;});
   // 'busy': terminal not idle -> the hold gives up after its limit; use a stubbed short wait by never calling safe().
   if(variant==='busy'){ vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']}); }
   const clearing=f.runtime.action('s',{kind:'clear'});
   if(variant==='busy'){ await vi.advanceTimersByTimeAsync(25000); vi.useRealTimers(); }
   expect(await clearing).toMatchObject({status:'unknown'});
   expect(f.manager.sendInput.mock.calls.filter(c=>c[1]==='/clear\r')).toHaveLength(0);
   await f.runtime.close();
  }
 });
 it('after a Clear that never worked, ends the freeze but keeps a later message Paused for the person to decide', async () => {
  const f=await fixture(); f.safe(); const identity=await f.runtime.action('s',{kind:'identity'}); if(identity.status!=='identity')throw Error('identity');
  f.bridge.executeQueueClear.mockImplementation(async()=>{setImmediate(()=>f.bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null}));return {status:'unknown',message:'x'} as any;});
  expect(await f.runtime.action('s',{kind:'clear'})).toMatchObject({status:'unknown'}); expect(f.bridge.executeQueueClear).toHaveBeenCalledTimes(1);
  const payload={sendEpoch:identity.identity.sendEpoch,sendId:'after',originalText:'later',attachments:[],displayContent:'later'};
  const queued=await f.runtime.action('s',{kind:'enqueue',queueId:identity.identity.queueId,payload}); if(queued.status!=='queued')throw Error('enqueue');
  const journal=JSON.parse(await readFile(join(f.root,'claude-queues',identity.identity.queueId+'.json'),'utf8'));
  // Typed expecting a cleared chat: it is retained and paused, never allowed to flow into the old conversation by itself.
  expect(journal).toMatchObject({alias:{conversationId:'conversation'},clear:{phase:'rebound'},paused:true});
  expect(journal.items).toEqual([expect.objectContaining({sendId:'after',status:'waiting'})]); expect(journal.items[0].pauseBypass).toBeUndefined();
  expect(await f.runtime.action('s',{kind:'send-now',itemId:queued.itemId})).toMatchObject({status:'done'});
  await f.runtime.close();
 });
 // WHY (two-computer run, 2026-12-21): a message stopped 0.3 s after Send was put back in line and sent a moment later.
 type Snapshot = { queue: { queueId: string; sendId: string; status: string; paused: boolean; takenBack?: true }[]; pending: { waiting: number; delivered: number } };
 const sendThenStop = async (answer: 'proven-unsent' | 'unknown', stops = 1) => {
  const f = await fixture(); f.safe(); const identity = await f.runtime.action('s', { kind: 'identity' }); if (identity.status !== 'identity') throw Error('identity');
  await f.runtime.action('s', { kind: 'enqueue', queueId: identity.identity.queueId, payload: { sendEpoch: identity.identity.sendEpoch, sendId: 'quick', originalText: 'stop me', attachments: [], displayContent: 'stop me' } });
  const transport = f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport; await transport.poll('s', 'inc');
  const pending = transport.offer('s', 'inc', { boundaryId: 'idle', boundarySeq: 1, conversationId: 'conversation', turnId: null, kind: 'idle', expiresAt: Date.now() + 10000 });
  const lease = (await transport.poll('s', 'inc')).lease!; const ids = { attemptId: lease.attemptId, wireHash: lease.wireHash };
  await transport.event('s', 'inc', { kind: 'staged', ...ids });
  const replies = []; for (let n = 0; n < stops; n++) replies.push(f.runtime.action('s', { kind: 'stop' }));
  // Stop answers at once (a watching device gives up after 8 s), before the outcome is known.
  expect(await Promise.all(replies)).toEqual(replies.map(() => ({ status: 'done' })));
  expect((await transport.poll('s', 'inc')).kind).toBe('revoke');
  await transport.event('s', 'inc', answer === 'unknown' ? { kind: 'unknown', ...ids } : { kind: 'revoked', beforeAdmission: true, composerSafe: true, ...ids });
  await pending;
  const last = () => f.publish.mock.lastCall?.[1] as Snapshot;
  return { f, transport, last };
 };
 it('Stop holds the message it caught, words and all, never sends it, and lets its sender remove it', async () => {
  const { f, transport, last } = await sendThenStop('proven-unsent');
  await vi.waitFor(() => expect(last().queue).toEqual([expect.objectContaining({ sendId: 'quick', status: 'waiting', paused: true, takenBack: true })]));
  expect((await transport.offer('s', 'inc', { boundaryId: 'again', boundarySeq: 2, conversationId: 'conversation', turnId: null, kind: 'idle', expiresAt: Date.now() + 10000 })).released).toBe(true);
  expect(last().queue[0]).toMatchObject({ status: 'waiting' });
  expect(await f.runtime.action('s', { kind: 'remove', itemId: last().queue[0].queueId })).toEqual({ status: 'done' });
  expect(last()).toMatchObject({ queue: [], pending: { waiting: 0, delivered: 0 } });
  await f.runtime.close();
 });
 it.each(['this device', 'another device'])('a held message never blocks the ones sent after it (from %s)', async (from) => {
  const who = from.split(' ')[0]; // a send id has no spaces
  const { f, transport, last } = await sendThenStop('proven-unsent');
  await vi.waitFor(() => expect(last().queue[0]).toMatchObject({ takenBack: true }));
  const identity = await f.runtime.action('s', { kind: 'identity' }); if (identity.status !== 'identity') throw Error('identity');
  for (const sendId of ['next', 'third']) await f.runtime.action('s', { kind: 'enqueue', queueId: identity.identity.queueId, payload: { sendEpoch: identity.identity.sendEpoch, sendId: who + sendId, originalText: sendId, attachments: [], displayContent: sendId } });
  // nothing is really ahead of it, so it is drawn as a sent bubble, not as a waiting row
  expect(last().queue.map(r => r.sendId)).toEqual(['quick', who + 'third']);
  void transport.offer('s', 'inc', { boundaryId: 'after', boundarySeq: 2, conversationId: 'conversation', turnId: null, kind: 'idle', expiresAt: Date.now() + 10000 });
  let command = await transport.poll('s', 'inc'); while (command.kind !== 'stage') command = await transport.poll('s', 'inc');
  expect(command.lease!.wireText).toBe('next');
  await f.runtime.close();
 });
 it('two Stops close together hold one message and leave no unconfirmed row', async () => {
  const { f, last } = await sendThenStop('proven-unsent', 2);
  await vi.waitFor(() => expect(last().queue).toEqual([expect.objectContaining({ status: 'waiting', takenBack: true })]));
  await f.runtime.close();
 });
 it('Stop takes nothing back when whether the message went in is unknown', async () => {
  const { f, last } = await sendThenStop('unknown');
  await vi.waitFor(() => expect(last().queue).toEqual([expect.objectContaining({ status: 'uncertain' })]));
  expect(last().queue[0].takenBack).toBeUndefined();
  await f.runtime.close();
 });
 it('Stop before the message is staged, pressed twice, leaves no unconfirmed row behind', async () => {
  const f = await fixture(); f.safe(); const identity = await f.runtime.action('s', { kind: 'identity' }); if (identity.status !== 'identity') throw Error('identity');
  const gate = deferred();
  f.manager.queueWorkerCommand.mockImplementation(async (_id: string, c: { type: string }) => { if (c.type === 'queue-acquire') { await gate.promise; return { status: 'owned' }; } return { status: c.type === 'queue-revoke' ? 'revoked' : 'released' }; });
  await f.runtime.action('s', { kind: 'enqueue', queueId: identity.identity.queueId, payload: { sendEpoch: identity.identity.sendEpoch, sendId: 'early', originalText: 'early', attachments: [], displayContent: 'early' } });
  const transport = f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;
  const pending = transport.offer('s', 'inc', { boundaryId: 'idle', boundarySeq: 1, conversationId: 'conversation', turnId: null, kind: 'idle', expiresAt: Date.now() + 10000 });
  await vi.waitFor(() => expect(f.manager.queueWorkerCommand).toHaveBeenCalled());
  await f.runtime.action('s', { kind: 'stop' }); await f.runtime.action('s', { kind: 'stop' });
  await new Promise(r => setTimeout(r, 50));
  gate.resolve(); await pending;
  await vi.waitFor(() => expect((f.publish.mock.lastCall?.[1] as Snapshot).queue).toEqual([expect.objectContaining({ status: 'waiting', takenBack: true })]));
  await f.runtime.close();
 });
 it('pauses retained messages around Clear and uses one authorized command, preserving the current-only Stop byte', async () => {
  const f = await fixture(); const identity = await f.runtime.action('s', { kind: 'identity' }); if (identity.status !== 'identity') throw Error('identity');
  await f.runtime.action('s', { kind: 'enqueue', queueId: identity.identity.queueId, payload: { sendEpoch: identity.identity.sendEpoch, sendId: 'one', originalText: 'keep', attachments: [], displayContent: 'keep' } });
  f.safe(); expect(await f.runtime.action('s', { kind: 'stop' })).toMatchObject({ status: 'done' }); expect(f.manager.sendInput).toHaveBeenCalledExactlyOnceWith('s', '\x1b');
  expect(await f.runtime.action('s', { kind: 'clear' })).toMatchObject({ status: 'done' });
  expect(f.bridge.executeQueueClear).toHaveBeenCalledTimes(1); expect(f.publish.mock.lastCall?.[1]).toMatchObject({ paused: true, queue: [expect.objectContaining({ content: 'keep' })] });
  await f.runtime.close();
 });
 it('keeps sending after Claude Code changes conversation on its own (plan "clear context", terminal /clear)', async () => {
  const f=await fixture();
  f.bridge.emit('state','s',{claudeSessionId:'cleared-elsewhere',turnId:null});
  await f.runtime.identityChanged('s','clear','cleared-elsewhere');
  const id=await f.runtime.action('s',{kind:'identity'});if(id.status!=='identity')throw Error('identity');
  // Before the fix every later send was refused with "Conversation identity changed" until the session was reopened.
  expect(await f.runtime.action('s',{kind:'enqueue',queueId:id.identity.queueId,payload:{sendEpoch:id.identity.sendEpoch,sendId:'after',originalText:'hello',attachments:[],displayContent:'hello'}})).toMatchObject({status:'queued'});
  await f.runtime.close();
 });
 it('links the conversation when a send finds the first link failed, instead of refusing every send',async()=>{
  const root=await mkdtemp(join(tmpdir(),'queue-runtime-'));roots.push(root);
  const bridge=Object.assign(new EventEmitter(),{attachQueueTransport:vi.fn(),setQueueInitializer:vi.fn(),isReady:():boolean=>true,executeQueueClear:vi.fn()});
  const manager={getSession:()=>({id:'s',cwd:root,provider:'claude'}),sendInput:vi.fn(()=>true),queueWorkerCommand:vi.fn(async()=>({status:'revoked'}))};
  const runtime=new ClaudeQueueRuntime({userDataRoot:()=>root,bridge:bridge as any,manager:manager as any,inputSafe:()=>false,working:()=>false,publish:vi.fn(),noteSend:vi.fn()});
  const original=ClaudeQueue.prototype.bind;const bind=vi.spyOn(ClaudeQueue.prototype,'bind').mockRejectedValueOnce(Error('disk busy'));
  try{
   bridge.emit('native-ready','s','inc');bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null});
   await vi.waitFor(()=>expect(bind).toHaveBeenCalledTimes(1));
   // No further state report comes (no turn can start without a send); the send itself must link it.
   const id=await runtime.action('s',{kind:'identity'});if(id.status!=='identity')throw Error('identity: '+JSON.stringify(id));
   expect(await runtime.action('s',{kind:'enqueue',queueId:id.identity.queueId,payload:{sendEpoch:id.identity.sendEpoch,sendId:'first',originalText:'hi',attachments:[],displayContent:'hi'}})).toMatchObject({status:'queued'});
   expect(bind.mock.calls.length).toBe(2);void original;
  }finally{bind.mockRestore();await runtime.close();}
 });
 it('keeps sending after the helper inside Claude Code introduces itself again',async()=>{
  const f=await fixture();const before=await f.runtime.action('s',{kind:'identity'});if(before.status!=='identity')throw Error('identity');
  await f.runtime.action('s',{kind:'enqueue',queueId:before.identity.queueId,payload:{sendEpoch:before.identity.sendEpoch,sendId:'waiting',originalText:'kept',attachments:[],displayContent:'kept'}});
  f.bridge.emit('native-ready','s','inc-2');f.bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null});
  // Before: the old link was marked "transitioning" for good and every send said "Conversation identity changed".
  const id=await f.runtime.action('s',{kind:'identity'});if(id.status!=='identity')throw Error('identity: '+JSON.stringify(id));
  // The message that was waiting is still there, in the same queue.
  expect(id.identity.queueId).toBe(before.identity.queueId);
  expect(f.publish.mock.lastCall?.[1]).toMatchObject({queue:[expect.objectContaining({content:'kept'})]});
  expect(await f.runtime.action('s',{kind:'enqueue',queueId:id.identity.queueId,payload:{sendEpoch:id.identity.sendEpoch,sendId:'after-restart',originalText:'hi',attachments:[],displayContent:'hi'}})).toMatchObject({status:'queued'});
  await f.runtime.close();
 });
 it('a conversation whose chat did not close cleanly can be opened and sent to again',async()=>{
  const f=await fixture();const first=await f.runtime.action('s',{kind:'identity'});if(first.status!=='identity')throw Error('identity');
  await f.runtime.action('s',{kind:'enqueue',queueId:first.identity.queueId,payload:{sendEpoch:first.identity.sendEpoch,sendId:'kept',originalText:'hi',attachments:[],displayContent:'hi'}});
  // desktop.log: "Queue close failed: Stale send epoch" — closing threw, so the conversation stayed marked live.
  const close=vi.spyOn(ClaudeQueue.prototype,'close').mockRejectedValueOnce(Error('Stale send epoch'));
  try{await expect(f.runtime.forget('s')).rejects.toThrow('Stale send epoch');}finally{close.mockRestore();}
  f.bridge.emit('native-ready','s2','inc-reopened');f.bridge.emit('state','s2',{claudeSessionId:'conversation',turnId:null});
  const id=await f.runtime.action('s2',{kind:'identity'});if(id.status!=='identity')throw Error('identity: '+JSON.stringify(id));
  expect(await f.runtime.action('s2',{kind:'enqueue',queueId:id.identity.queueId,payload:{sendEpoch:id.identity.sendEpoch,sendId:'reopened',originalText:'again',attachments:[],displayContent:'again'}})).toMatchObject({status:'queued'});
  await f.runtime.close();
 });
 it('never takes a conversation away from another chat that is still using it',async()=>{
  const f=await fixture();
  f.bridge.emit('native-ready','other','inc-other');f.bridge.emit('state','other',{claudeSessionId:'conversation',turnId:null});
  expect(await f.runtime.action('other',{kind:'identity'})).toMatchObject({status:'rejected'});
  expect(await f.runtime.action('s',{kind:'identity'})).toMatchObject({status:'identity'});
  await f.runtime.close();
 });
 it('a message mid-delivery when the helper restarts is kept for checking, never sent again',async()=>{
  const f=await fixture();f.safe();const id=await f.runtime.action('s',{kind:'identity'});if(id.status!=='identity')throw Error('identity');
  await f.runtime.action('s',{kind:'enqueue',queueId:id.identity.queueId,payload:{sendEpoch:id.identity.sendEpoch,sendId:'mid',originalText:'mid',attachments:[],displayContent:'mid'}});
  const transport=f.bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;await transport.poll('s','inc');
  void transport.offer('s','inc',{boundaryId:'idle',boundarySeq:1,conversationId:'conversation',turnId:null,kind:'idle',expiresAt:Date.now()+10000});
  expect((await transport.poll('s','inc')).kind).toBe('stage');
  f.bridge.emit('native-ready','s','inc-2');f.bridge.emit('state','s',{claudeSessionId:'conversation',turnId:null});
  expect(await f.runtime.action('s',{kind:'identity'})).toMatchObject({status:'identity'});
  const journal=JSON.parse(await readFile(join(f.root,'claude-queues',id.identity.queueId+'.json'),'utf8'));
  expect(journal.live).toEqual({incarnation:'inc-2'});
  expect(journal.items.find((i:any)=>i.sendId==='mid')?.status).toBe('uncertain');
  expect(journal.quarantines.length).toBeGreaterThan(0);
  // The new helper is offered nothing to send: the uncertain message waits for the person to check it.
  const next=await transport.poll('s','inc-2');expect(next.kind).not.toBe('stage');
  await f.runtime.close();
 });
 it('retries queue start-up after a failed first attempt instead of failing every later chat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'queue-runtime-')); roots.push(root);
  const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: vi.fn(), setQueueInitializer: vi.fn() });
  const runtime = new ClaudeQueueRuntime({ userDataRoot: () => root, bridge: bridge as any, manager: {} as any, inputSafe: () => false, working: () => false, publish: vi.fn(), noteSend: vi.fn() });
  const init = bridge.setQueueInitializer.mock.calls[0][0] as () => Promise<void>;
  const restore = vi.spyOn(ClaudeQueue.prototype, 'restore').mockRejectedValueOnce(new Error('EBUSY'));
  try {
   await expect(init()).rejects.toThrow('EBUSY');
   await expect(init()).resolves.toBeUndefined();
   expect(bridge.attachQueueTransport).toHaveBeenCalledTimes(1);
  } finally { restore.mockRestore(); }
  await runtime.close();
 });
});
