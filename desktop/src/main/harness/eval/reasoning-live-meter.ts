// The spending meter for the paid reasoning check (test-engine/reasoning-live-check.mjs).
//
// WHY a fetch wrapper and not a model wrapper: the app builds its OpenRouter model through the real
// provider registry (provider-registry.ts), which reads the global `fetch` when it builds the model.
// Wrapping `fetch` is the one place that sees BOTH what the harness really put on the wire (max_tokens, the
// reasoning/verbosity fields, replayed thinking) and what OpenRouter really answered (cost, tokens, a 402's
// exact words), without changing a line of the code under test.
//
// THE CAP (--max-usd) IS ENFORCED HERE, in three places, because the failure that costs the most (a model that
// loops, or a request that is allowed to write 128,000 tokens) is exactly the one no estimate predicts:
//   1. before a request: running total + that request's WORST case (its own input estimate + max_tokens at the
//      output price) must fit in what is left, or the run stops before sending it;
//   2. while a request streams (only for a request whose worst case did not fit, see `inflightGuard`): the
//      streamed text is priced as it arrives and the connection is cut when the cap would be passed;
//   3. a request count ceiling, so a loop that makes cheap requests still ends.
import type { RequestRecord } from './reasoning-live-types';

interface MeterPrices { inPerToken: number; outPerToken: number }

export interface MeterOpts {
  realFetch: typeof fetch;
  prices: MeterPrices;
  /** Dollars this run may still spend (the caller already subtracted earlier runs). */
  maxUsd: number;
  /** Used when a request carries no max_tokens at all (OpenRouter then reserves the model's whole maximum). */
  modelOutputMax: number;
  /** Hard ceiling on chat requests in this run. */
  maxRequests: number;
  /** A request whose WORST case does not fit is still allowed (only its input must fit) and is cut off in flight at
   *  the cap. Used by the 402 test alone: OpenRouter refuses such a request for free when the key's credit is low,
   *  and when it is not refused the stream guard still holds the line. */
  inflightGuard?: boolean;
  /** Called once when the meter stops the run, so the session can end its turn cleanly instead of retrying. */
  onStop?: (why: string) => void;
  /** Exact strings that must never appear in anything recorded (the API key). */
  secrets?: string[];
}

/** Thrown into the harness when the meter refuses a request. */
export class BudgetStop extends Error {
  constructor(message: string) { super(message); this.name = 'BudgetStop'; }
}

// Three characters per token: deliberately pessimistic (English averages ~4), so an estimate errs toward stopping.
const CHARS_PER_TOKEN_PESSIMISTIC = 3;

function redact(text: string, secrets: string[] | undefined): string {
  let out = text;
  for (const s of secrets ?? []) if (s) out = out.split(s).join('[REDACTED credential]');
  return out;
}

function hasReplayedReasoning(body: any): boolean {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  return msgs.some((m: any) => m?.role === 'assistant' && (
    (Array.isArray(m.reasoning_details) && m.reasoning_details.length > 0)
    || (typeof m.reasoning === 'string' && m.reasoning.trim() !== '')
    || (typeof m.reasoning_content === 'string' && m.reasoning_content.trim() !== '')));
}

export class LiveMeter {
  readonly records: RequestRecord[] = [];
  /** Why the meter ended the run, if it did. */
  stopped: string | undefined;
  private spent = 0;
  private pending = new Set<Promise<void>>();

  constructor(private o: MeterOpts) {}

  get spentUsd(): number { return this.spent; }

  /** Wait for every streamed answer to finish being read, so the running total is complete before the next check. */
  async settle(): Promise<void> { await Promise.allSettled([...this.pending]); }

  private stop(why: string): never {
    this.stopped ??= why;
    this.o.onStop?.(why);
    throw new BudgetStop(why);
  }

  /** The fetch to install as `globalThis.fetch` for the duration of one run. */
  readonly fetch: typeof fetch = (async (input: any, init?: any) => this.handle(input, init)) as typeof fetch;

  private async handle(input: any, init?: any): Promise<Response> {
    const url: string = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url ?? '');
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    if (!/\/chat\/completions(\?|$)/.test(url) || method !== 'POST') return this.o.realFetch(input, init);

    await this.settle();
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let body: any = {};
    try { body = JSON.parse(bodyText); } catch { /* benign: an unparseable body is still metered by its length */ }
    const { prices } = this.o;
    const maxTokens = [body.max_tokens, body.max_completion_tokens].find((n) => typeof n === 'number' && n > 0) ?? this.o.modelOutputMax;
    const inEstimate = Math.ceil(bodyText.length / CHARS_PER_TOKEN_PESSIMISTIC);
    const inputUsd = inEstimate * prices.inPerToken;
    const worstUsd = inputUsd + maxTokens * prices.outPerToken;
    const headroom = this.o.maxUsd - this.spent;

    if (this.records.length >= this.o.maxRequests) this.stop(`request limit of ${this.o.maxRequests} reached`);
    const fits = this.o.inflightGuard ? inputUsd <= headroom : worstUsd <= headroom;
    if (!fits) {
      this.stop(`the next request could cost up to $${worstUsd.toFixed(4)} (${inEstimate.toLocaleString('en-US')} input + ${maxTokens.toLocaleString('en-US')} output tokens), `
        + `which would pass the cap: $${this.spent.toFixed(4)} spent of $${this.o.maxUsd.toFixed(4)}`);
    }

    const rec: RequestRecord = {
      n: this.records.length + 1, startedAt: Date.now(), ms: 0, status: null, maxTokens,
      inputEstimate: inEstimate,
      reasoningParam: body.reasoning ?? null, verbosityParam: body.verbosity ?? null, thinkingParam: body.thinking ?? null,
      carriesEarlierThinking: bodyText.includes('<your-earlier-thinking>'),
      continueNudge: bodyText.includes('Continue exactly where you stopped'),
      splitNudge: bodyText.includes('was NOT run and nothing was changed'),
      replaysReasoning: hasReplayedReasoning(body),
      finishReason: null, contentChars: 0, reasoningChars: 0, toolCallChars: 0,
      promptTokens: null, completionTokens: null, reasoningTokens: null, costUsd: 0, costSource: 'none', servedBy: null,
      errorText: null,
    };
    this.records.push(rec);

    let res: Response;
    try {
      res = await this.o.realFetch(input, init);
    } catch (err) {
      rec.ms = Date.now() - rec.startedAt;
      rec.errorText = redact(`network error: ${err instanceof Error ? err.message : String(err)}`, this.o.secrets);
      throw err;
    }
    rec.status = res.status;

    if (!res.ok || !res.body) {
      // A refused request is not billed. The body is read from a clone so the harness still sees the real answer.
      rec.ms = Date.now() - rec.startedAt;
      rec.errorText = redact((await res.clone().text().catch(() => '')).slice(0, 4_000), this.o.secrets);
      return res;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sawUsage = false;
    let finalized = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    this.pending.add(gate);

    const finalize = () => {
      if (finalized) return;
      finalized = true;
      rec.ms = Date.now() - rec.startedAt;
      const outEstimate = Math.ceil((rec.contentChars + rec.reasoningChars + rec.toolCallChars) / CHARS_PER_TOKEN_PESSIMISTIC);
      if (typeof rec.costUsd === 'number' && rec.costSource === 'provider') {
        // OpenRouter's own figure for this request: the one number the biller will agree with.
      } else if (sawUsage && rec.promptTokens !== null && rec.completionTokens !== null) {
        rec.costUsd = rec.promptTokens * prices.inPerToken + rec.completionTokens * prices.outPerToken;
        rec.costSource = 'estimated-from-tokens';
      } else {
        // The stream ended (or was cut) before a usage report: price what was seen, pessimistically.
        rec.costUsd = inputUsd + outEstimate * prices.outPerToken;
        rec.costSource = 'estimated-in-flight';
      }
      this.spent += rec.costUsd;
      this.pending.delete(gate);
      release();
    };

    const ingestLine = (line: string) => {
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let j: any;
      try { j = JSON.parse(payload); } catch { return; } // benign: a stream line that is not JSON carries no usage or error to record
      if (j?.error) rec.errorText = redact(JSON.stringify(j.error).slice(0, 2_000), this.o.secrets);
      if (typeof j?.provider === 'string') rec.servedBy = j.provider;
      const u = j?.usage;
      if (u && typeof u === 'object') {
        sawUsage = true;
        if (typeof u.prompt_tokens === 'number') rec.promptTokens = u.prompt_tokens;
        if (typeof u.completion_tokens === 'number') rec.completionTokens = u.completion_tokens;
        const r = u.completion_tokens_details?.reasoning_tokens;
        if (typeof r === 'number') rec.reasoningTokens = r;
        if (typeof u.cost === 'number' && Number.isFinite(u.cost)) { rec.costUsd = u.cost; rec.costSource = 'provider'; }
      }
      const choice = j?.choices?.[0];
      if (choice?.finish_reason) rec.finishReason = choice.finish_reason;
      const d = choice?.delta;
      if (d) {
        if (typeof d.content === 'string') rec.contentChars += d.content.length;
        if (typeof d.reasoning === 'string') rec.reasoningChars += d.reasoning.length;
        else if (Array.isArray(d.reasoning_details)) {
          for (const x of d.reasoning_details) rec.reasoningChars += String(x?.text ?? x?.summary ?? '').length;
        }
        if (Array.isArray(d.tool_calls)) for (const t of d.tool_calls) rec.toolCallChars += String(t?.function?.arguments ?? '').length;
      }
    };

    const body2 = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const { done, value } = await reader.read();
        if (done) { finalize(); controller.close(); return; }
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) { ingestLine(buffer.slice(0, nl).replace(/\r$/, '')); buffer = buffer.slice(nl + 1); }
        if (this.o.inflightGuard) {
          const outEstimate = Math.ceil((rec.contentChars + rec.reasoningChars + rec.toolCallChars) / CHARS_PER_TOKEN_PESSIMISTIC);
          if (this.spent + inputUsd + outEstimate * prices.outPerToken > this.o.maxUsd) {
            finalize();
            reader.cancel().catch(() => {}); // benign: the stream is being cut off at the spending cap; a failed cancel leaves nothing to bill
            this.stopped ??= `cut off mid-answer at the cap: about $${(inputUsd + outEstimate * prices.outPerToken).toFixed(4)} streamed by this request`;
            this.o.onStop?.(this.stopped);
            controller.error(new BudgetStop(this.stopped));
            return;
          }
        }
        controller.enqueue(value);
      },
      cancel: async (reason) => { finalize(); await reader.cancel(reason).catch(() => {}); }, // benign: the reader asked to stop; an upstream already closed needs no cancelling
    });
    return new Response(body2, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  /** Sums over every request this meter saw. */
  totals(): { requests: number; inputTokens: number; outputTokens: number; reasoningTokens: number; costUsd: number; unreportedCostRequests: number } {
    let inputTokens = 0, outputTokens = 0, reasoningTokens = 0, unreported = 0;
    for (const r of this.records) {
      inputTokens += r.promptTokens ?? 0;
      outputTokens += r.completionTokens ?? 0;
      reasoningTokens += r.reasoningTokens ?? 0;
      if (r.status !== null && r.status < 400 && r.costSource !== 'provider') unreported++;
    }
    return { requests: this.records.length, inputTokens, outputTokens, reasoningTokens, costUsd: this.spent, unreportedCostRequests: unreported };
  }
}
