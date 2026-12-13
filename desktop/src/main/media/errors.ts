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
