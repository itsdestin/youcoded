// Per-parent specialist concurrency ceiling for HOSTED models (local engines use
// capability-profile's maxConcurrentSpecialists). Its own file to avoid an import
// cycle between native-session-host and tools/task.
export const HOSTED_MAX_CONCURRENT_SPECIALISTS = 4;

// Lifetime spawn cap per conversation, never released: a runaway-loop backstop.
export const SPECIALIST_SPAWN_BUDGET_PER_SESSION = 30;

// Liveness is HEARTBEAT-based. Crossing a threshold only marks the record `stale`;
// nothing is aborted. Text-less `assistant-thinking` heartbeats count as activity,
// so a long local prefill is not flagged. In-tool is longer: a tool call can run
// minutes with no event.
export const SPECIALIST_IDLE_STALE_MS = 120_000;
export const SPECIALIST_IN_TOOL_STALE_MS = 300_000;

// Cap on a user-typed mid-run note.
export const SPECIALIST_NOTE_MAX_CHARS = 2_000;

// Cap on a specialist's description in the Task tool (a repo's file controls it, and
// it repeats every turn). Settings keeps the full text.
export const MAX_DESCRIPTION_CHARS = 300;

// Cap on non-built-in specialists OFFERED to the model, for the same reason; the
// rest are listed in Settings with a warning.
export const MAX_OFFERED_SPECIALISTS = 20;
