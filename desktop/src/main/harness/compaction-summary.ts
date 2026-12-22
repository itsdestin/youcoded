// The history summary request: its prompt, stall watchdog, one retry, and the bill held until a summary is committed.
import type { LanguageModel, ModelMessage } from 'ai';
import { ai, type AiSdk } from './ai-sdk';
import { withChatGptRequest } from '../providers/chatgpt-request-diagnostics';
import { cacheTokensForStep } from './cache-usage';
import { withoutThinking } from './reasoning-history';
import { adaptForWire, encodeImagesForWire } from './wire-adapter';
import { summarizePrompt, planContextBudget, isJunkSummary, summaryProvenanceNote, fitSummaryToolOutputs, hasSummaryHeadings, withoutReasoning, SUMMARY_NUDGE } from './compaction';
import { messageTokens, messagesTokens, requestFixedTokens, APPROX_CHARS_PER_TOKEN } from './message-size';
import type { CapabilityProfile } from './capability-profile';
import type { SessionReasoning } from './reasoning/session-policy';
import type { StepUsage } from './harness-session';

/** What the summary request reads from its session, live. */
export interface SummaryTurn {
  sessionId: string;
  reasoning: SessionReasoning;
  systemText(): string;
  profile(): CapabilityProfile;
  contextLength(): number | null | undefined;
  maxOutputTokens(): number;
  abort(): AbortController | null;
  interrupted(): boolean;
}

type SummaryResult = { text: string; usage?: StepUsage; threw?: boolean };

export class CompactionSummary {
  /** The last request found no room for its input: a retry cannot help. */
  inputCannotFit = false;
  /** Set while a request streams; progress re-arms its stall timer. */
  rearmWatchdog: (() => void) | null = null;
  /** Summaries are billed even when discarded; usage waits here for the next committed compact-summary event. */
  private unreported: StepUsage | null = null;

  constructor(private turn: SummaryTurn) {}

  private addUsage(u: StepUsage | undefined): void {
    if (!u) return;
    const p = this.unreported;
    this.unreported = p ? {
      inputTokens: p.inputTokens + u.inputTokens, outputTokens: p.outputTokens + u.outputTokens,
      cacheReadTokens: p.cacheReadTokens + u.cacheReadTokens, cacheCreationTokens: p.cacheCreationTokens + u.cacheCreationTokens,
    } : { ...u };
  }

  takeUsage(): StepUsage | undefined {
    const u = this.unreported; this.unreported = null; return u ?? undefined;
  }
  /** A commit that fell through must not lose the bill it claimed. */
  restoreUsage(u: StepUsage | undefined): void { this.addUsage(u); }

  /** A junk answer is asked for once more. '' means both were junk (keep history); a throw counts as junk. */
  async withRetry(model: LanguageModel, span: ModelMessage[], aiTools: Record<string, any>, focus?: string): Promise<{ text: string; usage?: StepUsage; threw?: boolean }> {
    // Measure as the budget does: reasoning ciphertext inflates JSON length.
    const spanChars = messagesTokens(span) * APPROX_CHARS_PER_TOKEN;
    this.inputCannotFit = false;   // per-request flag; a stale true from an earlier call must not skip this one
    // A failed request may work later, so it must never cause history to be dropped; only a useless answer may.
    let threw = false;
    // An answer without the template headings is asked for once more, keeping the first as fallback.
    let unstructured: { text: string; usage?: StepUsage; threw?: boolean } | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.turn.interrupted() || this.turn.abort()?.signal.aborted || this.inputCannotFit) break;   // retrying cannot help these
      let generated: { text: string; usage?: StepUsage; threw?: boolean } = { text: '' };
      try { generated = await this.generate(model, span, aiTools, focus, attempt === 0 ? false : unstructured ? 'template' : 'prose'); threw = generated.threw === true; } catch { threw = true; }
      this.addUsage(generated.usage);   // WHY: bill is owed even if this answer is junk
      if (isJunkSummary(generated.text, spanChars)) continue;
      if (hasSummaryHeadings(generated.text) || attempt > 0) return generated;
      unstructured = generated;
    }
    if (unstructured) return unstructured;
    return { text: '', threw };
  }

  /** Summarise the retired span without touching accepted history; an incomplete stream changes nothing. */
  async generate(model: LanguageModel, span: ModelMessage[], aiTools: Record<string, any>, focus?: string, nudge: false | 'prose' | 'template' = false): Promise<{ text: string; usage?: StepUsage; threw?: boolean }> {
    // The summariser reads what was said and done, never the model's thinking (pi; plan §1d item 8). Request copy only.
    span = withoutReasoning(span);
    // Keep the whole span: trimming its front loses the original request or splits a tool pair. Provenance goes last
    // so the cached bytes match.
    const instruction = summarizePrompt(focus) + summaryProvenanceNote(span)
      + (nudge === 'prose' ? '\n\nReply with the written summary only, as plain text. Do not call any tool or write tool-call markup.' : nudge === 'template' ? `\n\n${SUMMARY_NUDGE}` : '');
    const instructionTokens = Math.ceil(instruction.length / APPROX_CHARS_PER_TOKEN);
    const plan = planContextBudget({ assumedWindow: this.turn.profile().assumedContextWindow, contextLength: this.turn.contextLength() ?? null,
      fixedCost: requestFixedTokens(this.turn.systemText(), aiTools), summaryOverhead: instructionTokens,
      maxTokens: this.turn.maxOutputTokens() });
    // Shorten only the summariser's copy of oversized tool results, largest first.
    const spanBudget = plan.contextLength - plan.fixedCost
      - messageTokens({ role: 'user', content: instruction }) - plan.summaryAllowance - plan.margin
      - 32; // SDK wire envelope/role conversion varies by provider; leave small additional headroom.
    if (spanBudget <= 0 || plan.summaryAllowance <= 0) {
      this.inputCannotFit = true;
      return { text: '' };
    }
    const bounded = fitSummaryToolOutputs(span, spanBudget);
    if (!bounded) {
      this.inputCannotFit = true;
      return { text: '' };
    }
    // Shaped like the chat's own request (same system, tools, messages, options) so the provider's cache is read.
    // toolChoice 'none' blocks calls.
    const streamArgs: Parameters<AiSdk['streamText']>[0] = {
      model,
      system: this.turn.systemText(),
      messages: [...adaptForWire(withoutThinking(bounded), {   // WHY withoutThinking: thinking rule 8 — the summariser never reads the model's reasoning
         nativeImageToolResults: this.turn.profile().nativeImageToolResults, supportsVision: this.turn.profile().supportsVision }), { role: 'user', content: instruction } as ModelMessage],
      maxOutputTokens: plan.summaryAllowance,
      toolChoice: 'none',
      abortSignal: this.turn.abort()!.signal,
    };
    if (Object.keys(aiTools).length > 0) streamArgs.tools = aiTools;
    // A summary is a helper: the lowest thinking the model allows, so thinking cannot empty its allowance.
    const summaryReasoning = await this.turn.reasoning.optionsFor({ model, maxOutputTokens: plan.summaryAllowance, helper: true });
    if (Object.keys(summaryReasoning).length > 0) streamArgs.providerOptions = summaryReasoning;
    const result = withChatGptRequest(this.turn.sessionId, 'summary', () => ai().streamText({ ...streamArgs, messages: encodeImagesForWire(streamArgs.messages as ModelMessage[]) }));  // WHY: same once-per-image base64 as the chat request

    // Every read is raced against abort and watchdogs: local providers may ignore abort.
    const iterator = result.fullStream[Symbol.asyncIterator]();
    const abortSignal = this.turn.abort()!.signal;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let active = false;
    let stopped = false;
    let resolveStop!: () => void;
    const stopPromise = new Promise<'stop'>((resolve) => {
      resolveStop = () => { stopped = true; clearTimeout(stopTimer); resolve('stop'); };
      if (abortSignal.aborted) { resolveStop(); return; }
      abortSignal.addEventListener('abort', resolveStop, { once: true });
      const arm = () => {
        clearTimeout(stopTimer);
        stopTimer = setTimeout(() => { this.turn.abort()?.abort(); resolveStop(); }, active ? 60_000 : 5 * 60_000);
      };
      this.rearmWatchdog = () => { active = true; arm(); };
      arm();
    });

    try {
    let text = '';
    while (true) {
      const nextPromise = iterator.next();
      const chunk = await Promise.race([nextPromise, stopPromise]);
      if (chunk === 'stop') {
        nextPromise.catch(() => { /* benign: the request was given up on */ });
        iterator.return?.().catch(() => { /* benign: the request was given up on */ });
        break;
      }
      if (chunk.done) break;
      const part = chunk.value;
      if (part.type === 'text-delta') text += part.text;
      if (part.type === 'text-delta' || part.type === 'reasoning-delta') this.rearmWatchdog?.();
    }
    // Usage is raced too, or an aborted stream hangs here. A missing or rejected reading never costs the summary.
    let usage: StepUsage | undefined;
    const settled = await Promise.race([
      Promise.all([result.usage, result.providerMetadata, result.finishReason]).then(([u, meta, finishReason]) => ({ u, meta, finishReason }), () => 'stop' as const),
      stopPromise,
    ]);
    let complete = false;
    if (settled !== 'stop') {
      const { u, meta, finishReason } = settled;
      complete = finishReason === 'stop' && text.trim().length > 0;
      usage = { inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, ...cacheTokensForStep(u, meta) };
    }
    return { text: complete && !stopped ? text.trim() : '', usage, ...(settled === 'stop' ? { threw: true } : {}) };   // 'stop' here = the request failed, timed out or was stopped: not an answer
    } finally {
      clearTimeout(stopTimer);
      abortSignal.removeEventListener('abort', resolveStop);
      this.rearmWatchdog = null;
    }
  }
}
