import type { SpecialistRunView } from '../../../shared/types';

/** Run records from the seeded fixture, keyed by childId, for the mock `specialists.interrupt`. Its own
 * module so seed-chat and the mock never import each other. */
export const RUNS = new Map<string, SpecialistRunView>();
