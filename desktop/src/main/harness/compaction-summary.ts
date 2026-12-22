// The request that asks the model to summarise older history: its prompt, its stall watchdog, one retry, and the
// bill carried until a summary is committed.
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

export type SummaryResult = { text: string; usage?: StepUsage; threw?: boolean };

export class CompactionSummary {
  /** The last request found no room for its input: a retry cannot help. */
  inputCannotFit = false;
  /** Set while a request streams; progress re-arms its stall timer. */
  rearmWatchdog: (() => void) | null = null;
  /** WHY: summary requests are billed even when their answer is thrown away (junk, retried, or
   *  too big to fit). Their usage waits here until a summary is actually committed, and then
   *  rides that compact-summary event, the only place a summary's spend is reported. */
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

  /** Ask for a summary; a junk answer (empty, tool-call markup, implausibly short — isJunkSummary) is
   *  asked for ONCE more with a plain-prose reminder. Returns '' when both are junk, so the caller
   *  keeps history untouched (fault 2). A thrown request counts as junk. */
  async withRetry(model: LanguageModel, span: ModelMessage[], aiTools: Record<string, any>, focus?: string): Promise<{ text: string; usage?: StepUsage; threw?: boolean }> {
    // WHY tokens x 4, not JSON length: the span's real size as the budget sees it. Opaque reasoning ciphertext
    // makes the JSON ~100k characters for a few hundred tokens, which would demand an impossibly long summary.
    const spanChars = messagesTokens(span) * APPROX_CHARS_PER_TOKEN;
    this.inputCannotFit = false;   // per-request flag; a stale true from an earlier call must not skip this one
    // WHY `threw`: a request that FAILED (engine down, no network, timeout) may work in a minute, so
    // it must never be answered by dropping history — only a model that answered uselessly is.
    let threw = false;
    // WHY (plan §6; opencode compaction.ts NUDGE): a usable answer that skipped the template headings is asked for ONCE more
    // with the template named. The first answer is kept as the fallback: a model that cannot follow the template twice still
    // gets its (non-junk) prose used rather than losing the summary.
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

  /** Model-generated summary of the retired span. Only the summarizer's tool
   * output copy may be shortened; the accepted history is never front-trimmed.
   * WHY: incomplete streams and failed fits must leave history untouched. */
  async generate(model: LanguageModel, span: ModelMessage[], aiTools: Record<string, any>, focus?: string, nudge: false | 'prose' | 'template' = false): Promise<{ text: string; usage?: StepUsage; threw?: boolean }> {
    // The summariser reads what was said and done, never the model's thinking (pi; plan §1d item 8). Request copy only.
    span = withoutReasoning(span);
    // Preserve the whole retired prefix. The old hard trim removed messages
    // from the front of this span, potentially losing the original request or
    // a paired tool batch before the model could summarize either.
    // Provenance rides at the END of the instruction so the span stays
    // byte-identical to what the provider cached (see summaryProvenanceNote).
    // WHY the nudge (retry only): the first answer was junk, often a tool call from a small model; say plainly what is wanted.
    const instruction = summarizePrompt(focus) + summaryProvenanceNote(span)
      + (nudge === 'prose' ? '\n\nReply with the written summary only, as plain text. Do not call any tool or write tool-call markup.' : nudge === 'template' ? `\n\n${SUMMARY_NUDGE}` : '');
    const instructionTokens = Math.ceil(instruction.length / APPROX_CHARS_PER_TOKEN);
    const plan = planContextBudget({ assumedWindow: this.turn.profile().assumedContextWindow, contextLength: this.turn.contextLength() ?? null,
      fixedCost: requestFixedTokens(this.turn.systemText(), aiTools), summaryOverhead: instructionTokens,
      maxTokens: this.turn.maxOutputTokens() });
    // WHY: the summary has its own output allowance. An oversized tool result
    // may push this request past that limit between steps; shorten only its
    // summarizer copy, largest first, never the accepted history or recent tail.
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
    // WHY the request is shaped like the CONVERSATION's own request (cache
    // follow-ups item 4, 2026-09-10): the span IS the front of the history, so
    // a request that starts with the same system text, the same tools and the
    // same messages — then one instruction — begins with exactly the bytes the
    // provider just cached for the chat. On OpenAI/ChatGPT, DeepSeek and
    // llama.cpp (prefix-hash caches) the whole span reads warm instead of being
    // billed again at full price; the summary used to be a fresh "You compress
    // conversation history" prompt with no tools and images stripped, which
    // matched nothing. Same profile options as the chat request for the same
    // reason: a stripped image is a different byte. `toolChoice: 'none'` makes
    // a tool call impossible (no retry ladder); Anthropic's SDK drops the tools
    // on 'none', so there this is simply the plain 1x request it always was —
    // and prompt-cache.ts gives a summary no cache marker for exactly that reason.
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

    // Read fullStream so reasoning counts as activity and the final output is
    // accepted only when the provider reports a normal stop. Race every read
    // against cancellation/watchdogs because local providers may ignore abort.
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
    // The summary call's own usage, raced against the SAME stop promise so it
    // can never reintroduce the hang C1 exists to prevent: after a clean finish
    // result.usage settles at once; after an abort/timeout it may never settle,
    // and the race returns without it. It rides the compact-summary event
    // (cache follow-ups item 4) instead of being folded into turnUsage, which
    // sums the CONVERSATION's requests — a summary is a different request whose
    // cost used to vanish entirely.
    // Bookkeeping must never cost the payload: a rejected usage or metadata
    // promise (a provider error surfaced after the text, a malformed usage
    // frame) reads as "no reading", and the summary text is still returned
    // (review finding 2). Metadata rides along so a local summary's cache_n and
    // an OpenRouter summary's cache writes are counted like a step's are.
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
