// useAgyInstall — "Install Antigravity" on the Settings card and on a chat that could not start: runs Google's own installer on this
// computer (main/agy/install.ts, through antigravity:install) and keeps its answer for the screen.
// WHY one small hook: both places show the same three things (running, failed with the installer's own words, done).
import { useCallback, useState } from 'react';

/** The words for an install that failed: ours first, then exactly what the installer said (docs/error-message-standards.md). */
export const AGY_INSTALL_FAILED = "Antigravity couldn't be installed.";

export function useAgyInstall(): { installing: boolean; error: string | null; install: () => Promise<boolean> } {
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const install = useCallback(async () => {
    setInstalling(true);
    setError(null);
    try {
      const api = (window as any).claude?.antigravity as { install?: () => Promise<{ success: boolean; error?: string }> } | undefined;
      const result = await api?.install?.() ?? { success: false };
      if (!result.success) setError(result.error ?? '');
      return result.success;
    } catch (e) {
      setError(e instanceof Error ? e.message : '');
      return false;
    } finally { setInstalling(false); }
  }, []);
  return { installing, error, install };
}
