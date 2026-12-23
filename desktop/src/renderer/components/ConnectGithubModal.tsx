// Device-flow GitHub connect. All real work is in main (github-auth.ts, github-connect.ts).
// The access token NEVER reaches the renderer, only public status/code fields, so this works
// the same over remote.
import { useState, useEffect, useRef, useCallback } from 'react';
import { useEscClose } from '../hooks/use-esc-close';
import { getCapabilities } from '../platform';
import { stripInvokeWrapper } from '../utils/ipc-error';
import { Button, CARD_LEVEL_1, Dialog, ErrorState, FieldError } from './ui';
import { copyText } from './context-menu/clipboard';
import { announceFailed } from '../utils/announce';

type Stage = 'checking' | 'gh-missing' | 'code' | 'done' | 'error';

type ConnectError = 'expired' | 'denied' | 'network' | 'refused' | 'cancelled' | 'login-failed' | 'unknown';
const ERROR_COPY: Record<ConnectError, string> = {
  expired: 'That code expired — try again.',
  denied: 'Access was denied in the browser.',
  network: "Couldn't reach GitHub — check your connection.",
  refused: "GitHub didn't accept the request.",
  cancelled: 'Connection was cancelled — try again.',
  'login-failed': 'Signed in to GitHub, but the sign-in couldn’t be saved — try again.',
  unknown: "Couldn't connect to GitHub.",
};

/** A reason from main as a sentence; 'github-error:<code>' carries GitHub's own word for it. */
function errorCopy(reason: string): string {
  if (reason.startsWith('github-error:')) return `GitHub refused the sign-in (${reason.slice('github-error:'.length)}). Try again.`;
  return ERROR_COPY[reason as ConnectError] ?? ERROR_COPY.unknown;
}

interface Props {
  onClose: () => void;
  /** Fired once GitHub is connected, whether already authed or freshly signed in. */
  onConnected?: (login?: string) => void;
  /** Raise it when it opens over a popup that is itself raised. */
  layer?: 2 | 3;
  /** A request was just refused: sign in again even if a (stale) sign-in is stored. */
  signInAgain?: boolean;
}

interface ConnectCode {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
}

interface InstallResult {
  ok: boolean;
  restartRequired?: boolean;
  error?: string;
  manual?: string;
}

export default function ConnectGithubModal({ onClose, onConnected, layer, signInAgain }: Props) {
  const gh = (window as any).claude?.github;
  const canOpenBrowser = getCapabilities().openExternal;

  const [stage, setStage] = useState<Stage>('checking');
  const [code, setCode] = useState<ConnectCode | null>(null);
  const [login, setLogin] = useState<string | undefined>(undefined);
  const [errorReason, setErrorReason] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [installBusy, setInstallBusy] = useState(false);
  const [installNote, setInstallNote] =
    useState<{ kind: 'restart' | 'manual' | 'error'; text: string } | null>(null);

  // The async chains and close timer must not setState after unmount.
  const cancelledRef = useRef(false);

  const succeed = useCallback((who?: string) => {
    if (cancelledRef.current) return;
    setLogin(who);
    setStage('done');
    onConnected?.(who);
    // Auto-close after a beat. Direct onClose: no live flow to abort.
    setTimeout(() => { if (!cancelledRef.current) onClose(); }, 1500);
  }, [onConnected, onClose]);

  const startCode = useCallback(async () => {
    setErrorReason(null);
    setCode(null);
    setStage('code');
    try {
      const c: ConnectCode = await gh.connectStart();
      if (cancelledRef.current) return;
      setCode(c);
    } catch (err: any) {
      // A rejected start has no flow to emit connect-done: show the error now.
      if (cancelledRef.current) return;
      // The desktop wraps a rejected call's message; unwrap it before matching the reason.
      setErrorReason(stripInvokeWrapper(String(err?.message ?? err)));
      setStage('error');
    }
  }, [gh]);

  const runCheck = useCallback(async () => {
    setInstallNote(null);
    setStage('checking');
    try {
      const s = await gh.status();
      if (cancelledRef.current) return;
      if (s?.authed && !signInAgain) { succeed(s.login); return; }
      // The app stores its own token, so a missing gh CLI does not gate connecting. The gh-missing
      // stage is kept for an optional "Install GitHub CLI" offer.
      void startCode();
    } catch (err: any) {
      if (cancelledRef.current) return;
      // GitHub was never asked here: the app's own status call failed.
      setErrorReason('unknown');
      setStage('error');
    }
  }, [gh, succeed, startCode, signInAgain]);

  // The connect-done push can land on any stage, so subscribe for the whole lifetime.
  useEffect(() => {
    cancelledRef.current = false;
    void runCheck();
    const unsub = gh?.onConnectDone?.((p: { ok: boolean; login?: string; error?: string }) => {
      if (cancelledRef.current) return;
      if (p.ok) { succeed(p.login); return; }
      setErrorReason(p.error ?? 'unknown');
      setStage('error');
    });
    return () => {
      cancelledRef.current = true;
      unsub?.();
    };
    // Mount only: never re-subscribe on re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Every user close aborts main's poll first.
  const handleClose = useCallback(() => {
    try { gh?.connectCancel?.(); } catch { /* fire-and-forget */ }
    onClose();
  }, [gh, onClose]);

  useEscClose(true, handleClose);

  const copyCode = useCallback(() => {
    if (!code) return;
    void copyText(code.userCode).then((ok) => {
      if (!ok) { announceFailed('copy'); return; }
      if (!cancelledRef.current) { setCopied(true); setTimeout(() => { if (!cancelledRef.current) setCopied(false); }, 1500); }
    });
  }, [code]);

  // Windows installs via winget; mac/linux get the command to run.
  const handleInstallGh = useCallback(async () => {
    setInstallBusy(true);
    setInstallNote(null);
    try {
      const r: InstallResult = await gh.installGh();
      if (cancelledRef.current) return;
      if (r.ok) { void runCheck(); return; }
      if (r.restartRequired) {
        setInstallNote({ kind: 'restart', text: r.error ?? 'Quit and reopen YouCoded to finish.' });
      } else if (r.manual) {
        setInstallNote({ kind: 'manual', text: r.manual });
      } else {
        setInstallNote({ kind: 'error', text: r.error ?? 'Could not install GitHub CLI.' });
      }
    } catch (err: any) {
      if (!cancelledRef.current) setInstallNote({ kind: 'error', text: String(err?.message ?? err) });
    } finally {
      if (!cancelledRef.current) setInstallBusy(false);
    }
  }, [gh, runCheck]);

  const openVerificationUrl = useCallback(() => {
    if (!code) return;
    window.claude?.shell?.openExternal?.(code.verificationUri);
  }, [code]);

  return (
    <>
      <Dialog
        open
        onClose={handleClose}
        size="panel"
        layer={layer}
        aria-label="Connect GitHub"
        scrollBody={false}
        className="p-5"
        // WHY marked only at the code stage (the one with the real content): the checking and error stages are
        // a spinner or one line, and a spinner must never count as "showing". Photo build: the workbench's fake
        // GitHub hands out a sample code (`?github=code`). The mark draws nothing.
        screen={stage === 'code' && code ? 'settings/account/connections/connect-github' : undefined}
      >
        <div className="flex items-start justify-between gap-3">
          <div id="connect-github-title" className="text-sm font-semibold text-fg">Connect GitHub</div>
          <button
            onClick={handleClose}
            aria-label="Close"
            className="text-fg-muted hover:text-fg-2 text-lg leading-none w-6 h-6 flex items-center justify-center rounded hover:bg-inset -mt-1 -mr-1"
          >
            {'✕'}
          </button>
        </div>

        {stage === 'checking' && (
          <div className="mt-4 text-xs text-fg-muted">Checking your GitHub connection…</div>
        )}

        {stage === 'gh-missing' && (
          <div className="mt-3 space-y-3">
            <p className="text-xs text-fg-2 leading-relaxed">
              YouCoded needs GitHub's command-line tool (gh) to connect your account.
            </p>

            {installNote?.kind === 'restart' && (
              <div className={`${CARD_LEVEL_1} px-3 py-2 text-xs text-fg-dim`}>
                {installNote.text}
              </div>
            )}
            {installNote?.kind === 'manual' && (
              <div className="space-y-1">
                <div className="text-2xs text-fg-muted">Run this in your terminal, then choose “Check again”:</div>
                {/* hover:bg-edge: ghost's hover:bg-inset is invisible on an inset container. */}
                <div
                  className="flex items-center gap-2 bg-inset rounded"
                  style={{ padding: '4px 4px 4px 8px' }}
                >
                  <code className="flex-1 font-mono text-xs text-fg-dim break-all">{installNote.text}</code>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="hover:bg-edge shrink-0"
                    onClick={() => void copyText(installNote.text).then((ok) => { if (!ok) announceFailed('copy'); })}
                  >
                    Copy
                  </Button>
                </div>
              </div>
            )}
            {installNote?.kind === 'error' && (
              <FieldError as="div">{installNote.text}</FieldError>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={() => void runCheck()} disabled={installBusy}>
                Check again
              </Button>
              <Button onClick={() => void handleInstallGh()} disabled={installBusy}>
                {installBusy ? 'Installing…' : 'Install GitHub CLI'}
              </Button>
            </div>
          </div>
        )}

        {stage === 'code' && (
          <div className="mt-3 space-y-3">
            <p className="text-xs text-fg-2 leading-relaxed">
              Open GitHub and enter this one-time code to connect your account.
            </p>

            {code ? (
              <>
                <div className="flex items-center gap-2">
                  <div className="flex-1 font-mono text-2xl tracking-[0.25em] text-fg text-center bg-inset rounded-md py-3 select-all">
                    {code.userCode}
                  </div>
                  <Button variant="secondary" onClick={copyCode} className="shrink-0">
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>

                {canOpenBrowser ? (
                  <Button size="lg" onClick={openVerificationUrl} className="w-full">
                    Open github.com/login/device
                  </Button>
                ) : (
                  // No shell over remote: a link the user opens themselves.
                  <div className="space-y-1">
                    <div className="text-2xs text-fg-muted">Then open this address in your browser:</div>
                    <div className="flex items-center gap-2">
                      <a
                        href={code.verificationUri}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-1 text-xs text-accent underline break-all bg-inset px-2 py-1.5 rounded"
                      >
                        {code.verificationUri}
                      </a>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void copyText(code.verificationUri).then((ok) => { if (!ok) announceFailed('copy'); })}
                        className="shrink-0"
                      >
                        Copy
                      </Button>
                    </div>
                  </div>
                )}

                <p className="text-2xs text-fg-muted">Waiting for you to approve in your browser…</p>

                {/* The `repo` scope is broad: say so before they approve. */}
                <p className="text-2xs text-fg-muted leading-relaxed">
                  Approving gives YouCoded the same access GitHub's own command-line
                  tool uses: it can read and change every project your account can, private
                  ones included. YouCoded only uses it for your private sync folders on GitHub,
                  publishing, and bug reports.
                </p>
              </>
            ) : (
              <div className="text-xs text-fg-muted">Preparing your code…</div>
            )}

            <div className="flex justify-end pt-1">
              {/* Kept despite the ✕: it aborts a live device flow. */}
              <Button variant="ghost" onClick={handleClose}>
                Never mind
              </Button>
            </div>
          </div>
        )}

        {stage === 'done' && (
          <div className="mt-4 space-y-2">
            <p className="text-sm text-fg">
              {login ? <>GitHub connected as <span className="font-medium">{login}</span>.</> : 'GitHub connected.'}
            </p>
            <p className="text-xs text-fg-muted">You're all set — this window will close automatically.</p>
          </div>
        )}

        {stage === 'error' && (
          <ErrorState
            className="mt-4"
            message={errorCopy(errorReason ?? 'unknown')}
            moreActions={[{ label: 'Never mind', onClick: handleClose }]}
            onRetry={() => void startCode()}
          />
        )}
      </Dialog>
    </>
  );
}
