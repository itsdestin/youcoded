import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useImperativeHandle, forwardRef, useContext } from 'react';
import { announceFailed } from '../utils/announce';
import { NARROW_VIEWPORT_QUERY } from '../hooks/use-narrow-viewport';
import { useChatDispatch } from '../state/chat-context';
import QuickChips, { QuickChip } from './QuickChips';
import { useToastClearance } from '../hooks/useToastClearance';
import { useChipChoice } from './ChipChoiceStrip';
import { createQueueDraft } from '../state/queue-draft';
import { readQueueTransferDraft, saveQueueTransferDraft, updateQueueTransferDraft } from '../state/queue-transfer-storage';
import { pendingQueueSend } from '../state/pending-queue-send';
import { getWatchState, isWatchedChat, watchedNoticeText } from '../state/watch-state';
import TerminalToolbar, { consumeCtrlLetter } from './TerminalToolbar';
import { Button } from './ui';
import { AttachmentChip } from './AttachmentChip';
import { MeshCopyStripGate, MeshWatchStripGate } from './mesh/mesh-gate';
// Round 2 (Destin): reference tokens ride INSIDE the draft as invisible
// markers, with a real pill drawn over each by the mirror layer below — see
// compose-ref.ts's own header comment for the full WHY. Ported from the
// "inline & conversational" mockup (session/comments-mock-c).
import { makeDraftToken, splitDraftTokens, draftTokenRanges, expandDraftTokens, draftRef, dispatchRefHover, jumpToRef, type ComposeRef } from './context-menu/compose-ref';
import { useOpenFilepath } from '../hooks/useOpenFilepath';
import { installChatRefHighlight } from './context-menu/chat-ref-highlight';
import { AttachIcon, CompassIcon } from './Icons';
import { VoiceButton, VoiceListeningStrip, VoiceMeter, VoiceStyleContext } from './VoiceButton';
import { LocalModelDownloadStrip } from './LocalModelDownloadStrip';
import { NativeStartupNotice } from './NativeStartupNotice';
import { ChatNoticeStrip } from './ChatNoticeStrip';
import { chatNoticeUserActed, clearChatNotice } from '../state/chat-notice-store';
import { ConnectionStrip, type ConnectionStripProps } from './ConnectionStrip';
import { useRemeasureOnFontOrWidth } from '../hooks/use-remeasure-on-font-or-width';
import { useNativeStartup } from '../hooks/use-native-startup';
import { getNativeStartup } from '../state/native-startup-store';
import { nativeStartupBlocked } from '../../shared/native-startup';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { usePopupOpen } from '../hooks/use-esc-close';
import BrailleBurst from './BrailleBurst';
import FlowingKeywordsText from './FlowingKeywords';
import StopButton from './StopButton';
import { isTypingTarget } from '../utils/is-typing-target';
// Central slash-command router. All /-prefixed messages flow through here
// so interception is consistent between typed input and drawer selection.
import { dispatchSlashCommand, type ViewMode } from '../state/slash-command-dispatcher';
import { runNativeSlashAction, routeSlashResult } from '../state/native-slash-actions';
import type { UsageSnapshot } from '../state/chat-types';
import { sendBlock, pendingInteractionRefusalCopy, waitForMessageBox } from '../state/pty-input-gate';
import { buildOutgoingMessage } from './outgoing-message';
import { sendToClaudeCode, sendToNative, putWordsBack, retainFailedOutgoing, canDrawSendNow, RESTORE_UNSENT_EVENT, LATE_DELIVERED_EVENT } from '../state/submit-outgoing';
import { sendClaudeCommand } from '../state/claude-control';
import { noteSendRefused } from '../state/send-refusal-log';
import { clearRecoveryDraft } from '../state/draft-recovery';
import { registerComposer, mergeWords, draftKeyOf } from '../state/chat-draft';
import { raiseNotice } from '../state/raise-notice';
import { MESSAGE_NOT_SENT_BACK_IN_BOX } from '../utils/notice-words';
import { readComposerDraft, writeComposerDraft, tokenizeComposeRefs } from './composer-draft-recovery';
import { optimisticScreen, connected } from '../state/pending-action';
import { reportSendFailure } from '../state/native-send-copy';
import { raiseCommandNotHere } from '../state/raise-notice';
import type { ClaudeAlias } from '../../shared/model-ids';
import { takeCaretAtStart } from './pages/page-prompt-caret';
import { useStreamingGate, useTurnIsWorking } from '../hooks/useStreamingGate';
import { isAndroid } from '../platform';
import { isImageOnlyClipboard } from './composer-clipboard';
import { takeFirstMessage, useFirstMessagePending, type HeldMessage } from '../state/past-chat-reader';
import { newSendId } from '../state/send-ids';

// WHY: the composer auto-focus listener must leave controls and composite widgets
// with their own keyboard behavior focused so they can handle Enter and arrows.
const isInteractiveTarget = (el: Element | null | undefined): boolean => {
  const target = el as HTMLElement | null;
  if (!target) return false;
  return !!target.closest(
    'button, a[href], input, textarea, select, summary, [role="application"], [role="button"], [role="link"], [role="menu"], [role="menuitem"], [role="listbox"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"]',
  );
};

export interface InputBarHandle {
  queueDraftSnapshot: () => import('../state/queued-edit-actions').QueueDraftSnapshot;
  fillQueuedDraftIfCurrent: (before: import('../state/queued-edit-actions').QueueDraftSnapshot, text: string, files: string[]) => boolean;
  clear: () => void;
  // Queue edits check the live draft before taking ownership; initialInput is one-shot.
  /** True when the composer currently holds a non-empty (trimmed) draft. */
  hasDraft: () => boolean;
  /** Take focus after the user switched session — only when that is safe (see the method). */
  focusAfterSwitch: () => void;
  /** Read the unsent draft before a pending tab is rebound to an admitted writer. */
  readDraft: (sessionId?: string) => string;
  readDraftPayload: (sessionId?: string) => { text: string; attachments: string[] };
  /** True while a chip of this tab's draft is still uploading or failed: such a chip is not carried by readDraftPayload, so a caller that would close the tab must wait (project-copy switch). */
  hasUnsettledAttachments: (sessionId?: string) => boolean;
  /** Carry text and attachments to an admitted session without submitting either. */
  transferDraft: (fromId: string, toId: string) => void;
  /** Replace and focus; caller must check hasDraft() first. `files` (sent-form text then) come back as chips. */
  fillDraft: (text: string, files?: string[]) => void;
}

interface Props {
  sessionId: string;
  disabled?: boolean;
  /** Keep the draft editable while refusing every submit path during a freshness check. */
  sendBlocked?: boolean;
  minimal?: boolean;
  compact?: boolean;                // NEW: hides QuickChips for buddy chat
  /** One more tool beside Attach (the buddy's screenshot button, buddy rebuild 2026-10-25). */
  extraTool?: React.ReactNode;
  view?: ViewMode;                  // Current view mode — forwarded to dispatcher (e.g. /config behaves differently in terminal view)
  onOpenDrawer?: (searchMode: boolean) => void;
  onCloseDrawer?: () => void;
  onDrawerSearch?: (query: string) => void;
  onResumeCommand?: () => void;
  // /cost and /usage — App provides the snapshot factory since stats live in statusData.
  getUsageSnapshot?: (sessionId: string) => UsageSnapshot | null;
  // /config (chat view) — App opens the PreferencesPopup
  onOpenPreferences?: () => void;
  // Toast channel for dispatcher warnings ("Attachments were left out of /clear.", etc.)
  onToast?: (message: string) => void;
  // Pending-prompt send was refused. App surfaces a "Send anyway" affordance
  // wired to `retry`, which presses ESC (to neutralize any genuinely-live Ink
  // menu) then re-sends bypassing the gate. See sendMessage's gate branch.
  // `block` says what refused it, for the refusal sentence.
  onSendBlocked?: (retry: () => void, block: NonNullable<ReturnType<typeof sendBlock>>) => void;
  /** A past chat's tab on the phone (state/past-chat-reader.ts): Send draws the bubble here at once and hands the
   *  message to App, which restarts the chat behind it, instead of sending to a session that is not running. */
  onSendInstead?: (message: HeldMessage) => void;
  // /copy needs to read assistant turns from session state to extract blocks
  getSessionState?: (sessionId: string) => import('../state/chat-types').SessionChatState | undefined;
  // Bare /model, /fast, /effort open the unified ModelPickerPopup
  onOpenModelPicker?: () => void;
  // Typed `/model <alias>` — App.tsx runs the guarded PTY send + optimistic
  // pill update. See slash-command-dispatcher.ts's DispatcherCallbacks doc.
  onModelSwitchCommand?: (alias: ClaudeAlias) => 'sent' | 'blocked' | 'ineligible';
  /** Optional text to prefill when this session is first selected.
   *  Consumed exactly once per session ID via a consumed-set ref — safe to
   *  receive as a prop without triggering repeated fills on re-renders. */
  initialInput?: string;
  /** File paths handed to a newly admitted detached window, never autosent. */
  initialAttachments?: string[];
  /** Runtime backend of the active session. Native sessions have no PTY, so the
   *  send path routes through native:send instead of the PTY paste machinery. */
  provider?: 'claude' | 'native';
  /** A phone's connection state, drawn as a band above the box (ConnectionStrip). Never set on the computer's own window. */
  connection?: Omit<ConnectionStripProps, 'sessionId'>;
}

// isImage no longer drives the chip (AttachmentChip derives the preview kind
// from the path itself) — it stays because the slash-command dispatcher's
// `files` type still carries it.
interface Attachment {
  path: string;
  name: string;
  isImage: boolean;
  /** Destin, watching deck W-13, 2026-12-07: full parity. For a chat this window only watches, `path` is the path ON THE DEVICE RUNNING IT once the upload is done; until then (`upload` set) it is this device's own file, in `local`. */
  local?: string;
  upload?: { state: 'uploading' } | { state: 'failed'; message: string };
}

/** The paths a draft may keep: a chip still uploading (or failed) is NOT a path anyone can send, so it is never saved or carried to another window. */
const settled = (list: readonly Attachment[]): string[] => list.filter((a) => !a.upload).map((a) => a.path);

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];

function isImagePath(p: string): boolean {
  const lower = p.toLowerCase();
  return IMAGE_EXTS.some((ext) => lower.endsWith(ext));
}

/** A tab's draft as last saved by its message box (every change is saved under the tab's id), or null when there is none. */
function savedDraftOf(id: string): { text: string; attachments: Attachment[] } | null {
  const saved = readComposerDraft(`composer:${id}`);
  return saved ? { text: saved.text, attachments: (saved.attachments ?? []).map((path) => ({ path, name: fileNameFromPath(path), isImage: isImagePath(path) })) } : null;
}
function fileNameFromPath(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop() || p;
}

const InputBar = forwardRef<InputBarHandle, Props>(function InputBar({ sessionId, extraTool, disabled, sendBlocked: externalSendBlocked, minimal, compact, view, onOpenDrawer, onCloseDrawer, onDrawerSearch, onResumeCommand, getUsageSnapshot, onOpenPreferences, onToast, onSendBlocked, onSendInstead, getSessionState, onOpenModelPicker, onModelSwitchCommand, initialInput, initialAttachments, provider, connection }, ref) {
  const startup = useNativeStartup(provider === 'native' ? sessionId : null);
  const sendBlocked = externalSendBlocked || nativeStartupBlocked(startup);
  const draftAuthority = useRef(createQueueDraft(sessionId));
  draftAuthority.current.session(sessionId);
  // WHY: crash recovery and queue checkout share the same synchronous draft authority;
  // restored text/files must block a late edit response just like newly typed input.
  // WHY the draft KEY, not the tab id (state/chat-draft.ts): a chat's tabs share one draft, so the words are stored and read under the key.
  const draftKey = draftKeyOf(sessionId);
  const [text, setTextState] = useState(() => readComposerDraft(`composer:${draftKey}`)?.text ?? '');
  const [attachments, setAttachmentsState] = useState<Attachment[]>(() =>
    (readComposerDraft(`composer:${draftKey}`)?.attachments ?? []).map((path) =>
      ({ path, name: fileNameFromPath(path), isImage: isImagePath(path) })));
  const textValue = useRef(text); const filesValue = useRef<Attachment[]>(attachments);
  const initialDraftAuthority = useRef(false);
  if (!initialDraftAuthority.current) {
    draftAuthority.current.text(text); draftAuthority.current.files(settled(attachments));
    initialDraftAuthority.current = true;
  }
  const draftStorageSession=useRef<string|null>(null);
  const setText = useCallback((update: React.SetStateAction<string>) => {
    const value = typeof update === 'function' ? update(textValue.current) : update;
    if(draftStorageSession.current===draftAuthority.current.snapshot().sessionId)updateQueueTransferDraft(draftStorageSession.current,value,settled(filesValue.current));
    textValue.current = value; draftAuthority.current.text(value); setTextState(value);
  },[]);
  const setAttachments = useCallback((update: React.SetStateAction<Attachment[]>) => {
    const value = typeof update === 'function' ? update(filesValue.current) : update;
    if(draftStorageSession.current===draftAuthority.current.snapshot().sessionId)updateQueueTransferDraft(draftStorageSession.current,textValue.current,settled(value));
    filesValue.current = value; draftAuthority.current.files(settled(value)); setAttachmentsState(value);
  },[]);
  const attachmentsRef = useRef(attachments); // Stable listeners read the current files.
  attachmentsRef.current = attachments;

  // Voice prompting (deck 2026-09-05). The draft stays the one source of truth:
  // `text` holds what was typed plus the words the engine has SETTLED on;
  // `voiceTail` is the engine's newest few words, still liable to change, drawn
  // grey in the mirror layer and appended to the textarea value so both layers
  // measure the same height (Q-2: "the newest few in grey until they settle").
  // `voiceBaseRef` is the draft as it stood when the mic opened — every partial
  // replaces everything after it, so a rewritten word never leaves a stale copy.
  const [voiceTail, setVoiceTail] = useState('');
  const voiceBaseRef = useRef('');
  const textRef = useRef('');
  const voice = useVoiceInput({
    onPartial: (committed, tail) => {
      setText(voiceBaseRef.current + committed);
      setVoiceTail(tail ? (committed ? ' ' : '') + tail : '');
    },
    onFinal: (final) => {
      setVoiceTail('');
      // Q-4: the text waits in the box with the caret at the end — nothing is
      // sent until the user presses Send.
      const next = voiceBaseRef.current + final + (final ? ' ' : '');
      setText(next);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.length, next.length);
      });
    },
  });
  const startVoice = useCallback(() => {
    // The textarea is the truth here, not React state: a keystroke from a
    // fraction of a second ago may not have reached state yet. (There is no
    // space to take back — a space bar held for the walkie-talkie never types
    // one in the first place. See the gesture note below.)
    const cur = inputRef.current?.value ?? textRef.current;
    // Dictation continues the draft: a typed half-sentence keeps its place and
    // the spoken words follow after one space.
    voiceBaseRef.current = cur.trim() ? cur.replace(/\s*$/, ' ') : '';
    setText(voiceBaseRef.current);
    void voice.start();
  }, [voice.start]); // eslint-disable-line react-hooks/exhaustive-deps -- reads the draft through the textarea on purpose
  // Q-3 note (Destin): "press and hold the spacebar in a bare input box for
  // walkie-talkie mode" — since widened to any box, with or without text.
  //
  // WHY: defer one space until release/another key; a mature hold starts dictation.
  // Track the hold ourselves: Linux Electron does not reliably mark event.repeat.
  // Commit before the next character so fast typing cannot reorder its space.
  const SPACE_HOLD_MS = 350;
  const spaceHoldTimer = useRef<number | null>(null);
  const spaceHeld = useRef(false);
  /** Type the space a pending hold swallowed, at the caret. */
  const commitPendingSpace = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const at = el.selectionStart ?? el.value.length;
    const to = el.selectionEnd ?? at;
    // WHY: insert the space and place the caret before the browser inserts
    // the next character; a deferred frame can overwrite newer input's caret.
    el.setRangeText(' ', at, to, 'end');
    setText(el.value);
  }, []);
  /** Call off the countdown; answers whether one was actually running. */
  const cancelSpaceHold = useCallback(() => {
    if (spaceHoldTimer.current === null) return false;
    window.clearTimeout(spaceHoldTimer.current);
    spaceHoldTimer.current = null;
    return true;
  }, []);
  const voiceCanStart = voice.supported && voice.readiness?.state === 'ready' && voice.phase === 'idle';
  // Round-2 alternatives for WHERE the listening feedback lives (see VoiceStyle).
  const voiceStyle = useContext(VoiceStyleContext);
  const voiceListening = voice.phase === 'listening';
  // Read by the window-level key handler further down, which is installed once
  // and must not be torn down and rebuilt every time the mic's phase changes.
  const voiceListeningRef = useRef(false);
  voiceListeningRef.current = voiceListening;
  const voiceStopRef = useRef(voice.stop);
  voiceStopRef.current = voice.stop;
  // Read by `send`, which cannot depend on them without rebuilding on every
  // partial — the same reason voiceListeningRef exists.
  const voicePhaseRef = useRef(voice.phase);
  voicePhaseRef.current = voice.phase;
  const voiceCancelRef = useRef(voice.cancel);
  voiceCancelRef.current = voice.cancel;

  // Let go of the walkie-talkie, whatever the reason.
  //
  // WHY this is not simply "on key-up": the hold has TWO stages, and both can
  // leak. For the first quarter second nothing is listening yet — only a timer
  // is counting down — and if the user alt-tabs in that window the timer still
  // fires, the microphone opens with the app in the background, and no key-up
  // ever arrives to close it. After that quarter second the microphone IS open,
  // and the same alt-tab would leave it open until the two-second silence stop
  // drops whatever the room said into the message box. So losing the box (or
  // the window, or the whole tab) cancels the countdown AND closes the mic.
  const releaseSpaceHold = useCallback(() => {
    if (spaceHoldTimer.current !== null) { window.clearTimeout(spaceHoldTimer.current); spaceHoldTimer.current = null; }
    if (spaceHeld.current) { spaceHeld.current = false; void voice.stop(); }
  }, [voice.stop]); // eslint-disable-line react-hooks/exhaustive-deps -- voice.stop is the only member read
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') releaseSpaceHold(); };
    window.addEventListener('blur', releaseSpaceHold);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', releaseSpaceHold);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [releaseSpaceHold]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  // The message box's scroll fade (2026-10-15, the one-fade pass; guide: "grows to three
  // lines, then scrolls under a fade") is CSS on the text's wrapper below, not on the textarea:
  // the text you see is the mirror layer behind a see-through textarea, so the fade must cover
  // both. The wrapper follows the textarea's scroll (`scroll-mask--follow` /
  // `scroll-mask-source`), and the textarea's scroll padding keeps the caret's line clear of
  // the fade, so what is being typed is never dimmed. The old `.scroll-fade` here never drew
  // anything (a <textarea> paints no ::before/::after).
  // Mirror content rendered behind the transparent textarea so ultrathink /
  // ultraplan / plan / brainstorm can flow with a gradient while the user types.
  // We translateY the inner div to keep its position in sync with the
  // textarea's scrollTop (overflow:hidden + transform is more reliable across
  // browsers than setting scrollTop on a hidden-overflow element).
  const mirrorContentRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  useToastClearance(barRef, !compact); // notices sit above the chips and the box, not over them
  const dispatch = useChatDispatch();
  // WHY: a primitive cached selector keeps streaming tokens from redrawing the
  // controlled textarea. An in-flight turn keeps Stop reachable even when stalled.
  const showStop = useStreamingGate(sessionId);
  // WHY a second gate: `showStop` keeps the button reachable through stalls and
  // permission asks; `stopLive` only animates it while the turn is really working
  // (stop-button-alive questions deck Q-1/Q-2, 2026-09-10). Same cheap selector.
  const stopLive = useTurnIsWorking(sessionId);

  // Per-session draft store — keeps input text and attachments separate
  // across sessions so switching away and back preserves your draft.
  const draftsRef = useRef<Map<string, { text: string; attachments: Attachment[] }>>(new Map());
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const prevSessionRef = useRef<string>(sessionId);
  const prevKeyRef = useRef<string>(draftKey);
  const skipDraftSaveRef = useRef(false);
  const movedDraftFromRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevSessionRef.current;
    const prevKey = prevKeyRef.current;
    draftStorageSession.current=null;
    if (prev === sessionId && prevKey === draftKey) {
      const transfer=readQueueTransferDraft(sessionId);const pending=pendingQueueSend(sessionId);
      const recovered=transfer??(pending?{text:pending.payload.originalText,files:pending.payload.attachments}:undefined);
      if(recovered&&draftAuthority.current.snapshot().empty){setText(tokenizeComposeRefs(recovered.text));setAttachments(recovered.files.map(path=>({path,name:fileNameFromPath(path),isImage:isImagePath(path)})));}
      draftStorageSession.current=sessionId;return;
    }
    // WHY nothing is saved, loaded or merged when only the TAB changes (the chat moved to another device and the window swaps its old tab for the new one): both tabs are views of ONE draft (state/chat-draft.ts), so the box keeps exactly
    // what the person sees. This replaces the swap-time "carry" and the "longer text wins" merge, which brought back text the person had deleted during the swap.
    if (prevKey === draftKey) {
      const live = inputRef.current?.value ?? textValue.current;
      setText(live); setAttachments(filesValue.current);   // (the queue's draft authority restarts on a new tab id; tell it what the box holds)
      draftStorageSession.current=sessionId;prevSessionRef.current = sessionId;
      return;
    }
    if (prev !== sessionId) {
      // Save outgoing session's draft (read DOM directly to avoid stale closure)
      const outgoingText = inputRef.current?.value ?? text;
      if (movedDraftFromRef.current === prev) {
        movedDraftFromRef.current = null;
      } else if (outgoingText || attachments.length > 0) {
        draftsRef.current.set(prevKey, { text: outgoingText, attachments });
        writeComposerDraft(`composer:${prevKey}`, { text: outgoingText, attachments: settled(attachments) });
      } else {
        draftsRef.current.delete(prevKey);
        clearRecoveryDraft(`composer:${prevKey}`);
      }
    } else {
      // the SAME tab was given a shared draft after it was shown (state/chat-draft.ts shareDraft already folded its own words into it): show that draft
      draftsRef.current.delete(prevKey);
    }
    // WHY: this commit still holds the outgoing state. Do not journal it under the incoming id.
    skipDraftSaveRef.current = true;
    const transfer=readQueueTransferDraft(sessionId);const pending=pendingQueueSend(sessionId);
    const saved = readComposerDraft(`composer:${draftKey}`);
    const recovered=transfer??(pending?{text:pending.payload.originalText,files:pending.payload.attachments}:undefined);
    const restored = draftsRef.current.get(draftKey) ?? (saved ? {
      text: saved.text, attachments: (saved.attachments ?? []).map((path) =>
        ({ path, name: fileNameFromPath(path), isImage: isImagePath(path) })),
    } : recovered ? {text:tokenizeComposeRefs(recovered.text),attachments:recovered.files.map(path=>({path,name:fileNameFromPath(path),isImage:isImagePath(path)}))} : undefined);
    setText(restored?.text ?? '');
    setAttachments(restored?.attachments ?? []);
    draftStorageSession.current=sessionId;prevSessionRef.current = sessionId;prevKeyRef.current = draftKey;
  // ESLint needs `--` before the reason; without it the whole trailing phrase is
  // parsed as part of the rule name and the directive silently does nothing.
  }, [sessionId, draftKey]); // eslint-disable-line react-hooks/exhaustive-deps -- intentionally reads text/attachments from refs

  useEffect(() => {
    if (skipDraftSaveRef.current) { skipDraftSaveRef.current = false; return; }
    writeComposerDraft(`composer:${draftKey}`, { text, attachments: settled(attachments) });
  }, [draftKey, text, attachments]);

  // WHY (rig L: "Your message wasn't sent. It's back in the box." stayed into later tries): the sentence is about words in THIS box. When the box is emptied (the person deleted them, or they were sent) it no longer says anything true.
  // Only text changes are watched (never the tab change), so a sentence raised for words still on their way into a box is not cleared before they arrive.
  const sessionForNotice = useRef(sessionId); sessionForNotice.current = sessionId;
  useEffect(() => { if (!text.trim() && attachments.length === 0) clearChatNotice(sessionForNotice.current, 'send-restored'); }, [text, attachments.length]);

  // Prefill support — used by dev:open-session-in (and any other caller that
  // supplies initialInput on a SessionInfo).  We track consumed session IDs in
  // a ref so the fill fires exactly once per session, never on re-renders.
  // The consumed-set approach avoids mutating the SessionInfo object directly
  // (which would be a side-effect against shared state).
  const consumedPrefillIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    if ((!initialInput?.trim() && !initialAttachments?.length) || consumedPrefillIds.current.has(sessionId)) return;
    consumedPrefillIds.current.add(sessionId);
    // WHY: an old startup prefill must not replace newer unsent text recovered after a crash.
    if (readComposerDraft(`composer:${draftKey}`)) return;
    // Bound the set to prevent unbounded growth over long app lifetimes.
    // Oldest entries can't be re-triggered because their session IDs are
    // no longer active in the session list.
    if (consumedPrefillIds.current.size > 200) {
      const oldest = consumedPrefillIds.current.values().next().value;
      if (oldest !== undefined) consumedPrefillIds.current.delete(oldest);
    }
    setText(initialInput ?? '');
    // WHY: detach transfers only file paths, not stale window-local objects;
    // rebuild the same attachment chips without turning them into a send.
    if (initialAttachments?.length) setAttachments(initialAttachments.map((path) =>
      ({ path, name: fileNameFromPath(path), isImage: isImagePath(path) })));
    // Focus the textarea so the user can review / edit / submit immediately.
    // WHY (page start session, review F4): a message a page wrote gets the
    // caret at its START, so a long one shows its beginning, not its tail.
    // Every other prefill keeps it at the end, ready to type on.
    const caret = takeCaretAtStart(initialInput ?? '') ? 0 : (initialInput ?? '').length;
    requestAnimationFrame(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(caret, caret);
        if (caret === 0) inputRef.current.scrollTop = 0;
      }
    });
  }, [sessionId, initialInput, initialAttachments]);

  // A past chat continued on the phone (state/past-chat-reader.ts): the first message waits until THIS chat's
  // box exists and is ready (the restarted chat has started and nothing blocks a send), then goes through the
  // box's own sendMessage, so it meets every check a typed one does. Its bubble is already on screen.
  const firstPending = useFirstMessagePending(sessionId);
  // The send id of the bubble already on screen for the held message: sendMessage hands it to the real send.
  const heldSendIdRef = useRef<string | undefined>(undefined);

  // Ref to always-current send function so the global keydown handler
  // (which only depends on [disabled]) can call it without stale closures
  const sendRef = useRef<(force?: boolean) => void>(() => {});

  useImperativeHandle(ref, () => ({
    queueDraftSnapshot: () => draftAuthority.current.snapshot(),
    fillQueuedDraftIfCurrent: (before,draftText,paths) => {
      const current=draftAuthority.current.snapshot();
      if(!current.empty||current.sessionId!==before.sessionId||current.revision!==before.revision)return false;
      saveQueueTransferDraft(before,draftText,paths); // durable text/files BEFORE host checkout acknowledgement
      // The queue holds sent-form reference markers; the composer shows them as chips again.
      const shown = tokenizeComposeRefs(draftText);
      if (!draftAuthority.current.fill(before,shown,paths)) return false;
      // Commit refs synchronously before scheduling React so two in-flight edit
      // responses cannot both see an empty draft or discard attachment-only input.
      setText(shown); setAttachments(paths.map(path=>({path,name:fileNameFromPath(path),isImage:isImagePath(path)})));
      if (inputRef.current) inputRef.current.value = shown;
      return true;
    },
    clear: () => {
      clearRecoveryDraft(`composer:${draftKey}`);
      setText('');
      setAttachments([]);
      if (inputRef.current) inputRef.current.style.height = 'auto';
    },
    // Task 11: read the LIVE DOM value (not the `text` state closure) — mirrors
    // send()'s currentText read above, same stale-closure rationale.
    hasDraft: () => (inputRef.current?.value ?? text).trim().length > 0,
    // WHY (2026-10-05): see hooks/use-focus-composer-after-switch.ts. Every refusal below is a case
    // where taking focus would surprise someone: a touch device (raises the on-screen keyboard), a
    // narrow screen, a dialog on top, a box that cannot be typed in, or focus deliberately sitting
    // in another field or editor. Focus resting on the strip's own button (the pill just clicked)
    // or on nothing is what we replace. No layout read, no scroll.
    focusAfterSwitch: () => {
      const el = inputRef.current;
      if (!el || disabled || el.disabled) return;
      if (isAndroid() || lastPointerWasTouch.current || window.matchMedia?.('(pointer: coarse)')?.matches === true
        || window.matchMedia?.(NARROW_VIEWPORT_QUERY)?.matches === true) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== el && !active.closest('[data-session-strip]')) return;
      el.focus({ preventScroll: true });
    },
    // (ids go through their draft key: a tab that shares the shown tab's draft IS the box in front of the person)
    readDraft: (id = sessionId) => draftKeyOf(id) === draftKey ? (inputRef.current?.value ?? text) : (draftsRef.current.get(draftKeyOf(id))?.text ?? ''),
    hasUnsettledAttachments: (id = sessionId) => (draftKeyOf(id) === draftKey ? attachments : draftsRef.current.get(draftKeyOf(id))?.attachments ?? []).some((a) => !!a.upload),
    readDraftPayload: (id = sessionId) => {
      if (draftKeyOf(id) === draftKey) return { text: inputRef.current?.value ?? text, attachments: settled(attachments) };
      // WHY the saved copy as the fallback (run 19: words typed in a chat's tab vanished when a move swapped the tab): this box keeps other tabs' drafts in memory only while it stays mounted. When the window unmounts and
      // remounts the box during the swap, that memory is new and empty, but every change of a draft is also saved under its tab's id, and that copy survives.
      const draft = draftsRef.current.get(draftKeyOf(id)) ?? savedDraftOf(draftKeyOf(id));
      return { text: draft?.text ?? '', attachments: settled(draft?.attachments ?? []) };
    },
    transferDraft: (fromId, toId) => {
      // WHY: draft storage is keyed to the visible tab, not the provider's
      // conversation ID. Admission changes that key without sending anything.
      const draft = fromId === sessionId
        ? { text: inputRef.current?.value ?? text, attachments }
        : draftsRef.current.get(fromId) ?? savedDraftOf(fromId);   // the saved copy when this box never held it in memory (see readDraftPayload)
      if (draft) {
        draftsRef.current.set(toId, draft);
        writeComposerDraft(`composer:${toId}`, { text: draft.text, attachments: settled(draft.attachments) });
        // WHY (two-computer run 12): when the receiving tab is ALREADY the one on screen its box was filled from the store before this text arrived, so it stayed empty and the carried text was invisible
        // (and was then dropped when the person switched away). Only an empty box is filled; nothing is sent.
        if (toId === sessionId && !(inputRef.current?.value ?? text) && attachments.length === 0) { setText(draft.text); setAttachments(draft.attachments); }
      }
      clearRecoveryDraft(`composer:${fromId}`);
      movedDraftFromRef.current = fromId;
      draftsRef.current.delete(fromId);
    },
    // Mirrors the initialInput prefill effect above (setText + focus + caret
    // at the end) so an edited queued message gets the same "ready to review/
    // send" placement.
    fillDraft: (sentText: string, paths?: string[]) => {
      // WHY (card #62 fault c): a native queued message with files comes back as words + chips; its words are in sent form, so reference markers
      // become chips again as in the Claude Code edit (fillQueuedDraftIfCurrent). Files already in the box are kept, the restored ones added after.
      const draftText = paths?.length ? tokenizeComposeRefs(sentText) : sentText;
      setText(draftText);
      if (paths?.length) setAttachments((cur) => [...cur, ...paths.filter((p) => !cur.some((a) => a.path === p))
        .map((path) => ({ path, name: fileNameFromPath(path), isImage: isImagePath(path) }))]);
      requestAnimationFrame(() => {
        if (inputRef.current) {
          inputRef.current.focus();
          inputRef.current.setSelectionRange(draftText.length, draftText.length);
        }
      });
    },
  }));

  // True when the user's last press was a finger or pen. Shared by the
  // auto-focus handler below and the idle unfocus timer after it.
  const lastPointerWasTouch = useRef(false);

  // Auto-focus input when user starts typing anywhere in the app.
  // When Enter is pressed while the textarea is blurred, we must also
  // preventDefault and send — otherwise the browser inserts a newline
  // into the newly-focused textarea instead of submitting the message.
  const popupOpen = usePopupOpen();
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // WHY logged, only with words in the box: an Enter that went nowhere used to leave no trace at all.
      const unsent = e.key === 'Enter' && !e.shiftKey && !!(inputRef.current?.value.trim() || attachmentsRef.current.length);
      if (disabled) { if (unsent && !isTypingTarget(e.target as Element) && !isInteractiveTarget(e.target as Element)) noteSendRefused('box-disabled', activeSessionRef.current); return; }
      if (e.defaultPrevented) return;
      // isTypingTarget: covers INPUT/TEXTAREA and the CodeMirror editor (a
      // contenteditable DIV) — without it, every printable key typed in the
      // code editor yanks focus into the composer mid-word (spec §12.6).
      // WHY: a focused prompt/menu control owns Enter and arrows. Taking focus
      // here briefly moves it to the composer before that control can respond.
      if (isTypingTarget(e.target as Element) || isInteractiveTarget(e.target as Element)) return;
      // Focus textarea for paste shortcuts so Ctrl+V lands in the input
      // even after the idle blur timer has unfocused it
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        inputRef.current?.focus();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // WHY (Destin, approved in chat 2026-10-12): with a popup open, Enter belongs to the popup.
      // This listener ran first, sent the draft and marked the key handled, so the popup's own
      // Enter (Close session) stood down and a message went out behind it.
      if (e.key === 'Enter' && popupOpen()) { if (unsent) noteSendRefused('popup-open', activeSessionRef.current); return; }
      if (e.key !== 'Backspace' && e.key !== 'Enter' && e.key.length !== 1) return;
      // WHY: a key arriving while no text field has focus came from a physical
      // keyboard — an on-screen keyboard only exists while a field is focused.
      // So the user has switched to real keys: let the idle unfocus run again.
      lastPointerWasTouch.current = false;
      inputRef.current?.focus();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        // The second of the two keyboard sites that stop the mic instead of
        // sending (the other is the textarea's own Enter branch). Enter with
        // the mic open closes it and leaves the words in the box; a second
        // Enter sends. The guard is deliberately NOT inside send(), which the
        // Send button and the "Send anyway" retry also call — see the note at
        // the textarea's Enter branch.
        if (voiceListeningRef.current) { void voiceStopRef.current(); return; }
        sendRef.current();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [disabled, popupOpen]);

  // Unfocus textarea after idle so global shortcuts (e.g. Shift to open
  // session switcher, Shift+Space to cycle model) work without conflicting.
  // Skip wherever a soft keyboard is in play: blurring the textarea dismisses
  // it, so the user has to re-tap the field after every brief pause. Those
  // global shortcuts are physical-keyboard-only (Shift-hold, Shift+Space,
  // Shift+Tab) and have no touch equivalent, so keeping focus costs nothing.
  //
  // Fix: this used to test isAndroid() alone, which missed a phone browser on
  // remote access — at the time the shim adopted the host's platform:'desktop'
  // from auth:ok, so the device reported as neither 'android' nor 'browser'
  // (a touch-first browser reports 'browser' now; a mouse-first one still
  // 'desktop'). Feature-detect a coarse pointer instead of trusting the
  // platform string: it's the actual question being asked, and it correctly
  // keeps idle-blur ON for a desktop browser connecting remotely (real
  // keyboard, shortcuts useful, no soft keyboard to dismiss).
  //
  // Fix (2026-09-10): the coarse-pointer check still misses a touchscreen
  // laptop. "pointer" describes the PRIMARY pointer, which Chromium reports as
  // "fine" whenever any touchpad or mouse-like device is attached — on the ROG
  // Flow Z13 it stayed "fine" with the keyboard cover detached, most likely
  // because a ydotool virtual mouse counts. It was also read once at mount, so docking or
  // undocking never changed it. So the per-pause decision follows how the user
  // last pointed: a finger or pen tap keeps focus (that is what raises the
  // on-screen keyboard), a touchpad/mouse click or physical typing restores
  // the unfocus (see lastPointerWasTouch in the auto-focus handler above).
  const idleBlurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const el = inputRef.current;
    const hasSoftKeyboard = isAndroid()
      || window.matchMedia?.('(pointer: coarse)')?.matches === true;
    if (!el || hasSoftKeyboard) return;
    // Capture phase on window, so no component's stopPropagation can hide a tap.
    const notePointer = (e: PointerEvent) => {
      lastPointerWasTouch.current = e.pointerType === 'touch' || e.pointerType === 'pen';
    };
    window.addEventListener('pointerdown', notePointer, true);
    const resetTimer = () => {
      if (idleBlurTimer.current) clearTimeout(idleBlurTimer.current);
      idleBlurTimer.current = setTimeout(() => {
        // Never blur out from under a space-hold dictation. The hold releases on
        // blur, and this timer fires 750 ms after the last keydown — which is
        // fine while a held key repeats faster than that, but the repeat delay is
        // a system setting that can be longer, or switched off entirely. On such
        // a machine a walkie-talkie dictation would have been cut off silently,
        // three-quarters of a second in. Found reviewing T9, 2026-09-05.
        if (spaceHeld.current || spaceHoldTimer.current !== null) return;
        if (lastPointerWasTouch.current) return;
        if (document.activeElement === el) el.blur();
      }, 750);
    };
    el.addEventListener('keydown', resetTimer);
    el.addEventListener('input', resetTimer);
    el.addEventListener('paste', resetTimer);
    return () => {
      window.removeEventListener('pointerdown', notePointer, true);
      el.removeEventListener('keydown', resetTimer);
      el.removeEventListener('input', resetTimer);
      el.removeEventListener('paste', resetTimer);
      if (idleBlurTimer.current) clearTimeout(idleBlurTimer.current);
    };
  }, []);

  // Destin, watching deck W-13, 2026-12-07: full parity. For a chat another device runs, a picked, dropped or pasted file goes to THAT device first and the message names the path it got there.
  // Each chip shows "sending" then is a normal attachment; a failure stays on its chip with a retry; Send waits for every chip. Chips hold the session they were made for, so a late answer never lands in another chat.
  const runUpload = useCallback(async (local: string, forSession: string) => {
    let res: { ok: true; path: string } | { ok: false; message: string };
    try {
      const up = window.claude.mesh?.uploadAttachment;
      res = up ? await up({ sessionId: forSession, localPath: local }) : { ok: false, message: 'This app cannot send files to the other device.' };
    } catch { res = { ok: false, message: 'Your file was not sent. Try again.' }; } // (the answer never came: the chip says so and offers a retry)
    const apply = (list: Attachment[]): Attachment[] => list.map((a) => (a.local !== local || !a.upload ? a : res.ok
      ? { path: res.path, local, name: a.name, isImage: a.isImage }
      : { ...a, upload: { state: 'failed' as const, message: res.message } }));
    if (activeSessionRef.current === forSession) setAttachments(apply);
    else { const d = draftsRef.current.get(forSession); if (d) d.attachments = apply(d.attachments); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- reads refs only
  const retryUpload = useCallback((local: string) => {
    setAttachments((prev) => prev.map((a) => (a.local === local ? { ...a, upload: { state: 'uploading' as const } } : a)));
    void runUpload(local, activeSessionRef.current);
  }, [runUpload]);
  const addFiles = useCallback((paths: string[]) => {
    if (getWatchState(sessionId)) {
      const have = new Set(attachmentsRef.current.flatMap((a) => [a.path, a.local ?? '']));
      const fresh = paths.filter((p) => !have.has(p));
      setAttachments((prev) => [...prev, ...fresh.map((p) => ({ path: p, local: p, name: fileNameFromPath(p), isImage: isImagePath(p), upload: { state: 'uploading' as const } }))]);
      for (const p of fresh) void runUpload(p, sessionId);
      return;
    }
    setAttachments((prev) => {
      const existing = new Set(prev.map((a) => a.path));
      const newOnes = paths
        .filter((p) => !existing.has(p))
        .map((p) => ({ path: p, name: fileNameFromPath(p), isImage: isImagePath(p) }));
      return [...prev, ...newOnes];
    });
  }, [sessionId, runUpload]);

  // External attach-file entry point. Used by the buddy floater's
  // desktop-capture action — main writes the screenshot to a temp PNG and
  // pushes the path via BUDDY_ATTACH_FILE; BuddyChat re-dispatches as this
  // window CustomEvent so InputBar picks it up without prop threading.
  // The same addFiles path handles it (identical to clipboard-image paste),
  // so no special-casing for capture vs paste.
  useEffect(() => {
    const listener = (e: Event) => {
      const detail = (e as CustomEvent<{ filePath?: string }>).detail;
      if (detail?.filePath) addFiles([detail.filePath]);
    };
    window.addEventListener('buddy:attach-file', listener);
    return () => window.removeEventListener('buddy:attach-file', listener);
  }, [addFiles]);

  // WHY (one draft per chat, state/chat-draft.ts): a refused send hands its words to the chat's draft through here. If this box shows that draft they go into the live box (added after what is there, never over it);
  // otherwise into the draft's remembered copy and saved copy, which this box reads when it shows it.
  const draftKeyRef = useRef(draftKey); draftKeyRef.current = draftKey;
  useEffect(() => registerComposer({
    append: (key, words, paths) => {
      const shown = tokenizeComposeRefs(words);
      const mk = (ps: string[]) => ps.map(path => ({ path, name: fileNameFromPath(path), isImage: isImagePath(path) }));
      if (key === draftKeyRef.current) {
        setText((cur) => mergeWords(cur, shown));
        if (paths.length) setAttachments((cur) => [...cur, ...mk(paths.filter(p => !cur.some(a => a.path === p)))]);
        return;
      }
      const have = draftsRef.current.get(key) ?? savedDraftOf(key);
      const merged = { text: mergeWords(have?.text ?? '', shown), attachments: [...(have?.attachments ?? []), ...mk(paths.filter(p => !(have?.attachments ?? []).some(a => a.path === p)))] };
      draftsRef.current.set(key, merged);
      writeComposerDraft(`composer:${key}`, { text: merged.text, attachments: settled(merged.attachments) });
    },
  }), [setText, setAttachments]);

  // "Discard" on an unsent message puts its words back here, but ONLY into an empty box: a draft the person has since typed is never overwritten.
  // No focus() on purpose: on a phone that would pop the keyboard up over a button press that was meant to get rid of something.
  useEffect(() => {
    const listener = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId?: string; text?: string; paths?: string[]; restored?: boolean }>).detail;
      if ((!d?.text && !d?.paths?.length) || !d.sessionId || draftKeyOf(d.sessionId) !== draftKeyOf(sessionId) || sessionId !== draftAuthority.current.snapshot().sessionId || !draftAuthority.current.snapshot().empty) return;
      // Restored text carries sent-form reference markers; show them as chips again, not raw marker text.
      setText(tokenizeComposeRefs(d.text ?? ''));
      if(d.paths)setAttachments(d.paths.map(path=>({path,name:fileNameFromPath(path),isImage:isImagePath(path)})));
      // Tells settleSavedQueueSends the words are back on screen, so it may forget its saved copy.
      d.restored = true;
    };
    window.addEventListener(RESTORE_UNSENT_EVENT, listener);
    return () => window.removeEventListener(RESTORE_UNSENT_EVENT, listener);
  }, [sessionId]);

  // The other device confirmed a message this window had put back in the box: it IS delivered, so the box is emptied, but only if it still holds exactly those words (never a newer draft).
  useEffect(() => {
    const listener = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId?: string; text?: string }>).detail;
      if (!d?.text || !d.sessionId) return;
      const words = tokenizeComposeRefs(d.text);
      if (draftKeyOf(d.sessionId) !== draftKeyOf(sessionId)) {
        // the chat is not on screen: its SAVED draft (kept while it is away, and on disk) must not keep words that were delivered, or they could be sent again by accident. Only if it still holds exactly those words.
        const key = draftKeyOf(d.sessionId);
        const kept = draftsRef.current.get(key);
        if (kept && kept.text === words) { draftsRef.current.delete(key); }
        if (readComposerDraft(`composer:${key}`)?.text === words) { writeComposerDraft(`composer:${key}`, { text: '', attachments: [] }); clearRecoveryDraft(`composer:${key}`); }
        return;
      }
      if (words !== (inputRef.current?.value ?? textRef.current)) return;
      setText(''); setAttachments([]);
    };
    window.addEventListener(LATE_DELIVERED_EVENT, listener);
    return () => window.removeEventListener(LATE_DELIVERED_EVENT, listener);
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps -- setters are stable

  useEffect(() => {
    const listener = () => {
      // WHY: the context menu identifies a composer-only image paste, while this
      // component keeps ownership of both clipboard serialization and attachments.
      void window.claude.dialog.saveClipboardImage().then((saved) => {
        if (saved) addFiles([saved]);
        // WHY silent on null/undefined: the menu fires this whenever the clipboard has no words, not knowing a picture is there,
        // so null is usually "nothing to paste"; undefined = a phone cannot paste a picture. Only a call that breaks is announced.
      }, (err) => announceFailed('attach the pasted image', err));
    };
    window.addEventListener('youcoded:composer-paste-image', listener);
    return () => window.removeEventListener('youcoded:composer-paste-image', listener);
  }, [addFiles]);

  // External "insert a reference token into the composer" entry point
  // (round 2, ported from session/comments-mock-c — compose-ref.ts has the
  // full WHY for the marker-in-text approach). The right-click menu's "Ask
  // about this" ('youcoded:compose-insert', one ref) lands here, appended at
  // the END of the current draft — never prepended — so typing before/after
  // a right-click builds the sentence in the order the user actually did it.
  const insertRefs = useCallback((refs: ComposeRef[]) => {
    // Display-sized tokens, not full markers — see compose-ref.ts "Draft tokens".
    const markers = refs.map(makeDraftToken).join(' ');
    setText((prev) => {
      const sep = prev.length > 0 && !/\s$/.test(prev) ? ' ' : '';
      return `${prev}${sep}${markers} `;
    });
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);

  // Chips point back at their source text (Destin, 2026-09-24: "click the
  // chip and have it focus/highlight the originating text… hover sensitive
  // as well"). The mirror layer sits UNDER the textarea with pointer events
  // off, so the pointer is hit-tested against the chips' own rects here.
  const openFile = useOpenFilepath(sessionId);
  // Chat-message chips light up their message (one global listener pair).
  useEffect(() => installChatRefHighlight(), []);
  const [hoverChipKey, setHoverChipKey] = useState<string | null>(null);
  const chipKeyAt = useCallback((x: number, y: number): string | null => {
    const chips = mirrorContentRef.current?.querySelectorAll<HTMLElement>('[data-draft-chip]');
    if (!chips) return null;
    for (const chip of chips) {
      for (const r of chip.getClientRects()) {
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return chip.dataset.draftChip ?? null;
      }
    }
    return null;
  }, []);
  const hoverChipKeyRef = useRef<string | null>(null);
  const updateChipHover = useCallback((key: string | null) => {
    if (hoverChipKeyRef.current === key) return;
    hoverChipKeyRef.current = key;
    setHoverChipKey(key);
    dispatchRefHover(key ? draftRef(key) : null);
  }, []);

  // A chip is one object: a click (or any caret move) that lands inside one
  // snaps to its nearer edge, and a selection that cuts through one grows to
  // take it whole — so typing can never split a chip into stray invisible
  // characters. `selectionchange` rather than React's onSelect: the latter
  // missed programmatic and some pointer-driven caret moves. Cheap when idle:
  // it returns at once unless this textarea is focused AND holds a chip.
  useEffect(() => {
    const onSelectionChange = () => {
      const ta = inputRef.current;
      if (!ta || document.activeElement !== ta || !ta.value.includes('⦃')) return;
      const s0 = ta.selectionStart ?? 0;
      const e0 = ta.selectionEnd ?? 0;
      let s1 = s0;
      let e1 = e0;
      for (const r of draftTokenRanges(ta.value)) {
        if (s0 === e0) {
          if (s0 > r.start && s0 < r.end) s1 = e1 = (s0 - r.start < r.end - s0 ? r.start : r.end);
        } else {
          if (s1 > r.start && s1 < r.end) s1 = r.start;
          if (e1 > r.start && e1 < r.end) e1 = r.end;
        }
      }
      if (s1 !== s0 || e1 !== e0) ta.setSelectionRange(s1, e1);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  useEffect(() => {
    const listener = (e: Event) => {
      const ref = (e as CustomEvent<{ ref?: ComposeRef }>).detail?.ref;
      if (ref) insertRefs([ref]);
    };
    window.addEventListener('youcoded:compose-insert', listener);
    return () => window.removeEventListener('youcoded:compose-insert', listener);
  }, [insertRefs]);

  // Comments mode's "Send to assistant" — ONE system with "Ask about this"
  // above (same ComposeRef/pill), but this one calls the composer's normal
  // send path itself rather than waiting for a click: the comments already
  // carry their own note text via each pill's label, so there is nothing
  // left for the user to type.
  useEffect(() => {
    const listener = (e: Event) => {
      const detail = (e as CustomEvent<{ lead?: string; refs?: ComposeRef[] }>).detail;
      if (!detail?.refs?.length) return;
      // WHY (2026-09-28 PR review): this used to REPLACE the box's text and
      // send at once, so anything the user was halfway through typing was
      // silently thrown away. With a draft (or attached files) waiting, the
      // comments chip is added to it instead and nothing is sent — sending
      // would also send the unfinished text. The user finishes and presses
      // Send. An empty box keeps the one-click send.
      if ((inputRef.current?.value ?? '').trim() || attachmentsRef.current.length > 0) {
        insertRefs(detail.refs);
        return;
      }
      const markers = detail.refs.map(makeDraftToken).join(' ');
      setText(`${detail.lead ?? ''} ${markers}`.trim());
      // A React state update isn't visible to the DOM textarea until the next
      // paint — send() deliberately reads inputRef.current.value (see its own
      // WHY) to dodge stale-closure races, so it must run AFTER that paint.
      requestAnimationFrame(() => sendRef.current(false));
    };
    window.addEventListener('youcoded:compose-send-comments', listener);
    return () => window.removeEventListener('youcoded:compose-send-comments', listener);
  }, [insertRefs]);

  const removeAttachment = useCallback((path: string) => {
    setAttachments((prev) => prev.filter((a) => a.path !== path));
  }, []);


  // Returns true when the message was consumed (input can clear), false when
  // the send was refused and the draft should stay in the input bar.
  const sendMessage = useCallback(
    (message: string, files: Attachment[] = [], force = false): boolean => {
      // A past chat on the phone (Destin, 2026-12-07: "the transition from resumable to active should feel pretty
      // much seamless"): nothing is running yet, so no gate or slash command applies. The bubble goes up now, with
      // a send id the restarted chat's real send reuses (submit-outgoing `sendId`), and App starts the chat.
      if (onSendInstead) {
        const outgoing = buildOutgoingMessage(expandDraftTokens(message), files.map((f) => f.path));
        if (!outgoing) return true;
        const sendId = newSendId();
        // noTurn: no thinking dots until the restarted chat really sends it (Destin, 2026-12-07).
        dispatch({ type: 'USER_PROMPT', sessionId, content: outgoing.content, timestamp: Date.now(), attachments: files.map((f) => f.path), sendId, noTurn: true });
        onSendInstead({ words: expandDraftTokens(message), paths: files.map((f) => f.path), sendId });
        return true;
      }
      // WHY read the live gate again: a status push can precede React's next render.
      if (provider === 'native' && nativeStartupBlocked(getNativeStartup(sessionId))) {
        noteSendRefused('chat-not-ready', sessionId);
        onToast?.('This conversation is not ready to send yet. Your message is still here.');
        return false;
      }
      // Prompt gate: while a permission request / AskUserQuestion / plan
      // approval / trust prompt is pending, Claude Code's native Ink select
      // menu is LIVE in the PTY. Anything we write would be interpreted as
      // menu keystrokes — the trailing \r would press Enter on the highlighted
      // option, silently answering the prompt with the user's text lost.
      // Refuse the send (keeping the draft) and tell the user why.
      //
      // Native sessions have no PTY and no Ink select menu — the pending-
      // interaction gate is a PTY-only concern, so skip it. (A provider/stream
      // failure surfaces on the error banner instead of blocking sends.)
      // `force` is the "Send anyway" override (below): the gate already refused
      // once and the user chose to push through, so skip the re-check.
      if (!force && provider !== 'native') {
        // WHY the screen too (2026-09-29): the chat state only knows what the
        // hook system and the known-title detector reported. A Claude Code
        // pop-up nobody reports (auto-mode setup, compaction and billing
        // notices, the agents view) swallowed the message while its bubble
        // looked sent. sendBlock also reads the live terminal.
        const block = sendBlock(getSessionState?.(sessionId), sessionId);
        if (block) {
          noteSendRefused(block.kind === 'screen' ? 'claude-screen' : 'card-waiting', sessionId);
          // Offer an ESC-first escape hatch instead of a dead-end toast: press
          // ESC (closes any genuinely-live Ink menu; a no-op on an idle input
          // bar, so it can NEVER answer a real menu), then re-send with the
          // gate bypassed. Falls back to a plain toast where App wired no
          // handler (e.g. the minimal touch bar). See pty-input-gate.ts.
          if (onSendBlocked) {
            onSendBlocked(() => {
              window.claude.session.sendInput(sessionId, '\x1b');
              // Wait for the pop-up to actually close before typing: text sent
              // while it is still closing would land in it.
              void waitForMessageBox(sessionId).then((cleared) => {
                if (cleared) sendRef.current(true);
                else onToast?.("Claude Code didn't close it — switch to terminal view to answer it. Your message is still here.");
              });
            }, block);
          } else {
            // Names the blocker (a card in the chat vs a terminal prompt) — one
            // shared sentence with App.tsx's refusals (pty-input-gate.ts).
            onToast?.(pendingInteractionRefusalCopy(block.kind, block.screen));
          }
          return false;
        }
      }

      // Contract row R2: while the connection is down what you typed stays a draft and
      // waits for you to press Send. It is NOT queued — queueing is what let a message the
      // app had already reported as failed run minutes later, after a reconnect.
      if (window.claude.session.canSend?.() === false) {
        noteSendRefused('not-connected', sessionId);
        onToast?.('Not connected — your message is still here. Send it again when you reconnect.');
        return false;
      }

      // A send that goes ahead puts this chat's strip notice away. WHY here, past every refusal: a refused Enter cleared
      // "Your message wasn't sent. It's back in the box." and left nothing in its place.
      if (sessionId && (message.trim() || files.length)) clearChatNotice(sessionId);

      // Route slash commands through the central dispatcher BEFORE attachment
      // merging so the intercept sees the pristine command text (not "file.txt /clear").
      // The dispatcher decides: fully intercept, forward-and-intercept, or let through.
      const dispatchResult = dispatchSlashCommand({
        raw: message,
        sessionId,
        view: view ?? 'chat',
        files,
        dispatch,
        timeline: [], // Day 1: unused; will wire per-session timeline on Day 2 when commands need it
        callbacks: { onResumeCommand, getUsageSnapshot, onOpenPreferences, onToast, getSessionState, onOpenModelPicker, onModelSwitchCommand },
        // Native /clear is durable-first — see deferUiEffectsToRuntime.
        deferUiEffectsToRuntime: provider === 'native',
      });
      // routeSlashResult owns the ordering: nativeAction is consulted BEFORE
      // `handled`, because an unrecognized slash command is handled:false — so
      // Claude Code still forwards it to the PTY untouched — while carrying an
      // invoke-skill intent for native sessions (M3 item 1).
      const route = routeSlashResult(provider, dispatchResult);
      if (route.via === 'native') {
        const compactionOperationId = getSessionState?.(sessionId)?.compactionPending?.id; // WHY: capture before awaiting IPC.
        void runNativeSlashAction(route.action, { sessionId, dispatch, getSession: getSessionState, compactionOperationId });
        return true;
      }
      if (route.via === 'pty') {
        // Selected commands change Claude's own state through the mod; all other commands keep the existing PTY path.
        sendClaudeCommand(sessionId, route.text);
        return true;
      }
      if (route.via === 'none-native-no-pty') {
        // Native sessions have no PTY to forward to, and this command has no
        // harness equivalent yet. Tell the user rather than silently dropping.
        // WHY the strip (waiting-notice T2): it is about THIS chat, so it shows in this chat's own strip, not as a floating toast.
        raiseCommandNotHere(sessionId, route.command);
        return true;
      }
      if (route.via === 'none') return true;
      // Dispatcher may rewrite the message (e.g. strip escape-hatch backslash).
      // The `handled` test is what narrows the union for TS — reaching here means
      // routeSlashResult returned 'passthrough', which only the unhandled branch
      // produces, but the compiler can't see that through the route value.
      const effectiveMessage = (!dispatchResult.handled && dispatchResult.rewritten) || message;

      // Ref-token markers (compose-ref.ts) already ride INSIDE effectiveMessage
      // (InputBar's own insertRefs put them there) — round 2 dropped the
      // separate references/refTokens plumbing round 1 had here: a real
      // Claude Code session reads the marker as plain text (same as before),
      // and UserMessage.tsx decodes the identical marker back into a pill
      // straight from `content`, no extra field needed.
      //
      // One sanitized source string for BOTH the optimistic bubble and the PTY
      // send. The transcript confirms the bubble by EXACT content match, so if
      // the bubble kept newlines the send stripped, a multiline message could
      // never be confirmed — `pending` stayed set forever and
      // useSubmitConfirmation fired a stray recovery \r. See outgoing-message.ts.
      // Draft tokens become full reference markers only now, at send — the
      // composer holds display-sized tokens so its caret lines up (see
      // compose-ref.ts "Draft tokens"). A refused send restores
      // effectiveMessage, which still holds the display tokens.
      const expandedMessage = expandDraftTokens(effectiveMessage);
      const outgoing = buildOutgoingMessage(expandedMessage, files.map((f) => f.path));
      // The bubble a past chat's tab drew for this message, if this is that message's send (auto-send below).
      const heldSendId = heldSendIdRef.current;
      heldSendIdRef.current = undefined;
      if (!outgoing) return true; // nothing to send — treat as consumed
      if (disabled) return false;

      // M1 (bubble-after-ack, BUG C): native has no PTY, so the OLD code
      // dispatched the optimistic bubble unconditionally, same as the CC path
      // below. But a native send can come back QUEUED (host FIFO'd it behind
      // an in-flight turn) or FAILED (not-live / queue-full) — dispatching
      // before knowing the ack produced a phantom bubble on a refused send,
      // and a naive queued dispatch would fork the still-streaming prior turn
      // (see the `queued` branch in chat-reducer.ts USER_PROMPT). So the
      // native branch awaits the ack FIRST and dispatches (or toasts) after —
      // it RETURNs before the CC/PTY dispatch and paste machinery below.
      if (provider === 'native') {
        void (async () => {
          // The host's own send() never rejects, but the invoke() HOP to it can (version skew, or over remote access the WebSocket dropping
          // mid-round-trip: then the host MAY have the message). sendToNative turns every case into one of four answers; see submit-outgoing.ts.
          // (Error inventory 2026-09-10, false message 5: that a rejected send "didn't go anywhere" is NOT known, so an unanswered send is worded
          // "couldn't confirm" — or, new in R5-4b, drawn as a bubble that says "Not sure this was sent" and is checked against the computer's record.)
          // One-core R6-2: on a phone with nothing running, the bubble goes up now, before the computer answers (the composer was already cleared by `send()`).
          const instant = optimisticScreen() && connected() && canDrawSendNow(getSessionState?.(sessionId));
          const out = await sendToNative({ sessionId, provider, ptyText: outgoing.ptyText, content: outgoing.content, paths: files.map((f) => f.path), dispatch, instant, sendId: heldSendId });
          if (out.status !== 'failed') return; // sent / queued / unsure: the bubble (or the host's queue strip) says it, and an unsure one says so on itself
          noteSendRefused(out.result?.status === 'failed' && out.result.reason === 'moving' ? 'chat-moving' : 'host-refused', sessionId);
          reportSendFailure(sessionId, out.result, (message) => onToast?.(message)); // not-sent / can't-tell go to this chat's strip; held-back keeps its toast
          // WHY (native chats move between devices too): a DEFINITE refusal (the host said the chat is moving, or the send was refused before it left because the tab had ended) hands the words back by the one shared rule
          // (state/submit-outgoing.ts putWordsBack): into the chat's one draft, with the usual sentence. Nothing else counts: what the tab's state is when the answer arrives says nothing about what happened to THIS send (review 2).
          if (out.result?.status === 'failed' && out.result.reason === 'moving') { putWordsBack({ sessionId, text: effectiveMessage, paths: files.map((f) => f.path) }); return; }
          if (activeSessionRef.current !== sessionId || (inputRef.current?.value ?? textRef.current).trim() || attachmentsRef.current.length) {
            retainFailedOutgoing({ sessionId, provider, ptyText: outgoing.ptyText, content: outgoing.content, paths: files.map(file => file.path), dispatch }, out);
            return;
          }
          // A failed ack must not silently lose the draft (the file's own invariant: a refused send keeps the draft). `send()` already ran
          // setText('')/setAttachments([]) right after this function returned `true`, so restore what was in the textarea (pre-sanitize, keeps
          // newlines) and the original files — but only if nothing new was typed or attached meanwhile (never clobber newer input).
          setText((cur) => (cur.trim() ? cur : effectiveMessage));
          setAttachments((cur) => (cur.length > 0 ? cur : files));
        })();
        return true;
      }

      // CC/PTY path: the optimistic bubble goes up BEFORE the write — Claude Code's transcript watcher confirms it once the JSONL line lands
      // (see TRANSCRIPT_USER_MESSAGE dedup). Claude Code's input handler auto-resolves file paths into attachments, but paths arriving within Ink's
      // 500ms PASTE_TIMEOUT coalesce into one paste and each new path REPLACES the staged attachment (a 4-image send showed only the last), so each path
      // goes FILE_GAP_MS apart and the text + \r goes last as one write (the pty-worker splits it with its own gap). All of that is in submit-outgoing.ts.
      // WHY expandedMessage, never effectiveMessage (2026-10-22): the queue sends originalText as typed into Claude Code's box.
      // A draft chip's invisible key characters were dropped by that box, the exact read-back failed and the message sat
      // there "Unconfirmed". The restore path turns the expanded markers back into chips (tokenizeComposeRefs).
      sendToClaudeCode({ sessionId, provider, originalText: expandedMessage, ptyText: outgoing.ptyText, content: outgoing.content, paths: files.map((f) => f.path), dispatch, drawNow: canDrawSendNow(getSessionState?.(sessionId)), sendId: heldSendId });
      return true;
    },
    [sessionId, disabled, dispatch, view, provider, onResumeCommand, getUsageSnapshot, onOpenPreferences, onToast, onSendBlocked, onSendInstead, getSessionState, onOpenModelPicker, onModelSwitchCommand],
  );

  useEffect(() => {
    if (!firstPending || disabled || sendBlocked) return;
    const held = takeFirstMessage(sessionId);
    if (!held) return;
    // WHY sent directly, not put in the box first (2026-12-07): its bubble is already on screen, and the box is
    // the person's own (any draft in it stays untouched). A refused send takes its bubble down and puts the words
    // in the box, as any refused send keeps its draft.
    heldSendIdRef.current = held.sendId;
    const ok = sendMessage(held.words, held.paths.map((p) => ({ path: p, name: p.split(/[\\/]/).pop() ?? p } as Attachment)), false);
    heldSendIdRef.current = undefined;
    if (!ok) {
      dispatch({ type: 'SEND_DISCARD', sessionId, sendId: held.sendId });
      setText((t) => (t.trim() ? `${t}\n\n${held.words}` : held.words));
    }
  }, [firstPending, disabled, sendBlocked, sessionId, setText, sendMessage, dispatch]);

  // Auto-resize textarea to fit content, up to 3 lines then scroll
  const autoResize = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const lineHeight = parseInt(getComputedStyle(el).lineHeight) || 21;
    const maxHeight = lineHeight * 3;
    const clamped = Math.min(el.scrollHeight, maxHeight);
    el.style.height = `${clamped}px`;
    // Always keep native scrollbar hidden (`scrollbar-none` on the textarea).
    // overflow-y stays on 'auto' so wheel/keyboard scrolling still works when
    // content exceeds max height.
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden';
    // Keep the flowing-keyword mirror aligned with the textarea's scroll
    if (mirrorContentRef.current) {
      mirrorContentRef.current.style.transform = `translateY(${-el.scrollTop}px)`;
    }
  }, []);

  // Fix (intermittent empty-input-expands-to-3-lines bug): recompute the
  // textarea height SYNCHRONOUSLY before paint, not after. The height is an
  // imperative inline style React doesn't track, so when `text` shrinks back
  // to '' via a cascading update (e.g. the session-switch effect calling
  // setText, or send/clear), a plain useEffect could let React paint one frame
  // with the empty value but the stale multi-line height still applied — the
  // placeholder floated to the top of a 3-line box until the next keystroke
  // re-ran this. useLayoutEffect closes that paint-before-correction window.
  useLayoutEffect(() => {
    autoResize();
  }, [text, autoResize]);
  useRemeasureOnFontOrWidth(inputRef, autoResize);   // a box measured in a stand-in font kept the wrong height

  const send = useCallback((force = false) => {
    // Read directly from the DOM element to avoid stale-closure races
    // where paste + immediate Enter outrun React's render cycle
    const currentText = inputRef.current?.value ?? text;
    // WHY here and not in handleSubmit: Enter, global keys, the comments path and "Send anyway"
    // all call send() directly, so only this spot sees every send (independent review A1).
    // A refused send (pending prompt gate, disabled session) keeps the draft
    // in the input bar so the user's text isn't lost. `force` is the "Send
    // anyway" override, which re-enters here past the gate (see sendMessage).
    // WHY guard here, not only on the button: Enter, form submit, global keys,
    // and the pending-prompt retry all reach this path. No override grants freshness.
    // a file still going to the other device (or failed) is not part of the message yet: Send waits until it is done or removed
    // WHY say so (2026-12-21): a chat still moving here (or a local model still starting) ignored Enter without a word.
    if (sendBlocked) {
      if (currentText.trim() || attachments.length) {
        noteSendRefused('chat-not-ready', sessionId);
        onToast?.('This conversation is not ready to send yet. Your message is still here.');
      }
      return;
    }
    // The chip itself shows the file sending or failed, so this one only logs.
    if (attachments.some((a) => a.upload)) { noteSendRefused('file-not-ready', sessionId); return; }
    if (!sendMessage(currentText, attachments, force)) return;
    // The message has gone, so the dictation behind it goes too. Without this,
    // sending mid-sentence sent the unsettled GREY words along with it AND left
    // them in the box, and the next thing the engine said re-typed the whole
    // utterance — so the user had to delete a copy of what they had just sent,
    // with the microphone still open. `cancel` emits nothing (the event contract
    // in voice-types.ts), so no late words can arrive after this either.
    // Found reviewing T9, 2026-09-05.
    setVoiceTail('');
    voiceBaseRef.current = '';
    if (voicePhaseRef.current !== 'idle') void voiceCancelRef.current();
    setText('');
    setAttachments([]);
    draftsRef.current.delete(draftKey); // Clear stored draft after sending
    clearRecoveryDraft(`composer:${draftKey}`);
    onCloseDrawer?.();
    // Reset height after clearing
    if (inputRef.current) inputRef.current.style.height = 'auto';
  }, [text, attachments, sendMessage, sendBlocked, onCloseDrawer, sessionId, draftKey, onToast]);

  // Keep sendRef pointing at the latest send so the global keydown handler
  // (which can't depend on send without thrashing the listener) stays current
  useEffect(() => { sendRef.current = send; }, [send]);

  // Leaving a chat counts as your next action there: its "can't do that now" notice is gone when you
  // come back (Destin, K-3: "auto-dismiss ... on next command"). Held-back notices stay (independent review A2).
  useEffect(() => () => { if (sessionId) chatNoticeUserActed(sessionId); }, [sessionId]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // A send puts this chat's strip notice away (Destin, K-1: "leaves once the question is answered or you send").
    // The terminal-touch branch below never reaches send(), so it clears there, once the send goes ahead.
    if (minimal && sessionId && !sendBlocked) {
      const val = inputRef.current?.value ?? text;
      // pty-worker auto-splits text+\r with a 600ms gap so Enter isn't
      // swallowed by Ink's paste buffer. No renderer-side setTimeout needed.
      // A false return means the connection is down: keep the draft (R2).
      if (window.claude.session.canSend?.() === false) {
        noteSendRefused('not-connected', sessionId);
        onToast?.('Not connected — your message is still here. Send it again when you reconnect.');
        return;
      }
      // A chat another device runs has no terminal here: the words stay in the box with a plain sentence instead of going to nothing.
      if (isWatchedChat(sessionId)) { noteSendRefused('other-device', sessionId); onToast?.(watchedNoticeText()); return; }
      clearChatNotice(sessionId);
      window.claude.session.sendInput(sessionId, val + '\r');
      clearRecoveryDraft(`composer:${draftKey}`);
      setText('');
      if (inputRef.current) {
        inputRef.current.value = '';
        inputRef.current.style.height = 'auto';
      }
    } else {
      send();
    }
  };

  const chipChoice = useChipChoice(textRef, setText, inputRef, sessionId, text);

  const handleAttachClick = useCallback(async () => {
    try {
      const paths = await window.claude.dialog.openFile();
      if (paths.length > 0) {
        addFiles(paths);
      }
    } catch (err) {
      // Card #134 round 4: the console line was the only trace; the person pressed Attach and nothing opened.
      announceFailed('open the file picker', err);
    }
  }, [addFiles]);

  const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
    if (!e.clipboardData || !isImageOnlyClipboard(e.clipboardData)) return;
    e.preventDefault();
    // WHY (card #134): a phone cannot reach the desktop's clipboard, so take the picture out of the paste itself.
    // Must happen before the first await: the browser empties clipboardData once the event ends. Desktop ignores it.
    const pastedFile = Array.from(e.clipboardData.items ?? []).find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile?.() ?? undefined;
    // Card #134 round 4: the clipboard said it held an image, so "nothing came back" or a rejection is a real failure to
    // attach it (it used to vanish with no word). A successful save attaches it exactly as before.
    try {
      const saved = await window.claude.dialog.saveClipboardImage(pastedFile);
      if (saved) addFiles([saved]); else if (saved !== undefined) announceFailed('attach the pasted image');
      // undefined = nothing to attach (phone without a readable picture, or an upload that already announced its refusal): silent.
    } catch (err) { announceFailed('attach the pasted image', err); }
  }, [addFiles]);

  // WHY (decisions "Applied from earlier rules"): a file dragged in gets the session-tab drop
  // highlight. Only drags carrying Files light it (a session pill carries none); the depth
  // counter absorbs the enter/leave pairs each child fires mid-drag.
  const [fileDragOver, setFileDragOver] = useState(false);
  const fileDragDepth = useRef(0);
  const carriesFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!carriesFiles(e)) return;
    fileDragDepth.current += 1;
    setFileDragOver(true);
  }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!carriesFiles(e)) return;
    fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
    if (fileDragDepth.current === 0) setFileDragOver(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    fileDragDepth.current = 0;
    setFileDragOver(false);
    // WHY: Electron removed File.path, so on desktop a dropped file's path comes from the preload's
    // webUtils bridge (dialog.pathForFile). Remote/Android have no such bridge and fall back to the
    // old File.path read, which behaves exactly as before there.
    const pathForFile = window.claude?.dialog?.pathForFile;
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => (pathForFile ? pathForFile(f) : (f as any).path) as string)
      .filter(Boolean);
    if (paths.length > 0) addFiles(paths);
  }, [addFiles]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  textRef.current = text;

  return (
    <div
      // select-none: the composer's chrome (buttons, the placeholder/mirror
      // layer, attachment chips) is not highlightable or copyable (Destin,
      // 2026-09-10). The textarea itself stays selectable: globals.css
      // re-enables text fields.
      // `relative` holds the file-drag highlight below (nothing else positions against it).
      ref={barRef}
      className="input-bar-container relative shrink-0 select-none"
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
    >
      {/* The session-tab drop highlight's own look (SessionDropZone.tsx): dashed accent
          outline over a faint accent tint. No label — the drop needs no words here. */}
      {fileDragOver && (
        <div aria-hidden="true" data-file-drop-highlight className="absolute inset-0 z-10 rounded-2xl outline-dashed outline-2 -outline-offset-2 outline-accent/70 bg-accent/10 pointer-events-none" />
      )}
      {/* Terminal view (minimal) renders the Esc/Tab/Ctrl/arrow helper row in
          the same slot QuickChips occupies in chat view, so both modes share
          the same "pill row above input bar" visual inside one container. */}
      {minimal && <TerminalToolbar sessionId={sessionId} />}
      {chipChoice.strip}
      {!minimal && !compact && <QuickChips onChipTap={chipChoice.onChip} />}

      {attachments.length > 0 && (
        <div className="scroll-mask-x flex gap-2 px-3 py-2 overflow-x-auto">
          {/* Design C (Destin, 2026-08-27, ledger P-19): a 128×96 card with a
              real preview — picture, RENDERED markdown, or mono text — the name
              in a strip along the bottom, and the ✕ always visible. The card
              itself lives in AttachmentChip.tsx; the mock-up page renders the
              same component so the two cannot drift. */}
          {attachments.map((att) => (
            <AttachmentChip
              key={att.local ?? att.path}
              path={att.path}
              name={att.name}
              previewPath={att.local}
              upload={att.upload ? (att.upload.state === 'failed' ? { state: 'failed', message: att.upload.message, onRetry: () => retryUpload(att.local as string) } : att.upload) : undefined}
              onRemove={() => removeAttachment(att.path)}
            />
          ))}
        </div>
      )}

      {/* Where a phone's copy of the conversation stands (reconnecting, catching up…): the same band, above the others —
          it is about the whole conversation. Chat view only, as when it was a row under the header. */}
      {connection && view !== 'terminal' && <ConnectionStrip sessionId={sessionId} {...connection} />}
      {/* Destin, watching deck W-6..W-9 / chats-3 O-2: the thin strip for a chat another device runs (offline, not sent, update needed). Nothing unless the Mesh is on and the chat is watched. */}
      {view !== 'terminal' && <MeshWatchStripGate sessionId={sessionId} />}
      {view !== 'terminal' && <MeshCopyStripGate sessionId={sessionId} />}
      {/* A model chosen at setup that is still downloading (first-run local
          models, Q-4/Q-7): the same thin band, above the box. */}
      <NativeStartupNotice sessionId={sessionId} enabled={provider === 'native'} />
      {/* This chat's own notice (held-back send, can't do that here, a command that failed): chat-notice-store.ts. */}
      <ChatNoticeStrip sessionId={sessionId} chatVisible={view !== 'terminal'} />
      {!minimal && <LocalModelDownloadStrip sessionId={sessionId} />}
      {/* Feedback B: the app's thin status band, above the box, while listening. */}
      {voiceListening && voiceStyle.feedback === 'strip' && (
        <div className="px-2 sm:px-3 pb-1.5">
          <VoiceListeningStrip level={voice.level} seconds={voice.seconds} micSilent={voice.micSilent} onStop={() => { void voice.stop(); }} />
        </div>
      )}
      <div className="px-2 sm:px-3 pb-1 sm:pb-1.5">
        <form ref={formRef} onSubmit={handleSubmit} className="flex items-center gap-1.5 sm:gap-2 bg-inset rounded-xl px-2 sm:px-3 py-2">
          <BrailleBurst
            onTrigger={handleAttachClick}
            disabled={disabled}
            className="shrink-0 text-fg-dim hover:text-fg disabled:opacity-30 transition-colors"
            title="Attach file"
          >
            <AttachIcon className="w-5 h-5" />
          </BrailleBurst>
          {extraTool}
          {/* WHY `onOpenDrawer`: the skills drawer belongs to the main window. The buddy's compact bar has no drawer to
              open, and drew a compass that did nothing when pressed. */}
          {!minimal && (!compact || onOpenDrawer) && (
            <BrailleBurst
              onTrigger={() => onOpenDrawer?.(false)}
              disabled={disabled}
              className="shrink-0 text-fg-dim hover:text-fg disabled:opacity-30 transition-colors"
              title="Browse skills"
            >
              <CompassIcon className="w-5 h-5" />
            </BrailleBurst>
          )}
          <div className="scroll-mask-y scroll-mask--follow relative flex-1">
            {/* Feedback C: meter and clock in the empty line, gone once words arrive. */}
            {voiceListening && voiceStyle.feedback === 'placeholder' && !text && !voiceTail && (
              <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 flex items-center gap-2 text-sm text-fg-muted">
                <span>Listening</span>
                <VoiceMeter level={voice.level} seconds={voice.seconds} />
              </div>
            )}
            {/* Mirror layer: renders the same text behind the transparent
                textarea, with keyword spans that animate via CSS. aria-hidden
                because the textarea still owns the accessible value. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 overflow-hidden"
            >
              <div
                ref={mirrorContentRef}
                // input-bar-mirror-content: lets the ≤768px media query bump
                // this div's font-size to 16px so it stays in lockstep with
                // the textarea (which is already forced to 16px to prevent
                // iOS auto-zoom). Without this, narrow windows and Android
                // rendered the mirror at 14px while the caret was placed
                // for 16px text — characters drifted off the caret.
                className="input-bar-mirror-content text-sm text-fg leading-snug whitespace-pre-wrap break-words"
              >
                {/* Reference tokens ride as invisible markers in `text` (see
                    compose-ref.ts) — split them out here and draw a real pill
                    in their place; plain-text runs keep the existing keyword
                    treatment. Pills opt back into pointer events individually
                    (their × and jump-click) despite this layer's pointer-events-none. */}
                {splitDraftTokens(text).map((seg, i) => (
                  seg.type === 'token'
                    ? <DraftChip key={`tok-${i}`} tokenKey={seg.key} label={seg.label} hovered={hoverChipKey === seg.key} />
                    : <FlowingKeywordsText key={`t-${i}`} text={seg.value} />
                ))}
                {voiceTail && <span className="text-fg-muted">{voiceTail}</span>}
                {/* Zero-width char keeps a trailing newline visible in the mirror */}
                {'\u200B'}
              </div>
            </div>
          <textarea
            ref={inputRef}
            value={text + voiceTail}
            rows={1}
            // Disable spellcheck — with transparent text + mirror overlay, the
            // red/blue squiggles render on top of the mirror and look like bugs.
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            // Only does work while the draft actually holds a chip.
            onMouseMove={text.includes('⦃') ? (e) => updateChipHover(chipKeyAt(e.clientX, e.clientY)) : undefined}
            onMouseLeave={hoverChipKey ? () => updateChipHover(null) : undefined}
            onClick={text.includes('⦃') ? (e) => {
              const key = chipKeyAt(e.clientX, e.clientY);
              const ref = key ? draftRef(key) : null;
              if (ref) jumpToRef(ref, openFile);
            } : undefined}
            onScroll={(e) => {
              if (mirrorContentRef.current) {
                mirrorContentRef.current.style.transform = `translateY(${-e.currentTarget.scrollTop}px)`;
              }
            }}
            onChange={(e) => {
              const val = e.target.value;
              // Typing is "your next action" (Destin, K-3): a can't-do-that notice leaves; a held-back one stays.
              if (sessionId) chatNoticeUserActed(sessionId);
              if (minimal && sessionId && consumeCtrlLetter(sessionId, text, val)) return;   // a held Ctrl: sent as Ctrl+letter
              // Typing while the mic is open ends dictation, and EVERYTHING in the
              // box stays — including the grey, still-being-reconsidered words.
              //
              // Fix (whole-branch review F4): this comment used to say the grey
              // words were dropped, which is the opposite of what happens. The
              // textarea's value is the solid text plus the grey tail, so a
              // keystroke arrives as all of it plus the new character, and the
              // line below promotes the lot to solid. That is the RIGHT behaviour
              // — words the user watched appear must not vanish when they reach
              // for the keyboard — but the comment claiming otherwise would have
              // sent the next session "fixing" it in the wrong direction.
              if (voice.phase !== 'idle') { void voice.cancel(); setVoiceTail(''); }
              setText(val);
              // Detect "/" typed as first character — open drawer in search mode
              if (val === '/' && text === '') {
                onOpenDrawer?.(true);
                onDrawerSearch?.('');
              } else if (val.startsWith('/') && text.startsWith('/')) {
                // Continue updating drawer filter as user types after "/"
                onDrawerSearch?.(val.slice(1));
              } else if (!val.startsWith('/') && text.startsWith('/')) {
                // User deleted the "/" — close the drawer
                onCloseDrawer?.();
              }
            }}
            onKeyDown={(e) => {
              // A reference pill rides as an invisible plain-text marker with
              // a real pill drawn over it by the mirror layer above —
              // Backspace or Delete right at its edge must remove the WHOLE
              // marker in one keystroke, not nibble it into a corrupt
              // fragment one invisible character at a time.
              const ta = e.currentTarget;
              if (ta.selectionStart === ta.selectionEnd) {
                const pos = ta.selectionStart ?? 0;
                const ranges = draftTokenRanges(text);
                if (e.key === 'Backspace' || e.key === 'Delete') {
                  const hit = ranges.find((r) => (e.key === 'Backspace' ? r.end === pos : r.start === pos));
                  if (hit) {
                    e.preventDefault();
                    setText(text.slice(0, hit.start) + text.slice(hit.end));
                    requestAnimationFrame(() => ta.setSelectionRange(hit.start, hit.start));
                    return;
                  }
                }
                // Arrow keys step over a chip in one press — it is one
                // object, and stepping into it would only be snapped back out
                // by onSelect, leaving the caret stuck at its edge.
                if (!e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                  const hit = ranges.find((r) => (e.key === 'ArrowLeft' ? r.end === pos : r.start === pos));
                  if (hit) {
                    e.preventDefault();
                    const to = e.key === 'ArrowLeft' ? hit.start : hit.end;
                    ta.setSelectionRange(to, to);
                    return;
                  }
                }
              }
              // Hold Space anywhere in the box = walkie-talkie (see spaceHoldTimer).
              if (e.key === ' ' && !minimal) {
                // Already talking: the space bar belongs to the microphone.
                if (spaceHeld.current) { e.preventDefault(); return; }
                // A hold is already counting down, so this is the keyboard
                // repeating itself — swallowed WITHOUT asking the event whether
                // it is a repeat, which is the question that made this a gamble.
                if (spaceHoldTimer.current !== null) { e.preventDefault(); return; }
                if (voiceCanStart) {
                  // Type nothing yet. Either the hold matures and this was never
                  // meant to be a space, or it does not and the space goes in
                  // below — in the right place, exactly once.
                  e.preventDefault();
                  spaceHoldTimer.current = window.setTimeout(() => {
                    spaceHoldTimer.current = null;
                    spaceHeld.current = true;
                    startVoice();
                  }, SPACE_HOLD_MS);
                  return;
                }
              }
              // Any other key while a hold is counting down means the user was
              // typing, not reaching for the microphone. The swallowed space goes
              // in BEFORE this key does.
              if (spaceHoldTimer.current !== null && e.key !== ' ') {
                cancelSpaceHold();
                commitPendingSpace();
              }
              // Enter sends, Shift+Enter inserts newline
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                // Enter while the mic is open STOPS it and sends nothing: the
                // words wait in the box and a second Enter sends them, exactly
                // as if they had been typed (deck V-6, contract R3).
                //
                // WHY the guard is here and in the window-level handler above,
                // and NOT inside send(): the Send button submits the form
                // through send(), and so does the "Send anyway" retry after a
                // blocked send. A guard inside send() would silently turn both
                // of those into a stop — a button that says Send and doesn't.
                if (voiceListening) { void voice.stop(); return; }
                // WHY !sendBlocked: the touch-terminal path types straight into the terminal, so the same
                // freshness fence applies there; send() is what refuses, and says so.
                if (minimal && sessionId && !sendBlocked) {
                  // WHY ask canSend first (error inventory 2026-09-10, false message 6):
                  // this branch sent and cleared unconditionally. Over remote access
                  // session:input is refused while the connection is down, so the box
                  // emptied as if the line had gone through and the words were lost.
                  // Same check, same sentence as the composer's own send path.
                  if (window.claude.session.canSend?.() === false) {
                    noteSendRefused('not-connected', sessionId);
                    onToast?.('Not connected — your message is still here. Send it again when you reconnect.');
                    return;
                  }
                  // Terminal mode: send text + Enter directly to PTY.
                  // pty-worker auto-splits text+\r with a 600ms gap so Ink
                  // sees Enter as a distinct keystroke after paste commits.
                  const val = inputRef.current?.value ?? text;
                  if (isWatchedChat(sessionId)) { noteSendRefused('other-device', sessionId); onToast?.(watchedNoticeText()); return; }
                  window.claude.session.sendInput(sessionId, val + '\r');
                  clearRecoveryDraft(`composer:${draftKey}`);
                  setText('');
                  if (inputRef.current) {
                    inputRef.current.value = '';
                    inputRef.current.style.height = 'auto';
                  }
                } else {
                  send();
                }
              }
            }}
            onKeyUp={(e) => {
              if (e.key !== ' ') return;
              // Let go before the hold matured: that was a space, not a walkie-
              // talkie. This is the only place a held space ever becomes text.
              const wasPending = cancelSpaceHold();
              releaseSpaceHold();
              if (wasPending) commitPendingSpace();
            }}
            // The box losing focus mid-hold ends the hold too — see
            // releaseSpaceHold. (The idle-unfocus timer below cannot trip this:
            // a held key repeats, and every repeat resets that timer.)
            onBlur={releaseSpaceHold}
            onPaste={handlePaste}
            // WHY unconditional (Destin, 2026-09-10): "replace any direct references to
            // 'claude' with 'the assistant' … and make sure they work with native
            // sessions". This was provider-conditional — "Message Claude…" on a PTY
            // session, "your assistant" on a native one — which was right under the older
            // policy and is superseded: the app is the product, and which model is behind
            // it is a setting. Product names still stay (utils/assistant-name.ts).
            placeholder={disabled ? 'Waiting for approval...' : voiceListening ? (voiceStyle.feedback === 'placeholder' ? '' : 'Listening…') : 'Message your assistant...'}
            disabled={disabled}
            // Text color is transparent so the mirror div behind it shows
            // through (with animated keyword spans). caret-color keeps the
            // cursor visible. Selection highlight still renders from the
            // browser. Placeholder uses its own color token so it's unaffected.
            // Fix: Chromium's UA default font-family for <textarea> is
            // monospace, which makes glyph widths diverge from the sans-font
            // mirror div behind it — the caret drifts ahead of the visible
            // keyword text as you type, and selection reveals a second copy
            // of the text. Inherit font metrics from the parent so both
            // layers measure identically.
            style={{ caretColor: 'var(--fg)', fontFamily: 'inherit', letterSpacing: 'inherit', cursor: hoverChipKey ? 'pointer' : undefined }}
            // break-words makes the textarea wrap long URLs/paths at the same
            // character position as the mirror (which also has break-words).
            // Without this, textarea used Chromium's default algorithm and
            // picked slightly different break points — every subsequent line's
            // offset compounded, so the caret drift got worse the longer the
            // message. Both layers now use overflow-wrap: break-word.
            className="input-bar-textarea scroll-mask-source scrollbar-none relative block w-full bg-transparent text-sm text-transparent placeholder-fg-muted outline-none disabled:opacity-50 resize-none leading-snug p-0 m-0 align-middle break-words"
          />
          </div>
          {/* Task 10: stop control moved here from ChatView (beside the
              ThinkingIndicator) per Destin's placement ruling — immediately
              left of send, same size="icon" scale, shrink-0 so it doesn't
              squeeze the textarea.
              `visible` is useStreamingGate(sessionId) — "a turn is in flight
              and has not ENDED". It is NO LONGER `isThinking &&
              attentionState === 'ok'` (that stale wording was corrected here
              on 2026-08-16): the button deliberately stays through the amber
              stall warning and the red parked card, because those turns are
              still running and that is precisely when a user with no ESC key
              needs a way out. See useStreamingGate.ts. */}
          {/* Voice prompting: the mic sits where the eye already goes to
              send. Hidden entirely when the host has no speech engine
              (remote browser, older builds) and in terminal view. */}
          {/* WHY a group: Destin asked for the mic "a smidge closer to the stop button"
              (live deck L-2, 2026-09-10). gap-1 inside the pair tightens only that
              space; Send keeps the form's own gap. Rendered only when one of them shows,
              because an empty flex child would still claim a gap in the row. */}
          {((!minimal && voice.supported) || showStop) && (
          <div className="flex items-center gap-1 shrink-0">
          {!minimal && voice.supported && (
            <VoiceButton
              phase={voice.phase}
              readiness={voice.readiness}
              level={voice.level}
              seconds={voice.seconds}
              error={voice.error}
              notice={voice.notice}
              disabled={disabled}
              onStart={startVoice}
              onStop={() => { void voice.stop(); }}
              onDownload={() => { void voice.download(); }}
              onRecheck={() => { void voice.recheck(); }}
              onClearError={voice.clearError}
              onReady={() => onToast?.('Voice is ready — tap the mic to talk.')}
            />
          )}
          <StopButton sessionId={sessionId} provider={provider} visible={showStop} live={stopLive} />
          </div>
          )}
          {/* The app's most-used control. Geometry is unchanged — 28x28 is exactly
              what size="icon" emits — and it keeps `bg-accent`, which matters:
              community packs style the send button through `.bg-accent` (Halftone's
              custom_css glow), so a variant without that class would silently drop
              their glow. What changes: a real hover (hover:brightness-110 is
              imperceptible on Light/Creme's near-black accent) and a focus ring.
              disabled:opacity-30 is kept deliberately — it is dimmer than the
              primitive's 50%, because an un-sendable composer should read as clearly
              inert rather than merely faded. */}
          <Button
            type="submit"
            size="icon"
            aria-label="Send message"
            disabled={disabled || sendBlocked || attachments.some((a) => a.upload) || (!minimal && !text.trim() && attachments.length === 0)}
            className="shrink-0 disabled:opacity-30"
          >
            <svg className="w-4 h-4 text-on-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M12 5l7 7-7 7" />
            </svg>
          </Button>
        </form>
      </div>
    </div>
  );
});

export default InputBar;

/** A reference chip in the composer's mirror layer. It draws EXACTLY the
 *  token's characters — brackets and key transparent, the label on a chip
 *  fill — so it takes the same width as the (transparent) textarea text
 *  above it and the caret lines up (compose-ref.ts "Draft tokens"). Colour
 *  and vertical padding only: horizontal padding or a border would change
 *  the width and bring the drift back, so the edge is an inset box-shadow and
 *  the invisible brackets act as the side padding. Styled after TagChip (the
 *  app's chip: a tinted fill, a stronger tinted edge, the text in the theme's
 *  own colour), in the accent. */
function DraftChip({ tokenKey, label, hovered }: { tokenKey: string; label: string; hovered: boolean }) {
  return (
    <span
      data-draft-chip={tokenKey}
      className="rounded-sm py-0.5 text-fg"
      style={{
        // Deeper fill while hovered — the same cue as the sent chip (TokenPill).
        backgroundColor: `color-mix(in srgb, var(--accent) ${hovered ? 36 : 22}%, transparent)`,
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 50%, transparent)',
        boxDecorationBreak: 'clone',
        WebkitBoxDecorationBreak: 'clone',
      }}
    >
      <span className="text-transparent">{'⦃'}{tokenKey}</span>
      {label}
      <span className="text-transparent">{'⦄'}</span>
    </span>
  );
}
