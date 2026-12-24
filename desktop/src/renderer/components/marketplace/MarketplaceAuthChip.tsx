// Marketplace sign-in, top left of the screen. Signed out: GitHub mark, "Sign in" and a red dot (likes
// and reviews fail without an account); click starts device-code OAuth. Signed in: avatar with
// a Sign out menu.

import { useState, useCallback } from "react";
import { signInFailureText, useAccount } from "../../state/account-context";
import { FieldError, Menu, MenuItem, MenuNote } from "../ui";
import { Tooltip } from '../ui';

export function GitHubMark({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

export default function MarketplaceAuthChip() {
  const { signedIn, user, signInPending, signInError, startSignIn, signOut } = useAccount();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const handleClick = useCallback(() => {
    if (signedIn) {
      setPopoverOpen(p => !p);
    } else {
      void startSignIn();
    }
  }, [signedIn, startSignIn]);

  const handleSignOut = useCallback(async () => {
    await signOut();
  }, [signOut]);

  const showAvatar = signedIn && user?.avatar_url && !avatarFailed;
  const title = signedIn
    ? `Signed in as @${user?.login ?? "github user"}`
    : signInPending
      ? "Finish signing in in your web browser"
      : signInError
        ? signInFailureText(signInError, 'Click to try again.')
        : "Sign in to YouCoded";

  return (
    // The outer box also anchors the sign-in error.
    <div className="relative shrink-0">
      <Menu
        open={popoverOpen && signedIn}
        // Signed out, an arrow key must not leave a menu waiting to open after sign-in.
        onOpenChange={(o) => setPopoverOpen(o && signedIn)}
        label="Your account"
        className="min-w-44"
        trigger={(
          <Tooltip text={title}>
            <button
              type="button"
              onClick={handleClick}
              aria-label={title}
              className={`relative h-7 rounded-full flex items-center justify-center bg-inset border border-edge-dim hover:border-edge text-fg-2 hover:text-fg transition-colors ${signedIn ? 'w-7' : 'gap-1.5 px-2.5 text-xs'}`}
            >
              {showAvatar ? (
                <img
                  src={user!.avatar_url}
                  alt=""
                  className="w-full h-full object-cover rounded-full"
                  onError={() => setAvatarFailed(true)}
                />
              ) : (
                <GitHubMark size={14} />
              )}
              {!signedIn && <span>Sign in</span>}
              {!signedIn && !signInPending && (
                <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-red-500 ring-1 ring-canvas" />
              )}
              {!signedIn && signInPending && (
                <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-blue-500 ring-1 ring-canvas animate-pulse" />
              )}
            </button>
          </Tooltip>
        )}
      >
        <MenuNote>Signed in as <span className="text-fg font-medium">@{user?.login}</span></MenuNote>
        <MenuItem onSelect={() => void handleSignOut()}>Sign out</MenuItem>
      </Menu>

      {/* A failed sign-in is said under the chip. */}
      {signInError && !signedIn && !signInPending && (
        <div
          className="layer-surface absolute left-0 top-full mt-2 min-w-[200px] max-w-[260px] rounded-md p-2 text-xs shadow-md"
          style={{ zIndex: 62 }}
        >
          <FieldError as="span" size="2xs">{signInFailureText(signInError, 'Click Sign in to try again.')}</FieldError>
        </div>
      )}
    </div>
  );
}
