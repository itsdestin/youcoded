import React, { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ProviderRow, signInNotice } from './ModelProvidersPopup';
import { AGY_ACCOUNT_EVENT } from './SignInNotices';
import { Button, Dialog } from './ui';
import BrailleSpinner from './BrailleSpinner';
import { deviceNoun, getCapabilities } from '../platform';
import { cancelSignIn, resetSignIn, startSignIn, useSignInPhase } from '../state/provider-sign-in-store';
import { useScreenOpen } from '../shoot-mode';
import type { AgyAccountStatus } from '../../shared/agy-account-types';
import { agyNoticeWords } from '../../shared/agy-notice';
import { AgyTermsLink } from './AgyTermsLink';
import { useAgyPlugin } from './AgyPluginRow';
import { getAgyNotice, subscribeAgyNotice } from '../state/agy-notice';
import { AGY_INSTALL_FAILED, AGY_INSTALL_PAGE, useAgyInstall } from '../hooks/useAgyInstall';
import { PlanWindows } from './plan-windows';
import type { AgyUsage } from '../../shared/agy-usage';
import { agyUsageEpoch, getAgyUsageHeld, noteAgyReading, subscribeAgyUsageHeld } from '../state/agy-usage-held';

// The Antigravity card on Settings → Cloud providers: the same row, words and shared sign-in flow as the Claude Code and ChatGPT cards.
// WHY its own file: ModelProvidersPopup.tsx is long already; the row and the notice are imported from it, so the cards cannot drift.

const api = (): {
  status: (opts?: { refresh?: boolean }) => Promise<AgyAccountStatus>;
  signOut: () => Promise<boolean>;
} | undefined => (window as any).claude?.antigravity;

/** The plugin's button first, then the card's own (Sign out last, as on Claude Code's card). Null when there is neither. */
function withPlugin(pluginButton: React.ReactNode, own: React.ReactNode): React.ReactNode {
  if (!pluginButton) return own;
  return own ? <>{pluginButton}{own}</> : pluginButton;
}

/**
 * The plan's limits for this card, every model group. They come from what this window already holds (state/agy-usage-held.ts, which App
 * fills from every status:data push since launch), so the card shows them at once: main sends status only when it changes, so a card
 * opened later would otherwise wait for a push that may never come. WHY no listener of its own: nothing to leak, nothing to remove.
 * `read` = known to be signed in: then ONE reading is asked for each time the card opens, through main's single reader (at most once a
 * minute; main/agy/manager.ts refreshUsage). A null or empty answer keeps what is held.
 */
function useAgyPlanUsage(read: boolean): AgyUsage | null {
  const usage = useSyncExternalStore(subscribeAgyUsageHeld, getAgyUsageHeld);
  useEffect(() => {
    if (!read) return;
    const askedAt = agyUsageEpoch();
    // WHY noteAgyReading: no reading is not "no numbers", and a reading that lands after a sign-out belongs to the account that left.
    void Promise.resolve(window.claude.providers?.refreshAgyUsage?.()).then((newer) => { noteAgyReading(askedAt, newer); })
      .catch(() => { /* benign: the card keeps the numbers it has; they also refresh after every Antigravity turn */ });
  }, [read]);
  return usage;
}

export function AntigravityBlock() {
  useScreenOpen('settings/assistant/cloud/antigravity', () => {}); // photo-only build: the card is on the Cloud page already
  const canSignIn = getCapabilities().openExternal;
  // WHY hidden on the phone app's own backend: Antigravity chats do not run there yet, so every button would be a dead end.
  const shown = !!api() && deviceNoun() !== 'phone';
  const signIn = useSignInPhase('antigravity');
  const [status, setStatus] = useState<AgyAccountStatus | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const pluginHere = useSyncExternalStore(subscribeAgyNotice, getAgyNotice).plugin;
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const agyInstall = useAgyInstall();
  const planUsage = useAgyPlanUsage(shown && status?.state === 'signed-in');
  // WHY shown unless known signed out or missing: as on the Claude Code and ChatGPT cards, the bars belong to an account. "Cannot tell"
  // (a sign-in check that did not answer) keeps the last numbers instead of blinking them out; main drops them itself when the account goes.
  const showUsage = !!status && status.state !== 'signed-out' && status.state !== 'not-installed';
  useScreenOpen('settings/assistant/cloud/antigravity/sign-out', () => setSignOutOpen(true));

  // `refresh` asks Antigravity itself: it may have been signed in or out in a terminal since the app last heard.
  const refresh = useCallback(async () => {
    try {
      const now = await api()?.status({ refresh: true }) ?? { state: 'unknown' as const };
      setStatus(now);
      // WHY only then: forgetting a good outcome turned a chat's "Sign in successful" card red again just because Settings was opened.
      if (now.state === 'signed-out') resetSignIn('antigravity');
      window.dispatchEvent(new Event(AGY_ACCOUNT_EVENT));
    }
    catch { setStatus({ state: 'unknown' }); }
  }, []);
  useEffect(() => { if (shown) void refresh(); }, [shown, refresh]);
  useEffect(() => { if (shown && signIn.phase === 'signed-in') void refresh(); }, [shown, signIn.phase, refresh]);
  // Coming back to the window while it is missing (installed in a terminal meanwhile?): look again (finding the program costs nothing).
  const missing = status?.state === 'not-installed';
  useEffect(() => {
    if (!missing) return;
    const again = () => void refresh();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [missing, refresh]);

  // WHY not where YouCoded adds none: nothing to show or remove. Unreachable while reporter-plugin.ts INSTALL_ON_WINDOWS is on (every desktop gets
  // the plugin; a too-old Antigravity still shows the row, with Update help); kept for that switch. Not heard yet: the hook asks the computer itself.
  const plugin = useAgyPlugin(shown && canSignIn && pluginHere !== false && !!status && !missing);

  if (!shown) return null;

  const open = signIn.phase === 'checking' || signIn.phase === 'waiting';
  let line: React.ReactNode = 'Checking…';
  let detail: { text: React.ReactNode; tone?: 'muted' | 'bad' } | null = null;
  if (open) line = <span className="inline-flex items-center gap-1.5"><BrailleSpinner size="sm" />Waiting for the browser…</span>;
  else if (!canSignIn) line = 'Sign in or out from your host computer.';
  else if (status?.state === 'signed-in') line = 'Signed in with your Google account';
  else if (status?.state === 'signed-out') {
    line = 'Not signed in';
    detail = { text: "Your Google plan's models, run by Antigravity." };
  } else if (missing) {
    // WHY both halves: the app looks for the program and checks it can run; either failing lands here.
    line = agyInstall.installing ? <span className="inline-flex items-center gap-1.5"><BrailleSpinner size="sm" />Installing Antigravity…</span> : "Antigravity isn't installed, or can't be run";
    // WHY two ways: YouCoded installs it itself only where that has been run (status.installHere: Linux, macOS, Windows); elsewhere Google's page.
    detail = { text: status?.installHere ? "Installs with Google's own installer. Then sign in here." : 'Install it from Google, then sign in here.' };
  } else if (status) line = "Signed-in state couldn't be read";
  if (status?.testCopy && canSignIn) detail = { text: "This is a test copy of YouCoded, so it can't sign Antigravity in or out. That would change the sign-in for this whole computer." };
  if (signIn.phase === 'failed') detail = { text: signIn.message };
  if (plugin.error) detail = { text: plugin.error, tone: 'bad' };
  if (note) detail = { text: note, tone: 'bad' };
  if (missing && agyInstall.error !== null) detail = { text: `${AGY_INSTALL_FAILED} ${agyInstall.error}`.trim(), tone: 'bad' };
  // WHY refresh after: the card then reads Antigravity's own answer (signed out, usually) instead of assuming it.
  const installAgy = async () => { if (await agyInstall.install()) await refresh(); };

  const signOut = async () => {
    setSigningOut(true);
    setNote(null);
    try { if (!await api()?.signOut()) setNote("Antigravity couldn't sign out."); }
    catch (e) { setNote(e instanceof Error ? e.message : "Antigravity couldn't sign out."); }
    finally { setSigningOut(false); setSignOutOpen(false); resetSignIn('antigravity'); void refresh(); }
  };

  return (
    <>
      <ProviderRow
        screen="settings/assistant/cloud/antigravity"
        title="Antigravity"
        info={{
          label: 'About Antigravity',
          body: (
            <>
              <p>Antigravity is Google's AI agent. YouCoded runs it for your Antigravity chats, using your Google account's plan.</p>
              <p>You sign in on Google's page in your browser. Antigravity keeps the sign-in; YouCoded never sees it.</p>
              {agyNoticeWords(pluginHere).map((words) => <p key={words}>{words}</p>)}
              {/* The plugin's explanation, moved here from the row it had (Destin, after-walkthrough). */}
              {plugin.info.map((words) => <p key={words}>{words}</p>)}
              <p><AgyTermsLink /></p>
            </>
          ),
        }}
        status={line}
        detail={detail}
        notice={signInNotice('antigravity', signIn.phase, false, canSignIn, '')}
        action={open ? (
          <Button variant="secondary" size="sm" onClick={() => cancelSignIn('antigravity')}>Cancel</Button>
        ) : withPlugin(plugin.button, !canSignIn || (status?.testCopy && !missing) ? null : status?.state === 'signed-in' ? (
          <Button variant="secondary" size="sm" disabled={signingOut} onClick={() => setSignOutOpen(true)}>Sign out</Button>
        ) : status?.state === 'signed-out' ? (
          <Button size="sm" onClick={() => void startSignIn('antigravity')}>Sign in with Google</Button>
        ) : missing && status?.installHere ? (
          <Button size="sm" disabled={agyInstall.installing} onClick={() => void installAgy()}>{agyInstall.installing ? 'Installing…' : 'Install Antigravity'}</Button>
        ) : missing ? (
          <Button variant="secondary" size="sm" onClick={() => void window.claude.shell.openExternal(AGY_INSTALL_PAGE)}>Open install page</Button>
        ) : status ? (
          <Button variant="secondary" size="sm" onClick={() => void refresh()}>Check again</Button>
        ) : null)}
      >
        {/* The bars the Claude Code and ChatGPT cards draw (plan-windows.tsx), once per model group: Antigravity meters each group
            separately ("Gemini Models", "Claude and GPT models"), so the group's own name sits over its pair. Nothing when no figures. */}
        {showUsage && planUsage?.length ? (
          <div className="space-y-3">
            {planUsage.map((group) => (
              <div key={group.name}>
                <p className="text-2xs text-fg-muted mb-1">{group.name}</p>
                <PlanWindows usage={group} />
              </div>
            ))}
          </div>
        ) : null}
      </ProviderRow>
      {plugin.dialog}
      {/* WHY asked first, unlike ChatGPT's Sign out: that one forgets a sign-in only YouCoded had. Antigravity keeps ONE sign-in for the
          computer, so this reaches outside the app (Google's docs: it clears the saved sign-in). Same small window as Claude Code's. */}
      <Dialog open={signOutOpen} onClose={() => setSignOutOpen(false)} title="Sign out of Antigravity" size="prompt" screen="settings/assistant/cloud/antigravity/sign-out">
        <div className="space-y-3 text-xs text-fg leading-relaxed">
          <p>Antigravity uses one sign-in for this whole computer, so this signs it out outside YouCoded too.</p>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" disabled={signingOut} onClick={() => setSignOutOpen(false)}>Cancel</Button>
            <Button disabled={signingOut} onClick={() => void signOut()}>Sign out</Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
