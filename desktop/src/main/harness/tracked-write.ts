// An in-flight write teardown can wait on: the set never rejects, the caller still sees the error.
export async function trackWrite(inFlight: Set<Promise<void>>, write: Promise<unknown>): Promise<void> {
  const settled = write.then(() => undefined, () => undefined);
  inFlight.add(settled);
  try { await write; } finally { inFlight.delete(settled); }
}
