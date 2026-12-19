// useAgyInstall — "Install Antigravity" on the welcome screen, the Settings card and a chat that could not start: asks the first-use notice
// when it is still needed, then runs Google's own installer on this computer (main/agy/install.ts, through antigravity:install), and keeps
// its answer for the screen.
// WHY one small hook: every place shows the same three things (running, failed with the installer's own words, done).
import { useCallback, useState } from 'react';
import { installWithAgyNotice } from '../state/agy-notice';

/** The words for an install that failed: ours first, then exactly what the installer said (docs/error-message-standards.md). */
export const AGY_INSTALL_FAILED = "Antigravity couldn't be installed.";

/** Google's own install instructions, where YouCoded does not install it itself (a system Google ships no installer for; AgyAccountStatus.installHere). */
export const AGY_INSTALL_PAGE = 'https://antigravity.google/docs/getting-started#setup';

/** Google's page on Antigravity's own updater (its self-updater section, and the AGY_CLI_DISABLE_AUTO_UPDATE switch): for an agy that is
 *  there but too old. WHY not AGY_INSTALL_PAGE: Google's installer stops at "already installed" when agy exists, so it cannot update one. */
export const AGY_UPDATE_HELP_PAGE = 'https://antigravity.google/docs/cli/troubleshooting';

export function useAgyInstall(): { installing: boolean; error: string | null; install: () => Promise<boolean> } {
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const install = useCallback(async () => {
    setError(null);
    try {
      const result = await installWithAgyNotice(() => setInstalling(true));
      if (result === 'declined') return false; // Cancel on the notice: nothing ran, nothing is wrong
      if (!result.success) setError(result.error ?? '');
      return result.success;
    } catch (e) {
      setError(e instanceof Error ? e.message : '');
      return false;
    } finally { setInstalling(false); }
  }, []);
  return { installing, error, install };
}
