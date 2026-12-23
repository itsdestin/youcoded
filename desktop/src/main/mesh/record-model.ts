// The model and provider a built-in chat's own record says it runs on: its first line, then every later switch.
/** `provider` null: the record does not say. It must then be asked, never guessed: a wrong provider bills someone else or fails. */
export interface RecordedPick { model: string; provider: string | null }

export function recordedPick(lines: readonly Buffer[]): RecordedPick | null {
  let pick: RecordedPick | null = null;
  lines.forEach((raw, i) => {
    // WHY the text test first: only the first line and switches matter, and a long chat is not parsed line by line
    if (i > 0 && !raw.includes('"model-switch"')) return;
    let o: { type?: unknown; binding?: { providerId?: unknown; modelId?: unknown }; data?: { model?: unknown; providerId?: unknown } };
    try { o = JSON.parse(raw.toString('utf8')); } catch { return; /* benign: a torn or foreign line says nothing about the model */ }
    const model = i === 0 ? o?.binding?.modelId : o?.type === 'model-switch' ? o.data?.model : undefined;
    // WHY a switch that names no provider forgets the earlier one: older switches wrote only the model, and one is written for a change of provider too
    const provider = i === 0 ? o?.binding?.providerId : o?.data?.providerId;
    if (typeof model === 'string' && model) pick = { model, provider: typeof provider === 'string' && provider ? provider : null };
  });
  return pick;
}
