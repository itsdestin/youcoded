// Resolves one candidate from the compare registry for the live review route. The names come from a deck
// spec in another repo that nothing checks at build time, so a failure lists what `available` is.
import { COMPARE_SURFACES } from './registry';
import type { Candidate, CompareSurface, Round } from './types';

export type Lookup =
  | { ok: true; surface: CompareSurface; round: Round; candidate: Candidate }
  | { ok: false; level: 'surface' | 'round' | 'candidate'; asked: string; available: string[] };

/** `round` is required: candidate ids are unique only within a round, and every round is kept. Without it
 * a pane can silently show the wrong design. */
export function findCandidate(
  surfaceId?: string | null,
  round?: string | number | null,
  candidateId?: string | null,
): Lookup {
  const surface = COMPARE_SURFACES.find((s) => s.id === surfaceId);
  if (!surface) {
    return { ok: false, level: 'surface', asked: String(surfaceId ?? ''), available: COMPARE_SURFACES.map((s) => s.id) };
  }
  const n = Number(round);
  const found = Number.isFinite(n) ? surface.rounds.find((r) => r.n === n) : undefined;
  if (!found) {
    return { ok: false, level: 'round', asked: String(round ?? ''), available: surface.rounds.map((r) => String(r.n)) };
  }
  const candidate = found.candidates.find((c) => c.id === candidateId);
  if (!candidate) {
    return { ok: false, level: 'candidate', asked: String(candidateId ?? ''), available: found.candidates.map((c) => c.id) };
  }
  return { ok: true, surface, round: found, candidate };
}
