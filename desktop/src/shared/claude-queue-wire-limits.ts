// Shared by preparation and the delivery adapter: limits apply AFTER file-path instructions are assembled.
export const CLAUDE_QUEUE_WIRE_LIMITS = {
  maxCharacters: 262_144,
  // JSON string encoding is measured, leaving room inside the bridge's 1 MiB envelope for identity/lease metadata.
  maxJsonBytes: 512 * 1024,
} as const;

// Characters Claude Code's message box silently drops, so a wire holding one never reads back exactly and sits
// "Unconfirmed". Regex character classes; keep in step with docs/cc-dependencies.md.
// ALWAYS dropped: preparation strips these (the model would never have received them).
export const CLAUDE_QUEUE_COMPOSER_DROPPED = '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u00AD\\u034F\\u200B\\u200E\\u2060\\uFEFF]';
// Dropped only outside a real joining context (emoji, Persian, Indic): never stripped, only tolerated by the
// plugin's ownership check, which submits the exact original bytes.
export const CLAUDE_QUEUE_COMPOSER_MAY_DROP = '[\\u200C\\u200D]';

// Claude Code SHOWS text over 10,000 characters shortened (first 500, "[...Truncated text #N +L lines...]", last 500)
// while Enter submits the whole text; the read-back must recognise that shape as its own.
// Keep in step with docs/cc-dependencies.md ("Queued native composer transport").
export const CLAUDE_QUEUE_COMPOSER_SHORTEN = { over: 10_000, keep: 500 } as const;
