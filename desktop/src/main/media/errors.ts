// Typed failure of a paid media call. The runner decides message and charge release from `kind`, so claim a kind only when the
// service clearly said so; else 'unknown' with the raw detail.
export type MediaErrorKind = 'refused' | 'out-of-credit' | 'not-set-up' | 'busy' | 'unknown';

export class MediaProviderError extends Error {
  constructor(
    readonly kind: MediaErrorKind,
    message: string,
    /** The service's status and words. Never contains the key. */
    readonly serviceDetail: string,
    readonly billingUrl?: string,
    /** Asking again cannot help (a free GET that was refused). */
    readonly permanent = false,
  ) {
    super(message);
    this.name = 'MediaProviderError';
  }
}

/** The saved key was turned away. 'not-set-up', so the card offers Cloud providers. */
export class MediaKeyError extends MediaProviderError {
  constructor(service: string, serviceDetail: string) {
    super('not-set-up', `${service} didn't accept your key.`, serviceDetail);
  }
}

/** Stopped by AbortSignal (named 'AbortError'). `sent` false = never left, release the charge; true = may be billed,
 *  "unconfirmed". Any abort after fetch() counts as sent. */
export class MediaAbortError extends Error {
  /** `timedOut`: the request time limit, not Stop; never word it as a cancel. */
  constructor(readonly sent: boolean, readonly timedOut = false) {
    super(timedOut ? 'The service did not answer within 5 minutes.' : sent ? 'Stopped after the request was sent.' : 'Stopped before anything was sent.');
    this.name = 'AbortError';
  }
}
