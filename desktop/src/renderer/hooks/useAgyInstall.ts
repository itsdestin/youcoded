// "Install Antigravity" (welcome, Settings card, a chat that could not start): first-use notice if needed, then Google's
// installer (main/agy/install.ts).
import { useCallback, useState } from 'react';
import { installWithAgyNotice } from '../state/agy-notice';

/** Ours first, then exactly what the installer said. */
export const AGY_INSTALL_FAILED = "Antigravity couldn't be installed.";

/** For systems YouCoded cannot install on (AgyAccountStatus.installHere). */
export const AGY_INSTALL_PAGE = 'https://antigravity.google/docs/getting-started#setup';

/** For an agy too old: not AGY_INSTALL_PAGE, because Google's installer stops at "already installed". */
export const AGY_UPDATE_HELP_PAGE = 'https://antigravity.google/docs/cli/troubleshooting';

export function useAgyInstall(): { installing: boolean; error: string | null; install: () => Promise<boolean> } {
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const install = useCallback(async () => {
    setError(null);
    try {
      const result = await installWithAgyNotice(() => setInstalling(true));
      if (result === 'declined') return false;  // Cancel on the notice: nothing ran
      if (!result.success) setError(result.error ?? '');
      return result.success;
    } catch (e) {
      setError(e instanceof Error ? e.message : '');
      return false;
    } finally { setInstalling(false); }
  }, []);
  return { installing, error, install };
}
