// "Sign in to YouCoded" prompt for marketplace actions that need auth.

import React from "react";
import { Scrim, OverlayPanel } from "../overlays/Overlay";
import { Button, CloseButton, FieldError } from "../ui";
import { signInFailureText, useAccount } from "../../state/account-context";
import { useEscClose } from "../../hooks/use-esc-close";
import { GitHubMark } from "./MarketplaceAuthChip";

interface Props {
  open: boolean;
  onClose(): void;
  title: string;
  message: string;
}

export default function SignInPromptModal({ open, onClose, title, message }: Props) {
  useEscClose(open, onClose);
  const { signedIn, signInPending, signInError, startSignIn, cancelSignIn } = useAccount();

  // Auto-close once signed in.
  React.useEffect(() => {
    if (open && signedIn) onClose();
  }, [open, signedIn, onClose]);

  if (!open) return null;

  return (
    <>
      <Scrim layer={2} onClick={onClose} />
      <OverlayPanel
        layer={2}
        role="dialog"
        aria-modal
        aria-labelledby="signin-prompt-title"
        className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-full max-w-sm rounded-xl p-5"
      >
        <div className="flex items-center justify-between mb-3">
          <h2 id="signin-prompt-title" className="text-sm font-semibold text-fg">
            {title}
          </h2>
          <CloseButton onClick={onClose} />
        </div>

        <div className="flex flex-col items-center gap-3 py-2">
          <p className="text-sm text-fg-muted text-center">{message}</p>
          <Button
            size="lg"
            onClick={() => void startSignIn()}
            disabled={signInPending}
            className="py-1.5"
          >
            <GitHubMark />
            {signInPending ? "Waiting for browser…" : "Sign in to YouCoded"}
          </Button>
          <p className="text-3xs text-fg-muted text-center">
            Uses your GitHub profile to sign in — GitHub only shares your public info.
          </p>
          {signInPending && (
            <p className="text-xs text-fg-muted text-center">
              Complete sign-in in your browser. This window will close automatically.
            </p>
          )}
          {signInPending && <Button variant="ghost" size="sm" onClick={cancelSignIn}>Cancel</Button>}
          {signInError && !signInPending && (
            <FieldError as="p" className="text-center">{signInFailureText(signInError)}</FieldError>
          )}
        </div>
      </OverlayPanel>
    </>
  );
}
