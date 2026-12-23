import { useState } from 'react';
import { plainMessage } from '../utils/ipc-error';

const CLAUDE_INSTALL_FAILED = "Claude Code couldn't be installed.";

/** Install Claude Code from a button. The installer's own words (a command and its output) go under Details,
 *  never the headline. `after` re-reads whatever says it is missing. */
export function useClaudeInstall(after: () => void) {
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<{ message: string; details?: string } | null>(null);
  const install = async () => {
    setInstalling(true);
    setError(null);
    try {
      const result = await window.claude?.claudeCode?.install?.();
      if (result && result.success === false) {
        // Offline is already a plain sentence of its own.
        setError(result.offline && result.error ? { message: result.error } : { message: CLAUDE_INSTALL_FAILED, details: result.error });
      }
    } catch (e) {
      setError({ message: CLAUDE_INSTALL_FAILED, details: plainMessage(e) });
    } finally { setInstalling(false); after(); }
  };
  return { installing, error, install };
}
