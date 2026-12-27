// Window events the remote shim raises. NO imports, so importing a constant does not drag the shim into the desktop bundle.

/** Once per RECONNECT, after auth: hosts key subscriptions by socket, so holders (useArtifactWatch) subscribe again. */
export const REMOTE_RECONNECTED_EVENT = 'youcoded:remote-reconnected';

/** The "may be behind" strip's Refresh: App refills every conversation (the shim does not own chat state) and reports it. */
export const REMOTE_REFRESH_EVENT = 'youcoded:remote-refresh';

/** Ids whose fate is unknown after a reconnect, `{id, type, outcome, sendId?}`; useSendReconcile asks about chat messages. */
export const OUTCOME_UNKNOWN_EVENT = 'youcoded:outcome-unknown';
