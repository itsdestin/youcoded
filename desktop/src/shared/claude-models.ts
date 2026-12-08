// claude-models.ts — the model names a Claude Code chat can be switched to with `/model <name>` (Destin, watching deck W-13: full parity).
// The running device checks a model asked for from another device against THIS list (its own build's), and answers the same list to a watching device's picker.
// WHY a short list here and not read from Claude Code: the picker only ever offers these (renderer/components/ModelPickerPopup.tsx MODELS), so a name outside it is not a model a person chose.
export const CLAUDE_MODEL_ALIASES: readonly string[] = ['haiku', 'sonnet', 'opus', 'opus[1m]', 'fable', 'default'];
export const isClaudeModelAlias = (v: unknown): v is string => typeof v === 'string' && CLAUDE_MODEL_ALIASES.includes(v);
