import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useEscClose } from '../hooks/use-esc-close';
import { useAccount } from '../state/account-context';
import type { MarketplaceUser } from '../../main/marketplace-auth-store';
import type { BlockRow } from '../state/marketplace-api-client';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, ErrorState, FieldError, InputGroup, SectionLabel, SettingRow, Callout } from './ui';
import { plainMessage } from '../utils/ipc-error';
import { featureWorks } from '../feature-gate';
import { ConnectedAccountsBody } from './ConnectedAccounts';
import { useScreenOpen, ScreenMark } from '../shoot-mode';

// Settings → Account: a row plus popup, in both the desktop and Android settings stacks.
// Token state (sign in/out, profile, handle, delete) goes through useAccount(); blocked users
// and data export call window.claude.* directly.

function GitHubIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={className} width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

// Stand-in when there is no usable photo (signed out, no URL, or it failed to load).
function PersonIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={`${className} text-fg-muted`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c0-4 3.5-6 8-6s8 2 8 6" />
    </svg>
  );
}

// Only ever a real photo or our own glyph, never the broken-image icon. Remembers the URL
// that failed, not a boolean, so a new URL is tried again.
function AccountAvatar({ url, size }: { url?: string | null; size: 'row' | 'large' }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const box = size === 'large' ? 'w-10 h-10' : 'w-5 h-5';

  // Retry a failed photo: the row's <img> lives as long as the always-mounted SettingsPanel and
  // never re-requests on its own. Two timed retries, then only on reconnect or window focus.
  const retriesRef = useRef(0);
  useEffect(() => {
    retriesRef.current = 0; // a different account's photo starts with a full budget
  }, [url]);
  useEffect(() => {
    if (!failedSrc) return;
    const retry = () => {
      retriesRef.current += 1;
      setFailedSrc(null);
    };
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    const timer =
      retriesRef.current < 2 ? window.setTimeout(retry, 5000 * (retriesRef.current + 1)) : undefined;
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', retry);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [failedSrc]);

  if (!url || url === failedSrc) {
    return size === 'large' ? (
      <div className={`${box} rounded-full bg-inset flex items-center justify-center shrink-0`}>
        <PersonIcon />
      </div>
    ) : (
      <PersonIcon />
    );
  }

  return (
    // alt="" keeps the avatar out of the row's accessible name.
    <img src={url} alt="" onError={() => setFailedSrc(url)} className={`${box} rounded-full object-cover shrink-0`} />
  );
}

export default function AccountSection() {
  const { signedIn, user } = useAccount();
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/account', () => setOpen(true)); // photo-only build: `shoot` opens it by name

  const rowLabel = 'Account';
  const rowDesc = signedIn
    ? `Signed in as @${user?.handle ?? user?.login ?? ''}`
    : 'Sign in to like themes, rate plugins, and play games';

  return (
    <>
      <SettingRow
        icon={<AccountAvatar url={signedIn ? user?.avatar_url : null} size="row" />}
        title={rowLabel}
        description={rowDesc}
        onClick={() => setOpen(true)}
      />

      {/* AccountPopup portals itself to document.body; do not wrap it in a second portal. */}
      {open && <AccountPopup onClose={() => setOpen(false)} />}
    </>
  );
}

// Mounted only while open, so useState initializers seed from the current profile.
function AccountPopup({ onClose }: { onClose: () => void }) {
  const { signedIn, user, signInPending, startSignIn, signOut, updateProfile, setHandle, deleteAccount } =
    useAccount();

  // One Account card in Settings; external connections are a page inside it. A sibling row read
  // as a second, contradictory GitHub sign-in.
  const [page, setPage] = useState<'main' | 'connections'>('main');
  useScreenOpen('settings/account/connections', () => setPage('connections')); // photo-only build

  // 'unavailable' (handler missing, e.g. the Android stub) hides Connected accounts entirely.
  const [ghStatus, setGhStatus] = useState<import('./ConnectedAccounts').GithubStatus | null | 'unavailable'>(null);
  const refreshGh = React.useCallback(async () => {
    const fn = window.claude?.github?.status;
    if (typeof fn !== 'function') { setGhStatus('unavailable'); return; }
    try { setGhStatus(await fn()); } catch { setGhStatus('unavailable'); }
  }, []);
  useEffect(() => { void refreshGh(); }, [refreshGh]);

  useEscClose(true, onClose);

  // Signed out, the row stays neutral: a "GitHub · @login" line under "Sign in with GitHub"
  // reads as a contradiction.
  const ghSummary = !signedIn
    ? 'Manage GitHub and other connections'
    : ghStatus === 'unavailable' || ghStatus === null ? 'GitHub'
      : ghStatus.authed ? `GitHub · @${ghStatus.login ?? 'connected'}`
        : 'GitHub — not connected';

  return createPortal(
    <>
      <Dialog
        screen="settings/account"
        open
        onClose={onClose}
        size="panel"
        title={page === 'connections' ? 'Connected services' : 'Account'}
        onBack={page === 'connections' ? () => setPage('main') : undefined}
      >
        {page === 'connections' && <ScreenMark name="settings/account/connections" />}
            {page === 'connections' ? (
              <ConnectedAccountsBody
                status={ghStatus === 'unavailable' ? null : ghStatus}
                refresh={refreshGh}
              />
            ) : (
              <div className="space-y-4">
                {!featureWorks('account') ? (
                  <ReadOnlyBody user={signedIn ? user : null} />
                ) : signedIn && user ? (
                  // Keyed on the handle so drafts re-seed if HandlePrompt saves one while this is open.
                  <SignedInBody
                    key={user.handle ?? ''}
                    user={user}
                    signOut={signOut}
                    updateProfile={updateProfile}
                    setHandle={setHandle}
                    deleteAccount={deleteAccount}
                    onClose={onClose}
                  />
                ) : (
                  <section>
                    <SectionLabel className="mb-2">Your profile</SectionLabel>
                    <SignedOutBody signInPending={signInPending} startSignIn={startSignIn} />
                  </section>
                )}

                {/* GitHub connection is independent of YouCoded sign-in; hidden where github:* is absent. */}
                {ghStatus !== 'unavailable' && (
                  <section>
                  <SectionLabel className="mb-2">Connections</SectionLabel>
                  <SettingRow
                    onClick={() => setPage('connections')}
                    icon={
                      /* A link glyph, not the octocat: two GitHub marks read as one broken flow. */
                      <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                      </svg>
                    }
                    title="Connected services"
                    description={ghSummary}
                  />
                  </section>
                )}
              </div>
            )}
      </Dialog>
    </>,
    document.body,
  );
}

// ── From a browser or paired phone ──────────────────────────────────────────

// Every change is refused there (account: channels), so only who is signed in is shown.
function ReadOnlyBody({ user }: { user: MarketplaceUser | null }) {
  return (
    <section>
      <SectionLabel className="mb-2">Your profile</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        {user ? <div className="flex items-center gap-3"><ProfileNames user={user} /></div>
          : <p className="text-xs text-fg-2">Not signed in.</p>}
        <p className="text-xs text-fg-2">Change your account on the computer itself.</p>
      </div>
    </section>
  );
}

function ProfileNames({ user }: { user: MarketplaceUser }) {
  return (
    <>
      <AccountAvatar url={user.avatar_url} size="large" />
      <div className="min-w-0 flex-1">
        <p className="text-sm text-fg font-medium truncate">{user.display_name ?? user.login}</p>
        <p className="text-2xs text-fg-muted truncate">
          {user.handle ? `@${user.handle}` : 'No handle yet'}
        </p>
      </div>
    </>
  );
}

// ── Signed-out ──────────────────────────────────────────────────────────────

function SignedOutBody({
  signInPending,
  startSignIn,
}: {
  signInPending: boolean;
  startSignIn: () => Promise<void>;
}) {
  // From the context: startSignIn never rejects, so a local catch would never hear of a failure.
  const { signInError, cancelSignIn } = useAccount();
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-2.5`}>
      <p className="text-xs text-fg-2">
        One account, using your GitHub profile — for the marketplace, games, and syncing with friends.
      </p>
      {/* "Sign in to YouCoded": the account is YouCoded's; GitHub is only the login method. */}
      <Button onClick={() => { void startSignIn(); }} disabled={signInPending} className="w-full">
        {signInPending ? 'Signing in…' : 'Sign in to YouCoded'}
      </Button>
      {signInPending && <Button variant="secondary" className="w-full" onClick={cancelSignIn}>Cancel</Button>}
      {signInError && !signInPending && <FieldError as="p">{signInError} Try again.</FieldError>}
    </div>
  );
}

// ── Signed-in ───────────────────────────────────────────────────────────────

function PencilIcon() {
  return (
    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
    </svg>
  );
}

// Read-only by default; "Edit account" reveals the editors and danger zone.
function SignedInBody({
  user,
  signOut,
  updateProfile,
  setHandle,
  deleteAccount,
  onClose,
}: {
  user: MarketplaceUser;
  signOut: () => Promise<void>;
  updateProfile: (name: string) => Promise<void>;
  setHandle: (handle: string) => Promise<void>;
  deleteAccount: () => Promise<void>;
  onClose: () => void;
}) {
  // A handle change refreshes the profile, changing this component's key: the remount is how
  // edit mode exits.
  const [mode, setMode] = useState<'view' | 'edit'>('view');

  // Sign-out waits on a network revocation: show progress and block double clicks.
  const [signingOut, setSigningOut] = useState(false);

  // Blocked users, fetched when the popup opens; an empty list renders nothing.
  const [blocks, setBlocks] = useState<BlockRow[] | null>(null);
  // A failed read is shown: hiding it would look like "I have blocked no one".
  const [blocksError, setBlocksError] = useState<string | null>(null);
  const [unblockingId, setUnblockingId] = useState<string | null>(null);
  const [unblockErrors, setUnblockErrors] = useState<Record<string, string>>({});

  const [exporting, setExporting] = useState(false);
  const [exportSavedPath, setExportSavedPath] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const refetchBlocks = async () => {
    try {
      const res = await window.claude.social.listBlocks();
      // On failure keep any list already shown.
      if (res.ok) { setBlocks(res.value); setBlocksError(null); }
      else setBlocksError(res.message || 'the server did not say why');
    } catch (e) {
      setBlocksError(plainMessage(e, 'the request did not complete'));
    }
  };

  useEffect(() => {
    void refetchBlocks();
    // Once per mount; this component remounts if the handle changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onUnblock = async (id: string) => {
    if (unblockingId) return; // single-fire guard across rows
    setUnblockingId(id);
    setUnblockErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      const res = await window.claude.social.unblock(id);
      if (res.ok) {
        await refetchBlocks();
      } else {
        setUnblockErrors((prev) => ({ ...prev, [id]: res.message || 'Could not unblock' }));
      }
    } finally {
      setUnblockingId(null);
    }
  };

  const onExport = async () => {
    if (exporting) return; // single-fire guard
    setExporting(true);
    setExportError(null);
    setExportSavedPath(null);
    try {
      const res = await window.claude.account.exportData();
      if ('path' in res) {
        setExportSavedPath(res.path);
      } else if ('canceled' in res) {
        // Dialog dismissed: nothing to report.
      } else {
        // Server errors pass through verbatim.
        setExportError(res.error || 'Could not export data');
      }
    } finally {
      setExporting(false);
    }
  };

  return mode === 'view' ? (
    <>
      <section>
        <SectionLabel className="mb-2">Your profile</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
          <div className="flex items-center gap-3">
            <ProfileNames user={user} />
            <Button variant="secondary" size="sm" onClick={() => setMode('edit')} className="shrink-0">
              <PencilIcon />
              Edit account
            </Button>
          </div>
          {/* "Signs in with", not "Connected": that word belongs to Connected services. */}
          <div className="flex items-center gap-3">
            <span className="flex-1 min-w-0 flex items-center gap-1.5 text-xs text-fg-2">
              <GitHubIcon className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Signs in with GitHub (@{user.login})</span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={async () => {
                setSigningOut(true);
                try {
                  await signOut();
                } finally {
                  setSigningOut(false);
                }
              }}
              disabled={signingOut}
              className="shrink-0"
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </Button>
          </div>
        </div>
      </section>

      {/* Nothing shows while loading or when the list is empty. */}
      {blocksError && (
        <section>
          <SectionLabel className="mb-2">Blocked users</SectionLabel>
          <ErrorState variant="inline" message={`Couldn't load your blocked users: ${blocksError}`} onRetry={() => { void refetchBlocks(); }} />
        </section>
      )}
      {blocks && blocks.length > 0 && (
        <section>
          <SectionLabel className="mb-2">Blocked users</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
            {blocks.map((b) => (
              <div key={b.id} className={`${CARD_LEVEL_2} px-3 py-2 space-y-1`}>
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0 flex items-baseline gap-1.5">
                    <span className="text-xs text-fg truncate">{b.display_name}</span>
                    {b.handle && <span className="text-2xs text-fg-muted truncate">@{b.handle}</span>}
                  </div>
                  {/* No confirm: unblocking is the recovery action. */}
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void onUnblock(b.id)}
                    disabled={unblockingId === b.id}
                    className="shrink-0"
                  >
                    {unblockingId === b.id ? 'Unblocking…' : 'Unblock'}
                  </Button>
                </div>
                {unblockErrors[b.id] && <FieldError as="p">{unblockErrors[b.id]}</FieldError>}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Desktop opens a save dialog (resolves {path}); Android writes to Downloads. */}
      <section>
        <SectionLabel className="mb-2">Your data</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          <div className="flex items-center gap-3">
            <p className="flex-1 min-w-0 text-xs text-fg-2">
              A file of everything YouCoded's server stores about your account.
            </p>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void onExport()}
              disabled={exporting}
              className="shrink-0"
            >
              {exporting ? 'Preparing export…' : 'Download my data'}
            </Button>
          </div>
          {exportSavedPath && <p className="text-2xs text-fg-muted">Saved to {exportSavedPath}</p>}
          {exportError && <FieldError as="p">{exportError}</FieldError>}
        </div>
      </section>
    </>
  ) : (
    // Mounted fresh on each edit, so drafts seed from the current profile.
    <EditAccountBody
      user={user}
      signOut={signOut}
      updateProfile={updateProfile}
      setHandle={setHandle}
      deleteAccount={deleteAccount}
      onClose={onClose}
      onDone={() => setMode('view')}
    />
  );
}

function EditAccountBody({
  user,
  signOut,
  updateProfile,
  setHandle,
  deleteAccount,
  onClose,
  onDone,
}: {
  user: MarketplaceUser;
  signOut: () => Promise<void>;
  updateProfile: (name: string) => Promise<void>;
  setHandle: (handle: string) => Promise<void>;
  deleteAccount: () => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [signOutAllArmed, setSignOutAllArmed] = useState(false);
  const [signingOutAll, setSigningOutAll] = useState(false);
  const [signOutAllError, setSignOutAllError] = useState<string | null>(null);

  const [nameDraft, setNameDraft] = useState(user.display_name ?? user.login);
  const [nameSaving, setNameSaving] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [nameSaved, setNameSaved] = useState(false);

  const [handleDraft, setHandleDraft] = useState(user.handle ?? '');
  const [handleSaving, setHandleSaving] = useState(false);
  const [handleError, setHandleError] = useState<string | null>(null);
  const [handleSaved, setHandleSaved] = useState(false);
  // Confirm step only when a handle already exists; a first-time handle costs nothing.
  const [handleConfirming, setHandleConfirming] = useState(false);

  const [deleteExpanded, setDeleteExpanded] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const currentHandle = user.handle ?? '';
  const trimmedHandle = handleDraft.trim();
  // An unchanged handle keeps Save disabled, so the change warning never shows for it.
  const handleUnchanged = currentHandle.length > 0 && trimmedHandle === currentHandle;

  const saveName = async () => {
    setNameSaving(true);
    setNameError(null);
    setNameSaved(false);
    try {
      await updateProfile(nameDraft.trim());
      setNameSaved(true);
    } catch (err) {
      // The server's message, verbatim.
      setNameError(err instanceof Error ? err.message : 'Could not save name');
    } finally {
      setNameSaving(false);
    }
  };

  const onSaveHandleClick = () => {
    if (currentHandle.length > 0 && !handleConfirming) {
      setHandleConfirming(true);
      return;
    }
    void commitHandle();
  };

  const commitHandle = async () => {
    setHandleSaving(true);
    setHandleError(null);
    setHandleSaved(false);
    try {
      await setHandle(trimmedHandle);
      // Normally unreachable (refresh() remounts this); covers no refresh, e.g. tests.
      setHandleConfirming(false);
      setHandleSaved(true);
    } catch (err) {
      // Taken, reserved and cooldown all arrive as the server's message.
      setHandleError(err instanceof Error ? err.message : 'Could not set handle');
      setHandleConfirming(false);
    } finally {
      setHandleSaving(false);
    }
  };

  const confirmDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteAccount();
      onClose(); // success — close the popup; the row falls back to signed-out
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Could not delete account');
      setDeleting(false);
    }
  };

  return (
    <>
      <section>
      <SectionLabel className="mb-2">Your profile</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <section className="space-y-1.5">
        <label htmlFor="account-display-name" className="text-xs font-medium text-fg-muted">
          Display name
        </label>
        <InputGroup size="md">
          <InputGroup.Field
            id="account-display-name"
            aria-label="Display name"
            value={nameDraft}
            onChange={(e) => { setNameDraft(e.target.value); setNameSaved(false); }}
          />
          <Button
            size="sm"
            onClick={() => void saveName()}
            aria-label="Save display name"
            disabled={nameSaving || nameDraft.trim().length === 0}
          >
            {nameSaving ? 'Saving…' : 'Save'}
          </Button>
        </InputGroup>
        {nameError && <FieldError as="p">{nameError}</FieldError>}
        {nameSaved && !nameError && <p className="text-3xs text-fg-muted">Saved</p>}
      </section>

      {/* Handle */}
      <section className="space-y-1.5">
        <label htmlFor="account-handle" className="text-xs font-medium text-fg-muted">
          Handle
        </label>
        <InputGroup size="md">
          <span className="pl-3 text-xs text-fg-muted select-none">@</span>
          <InputGroup.Field
            id="account-handle"
            aria-label="Handle"
            className="pl-0"
            value={handleDraft}
            onChange={(e) => {
              setHandleDraft(e.target.value);
              setHandleSaved(false);
              // Editing the draft disarms the confirm: its warning names a specific value.
              setHandleConfirming(false);
            }}
          />
          {!handleConfirming && (
            <Button
              size="sm"
              onClick={onSaveHandleClick}
              aria-label="Save handle"
              disabled={handleSaving || trimmedHandle.length === 0 || handleUnchanged}
            >
              {handleSaving ? 'Saving…' : 'Save'}
            </Button>
          )}
        </InputGroup>

        {/* Handle-change consequences + explicit confirm (existing handle only). */}
        {handleConfirming && (
          <div className={`${CARD_LEVEL_2} space-y-2 p-3`}>
            <p className="text-2xs text-fg-dim leading-relaxed">
              Changing your handle frees @{currentHandle} for anyone else to claim after 30 days — and
              you can't take it back during those 30 days. Friends who know you by @{currentHandle} will
              need your new handle.
            </p>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={() => setHandleConfirming(false)}
                aria-label="Cancel handle change"
                className="flex-1"
              >
                Cancel
              </Button>
              {/* Primary, not danger: nothing attached to the account is deleted. */}
              <Button
                onClick={() => void commitHandle()}
                disabled={handleSaving}
                className="flex-1"
              >
                {handleSaving ? 'Saving…' : 'Confirm change'}
              </Button>
            </div>
          </div>
        )}

        {handleError && <FieldError as="p">{handleError}</FieldError>}
        {handleSaved && !handleError && <p className="text-3xs text-fg-muted">Saved</p>}
      </section>
      <Button variant="secondary" onClick={onDone} className="w-full">
        Done
      </Button>
      </div>
      </section>

      <section>
        <SectionLabel className="mb-2">Danger zone</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        {/* Sign out everywhere: same two-step as Delete account. No typed word, since signing in
            again undoes it. */}
        {/* An open confirm hides the other red button. */}
        {deleteExpanded ? null : !signOutAllArmed ? (
          <Button variant="danger-outline" onClick={() => { setSignOutAllError(null); setSignOutAllArmed(true); }} className="w-full">
            Sign out everywhere
          </Button>
        ) : (
          <div className="space-y-2">
            {/* Phones paired for remote access stay paired. */}
            <Callout tone="danger">Signs out every device, this one too.</Callout>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setSignOutAllArmed(false)} disabled={signingOutAll} className="flex-1">
                Cancel
              </Button>
              <Button
                variant="danger"
                disabled={signingOutAll}
                className="flex-1"
                onClick={async () => {
                  setSigningOutAll(true);
                  setSignOutAllError(null);
                  try {
                    const res = await window.claude.account.signOutAll();
                    if (res.ok) {
                      await signOut(); // flips this window to signed-out; the server work is already done
                    } else {
                      // Nothing changed: say so, never let them think they are signed out.
                      setSignOutAllArmed(false);
                      setSignOutAllError(res.status === 404
                        ? 'The server cannot do this yet. You are still signed in everywhere.'
                        : 'Could not reach the server, so nothing changed. You are still signed in everywhere. Try again.');
                    }
                  } finally {
                    setSigningOutAll(false);
                  }
                }}
              >
                {signingOutAll ? 'Signing out…' : 'Sign out everywhere'}
              </Button>
            </div>
          </div>
        )}
        {signOutAllError && <FieldError as="p">{signOutAllError}</FieldError>}
        {signOutAllArmed ? null : !deleteExpanded ? (
          <Button variant="danger-outline" onClick={() => setDeleteExpanded(true)} className="w-full">
            Delete account
          </Button>
        ) : (
          <div className="space-y-2">
            <Callout tone="danger">
              Deleting your account removes everything attached to it immediately — your likes,
              reviews, and install history are all gone. This cannot be undone.
              {currentHandle.length > 0 && (
                <span className="block mt-2">
                  Your handle @{currentHandle} is freed, but locked for 30 days before anyone else can
                  claim it.
                </span>
              )}
            </Callout>
            <label htmlFor="account-delete-confirm" className="block text-3xs text-fg-muted">
              Type <span className="font-semibold text-fg">delete</span> to confirm
            </label>
            {/* Not <TextInput>: FIELD focuses to accent, and a focus:border-red-500 class cannot
                reliably override it (see CONFLICT_GROUPS in ui/Button.tsx). */}
            <input
              id="account-delete-confirm"
              aria-label="Type delete to confirm"
              value={deleteConfirm}
              onChange={(e) => setDeleteConfirm(e.target.value)}
              className="w-full text-xs bg-inset border border-edge-dim rounded-lg px-3 py-2 text-fg focus:outline-none focus:border-red-500"
            />
            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={() => { setDeleteExpanded(false); setDeleteConfirm(''); setDeleteError(null); }}
                className="flex-1"
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={() => void confirmDelete()}
                disabled={deleteConfirm.trim() !== 'delete' || deleting}
                className="flex-1"
              >
                {deleting ? 'Deleting…' : 'Delete my account'}
              </Button>
            </div>
            {deleteError && <FieldError as="p">{deleteError}</FieldError>}
          </div>
        )}
        </div>
      </section>
    </>
  );
}
