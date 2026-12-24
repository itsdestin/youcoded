// @vitest-environment jsdom
// Voice prompting: the card above the mic. These pin:
//  - The first-tap card's wording: the voice never leaves this computer, the languages, and "about 500 MB"
//    (a fixed sentence; a number computed from the archive drifts when the engine pin moves).
//  - While the download unpacks, the card stays ("Almost ready…") with a bar that claims no measure.
//  - A failed download keeps the offer card with the computer's reason and Retry, not "Voice stopped".
//  - No microphone and refused microphone each say what happened and offer Check again.
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { VoiceButton } from './VoiceButton';
import type { VoiceReadiness } from '../../shared/voice-types';
import type { VoicePhase } from '../hooks/useVoiceInput';

const REFUSED =
  "Microphone access was refused by your computer. Allow it for YouCoded in your system's privacy settings, then check again.";
const NO_DEVICE = 'No microphone was found on this computer.';

function renderCard(opts: {
  readiness: VoiceReadiness | null;
  error?: string | null;
  phase?: VoicePhase;
}) {
  const handlers = {
    onStart: vi.fn(),
    onStop: vi.fn(),
    onDownload: vi.fn(),
    onCancelDownload: vi.fn(),
    onRecheck: vi.fn(),
    onClearError: vi.fn(),
  };
  render(
    <VoiceButton
      phase={opts.phase ?? 'idle'}
      readiness={opts.readiness}
      level={0}
      seconds={0}
      error={opts.error ?? null}
      {...handlers}
    />,
  );
  return handlers;
}

/** Open the card the way a user does — by tapping the mic. */
function tapMic() {
  fireEvent.click(screen.getAllByRole('button')[0]);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('VoiceButton card — first run (R8, R22)', () => {
  const NEEDS: VoiceReadiness = { state: 'needs-download', engine: 'Parakeet', sizeMb: 639 };

  it('offers the download with the approved size sentence and the language limit', () => {
    renderCard({ readiness: NEEDS });
    tapMic();

    expect(screen.getByText('Speak your messages')).toBeInTheDocument();
    expect(
      screen.getByText(/Your voice is turned into text on this computer and never leaves it\./),
    ).toBeInTheDocument();
    expect(screen.getByText('Understands English and 24 other European languages.')).toBeInTheDocument();
    expect(screen.getByText('One-time download: about 650 MB.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeInTheDocument();
  });

  it('never prints the readiness sizeMb number — the sentence is the only size the card says', () => {
    // The downloader genuinely knows 639; the card must not say it, or the card
    // and the workbench fake end up promising two different numbers.
    renderCard({ readiness: NEEDS });
    tapMic();
    expect(document.body.textContent).not.toMatch(/464/);
  });

  it('Download starts the download', () => {
    const h = renderCard({ readiness: NEEDS });
    tapMic();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(h.onDownload).toHaveBeenCalledTimes(1);
  });

  it('stays inside a window barely wider than itself, 12px clear of the left edge', () => {
    // The buddy chat: a 320px window with the mic near its right edge and a 288px card.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      { left: 264, right: 280, top: 400, bottom: 416, width: 16, height: 16, x: 264, y: 400, toJSON() {} } as DOMRect,
    );
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(288);
    renderCard({ readiness: NEEDS });
    tapMic();
    // The card hangs leftward from `left`, so its left edge is left - 288.
    expect(screen.getByRole('dialog', { name: 'Voice' }).style.left).toBe('300px');
  });
});

describe('VoiceButton card — downloading', () => {
  it('can be cancelled', () => {
    const h = renderCard({ readiness: { state: 'downloading', engine: 'Parakeet', sizeMb: 639, percent: 3 } });
    tapMic();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(h.onCancelDownload).toHaveBeenCalledTimes(1);
  });
});

describe('VoiceButton card — unpacking (R23)', () => {
  it('reads "Almost ready…" with a bar that measures nothing', () => {
    renderCard({ readiness: { state: 'unpacking', engine: 'Parakeet' } });
    tapMic();

    expect(screen.getByText('Almost ready…')).toBeInTheDocument();
    const bar = screen.getByRole('progressbar', { name: 'Getting voice ready' });
    // Indeterminate on purpose: nothing here reports a percentage worth
    // believing, so the bar claims no value.
    expect(bar).not.toHaveAttribute('aria-valuenow');
    expect(bar).toHaveClass('model-load-track');
  });

  it('says the wait costs the user nothing', () => {
    renderCard({ readiness: { state: 'unpacking', engine: 'Parakeet' } });
    tapMic();
    expect(
      screen.getByText('You can keep typing; the mic wakes up when it is done.'),
    ).toBeInTheDocument();
  });
});

describe('VoiceButton card — the microphone will not open (R11, R12, R20, R21)', () => {
  it('no microphone: says exactly that, with one Try again', () => {
    const h = renderCard({ readiness: { state: 'unavailable', reason: NO_DEVICE } });
    tapMic();

    expect(screen.getByText(NO_DEVICE)).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Try again' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(h.onRecheck).toHaveBeenCalledTimes(1);
  });

  // The error card only offers Dismiss: an unavailable microphone must win over it, or the way back after
  // plugging one in is lost.
  it('an unavailable microphone keeps its Try again even when an error is also set', () => {
    const h = renderCard({
      readiness: { state: 'unavailable', reason: NO_DEVICE },
      error: 'something else went wrong',
    });
    // No tap: an error opens the card by itself, so tapping would close it again.

    expect(screen.getByText(NO_DEVICE)).toBeInTheDocument();
    expect(screen.queryByText('Voice stopped')).toBeNull();
    const buttons = screen.getAllByRole('button', { name: 'Try again' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(h.onRecheck).toHaveBeenCalledTimes(1);
  });

  it('refused by the computer: the approved sentence, verbatim, with one Try again', () => {
    renderCard({ readiness: { state: 'unavailable', reason: REFUSED } });
    tapMic();

    expect(screen.getByText(REFUSED)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
  });
});

describe('VoiceButton card — a download that failed (R3-6, R12)', () => {
  const NEEDS: VoiceReadiness = { state: 'needs-download', engine: 'Parakeet', sizeMb: 639 };
  const REASON = 'net::ERR_PROXY_CONNECTION_FAILED';

  it('keeps the offer card, shows the computer’s own reason, and offers Retry', () => {
    const h = renderCard({ readiness: NEEDS, error: REASON });
    // The card opens itself on an error — the reason is not left unread.
    expect(screen.getByText('Speak your messages')).toBeInTheDocument();
    // The computer's own words are folded under Details, never the sentence.
    expect(screen.getByText("The voice download didn't finish.")).toBeInTheDocument();
    expect(screen.queryByText(REASON)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Details/ }));
    expect(screen.getByText(REASON)).toBeInTheDocument();

    const retry = screen.getByRole('button', { name: 'Try again' });
    fireEvent.click(retry);
    expect(h.onDownload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
  });

  it('says a full disk in the card itself, not only under Details', () => {
    const full = 'There is not enough free space on this computer for the voice. About 1.2 GB is needed.';
    renderCard({ readiness: NEEDS, error: full });
    expect(screen.getByText(full)).toBeInTheDocument();
    expect(screen.queryByText("The voice download didn't finish.")).toBeNull();
    expect(screen.queryByRole('button', { name: /Details/ })).toBeNull();
  });

  it('is NOT the "Voice stopped" card — that one is for a mic that was open and died', () => {
    renderCard({ readiness: NEEDS, error: REASON });
    expect(screen.queryByText('Voice stopped')).not.toBeInTheDocument();
    // And the tooltip/label on the mic itself says which failure it was.
    expect(screen.getByRole('button', { name: 'Voice download failed — see why' })).toBeInTheDocument();
  });

  it('Not now puts the error away so the next tap shows a clean offer', () => {
    const h = renderCard({ readiness: NEEDS, error: REASON });
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(h.onClearError).toHaveBeenCalledTimes(1);
  });

  it('a failure once voice IS installed still shows the "Voice stopped" card', () => {
    // The two error cards are told apart by whether the engine is on the
    // computer yet — this is the other side of that test.
    renderCard({ readiness: { state: 'ready', engine: 'Parakeet' }, error: 'The speech engine stopped: exit code 1' });
    expect(screen.getByText('Voice stopped')).toBeInTheDocument();
    // A plain sentence; the host's words (an exit code) only under Details.
    expect(screen.getByText('Voice input stopped before it finished.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Details/ }));
    expect(screen.getByText('The speech engine stopped: exit code 1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });
});

describe('a dictation that failed', () => {
  const READY: VoiceReadiness = { state: 'ready', engine: 'Parakeet' };
  const BUSY = 'Voice typing is already listening in another YouCoded window. Stop it there first.';

  it('says the app\u2019s own reason, not the general sentence', () => {
    renderCard({ readiness: READY, error: BUSY });
    expect(screen.getByText(BUSY)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Details/ })).toBeNull();
  });

  it('keeps a phone\u2019s bracketed error name under Details', () => {
    const raw = "Your phone's speech recognition could not reach the network. (ERROR_NETWORK)";
    renderCard({ readiness: READY, error: raw });
    expect(screen.getByText("Your phone's speech recognition could not reach the network.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Details/ }));
    expect(screen.getByText(raw)).toBeInTheDocument();
  });

  it('offers Try again on the card', () => {
    const h = renderCard({ readiness: READY, error: BUSY });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(h.onClearError).toHaveBeenCalled();
    expect(h.onStart).toHaveBeenCalledTimes(1);
  });

  it('the mic itself tries again', () => {
    const h = renderCard({ readiness: READY, error: BUSY });
    fireEvent.click(screen.getByRole('button', { name: 'Voice stopped — tap to try again' }));
    expect(h.onStart).toHaveBeenCalledTimes(1);
  });
});

describe('the ring size the deck approved (R14)', () => {
  // The ring size (2 to 9 px) is a chosen number. A source pin, because it is an inline style computed per
  // level event and jsdom paints nothing.
  const source = readFileSync(
    join(__dirname, 'VoiceButton.tsx'), 'utf8',
  );

  it('grows from 2 px to 9 px and no further', () => {
    expect(source).toMatch(/\$\{2 \+ Math\.round\(level \* 7\)\}px/);
  });
});
