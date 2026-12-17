// The "Always allow" choices for an Antigravity command. Shared because the card shows them and main saves from them: main may only ever
// save a choice that was on the card.
import { bashGrantOptions, type GrantOption } from './bash-grant-shapes';
import { downloadHostVerdict } from './download-host';
import { withinLimit } from './work-limit';

/**
 * Native's choices minus two that would not hold here. WHY no "each part on its own" for a joined-up command: the card does not offer it
 * for Antigravity. WHY no "this website only" for a download that follows links: in a native chat the app runs the download and stops it at
 * another website; Antigravity runs its own, so nothing would.
 */
export const agyGrantOptions = (command: string): GrantOption[] => withinLimit(() => grantOptions(command), () => []);

function grantOptions(command: string): GrantOption[] {
  const site = downloadHostVerdict(command);
  const follows = site?.ok === true && site.followsRedirects;
  return bashGrantOptions(command, { chains: false }).filter((o) => !(follows && o.rule.match === 'download-host'));
}
