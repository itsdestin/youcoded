import React, { useState, useEffect, useCallback } from 'react';
import { useTheme } from '../state/theme-context';
import type { PublishState } from '../../shared/theme-marketplace-types';
import { Button, CARD_LEVEL_1, Dialog, FieldError, LoadingState } from './ui';
import { Tooltip } from './ui';
import ConnectGithubModal from './ConnectGithubModal';
import { plainMessage } from '../utils/ipc-error';
import { GITHUB_SIGN_IN_EXPIRED } from '../../shared/github-messages';

interface ThemeShareSheetProps {
  themeSlug: string;
  onClose: () => void;
}

export default function ThemeShareSheet({ themeSlug, onClose }: ThemeShareSheetProps) {
  const { allThemes } = useTheme();
  const theme = allThemes.find(t => t.slug === themeSlug);

  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishState, setPublishState] = useState<PublishState | null>(null);
  // Null until asked (or where it cannot be): Publish is offered and says what went wrong itself.
  const [githubAuthed, setGithubAuthed] = useState<boolean | null>(null);
  const [connecting, setConnecting] = useState(false);
  // Publishing was refused: github:status still reads the dead sign-in as connected.
  const [expired, setExpired] = useState(false);
  // Bumped after connecting, so both reads run again.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve(window.claude?.github?.status?.())
      .then((s) => { if (!cancelled && s) setGithubAuthed(!!s.authed); })
      .catch((e) => console.warn('[ThemeShareSheet] GitHub status read failed:', e));
    return () => { cancelled = true; };
  }, [attempt]);

  useEffect(() => {
    const claude = window.claude;
    if (!claude?.theme?.marketplace?.generatePreview) {
      setPreviewLoading(false);
      return;
    }
    claude.theme.marketplace.generatePreview(themeSlug)
      .then((path: string | null) => {
        if (!path) console.warn(`[ThemeShareSheet] Preview generation returned null for slug=${themeSlug} — falling back to swatch`);
        else console.log(`[ThemeShareSheet] Preview ready for slug=${themeSlug} path=${path}`);
        setPreviewPath(path);
        setPreviewLoading(false);
      })
      .catch((err: any) => {
        console.warn(`[ThemeShareSheet] Preview generation threw for slug=${themeSlug}:`, err);
        setPreviewLoading(false);
      });
  }, [themeSlug]);

  useEffect(() => {
    let cancelled = false;
    const claude = window.claude;
    claude?.theme?.marketplace?.resolvePublishState?.(themeSlug)
      .then((state: PublishState | null) => {
        if (!cancelled && state) setPublishState(state);
      })
      .catch(() => {
        if (!cancelled) setPublishState({ kind: 'unknown', reason: 'IPC failed' });
      });
    return () => { cancelled = true; };
  }, [themeSlug, attempt]);

  // The shared popup registers Escape; a second closer here would double it.

  const handlePublish = useCallback(async () => {
    setPublishing(true);
    setPublishError(null);
    try {
      const claude = window.claude;
      const result = await claude?.theme?.marketplace?.publish(themeSlug);
      if (result?.prUrl && result?.prNumber) {
        setPublishState({ kind: 'in-review', prNumber: result.prNumber, prUrl: result.prUrl });
      } else {
        setPublishError('Your theme was sent, but GitHub didn’t return a link. Check GitHub.');
      }
    } catch (err: any) {
      const message = plainMessage(err, 'Failed to publish');
      // The main-process sentence points at Sync settings; here the button is right above.
      const signInExpired = message.includes(GITHUB_SIGN_IN_EXPIRED);
      setExpired(signInExpired);
      setPublishError(signInExpired ? 'GitHub sign-in expired.' : message);
    } finally {
      setPublishing(false);
    }
  }, [themeSlug]);

  if (!theme) return null;

  return (
    <>
      <Dialog
        open
        onClose={onClose}
        size="panel"
        title={`Publish: ${theme.name}`}
        // Marked once the preview settles.
        screen={previewLoading ? undefined : 'marketplace/theme-share'}
      >
        <div className="rounded-lg overflow-hidden border border-edge-card">
          {previewLoading ? (
            <div className="w-full h-40 bg-well flex items-center justify-center">
              <LoadingState what="the preview" variant="inline" />
            </div>
          ) : previewPath ? (
            <img
              // Windows paths need the file:/// triple slash; cache-bust regenerated previews.
              src={`file:///${previewPath.replace(/\\/g, '/').replace(/^\/+/, '')}?t=${Date.now()}`}
              alt={`${theme.name} preview`}
              className="w-full h-auto"
              onError={() => {
                console.warn(`[ThemeShareSheet] <img> failed to load for slug=${themeSlug} path=${previewPath} — falling back to swatch`);
                setPreviewPath(null);
              }}
            />
          ) : (
            <div>
              <div style={{ height: 6, background: `linear-gradient(90deg, ${theme.tokens.canvas}, ${theme.tokens.accent})` }} />
              <div className="px-3 py-2.5" style={{ background: theme.tokens.canvas }}>
                <p className="text-xs font-medium" style={{ color: theme.tokens.fg }}>{theme.name}</p>
                <p className="text-3xs mt-0.5" style={{ color: theme.tokens['fg-muted'] }}>
                  {theme.dark ? 'Dark' : 'Light'} theme
                  {theme.effects?.particles && theme.effects.particles !== 'none' ? ` \u00b7 ${theme.effects.particles} particles` : ''}
                  {theme.font?.family ? ` \u00b7 ${theme.font.family.split(',')[0].replace(/'/g, '')}` : ''}
                </p>
              </div>
            </div>
          )}
        </div>

        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        <p className="text-2xs text-fg-2 leading-relaxed">
          Publishing uploads your theme’s settings, every picture and other file in it (wallpaper included) and a preview
          to GitHub, under your GitHub name. <span className="font-medium">Anyone can see them there as soon as you
          publish.</span> The theme appears in the marketplace only if it passes review. Once published, you can’t take it down from inside the app.
        </p>
        {githubAuthed === false && (
          <p className="text-2xs text-fg-2 leading-relaxed">
            Publishing needs a free GitHub account. Signing in to YouCoded only shares your public profile. Publishing adds files to your GitHub account, so GitHub asks you to approve that separately.
          </p>
        )}

        <div className="pt-1">
          {renderPublishButton({
            state: publishState,
            publishing,
            previewLoading,
            onPublish: handlePublish,
            githubAuthed: expired ? false : githubAuthed,
            onConnect: () => setConnecting(true),
          })}
          {publishError && (
            <FieldError as="p" className="text-center mt-2">{publishError}</FieldError>
          )}
        </div>
        </div>
      </Dialog>
      {connecting && <ConnectGithubModal signInAgain={expired} onClose={() => setConnecting(false)}
        onConnected={() => { setExpired(false); setPublishError(null); setAttempt((n) => n + 1); }} />}
    </>
  );
}

function renderPublishButton(args: {
  state: PublishState | null;
  publishing: boolean;
  previewLoading: boolean;
  onPublish: () => void;
  githubAuthed: boolean | null;
  onConnect: () => void;
}): React.ReactNode {
  const { state, publishing, previewLoading, onPublish, githubAuthed, onConnect } = args;

  // No spinner: it would flicker on the usual fast path.
  if (!state) {
    return (
      <div className="w-full py-2.5 text-xs rounded-lg border border-edge-dim text-fg-muted text-center">
        Checking publish status…
      </div>
    );
  }

  const openExternal = (url: string) => {
    window.claude?.shell?.openExternal?.(url);
  };

  if (state.kind === 'in-review') {
    return (
      <Tooltip text="Your submission is awaiting review. You'll see ✓ Published here once it's approved.">
        <a
          href={state.prUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => { e.preventDefault(); openExternal(state.prUrl); }}
          className="block w-full py-2.5 text-xs font-medium rounded-lg border border-edge text-fg-muted text-center cursor-pointer hover:text-fg hover:border-edge-bright transition-colors"
        >
          Waiting for review · #{state.prNumber} ↗
        </a>
      </Tooltip>
    );
  }

  if (state.kind === 'published-current') {
    return (
      <a
        href={state.marketplaceUrl}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => { e.preventDefault(); openExternal(state.marketplaceUrl); }}
        className="block w-full py-2.5 text-xs font-medium rounded-lg bg-green-400/10 border border-green-400/40 text-fg text-center hover:bg-green-400/20 transition-colors"
      >
        ✓ Published ↗
      </a>
    );
  }

  // Publishing needs GitHub: the way to connect it stands where Publish would.
  if (githubAuthed === false) {
    return <Button onClick={onConnect} className="w-full py-2.5">Connect GitHub</Button>;
  }

  if (state.kind === 'published-drift') {
    return (
      <>
        <Button
          onClick={onPublish}
          disabled={publishing || previewLoading}
          className="w-full py-2.5"
        >
          {publishing ? 'Publishing update…' : 'Publish update'}
        </Button>
        <p className="text-3xs text-fg-muted text-center mt-1.5">
          Local changes not yet published
        </p>
      </>
    );
  }

  if (state.kind === 'unknown') {
    return (
      <>
        <Button
          onClick={onPublish}
          disabled={publishing || previewLoading}
          className="w-full py-2.5"
        >
          {publishing ? 'Publishing…' : previewLoading ? 'Generating preview…' : '⚠ Publish to Marketplace'}
        </Button>
        <p className="text-3xs text-fg-muted text-center mt-1.5">
          Couldn't check whether this is already published.
        </p>
      </>
    );
  }

  return (
    <Button
      onClick={onPublish}
      disabled={publishing || previewLoading}
      className="w-full py-2.5"
    >
      {publishing ? 'Publishing…' : previewLoading ? 'Generating preview…' : 'Publish to Marketplace'}
    </Button>
  );
}
