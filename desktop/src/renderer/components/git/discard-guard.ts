// Drops a discard result that lands after the review was closed (or closed and reopened), so it
// can't paint a stale error. A counter, not a boolean: reopening remounts nothing. The host
// bumps `gen` in closeGitReview.
export async function runGuardedDiscard(
  discard: () => Promise<{ ok: boolean; error?: string } | undefined> | undefined,
  gen: { current: number },
  setError: (e: string | null) => void,
): Promise<void> {
  const attempt = gen.current;
  let r: { ok: boolean; error?: string } | undefined;
  try {
    r = await discard();
  } catch (e) {
    r = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (attempt !== gen.current) return; // stale
  setError(r?.ok ? null : (r?.error ?? 'The changes couldn’t be reverted.'));
}
