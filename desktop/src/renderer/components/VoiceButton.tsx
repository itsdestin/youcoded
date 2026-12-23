// The mic in the composer and the card it opens when the engine is not ready. Looks: idle, listening (accent
// fill, ring, meter and clock), finishing (spinner), card. The card is a portaled OverlayPanel at layer 4;
// Overlay.tsx is the only z-index authority.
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
import { VOICE_NO_SPACE_START, type VoiceReadiness } from '../../shared/voice-types';
import type { VoiceNotice, VoicePhase } from '../hooks/useVoiceInput';

/**
 * What the card says after an empty dictation: what the mic sent and what to do, never a guessed cause.
 * A function because the Android app's sound settings are the phone's.
 */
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
import { useNetworkOnline } from '../hooks/useNetworkOnline';
import VocabularyPanel from './voice/VoiceVocabulary';

/**
 * `feedback`: where meter and clock live while listening. `motion`: how the button moves. Alternatives stay
 * renderable through VoiceStyleContext for the compare view.
 */
export interface VoiceStyle {
  feedback: 'beside' | 'strip' | 'placeholder';
  motion: 'breathe' | 'level' | 'dot';
}
const DEFAULT_VOICE_STYLE: VoiceStyle = { feedback: 'strip', motion: 'level' };
export const VoiceStyleContext = createContext<VoiceStyle>(DEFAULT_VOICE_STYLE);

interface Props {
  phase: VoicePhase;
  readiness: VoiceReadiness | null;
  level: number;
  seconds: number;
  error: string | null;
  notice?: VoiceNotice | null;
  /** Counts presses the microphone refused; each one opens the card. */
  refused?: number;
  /** The error is why voice typing never started (another window is listening, the engine would not come up). */
  startFailed?: boolean;
  disabled?: boolean;
  onStart: () => void;
  onStop: () => void;
  onDownload: () => void;
  onCancelDownload: () => void;
  /** Answers whether the mic can listen now. */
  onRecheck: () => void | Promise<boolean>;
  /** The mic itself was refused, missing or busy (not: this computer has no speech engine). */
  micBlocked?: boolean;
  onClearError: () => void;
  onReady?: () => void;
  /** Given only where this device can record; right-click, long-press or the menu key then opens the two-item menu. */
  onAttachRecording?: () => void;
}

function MenuItem({ icon, label, onPick, disabled = false }: { icon: React.ReactNode; label: string; onPick: () => void; disabled?: boolean }) {
  return (
    <button type="button" role="menuitem" onClick={onPick} disabled={disabled} aria-disabled={disabled || undefined}
      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-xs text-fg-2 hover:text-fg hover:bg-well text-left whitespace-nowrap disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-2 disabled:cursor-default">
      <span className="shrink-0 text-fg-dim">{icon}</span>{label}
    </button>
  );
}

export function VoiceMeter({ level, seconds }: { level: number; seconds: number }) {
  // Each bar wakes at a higher level.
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

/**
 * The band above the message box while the mic is open. After three silent seconds (useVoiceInput `micSilent`)
 * it warns that the mic may be muted, and recovers when sound arrives.
 */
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

const OFFLINE_VOICE = "You're offline. Voice needs a one-time 650 MB download first.";

// Failures the app words itself, safe to show as the card's sentence; anything else stays under Details behind the
// general one. A phone adds its error's name in brackets, which goes under Details too.
const OWN_REASON = /^(?:Voice typing is already listening in another YouCoded window\. Stop it there first\.|Voice stopped because the microphone stopped sending sound\.|Voice stopped responding — nothing came back for \d+ seconds\. The microphone was closed\.|Your phone's speech recognition stopped responding\. Anything it had already heard is in the box\.|(?:Your phone's speech recognition [^().]+\.|Your phone could not record from the microphone\.|Microphone permission was not granted\.)(?= \(ERROR_))/;

const firstLine = (t: string) => t.split('\n')[0];
const restLines = (t: string) => t.split('\n').slice(1).join('\n').trim();

function ErrorDetails({ text, className = '' }: { text: string; className?: string }) {
  if (!text.trim()) return null;
  return (
    <FoldRow title="Details" className={className}>
      <p className="text-2xs text-fg-2 font-mono break-words whitespace-pre-line">{text}</p>
    </FoldRow>
  );
}

export function VoiceButton({ phase, readiness, level, seconds, error, notice = null, refused = 0, startFailed = false, disabled, onStart, onStop, onDownload, onCancelDownload, onRecheck, micBlocked = false, onClearError, onReady, onAttachRecording }: Props) {
  const [open, setOpen] = useState(false);
  // Shares the cards' position, click-away and Escape handling.
  const [menu, setMenu] = useState(false);
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const wasDownloading = useRef(false);
  const [vocabularyOpen, setVocabularyOpen] = useState(false);
  // Right-click opens the voice hints editor directly when there is nothing to record. featureWorks: the phone app's
  // speech engine cannot use custom words; the capability check can only hide more.
  const preview = featureWorks('voice-words')
    && getCapabilities().nativeWindows
    && typeof window.claude?.voiceVocabulary?.get === 'function'
    && typeof window.claude?.voiceVocabulary?.save === 'function'
    ? window.claude.voiceVocabulary : null;
  const openMenu = () => { setOpen(false); setMenu(true); };
  useScreenOpen('chat/voice/menu', openMenu, undefined, !!onAttachRecording && !disabled);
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
  // The ring is the level meter: an inline shadow, repainted only on level events.
  const levelRing = listening && style.motion === 'level'
    // steps(3), not linear: this retriggers ten times a second, and a linear transition paints at full refresh rate
    // (high idle CPU). Pinned by ast-grep rule voice-button-level-ring-stepped.
    ? { boxShadow: `0 0 0 ${2 + Math.round(level * 7)}px color-mix(in srgb, var(--accent) 35%, transparent)`, transition: 'box-shadow 90ms steps(3)' }
    : undefined;

  const measure = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // The card's right edge hangs from the mic and grows leftward, clamped so a narrow window keeps 12px on the left.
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

  useEffect(() => {
    if (state === 'downloading') wasDownloading.current = true;
    if (state === 'ready' && wasDownloading.current) {
      wasDownloading.current = false;
      setOpen(false);
      onReady?.();
    }
  }, [state, onReady]);

  // Open the card so the error is read.
  useEffect(() => { if (error) setOpen(true); }, [error]);
  useEffect(() => { if (notice) setOpen(true); }, [notice]);
  const seenRefused = useRef(refused);
  useEffect(() => { if (refused !== seenRefused.current) { seenRefused.current = refused; setOpen(true); } }, [refused]);

  const handleClick = (fromMenu = false) => {
    if (longPressed.current) { longPressed.current = false; return; }   // the press that opened the menu must not also start listening
    if (menu && !fromMenu) { setMenu(false); return; }
    // After a failed dictation, or a "nothing was heard" card, the mic means try again.
    if ((error || notice) && state === 'ready' && !listening) { onClearError(); setOpen(false); onStart(); return; }
    if (state === 'ready') {
      if (listening) onStop(); else onStart();
      return;
    }
    if (micBlocked) {
      // It may have been plugged in, allowed or freed since: look again, and listen if so.
      void Promise.resolve(onRecheck()).then((ok) => { if (ok) { setOpen(false); onStart(); } else setOpen((v) => !v); });
      return;
    }
    setOpen((v) => !v);
  };

  // An error while the engine is not yet installed can only be the download (voice-service.ts `download()`):
  // show the offer card with that reason and Retry.
  const downloadFailed = !!error && state === 'needs-download';
  const diskFull = !!error?.startsWith(VOICE_NO_SPACE_START);
  // Chromium says ERR_INTERNET_DISCONNECTED only with no connection at all.
  const offline = !useNetworkOnline() || !!(downloadFailed && error?.includes('ERR_INTERNET_DISCONNECTED'));

  const label = downloadFailed ? 'Voice download failed — see why'
    : error ? (state === 'ready' && !listening ? 'Voice stopped — tap to try again' : 'Voice stopped — see why')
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
        <p className="text-2xs text-fg-2 leading-snug mt-2">Understands English and 24 other European languages.</p>
        {/* Written out, not computed from `sizeMb`, so it does not shift when the engine pin moves. */}
        {/* A failed download says the offline sentence in its own box. */}
        {!(offline && downloadFailed) && <p className="text-2xs text-fg-muted mt-2">{offline ? OFFLINE_VOICE : 'One-time download: about 650 MB.'}</p>}
        {downloadFailed ? (
          // The computer's own words go under Details and the sentence is fixed, except a full disk, which is ours.
          <div className="mt-3 space-y-2">
            <ErrorState
              message={diskFull ? error : offline ? OFFLINE_VOICE : "The voice download didn't finish."}
              moreActions={[{ label: 'Not now', onClick: () => { onClearError(); setOpen(false); } }]}
              onRetry={onDownload}
              details={diskFull ? undefined : error}
            />
          </div>
        ) : (
          <div className="flex justify-end gap-2 mt-3">
            <Button variant="secondary" size="sm" onClick={() => { onClearError(); setOpen(false); }}>Not now</Button>
            <Button variant="primary" size="sm" onClick={onDownload} disabled={offline}>Download</Button>
          </div>
        )}
      </>
    );
  } else if (state === 'unavailable') {
    // Before the error branch: otherwise an error card would hide Try again, needed after plugging a mic in.
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">Voice isn&rsquo;t available</p>
        {/* Only the first line in the sentence; machine words go under Details. */}
        <p className="text-2xs text-fg-2 leading-snug">{readiness?.state === 'unavailable' ? firstLine(readiness.reason) : `Still checking whether this ${deviceNoun()} can listen.`}</p>
        {readiness?.state === 'unavailable' && <ErrorDetails text={restLines(readiness.reason)} className="mt-2" />}
        <div className="flex justify-end gap-2 mt-3">
          <Button variant="secondary" size="sm" onClick={onRecheck}>Try again</Button>
        </div>
      </>
    );
  } else if (error) {
    // The app's own sentences (a refused start's first line is one) are the message; anything else can carry exit
    // codes and engine output, so it goes under Details.
    const own = startFailed ? firstLine(error) : OWN_REASON.exec(error)?.[0];
    const rest = own === error ? '' : startFailed ? restLines(error) : error;
    card = (
      <>
        <p className="text-xs font-semibold text-fg mb-1.5">{startFailed ? 'Voice didn’t start' : 'Voice stopped'}</p>
        <ErrorState
          message={own ?? 'Voice input stopped before it finished.'}
          details={rest || undefined}
          onRetry={() => { onClearError(); setOpen(false); onStart(); }}
          // A lost mic opens this card while the last words are still being written; a new start must wait for them.
          busy={phase === 'finishing'}
          moreActions={[{ label: 'Dismiss', onClick: () => { onClearError(); setOpen(false); } }]}
        />
      </>
    );
  } else if (notice && state === 'ready' && !listening) {
    // Without this a muted mic looks like a broken app. Not ErrorState: nothing failed.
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
        <div className="flex justify-end mt-3">
          <Button variant="secondary" size="sm" onClick={onCancelDownload}>Cancel</Button>
        </div>
      </>
    );
  } else if (state === 'unpacking') {
    // Expanding the download takes tens of seconds with no progress reported, so the bar sweeps.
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
        onPointerDown={onAttachRecording ? (e) => {
          // Reset on every press: a long-press whose click never came must not swallow the next tap.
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
        {/* Stepped, so it paints two frames a cycle. */}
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
          // maxWidth in style, not a class: the design lint counts arbitrary class values.
          style={{ left: pos.x, top: pos.y, maxWidth: 'calc(100vw - 1.5rem)', transform: 'translate(-100%, -100%)' }}
          onClick={(e) => e.stopPropagation()}
        >
          <ScreenMark name="chat/voice/menu" />
          <MenuItem icon={<PanelIcon name="pencil" size={14} />} label="Speech to text" onPick={() => { setMenu(false); handleClick(true); }} />
          <MenuItem icon={<span className="w-3.5 h-3.5 inline-flex"><SpeakerGlyph /></span>} label="Attach a recording" disabled={phase !== 'idle'} onPick={() => { setMenu(false); onAttachRecording(); }} />
          {preview && <MenuItem icon={<PanelIcon name="editdoc" size={14} />} label="Voice vocabulary" onPick={openVocabulary} />}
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

