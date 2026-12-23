import type { SkillEntry } from '../../../shared/types';
import { isOwnSkill } from './own-skill';

/**
 * An installed plugin keeps the Marketplace's name. Its scanned row is named after its folder ("Claudes Inbox" for "Inbox").
 * Only the row that IS the plugin: a plugin's other skills keep their own names.
 */
export function withStoreNames(installed: SkillEntry[], store: SkillEntry[]): SkillEntry[] {
  const names = new Map(store.map((e) => [e.id, e.displayName]));
  return installed.map((s) => {
    if (s.source === 'project' || isOwnSkill(s)) return s;
    const plugin = s.pluginName ?? s.id;
    if (s.id.slice(s.id.lastIndexOf(':') + 1) !== plugin) return s;
    const name = names.get(plugin);
    return name && name !== s.displayName ? { ...s, displayName: name } : s;
  });
}
