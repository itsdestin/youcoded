// The "Always allow" choices for an Antigravity command. Shared because the card shows them and main saves from them: main may only ever
// save a choice that was on the card.
import { bashGrantOptions, type GrantOption } from './bash-grant-shapes';
import { downloadHostVerdict } from './download-host';
import { withinLimit } from './work-limit';

/**
 * Native's choices minus two that would not hold here. No "each part on its own" for a joined-up command: the card does not offer it
 * for Antigravity. No "this website only" for a download that follows links: Antigravity runs its own download, so nothing would stop
 * it at another website. `sites` false = no "this website only" at all: where the shell is not measured (main/agy/grants.ts strictShell)
 * that answer never applies, and the card would ask again after it.
 */
export const agyGrantOptions = (command: string, sites = true): GrantOption[] => withinLimit(() => grantOptions(command, sites), () => []);

/** Second suggestion on an Antigravity card: leave out "this website only". WHY from main: the card may be on a phone, which cannot know. */
export const AGY_NO_SITE_CHOICE = 'agy:no-site-choice';

function grantOptions(command: string, sites: boolean): GrantOption[] {
  const site = downloadHostVerdict(command);
  const follows = site?.ok === true && site.followsRedirects;
  return bashGrantOptions(command, { chains: false }).filter((o) => !((follows || !sites) && o.rule.match === 'download-host'));
}
