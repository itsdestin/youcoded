// Shared rig for the NativeSessionHost scenario tests (native-host-*.test.ts): one place that builds a host with
// NAMED options (the real constructor has fifteen positional ones), a temp folder per test that is cleaned up with
// every host it made, waiters for the events a turn emits, and fixtures for the helper ("specialist") ledger.
import { vi, beforeEach, afterEach, expect } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { NativeHome } from '../../src/main/native-home';
import { SessionStore } from '../../src/main/harness/session-store';
import { NativeSessionHost } from '../../src/main/harness/native-session-host';
import { OWNER } from '../../src/main/harness/specialists/delegation-ledger';
import type { DelegationRecord } from '../../src/main/harness/specialists/delegation-ledger';
import { scriptedModel, stream, textChunks, toolCallChunk, finishChunk } from './scripted-model';

export const BINDING = { providerId: 'openrouter', modelId: 'm' } as const;
export const NO_CONTEXT = async () => ({ contextLength: null, totalSlots: null });

// WHY the cast: the finish part is deliberately sparse (no raw finish reason, no token split); the host must cope
// with exactly this shape, so the fixture is not padded to the full type.
export const CHUNKS = ([
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: 'Hi there' }, { type: 'text-end', id: 'p1' },
  { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 3 }, outputTokens: { total: 2 } } },
] as unknown) as LanguageModelV4StreamPart[];
/** A model that answers every request with one short text reply. */
export const factory = async () => new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: CHUNKS }) }) }) as any;
/** Same reply, trickled out slowly so a test can catch the turn mid-stream. */
export function delayedStream(chunks: any[], delayMs: number): ReadableStream {
  return new ReadableStream({
    async start(controller) {
      try { for (const c of chunks) { await new Promise((r) => setTimeout(r, delayMs)); controller.enqueue(c); } controller.close(); }
      catch { /* cancelled mid-emit: expected on abort */ }
    },
  });
}
export const delayedFactory = async () => new MockLanguageModelV4({ doStream: async () => ({ stream: delayedStream(CHUNKS, 15) }) }) as any;
/** One turn, two steps: a gated Write, then a stop. Fresh per call so the step counter resets each turn. */
export const writeFactory = async () => scriptedModel([
  stream(toolCallChunk('c1', 'Write', { file_path: 'note.txt', content: 'hi' }), finishChunk('tool-calls')),
  stream(...textChunks('t', 'done'), finishChunk('stop')),
]) as any;
/** A model that runs one scripted tool call, then stops. */
export const toolOnce = (name: string, input: unknown) => async () => scriptedModel([
  stream(toolCallChunk('c1', name, input), finishChunk('tool-calls')),
  stream(...textChunks('t', 'done'), finishChunk('stop')),
]) as any;

export function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

export interface HostOpts {
  model?: any; store?: SessionStore;
  context?: (b: any) => Promise<any>; providerType?: (b: any) => Promise<any>; vision?: (b: any) => Promise<boolean | null>;
  /** The whole catalog answer (pictures and tools); wins over `vision`. */
  support?: (b: any) => Promise<{ vision?: boolean; tools?: boolean } | null>;
  pricing?: (b: any) => Promise<any>; perms?: any; services?: any; skills?: any; mcp?: any;
  /** Gives the host a NativeHome: the helper ledger, saved permission modes and delegated-model choices need one. */
  home?: boolean; catalog?: any; stepGuard?: () => number | null; continuation?: any;
}
type Ctx = { root: string; hosts: NativeSessionHost[]; make: (o?: HostOpts) => NativeSessionHost };

/** Registers the per-test temp folder and teardown. Returns a handle whose `make()` builds hosts that are destroyed
 *  (and their fire-and-forget ledger writes awaited) before the folder is removed. */
export function withRig(): Ctx {
  const ctx = { root: '', hosts: [] as NativeSessionHost[] } as Ctx;
  ctx.make = (o: HostOpts = {}) => {
    const home = new NativeHome(ctx.root);
    const h = new NativeSessionHost(o.store ?? new SessionStore(home), o.model ?? factory, (o.context ?? NO_CONTEXT) as any,
      (o.providerType ?? (async () => null)) as any, (o.support ?? (async (b: any) => { const v = await o.vision?.(b); return v == null ? null : { vision: v }; })), o.pricing as any, o.perms, '9.9.9',
      o.services, o.skills, o.mcp, o.home ? home : undefined, o.catalog, o.stepGuard, o.continuation ?? {});
    ctx.hosts.push(h);
    return h;
  };
  beforeEach(() => { ctx.root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-host-')); ctx.hosts = []; });
  afterEach(async () => {
    vi.restoreAllMocks();
    // WHY: tearing down a parent marks still-running helpers 'interrupted' fire-and-forget; removing the folder
    // before that write lands hit ENOTEMPTY on CI, so wait for the rows to settle.
    for (const h of ctx.hosts) {
      const ledger = (h as any).ledger;
      const running: string[] = ledger ? [...(h as any).live.keys()].flatMap((id) => (ledger.listFor(ctx.root, id) ?? [])
        .filter((r: any) => r.status === 'running' && (h as any).live.has(r.childId)).map((r: any) => `${id}/${r.childId}`)) : [];
      await h.destroyAll();
      for (const key of running) {
        const [p, c] = key.split('/');
        await vi.waitFor(() => expect(ledger.listFor(ctx.root, p).find((r: any) => r.childId === c)?.status).not.toBe('running')).catch(() => {});
      }
    }
    fs.rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  return ctx;
}

export const entryOf = (h: NativeSessionHost, id: string): any => (h as any).live.get(id);
export const sessionOf = (h: NativeSessionHost, id: string): any => entryOf(h, id)?.session;
export const open = (h: NativeSessionHost, root: string, sessionId = 's-1', extra: Record<string, unknown> = {}) =>
  h.create({ sessionId, cwd: root, binding: BINDING, ...extra } as any);

export function waitForTurnComplete(host: NativeSessionHost, n = 1): Promise<void> {
  return new Promise((resolve) => {
    let count = 0;
    const on = (e: any) => { if (e.type === 'turn-complete' && ++count >= n) { host.off('transcript-event', on); resolve(); } };
    host.on('transcript-event', on);
  });
}
export function waitForEvent(h: NativeSessionHost, match: (e: any) => boolean): Promise<any> {
  return new Promise((res) => { const on = (e: any) => { if (match(e)) { h.off('transcript-event', on); res(e); } }; h.on('transcript-event', on); });
}
/** Resolves with the request id of the next permission question the host raises. */
export function firstAsk(h: NativeSessionHost): Promise<string> {
  return new Promise((res) => {
    const on = (e: any) => { if (e.type === 'PermissionRequest') { h.off('hook-event', on); res(e.payload._requestId); } };
    h.on('hook-event', on);
  });
}
/** Resolves once a session's (or a helper's) turn is genuinely in flight. */
export function waitForTurnInFlight(host: NativeSessionHost, sessionId: string): Promise<void> {
  return new Promise((resolve) => {
    const on = (e: any) => {
      if (e?.sessionId !== sessionId && e?.data?.agentId !== sessionId) return;
      host.off('transcript-event', on); resolve();
    };
    host.on('transcript-event', on);
  });
}
/** Send one message and wait for the whole turn, its saves, and any delivery pass it started. */
export async function talk(h: NativeSessionHost, id: string, text: string, extra: any[] = []): Promise<void> {
  const done = waitForTurnComplete(h, 1);
  const r = (h.send as any)(id, text, ...extra);
  if (r.status === 'failed') throw new Error(`send refused: ${r.reason}`);
  await done;
  await entryOf(h, id)?.running;
  await h.drain(id);
}
/** Records every event of some types from a host. */
export function record(h: NativeSessionHost, ...types: string[]): any[] {
  const out: any[] = [];
  h.on('transcript-event', (e: any) => { if (!types.length || types.includes(e.type)) out.push(e); });
  return out;
}
export const injected = (events: any[], kind = 'specialist-report') => events.filter((e) => e.data?.injected === kind);

/** Runs one whole turn and says whether it raised a permission question (denying it so the turn can end). */
export async function turnAsked(h: NativeSessionHost, id: string, text: string): Promise<boolean> {
  let asked = false;
  const on = (e: any) => {
    if (e.type !== 'PermissionRequest' || asked) return;
    asked = true; h.respondPermission(e.payload._requestId, { decision: { behavior: 'deny' } });
  };
  h.on('hook-event', on);
  await talk(h, id, text);
  h.off('hook-event', on);
  return asked;
}

// ---- helper ledger fixtures -------------------------------------------------------------------------------
export const ledgerOf = (h: NativeSessionHost): any => (h as any).ledger;
/** Writes one helper row for a parent. Defaults to a finished, undelivered background report. */
export async function seedRecord(h: NativeSessionHost, root: string, parent: string, over: Partial<DelegationRecord> = {}): Promise<DelegationRecord> {
  const rec = {
    childId: 'done-child', parentToolCallId: 'tc', agentType: 'explorer', title: 'Nadia', workDir: root, description: 'fixture',
    background: true, status: 'completed', startedAt: Date.now(), endedAt: Date.now(), delivered: false, rawReport: 'durable report',
    owner: OWNER, missedSteers: [], ...over,
  } as DelegationRecord;
  await ledgerOf(h).recordStart(root, parent, rec);
  return rec;
}
export const rowOf = (h: NativeSessionHost, root: string, parent: string, childId: string): any =>
  ledgerOf(h).listFor(root, parent).find((r: any) => r.childId === childId);
