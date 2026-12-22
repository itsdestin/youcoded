// Voice prompting — the mic in the composer, and the small card behind it.
//
// Four looks, one button (deck 2026-09-05, docs/archive/design/2026-09-05-voice-prompting/):
//   idle       a ghost icon like Attach and Skills — tap to talk
//   listening  the button fills with accent and breathes a ring (globals.css
//              `.voice-mic-on`); a four-bar loudness meter and the elapsed time
//              sit to its left so you know it is still hearing you (Q-3: "an
//              obvious glowing state and a Stop are essential")
//   finishing  a spinner for the beat between the mic closing and the last
//              words settling
//   card       when the engine is not ready the tap opens a card ABOVE the mic.
//              Five things that card can say, in the order they are decided:
//                needs-download  the one-time offer — what dictation does, that
//                                the voice never leaves this computer (Q-5),
//                                which languages it understands (V-11) and the
//                                size (V-10). If a download FAILED, this same
//                                card carries the computer's own reason and its
//                                Download button becomes Retry (R3-6).
//                error           "Voice stopped" — a microphone that was open
//                                and died. Never shown for a failed download.
//                downloading     a real progress bar over the bytes.
//                unpacking       "Almost ready…" and a bar that moves without
//                                measuring anything (V-12).
//                unavailable     no microphone, or the computer refused — the
//                                real reason and one Check again.
//
// The card is positioned the way AnchorTip positions its bubble — a portaled
// OverlayPanel at layer 4, measured from the trigger — rather than reusing
// AnchorTip, whose trigger is its own ⓘ glyph. Overlay.tsx stays the only
// z-index authority.
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './ui/Button';
import { ProgressBar } from './ui/ProgressBar';
import { StatusStrip } from './ui/StatusStrip';
import { OverlayPanel } from './overlays/Overlay';
import { useEscClose } from '../hooks/use-esc-close';
import { MicIcon } from './Icons';
import { PanelIcon } from './panel-icon-button';
import { SpeakerGlyph } from './media/MediaFileBox';
import type { VoiceReadiness } from '../../shared/voice-types';
import type { VoiceNotice, VoicePhase } from '../hooks/useVoiceInput';

/** What the card says when a dictation came back empty. Each line states what
 *  the microphone actually sent (useVoiceInput VoiceNotice) and the one thing
 *  the person can do about it — never a guessed cause. */
// WHY a function (2026-11-25): the Android app has voice typing too, and its sound settings are the phone's.
const noticeCopy = (): Record<VoiceNotice, { title: string; body: string }> => ({
  'no-sound': {
    title: 'No sound from your microphone',
    body: `Your microphone sent only silence, so nothing could be heard. Check that it isn't muted, and that the right microphone is chosen in your ${deviceNoun()}'s sound settings.`,
  },
  'too-quiet': {
    title: 'Your microphone was too quiet',
    body: `Some sound arrived, but too quietly to make out words. Try speaking closer, or turn up your microphone's volume in your ${deviceNoun()}'s sound settings.`,
  },
  'no-words': {
    title: 'No words were heard',
    body: 'Try again, speaking clearly and a little closer to the microphone.',
  },
});
import { ErrorState, FoldRow, Tooltip } from './ui';
import { getCapabilities, deviceNoun } from '../platform';
import { featureWorks } from '../feature-gate';
import { ScreenMark, useScreenOpen } from '../shoot-mode';
import VocabularyPanel from './voice/VoiceVocabulary';

/** Round-2 alternatives (review deck 2026-09-05, V-1: "alternatives for the
 *  counter/feedback location and styling, and the animation on the mic icon").
 *  `feedback` is where the meter and clock live while listening; `motion` is
 *  how the button itself moves. The defaults are what ships; the compare view
 *  provides the others through VoiceStyleContext so all three sit side by side
 *  against the same fake. When Destin picks, the default changes and the
 *  losers stay renderable (the registry keeps every round). */
export interface VoiceStyle {
  feedback: 'beside' | 'strip' | 'placeholder';
  motion: 'breathe' | 'level' | 'dot';
}
// Round 2 picks (2026-09-05): V-4 strip, V-5 level ("make the max size a tad smaller tho").
export const DEFAULT_VOICE_STYLE: VoiceStyle = { feedback: 'strip', motion: 'level' };
export const VoiceStyleContext = createContext<VoiceStyle>(DEFAULT_VOICE_STYLE);

interface Props {
  phase: VoicePhase;
  readiness: VoiceReadiness | null;
  level: number;
  seconds: number;
  error: string | null;
  /** Why the last dictation came back empty, if it did. */
  notice?: VoiceNotice | null;
  disabled?: boolean;
  onStart: () => void;
  onStop: () => void;
  onDownload: () => void;
  onRecheck: () => void;
  onClearError: () => void;
  /** Fired once when a download completes — the input bar toasts "Voice is ready". */
  onReady?: () => void;
  /** Recordings (card 267 task 10). Given only where this device can record (a computer, the Android app; never a paired phone or a remote browser):
   *  right-click, long-press or the menu key then open the approved two-item menu, Speech to text / Attach a recording. */
  onAttachRecording?: () => void;
}

/** Four bars whose height follows the microphone level, plus m:ss elapsed. */
function MenuItem({ icon, label, onPick, disabled = false }: { icon: React.ReactNode; label: string; onPick: () => void; disabled?: boolean }) {
  return (
    <button type="button" role="menuitem" onClick={onPick} disabled={disabled} aria-disabled={disabled || undefined}
      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-xs text-fg-2 hover:text-fg hover:bg-well text-left whitespace-nowrap disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-2 disabled:cursor-default">
      <span className="shrink-0 text-fg-dim">{icon}</span>{label}
    </button>
  );
}

export function VoiceMeter({ level, seconds }: { level: number; seconds: number }) {
  // Each bar wakes up at a higher level so quiet speech still moves the first
  // one and only a loud moment lights all four.
  const heights = [0.15, 0.35, 0.6, 0.85].map((gate) => {
    const t = Math.max(0, Math.min(1, (level - gate * 0.6) / 0.5));
    return 4 + Math.round(t * 10);
  });
  const mm = Math.floor(seconds / 60);
  const ss = String(seconds % 60).padStart(2, '0');
  return (
    <span className="flex items-center gap-1.5 text-2xs text-fg-muted tabular-nums select-none" aria-live="off">
      <span className="flex items-end gap-0.5 h-3.5" aria-hidden="true">
        {heights.map((h, i) => (
          <span key={i} className="voice-bar w-0.5 rounded-full bg-accent" style={{ height: `${h}px` }} />
        ))}
      </span>
      <span>{mm}:{ss}</span>
    </span>
  );
}

/** The band above the message box while the mic is open: "Listening", the meter, Stop.
 *
 *  WHY the amber state (Destin, 2026-11-03): a muted microphone still opens, and this
 *  band said a green "Listening" over a mic that could hear nothing. After three
 *  seconds of pure silence (useVoiceInput `micSilent`) it says so while he can still
 *  fix it, and goes back to green the moment any sound arrives.
 *  One line, no second line of advice (review N-1: "just a single line with 'No
 *  sound detected - device may be muted' is fine") — the card after Stop carries
 *  the fuller advice. */
export function VoiceListeningStrip({ level, seconds, micSilent, onStop, label = 'Listening', extraAction }: { level: number; seconds: number; micSilent: boolean; onStop: () => void; label?: string; extraAction?: React.ReactNode }) {
  return (
    <StatusStrip
      tone={micSilent ? 'warn' : 'ok'}
      action={extraAction ? <span className="inline-flex items-center gap-1">{extraAction}<Button variant="secondary" size="sm" onClick={onStop}>Stop</Button></span> : <Button variant="secondary" size="sm" onClick={onStop}>Stop</Button>}
    >
      <span className="inline-flex items-center gap-3">
        {micSilent ? 'No sound detected — device may be muted' : label} <VoiceMeter level={level} seconds={seconds} />
      </span>
    </StatusStrip>
  );
}

function Spinner() {
  return (
    <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="9" className="opacity-25" />
      <path d="M21 12a9 9 0 0 0-9-9" strokeLinecap="round" />
    </svg>
  );
}

const firstLine = (t: string) => t.split('\n')[0];
const restLines = (t: string) => t.split('\n').slice(1).join('\n').trim();

/** The computer's own words, folded (the voice vocabulary popup's and Contribute's shape). */
function ErrorDetails({ text, className = '' }: { text: string; className?: string }) {
  if (!text.trim()) return null;
  return (
    <FoldRow title="Details" className={className}>
      <p className="text-2xs text-fg-2 font-mono break-words whitespace-pre-line">{text}</p>
    </FoldRow>
  );
}

export function VoiceButton({ phase, readiness, level, seconds, error, notice = null, disabled, onStart, onStop, onDownload, onRecheck, onClearError, onReady, onAttachRecording }: Props) {
  const [open, setOpen] = useState(false);
  // The mic's menu (task 10). It hangs from the mic like the cards do, so it shares their position, click-away and Escape handling.
  const [menu, setMenu] = useState(false);
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const wasDownloading = useRef(false);
  const [vocabularyOpen, setVocabularyOpen] = useState(false);
  // WHY: a one-action menu added a click and an unwanted floating pill. Right-click
  // opens the approved editor directly, without calling the recording handler.
  // The capability/API guards keep desktop hints off phones and older hosts.
  // WHY featureWorks (R-5 / V-2, Destin 2026-11-18): the editor used to hide itself on the phone only because
  // `nativeWindows` happened to be false there. The device table now says so outright: the phone app's own speech engine
  // cannot use custom words yet (row 'voice-words', not-yet), and a browser has no voice at all. The old capability
  // check stays beside it so this can only ever show LESS than before, never more.
  const preview = featureWorks('voice-words')
    && getCapabilities().nativeWindows
    && typeof window.claude?.voiceVocabulary?.get === 'function'
    && typeof window.claude?.voiceVocabulary?.save === 'function'
    ? window.claude.voiceVocabulary : null;
  const openMenu = () => { setOpen(false); setMenu(true); };
  useScreenOpen('chat/voice/menu', openMenu, undefined, !!onAttachRecording && !disabled);
  // The photo: a recording in progress (the fake microphone of the workbench), reached the way a person reaches it.
  useScreenOpen('chat/voice/recording', () => onAttachRecording?.(), undefined, !!onAttachRecording && !disabled);
  const openVocabulary = () => {
    if (!preview) return;
    setOpen(false);
    setMenu(false);
    setVocabularyOpen(true);
  };
  useScreenOpen('chat/voice/vocabulary', openVocabulary, undefined, !!preview && !disabled);

  const listening = phase === 'listening';
  const state = readiness?.state ?? 'unavailable';
  const style = useContext(VoiceStyleContext);
  // Motion B (picked): the ring IS the meter — an inline shadow sized by the level,
  // no keyframes at all, so it only repaints when a level event arrives. 2 to 9 px:
  // round 2 showed 2 to 12 and Destin asked for the biggest a tad smaller.
  const levelRing = listening && style.motion === 'level'
    // steps(3), not linear (whole-branch review F3): this transition retriggers on
    // every level event — ten a second, for as long as the mic is open — so a
    // linear one presents a frame at the display's full refresh rate throughout.
    // That is the exact shape the 2026-07-30 idle-CPU investigation measured at
    // ~30% of a core at 180 Hz, and its conclusion was that the only lever that
    // works is presenting fewer frames. Pinned by ast-grep rule voice-button-level-ring-stepped.
    ? { boxShadow: `0 0 0 ${2 + Math.round(level * 7)}px color-mix(in srgb, var(--accent) 35%, transparent)`, transition: 'box-shadow 90ms steps(3)' }
    : undefined;

  const measure = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // The mic lives at the composer's right edge, so a card centred on it would
    // run off the window. Hang the card's RIGHT edge from the mic's right edge
    // instead (translate(-100%, -100%) below): it grows leftward, over the box.
    // WHY the clamp: in a window barely wider than the card (the buddy chat, a phone), growing
    // leftward from the mic ran its left edge off the window and cut off the start of every line
    // (Destin's screenshot, 2026-10-30). Keep 12px clear of the left edge, the same margin its
    // max-width leaves; the card is already mounted when this runs, so its width is real.
    const w = panelRef.current?.offsetWidth ?? 0;
    setPos({ x: Math.max(r.right, w + 12), y: r.top - 8 });
  }, []);

  useEffect(() => {
    if (!open && !menu) return;
    measure();
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [open, menu, measure]);

  useEscClose(open || menu, () => { setOpen(false); setMenu(false); });
  useEffect(() => {
    if (!open && !menu) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false); setMenu(false);
    };
    window.addEventListener('mousedown', onDown, true);
    return () => window.removeEventListener('mousedown', onDown, true);
  }, [open, menu]);

  // The download finished: close the card and let the input bar say so.
  useEffect(() => {
    if (state === 'downloading') wasDownloading.current = true;
    if (state === 'ready' && wasDownloading.current) {
      wasDownloading.current = false;
      setOpen(false);
      onReady?.();
    }
  }, [state, onReady]);

  // An error while listening opens the card so the message is read, not lost.
  useEffect(() => { if (error) setOpen(true); }, [error]);
  // Same for an empty result: the card opening IS the answer to "where did my words go".
  useEffect(() => { if (notice) setOpen(true); }, [notice]);

  const handleClick = (fromMenu = false) => {
    if (longPressed.current) { longPressed.current = false; return; }   // the press that opened the menu must not also start listening
    if (menu && !fromMenu) { setMenu(false); return; }
    if (error) { setOpen((v) => !v); return; }
    // With a "nothing was heard" card up, the mic means "try again" — the notice
    // goes and listening starts, rather than making him dismiss it first.
    if (notice && state === 'ready' && !listening) { onClearError(); setOpen(false); onStart(); return; }
    if (state === 'ready') {
      if (listening) onStop(); else onStart();
      return;
    }
    setOpen((v) => !v);
  };

  // A failure reported while the engine is still not on this computer can only
  // have come from the DOWNLOAD — the microphone was never open, so the "Voice
  // stopped" card (which is about a mic that was working and then died) would be
  // a lie. The service hands the card back to its offer state and puts the real
  // reason on the rejection (voice-service.ts `download()`), so this branch is
  // the offer card it interrupted, plus that reason, plus a Retry.
  const downloadFailed = !!error && state === 'needs-download';

  const label = downloadFailed ? 'Voice download failed — see why'
    : error ? 'Voice stopped — see why'
    : notice && !listening ? 'Nothing was heard — tap to try again'
    : listening ? 'Stop listening'
    : phase === 'finishing' ? 'Finishing…'
    : state === 'ready' ? 'Speak your message'
    : state === 'downloading' ? 'Voice is downloading'
    : state === 'unpacking' ? 'Voice is almost ready'
    : state === 'needs-download' ? 'Speak your message (one-time download)'
    : "Voice isn't available";

  let card: React.ReactNode = null;
  if (state === 'needs-download' && readiness?.state === 'needs-download') {
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">Speak your messages</p>
        <p className="text-2xs text-fg-2 leading-snug">
          Tap the mic, talk, and your words appear here with punctuation, ready to fix or send.
          Your voice is turned into text on this {deviceNoun()} and never leaves it.
        </p>
        {/* The limit, said BEFORE half a gigabyte is fetched rather than after
            (reopen deck V-11): someone who speaks a language it cannot hear
            deserves to find out first. */}
        <p className="text-2xs text-fg-2 leading-snug mt-2">Understands English and 24 other European languages.</p>
        {/* Written out, not computed from `sizeMb`, so the sentence a person
            reads never shifts by a few MB when the engine pin moves. It was
            "about 500 MB" (reopen deck V-10), which was the compressed archive
            plus its runtime; the model now arrives as its four plain files
            instead, because unpacking the archive needed a program the app does
            not ship and could not be tested on Windows or macOS from here. That
            costs 175 MB more and removes the wait to unpack it. */}
        <p className="text-2xs text-fg-muted mt-2">One-time download: about 650 MB.</p>
        {downloadFailed ? (
          // The computer's OWN words, never a guess about the network —
          // docs/error-message-standards.md.
          // WHY ErrorState (error-notices-1, 2026-10-12): a failed download is the notice
          // box in the buttons' place, with Not now and Retry inside it at the right
          // (guide "Status and notices": a failed action replaces the buttons it came
          // from). It was a grey line above the same two loose buttons.
          // WHY a fixed sentence with the computer's words under Details (final review, item 9;
          // guide "Status and notices": machine words only under a Details fold).
          <div className="mt-3 space-y-2">
            <ErrorState
              message="The voice download didn't finish."
              moreActions={[{ label: 'Not now', onClick: () => { onClearError(); setOpen(false); } }]}
              onRetry={onDownload}
              details={error} // popup-cards-8#Q-1: Details sits inside the error box, everywhere
            />
          </div>
        ) : (
          // WHY secondary, not ghost (decisions "Secondary buttons", ui-element-review-final#F-2):
          // the less-important action beside a main one is outlined, never bare text — the same
          // outlined "Not now" this popover's own failed-download ErrorState already shows above.
          <div className="flex justify-end gap-2 mt-3">
            <Button variant="secondary" size="sm" onClick={() => { onClearError(); setOpen(false); }}>Not now</Button>
            <Button variant="primary" size="sm" onClick={onDownload}>Download</Button>
          </div>
        )}
      </>
    );
  } else if (state === 'unavailable') {
    // BEFORE the error branch. WHY: when the microphone is unavailable AND something
    // also errored (tapping Check again on a machine with no mic while the host itself
    // fails), the error card's lone OK button replaced the Check again the user needs —
    // the one affordance that lets them come back after plugging a mic in. Unavailable
    // is the more useful of the two truths. Found reviewing T9, 2026-09-05.
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">Voice isn&rsquo;t available</p>
        {/* WHY the reason's first line only, the rest under Details: an unknown failure appends
            the browser's own words on a second line (useVoiceInput captureFailureReadiness) —
            machine words never in the sentence (guide "Status and notices"). */}
        <p className="text-2xs text-fg-2 leading-snug">{readiness?.state === 'unavailable' ? firstLine(readiness.reason) : `Still checking whether this ${deviceNoun()} can listen.`}</p>
        {readiness?.state === 'unavailable' && <ErrorDetails text={restLines(readiness.reason)} className="mt-2" />}
        <div className="flex justify-end gap-2 mt-3">
          {/* WHY secondary (decisions "Secondary buttons"; guide Buttons — nothing bare-text reads
              as a button): a lone action here was ghost, i.e. bare words. Outlined, like Not now.
              WHY "Try again" (final review F41; guide "Every retry button reads exactly 'Try
              again'"): it asks the computer again — a retry; it read "Check again". */}
          <Button variant="secondary" size="sm" onClick={onRecheck}>Try again</Button>
        </div>
      </>
    );
  } else if (error) {
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">Voice stopped</p>
        {/* WHY a fixed sentence with the host's words under Details (final review, item 9): the
            message can carry an exit code and the engine's last line of output. */}
        <p className="text-2xs text-fg-2 leading-snug">Voice input stopped before it finished.</p>
        <ErrorDetails text={error} className="mt-2" />
        <div className="flex justify-end gap-2 mt-3">
          {/* WHY secondary: same rule as Check again above — never a bare-text button.
              WHY "Dismiss", not "OK" (final review F52; guide "A button names what it does",
              close-session-6#CS6-4): it clears the notice and closes the card — the guide's word
              for that is Dismiss; "OK" could read as agreeing to something. */}
          <Button variant="secondary" size="sm" onClick={() => { onClearError(); setOpen(false); }}>Dismiss</Button>
        </div>
      </>
    );
  } else if (notice && state === 'ready' && !listening) {
    // WHY (Destin, 2026-11-03): an empty dictation used to end with the spinner
    // stopping and nothing else — a muted mic looked exactly like a broken app.
    // Not ErrorState: nothing failed; the mic worked and heard what it heard.
    const copy = noticeCopy()[notice];
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">{copy.title}</p>
        <p className="text-2xs text-fg-2 leading-snug">{copy.body}</p>
        <div className="flex justify-end gap-2 mt-3">
          <Button variant="secondary" size="sm" onClick={() => { onClearError(); setOpen(false); }}>Dismiss</Button>
          <Button variant="primary" size="sm" onClick={() => { onClearError(); setOpen(false); onStart(); }}>Try again</Button>
        </div>
      </>
    );
  } else if (state === 'downloading' && readiness?.state === 'downloading') {
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">Getting voice ready</p>
        <ProgressBar percent={readiness.percent} showLabel aria-label="Voice download" />
        <p className="text-2xs text-fg-muted mt-2">About 650 MB, once. You can keep typing; the mic wakes up when it is done.</p>
      </>
    );
  } else if (state === 'unpacking') {
    // The download has landed and is being expanded — tens of seconds on a slow
    // machine. Without this branch the card would VANISH for that whole minute
    // and the app would look finished, or stuck. There is no percentage worth
    // showing here (nothing reports one), so the bar moves without measuring
    // anything — the same sweeping track the model loader uses for its own
    // unmeasured wait, which Reduced Effects already knows how to still.
    // "Almost ready…" is the wording Destin picked over "Unpacking…" (reopen V-12).
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">Almost ready&hellip;</p>
        <div className="model-load-track h-1.5 rounded-full bg-inset" role="progressbar" aria-label="Getting voice ready" />
        <p className="text-2xs text-fg-muted mt-2">You can keep typing; the mic wakes up when it is done.</p>
      </>
    );
  }

  return (
    <div className="relative shrink-0 flex items-center gap-2">
      {listening && style.feedback === 'beside' && <VoiceMeter level={level} seconds={seconds} />}
      <Tooltip text={label}>
      <Button
        ref={triggerRef}
        type="button"
        variant={listening ? 'primary' : 'ghost'}
        size="icon"
        aria-label={label}
        aria-pressed={listening}
        aria-expanded={open || undefined}
        disabled={disabled || phase === 'finishing'}
        onClick={() => handleClick()}
        onContextMenu={(event) => {
          // With recording available the menu opens instead (it carries the voice hints editor as its last item); otherwise right-click is unchanged.
          if (!preview && !onAttachRecording) return;
          event.preventDefault();
          event.stopPropagation();
          if (onAttachRecording) openMenu(); else openVocabulary();
        }}
        onKeyDown={(event) => {
          if ((preview || onAttachRecording) && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
            event.preventDefault();
            event.stopPropagation();
            if (onAttachRecording) openMenu(); else openVocabulary();
          }
        }}
        // Long-press (a finger on a phone): half a second opens the menu; a shorter press is the ordinary tap.
        onPointerDown={onAttachRecording ? (e) => {
          // WHY reset first, for every kind of press (review 2026-12-13): a long-press whose click never came (menu closed another way) must not swallow the next tap.
          longPressed.current = false;
          if (e.pointerType === 'mouse') return;
          pressTimer.current = window.setTimeout(() => { pressTimer.current = null; longPressed.current = true; openMenu(); }, 500);
        } : undefined}
        onPointerUp={onAttachRecording ? () => { if (pressTimer.current !== null) { window.clearTimeout(pressTimer.current); pressTimer.current = null; } } : undefined}
        onPointerLeave={onAttachRecording ? () => { if (pressTimer.current !== null) { window.clearTimeout(pressTimer.current); pressTimer.current = null; } } : undefined}
        className={`relative rounded-full ${listening && style.motion === 'breathe' ? 'voice-mic-on' : ''}`}
        style={levelRing}
      >
        {phase === 'finishing' ? <Spinner /> : <MicIcon className="w-4 h-4" />}
        {/* Motion C: a recorder's blinking dot on the button's corner. Red is the
            one colour every recorder has taught people; stepped so it presents
            two frames a cycle, not 180. */}
        {listening && style.motion === 'dot' && (
          <span aria-hidden="true" className="voice-rec-dot absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-red-500 ring-2 ring-canvas" />
        )}
      </Button>
      </Tooltip>
      {menu && onAttachRecording && createPortal(
        <OverlayPanel
          ref={panelRef}
          layer={4}
          role="menu"
          aria-label="Microphone"
          className="fixed py-1 text-left w-max min-w-44"
          // WHY maxWidth in style, not a max-w-[..] class: the design lint counts arbitrary class values (ratchet) and this is the same width.
          style={{ left: pos.x, top: pos.y, maxWidth: 'calc(100vw - 1.5rem)', transform: 'translate(-100%, -100%)' }}
          onClick={(e) => e.stopPropagation()}
        >
          <ScreenMark name="chat/voice/menu" />
          {/* MOCKUP wording, set by Destin on the deck: "Speech to text" and "Attach a recording" (the picture said "Type what I say" / "Send my recording"). */}
          <MenuItem icon={<PanelIcon name="pencil" size={14} />} label="Speech to text" onPick={() => { setMenu(false); handleClick(true); }} />
          <MenuItem icon={<span className="w-3.5 h-3.5 inline-flex"><SpeakerGlyph /></span>} label="Attach a recording" disabled={phase !== 'idle'} onPick={() => { setMenu(false); onAttachRecording(); }} />
          {/* MOCKUP wording: "Voice hints". Right-click used to open this editor directly; it is kept as the menu's last item. */}
          {preview && <MenuItem icon={<PanelIcon name="editdoc" size={14} />} label="Voice hints" onPick={openVocabulary} />}
        </OverlayPanel>,
        document.body,
      )}
      {preview && vocabularyOpen && <VocabularyPanel bridge={preview} onClose={() => setVocabularyOpen(false)} />}
      {open && card &&
        createPortal(
          <OverlayPanel
            ref={panelRef}
            layer={4}
            role="dialog"
            aria-label="Voice"
            className="fixed p-3 text-left w-72 max-w-[calc(100vw-1.5rem)]"
            style={{ left: pos.x, top: pos.y, transform: 'translate(-100%, -100%)' }}
            onClick={(e) => e.stopPropagation()}
          >
            {card}
          </OverlayPanel>,
          document.body,
        )}
    </div>
  );
}

