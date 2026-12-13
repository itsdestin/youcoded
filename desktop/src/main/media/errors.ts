// Typed failure from a paid media call (card 267, design §2 "Failures" and §6).
// WHY a typed error: the runner decides what the user sees and whether a charge is released from
// `kind` alone, so providers must only claim a kind when the service clearly said so — anything
// else is 'unknown' carrying the raw detail (docs/error-message-standards.md: never invent a cause).
export type MediaErrorKind = 'refused' | 'out-of-credit' | 'not-set-up' | 'busy' | 'unknown';

export class MediaProviderError extends Error {
  constructor(
    readonly kind: MediaErrorKind,
    message: string,
    /** What the service itself said (status + its own words), for Report bug. Never contains the key. */
    readonly serviceDetail: string,
    readonly billingUrl?: string,
  ) {
    super(message);
    this.name = 'MediaProviderError';
  }
}

/** The call was stopped by its AbortSignal. Named 'AbortError' so generic abort checks still match.
 *  WHY `sent`: the runner must know whether the paid request could have left the machine. false = never
 *  sent, so the charge is simply released; true = it may have been billed, so the charge becomes
 *  "unconfirmed" (design §6, "Stop pressed after sending"). We report sent:true for any abort after
 *  fetch() was called, since we cannot tell whether the bytes went out first (conservative). */
export class MediaAbortError extends Error {
  /** `timedOut`: nobody pressed Stop; the whole-request time limit (providers/common.ts) ran out. WHY separate: it must never be worded as a cancel. */
  constructor(readonly sent: boolean, readonly timedOut = false) {
    super(timedOut ? 'The service did not answer within 5 minutes.' : sent ? 'Stopped after the request was sent.' : 'Stopped before anything was sent.');
    this.name = 'AbortError';
  }
}
