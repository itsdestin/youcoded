// Shapes shared by the paid reasoning check's meter, mock server, runner and the .mjs scripts' JSON reports.
// Pure types: nothing here runs.

/** One chat request as the wire saw it. */
export interface RequestRecord {
  n: number;
  startedAt: number;
  ms: number;
  /** HTTP status, null until a response arrived. */
  status: number | null;
  /** The reply cap this request carried (max_tokens). */
  maxTokens: number;
  inputEstimate: number;
  /** The request's own thinking fields, exactly as sent. */
  reasoningParam: unknown;
  verbosityParam: unknown;
  thinkingParam: unknown;
  /** The recovery notes the harness adds to history, seen in the request body. */
  carriesEarlierThinking: boolean;
  continueNudge: boolean;
  splitNudge: boolean;
  /** An earlier assistant message was sent back WITH its thinking (the "remember thinking" setting at work). */
  replaysReasoning: boolean;
  finishReason: string | null;
  contentChars: number;
  reasoningChars: number;
  toolCallChars: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number;
  /** provider = OpenRouter's own usage.cost; the others are our arithmetic and are labelled as such. */
  costSource: 'provider' | 'estimated-from-tokens' | 'estimated-in-flight' | 'none';
  servedBy: string | null;
  /** The response body of a refused request (HTTP 4xx/5xx) or a mid-stream error: OpenRouter's exact words. */
  errorText: string | null;
}

export type Verdict = 'pass' | 'fail' | 'inconclusive';
