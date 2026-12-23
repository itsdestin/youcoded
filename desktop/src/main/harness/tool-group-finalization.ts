// Tag only pre-execution permission-callback failures: a started action is never retried or
// reclassified as approved or denied.
export class PermissionCallbackFailure {
  constructor(readonly cause: unknown) {}
}

export async function permissionCallback<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); }
  catch (err) { throw new PermissionCallbackFailure(err); }
}

// Not rethrown: an unanswered tool call makes the provider refuse every later request. Abort is still
// an interrupt; tool bodies have their own catch, so this is the pre-execution path.
export function unexpectedToolThrowResult(err: unknown, toolName: string, aborted: boolean): { text: string; isError: true } | 'interrupted' {
  if (aborted) return 'interrupted';
  const detail = err instanceof Error ? err.message : String(err);
  return { text: `The ${toolName} call failed with an internal error and may not have run: ${detail}`, isError: true };
}

// Exactly one result per unrecorded call; the caller commits the tool message.
export function finalizeRemainingCalls<TCall, TPart>(
  calls: readonly TCall[], start: number, textFor: (index: number) => string,
  emit: (call: TCall, text: string) => string, part: (call: TCall, text: string) => TPart,
): { parts: TPart[]; origins: string[] } {
  const parts: TPart[] = [];
  const origins: string[] = [];
  for (let i = start; i < calls.length; i++) {
    const text = textFor(i);
    origins.push(emit(calls[i], text));
    parts.push(part(calls[i], text));
  }
  return { parts, origins };
}
