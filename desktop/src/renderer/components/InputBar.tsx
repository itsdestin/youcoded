import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useImperativeHandle, forwardRef, useContext, useSyncExternalStore } from 'react';
import { mayTakeFocus } from '../hooks/use-focus-composer-after-switch';
import { globalShortcutsBlocked } from '../utils/shortcut-gate';
import { announce, announceFailed } from '../utils/announce';
import { NARROW_VIEWPORT_QUERY } from '../hooks/use-narrow-viewport';
import { useChatDispatch } from '../state/chat-context';
import QuickChips from './QuickChips';
import { useToastClearance } from '../hooks/useToastClearance';
import { useChipChoice } from './ChipChoiceStrip';
import { createQueueDraft } from '../state/queue-draft';
import { readQueueTransferDraft, saveQueueTransferDraft, updateQueueTransferDraft } from '../state/queue-transfer-storage';
import { isWatchedChat, useIsWatchedChat, watchedNoticeText } from '../state/watch-state';
import { useWatchedFiles, chipsFor, restoreChips, settledPaths, type ComposerAttachment } from './mesh/use-watched-files';
import TerminalToolbar, { consumeCtrlLetter } from './TerminalToolbar';
import { Button } from './ui';
import { AttachmentChip } from './AttachmentChip';
// "@" file list and long-paste card (both self-contained; this file only hands them the box).
import { useFileMention } from './composer/use-file-mention';
import { useLongPaste } from './composer/use-long-paste';
import { PastedTextDialog } from './composer/PastedTextDialog';
import { isPastedTextPath, PASTED_TEXT_LABEL } from '../../shared/pasted-text';
import { rememberPastedText, inlinePastedText } from '../state/pasted-text-store';
import { ScreenMark, useScreenOpen } from '../shoot-mode';
import { MeshCopyStripGate, MeshUpdateOthersGate, MeshWatchStripGate } from './mesh/mesh-gate';
// Reference tokens ride INSIDE the draft as invisible markers, with a pill drawn over each by the mirror layer
// below (why: compose-ref.ts header).
import { makeDraftToken, splitDraftTokens, draftTokenRanges, expandDraftTokens, draftRef, dispatchRefHover, jumpToRef, type ComposeRef } from './context-menu/compose-ref';
import { useOpenFilepath } from '../hooks/useOpenFilepath';
import { installChatRefHighlight } from './context-menu/chat-ref-highlight';
import { COMPOSE_INSERT, type ComposeInsert } from './context-menu/compose-insert';
import { AttachIcon, CompassIcon } from './Icons';
import { VoiceButton, VoiceListeningStrip, VoiceMeter, VoiceStyleContext } from './VoiceButton';
import { LocalModelDownloadStrip } from './LocalModelDownloadStrip';
import { NativeStartupNotice } from './NativeStartupNotice';
import { ClaudeInstallNotice } from './ClaudeInstall';
import { ChatNoticeStrip } from './ChatNoticeStrip';
import { chatNoticeUserActed, clearChatNotice } from '../state/chat-notice-store';
import { ConnectionStrip, type ConnectionStripProps } from './ConnectionStrip';
import { useRemeasureOnFontOrWidth } from '../hooks/use-remeasure-on-font-or-width';
import { useNativeStartup } from '../hooks/use-native-startup';
import { getNativeStartup } from '../state/native-startup-store';
import { nativeStartupBlocked } from '../../shared/native-startup';
import { useComposerVoice } from './composer/use-composer-voice';
import { useComposerRecording } from '../recording/useComposerRecording';
import { stripWrittenCopies } from '../recording/copy';
import { RecordingStrip } from '../recording/RecordingStrip';
import type { DrawerKey } from '../state/drawer-filter-store';
import { usePopupOpen } from '../hooks/use-esc-close';
import BrailleBurst from './BrailleBurst';
import FlowingKeywordsText from './FlowingKeywords';
import StopButton from './StopButton';
import { isTypingTarget, isInteractiveTarget } from '../utils/is-typing-target';
import { SEND_HELD_BACK, commandNeedsEmptyBox } from '../utils/notice-words';
// Central slash-command router. All /-prefixed messages flow through here
// so interception is consistent between typed input and drawer selection.
import { dispatchSlashCommand, type ViewMode } from '../state/slash-command-dispatcher';
import { noteThemeBuild } from '../state/theme-context';
import { runNativeSlashAction, routeSlashResult } from '../state/native-slash-actions';
import { isAgyUsageCard, isAppCommandInAgyChat } from '../state/agy-slash-commands';
import type { UsageSnapshot } from '../state/chat-types';
import { sendBlock, hasPendingInteraction, pendingInteractionRefusalCopy, waitForMessageBox } from '../state/pty-input-gate';
import { buildOutgoingMessage } from './outgoing-message';
import { sendToClaudeCode, sendToNative, putWordsBack, retainFailedOutgoing, typeIntoTerminal, canDrawSendNow, RESTORE_UNSENT_EVENT, LATE_DELIVERED_EVENT } from '../state/submit-outgoing';
import { sendClaudeCommand } from '../state/claude-control';
import { noteSendRefused } from '../state/send-refusal-log';
import { AGY_COMMAND_EVENT } from '../state/agy-side-feed';
import { clearRecoveryDraft } from '../state/draft-recovery';
import { registerComposer, mergeWords, draftKeyOf } from '../state/chat-draft';
import { joinDrafts, offerMovingDraft, readComposerDraft, writeComposerDraft, tokenizeComposeRefs } from './composer-draft-recovery';
import { optimisticScreen, connected } from '../state/pending-action';
import { NOT_CONNECTED_DRAFT_KEPT } from '../state/not-connected';
import { reportSendFailure } from '../state/native-send-copy';
import { raiseCommandNotHere, raiseNotice } from '../state/raise-notice';
import type { ClaudeAlias } from '../../shared/model-ids';
import type { SessionProvider } from '../../shared/types';
import { isClaudeCode } from '../../shared/session-capabilities';
import { useStoppableCompaction, useStreamingGate, useTurnIsWorking } from '../hooks/useStreamingGate';
import { isAndroid } from '../platform';
import { isImageOnlyClipboard } from './composer-clipboard';
import { usePendingUploads } from './composer/use-pending-uploads';
import { useDraftSync } from './composer/use-draft-sync';
import { takeFirstMessage, useFirstMessagePending, isPastTabId, peekFirstMessage, type HeldMessage } from '../state/past-chat-reader';
import { usePendingPromptActive } from '../state/startup-dialog-store';
import { subscribeScreenInputBlocks, getScreenInputBlock } from '../state/screen-input-store';
import { newSendId } from '../state/send-ids';

// Keys that move the cursor or edit what is typed. Up, Down, Home and End stay with chat scrolling.
const isEditingKey = (e: KeyboardEvent): boolean => {
  if (e.altKey) return false;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Delete') return true;
  return (e.ctrlKey || e.metaKey) && ['a', 'c', 'x', 'z', 'y'].includes(e.key.toLowerCase());
};

export interface InputBarHandle {
  queueDraftSnapshot: () => import('../state/queued-edit-actions').QueueDraftSnapshot;
  fillQueuedDraftIfCurrent: (before: import('../state/queued-edit-actions').QueueDraftSnapshot, text: string, files: string[]) => boolean;
  /** Empties a "/" search after its command was picked from the list. Anything else in the box, and attached files, stay. */
  clearSlashSearch: () => void;
  clearLoneSlash: () => void;
  /** The saved copy's box gives way to this one (saved-chat/): its words, its cursor, and whether they were already sent. */
  takeOver: (from: import('../saved-chat/saved-chat').TakenOver) => void;
  // Queue edits check the live draft before taking ownership; initialInput is one-shot.
  /** True when the composer holds typed words or attached files. */
  hasDraft: () => boolean;
  /** Take focus after the user switched session — only when that is safe (see the method). `asked`: the person
   *  pressed a button for this box, so focus still on a button is taken too (never out of a field or a page). */
  focusAfterSwitch: (asked?: boolean) => void;
  /** `comingHere`: the chat is moving from another computer to this one, so every file is named where it is HERE, including one still being sent there. */
  readDraftPayload: (sessionId?: string, comingHere?: boolean) => { text: string; attachments: string[] };
  /** A watched tab's chat now runs on this computer: its box names every file where it is here. */
  filesAreHere: (sessionId: string) => void;
  /** True while a chip of this tab's draft is still uploading or failed: such a chip is not carried by readDraftPayload, so a caller that would close the tab must wait (project-copy switch). */
  hasUnsettledAttachments: (sessionId?: string) => boolean;
  /** Carry text and attachments to an admitted session without submitting either. Joined with what is already in that box. */
  transferDraft: (fromId: string, toId: string) => void;
  /** The chat left for another window. `moved`: its unsent words went with it, so this box forgets them. */
  releaseDraft: (sessionId: string, moved: boolean) => void;
  /** Put a message that could not go out back in this chat's box, ahead of anything typed there since; the chat need not be on screen. */
  returnToDraft: (sessionId: string, text: string, files: string[]) => void;
  /** The same for a chat whose tab is about to go, for when it is opened again. */
  keepAfterEnd: (sessionId: string, text: string, files: string[]) => void;
  /** Add what another app shared, after anything already typed there. No focus: a phone would raise its keyboard. */
  addShared: (sessionId: string, text: string, files: string[]) => void;
  /** Replace and focus; caller must check hasDraft() first. `files` (sent-form text then) come back as chips. */
  fillDraft: (text: string, files?: string[]) => void;
}

interface Props {
  sessionId: string;
  disabled?: boolean;
  /** The hint a switched-off box shows. */
  disabledReason?: string;
  /** Keep the draft editable while refusing every submit path during a freshness check. */
  sendBlocked?: boolean;
  minimal?: boolean;
  compact?: boolean;                // NEW: hides QuickChips for buddy chat
  /** Floating notices sit above this bar. Default: every bar but a compact one. */
  toastClearance?: boolean;
  view?: ViewMode;                  // Current view mode — forwarded to dispatcher (e.g. /config behaves differently in terminal view)
  covered?: boolean;                // A full-screen page is over the chat, so this box cannot be seen
  onOpenDrawer?: (searchMode: boolean) => void;
  onCloseDrawer?: () => void;
  onDrawerSearch?: (query: string) => void;
  /** Keys for the open "/" list; true = it took the key, so the box does nothing with it. */
  onDrawerKey?: (key: DrawerKey) => boolean;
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
  onSendInstead?: (message: HeldMessage) => boolean | string;
  /** The chat is open but its assistant is still starting: a held first message waits for this to clear. */
  starting?: boolean;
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
  /** The chat's folder: what "@" lists. Absent = "@" is ordinary text. */
  folder?: string;
  /** Runtime backend of the active session. Native sessions have no PTY, so the
   *  send path routes through native:send instead of the PTY paste machinery. */
  provider?: SessionProvider;
  /** A phone's connection state, drawn as a band above the box (ConnectionStrip). Never set on the computer's own window. */
  connection?: Omit<ConnectionStripProps, 'sessionId'>;
}

// isImage no longer drives the chip (AttachmentChip derives the preview kind
// from the path itself) — it stays because the slash-command dispatcher's
// `files` type still carries it.
type Attachment = ComposerAttachment;
const settled = settledPaths;


const InputBar = forwardRef<InputBarHandle, Props>(function InputBar({ sessionId, disabled, disabledReason = 'Waiting for approval...', sendBlocked: externalSendBlocked, minimal, compact, toastClearance, view, covered, onOpenDrawer, onCloseDrawer, onDrawerSearch, onDrawerKey, onResumeCommand, getUsageSnapshot, onOpenPreferences, onToast, onSendBlocked, onSendInstead, starting, getSessionState, onOpenModelPicker, onModelSwitchCommand, initialInput, initialAttachments, folder, provider, connection }, ref) {
  const startup = useNativeStartup(provider === 'native' ? sessionId : null);
  const sendBlocked = externalSendBlocked || nativeStartupBlocked(startup);
  const draftAuthority = useRef(createQueueDraft(sessionId));
  draftAuthority.current.session(sessionId);
  // WHY: crash recovery and queue checkout share the same synchronous draft authority;
  // restored text/files must block a late edit response just like newly typed input.
  // WHY the draft KEY, not the tab id (state/chat-draft.ts): a chat's tabs share one draft, so the words are stored and read under the key.
  const draftKey = draftKeyOf(sessionId);
  const [text, setTextState] = useState(() => readComposerDraft(`composer:${draftKey}`)?.text ?? '');
  const [attachments, setAttachmentsState] = useState<Attachment[]>(() => chipsFor(readComposerDraft(`composer:${draftKey}`)?.attachments ?? []));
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

  const saved = useDraftSync(draftKey, covered, (d) => { setText(d.text); setAttachments(chipsFor(d.attachments)); });

  const textRef = useRef('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const recordingRef = useRef(false);
  const {
    voice, voiceTail, setVoiceTail, voiceBaseRef, startVoice, voiceListening, voiceListeningRef, voiceStopRef, voicePhaseRef, voiceCancelRef,
    releaseSpaceHold, holdingSpace, onSpaceKeyDown, onOtherKeyDown, onSpaceKeyUp, endDictation, dropHeldWrites,
  } = useComposerVoice({ setText, textRef, inputRef, recordingRef });
  // Where the listening feedback lives (see VoiceStyle).
  const voiceStyle = useContext(VoiceStyleContext);
  // Recordings: the mic menu's Attach a recording; chats whose model cannot hear sound also get its written copy when the message goes.
  const { rec, withWrittenCopies, discardRecording } = useComposerRecording({ sessionId, provider, onToast, blocked: voice.phase !== 'idle', addToDraft: (id, path) => returnToDraftRef.current(id, '', [path]), addAttachment: (a) => { saved.sync(); setAttachments((cur) => (cur.some((x) => x.path === a.path) ? cur : [...cur, a])); } });
  const recording = rec.phase !== 'idle';
  recordingRef.current = recording;
  // In terminal view on a computer, or under a full-screen page (`covered`), this box is off screen and its Stop
  // buttons with it: close the microphone, keeping what was said. A phone's terminal layout (`minimal`) still shows them.
  const offScreen = covered || (view === 'terminal' && !minimal);
  useEffect(() => {
    if (offScreen) { void voice.stop(); void rec.stop(); }
  }, [offScreen]); // eslint-disable-line react-hooks/exhaustive-deps -- once, as the box leaves the screen
  const formRef = useRef<HTMLFormElement>(null);
  // The scroll fade (grows to three lines, then scrolls under a fade) is CSS on the text's wrapper, not the
  // textarea: the visible text is the mirror layer behind a see-through textarea, so the fade must cover both
  // (a <textarea> paints no ::before/::after). The wrapper follows the textarea's scroll, and scroll padding
  // keeps the caret's line clear of the fade.
  // The mirror renders behind the transparent textarea so the keywords can flow with a gradient while typed.
  // The inner div is translateY'd to the textarea's scrollTop (more reliable across browsers than setting
  // scrollTop on a hidden-overflow element).
  const mirrorContentRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  // Notices sit above the chips and the box. One bar per window may say where: a page's chat pane is compact and sits
  // beside the main bar, and closing it would take the main bar's value with it.
  useToastClearance(barRef, toastClearance ?? !compact);
  const dispatch = useChatDispatch();
  // WHY: a primitive cached selector keeps streaming tokens from redrawing the
  // controlled textarea. An in-flight turn keeps Stop reachable even when stalled.
  const compacting = useStoppableCompaction(sessionId, provider);
  const replyRunning = useStreamingGate(sessionId);
  const showStop = replyRunning || compacting;
  // `showStop` keeps the button reachable through stalls and permission asks; `stopLive` animates it only while
  // the turn is really working.
  const turnWorking = useTurnIsWorking(sessionId);
  const stopLive = turnWorking || compacting;

  // Per-session draft store — keeps input text and attachments separate
  // across sessions so switching away and back preserves your draft.
  const draftsRef = useRef<Map<string, { text: string; attachments: Attachment[]; at: number }>>(new Map());
  const heldDraft = (id: string) => {
    const held = draftsRef.current.get(id);
    return held && saved.stillHeld(id, held.at) ? held : undefined;
  };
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
      const recovered=readQueueTransferDraft(sessionId);
      if(recovered&&draftAuthority.current.snapshot().empty){setText(tokenizeComposeRefs(recovered.text));setAttachments(chipsFor(recovered.files));}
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
      } else if (saved.changedElsewhere(prevKey)) {
        draftsRef.current.delete(prevKey); // another box's words are newer than these
      } else if (outgoingText || attachments.length > 0) {
        draftsRef.current.set(prevKey, { text: outgoingText, attachments, at: Date.now() });
        writeComposerDraft(`composer:${prevKey}`, { text: outgoingText, attachments: settled(attachments) });
      } else {
        draftsRef.current.delete(prevKey);
        clearRecoveryDraft(`composer:${prevKey}`);
      }
    } else {
      // the SAME tab was given a shared draft after it was shown (state/chat-draft.ts shareDraft already folded its own words into it): show that draft
      draftsRef.current.delete(prevKey);
    }
    // WHY: one box serves every chat, so dictation ends with the chat it was started in (the heard words are saved above).
    // Unconditional: cancel also calls off a mic that is still opening, and does nothing when idle.
    void voiceCancelRef.current();
    dropHeldWrites();
    setVoiceTail('');
    voiceBaseRef.current = '';
    // WHY: this commit still holds the outgoing state. Do not journal it under the incoming id.
    skipDraftSaveRef.current = true;
    const stored = readComposerDraft(`composer:${draftKey}`);
    const recovered=readQueueTransferDraft(sessionId);
    saved.note(draftKey);
    // Saved copy first, as draftOf does: the box beside a page may have typed here since.
    const held = heldDraft(draftKey);
    const restored = (stored ? { text: stored.text, attachments: restoreChips(stored.attachments ?? [], held?.attachments) } : held)
      ?? (recovered ? {text:tokenizeComposeRefs(recovered.text),attachments:chipsFor(recovered.files)} : undefined);
    setText(restored?.text ?? '');
    setAttachments(restored?.attachments ?? []);
    draftStorageSession.current=sessionId;prevSessionRef.current = sessionId;prevKeyRef.current = draftKey;
  // ESLint needs `--` before the reason; without it the whole trailing phrase is
  // parsed as part of the rule name and the directive silently does nothing.
  }, [sessionId, draftKey]); // eslint-disable-line react-hooks/exhaustive-deps -- intentionally reads text/attachments from refs

  useEffect(() => {
    if (skipDraftSaveRef.current) { skipDraftSaveRef.current = false; return; }
    writeComposerDraft(`composer:${draftKey}`, { text, attachments: settled(attachments) });
    saved.note(draftKey);
  }, [draftKey, text, attachments]); // eslint-disable-line react-hooks/exhaustive-deps -- `saved` only holds stable callbacks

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
    // A moved draft carries chips as reference markers.
    const shown = tokenizeComposeRefs(initialInput ?? '');
    setText(shown);
    // WHY: detach transfers only file paths, not stale window-local objects;
    // rebuild the same attachment chips without turning them into a send.
    if (initialAttachments?.length) setAttachments(chipsFor(initialAttachments));
    // Focus so the user can edit or submit immediately, caret at the end: what they type follows the message.
    requestAnimationFrame(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(shown.length, shown.length);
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
  const sendMessageRef = useRef<((message: string, files?: Attachment[], force?: boolean) => unknown) | null>(null);

  /** The unsent draft of any chat: the box itself for the one on screen, else what was saved when it was left.
   *  WHY draftKeyOf: tabs of one chat that moved between devices share one draft (state/chat-draft.ts). A file still uploading is not a path (settled). */
  const draftOf = (id: string): { text: string; attachments: string[] } => {
    const key = draftKeyOf(id);
    if (key === draftKey) return saved.sync() ?? { text: inputRef.current?.value ?? text, attachments: settled(attachments) };
    // Saved copy first: the box beside a page may have typed in that chat since this one last held it.
    const stored = readComposerDraft(`composer:${key}`);
    if (stored) return { text: stored.text, attachments: stored.attachments ?? [] };
    const held = heldDraft(key);
    return { text: held?.text ?? '', attachments: settled(held?.attachments ?? []) };
  };
  const putDraft = (id: string, draft: { text: string; attachments: string[] }): void => {
    const key = draftKeyOf(id);
    if (key === draftKey) { setText(draft.text); setAttachments(chipsFor(draft.attachments)); return; }
    draftsRef.current.set(key, { text: draft.text, attachments: chipsFor(draft.attachments), at: Date.now() });
    writeComposerDraft(`composer:${key}`, draft);
  };
  // The compact boxes (a page's chat pane) sit beside the main one and do not speak for the window.
  const draftOfRef = useRef(draftOf);
  draftOfRef.current = draftOf;
  useEffect(() => (compact ? undefined : offerMovingDraft((id) => draftOfRef.current(id), (id, words, files) => returnToDraftRef.current(id, words, files))), [compact]);
  /** A draft about to be changed. For the chat on screen that is the box's own words as of this moment: two changes can land between
   *  renders, and what the box shows may carry words still being heard, which must not be written in. */
  const draftToChange = (id: string): { text: string; attachments: string[] } =>
    id === sessionId ? saved.sync() ?? { text: textValue.current, attachments: filesValue.current.map((a) => a.path) } : draftOf(id);
  // Through a ref: a send that fails later must write by where the person is NOW, not where they were at Send.
  const returnToDraftRef = useRef<InputBarHandle['returnToDraft']>(() => {});
  returnToDraftRef.current = (id, words, files) => putDraft(id, joinDrafts({ text: tokenizeComposeRefs(words), attachments: files }, draftToChange(id)));
  // Words that were given back and have since gone after all (a skill started by "Try again") leave the box, or Enter
  // would run them twice. Only while the words are still exactly what is there; files that did not go with them stay.
  const takeBackRef = useRef<(id: string, words: string, sent: string[]) => void>(() => {});
  takeBackRef.current = (id, words, sent) => {
    const draft = draftToChange(id);
    if (draft.text === tokenizeComposeRefs(words)) putDraft(id, { text: '', attachments: draft.attachments.filter((p) => !sent.includes(p)) });
  };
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
      setText(shown); setAttachments(chipsFor(paths));
      if (inputRef.current) inputRef.current.value = shown;
      return true;
    },
    clearSlashSearch: () => { if (textValue.current.startsWith('/')) setText(''); },
    // A dismissed list leaves no stray "/" for the next message to start with.
    clearLoneSlash: () => { if (textValue.current === '/') setText(''); },
    // Read the LIVE DOM value, not the `text` closure (as send()'s currentText does): stale closure.
    hasDraft: () => (inputRef.current?.value ?? text).trim().length > 0 || filesValue.current.length > 0,
    // See hooks/use-focus-composer-after-switch.ts. Each refusal below is a case where taking focus would
    // surprise: touch (raises the keyboard), narrow screen, a dialog on top, an unusable box, or focus in
    // another field or editor. Focus on the pill just clicked, or on nothing, is replaced. No layout read.
    focusAfterSwitch: (asked) => {
      const el = inputRef.current;
      if (!el || disabled || el.disabled) return;
      if (isAndroid() || lastPointerWasTouch.current || window.matchMedia?.('(pointer: coarse)')?.matches === true
        || window.matchMedia?.(NARROW_VIEWPORT_QUERY)?.matches === true) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      const active = document.activeElement;
      if (active !== el && !mayTakeFocus(active, asked)) return;
      el.focus({ preventScroll: true });
    },
    hasUnsettledAttachments: (id = sessionId) => (draftKeyOf(id) === draftKey ? attachments : draftsRef.current.get(draftKeyOf(id))?.attachments ?? []).some((a) => !!a.upload),
    filesAreHere: (id) => {
      const key = draftKeyOf(id);
      const here = (list: readonly Attachment[]) => list.map((a) => (a.local ? { path: a.local, name: a.name, isImage: a.isImage } : a));
      if (key === draftKey) { setAttachments(here(attachmentsRef.current)); return; }
      const d = draftsRef.current.get(key);
      if (!d?.attachments.some((a) => a.local)) return;
      d.attachments = here(d.attachments);
      writeComposerDraft(`composer:${key}`, { text: d.text, attachments: settled(d.attachments) });
    },
    readDraftPayload: (id = sessionId, comingHere = false) => {
      const files = (list: readonly Attachment[]) => (comingHere ? list.map((a) => a.local ?? a.path) : settled(list));
      const key = draftKeyOf(id);
      if (key === draftKey) {
        const newer = saved.sync();
        return newer ?? { text: inputRef.current?.value ?? text, attachments: files(attachments) };
      }
      const stored = readComposerDraft(`composer:${key}`);
      const held = heldDraft(key);
      const list = stored ? restoreChips(stored.attachments ?? [], held?.attachments) : held?.attachments ?? [];
      return { text: stored?.text ?? held?.text ?? '', attachments: files(list) };
    },
    transferDraft: (fromId, toId) => {
      // WHY: draft storage is keyed to the visible tab, not the provider's
      // conversation ID. Admission changes that key without sending anything.
      // A chat's replacement tab already shares its draft (state/chat-draft.ts): nothing to move, and clearing the old key would delete it.
      if (draftKeyOf(fromId) === draftKeyOf(toId)) return;
      const draft = draftOf(fromId);
      if (draft.text.trim() || draft.attachments.length) putDraft(toId, joinDrafts(draft, draftOf(toId)));
      clearRecoveryDraft(`composer:${fromId}`);
      // WHY only for the chat on screen: the mark means "do not save this box under its old id when it is left". Set for a chat that is not
      // on screen it would wait, and swallow that chat's next draft.
      if (fromId === sessionId) movedDraftFromRef.current = fromId;
      draftsRef.current.delete(fromId);
    },
    keepAfterEnd: (id, words, files) => {
      const key = draftKeyOf(id);
      const next = joinDrafts({ text: tokenizeComposeRefs(words), attachments: files }, draftToChange(id));
      if (key !== draftKey) { putDraft(id, next); return; }
      // WHY not into the live box: it still shows this chat, and on moving on it saves what is on screen, which would
      // not yet hold these words. So they go to the saved copy, and the box is told to leave that copy alone.
      writeComposerDraft(`composer:${key}`, next);
      draftsRef.current.delete(key);
      movedDraftFromRef.current = sessionId;
    },
    releaseDraft: (id, moved) => {
      // WHY: a chat that comes back is filled again from what it brings, not from what was left here.
      consumedPrefillIds.current.delete(id);
      const draft = draftOf(id);
      if (!moved && (draft.text.trim() || draft.attachments.length)) return;
      draftsRef.current.delete(id);
      clearRecoveryDraft(`composer:${id}`);
      if (id === sessionId) movedDraftFromRef.current = id;
    },
    takeOver: ({ text: words, send: sendNow, next, focus }) => {
      const el = inputRef.current;
      if (words !== null) {
        const next = tokenizeComposeRefs(words);
        setText(next);
        if (el) el.value = next;
      }
      if (el && focus) { el.focus({ preventScroll: true }); el.setSelectionRange(focus.start, focus.end); }
      if (!sendNow) return;
      // After the words are committed. Anything that refuses a send refuses this one too and leaves them in the box.
      requestAnimationFrame(() => {
        sendRef.current();
        if (disabled && inputRef.current?.value.trim()) announce(`Your message wasn’t sent. ${disabledReason}`);
        // After the send has emptied the box, or behind the words it refused.
        if (next.trim()) setText((left) => (left.trim() ? `${left}\n\n${next}` : next));
      });
    },
    returnToDraft: (id, words, files) => returnToDraftRef.current(id, words, files),
    addShared: (id, words, files) => {
      const added = { text: words, attachments: files };
      if (id !== sessionId) { putDraft(id, joinDrafts(draftOf(id), added)); return; }
      saved.sync();
      // WHY the updater forms: a prefill from this same commit is in the refs but not yet on screen.
      if (words) setText((prev) => joinDrafts({ text: prev, attachments: [] }, added).text);
      addFiles(files);
    },
    // Same placement as the initialInput prefill above, so an edited queued message is ready to review/send.
    fillDraft: (sentText: string, paths?: string[]) => {
      // A native queued message with files comes back as words (sent form) + chips, so reference markers become
      // chips again. Files already in the box are kept, the restored ones added after.
      const draftText = paths?.length ? tokenizeComposeRefs(sentText) : sentText;
      setText(draftText);
      if (paths?.length) addFiles(paths);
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
  // The desktop terminal view and a full-screen page keep this box mounted but hidden: its keys are not its own there,
  // and Enter would send a draft nobody can see.
  const hiddenRef = useRef(false);
  hiddenRef.current = offScreen;
  // Read by the once-installed handler below: a waiting card owns Left and Right.
  const cardWaitingRef = useRef<() => boolean>(() => false);
  cardWaitingRef.current = () => {
    const chat = getSessionState?.(sessionId);
    return !!chat && hasPendingInteraction(chat);
  };
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // WHY logged, only with words in the box: an Enter that went nowhere used to leave no trace at all.
      const unsent = e.key === 'Enter' && !e.shiftKey && !!(inputRef.current?.value.trim() || attachmentsRef.current.length);
      if (disabled || hiddenRef.current) { if (disabled && unsent && !isTypingTarget(e.target as Element) && !isInteractiveTarget(e.target as Element)) noteSendRefused('box-disabled', activeSessionRef.current); return; }
      if (e.defaultPrevented) return;
      // isTypingTarget: covers INPUT/TEXTAREA and the CodeMirror editor (a
      // contenteditable DIV) — without it, every printable key typed in the
      // code editor yanks focus into the composer mid-word (spec §12.6).
      // WHY: a focused prompt/menu control owns Enter and arrows. Taking focus
      // here briefly moves it to the composer before that control can respond.
      if (isTypingTarget(e.target as Element) || isInteractiveTarget(e.target as Element)) return;
      // A popup holds focus: a letter typed at it must not jump to the box behind.
      if ((e.target as Element).closest?.('[role="dialog"]')) return;
      // Focus textarea for paste shortcuts so Ctrl+V lands in the input
      // even after the idle blur timer has unfocused it
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        inputRef.current?.focus();
        return;
      }
      // The idle unfocus must not cost the draft its cursor and undo keys. Not when something elsewhere is selected:
      // focusing the box would drop it, and Ctrl+C would copy nothing.
      if (isEditingKey(e)) {
        if (!textValue.current || popupOpen() || window.getSelection()?.toString()) return;
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && cardWaitingRef.current()) return;
        inputRef.current?.focus();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // With a popup open, Enter belongs to the popup: this listener runs first and would otherwise send the
      // draft behind it.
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

  // Unfocus the textarea after idle so global shortcuts (Shift, Shift+Space) work. Skipped wherever a soft
  // keyboard is in play: blurring dismisses it, and those shortcuts are physical-keyboard-only.
  // Not isAndroid() (a phone browser on remote access is not 'android') and not coarse-pointer alone (that
  // describes the PRIMARY pointer, "fine" on a touchscreen laptop with any mouse-like device, and can change
  // on docking). So each pause follows how the user last pointed: a finger or pen tap keeps focus, a
  // mouse/touchpad click or physical typing restores the unfocus (lastPointerWasTouch, above).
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
        // Never blur during a space-hold dictation: the hold releases on blur, and the key-repeat delay is a
        // system setting that can exceed this timer (or be off).
        if (holdingSpace()) return;
        // Beside a full-screen page the shortcuts this frees are off, and so is type-anywhere: a box that let
        // go there lost every later key, Enter included.
        if (globalShortcutsBlocked()) return;
        // Reading the "@" list is not idling: blurred, Enter and the arrows would act on the chat instead.
        if (mentionOpenRef.current) return;
        if (lastPointerWasTouch.current) return;
        // Nor on a "/..." line: its command list counts as a popup, so Enter would be ignored once the box let go.
        if (el.value.startsWith('/')) return;
        if (document.activeElement === el) el.blur();
      }, 750);
    };
    // A click in the box calls off a pending unfocus, or the cursor vanished just after being placed.
    const keepFocus = () => { if (idleBlurTimer.current) clearTimeout(idleBlurTimer.current); };
    el.addEventListener('pointerdown', keepFocus);
    el.addEventListener('keydown', resetTimer);
    el.addEventListener('input', resetTimer);
    el.addEventListener('paste', resetTimer);
    return () => {
      window.removeEventListener('pointerdown', notePointer, true);
      el.removeEventListener('pointerdown', keepFocus);
      el.removeEventListener('keydown', resetTimer);
      el.removeEventListener('input', resetTimer);
      el.removeEventListener('paste', resetTimer);
      if (idleBlurTimer.current) clearTimeout(idleBlurTimer.current);
    };
  }, []);

  const watched = useWatchedFiles({ shownSession: activeSessionRef, shown: attachmentsRef, drafts: draftsRef, setShown: setAttachments });
  const isWatched = useIsWatchedChat(sessionId);
  const addFiles = useCallback((paths: string[]) => {
    if (watched.add(sessionId, paths)) return;
    saved.sync(); // an upload can finish after another box has changed this draft
    setAttachments((prev) => [...prev, ...chipsFor(paths.filter((p) => !prev.some((a) => a.path === p)))]);
  }, [sessionId, watched.add, saved.sync, setAttachments]);

  // A paste is saved in the background: by then another chat may be on screen, so it lands in its own chat's draft.
  // Through a ref, so a late caller reads where the person is now.
  const changeDraftRef = useRef<(id: string, change: (d: { text: string; attachments: string[] }) => { text: string; attachments: string[] }) => void>(() => {});
  changeDraftRef.current = (id, change) => putDraft(id, change(draftToChange(id)));
  const longPaste = useLongPaste({
    sessionId,
    enabled: !minimal,
    box: barRef,
    attach: (id, path) => changeDraftRef.current(id, (d) => ({ text: d.text, attachments: [...new Set([...d.attachments, path])] })),
    insert: (id, words) => changeDraftRef.current(id, (d) => ({ text: d.text + words, attachments: d.attachments })),
  });
  const uploads = usePendingUploads();
  /** A file that arrives later belongs to the chat it was added in, even if another is shown by then. */
  const addFilesTo = useCallback((id: string, paths: string[]) => {
    if (watched.add(id, paths)) return;
    if (activeSessionRef.current === id) addFiles(paths);
    else returnToDraftRef.current(id, '', paths);
  }, [watched.add, addFiles]);
  const [openPaste, setOpenPaste] = useState<string | null>(null);
  useEffect(() => { setOpenPaste(null); }, [sessionId]);

  const fileMention = useFileMention({
    sessionId,
    folder,
    // A "/" line is a command: its drawer owns the typing.
    // Not in a watched chat: its folder is a path on another device, never read or checked here.
    enabled: !minimal && !disabled && !isWatched && !text.startsWith('/'),
    text,
    inputRef,
    onPick: (next, path) => {
      setText(next.text);
      addFiles([path]);
      requestAnimationFrame(() => inputRef.current?.setSelectionRange(next.caret, next.caret));
    },
  });
  const mentionOpenRef = useRef(false);
  mentionOpenRef.current = fileMention.open;

  // Photo-only build: `shoot` opens these by name.
  useScreenOpen('chat/at-files', (sub) => {
    const words = `Summarise the notes in @${sub === 'typed' ? 'plan' : sub === 'none' ? 'zzz' : ''}`;
    setText(words); fileMention.openForShot(words);
  }, ['typed', 'none']);
  const shotPaste = () => {
    const path = '/home/me/.cache/youcoded/pastes/youcoded-paste-1-abc123.txt';
    rememberPastedText(path, 'Meeting notes from Tuesday\n\n'.concat('The budget review moved to Friday, and the venue still needs a deposit.\n'.repeat(90)));
    setAttachments(chipsFor([path]));
    return path;
  };
  useScreenOpen('chat/pasted', () => { shotPaste(); });
  useScreenOpen('chat/pasted-open', () => { setOpenPaste(shotPaste()); });

  // The buddy's screenshot arrives as a window event (BuddyChat), so it attaches like a pasted image.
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
      if (key === draftKeyRef.current) {
        setText((cur) => mergeWords(cur, shown));
        if (paths.length) setAttachments((cur) => [...cur, ...chipsFor(paths.filter(p => !cur.some(a => a.path === p)))]);
        return;
      }
      const stored = readComposerDraft(`composer:${key}`);
      const held = draftsRef.current.get(key);
      const have = stored ? { text: stored.text, attachments: restoreChips(stored.attachments ?? [], held?.attachments) } : held;
      const merged = { text: mergeWords(have?.text ?? '', shown), attachments: [...(have?.attachments ?? []), ...chipsFor(paths.filter(p => !(have?.attachments ?? []).some(a => a.path === p)))], at: Date.now() };
      draftsRef.current.set(key, merged);
      writeComposerDraft(`composer:${key}`, { text: merged.text, attachments: settled(merged.attachments) });
    },
  }), [setText, setAttachments]);

  // "Discard" on an unsent message puts its words back here, but ONLY into an empty box: a draft the person has since typed is never overwritten.
  // No focus() on purpose: on a phone that would pop the keyboard up over a button press that was meant to get rid of something.
  useEffect(() => {
    const listener = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId?: string; text?: string; paths?: string[]; sendId?: string; restored?: boolean }>).detail;
      if ((!d?.text && !d?.paths?.length) || !d.sessionId || draftKeyOf(d.sessionId) !== draftKeyOf(sessionId) || sessionId !== draftAuthority.current.snapshot().sessionId) return;
      const newer = saved.sync();
      if (newer ? newer.text || newer.attachments.length : !draftAuthority.current.snapshot().empty) return;
      // Restored text carries sent-form reference markers; show them as chips again, not raw marker text.
      setText(tokenizeComposeRefs(d.text ?? ''));
      if(d.paths)setAttachments(chipsFor(d.paths));
      // Tells settleSavedQueueSends the words are back on screen, so it may forget its saved copy.
      d.restored = true;
      // A bubble kept for these words comes down with that: never two copies.
      if (d.sendId) dispatch({ type: 'SEND_DISCARD', sessionId, sendId: d.sendId });
    };
    window.addEventListener(RESTORE_UNSENT_EVENT, listener);
    return () => window.removeEventListener(RESTORE_UNSENT_EVENT, listener);
  }, [sessionId, dispatch]);

  // A message this window had put back in the box turned out to have arrived (state/unconfirmed-sends.ts messageArrived): it IS delivered, so the box is emptied, but only if it still holds exactly those words and files (never a newer draft).
  useEffect(() => {
    const listener = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId?: string; text?: string; paths?: string[] }>).detail;
      if ((!d?.text && !d?.paths?.length) || !d.sessionId) return;
      const words = tokenizeComposeRefs(d.text ?? '');
      const sameFiles = (have: readonly (string | { path: string })[] | undefined) => JSON.stringify((have ?? []).map((a) => (typeof a === 'string' ? a : a.path))) === JSON.stringify(d.paths ?? []);
      if (draftKeyOf(d.sessionId) !== draftKeyOf(sessionId)) {
        // the chat is not on screen: its SAVED draft (kept while it is away, and on disk) must not keep words that were delivered, or they could be sent again by accident. Only if it still holds exactly those words.
        const key = draftKeyOf(d.sessionId);
        const kept = draftsRef.current.get(key);
        if (kept && kept.text === words && sameFiles(kept.attachments)) { draftsRef.current.delete(key); }
        const saved = readComposerDraft(`composer:${key}`);
        if (saved?.text === words && sameFiles(saved.attachments)) { writeComposerDraft(`composer:${key}`, { text: '', attachments: [] }); clearRecoveryDraft(`composer:${key}`); }
        return;
      }
      if (words !== (inputRef.current?.value ?? textRef.current) || !sameFiles(attachmentsRef.current)) return;
      setText(''); setAttachments([]);
    };
    window.addEventListener(LATE_DELIVERED_EVENT, listener);
    return () => window.removeEventListener(LATE_DELIVERED_EVENT, listener);
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps -- setters are stable

  useEffect(() => {
    const listener = (e: Event) => {
      // Asked on the other box on screen (the chat beside a page): that one takes it.
      if (e.target instanceof Node && !barRef.current?.contains(e.target)) return;
      // WHY: the context menu identifies a composer-only image paste, while this
      // component keeps ownership of both clipboard serialization and attachments.
      // Same hold as Ctrl+V: a phone or browser has to upload this picture, and the chat on screen may change meanwhile.
      let uploaded: (() => void) | undefined;
      void window.claude.dialog.saveClipboardImage(undefined, () => { uploaded = uploads.start(sessionId); }).then((saved) => {
        if (saved) addFilesTo(sessionId, [saved]);
        // WHY silent on null/undefined: the menu fires this whenever the clipboard has no words, not knowing a picture is there,
        // so null is usually "nothing to paste"; undefined = a phone cannot paste a picture. Only a call that breaks is announced.
      }, (err) => announceFailed('attach the pasted image', err)).finally(() => uploaded?.());
    };
    window.addEventListener('youcoded:composer-paste-image', listener);
    return () => window.removeEventListener('youcoded:composer-paste-image', listener);
  }, [addFilesTo, sessionId, uploads.start]);

  // External "insert a reference token into the composer" entry point ('youcoded:compose-insert', e.g. "Ask
  // about this"). Appended at the END of the draft, never prepended.
  const insertRefs = useCallback((refs: ComposeRef[]) => endDictation(() => {
    // Display-sized tokens, not full markers — see compose-ref.ts "Draft tokens".
    const markers = refs.map(makeDraftToken).join(' ');
    saved.sync(); // a covered box may be behind the one beside a page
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
  }), []);

  // Chips point back at their source text on click and hover. The mirror layer sits UNDER the textarea with
  // pointer events off, so the pointer is hit-tested against the chips' own rects here.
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
      const { sessionId: to, ref, path } = (e as CustomEvent<ComposeInsert>).detail ?? {};
      // Two boxes can be on screen. The one beside a page takes what names its own chat or was asked inside its chat
      // area (compose-insert.ts); the main one takes everything else. The buddy's small box is its window's only one.
      const besidePage = !!barRef.current?.closest('[data-page-chat]');
      const area = e.target instanceof Element ? e.target.closest('[data-chat-drop]') : null;
      if (besidePage
        ? (to ? to !== activeSessionRef.current : area !== barRef.current?.closest('[data-chat-drop]'))
        : !to && area?.matches('[data-page-chat]')) return;
      // A sender that names its chat (the Browser panel, which reads the page first) may answer after the person
      // has switched: it goes into that chat's saved draft, never the one now on screen.
      if (to && to !== activeSessionRef.current) {
        changeDraftRef.current(to, (d) => ({
          text: ref ? `${d.text}${d.text && !/\s$/.test(d.text) ? ' ' : ''}${makeDraftToken(ref)} ` : d.text,
          attachments: path ? [...d.attachments, path] : d.attachments,
        }));
        return;
      }
      if (ref) insertRefs([ref]);
      if (path) { addFiles([path]); requestAnimationFrame(() => inputRef.current?.focus()); }
      // Terminal view hides this box, and the Browser panel is open there too: say where it went.
      if (view === 'terminal' && !minimal) announce('Added to your message in Chat view.');
    };
    window.addEventListener(COMPOSE_INSERT, listener);
    return () => window.removeEventListener(COMPOSE_INSERT, listener);
  }, [insertRefs, addFiles, view, minimal]);

  // Comments mode's "Send to assistant" — ONE system with "Ask about this"
  // above (same ComposeRef/pill), but this one calls the composer's normal
  // send path itself rather than waiting for a click: the comments already
  // carry their own note text via each pill's label, so there is nothing
  // left for the user to type.
  useEffect(() => {
    const listener = (e: Event) => {
      const detail = (e as CustomEvent<{ lead?: string; refs?: ComposeRef[]; text?: string }>).detail;
      const refs = detail?.refs;
      // `text`: the comments written out (a chat another device runs). Comments are only in the main window's own screens, never a side chat's.
      if ((!refs?.length && !detail?.text) || compact) return;
      endDictation(() => {
        // With a draft or attached files waiting, the comments are added and nothing is sent (sending would
        // send the unfinished text too). Never replace the box's text. An empty box keeps the one-click send.
        const newer = saved.sync();
        const draft = newer ? newer.text : inputRef.current?.value ?? '';
        const waiting = !!draft.trim() || (newer ? newer.attachments.length : attachmentsRef.current.length) > 0;
        if (detail.text) {
          setText(draft.trim() ? `${draft}\n\n${detail.text}` : detail.text);
          if (waiting) return;
        } else {
          if (waiting) { insertRefs(refs!); return; }
          setText(`${detail.lead ?? ''} ${refs!.map(makeDraftToken).join(' ')}`.trim());
        }
        // A React state update isn't visible to the DOM textarea until the next
        // paint — send() deliberately reads inputRef.current.value (see its own
        // WHY) to dodge stale-closure races, so it must run AFTER that paint.
        requestAnimationFrame(() => sendRef.current(false));
      });
    };
    window.addEventListener('youcoded:compose-send-comments', listener);
    return () => window.removeEventListener('youcoded:compose-send-comments', listener);
  }, [insertRefs, compact]);

  // An Antigravity command chosen in the drawer. WHY here: the message box owns sending (bubble, queue strip, refusal handling) and its draft.
  // A command that takes arguments only FILLS an empty box (a draft is never overwritten); one that does not is sent now, as `/name` prompt text.
  useEffect(() => {
    if (provider !== 'antigravity') return;
    const listener = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId: string; text: string; send: boolean }>).detail;
      if (!d || d.sessionId !== sessionId) return;
      e.preventDefault(); // WHY: tells a button outside the chat (Build new theme) that a message box took it (run-settings-command.ts)
      if (d.send) { sendMessageRef.current?.(d.text, [], false); return; } // WHY sendMessage, not the box: a draft in progress is left alone
      // WHY textValue, not the textarea: a "/" search cleared in this same click has not been redrawn yet.
      const newer = saved.sync();
      if (newer ? !newer.text.trim() && !newer.attachments.length : !textValue.current.trim() && filesValue.current.length === 0) setText(d.text);
      else raiseNotice(sessionId, 'warn', 'command-needs-empty-box', commandNeedsEmptyBox(d.text.trim()));
    };
    window.addEventListener(AGY_COMMAND_EVENT, listener);
    return () => window.removeEventListener(AGY_COMMAND_EVENT, listener);
  }, [provider, sessionId]);

  const removeAttachment = useCallback((path: string) => {
    setAttachments((prev) => prev.filter((a) => a.path !== path));
    discardRecording(path); // a recording taken out before it was sent has no other use: its file goes too
  }, [discardRecording]);


  // Returns true when the message was consumed (input can clear), false when
  // the send was refused and the draft should stay in the input bar.
  // 'keep-files': one of the app's own commands ran. None takes attachments, so only the words clear.
  const sendMessage = useCallback(
    (message: string, files: Attachment[] = [], force = false): boolean | 'keep-files' => {
      noteThemeBuild(message); // first: a continued past chat returns below
      // A past chat on the phone, or a chat still starting: nothing listens yet, so no gate or slash command applies.
      // The bubble goes up now, with a send id the real send reuses (submit-outgoing `sendId`).
      if (onSendInstead) {
        const outgoing = buildOutgoingMessage(expandDraftTokens(message), files.map((f) => f.path), provider);
        if (!outgoing) return true;
        const sendId = newSendId();
        // Refused (an earlier message is still waiting for the chat to open): no bubble, and the words stay in the box.
        // A string is why this chat cannot be continued at all.
        const answer = onSendInstead({ words: expandDraftTokens(message), paths: files.map((f) => f.path), sendId });
        if (answer !== true) {
          onToast?.(answer || SEND_HELD_BACK.initializing);
          return false;
        }
        // noTurn: no thinking dots until the restarted chat really sends it.
        dispatch({ type: 'USER_PROMPT', sessionId, content: outgoing.content, timestamp: Date.now(), attachments: files.map((f) => f.path), sendId, noTurn: true });
        return true;
      }
      // WHY read the live gate again: a status push can precede React's next render.
      if (provider === 'native' && nativeStartupBlocked(getNativeStartup(sessionId))) {
        noteSendRefused('chat-not-ready', sessionId);
        onToast?.('This conversation is not ready to send yet. Your message is still here.');
        return false;
      }
      // Prompt gate: while a permission request, question, plan approval or trust prompt is pending, Claude
      // Code's Ink menu is LIVE in the PTY, and the trailing \r would answer it with the highlighted option,
      // losing the text. Refuse the send, keep the draft, say why. `force` ("Send anyway") skips the re-check.
      // isClaudeCode, not "not native": only a Claude PTY has an Ink menu; an Antigravity chat sends through
      // native:send and has no terminal screen to read.
      if (!force && isClaudeCode(provider)) {
        // The screen too: a Claude Code pop-up the hooks and title detector do not report (auto-mode setup,
        // compaction and billing notices, agents view) would swallow a message that looks sent.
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
                // WHY: send() takes whatever chat the box shows, with the check skipped; another chat's draft is not this press.
                if (activeSessionRef.current !== sessionId) return;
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
      // WHY Antigravity's usage card is let through: it is drawn from figures the screen has, and nothing is sent (agy-slash-commands.ts).
      if (window.claude.session.canSend?.() === false && !(provider === 'antigravity' && isAgyUsageCard(message))) {
        noteSendRefused('not-connected', sessionId);
        onToast?.(NOT_CONNECTED_DRAFT_KEPT);
        return false;
      }

      // A send that goes ahead puts this chat's strip notice away. WHY here, past every refusal: a refused Enter cleared
      // "Your message wasn't sent. It's back in the box." and left nothing in its place.
      if (sessionId && (message.trim() || files.length)) clearChatNotice(sessionId);

      // Route slash commands through the central dispatcher BEFORE attachment
      // merging so the intercept sees the pristine command text (not "file.txt /clear").
      // The dispatcher decides: fully intercept, forward-and-intercept, or let through.
      // WHY skipped for Antigravity: the dispatcher's commands (/compact, /clear, /model ...) drive Claude Code's PTY or YouCoded's own harness. An
      // Antigravity chat has the agent's OWN commands (the drawer lists them from agy:side-update), which agy runs when it reads `/name args` as the prompt.
      // The few YouCoded answers itself (the usage card, Compact, Clear) are named in agy-slash-commands.ts.
      const dispatchResult = provider === 'antigravity' && !isAppCommandInAgyChat(message) ? { handled: false as const } : dispatchSlashCommand({
        raw: message,
        sessionId,
        view: view ?? 'chat',
        files,
        dispatch,
        timeline: [], // Day 1: unused; will wire per-session timeline on Day 2 when commands need it
        callbacks: { onResumeCommand, getUsageSnapshot, onOpenPreferences, onToast, getSessionState, onOpenModelPicker, onModelSwitchCommand },
        // Native (and Antigravity) /clear is durable-first — see deferUiEffectsToRuntime.
        deferUiEffectsToRuntime: provider === 'native' || provider === 'antigravity',
      });
      // routeSlashResult owns the ordering: nativeAction is consulted BEFORE
      // `handled`, because an unrecognized slash command is handled:false — so
      // Claude Code still forwards it to the PTY untouched — while carrying an
      // invoke-skill intent for native sessions (M3 item 1).
      const route = routeSlashResult(provider, dispatchResult);
      const ran = dispatchResult.handled && files.length > 0 ? 'keep-files' as const : true;
      if (route.via === 'native') {
        const compactionOperationId = getSessionState?.(sessionId)?.compactionPending?.id; // WHY: capture before awaiting IPC.
        // A skill takes words only, so attached files go in them as paths, as an ordinary message carries them.
        const paths = route.action.kind === 'invoke-skill' ? files.map((f) => f.path) : [];
        const action = route.action.kind === 'invoke-skill' && paths.length
          ? { ...route.action, args: [route.action.args, ...paths].filter(Boolean).join(' ') } : route.action;
        const run = runNativeSlashAction(action, { sessionId, dispatch, getSession: getSessionState, compactionOperationId,
          onRetried: () => takeBackRef.current(sessionId, message, paths) });
        if (route.action.kind !== 'invoke-skill') return ran;
        // A skill that did not start (mistyped name, a reply still running) has explained itself; give the words back.
        void run.then((started) => { if (!started) returnToDraftRef.current(sessionId, message, paths); });
        return true;
      }
      if (route.via === 'pty') {
        // Selected commands change Claude's own state through the mod; all other commands keep the existing PTY path.
        sendClaudeCommand(sessionId, route.text);
        return ran;
      }
      if (route.via === 'none-native-no-pty') {
        // Native sessions have no PTY to forward to, and this command has no
        // harness equivalent yet. Tell the user rather than silently dropping.
        // WHY the strip (waiting-notice T2): it is about THIS chat, so it shows in this chat's own strip, not as a floating toast.
        raiseCommandNotHere(sessionId, route.command);
        return ran;
      }
      if (route.via === 'none') return ran;
      // Dispatcher may rewrite the message (e.g. strip escape-hatch backslash).
      // The `handled` test is what narrows the union for TS — reaching here means
      // routeSlashResult returned 'passthrough', which only the unhandled branch
      // produces, but the compiler can't see that through the route value.
      const effectiveMessage = (!dispatchResult.handled && dispatchResult.rewritten) || message;

      // Ref-token markers ride INSIDE effectiveMessage: Claude Code reads them as plain text and
      // UserMessage.tsx decodes them back into pills from `content`.
      // ONE source string for BOTH the optimistic bubble and the send: the transcript confirms the bubble
      // by matching it, else it stays `pending` and useSubmitConfirmation fires a stray \r (outgoing-message.ts).
      // Draft tokens become full markers only now (compose-ref.ts "Draft tokens"); a refused send restores
      // effectiveMessage, which still holds the display tokens.
      const expandedMessage = expandDraftTokens(effectiveMessage);
      const outgoing = buildOutgoingMessage(expandedMessage, files.map((f) => f.path), provider);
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
      if (provider === 'native' || provider === 'antigravity') {
        void (async () => {
          // send() never rejects, but the invoke() hop can (version skew, or a remote WebSocket dropping, when
          // the host MAY have the message), so an unanswered send is never worded "didn't go anywhere"
          // (submit-outgoing.ts). With nothing running, a phone (or any
          // screen sending a picture) draws the bubble before the answer.
          const instant = optimisticScreen() && connected() && canDrawSendNow(getSessionState?.(sessionId));
          const watchedChat = isWatchedChat(sessionId); // asked before the answer: the tab may be replaced meanwhile
          const out = await sendToNative({ sessionId, provider, originalText: expandedMessage, ptyText: outgoing.ptyText, content: outgoing.content, paths: files.map((f) => f.path), dispatch, instant, drawNow: connected() && canDrawSendNow(getSessionState?.(sessionId)), sendId: heldSendId, midTurn: provider === 'antigravity' && !canDrawSendNow(getSessionState?.(sessionId)) });
          if (out.status !== 'failed') return; // sent / queued / unsure: the bubble (or the host's queue strip) says it, and an unsure one says so on itself
          noteSendRefused(out.result?.status === 'failed' && out.result.reason === 'moving' ? 'chat-moving' : 'host-refused', sessionId);
          reportSendFailure(sessionId, out.result, (message) => onToast?.(message)); // not-sent / can't-tell go to this chat's strip; held-back keeps its toast
          // WHY (native chats move between devices too): a DEFINITE refusal (the host said the chat is moving, or the send was refused before it left because the tab had ended) hands the words back by the one shared rule
          // (state/submit-outgoing.ts putWordsBack): into the chat's one draft, with the usual sentence. Nothing else counts: what the tab's state is when the answer arrives says nothing about what happened to THIS send (review 2).
          // WHY a watched chat's every refusal too: its tab goes away when the chat moves on, taking a retry bubble (below) with it
          if (out.result?.status === 'failed' && (watchedChat || out.result.reason === 'moving')) { putWordsBack({ sessionId, text: effectiveMessage, paths: files.map((f) => f.path) }); return; }
          const newer = activeSessionRef.current === sessionId ? saved.sync() : null; // typed beside a page since
          if (activeSessionRef.current !== sessionId || (newer ? newer.text.trim() || newer.attachments.length : (inputRef.current?.value ?? textRef.current).trim() || attachmentsRef.current.length)) {
            retainFailedOutgoing({ sessionId, provider, ptyText: outgoing.ptyText, content: outgoing.content, paths: files.map(file => file.path), dispatch }, out);
            return;
          }
          // A failed ack must not silently lose the draft (the file's own invariant: a refused send keeps the draft). `send()` already ran
          // setText('')/setAttachments([]) right after this function returned `true`, so restore what was in the textarea (pre-sanitize, keeps
          // newlines) and the original files — but only if nothing new was typed or attached meanwhile (never clobber newer input).
          // Without the written copy a recording added: it is added again on the next Send.
          setText((cur) => (cur.trim() ? cur : stripWrittenCopies(effectiveMessage)));
          setAttachments((cur) => (cur.length > 0 ? cur : files));
        })();
        return true;
      }

      // CC/PTY path: the optimistic bubble goes up BEFORE the write; the transcript watcher confirms it. Ink
      // coalesces paths arriving within its 500ms PASTE_TIMEOUT and each REPLACES the staged attachment, so
      // paths go FILE_GAP_MS apart and text + \r goes last (submit-outgoing.ts).
      // expandedMessage, never effectiveMessage: the queue types originalText into Claude Code's box, which
      // drops a draft chip's invisible key characters and then fails the read-back.
      sendToClaudeCode({ sessionId, provider, originalText: expandedMessage, ptyText: outgoing.ptyText, content: outgoing.content, paths: files.map((f) => f.path), dispatch, drawNow: canDrawSendNow(getSessionState?.(sessionId)), sendId: heldSendId });
      return true;
    },
    [sessionId, disabled, dispatch, view, provider, onResumeCommand, getUsageSnapshot, onOpenPreferences, onToast, onSendBlocked, onSendInstead, getSessionState, onOpenModelPicker, onModelSwitchCommand],
  );

  // WHY waited for: the chat counts as started a moment before its start question leaves the screen and its card closes. Taken then,
  // the message would be refused and put back in the box instead of going out after the answer.
  const questionUp = usePendingPromptActive(sessionId);
  const screenHeld = useSyncExternalStore(subscribeScreenInputBlocks, () => !!getScreenInputBlock(sessionId));
  // A question turned up while the message waited: from here it shows as "Queued", not as a sent bubble.
  useEffect(() => {
    const held = firstPending && (questionUp || screenHeld) && isClaudeCode(provider) && !isPastTabId(sessionId) ? peekFirstMessage(sessionId) : undefined;
    if (!held || held.row) return;
    held.row = true;
    dispatch({ type: 'SEND_DISCARD', sessionId, sendId: held.sendId });
  }, [firstPending, questionUp, screenHeld, provider, sessionId, dispatch]);
  useEffect(() => {
    if (!firstPending || disabled || starting || sendBlocked) return;
    if (isClaudeCode(provider) && (questionUp || screenHeld)) return;
    const held = takeFirstMessage(sessionId);
    if (!held) return;
    // Sent directly, not put in the box first: its bubble is already on screen and the box is the person's own.
    // A refused send takes the bubble down and puts the words in the box.
    heldSendIdRef.current = held.sendId;
    const ok = sendMessage(held.words, chipsFor(held.paths), false);
    const noSend = heldSendIdRef.current !== undefined; // a real send takes the id over
    heldSendIdRef.current = undefined;
    // A command is carried out, not sent, and draws its own result; the bubble drawn while it waited goes.
    if (ok && noSend) dispatch({ type: 'SEND_DISCARD', sessionId, sendId: held.sendId });
    if (ok === 'keep-files') setAttachments((cur) => chipsFor([...new Set([...held.paths, ...cur.map((a) => a.path)])]));
    if (!ok) {
      dispatch({ type: 'SEND_DISCARD', sessionId, sendId: held.sendId });
      // Ahead of what was typed since, files included. WHY the refs: this can run in the same commit that switched chats, when the textarea
      // still shows the other chat's text.
      const back = joinDrafts({ text: tokenizeComposeRefs(held.words), attachments: held.paths }, { text: textValue.current, attachments: filesValue.current.map((a) => a.path) });
      setText(back.text);
      setAttachments(chipsFor(back.attachments));
    }
  }, [firstPending, disabled, starting, sendBlocked, questionUp, screenHeld, provider, sessionId, setText, setAttachments, sendMessage, dispatch]);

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
    // The recording attaches only once it is saved and written out; sending now would leave it behind.
    if (recordingRef.current) return;
    // A long paste or an upload is still on its way: sending now would leave it behind.
    if (longPaste.busy(sessionId) || uploads.busy(sessionId)) return;
    // Read directly from the DOM element to avoid stale-closure races
    // where paste + immediate Enter outrun React's render cycle
    const currentText = inputRef.current?.value ?? text;
    // Nothing to send, so no gate to meet: an empty Enter must not report a message the computer "couldn't take".
    if (!currentText.trim() && attachments.length === 0) return;
    // The strip notice is put away inside sendMessage, only once the send goes ahead.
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
    const out = inlinePastedText(currentText, attachments);
    const sent = sendMessage(withWrittenCopies(out.text, out.files), out.files, force);
    if (!sent) return;
    // The message has gone, so the dictation behind it goes too, or the unsettled grey words are sent AND left
    // in the box to be re-typed. `cancel` emits nothing (voice-types.ts), so no late words arrive.
    setVoiceTail('');
    voiceBaseRef.current = '';
    if (voicePhaseRef.current !== 'idle') void voiceCancelRef.current();
    setText('');
    setAttachments(sent === 'keep-files' ? out.files : []);
    draftsRef.current.delete(draftKey); // Clear stored draft after sending
    clearRecoveryDraft(`composer:${draftKey}`);
    onCloseDrawer?.();
    // Reset height after clearing
    if (inputRef.current) inputRef.current.style.height = 'auto';
  }, [text, attachments, sendMessage, sendBlocked, onCloseDrawer, sessionId, draftKey, onToast, withWrittenCopies]);

  // Keep sendRef pointing at the latest send so the global keydown handler
  // (which can't depend on send without thrashing the listener) stays current
  useEffect(() => { sendRef.current = send; }, [send]);
  useEffect(() => { sendMessageRef.current = sendMessage; }, [sendMessage]);

  // Leaving a chat counts as your next action there: its "can't do that now" notice is gone on return.
  // Held-back notices stay.
  useEffect(() => () => { if (sessionId) chatNoticeUserActed(sessionId); }, [sessionId]);

  // The phone's terminal view: the line goes straight into the terminal, with no bubble.
  const sendFromTerminalView = () => {
    if (recordingRef.current || uploads.busy(sessionId)) return; // as send()
    // Ask canSend first: over remote access session:input is refused while the connection is down, and clearing the box
    // then loses the words (R2).
    if (window.claude.session.canSend?.() === false) {
      noteSendRefused('not-connected', sessionId);
      onToast?.(NOT_CONNECTED_DRAFT_KEPT);
      return;
    }
    // A chat another device runs has no terminal here: the words stay in the box with a plain sentence instead of going to nothing.
    if (isWatchedChat(sessionId)) { noteSendRefused('other-device', sessionId); onToast?.(watchedNoticeText()); return; }
    if (attachments.some((a) => a.upload)) return;
    // A send puts this chat's strip notice away.
    clearChatNotice(sessionId);
    const line = expandDraftTokens(inputRef.current?.value ?? text);
    const paths = attachments.map((a) => a.path);
    // pty-worker auto-splits text+\r with a 600ms gap so Ink sees Enter as a distinct keystroke after the paste commits.
    if (paths.length) typeIntoTerminal(sessionId, paths, line);
    else window.claude.session.sendInput(sessionId, line + '\r');
    clearRecoveryDraft(`composer:${draftKey}`);
    setText('');
    setAttachments([]);
    if (inputRef.current) {
      inputRef.current.value = '';
      inputRef.current.style.height = 'auto';
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // The strip notice is put away only once a send goes ahead (Destin, K-1); a blocked one is for send() to say.
    if (minimal && sessionId && !sendBlocked) sendFromTerminalView();
    else send();
  };

  const chipChoice = useChipChoice(textRef, setText, inputRef, sessionId, text, endDictation);

  const handleAttachClick = useCallback(async () => {
    let uploaded: (() => void) | undefined;
    try {
      // `onUploading` is called by a phone or browser once files are picked there; the computer's own have nothing to upload.
      const paths = await window.claude.dialog.openFile(formRef.current, () => { uploaded = uploads.start(sessionId); });
      if (paths.length > 0) {
        addFilesTo(sessionId, paths);
      }
    } catch (err) {
      // A console line alone would leave Attach silently doing nothing.
      announceFailed('open the file picker', err);
    } finally { uploaded?.(); }
  }, [addFilesTo, sessionId, uploads.start]);

  // Files handed over by a drop or a paste.
  const attachFiles = useCallback((files: File[]) => {
    // WHY: Electron removed File.path, so on desktop a file's path comes from the preload's webUtils bridge
    // (dialog.pathForFile). A remote page has no such bridge and no paths: it uploads, below.
    const pathForFile = window.claude?.dialog?.pathForFile;
    const paths = files
      .map((f) => (pathForFile ? pathForFile(f) : (f as any).path) as string)
      .filter(Boolean);
    const upload = window.claude?.dialog?.uploadFile;
    // WHY say it: the computer app cannot upload, so an item that is not a file on disk would just vanish.
    const lost = upload ? [] : files.filter((f) => !pathForFile?.(f));
    if (lost.length) announceFailed(lost.length === 1 ? `attach ${lost[0].name || 'the dropped item'}` : `attach ${lost.length} of the dropped items`);
    if (paths.length > 0) { addFiles(paths); return; }
    // A browser gives no path: upload instead. Each file goes to the chat it was dropped on, even if another is shown by then.
    if (!upload || files.length === 0) return;
    const done = uploads.start(sessionId);
    void (async () => {
      try {
        for (const file of files) {
          const uploaded = await upload(file);
          if (uploaded) addFilesTo(sessionId, [uploaded]);
        }
      } catch (err) { announceFailed('attach the file', err); }
      finally { done(); }
    })();
  }, [addFiles, addFilesTo, sessionId, uploads.start]);

  const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
    if (!e.clipboardData) return;
    // A copied file (file manager) attaches like a dropped one. A screenshot has no path and takes the picture route.
    const files = Array.from(e.clipboardData.files ?? []);
    const pathForFile = window.claude?.dialog?.pathForFile;
    const onDisk = !!pathForFile && files.some((f) => pathForFile(f));
    // A browser gets no paths, so it uploads; never in place of words (a spreadsheet copy carries a picture too).
    const upload = !pathForFile && files.some((f) => !f.type.startsWith('image/')) && !e.clipboardData.getData('text/plain');
    if (onDisk || upload) { e.preventDefault(); attachFiles(files); return; }
    if (!isImageOnlyClipboard(e.clipboardData)) {
      // Not onto a "/" command line: there the paste is the command's own words.
      if (!(inputRef.current?.value ?? '').startsWith('/') && longPaste.take(e.clipboardData.getData('text/plain'))) e.preventDefault();
      return;
    }
    e.preventDefault();
    // A phone cannot reach the desktop clipboard, so take the picture from the paste itself, before the
    // first await (the browser empties clipboardData once the event ends). Desktop ignores it.
    const pastedFile = Array.from(e.clipboardData.items ?? []).find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile?.() ?? undefined;
    // The clipboard said it held an image, so "nothing came back" or a rejection is a real failure to report.
    let uploaded: (() => void) | undefined;
    try {
      const saved = await window.claude.dialog.saveClipboardImage(pastedFile, () => { uploaded = uploads.start(sessionId); });
      if (saved) addFilesTo(sessionId, [saved]); else if (saved !== undefined) announceFailed('attach the pasted image');
      // undefined = nothing to attach (phone without a readable picture, or an upload that already announced its refusal): silent.
    } catch (err) { announceFailed('attach the pasted image', err); }
    finally { uploaded?.(); }
  }, [addFilesTo, attachFiles, longPaste.take, sessionId, uploads.start]);

  // WHY (decisions "Applied from earlier rules"): a file dragged in gets the session-tab drop
  // highlight. Only drags carrying Files light it (a session pill carries none); the depth
  // counter absorbs the enter/leave pairs each child fires mid-drag.
  const [fileDragOver, setFileDragOver] = useState(false);
  const fileDragDepth = useRef(0);
  const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const handleDragEnter = useCallback((e: DragEvent) => {
    if (!carriesFiles(e)) return;
    fileDragDepth.current += 1;
    setFileDragOver(true);
  }, []);
  const handleDragLeave = useCallback((e: DragEvent) => {
    if (!carriesFiles(e)) return;
    fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
    if (fileDragDepth.current === 0) setFileDragOver(false);
  }, []);

  const handleDrop = useCallback((e: DragEvent) => {
    // Dragged text is the text box's to insert.
    if (!carriesFiles(e)) return;
    e.preventDefault();
    fileDragDepth.current = 0;
    setFileDragOver(false);
    attachFiles(Array.from(e.dataTransfer?.files ?? []));
  }, [attachFiles]);

  const handleDragOver = useCallback((e: DragEvent) => {
    if (carriesFiles(e)) e.preventDefault();
  }, []);

  // WHY listeners on the whole chat area ([data-chat-drop]), not the box alone: a file let go over the conversation
  // did nothing, and in a browser opened the file in place of the app.
  const dragRef = useRef({ handleDrop, handleDragOver, handleDragEnter, handleDragLeave, off: false });
  dragRef.current = { handleDrop, handleDragOver, handleDragEnter, handleDragLeave, off: hiddenRef.current };
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const area = bar.closest<HTMLElement>('[data-chat-drop]') ?? bar;
    // The desktop terminal view hides the box, so a file taken there would attach out of sight.
    const run = (name: 'handleDrop' | 'handleDragOver' | 'handleDragEnter' | 'handleDragLeave') => (e: DragEvent) => { if (!dragRef.current.off && !ownDrag) dragRef.current[name](e); };
    const drop = run('handleDrop'), over = run('handleDragOver'), enter = run('handleDragEnter'), leave = run('handleDragLeave');
    // A picture already on screen says it carries "Files" too when a browser drags it. Something dragged from inside
    // the app is not being attached; a drag from outside the window fires no dragstart here.
    let ownDrag = false;
    const began = () => { ownDrag = true; };
    const ended = () => { ownDrag = false; };
    document.addEventListener('dragstart', began);
    document.addEventListener('dragend', ended);
    document.addEventListener('pointerdown', ended, true); // the dragged element can vanish before its dragend
    // Each event named in full: the wheel/touch listener guard reads these calls.
    area.addEventListener('drop', drop);
    area.addEventListener('dragover', over);
    area.addEventListener('dragenter', enter);
    area.addEventListener('dragleave', leave);
    return () => {
      document.removeEventListener('dragstart', began);
      document.removeEventListener('dragend', ended);
      document.removeEventListener('pointerdown', ended, true);
      area.removeEventListener('drop', drop);
      area.removeEventListener('dragover', over);
      area.removeEventListener('dragenter', enter);
      area.removeEventListener('dragleave', leave);
    };
  }, []);

  textRef.current = text;

  return (
    <div
      // select-none: composer chrome is not highlightable or copyable (globals.css re-enables the textarea).
      // `relative` holds the file-drag highlight below.
      ref={barRef}
      className="input-bar-container relative shrink-0 select-none"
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

      {(attachments.length > 0 || longPaste.busy(sessionId) || uploads.busy(sessionId)) && (
        <div className="scroll-mask-x flex gap-2 px-3 py-2 overflow-x-auto">
          {/* The card lives in AttachmentChip.tsx; the mock-up page renders the same component. */}
          {attachments.map((att) => (
            <AttachmentChip
              key={att.local ?? att.path}
              path={att.path}
              name={att.name}
              previewPath={att.local}
              upload={att.upload ? (att.upload.state === 'failed' ? { state: 'failed', message: att.upload.message, onRetry: () => watched.retry(att.local as string) } : att.upload) : undefined}
              onRemove={() => removeAttachment(att.path)}
              onOpen={isPastedTextPath(att.path) ? () => setOpenPaste(att.path) : undefined}
            />
          ))}
          {attachments.some((a) => isPastedTextPath(a.path)) && <ScreenMark name="chat/pasted" />}
          {longPaste.busy(sessionId) && (
            <div role="status" className="shrink-0 w-32 h-24 rounded-md border border-edge bg-panel flex items-center justify-center px-2 text-center text-xs text-fg-muted">
              Adding {PASTED_TEXT_LABEL.toLowerCase()}…
            </div>
          )}
          {uploads.busy(sessionId) && (
            <div role="status" className="shrink-0 w-32 h-24 rounded-md border border-edge bg-panel flex items-center justify-center px-2 text-center text-xs text-fg-muted">
              Adding file…
            </div>
          )}
        </div>
      )}

      {/* Where a phone's copy of the conversation stands (reconnecting, catching up…): the same band, above the others —
          it is about the whole conversation. Chat view only, as when it was a row under the header. */}
      {connection && view !== 'terminal' && <ConnectionStrip sessionId={sessionId} {...connection} />}
      {/* Destin, watching deck W-6..W-9 / chats-3 O-2: the thin strip for a chat another device runs (offline, not sent, update needed). Nothing unless the Mesh is on and the chat is watched. */}
      {/* the terminal view shows the bar too while the other device is off: there is no terminal to work in, and Continue here must be reachable */}
      {view !== 'terminal' && <MeshWatchStripGate sessionId={sessionId} />}
      {view !== 'terminal' && <MeshCopyStripGate sessionId={sessionId} />}
      {view !== 'terminal' && <MeshUpdateOthersGate />}
      {/* A model chosen at setup that is still downloading (first-run local
          models, Q-4/Q-7): the same thin band, above the box. */}
      <NativeStartupNotice sessionId={sessionId} enabled={provider === 'native'} />
      {/* Install on Start (2026-12-09): the "New session" tab waiting for Claude Code shows its download here, in the same slot. Renders nothing for any other chat. */}
      <ClaudeInstallNotice sessionId={sessionId} />
      {/* This chat's own notice (held-back send, can't do that here, a command that failed): chat-notice-store.ts. */}
      <ChatNoticeStrip sessionId={sessionId} chatVisible={view !== 'terminal'} />
      {!minimal && <LocalModelDownloadStrip sessionId={sessionId} />}
      {/* Feedback B: the app's thin status band, above the box, while listening. */}
      {voiceListening && voiceStyle.feedback === 'strip' && (
        <div className="px-2 sm:px-3 pb-1.5">
          <VoiceListeningStrip level={voice.level} seconds={voice.seconds} micSilent={voice.micSilent} onStop={() => { void voice.stop(); }} />
        </div>
      )}
      {(recording || rec.unsaved) && <RecordingStrip rec={rec} />}
      {fileMention.list}
      <PastedTextDialog
        open={openPaste !== null}
        path={openPaste}
        onClose={() => setOpenPaste(null)}
        onPutBack={(path, words) => {
          setOpenPaste(null);
          removeAttachment(path);
          setText((cur) => (cur.trim() ? `${cur.replace(/\n+$/, '')}\n${words}` : words));
          requestAnimationFrame(() => inputRef.current?.focus());
        }}
      />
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
            onFocus={saved.sync}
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
              // Typing is "your next action": a can't-do-that notice leaves; a held-back one stays.
              if (sessionId) chatNoticeUserActed(sessionId);
              if (minimal && sessionId && consumeCtrlLetter(sessionId, text, val)) return;   // a held Ctrl: sent as Ctrl+letter
              // Typing while the mic is open ends dictation and EVERYTHING in the box stays, including the grey words:
              // the textarea's value is solid text plus grey tail, and setText promotes the lot. Deliberate: words the
              // user watched appear must not vanish.
              if (voice.phase !== 'idle') { void voice.cancel(); setVoiceTail(''); }
              fileMention.onChange(val, text, e.target.selectionStart ?? val.length);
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
            onSelect={fileMention.onCaret}
            onKeyDown={(e) => {
              // The "@" list takes arrows, Enter and Tab while it has something to pick.
              if (fileMention.onKeyDown(e)) return;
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
              // While the "/" list has something to pick, arrows move through it, Tab takes the outlined one, and so does Enter
              // once the arrows have been used (CommandDrawer decides). Not in the
              // terminal view, where "/…" is being typed at Claude Code itself.
              if (!minimal && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === 'Tab') && text.startsWith('/')
                && !e.shiftKey && !e.nativeEvent.isComposing && onDrawerKey?.(e.key)) { e.preventDefault(); return; }
              // Hold Space anywhere in the box = walkie-talkie.
              if (e.key === ' ' && !minimal && onSpaceKeyDown(e)) return;
              onOtherKeyDown(e);
              // Enter sends, Shift+Enter inserts newline
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                // Enter while the mic is open STOPS it and sends nothing; a second Enter sends the words.
                //
                // The guard is here and in the window-level handler above, NOT inside send(): the Send button and
                // "Send anyway" go through send(), and a guard there would silently turn them into a stop.
                if (voiceListening) { void voice.stop(); return; }
                // WHY !sendBlocked: the touch-terminal path types straight into the terminal; send() is what refuses, and says so.
                if (minimal && sessionId && !sendBlocked) sendFromTerminalView();
                else send();
              }
            }}
            onKeyUp={onSpaceKeyUp}
            // The box losing focus mid-hold ends the hold too — see
            // releaseSpaceHold. (The idle-unfocus timer below cannot trip this:
            // a held key repeats, and every repeat resets that timer.)
            onBlur={() => { releaseSpaceHold(); fileMention.close(); }}
            onPaste={handlePaste}
            // Never names the model or provider (utils/assistant-name.ts).
            placeholder={disabled ? disabledReason : voiceListening ? (voiceStyle.feedback === 'placeholder' ? '' : 'Listening…') : provider === 'shell' ? 'Type a command...' : 'Message your assistant...'}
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
            data-chat={sessionId}
            className="input-bar-textarea scroll-mask-source scrollbar-none relative block w-full bg-transparent text-sm text-transparent placeholder-fg-muted outline-none disabled:opacity-50 resize-none leading-snug p-0 m-0 align-middle break-words"
          />
          </div>
              {/* The stop control sits immediately left of send (same size, shrink-0 so it doesn't squeeze the
                  textarea). `visible` is useStreamingGate(sessionId), "a turn is in flight and has not ENDED": it stays
                  through the amber stall warning and red parked card, when a user with no ESC key needs a way out. */}
              {/* Voice prompting: the mic sits where the eye already goes to
                  send. Hidden entirely when the host has no speech engine
                  (remote browser, older builds) and in terminal view. */}
          {/* A group so gap-1 tightens only the mic-to-stop space. Rendered only when one of them shows, since an
              empty flex child would still claim a gap. */}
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
              refused={voice.refused}
              startFailed={voice.startFailed}
              disabled={disabled || recording}
              onAttachRecording={rec.available && !rec.unsaved ? () => { void rec.start(); } : undefined}
              onStart={startVoice}
              onStop={() => { void voice.stop(); }}
              onDownload={() => { void voice.download(); }}
              onCancelDownload={() => { void voice.cancelDownload(); }}
              micBlocked={voice.micBlocked}
              onRecheck={voice.recheck}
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
            disabled={disabled || sendBlocked || recording || longPaste.busy(sessionId) || uploads.busy(sessionId) || attachments.some((a) => a.upload) || (!minimal && !text.trim() && attachments.length === 0)}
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
