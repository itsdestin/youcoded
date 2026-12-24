// The canonical Claude Code alias list, plus helpers that read a raw transcript model id. Shared because main AND the
// renderer parse `message.model`, and separate copies drift.

/**
 * Aliases sent via `/model <alias>`, in picker order. `opus[1m]` selects Opus's 1M context; claudeAliasForModelId
 * strips the `[...]` before matching. StatusBar and ModelPicker derive from this: do not re-declare it.
 */
export const CLAUDE_ALIASES = ['haiku', 'sonnet', 'opus[1m]', 'fable'] as const;
export type ClaudeAlias = typeof CLAUDE_ALIASES[number];

/** Name per alias, for StatusBar's chip and the typed `/model` confirmation marker. */
export const CLAUDE_ALIAS_LABELS: Record<ClaudeAlias, string> = {
  haiku: 'Haiku',
  sonnet: 'Sonnet',
  'opus[1m]': 'Opus',
  fable: 'Fable',
};

/**
 * True for Claude Code's bracketed placeholder ids (`<synthetic>`), stamped on lines CC composed itself (limit,
 * login, API errors). They say nothing about the model and land LAST, so backward scans must skip them. Matches the
 * shape, not the literal.
 */
export function isPlaceholderModelId(id: string): boolean {
  return /^<.*>$/.test(id.trim());
}

/**
 * The model a live assistant-text event says the CONVERSATION is on, or null.
 * WHY: subagent messages arrive on the same stream (stamped `parentAgentToolUseId`/`agentId`) and run on their own
 * model; recording it flips the conversation's saved model. Placeholder ids are not a model either.
 */
export function conversationModelOf(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { model?: unknown; parentAgentToolUseId?: unknown; agentId?: unknown };
  if (d.parentAgentToolUseId || d.agentId) return null;
  if (typeof d.model !== 'string' || !d.model || isPlaceholderModelId(d.model)) return null;
  return d.model;
}

/** The model to resume a chat on: the built-in short name when the id has one, else the person's own model name as it is. */
export function resumeModelArg(modelId: string | null | undefined): string | undefined {
  return modelId ? claudeAliasForModelId(modelId) ?? modelId : undefined;
}

/**
 * Map a raw model id (`claude-opus-5`, or a typed bare alias) onto an alias, or null.
 * Matched on the FAMILY word, not an id table that each new dated id would break. Null (incl. placeholders) means
 * "no opinion", never substitute a default. `opus` maps to `opus[1m]`, the only Opus alias offered.
 */
export function claudeAliasForModelId(modelId: string): ClaudeAlias | null {
  const id = modelId.toLowerCase();
  for (const alias of CLAUDE_ALIASES) {
    // 'opus[1m]' -> 'opus': the suffix is a context variant, not the family name.
    if (id.includes(alias.replace(/\[.*$/, ''))) return alias;
  }
  return null;
}
