import type { SkillEntry } from '../../../shared/types';

/** A skill the person (or their assistant) wrote on this computer: never a Marketplace listing. */
export function isOwnSkill(s: Pick<SkillEntry, 'source' | 'visibility' | 'catalog' | 'pluginName'>): boolean {
  return s.source === 'self' && s.visibility === 'private' && !s.catalog && !s.pluginName;
}
