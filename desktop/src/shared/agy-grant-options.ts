// The "Always allow" choices for an Antigravity command. Shared because the card shows them and main saves from them: main may only ever
// save a choice that was on the card.
import { bashGrantOptions, type GrantOption } from './bash-grant-shapes';
import { downloadHostVerdict } from './download-host';
import { withinLimit } from './work-limit';

/**
 * Native's choices minus two that would not hold here. WHY no "each part on its own" for a joined-up command: the card does not offer it
 * for Antigravity. WHY no "this website only" for a download that follows links: in a native chat the app runs the download and stops it at
 * another website; Antigravity runs its own, so nothing would. `sites` false = no "this website only" at all: where the shell is not
 * measured (Mac, Windows: main/agy/grants.ts strictShell) that answer never applies, and the card asked again after it (Destin, 2026-12-21).
 */
export const agyGrantOptions = (command: string, sites = true): GrantOption[] => withinLimit(() => grantOptions(command, sites), () => []);

/** Second suggestion on an Antigravity card: leave out "this website only". WHY from main: the card may be on a phone, which cannot know. */
export const AGY_NO_SITE_CHOICE = 'agy:no-site-choice';

function grantOptions(command: string, sites: boolean): GrantOption[] {
  const site = downloadHostVerdict(command);
  const follows = site?.ok === true && site.followsRedirects;
  return bashGrantOptions(command, { chains: false }).filter((o) => !((follows || !sites) && o.rule.match === 'download-host'));
}
