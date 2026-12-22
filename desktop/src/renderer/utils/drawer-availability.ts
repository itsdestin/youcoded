// What the command drawer and skills list leave out or grey for THIS chat: a thing that cannot work here is not offered
// (commands) or greyed with why (skills). Typing it anyway still gets the explanation.
import type { CommandEntry, SkillEntry } from '../../shared/types';
import { SKILL_NOT_HERE_NATIVE, SKILL_UNREADABLE_MARK } from './notice-words';

/** A native chat has no terminal. Commands found on disk (no runsIn) stay. */
export function commandOfferedIn(entry: CommandEntry, provider: string | undefined): boolean {
  // An agy chat is offered only the agent's own commands, so Claude-Code-only ones are hidden there too.
  return !((provider === 'native' || provider === 'antigravity') && entry.runsIn === 'claude-code');
}

/** Why this skill can't be started here, or undefined. */
export function skillUnavailableReason(skill: SkillEntry, provider: string | undefined): string | undefined {
  // Broken everywhere: both kinds of chat read the same file.
  if (skill.unreadable) return SKILL_UNREADABLE_MARK;
  // A native chat starts a skill by name; a plain-words prompt has no way in yet.
  if (provider === 'native' && !skill.prompt.trim().startsWith('/')) return SKILL_NOT_HERE_NATIVE;
  return undefined;
}
