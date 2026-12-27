// The assistant's own session channels (native:*), served to the computer's windows and to a phone. With no
// runtime yet they answer "not live".
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { isContextMode } from '../../shared/context-preferences';
import { findProjectInstructionsPath, locateContextFile, readWholeContextFile } from '../claude-code-context';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import { noteModelUsed } from '../conversations/service';
import { pluginsRoot } from '../plugin-home';
import { isBundledSkill } from '../../shared/bundled-plugins';
import { skillsDeps } from './skills';
import { createHash } from 'crypto';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { controlled, forwarded, ifWatched, movingWords, watchFailureText } from './watched';
import { chatKeysFor } from './session';
import { setChatModes } from '../chat-modes';
import { reportFailure } from '../report-failure';
import { promptBlocks } from '../agy/attachments';
import { activeMeshUi } from '../mesh/active';
import { noteMilestone } from '../analytics-service';
import { deliverableImageMediaType } from '../harness/image-support';
import type { ModelAttachment } from '../harness/busy-message-boundary';
import type { RemoteNativeRuntime } from '../create-runtime';

/** The most a phone is sent of one instruction file (the computer's panel has no cap; instruction files are small). */
const PHONE_CONTEXT_MAX_BYTES = 1024 * 1024;
const NOT_LIVE_SEND = { status: 'failed', reason: 'not-live' } as const;

// Per-session chain: send() is synchronous, so pictures are shrunk here first, and a later message must not
// overtake one still being prepared.
const sendChains = new Map<string, Promise<unknown>>();
// Sends still being prepared, each with the way to call it off: Stop with no turn running means these.
const preparing = new Map<string, Set<() => void>>();
/** Make `turn` the thing the chat's next send waits for. */
function chainSend<T>(sessionId: string, turn: Promise<T>): Promise<T> {
  const tail = turn.catch(() => undefined); // benign: only the queue's own copy; the sender gets the failure from `turn`
  sendChains.set(sessionId, tail);
  // Forget a settled chain that nothing newer replaced, so idle sessions hold no entry.
  void tail.then(() => { if (sendChains.get(sessionId) === tail) sendChains.delete(sessionId); });
  return turn;
}

/** The paths the MODEL sees, index-aligned with `files` (the user's own paths stay what the chat shows). */
async function modelPathsFor(runtime: RemoteNativeRuntime, sessionId: string, files: string[]): Promise<ModelAttachment[]> {
  const preparer = runtime.imagePreparer;
  if (!preparer) return files;
  const limits = runtime.nativeHost.imageLimitsFor(sessionId);
  return Promise.all(files.map(async (f): Promise<ModelAttachment> => {
    if (!deliverableImageMediaType(f)) return f;
    try {
      const r = await preparer.prepare(f, limits);
      // The original's size goes along so the model is told the picture was shrunk.
      if (r.kind === 'prepared') return { path: r.path, original: { path: f, width: r.width, height: r.height } };
      // Keep the reason: "preparation failed" is not "over a size limit".
      if (r.kind === 'refused') return { path: f, prepareFailed: r.reason };
      return f;
    } catch { return f; }   // the gate still refuses an unprepared oversized file, with a note
  }));
}

/** Finding a skill's file runs a synchronous skill scan, so cache the path briefly. It is still judged on
 *  every read. */
const SKILL_PATH_TTL_MS = 5000;
const skillPaths = new Map<string, { at: number; found: { path: string } | { error: string } }>();
function locateSkillCached(sessions: Parameters<typeof locateContextFile>[0], sessionId: string, id: string | undefined): { path: string } | { error: string } {
  const key = `${sessions.getSession(sessionId)?.cwd ?? ''}\u0000${id ?? ''}`;
  const hit = skillPaths.get(key);
  if (hit && Date.now() - hit.at < SKILL_PATH_TTL_MS) return hit.found;
  const found = locateContextFile(sessions, sessionId, 'skill', id);
  if (skillPaths.size >= 100) skillPaths.clear();
  skillPaths.set(key, { at: Date.now(), found });
  return found;
}

/** True when a skill file's REAL path is inside a folder skills live in; a phone is refused otherwise. */
async function insideSkillsRoot(realFile: string, cwd: string | undefined): Promise<boolean> {
  const home = os.homedir();
  // pluginsRoot(): our plugins live in the app's folder, so a skill's real path is there (plugin-home.ts).
  const roots = [path.join(home, '.claude', 'skills'), path.join(home, '.claude', 'plugins'), pluginsRoot(), ...(cwd ? [path.join(cwd, '.claude', 'skills')] : [])];
  for (const r of roots) {
    const rr = await fs.promises.realpath(r).catch(() => null);
    if (rr && (realFile === rr || realFile.startsWith(rr + path.sep))) return true;
  }
  return false;
}

/**
 * One row of an Antigravity chat's panel. `file` comes from the chat's own record, never the request. A phone
 * still gets the deny list, regular-file and size checks.
 */
async function readAgyContextFile(file: string | null, phone: boolean): Promise<{ path: string; text: string; full: string; truncated: false } | { error: string }> {
  if (!file) return { error: 'not-found' };
  if (phone && await isPhoneDeniedFile(file)) return { error: KEPT_ON_COMPUTER };
  try {
    const real = await fs.promises.realpath(file);
    const st = await fs.promises.stat(real);
    if (!st.isFile()) return { error: 'unreadable' };
    if (phone && st.size > PHONE_CONTEXT_MAX_BYTES) return { error: 'too-large' };
    const text = await fs.promises.readFile(real, 'utf8');
    return { path: file, text, full: text, truncated: false };
  } catch { return { error: 'unreadable' }; }
}

/** Under YOUCODED_NATIVE=0 main refuses only the context-preference channels; refusing more would change what
 *  an existing session can do. */
function requireNativeEnabled(ctx: MainChannelCtx): NonNullable<MainChannelCtx['runtime']> {
  if (!ctx.runtime || process.env.YOUCODED_NATIVE === '0') throw new Error('Native context preferences are not supported');
  return ctx.runtime;
}

/** So the resume selector shows a swapped model without waiting for the next turn. */
async function recordModelUsed(ctx: MainChannelCtx, sessionId: string): Promise<void> {
  const ref = await ctx.runtime?.resolvePortableModel(sessionId);
  if (ref) noteModelUsed(sessionId, ref);
}

/** Sends another device made, by chat + send id, with a digest of the words and files: a repeat of the same send is recognised, the same id with other words is refused. In memory, bounded (the host's record is in memory too). */
const peerSends = new Map<string, string>();
const sendDigest = (text: unknown, files: string[]): string => createHash('sha256').update(String(text ?? '')).update('\0').update(JSON.stringify(files)).digest('hex');

/**
 * One message to an Antigravity chat, answered in native:send's own vocabulary.
 *  delivered -> 'sent' (a mid-turn steer is also 'sent': agy folds it in, nothing queues on our side);
 *  not-sent  -> 'failed' (nothing was written, so the screen keeps the draft);
 *  uncertain -> THROWS: the prompt may have been seen, and an answered 'failed' would claim "not sent". A rejected invoke is the
 *  screen's existing "couldn't tell" path (no result -> send-unconfirmed notice, text kept, never resent on its own).
 */
async function sendToAgy(runtime: NonNullable<MainChannelCtx['runtime']>, sessionId: string, text: string, files: string[], sendId: string | undefined) {
  // The chain covers only preparation: agy may take minutes to answer, and the next message must not wait.
  const previous = sendChains.get(sessionId);
  const handOver = async () => {
    await previous;
    const prepared = await promptBlocks(files, runtime.imagePreparer);
    // Wrapped, not awaited: the caller waits for agy's answer, the chain does not.
    if (!prepared.ok) return prepared;
    if (files.length) activeMeshUi()?.keepAttachments('antigravity', sessionId, files);   // for the person's other devices (side-files)
    return { answer: runtime.agy.send(sessionId, text, prepared.blocks, files, sendId) };
  };
  // A plain message with nothing ahead goes out at once.
  const handed = files.length || previous ? await chainSend(sessionId, handOver()) : { answer: runtime.agy.send(sessionId, text, [], [], sendId) };
  if (!('answer' in handed)) return { status: 'failed' as const, reason: handed.reason, file: handed.file };
  const result = await handed.answer;
  if (result.status === 'uncertain') throw new Error(result.reason);
  // Separate reasons: "no longer running" is untrue while agy is compacting or refused one message.
  if (result.status === 'not-sent') return { status: 'failed' as const, reason: result.compacting ? 'compacting' as const : result.signedOut ? 'signed-out' as const : result.cardWaiting ? 'card-waiting' as const : result.refused ? 'refused' as const : 'not-live' as const };
  if (sendId !== undefined) runtime.records.noteSend(sessionId, sendId);
  noteMilestone('first_message');
  return { status: 'sent' as const };
}

/** Only text paths reach the host. */
const textPaths = (attachments: unknown): string[] => (Array.isArray(attachments) ? attachments : []).filter((a): a is string => typeof a === 'string');

/** The thinking level is the chat's own and goes with it to the other devices (chat-modes.ts). */
async function keepEffort(sessionId: string, effort: string): Promise<void> {
  try {
    const k = await chatKeysFor(sessionId);
    if (!k.watched) await setChatModes(k.conversationId, { effort }, k.meshChat);
  } catch (cause) { reportFailure({ what: 'remember this chat\'s thinking level', cause, where: 'native.effort' }); }
}

export const nativeChannels: MainChannelDef[] = [
  // Answers {status:'sent'|'queued'|'failed'} for truthful bubbles; send() never throws.
  defineChannel({
    name: IPC.NATIVE_SEND, kind: 'handle', peerAllowed: true, scope: 'session',
    personSaid: () => true,
    // A watched chat: the message (its attachments already uploaded to the device running it) goes there. Never to a local runtime, which has no such session.
    watched: ({ sessionId, text, attachments, sendId }) => ifWatched(sessionId, (w, id) => w.nativeSend(id, String(text ?? ''), textPaths(attachments), typeof sendId === 'string' && sendId ? sendId : `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`)),
    // A moving chat takes no NEW message, from a window, a phone or a paired device: the words stay in the box and the sentence names the device.
    holdWhileMoving: { answer: (to) => (to.why === 'moving' ? { status: 'failed' as const, reason: 'moving' as const, to: to.to } : { status: 'failed' as const, reason: to.why === 'update' ? 'update-needed' as const : 'changed' as const }) },
    handler: async ({ sessionId, text, attachments, sendId }, ctx) => {
      const files = textPaths(attachments);
      if (!ctx.runtime) return NOT_LIVE_SEND;
      const runtime = ctx.runtime;
      if (runtime.agy.has(sessionId)) return sendToAgy(runtime, sessionId, text, files, sendId);
      // Judged at receipt: a draft received while blocked must not be accepted later, after image preparation.
      const admission = runtime.nativeHost.inputAdmission(sessionId);
      if (!admission) return { status: 'failed' as const, reason: runtime.nativeHost.startupStateFor(sessionId) ? 'initializing' as const : 'not-live' as const };
      const previous = sendChains.get(sessionId) ?? Promise.resolve();
      const stopped = { status: 'failed' as const, reason: 'stopped' as const };
      let calledOff = false;
      let callOff!: () => void;
      // Answers at the press, not when preparation ends: that can be tens of seconds.
      const off = new Promise<typeof stopped>((resolve) => { callOff = () => { calledOff = true; resolve(stopped); }; });
      const waiting = preparing.get(sessionId) ?? new Set<() => void>();
      preparing.set(sessionId, waiting.add(callOff));
      const turn = previous.then(async () => {
        if (calledOff) return stopped;
        // A repeat of a message another device already sent (it asked again after a slow answer): the same id AND the same words is NOT delivered twice; `queued` draws nothing on the sender, the host's own transcript shows it once.
        // The same id with DIFFERENT words is refused loudly (never answered "queued", which would swallow the new words).
        if (ctx.peer && typeof sendId === 'string') {
          const seen = peerSends.get(`${sessionId}\0${sendId}`);
          if (seen !== undefined) return seen === sendDigest(text, files) ? { status: 'queued' as const, queueId: sendId } : { status: 'failed' as const, reason: 'send-id-reused' as const };
        }
        // (a message this computer took in from the one now sending it, under the same id: it goes once)
        if (ctx.peer && typeof sendId === 'string' && runtime.nativeHost.claimTakenIn(sessionId, sendId)) return { status: 'queued' as const, queueId: sendId };
        // Pictures are prepared (shrunk to a cached copy when over the model's limits) BEFORE the synchronous send.
        const modelFiles = await modelPathsFor(runtime, sessionId, files);
        if (!runtime.nativeHost.inputAdmissionCurrent(sessionId, admission)) return { status: 'failed' as const, reason: 'changed' as const };
        if (calledOff) return stopped;
        const result = runtime.nativeHost.send(sessionId, text, files, modelFiles, sendId);
        // The host took it (sent now, or queued behind the running turn): note the id so a phone that lost the answer can learn so (R5-4b).
        // A 'failed' answer is NOT noted: the host did not accept it, which is exactly what "not received" means.
        if (sendId !== undefined && result && result.status !== 'failed') {
          runtime.records.noteSend(sessionId, sendId);
          if (ctx.peer) { peerSends.set(`${sessionId}\0${sendId}`, sendDigest(text, files)); if (peerSends.size > 500) peerSends.delete(peerSends.keys().next().value as string); }
        }
        // The setup staircase's last step (deck U-2); an in-memory check after the first send.
        if (result && result.status !== 'failed') noteMilestone('first_message');
        return result;
      });
      return chainSend(sessionId, Promise.race([off, turn]).finally(() => {
        waiting.delete(callOff);
        if (!waiting.size && preparing.get(sessionId) === waiting) preparing.delete(sessionId);
      }));
    },
  }),
  defineChannel({ name: IPC.NATIVE_QUEUE_REMOVE, kind: 'handle', peerAllowed: true, scope: 'session', watched: controlled('queue-remove', ({ queueId }: { sessionId: string; queueId: string }) => ({ queueId })), handler: ({ sessionId, queueId }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.removeQueued(sessionId, queueId) : false) }),
  defineChannel({ name: IPC.NATIVE_QUEUE_SEND_NOW, kind: 'handle', peerAllowed: true, scope: 'session', watched: controlled('queue-send-now', ({ queueId }: { sessionId: string; queueId: string }) => ({ queueId })), holdWhileMoving: { answer: () => false }, handler: ({ sessionId, queueId }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.sendQueuedNow(sessionId, queueId) : false) }),
  // Fire-and-forget: the host never throws for an unknown id.
  defineChannel({ name: IPC.NATIVE_INTERRUPT, kind: 'on', peerAllowed: true, scope: 'session', watched: controlled('stop'), handler: ({ sessionId }, ctx) => {
    if (ctx.runtime?.agy.has(sessionId)) { ctx.runtime.agy.stop(sessionId); return; }
    // While a reply runs, Stop means the reply: a message on its way to the queue still goes there.
    if (ctx.runtime?.nativeHost.isIdle(sessionId)) for (const callOff of preparing.get(sessionId) ?? []) callOff();
    ctx.runtime?.nativeHost.interrupt(sessionId);
  } }),
  defineChannel({ name: IPC.NATIVE_RETRY, kind: 'on', peerAllowed: true, scope: 'session', watched: controlled('retry'), holdWhileMoving: { answer: () => undefined }, handler: ({ sessionId }, ctx) => { ctx.runtime?.nativeHost.retryStalledStep(sessionId); } }),
  // Try again / Keep going on an ended turn; the host refuses it unless the session is idle.
  defineChannel({ name: IPC.NATIVE_CONTINUE_TURN, kind: 'handle', peerAllowed: true, scope: 'session', watched: controlled('continue'), holdWhileMoving: { answer: () => false }, handler: ({ sessionId }, ctx) => ctx.runtime?.nativeHost.continueTurn(sessionId) ?? false }),
  defineChannel({ name: IPC.NATIVE_STARTUP_ACTION, kind: 'handle', handler: ({ sessionId, attemptId, action }, ctx) => {
    const host = ctx.runtime?.nativeHost;
    const ok = host?.startupAction(sessionId, attemptId, action) ?? false;
    return { ok, ...(host?.startupStateFor(sessionId) ? { state: host.startupStateFor(sessionId) } : {}) };
  } }),
  // Never throws across the bridge: a failure is a coded reason.
  defineChannel({
    name: IPC.NATIVE_COMPACT, kind: 'handle', peerAllowed: true, scope: 'session',
    watched: forwarded(({ focus }: { sessionId: string; focus?: string }) => (focus === undefined ? {} : { focus }), (r) => ({ ok: false as const, reason: 'error', detail: watchFailureText(r) })),
    holdWhileMoving: { answer: (to) => ({ ok: false as const, reason: 'error', detail: movingWords(to) } as any) },
    handler: async ({ sessionId, focus }, ctx) => {
      if (ctx.runtime?.agy.has(sessionId)) return ctx.runtime.agy.compact(sessionId, focus);
      try { return ctx.runtime ? await ctx.runtime.nativeHost.compact(sessionId, focus) : { ok: false as const, reason: 'not-live' }; }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),
  // /clear and /skill-name, deliberately open to a phone.
  defineChannel({
    name: IPC.NATIVE_CLEAR, kind: 'handle', peerAllowed: true, scope: 'session',
    watched: forwarded(() => ({}), (r) => ({ ok: false as const, reason: 'error', detail: watchFailureText(r) })),
    holdWhileMoving: { answer: (to) => ({ ok: false as const, reason: 'error', detail: movingWords(to) } as any) },
    handler: ({ sessionId }, ctx) => {
      if (ctx.runtime?.agy.has(sessionId)) return ctx.runtime.agy.clear(sessionId);
      try { return ctx.runtime!.nativeHost.clear(sessionId); }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),
  defineChannel({
    name: IPC.NATIVE_INVOKE_SKILL, kind: 'handle', peerAllowed: true, scope: 'session',
    watched: forwarded(({ skill, args }: { sessionId: string; skill: string; args?: string }) => ({ skill, ...(args === undefined ? {} : { args }) }), (r) => ({ ok: false as const, reason: 'error', detail: watchFailureText(r) })),
    holdWhileMoving: { answer: (to) => ({ ok: false as const, reason: 'error', detail: movingWords(to) } as any) },
    handler: async ({ sessionId, skill, args }, ctx) => {
      try {
        const result = await ctx.runtime!.nativeHost.invokeSkill(sessionId, skill, args);
        // A built-in the launch download has not brought yet: fetch it now, so Try again can work.
        if (!result.ok && result.reason === 'not-a-skill' && result.detail !== 'claude-code-only' && isBundledSkill(skill)) {
          void skillsDeps().skillProvider.ensureBundledPluginsInstalled();
        }
        return result;
      }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),

  // The picker's switch; the model-used write happens only once it really switched.
  defineChannel({
    name: IPC.NATIVE_SWITCH_MODEL, kind: 'handle', peerAllowed: true, scope: 'session',
    // the running device checks the model against ITS OWN list and does the switch; a refusal comes back as the picker's own "failed" answer (it never closes as if it changed)
    watched: forwarded(({ binding, summarize }: { sessionId: string; binding: unknown; summarize?: boolean }) => ({ binding, ...(summarize === undefined ? {} : { summarize }) }), (r) => ({ status: 'failed' as const, reason: 'error' as const, detail: watchFailureText(r) })),
    holdWhileMoving: { answer: (to) => ({ status: 'failed' as const, reason: 'error' as const, detail: movingWords(to) }) },
    handler: async ({ sessionId, binding, summarize }, ctx) => {
      try {
        if (!ctx.runtime) return { status: 'failed' as const, reason: 'not-live' as const };
        // Antigravity: `{ modelId:'', effort }` sets only the thinking level; a modelId sets only the model family.
        if (ctx.runtime.agy.has(sessionId)) {
          const { effort, mode } = binding as { effort?: unknown; mode?: unknown };
          // WHY not native:set-permission-mode: that channel's word is recorded as the app's own `permissionMode`, where "auto" switches a check off.
          if (typeof mode === 'string' && mode) return await ctx.runtime.agy.setMode(sessionId, mode);
          if (typeof effort === 'string' && effort) {
            const set = await ctx.runtime.agy.setEffort(sessionId, effort);
            if (set.status === 'switched') await keepEffort(sessionId, effort);
            return set;
          }
          return await ctx.runtime.agy.setModel(sessionId, binding.modelId);
        }
        const result = await ctx.runtime.nativeHost.switchModel(sessionId, binding, summarize === true);
        if (result.status === 'switched') await recordModelUsed(ctx, sessionId);
        return result;
      } catch (err: any) { return { status: 'failed' as const, reason: 'error' as const, detail: err?.message ?? String(err) }; }
    },
  }),
  // One chat's context size; unknown sizes are refused here.
  defineChannel({
    name: IPC.NATIVE_SET_CONTEXT_SIZE, kind: 'handle',
    handler: async ({ sessionId, mode, summarize }, ctx) => {
      try {
        if (!ctx.runtime) return { status: 'failed' as const, reason: 'not-live' as const };
        if (!isContextMode(mode)) return { status: 'failed' as const, reason: 'error' as const, detail: 'Unknown context size.' };
        return await ctx.runtime.nativeHost.setContextSize(sessionId, mode, summarize === true);
      } catch (err: any) { return { status: 'failed' as const, reason: 'error' as const, detail: err?.message ?? String(err) }; }
    },
  }),
  // Thinking effort for ONE chat; the host refuses unknown values.
  defineChannel({
    name: IPC.NATIVE_SET_EFFORT, kind: 'handle', peerAllowed: true, scope: 'session',
    watched: forwarded(({ effort }: { sessionId: string; effort: string }) => ({ effort }), (r) => ({ status: 'failed' as const, reason: 'error' as const, detail: watchFailureText(r) })),
    holdWhileMoving: { answer: (to) => ({ status: 'failed' as const, reason: 'error' as const, detail: movingWords(to) }) },
    handler: async ({ sessionId, effort }, ctx) => {
      try {
        if (!ctx.runtime) return { status: 'failed' as const, reason: 'not-live' as const };
        const set = await ctx.runtime.nativeHost.setEffort(sessionId, effort);
        if (set.status === 'changed') await keepEffort(sessionId, String(effort));
        return set;
      } catch (err: any) { return { status: 'failed' as const, reason: 'error' as const, detail: err?.message ?? String(err) }; }
    },
  }),
  defineChannel({
    name: IPC.NATIVE_SET_BINDING, kind: 'handle',
    // WHY: the chat is moving with the model it has; a change now would be lost or split the two devices
    holdWhileMoving: { answer: () => false },
    handler: async ({ sessionId, binding }, ctx) => {
      const ok = ctx.runtime ? await ctx.runtime.nativeHost.setBinding(sessionId, binding) : false;
      if (ok) await recordModelUsed(ctx, sessionId);
      return ok;
    },
  }),
  // setPermissionMode THROWS on an unknown mode, so no false "applied".
  defineChannel({
    name: IPC.NATIVE_SET_PERMISSION_MODE, kind: 'handle', peerAllowed: true, scope: 'session',
    // The mode of a chat another device runs is changed by that device (its own list of modes). A refusal, or a chat that is moving, THROWS, which the chip reads as "leave the mode as it was".
    watched: forwarded(({ mode }: { sessionId: string; mode: string }) => ({ mode }), (r) => { throw new Error(watchFailureText(r)); }),
    holdWhileMoving: { answer: (to) => { throw new Error(movingWords(to)); } },
    handler: ({ sessionId, mode }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.setPermissionMode(sessionId, mode) : null) as any,
  }),
  // Read-only, never throws; 'ask' is the host's own default for an unknown or non-live id.
  defineChannel({ name: IPC.NATIVE_GET_PERMISSION_MODE, kind: 'handle', peerAllowed: true, scope: 'session', watched: forwarded(() => ({}), (r) => { throw new Error(watchFailureText(r)); }), handler: ({ sessionId }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.getPermissionMode(sessionId) : 'ask') }),
  defineChannel({ name: IPC.NATIVE_GET_CONTEXT_PREFERENCES, kind: 'handle', handler: (_p, ctx) => requireNativeEnabled(ctx).contextSettings.read() }),
  defineChannel({
    name: IPC.NATIVE_SET_CONTEXT_PREFERENCES, kind: 'handle',
    // WHY refuse an absent runtime: a success would claim a save that never happened.
    handler: ({ patch }, ctx) => requireNativeEnabled(ctx).contextSettings.update(patch),
  }),
  defineChannel({ name: IPC.NATIVE_GET_STEP_GUARD, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.read() : null }),
  defineChannel({ name: IPC.NATIVE_SET_STEP_GUARD, kind: 'handle', handler: ({ value }, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.update(value) : null }),
  defineChannel({ name: IPC.NATIVE_GET_SPEND_PAUSE, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.readSpendPause() : null }),
  defineChannel({ name: IPC.NATIVE_SET_SPEND_PAUSE, kind: 'handle', handler: ({ value }, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.updateSpendPause(value) : null }),
  defineChannel({ name: IPC.NATIVE_GET_AUTO_CHECK, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.readAutoCheck() : null }),
  // Only a literal true switches the check on: a garbled value from another build leaves it off.
  defineChannel({ name: IPC.NATIVE_SET_AUTO_CHECK, kind: 'handle', handler: ({ value }, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.updateAutoCheck(value === true) : null }),

  defineChannel({ name: IPC.NATIVE_SESSIONS_LIST, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.nativeHost.listAsync() : [] }),
  // G-1: the Bash card's Stop button, on every surface.
  defineChannel({ name: IPC.NATIVE_KILL_SHELL, kind: 'handle', peerAllowed: true, scope: 'session', watched: controlled('kill-shell', ({ shellId }: { sessionId: string; shellId: string }) => ({ shellId })), handler: ({ sessionId, shellId }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.killShell(sessionId, shellId) : { ok: false as const, reason: 'not-live' }) }),
  // The password never leaves this expression: it is read once, handed to the host, and nothing here (and
  // nothing the table logs, which is only an error's message) retains or prints it. A non-string or empty one
  // is refused as `false`, the host's own "unknown or expired ask" answer, rather than thrown at.
  defineChannel({
    name: IPC.NATIVE_SUBMIT_ADMIN_PASSWORD, kind: 'handle',
    handler: (payload, ctx) => ctx.runtime && typeof payload?.password === 'string' && payload.password.length > 0
      ? ctx.runtime.nativeHost.submitAdminPassword(payload.requestId, payload.password)
      : false,
  }),
  // "What the assistant was given": one file's text. The assistant host answers for its own sessions; others are
  // read from disk. A phone gets only instruction and skill files, judged on the REAL path, found from an open
  // session's folder.
  defineChannel({
    name: IPC.NATIVE_SESSION_CONTEXT_TEXT, kind: 'handle',
    handler: async ({ sessionId, kind, id }, ctx) => {
      // First: an Antigravity chat's files come from its own record; the lookups below would open Claude's.
      const agyFile = await ctx.runtime?.agy?.contextFile?.(sessionId, kind, id);
      if (agyFile !== undefined) return readAgyContextFile(agyFile, ctx.door === 'remote' || !ctx.desktop);
      const host = ctx.runtime?.nativeHost;
      if (ctx.door === 'remote' || !ctx.desktop) {
        // A phone reads only these three kinds. For a skill it sends an id; the computer finds the folder.
        if ((kind !== 'project' && kind !== 'user' && kind !== 'skill') || !ctx.remote) {
          if (!host) return { error: 'not-live' };
          return host.sessionContextText(sessionId, kind as 'project' | 'skill', id);
        }
        const sessions = { getSession: (sid: string) => { const cwd = ctx.remote!.sessionCwd(sid); return cwd ? { cwd } : undefined; } };
        const sessionCwd = sessions.getSession(sessionId)?.cwd;
        // One judge for every phone read. It must run BEFORE any byte is read and before the host is asked.
        const judge = async (file: string): Promise<{ real: string } | { error: string }> => {
          if (await isPhoneDeniedFile(file)) return { error: KEPT_ON_COMPUTER };
          try {
            const real = await fs.promises.realpath(file);
            const st = await fs.promises.stat(real);
            if (!st.isFile()) return { error: 'unreadable' };
            if (st.size > PHONE_CONTEXT_MAX_BYTES) return { error: 'too-large' };
            if (kind === 'skill' && !(await insideSkillsRoot(real, sessionCwd))) return { error: KEPT_ON_COMPUTER };
            return { real };
          } catch { return { error: 'unreadable' }; }
        };
        // Project files ask the host first; skills are judged first. The host's path is judged too.
        const askHost = async (): Promise<unknown | undefined> => {
          if (!host) return undefined;
          const fromHost = host.sessionContextText(sessionId, kind, id);
          if ('error' in fromHost && fromHost.error === 'not-live') return undefined;
          if (!('error' in fromHost)) {
            // No path means nothing to judge, so it is not sent: fall through to our own lookup.
            if (typeof fromHost.path !== 'string') return undefined;
            if (await isPhoneDeniedFile(fromHost.path)) return { error: KEPT_ON_COMPUTER };
            if ((fromHost.full?.length ?? fromHost.text?.length ?? 0) > PHONE_CONTEXT_MAX_BYTES) return { error: 'too-large' };
          }
          return fromHost;
        };
        if (kind === 'project') {
          const answered = await askHost();
          if (answered !== undefined) return answered as never;
        }
        if (kind === 'project' && !sessionCwd) return { error: 'not-live' };
        const found = kind === 'project' ? await findProjectInstructionsPath(sessionCwd!) : kind === 'skill' ? locateSkillCached(sessions, sessionId, id) : locateContextFile(sessions, sessionId, kind, id);
        const located = typeof found === 'string' ? { path: found } : found ?? { error: 'not-found' };
        if ('error' in located) {
          // The host may have loaded a skill our scan cannot place.
          if (kind !== 'project') { const answered = await askHost(); if (answered !== undefined) return answered as never; }
          return located;
        }
        const judged = await judge(located.path);
        if ('error' in judged) return judged;
        if (kind !== 'project') { const answered = await askHost(); if (answered !== undefined) return answered as never; }
        // Read exactly the path that was judged (no second lookup).
        try {
          const text = await fs.promises.readFile(judged.real, 'utf8');
          return { path: located.path, text, full: text, truncated: false };
        } catch { return { error: 'unreadable' }; }
      }
      if (host) {
        const fromHost = host.sessionContextText(sessionId, kind, id);
        if (!('error' in fromHost) || fromHost.error !== 'not-live') return fromHost;
      }
      return readWholeContextFile(ctx.desktop.sessionManager, sessionId, kind, id);
    },
  }),
];
