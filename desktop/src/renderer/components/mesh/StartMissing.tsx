// The bar for a chat that moved here and cannot start because a program is missing or signed out: the app's own Install / Sign in button, and
// the chat starts once that is done (L-8).
import { useEffect, useState } from 'react';
import { Button, StatusStrip } from '../ui';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { startSignIn } from '../../state/provider-sign-in-store';
import { installWithAgyNotice } from '../../state/agy-notice';
import { AGY_INSTALL_FAILED, AGY_INSTALL_PAGE } from '../../hooks/useAgyInstall';
import { announce } from '../../utils/announce';
import type { MissingToStart } from '../../../shared/mesh-devices-types';

const SENTENCE: Record<MissingToStart, string> = { 'claude-missing': 'Claude Code is not installed', 'agy-missing': 'Antigravity is not installed', 'agy-signed-out': 'Antigravity is not signed in' };

export function StartMissing({ missing, busy, onSupplied, sendBack }: { missing: MissingToStart; busy: boolean; onSupplied: () => void; sendBack: React.ReactNode }) {
  const narrow = useNarrowViewport();
  const [installing, setInstalling] = useState(false);
  // Antigravity can be installed from the app only on some computers; elsewhere the button opens Google's page.
  const [agyHere, setAgyHere] = useState(true);
  useEffect(() => {
    if (missing === 'agy-missing') void window.claude.antigravity?.status().then((s) => setAgyHere(s.installHere === true), () => setAgyHere(false) /* benign: Google's page is offered */);
  }, [missing]);
  const install = async (run: () => Promise<{ success: boolean; error?: string } | 'declined' | undefined>, failed: string) => {
    setInstalling(true);
    try {
      const r = await run();
      if (r === 'declined') return;
      if (r && !r.success) announce(`${failed} ${r.error ?? ''}`.trim(), { tone: 'error', untilClosed: true });
      else onSupplied();
    } catch (cause) { announce(`${failed} ${cause instanceof Error ? cause.message : ''}`.trim(), { tone: 'error', untilClosed: true }); }
    finally { setInstalling(false); }
  };
  const fix = missing === 'agy-signed-out'
    ? <Button size="sm" onClick={() => void startSignIn('antigravity')}>Sign in with Google</Button>
    : missing === 'claude-missing'
      ? <Button size="sm" disabled={installing || busy} onClick={() => void install(async () => window.claude.claudeCode?.install?.(), 'Claude Code could not be installed.')}>{installing ? 'Installing…' : 'Install Claude Code'}</Button>
      : agyHere
        ? <Button size="sm" disabled={installing || busy} onClick={() => void install(() => installWithAgyNotice(() => {}), AGY_INSTALL_FAILED)}>{installing ? 'Installing…' : 'Install Antigravity'}</Button>
        : <Button size="sm" onClick={() => void window.claude.shell.openExternal(AGY_INSTALL_PAGE)}>Open install page</Button>;
  return <StatusStrip tone="warn" action={<span className={narrow ? 'flex flex-col gap-1.5 shrink-0' : 'flex gap-2 shrink-0'}>{sendBack}{fix}</span>}>{SENTENCE[missing]}</StatusStrip>;
}
