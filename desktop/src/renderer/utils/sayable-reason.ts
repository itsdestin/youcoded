// The Mesh's start check throws a code, not words for a person: the plain sentence alone says it.
export const sayableReason = (err: unknown): unknown => ((err as { message?: string } | null)?.message?.includes('mesh-start-check-failed') ? null : err);
