// Types shared by the reasoning check's meter, mock, runner and .mjs reports.

/** One chat request as the wire saw it. */
export interface RequestRecord {
  n: number;
  startedAt: number;
  ms: number;
  /** null until a response arrived. */
  status: number | null;
  /** The request's max_tokens. */
  maxTokens: number;
  inputEstimate: number;
  /** Thinking fields exactly as sent. */
  reasoningParam: unknown;
  verbosityParam: unknown;
  thinkingParam: unknown;
  /** The harness's recovery notes, seen in the request body. */
  carriesEarlierThinking: boolean;
  continueNudge: boolean;
  splitNudge: boolean;
  /** An earlier assistant message was sent back WITH its thinking. */
  replaysReasoning: boolean;
  finishReason: string | null;
  contentChars: number;
  reasoningChars: number;
  toolCallChars: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number;
  /** 'provider' is OpenRouter's usage.cost; the others are our arithmetic. */
  costSource: 'provider' | 'estimated-from-tokens' | 'estimated-in-flight' | 'none';
  servedBy: string | null;
  /** OpenRouter's exact words for a refused request or mid-stream error. */
  errorText: string | null;
}

export type Verdict = 'pass' | 'fail' | 'inconclusive';
