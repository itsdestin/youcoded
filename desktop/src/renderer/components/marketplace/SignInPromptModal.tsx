// "Sign in to YouCoded" prompt for marketplace actions that need auth.

import React from "react";
import { Button, Dialog, FieldError } from "../ui";
import { signInFailureText, useAccount } from "../../state/account-context";
import { GitHubMark } from "./MarketplaceAuthChip";

interface Props {
  open: boolean;
  onClose(): void;
  title: string;
  message: string;
}

export default function SignInPromptModal({ open, onClose, title, message }: Props) {
  const { signedIn, signInPending, signInError, startSignIn, cancelSignIn } = useAccount();

  // Auto-close once signed in.
  React.useEffect(() => {
    if (open && signedIn) onClose();
  }, [open, signedIn, onClose]);

  return (
    // WHY the shared Dialog: asked from inside a details popup, it lifts itself above that popup. Drawn by hand
    // at the same layer it opened behind it, blurred and unclickable.
    <Dialog open={open} onClose={onClose} title={title} size="prompt" noScreen="needs a signed-out Like or Helpful press; explore covers it">
      <div className="flex flex-col items-center gap-3">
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
          Signing in needs a free GitHub account. GitHub only shares your public info.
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
    </Dialog>
  );
}
