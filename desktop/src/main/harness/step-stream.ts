// One model stream, read under an inactivity watchdog: what it streams reaches the screen as it arrives, and a silent
// provider is warned about, re-run once, parked for a manual Retry or failed.
import type { ModelMessage } from 'ai';
import type { TranscriptEventType, DataOf } from '../../shared/types';
import { toReport, type PrefillProgress } from '../providers/prefill-progress';
import { reasoningMetadataIsSigned } from './truncation-recovery';
import { APPROX_CHARS_PER_TOKEN, messagesTokens } from './message-size';
import type { ParallelToolCallMetadata, ToolCall } from './harness-session';
import type { CallIds } from './unique-call-ids';

// One accessor for the chunk field.
function deltaText(part: any): string { return part.text ?? part.delta ?? ''; }

// A provider can hold the socket open and send nothing: warn after the first delay, act after the second.
const STALL_WARNING_MS = 60_000;          // silence tolerated before we warn
const STALL_RETRY_COUNTDOWN_MS = 15_000;  // grace after the warning before acting
/** Minimum gap between argument-progress emits per call. */
const TOOL_PREPARING_EMIT_MS = 300;
// consumeStep's retry signal. Automatic: only on the first attempt with nothing countable streamed (argument fragments
// do not count: nothing ran or shows). Manual: must emit dropPart first, or the re-run merges into the old text.
export const STALL_RETRY: unique symbol = Symbol('stall-retry');
// Silence outlasted the countdown and no retry is safe.
export class StreamStallError extends Error {
  /** A model still reading its prompt has not "stopped responding". */
  constructor(totalMs: number, phase: 'prefill' | 'streaming' = 'streaming', promptTokens = 0) {
    const secs = Math.round(totalMs / 1000);
    super(
      phase === 'prefill'
        ? `The model didn't begin responding within ${secs} seconds while reading a `
          + `${promptTokens.toLocaleString()}-token request. Long requests take longer to start, `
          + `so a shorter one may work.`
        : `The model stopped responding — no data received for ${secs} seconds.`,
    );
    this.name = 'StreamStallError';
  }
}

// Under this prompt size, no "reading your prompt" notice (it would only flicker).
const PROMPT_PROCESSING_NOTICE_TOKENS = 2_000;
// Before prefill the engine may load a model for minutes with no signal, so the base is generous.
const PREFILL_BASE_MS = 240_000;
const PREFILL_MS_PER_TOKEN = 20;          // ≈50 tok/s of prompt processing
const PREFILL_MAX_MS = 15 * 60_000;       // a hung server must still surface

export function prefillBudgetMs(promptTokens: number): number {
  const scaled = PREFILL_BASE_MS + Math.max(0, promptTokens) * PREFILL_MS_PER_TOKEN;
  return Math.min(scaled, PREFILL_MAX_MS);
}

export function validParallelToolCall(value: unknown): ParallelToolCallMetadata | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.itemId !== 'string' || typeof v.toolCallId !== 'string'
    || typeof v.toolName !== 'string' || typeof v.input !== 'string'
    || !Number.isInteger(v.index) || !Number.isInteger(v.count)
    || Number(v.index) < 0 || Number(v.count) <= Number(v.index)) return undefined;
  return {
    itemId: v.itemId, toolCallId: v.toolCallId, toolName: v.toolName,
    input: v.input, index: Number(v.index), count: Number(v.count),
  };
}

export interface StepStreamDeps {
  opts: { isSpecialistChild?: boolean; stallWarningMs?: number; stallCountdownMs?: number; prefillWarningMs?: number };
  running: () => boolean;
  announcePrefill: () => boolean;
  /** A summary request still reading its prompt is alive too. */
  rearmSummary: () => void;
  emit: <T extends TranscriptEventType>(type: T, data: DataOf<T>) => string;
}

export interface StreamRequest {
  /** What is being sent, for the prefill budget. */
  messages: ModelMessage[];
  systemText: string;
  abortSignal: AbortSignal;
  isFirstAttempt: boolean;
  /** Gives each call an id no earlier call in this chat has. */
  callIds: CallIds;
  /** The route signs its thinking. */
  signed: boolean;
  reportPartial: (text: string) => void;
  registerRetraction: (retract: () => void) => void;
  onOutput: () => void;
  /** A retried attempt's words stay up until this one writes some; true while they are waiting. */
  holdsWords: () => boolean;
  /** This attempt replaces the failed one: erases it, if it is still up. */
  replace: () => void;
  /** `drop` erases a retried attempt, whose words were `text`. */
  displace: (drop: () => void, text: string) => void;
  onInterrupted: () => void;
  onSpend: (spend: () => { inputTokens: number; outputTokens: number } | null) => void;
  recordEvent: (uuid: string, kind: 'text' | 'reasoning') => void;
  abandonAttempt: () => void;
}

export class StepStreams {
  // llama.cpp prefill progress is throttled to 400ms; the final reading always goes through.
  private lastPrefillEmitAt = 0;
  /** Prefill progress is proof of life and must reset the watchdog, or a slow prefill is killed and restarted. */
  private rearmStallWatchdog: (() => void) | null = null;
  /** This turn already parked on a stall: later steps and retries park too instead of failing on the first-byte clock.
   *  Cleared each turn. */
  private turnEverParked = false;
  /** Set only while a step is parked, which is the race guard for Retry. */
  private resolveRetry: (() => void) | null = null;
  private lastPrefillReading: PrefillProgress | null = null; // previous reading → toReport's per-batch ETA rate
  /** What grew the context this step. */
  private prefillSource: 'prompt' | 'tool-output' = 'prompt';
  // Previous step's prompt size, for "how much is new". 0 = full prefill (first step, or history rewritten).
  private lastStepPromptTokens = 0;

  constructor(private readonly deps: StepStreamDeps) {}

  startTurn(): void {
    this.turnEverParked = false;
    this.lastStepPromptTokens = 0;   // a new turn always begins with a full prefill
  }

  /** The local engine already holds this much of the prompt. */
  alreadyRead(promptTokens: number): void { this.lastStepPromptTokens = promptTokens; }

  /** Manual Retry of the parked step; completed calls stay. False if it already moved on (the race guard). */
  retryStalled(): boolean {
    const resolve = this.resolveRetry;
    if (!resolve) return false;
    this.resolveRetry = null;
    resolve();
    return true;
  }

  prefillProgress(p: PrefillProgress): void {
    // Only meaningful before output.
    if (!this.deps.running()) return;
    // Re-arm before throttling, or the throttle could cause a stall.
    this.rearmStallWatchdog?.(); this.deps.rearmSummary();   // a summary request still READING is alive too
    // Below the re-arm on purpose.
    if (!this.deps.announcePrefill()) return;
    const report = toReport(p, this.lastPrefillReading); // kept even when throttled below; other streams ignored
    this.lastPrefillReading = p;
    const isFinal = report.newProcessed >= report.newTotal;
    const now = Date.now();
    if (!isFinal && now - this.lastPrefillEmitAt < 400) return;
    this.lastPrefillEmitAt = now;
    this.deps.emit('assistant-thinking', {
      promptProcessing: {
        // New work only, so the percentage does not fall.
        promptTokens: report.newTotal,
        budgetMs: 0,
        source: this.prefillSource,
        processed: report.newProcessed,
        cached: report.cache,
        etaMs: report.etaMs,
        // The screen extrapolates the rate from it.
        timeMs: report.timeMs,
      },
    });
  }

  /** STALL_RETRY means re-run; StreamStallError means it cannot be retried; an error part is thrown. */
  async read(result: { fullStream: unknown; usage: PromiseLike<unknown>; finishReason: PromiseLike<unknown> }, req: StreamRequest) {
    const { abortSignal, isFirstAttempt } = req;
    let assistantText = '';
    let reasoningText = '';
    // Only the provider knows whether thinking is signed.
    let reasoningSigned = req.signed;
    let outputChars = 0;
    const toolCalls: ToolCall[] = [];
    let interrupted = false;
    // After any output a retry would duplicate, so a later stall must not re-run.
    let emittedAny = false;

    // Raced against abort: a stream that ignores it would hang `for await` forever.
    const iterator = (result.fullStream as AsyncIterable<any>)[Symbol.asyncIterator]();
    // The turn's signal outlives the step; remove the listener in finally.
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<'aborted'>((resolve) => {
      if (abortSignal.aborted) resolve('aborted');
      else {
        onAbort = () => resolve('aborted');
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });

    // Watchdog: a warning after silence, then 'stall'. Re-armed on every real chunk.
    const warnMs = this.deps.opts.stallWarningMs ?? STALL_WARNING_MS;
    const countdownMs = this.deps.opts.stallCountdownMs ?? STALL_RETRY_COUNTDOWN_MS;
    // Before the first chunk the model is reading the prompt, which can take minutes locally. Use messagesTokens:
    // stringifying image bytes inflates hugely.
    const promptTokens = messagesTokens(req.messages)
      + Math.ceil(req.systemText.length / APPROX_CHARS_PER_TOKEN);
    // Only the new part is prefilled (cached prefix); a shrunk total means a full prefill.
    const newTokens = this.lastStepPromptTokens > 0 && promptTokens >= this.lastStepPromptTokens
      ? promptTokens - this.lastStepPromptTokens
      : promptTokens;
    this.lastStepPromptTokens = promptTokens;
    // The budget scales on the total: cache reuse is optimistic.
    const firstChunkMs = this.deps.opts.prefillWarningMs ?? this.deps.opts.stallWarningMs ?? prefillBudgetMs(promptTokens);
    // After a tool call the new content is the tool output, not "your prompt".
    const lastMsg = req.messages[req.messages.length - 1];
    const source: 'prompt' | 'tool-output' = lastMsg?.role === 'tool' ? 'tool-output' : 'prompt';
    this.prefillSource = source;
    this.lastPrefillEmitAt = 0;   // fresh throttle window per step
    let sawFirstChunk = false;
    let firstChunkAt = 0;   // when generation actually began (see StepResult.generationMs)
    // Billed only once output was produced; an error before that is a refusal.
    req.onSpend(() => sawFirstChunk && outputChars > 0
      ? { inputTokens: promptTokens, outputTokens: Math.ceil(outputChars / APPROX_CHARS_PER_TOKEN) } : null);
    let warned = false;
    let parked = false;
    let stageTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveStall: (v: 'stall') => void;
    const stallPromise = new Promise<'stall'>((resolve) => { resolveStall = resolve; });
    // Separate from abort: Retry must not end the turn.
    let signalRetry!: () => void;
    const retryPromise = new Promise<'retry'>((resolve) => { signalRetry = () => resolve('retry'); });
    let quietSince = Date.now();
    const armWatchdog = () => {
      clearTimeout(stageTimer);
      quietSince = Date.now();
      stageTimer = setTimeout(() => {
        warned = true;
        // Silent re-run only on the first attempt with nothing countable streamed (argument fragments do not count).
        const willRetry = !emittedAny && isFirstAttempt;
        this.deps.emit('assistant-thinking', { stallWarning: { retryInMs: countdownMs, willRetry } });
        stageTimer = setTimeout(() => {
          // Park (leave the reader open, keep listening) when not auto-retrying and this attempt streamed or the turn
          // parked before. A never-started first attempt still errors. Never for a helper: it has no card, so it would
          // hang its parent.
          if (!this.deps.opts.isSpecialistChild && (sawFirstChunk || this.turnEverParked) && !willRetry) {
            parked = true;
            this.turnEverParked = true;
            this.resolveRetry = signalRetry;
            this.deps.emit('assistant-thinking', { stalled: true, silentMs: Date.now() - quietSince });
            return;
          }
          resolveStall('stall');
        }, countdownMs);
      }, sawFirstChunk ? warnMs : firstChunkMs);
    };
    this.rearmStallWatchdog = armWatchdog;
    // Local engines only, on the new tokens: say the model is reading rather than hung.
    if (this.deps.announcePrefill() && newTokens >= PROMPT_PROCESSING_NOTICE_TOKENS) {
      this.deps.emit('assistant-thinking', {
        promptProcessing: { promptTokens: newTokens, budgetMs: firstChunkMs, source },
      });
    }
    armWatchdog();

    // Fresh per attempt; display only.
    const preparing = new Map<string, { toolName: string; chars: number; lastEmitAt: number }>();
    // A manual Retry removes these.
    const emittedPartIds = new Set<string>();
    const textPartIds = new Set<string>();
    // Behind a failed attempt's words nothing shows until this one has words or calls: the screen can only drop
    // parts from the end, so anything shown after the old words would pin or take them.
    let holding = req.holdsWords();
    const held: Array<() => void> = [];
    const show = (emit: () => void) => { if (holding) held.push(emit); else emit(); };
    const release = () => {
      holding = false;
      req.replace();
      for (const emit of held.splice(0)) emit();
    };
    // A card shown ahead of the old words would block their removal, so it waits with the rest.
    const showPreparing = (toolPreparing: NonNullable<DataOf<'assistant-thinking'>['toolPreparing']>) => {
      const emit = () => { this.deps.emit('assistant-thinking', { toolPreparing }); };
      if (!holding) { req.replace(); emit(); return; }
      this.deps.emit('assistant-thinking', {});   // still alive
      if (!toolPreparing.chars) held.push(emit);   // a held progress count is stale by release
    };
    // Only a retry erases an attempt, on every surface.
    const retractAttempt = () => {
      for (const [prepId, entry] of preparing) {
        this.deps.emit('assistant-thinking', {
          toolPreparing: { toolCallId: prepId, toolName: entry.toolName, chars: entry.chars, cleared: true },
        });
      }
      // Before abandonAttempt: the session reads this attempt's events in case it has to keep them.
      if (emittedPartIds.size > 0) {
        req.displace(() => {
          req.reportPartial('');
          this.deps.emit('assistant-thinking', { dropPart: { partIds: [...emittedPartIds] } });
        }, assistantText);
      }
      req.abandonAttempt();
    };
    req.registerRetraction(retractAttempt);

    try {
      while (true) {
        const nextPromise = iterator.next();
        const chunk = await Promise.race([nextPromise, abortPromise, stallPromise, retryPromise]);
        if (chunk === 'aborted') {
          // Swallow the late rejection and release the reader.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          req.onInterrupted();
          interrupted = true;
          break;
        }
        if (chunk === 'retry') {
          // Same teardown as the stall path.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          void Promise.resolve(result.usage).catch(() => {});
          void Promise.resolve(result.finishReason).catch(() => {});
          this.resolveRetry = null;
          retractAttempt();
          return STALL_RETRY;
        }
        if (chunk === 'stall') {
          // Swallow rejections nothing awaits.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          void Promise.resolve(result.usage).catch(() => {});
          void Promise.resolve(result.finishReason).catch(() => {});
          if (!emittedAny && isFirstAttempt) {
            retractAttempt();   // the re-run starts this step over
            return STALL_RETRY;
          }
          // A model that never started has not "stopped responding".
          throw new StreamStallError(
            (sawFirstChunk ? warnMs : firstChunkMs) + countdownMs,
            sawFirstChunk ? 'streaming' : 'prefill',
            promptTokens,
          );
        }
        if (chunk.done) break;
        // The first real chunk ends prefill. The SDK's synthetic `start` parts do not count, or the prefill budget
        // never applies.
        if (chunk.value?.type !== 'start' && chunk.value?.type !== 'start-step') {
          // Generation starts here.
          if (!sawFirstChunk) firstChunkAt = Date.now();
          sawFirstChunk = true;
        }
        if (warned || parked) {
          warned = false;
          parked = false;
          this.resolveRetry = null;
          this.deps.emit('assistant-thinking', {});
        }
        armWatchdog();
        const part = chunk.value;
        switch (part.type) {
          case 'text-delta': {
            const t = deltaText(part);
            if (!t) break;
            emittedAny = true;
            req.onOutput();
            assistantText += t; outputChars += t.length;
            const id = part.id ?? 'text-0';
            const soFar = assistantText;
            if (!holding) req.replace();
            show(() => {
              req.reportPartial(soFar);
              emittedPartIds.add(id);
              textPartIds.add(id);
              req.recordEvent(this.deps.emit('assistant-text', { text: t, partId: id }), 'text');
            });
            // Blank space is not an answer.
            if (holding && assistantText.trim()) release();
            break;
          }
          case 'reasoning-delta': {
            if (reasoningMetadataIsSigned(part.providerMetadata)) reasoningSigned = true;
            const t = deltaText(part);
            if (!t) break;
            reasoningText += t;
            emittedAny = true;
            req.onOutput();
            outputChars += t.length;
            const id = part.id ?? 'reasoning-0';
            if (holding) this.deps.emit('assistant-thinking', {});   // still alive
            else req.replace();
            // Reasoning path; without text it is only a heartbeat.
            show(() => {
              emittedPartIds.add(id);
              // Heartbeats are never persisted.
              req.recordEvent(this.deps.emit('assistant-thinking', { text: t, partId: id }), 'reasoning');
            });
            break;
          }
          case 'tool-input-start': {
            // Emitted unthrottled so the card appears at once. Here the call id is `id`, matching the later
            // toolCallId.
            const prepId = typeof part.id === 'string' ? part.id : '';
            const prepName = typeof part.toolName === 'string' ? part.toolName : '';
            if (!prepId || !prepName) break;
            const shownId = req.callIds.preparing(prepId);
            preparing.set(shownId, { toolName: prepName, chars: 0, lastEmitAt: Date.now() });
            showPreparing({ toolCallId: shownId, toolName: prepName, chars: 0 });
            break;
          }
          case 'tool-input-delta': {
            // Fragments are only counted. Not emittedAny: a stall mid-arguments must stay retryable.
            const deltaId = typeof part.id === 'string' ? req.callIds.preparing(part.id) : '';
            const entry = preparing.get(deltaId);
            if (!entry) break;
            entry.chars += typeof part.delta === 'string' ? part.delta.length : 0;
            const nowMs = Date.now();
            if (nowMs - entry.lastEmitAt < TOOL_PREPARING_EMIT_MS) break;
            entry.lastEmitAt = nowMs;
            showPreparing({ toolCallId: deltaId, toolName: entry.toolName, chars: entry.chars });
            break;
          }
          case 'tool-call': {
            // `input` is already parsed.
            emittedAny = true;
            req.onOutput();
            const rawParallel = (part.providerMetadata ?? part.providerOptions)?.openai?.parallelToolCall;
            const parallelToolCall = validParallelToolCall(rawParallel);
            toolCalls.push({
              toolCallId: req.callIds.claim(part.toolCallId), toolName: part.toolName, input: part.input,
              ...(parallelToolCall ? { parallelToolCall } : {}),
            });
            break;
          }
          case 'abort':
            // The SDK may report a Stop as an 'abort' part.
            req.onInterrupted();
            interrupted = true;
            break;
          case 'error':
            // `.error` is often a plain object: copy its fields, or it becomes "[object Object]" and loses statusCode.
            throw part.error instanceof Error
              ? part.error
              : (part.error && typeof part.error === 'object'
                ? Object.assign(new Error(), part.error as object)
                : new Error(String(part.error)));
        }
      }
    } finally {
      clearTimeout(stageTimer);
      if (onAbort) abortSignal.removeEventListener('abort', onAbort);
      // Late progress must not re-arm a finished step.
      this.rearmStallWatchdog = null;
      // A late Retry click is a no-op.
      this.resolveRetry = null;
      // `done` breaks before the clear above, so clear a parked card here on every exit.
      if (parked) this.deps.emit('assistant-thinking', {});
    }

    // A call is an answer too, once the reply that made it has arrived whole.
    if (!interrupted && toolCalls.length > 0) release();

    return {
      assistantText, reasoningText, reasoningSigned, outputChars, toolCalls, interrupted, firstChunkAt,
      // Completed cards keep their id, so filter them out.
      preparing: [...preparing]
        .filter(([prepId]) => !toolCalls.some((c) => c.toolCallId === prepId))
        .map(([prepId, entry]) => ({ toolCallId: prepId, toolName: entry.toolName, chars: entry.chars })),
      textPartIds: [...textPartIds],
    };
  }
}
