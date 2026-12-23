// The model and provider a built-in chat's own record says it runs on: its first line, then every later switch.
export interface RecordedPick { model: string; provider: string }

export function recordedPick(lines: readonly Buffer[]): RecordedPick | null {
  let pick: RecordedPick | null = null;
  lines.forEach((raw, i) => {
    // WHY the text test first: only the first line and switches matter, and a long chat is not parsed line by line
    if (i > 0 && !raw.includes('"model-switch"')) return;
    let o: { type?: unknown; binding?: { providerId?: unknown; modelId?: unknown }; data?: { model?: unknown; providerId?: unknown } };
    try { o = JSON.parse(raw.toString('utf8')); } catch { return; /* benign: a torn or foreign line says nothing about the model */ }
    const model = i === 0 ? o?.binding?.modelId : o?.type === 'model-switch' ? o.data?.model : undefined;
    // (a switch written before it named its provider keeps the provider already known)
    const provider = i === 0 ? o?.binding?.providerId : o?.data?.providerId ?? pick?.provider;
    if (typeof model === 'string' && model && typeof provider === 'string' && provider) pick = { model, provider };
  });
  return pick;
}
