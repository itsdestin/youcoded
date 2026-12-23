import type { TagRecord } from '../../../../shared/tags';

// Colors are TAG_COLORS slot keys ('tag-red') and ids carry TAG_ID_PREFIX ('tag_'); either wrong
// renders an unstyled swatch silently.
export function tags(): TagRecord[] {
  return [
    { id: 'tag_work', label: 'work', color: 'tag-blue', archived: false, createdAt: '2026-07-01T09:00:00.000Z' },
    { id: 'tag_bug', label: 'bug', color: 'tag-red', archived: false, createdAt: '2026-07-02T09:00:00.000Z' },
    { id: 'tag_idea', label: 'idea', color: 'tag-green', archived: false, createdAt: '2026-07-03T09:00:00.000Z' },
    // Archived tags leave the picker but still resolve on old conversations.
    { id: 'tag_retired', label: 'retired', color: 'tag-gray', archived: true, createdAt: '2026-06-01T09:00:00.000Z' },
  ];
}

// Promo (student=1): a student's tags, since the Organize sheet lists every tag by name.
export function studentTags(): TagRecord[] {
  return [
    { id: 'tag_econ', label: 'econ', color: 'tag-blue', archived: false, createdAt: '2026-07-01T09:00:00.000Z' },
    { id: 'tag_club', label: 'club', color: 'tag-green', archived: false, createdAt: '2026-07-02T09:00:00.000Z' },
    { id: 'tag_jobhunt', label: 'job hunt', color: 'tag-purple', archived: false, createdAt: '2026-07-03T09:00:00.000Z' },
    { id: 'tag_urgent', label: 'urgent', color: 'tag-red', archived: false, createdAt: '2026-07-04T09:00:00.000Z' },
  ];
}
