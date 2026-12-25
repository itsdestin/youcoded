// Turns a chatsearch result's tag LABELS into TagChip records for both chatsearch cards. The
// index stores labels, not ids, so colours are recovered by label.
import { useMemo } from 'react';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import { DEFAULT_TAG_COLOR, type TagRecord } from '../../../shared/tags';

export type ChipTag = Pick<TagRecord, 'label' | 'color'>;

// One registry read and one label map per card, not per row.
export function useTagLabelIndex(): Map<string, TagRecord> {
  const registry = useTagRegistry();
  return useMemo(() => {
    const m = new Map<string, TagRecord>();
    for (const t of registry.tags) if (!m.has(t.label)) m.set(t.label, t);
    return m;
  }, [registry.tags]);
}

/** An unmatched label still renders, in the neutral colour: never drop or invent. */
export function resolveChatsearchTags(labels: string[], byLabel: Map<string, TagRecord>): ChipTag[] {
  return labels.map((label) => byLabel.get(label) ?? { label, color: DEFAULT_TAG_COLOR });
}
