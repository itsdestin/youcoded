// Heart toggle for themes, optimistic then reconciled with the server. Signed out or a 401
// opens SignInPromptModal; other errors show a toast. The backend exposes no per-user liked
// state, so `initialLiked` is normally absent.

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useAccount } from '../../state/account-context';
import SignInPromptModal from './SignInPromptModal';
import { Button, Toast } from '../ui';

// `nonce` restarts the toast's timer: both failures use the same message, and the primitive
// re-arms only when it changes.

function useLocalToast() {
  const [toast, setToast] = useState<{ message: string; nonce: number } | null>(null);
  const showToast = useCallback((message: string) => {
    setToast((prev) => ({ message, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);
  return { toast, showToast, clearToast: useCallback(() => setToast(null), []) };
}

// The standard 24-unit heart; filled = liked.
export function HeartIcon({ filled, size = 16 }: { filled: boolean; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
    </svg>
  );
}

interface LikeButtonProps {
  themeId: string;
  initialLiked?: boolean;
  initialCount: number;
  /** Told the count on every change, optimistic step included. */
  onCountChange?(count: number): void;
}

export default function LikeButton({ themeId, initialLiked = false, initialCount, onCountChange }: LikeButtonProps) {
  const { signedIn } = useAccount();

  const [liked, setLiked] = useState(initialLiked);
  const [count, setCount] = useState(initialCount);
  const [inFlight, setInFlight] = useState(false);
  const [signInPromptOpen, setSignInPromptOpen] = useState(false);

  const { toast, showToast, clearToast } = useLocalToast();

  const cancelledRef = useRef(false);
  useEffect(() => {
    cancelledRef.current = false;
    return () => { cancelledRef.current = true; };
  }, []);

  // Take a new count from props, but not while a like is in flight. A ref, not a dep: as a dep,
  // finishing the request would reset the count to the stale prop.
  const inFlightRef = useRef(false);
  inFlightRef.current = inFlight;
  useEffect(() => {
    if (!inFlightRef.current) setCount(initialCount);
  }, [initialCount]);

  // A ref, so a fresh callback does not re-run the effect.
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  useEffect(() => { onCountChangeRef.current?.(count); }, [count]);

  // initialLiked is deliberately not synced.

  const handleClick = useCallback(async (e: React.MouseEvent) => {
    // The card's click opens detail.
    e.stopPropagation();

    if (!signedIn) {
      setSignInPromptOpen(true);
      return;
    }

    if (inFlight) return;

    const prevLiked = liked;
    const prevCount = count;
    const nextLiked = !liked;
    const nextCount = nextLiked ? count + 1 : count - 1;

    setLiked(nextLiked);
    setCount(Math.max(0, nextCount));
    setInFlight(true);

    try {
      const res = await window.claude.marketplaceApi.likeTheme(themeId);

      if (cancelledRef.current) return;

      if (res.ok) {
        // The server is authoritative.
        const serverLiked = res.value.liked;
        setLiked(serverLiked);
        if (serverLiked !== nextLiked) {
          setCount(serverLiked ? prevCount + 1 : Math.max(0, prevCount - 1));
        }
      } else {
        setLiked(prevLiked);
        setCount(prevCount);

        if (res.status === 401) {
          setSignInPromptOpen(true);
        } else {
          showToast("Couldn't like theme — try again");
        }
      }
    } catch {
      if (cancelledRef.current) return;
      setLiked(prevLiked);
      setCount(prevCount);
      showToast("Couldn't like theme — try again");
    } finally {
      if (!cancelledRef.current) setInFlight(false);
    }
  }, [signedIn, inFlight, liked, count, themeId, showToast]);

  const title = !signedIn ? 'Sign in to like themes' : liked ? 'Unlike' : 'Like';

  return (
    <div className="relative">
      <Button
        variant="ghost"
        size="icon"
        onClick={handleClick}
        disabled={inFlight}
        title={title}
        aria-label={liked ? `Unlike (${count})` : `Like (${count})`}
        aria-pressed={liked}
        className={liked ? 'text-accent' : ''}
      >
        <HeartIcon filled={liked} />
      </Button>

      {toast && (
        <Toast
          key={toast.nonce}
          variant="anchored"
          tone="error"
          message={toast.message}
          onDismiss={clearToast}
        />
      )}

      <SignInPromptModal
        open={signInPromptOpen}
        onClose={() => setSignInPromptOpen(false)}
        title="Sign in to like themes"
        message="Liking themes lets the community see what's popular. Sign in with your GitHub account to like this and other themes."
      />
    </div>
  );
}
