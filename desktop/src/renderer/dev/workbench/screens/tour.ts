// The buddy's tour: `tour/<stop id>` opens it on that stop.
import type { ScreenEntry } from './types';

export const TOUR: readonly ScreenEntry[] = [
  { name: 'tour/files', tags: ['tour'] },
  { name: 'tour/backups', tags: ['tour'] },
];
