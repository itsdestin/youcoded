// The approval row a waiting tool draws: Yes / No / Always allow and its safety-stop variants.
import { fingerSized } from '../../device';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { type FloorStop } from '../../../shared/types';
import { Button, Radio, RadioGroup } from '../ui';
// The card renders the widths this SHARED derivation produced and sends back only
// which one was chosen — it never builds a rule pattern of its own.
import { AGY_NO_SITE_CHOICE, agyGrantOptions } from '../../../shared/agy-grant-options';
import { runsWhatComesIn } from '../../../shared/shell-words';
import { bashGrantOptions, bashNoGrantNote, type GrantScope } from '../../../shared/bash-grant-shapes';
import { editGrantChoices, isFileEditTool } from '../../../shared/edit-grants';
import { isTypingTarget } from '../../utils/is-typing-target';
import { useCardKeysLive } from '../../state/card-keys-context';
import { usePopupOpen } from '../../hooks/use-esc-close';
// Full-auto safety stop (spec 2026-08-12, M5 2b): per-family copy + the
// status-bar chip colors, so the footer band can never drift from the chip.
import { FullAutoStops, BROAD_ALLOW_COLORS } from '../permissions/FullAutoStops';
import { OutsideCommentsAsk } from '../permissions/OutsideCommentsAsk';
import { floorAskNote } from '../permissions/deny-list-copy';
import { AdminApprovalChoices, type AdminApprovalScope } from '../permissions/AdminApprovalChoices';
import { bareDocCommentsToolName } from '../../../shared/doc-comments-mcp';

// Synthetic updatedPermissions payload for a native "Always allow". The native
// broker's respond() reads "always" purely from a non-empty updatedPermissions
// array + behavior:allow (it ignores the array's CONTENTS — the host derives the
// remembered rule from the tool call itself), so any single-element marker works.
// CC asks keep sending their real suggestion string. Task 13.
const NATIVE_ALWAYS_ALLOW = 'native:always-allow';

export function PermissionButtons({ requestId, suggestions, denyListed, command, filePath, chainsHonoured, folderName, toolName, external, specialistName, suppressAlwaysAllow, floorStop, alwaysAllowNote, site, permissionMode, onResponded, onFailed, onAnswerNow, answerUnconfirmed = false, bare = false, noKeyboard = false, custom }: {
  requestId: string;
  /** A non-tool ask (the browser's) that must look and behave exactly like a tool ask (Destin, 2026-11-02): same
   *  colours, keys and click-only rule, with its own question, note and place to send the answer. */
  custom?: { question: string; note?: React.ReactNode; body?: React.ReactNode; money?: { approve: string; decline: string; chat?: string; approveVariant?: 'primary'; approveDisabled?: boolean; lead?: React.ReactNode }; answer: (decision: object) => Promise<unknown> };
  /** Specialists 1c: render the generic row WITHOUT its own band (border/bg/
   *  padding) so a host can lay it out inline — the specialists popup puts the
   *  buttons on the same line as the request. Confirm and safety-stop paths
   *  keep their band. */
  bare?: boolean;
  suggestions?: string[];
  /** Deny-listed native ask → gate "Always allow" behind a consequence confirm. */
  denyListed?: boolean;
  /** The exact command the remembered rule will store, echoed in the confirm so
   *  the user can see precisely what they're granting. Deny-listed asks are
   *  Bash-only (DESTRUCTIVE_DENY_LIST has no non-Bash entries), so this is
   *  `input.command` — the same string harness-session.ts:562 persists. */
  command?: string;
  /** Q-2/Q-3: the file a Write/Edit ask is about, as the assistant wrote it. Gives the edit card its extra choices
   *  ("Allow for this chat", and "Only this file" vs "Files in <folder>" under Always allow). */
  filePath?: string;
  /** Q-1: set by the native host when this session's shell reads a joined-up command the way the engine does. Without it the
   *  card does not offer "Each part on its own" (rules that never fire would be a silent no-op). */
  chainsHonoured?: boolean;
  /** Basename of the session cwd. The rule is scoped to that directory's slug
   *  (permission-store.ts:35-43), so naming the folder is what makes the grant's
   *  scope checkable — a worktree does NOT inherit its parent repo's rules. */
  folderName?: string;
  toolName?: string;
  external?: boolean;
  specialistName?: string;
  /** Budget gates (max_steps / doom_loop) are a binary "Continue?" — never offer
   *  "Always allow" (it'd persist a rule that permanently disables the guard).
   *  Also set for an external-directory ask, where a remembered rule could
   *  never be consulted (harness-session.ts, step 4). */
  suppressAlwaysAllow?: boolean;
  /** Which floor below the rules forced this ask, if any — names the Full-auto
   *  stop band when the deny-list has no family for the command. */
  floorStop?: FloorStop;
  /** D2: one line stating HOW WIDE this card's "Always allow" actually is.
   *  Only the caller knows (a hire card reads the specialist's grantScope), and
   *  the button label cannot carry it without becoming a sentence. Shown only
   *  when the button is actually offered — a note about a control that is not
   *  there is noise. */
  alwaysAllowNote?: string;
  /** Ask first, websites: the site a WebFetch ask is about (shared/site-key.ts), so
   *  the card can name it plainly. Only a native ask shows it; Claude Code asks about
   *  websites in its own words. */
  site?: string;
  /** The session's mode when the ask fired (native broker only). 'full-auto'
   *  + denyListed renders the safety-stop footer instead of the generic row —
   *  Full auto's only rule-based ask IS the destructive-command stop, and a
   *  generic "may I?" there reads as noise (spec 2026-08-12, M5 2b). */
  permissionMode?: 'ask' | 'auto-edit' | 'full-auto';
  onResponded?: () => void;
  onFailed?: () => void;
  /** One-core R6-2: on a phone, answers the card at once and sees the answer through (state/phone-actions.ts); returns true when it took the answer. */
  onAnswerNow?: (decision: object) => boolean;
  /** The card was put back after an answer got no reply (kept on the tool, so it survives this component remounting). */
  answerUnconfirmed?: boolean;
  /** Click/tap only — no global arrow/Enter handling. WHY: every card's Enter
   *  listener is window-wide and the first one registered wins, so with a
   *  helper's request sitting beside the main assistant's, Enter meant for one
   *  could approve the other (a deny-listed helper command included). Helper
   *  requests therefore always take an explicit click. */
  noKeyboard?: boolean;
}) {
  const [responding, setResponding] = useState(false);
  // Native asks carry NO CC permission_suggestions, but Always-allow must still
  // be offered (Task 8 carry-forward). The broker mints `native-${uuid}` request
  // ids, so the prefix is the cleanest native discriminator — no extra state to
  // thread. CC keeps its suggestions-gated behavior unchanged.
  const isNative = requestId.startsWith('native-');
  const hasSuggestions = !!(suggestions?.length);
  // Antigravity: main offers this marker only for an ask it can remember (agy/grants.ts); the choices and the saved rule are native's own.
  const agyGrant = suggestions?.[0] === 'agy:always-allow';
  const agySites = !suggestions?.includes(AGY_NO_SITE_CHOICE);
  // canAlwaysAllow also gates on noGrantPossible (declared below with the grant
  // options) — see its definition for the one case it removes the button.
  // Full-auto's only rule-based ask is a deny-list stop — swap the generic row
  // for the safety-stop footer the compare view settled (workbench surface
  // 'full-auto-ask', R1–R4). Every other combination keeps the row as-is.
  // WHY: add admin scopes to the existing confirmation, including older asks
  // without the admin floor marker. Other floors still cannot be remembered.
  const adminStop = floorStop === 'admin';
  const canChooseAdmin = isNative && (adminStop || (!floorStop && /^\s*sudo\s/.test(command ?? '')))
    && !runsWhatComesIn(command ?? ''); // `sudo bash`: no answer about it can be kept
  const suppressBroadChoice = suppressAlwaysAllow && !canChooseAdmin;
  const [adminApprovalScope, setAdminApprovalScope] = useState<AdminApprovalScope>('command');
  const fullAutoStop = (permissionMode === 'full-auto' && !!denyListed) || adminStop;
  // WHY: a forced outside-folder ask isn't deny-listed, but without its own
  // safety-stop copy Full Auto looks broken and offers no session-scoped choice.
  const externalStop = isNative && permissionMode === 'full-auto' && external === true
    && !specialistName && (toolName === 'Write' || toolName === 'Edit');
  const budgetStop = isNative && permissionMode === 'full-auto'
    && (toolName === 'doom_loop' || toolName === 'max_steps');
  const siteAsk = isNative && toolName === 'WebFetch' && !!site;
  const [confirmingExternal, setConfirmingExternal] = useState(false);
  // WHY (card #207): a comment tool reaching a file outside the chat's project
  // gets its own three-choice row — once / this chat / no — like the Browser's
  // site ask. "This chat" covers comments on any outside file until the chat
  // ends (Destin chose any-file over per-folder, 2026-10-29); it never covers
  // editing those files. Both surfaces flag the ask `external`: the native
  // path guard, and main.ts for Claude Code's comment server. A helper's ask
  // keeps the plain row — a helper can never hold a chat-wide grant.
  const outsideComments = external === true && !specialistName && bareDocCommentsToolName(toolName ?? '') !== null;
  // Consequence-gated confirm strip (deny-listed asks) — mirrors the delete-model
  // confirm in LocalModelsSection: replace the button row with a plain-language
  // warning + Cancel / confirm.
  const [confirmingAlways, setConfirmingAlways] = useState(false);

  // M5 2c — the widths this command may be granted at. The card shows what the
  // SHARED derivation produced and never builds a pattern itself; it sends back
  // only which option was chosen (see alwaysAllowDecision). Only native asks
  // carry a real Bash command — CC asks keep their suggestions-driven behavior.
  const grantOptions = useMemo(
    () => (typeof command !== 'string' ? [] : agyGrant ? agyGrantOptions(command, agySites) : isNative ? bashGrantOptions(command, { chains: chainsHonoured === true }) : []),
    [isNative, agyGrant, agySites, command, chainsHonoured],
  );
  // A Bash ask whose command yields NO option may not be always-allowed at all
  // (a bare `git push`: its target is not in the command and changes underneath
  // the grant). Non-Bash native asks have no options and are unaffected.
  const noGrantNote = useMemo(
    () => (isNative && typeof command === 'string' ? bashNoGrantNote(command) : null),
    [isNative, command],
  );
  // Q-2/Q-3: an ordinary file-edit ask (not outside the project, not a helper's, no floor) gets an "Allow for this chat"
  // button, and its Always allow asks "this file or this folder?". Same list the shared module gave main, so the
  // sentence and the stored rule cannot disagree.
  const editAsk = isNative && !specialistName && isFileEditTool(toolName) && typeof filePath === 'string' && !external && !floorStop;
  // WHY apart from editAsk: an Antigravity edit gets the same "this file or this folder?" but not the chat-long button.
  const editGrant = editAsk || (agyGrant && isFileEditTool(toolName) && typeof filePath === 'string');
  const editChoices = useMemo(() => (editGrant ? editGrantChoices(filePath) : []), [editGrant, filePath]);
  const choices: Array<{ scope: GrantScope; label: string; limits: string; parts?: string[] }> = grantOptions.length > 0 ? grantOptions : editChoices;
  const noGrantPossible = isNative && typeof command === 'string' && grantOptions.length === 0;
  // Which width the user picked. Preselected narrow; irrelevant when the
  // derivation offered only one option (see chosenScope).
  const [grantPick, setGrantPick] = useState<GrantScope>('exact');
  const chosenScope: GrantScope = choices.length === 1 ? choices[0].scope : grantPick;
  const chosen = choices.find((o) => o.scope === chosenScope) ?? choices[0];
  const canAlwaysAllow = (hasSuggestions || isNative) && !suppressAlwaysAllow && !noGrantPossible;
  // Both layouts start on index 0 — Yes / Run it, a one-time allow.
  // WHY: the generic row used to start on Always allow, so any Enter the card
  // caught saved a lasting rule; a stray key must never be able to do that
  // (2026-09-14). Always allow stays one arrow press away.
  const [focusIdx, setFocusIdx] = useState(0);
  const buttonsRef = useRef<(HTMLButtonElement | null)[]>([]);

  // Set when an answer got NO reply (the call rejected); cleared on the next try.
  const [unconfirmed, setUnconfirmed] = useState(false);
  // WHY a refusal is kept apart: when the host REFUSED an answer (and said why), "couldn't confirm it reached" would be false and unhelpful; the reason is shown instead.
  const [refusal, setRefusal] = useState<string | null>(null);
  const handleRespond = useCallback(async (decision: object) => {
    // A phone draws the answer at once and the helper sees it through; this component never waits (it is gone the moment the card is answered).
    if (onAnswerNow?.(decision)) return;
    setResponding(true);
    setUnconfirmed(false);
    setRefusal(null);
    try {
      // A non-tool ask is answered through its own channel, not the session's permission socket.
      const delivered = await (custom ? custom.answer(decision) : window.claude.session.respondToPermission(requestId, decision));
      if (delivered === false) {
        // The host confirmed the request is already closed — that one IS expired.
        console.warn('Permission response not delivered — socket already closed');
        setResponding(false);
        if (onFailed) onFailed();
        return;
      }
      if (onResponded) onResponded();
    } catch (err) {
      console.error('Failed to respond to permission:', err);
      setResponding(false);
      // WHY no onFailed here (error inventory 2026-09-10, false message 3): a
      // rejected respond is an UNANSWERED one — over remote access the 30-second
      // timeout, which remote-shim.ts documents as a request that MAY have run.
      // onFailed marks the card failed as "expired" and broadcasts that to every
      // device, asserting the answer was lost when it may have arrived. The card
      // stays answerable instead, and says what is actually known.
      const why = (err as { refusal?: unknown } | null)?.refusal;
      if (typeof why === 'string' && why) setRefusal(why); else setUnconfirmed(true);
    }
  }, [requestId, onResponded, onFailed, onAnswerNow, custom]);
  // Same sentence in every button layout below (and in the question card and the
  // buddy's compact strip): the answer's fate is unknown, so it says only that.
  const unconfirmedNote = refusal ? (
    // MOCKUP wording: the reason is main's own short sentence.
    <p role="alert" className="text-3xs text-fg-muted leading-relaxed">That answer wasn&apos;t accepted: {refusal}. Pick again and send it again.</p>
  ) : unconfirmed || answerUnconfirmed ? (
    <p role="alert" className="text-3xs text-fg-muted leading-relaxed">
      YouCoded couldn&apos;t confirm your answer reached the session. If this is still waiting for you, answer again.
    </p>
  ) : null;

  // The "Always allow" decision: CC sends its first real suggestion; native sends
  // the synthetic marker the broker reads as always.
  const alwaysAllowDecision = () =>
    canChooseAdmin ? { decision: { behavior: 'allow' }, adminApprovalScope } : hasSuggestions
      ? { decision: { behavior: 'allow' }, updatedPermissions: [suggestions![0]], ...(agyGrant ? { grantScope: chosenScope } : {}) }
      // A SELECTOR, never a pattern — the session re-derives the rule. Sending a
      // pattern from here would let the renderer write the top precedence layer.
      : { decision: { behavior: 'allow' }, updatedPermissions: [NATIVE_ALWAYS_ALLOW], grantScope: chosenScope };

  // Admin commands use the SAME consequence confirmation as other restricted actions.
  const onAlwaysAllow = useCallback(() => {
    if (canChooseAdmin || denyListed || choices.length > 0) { setConfirmingAlways(true); return; }
    handleRespond(alwaysAllowDecision());
  }, [canChooseAdmin, adminApprovalScope, denyListed, choices.length, handleRespond, hasSuggestions, suggestions, chosenScope]);

  // Keyboard order matches the visible row: Run it / Deny / Always allow.
  const actions = useRef<(() => void)[]>([]);
  actions.current = outsideComments
    ? [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        () => handleRespond({ decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true }),
        () => handleRespond({ decision: { behavior: 'deny' } }),
      ]
    : externalStop || budgetStop
    ? [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        () => handleRespond({ decision: { behavior: 'deny' } }),
        ...(externalStop ? [() => setConfirmingExternal(true)] : []),
      ]
    : fullAutoStop
    ? [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        () => handleRespond({ decision: { behavior: 'deny' } }),
        // Hidden (and so not in the arrow-key walk) when the ask can never be
        // remembered — the removal-target floor's stop is one.
        ...(suppressBroadChoice ? [] : [onAlwaysAllow]),
      ]
    : [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        ...(editAsk ? [() => handleRespond({ decision: { behavior: 'allow' }, allowEditsForChat: true })] : []),
        ...(canAlwaysAllow ? [onAlwaysAllow] : []),
        () => handleRespond({ decision: { behavior: 'deny' } }),
      ];
  const count = actions.current.length;
  // Button positions in the default row (keyboard focus and refs follow them).
  const chatIdx = editAsk ? 1 : -1;
  const alwaysIdx = canAlwaysAllow ? (editAsk ? 2 : 1) : -1;
  const noIdx = 1 + (editAsk ? 1 : 0) + (canAlwaysAllow ? 1 : 0);

  // Global keyboard navigation: arrows cycle, Enter activates. Suspended while
  // the consequence confirm is open so arrow/Enter don't drive the hidden row,
  // and while this card's chat is not the one on screen.
  const keysLive = useCardKeysLive();
  const popupOpen = usePopupOpen();
  useEffect(() => {
    if (responding || confirmingAlways || confirmingExternal || !keysLive || noKeyboard) return;
    const handler = (e: KeyboardEvent) => {
      // WHY: InputBar sends on an Enter that reaches the page body and marks it
      // handled. That one keypress is the message, not an answer to this card.
      if (e.defaultPrevented) return;
      // Don't steal keyboard events when user is typing in an input
      if (isTypingTarget(e.target as Element)) return;
      // WHY (Destin, approved in chat 2026-10-12): with a popup open, its keys are its own —
      // Enter on an empty spot in the popup answered this card behind it, and a digit could too.
      if (popupOpen()) return;

      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        setFocusIdx(prev => {
          const next = e.key === 'ArrowRight' ? (prev + 1) % count : (prev - 1 + count) % count;
          buttonsRef.current[next]?.focus();
          return next;
        });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        actions.current[focusIdx]?.();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [responding, confirmingAlways, confirmingExternal, keysLive, noKeyboard, focusIdx, count, popupOpen]);

  const pad = fingerSized() ? 'py-2' : 'py-1';
  const ring = 'ring-2 ring-white/40';

  // Consequence-gated confirm — plain-language warning before persisting a rule
  // for a deny-listed action. Cancel returns to the card (the buttons re-render).
  if (confirmingAlways) {
    return (
      <div className="px-3 py-2 space-y-2 border-t border-edge bg-inset/30">
        {/* The header carries the ask so the body only has to carry the risk.
            Naming the folder keeps the promise checkable — the remembered rule is
            cwd-scoped, so "in this folder" alone would be unverifiable. */}
        {/* The heading names what is actually being granted (compare R2·C): the
            shipped "this exact command" is FALSE the moment the only option is a
            named grant like "Always allow pushing to master", and ambiguous when
            there are two options to choose between. */}
        <p className="text-xs font-medium text-fg-2">
          {canChooseAdmin ? 'Always allow admin commands?' : choices.length > 1
            ? `Always allow this${folderName ? ` in ${folderName}` : ''}?`
            : choices.length === 1 && choices[0].scope === 'wide'
              ? `${choices[0].label}${folderName ? ` in ${folderName}` : ''}?`
              : `Always allow this exact command${folderName ? ` in ${folderName}` : ''}?`}
        </p>
        {(command ?? (editGrant ? filePath : undefined)) && (
          <p className="text-2xs leading-relaxed text-fg-2 bg-inset/70 px-2 py-1.5 rounded-sm break-all">
            {command ?? filePath}
          </p>
        )}
        {denyListed && (
          <p className="text-2xs text-fg-dim leading-relaxed">
            {/* Owner-set copy (2026-08-12), shared by every mode's confirm. The
                rule also applies to the REST OF THIS SESSION — the "future
                sessions" understatement was accepted knowingly. Gated on
                denyListed: an ordinary command never carried this warning, and
                showing "may delete files" over `npm run build` would be the
                misleading-error failure in a different costume. */}
            {/* Destin's 2026-08-26/27 copy review: "This can delete", and the
                "during future sessions" hedge dropped — the rule is simply on
                from now on in this project. */}
            {canChooseAdmin ? "This runs with full control of your computer, and you won't be asked again within the scope you choose."
              : "This can delete files or change published code, and you won't be asked again in this project."}
          </p>
        )}
        {/* The width choice. Only rendered when the derivation actually produced
            two — a named grant replaces its exact rung rather than sitting beside
            it, so every `git push` lands on the single-option path. */}
        {canChooseAdmin ? <AdminApprovalChoices scope={adminApprovalScope} onChange={setAdminApprovalScope} responding={responding} /> : choices.length > 1 && (
          <RadioGroup
            options={choices.map((o) => o.scope)}
            value={chosenScope}
            onChange={(next) => setGrantPick(next as GrantScope)}
            aria-label="How much to allow"
            className="flex flex-col gap-1.5 pt-0.5"
          >
            {choices.map((o) => (
              <button
                key={o.scope}
                type="button"
                disabled={responding}
                onClick={() => setGrantPick(o.scope)}
                className="flex items-start gap-2 text-left disabled:opacity-50 rounded-md px-1 -mx-1 state-layer"
              >
                <Radio checked={chosenScope === o.scope} onChange={() => setGrantPick(o.scope)} className="mt-0.5" />
                <span className="text-2xs text-fg-2 break-all">
                  {o.scope === 'exact' ? (editGrant ? 'Only this file' : 'Only this exact command') : o.label}
                </span>
              </button>
            ))}
          </RadioGroup>
        )}
        {/* What the grant will NOT cover. This is the item's ONLY warning about
            the two cases that re-ask anyway (a chained command, a flag that
            changes what the command does) — the after-the-fact explanation was
            deliberately dropped, so this line is load-bearing. Settled R2·C. */}
        {/* Q-1: a joined-up command's "each part" choice lists what will be remembered, one line per part. */}
        {!canChooseAdmin && chosen?.parts && chosen.parts.length > 0 && (
          <ul aria-label="What will be remembered" className="list-disc pl-4 space-y-0.5 text-2xs text-fg-2 break-all">
            {chosen.parts.map((part) => <li key={part}>{part}</li>)}
          </ul>
        )}
        {!canChooseAdmin && chosen && (
          <p className="text-3xs text-fg-muted leading-relaxed">{chosen.limits}</p>
        )}
        <div className="flex items-center gap-2">
          {/* "Allow once" IS the plain-allow decision, so it wears the same green
              as Yes. Previously this slot was Cancel, which dead-ended back on the
              button row and still left the user owing an answer.

              These permission buttons deliberately do NOT go through ui/Button
              (spec §11, change 61). Their green/red/blue are STATUS colors, not
              theme surfaces — desktop/CLAUDE.md keeps those hardcoded — and
              Destin explicitly kept the red on "Always allow" even though red
              means "No" one row down: muscle memory on the app's most-clicked
              control beats colour-semantics tidiness. Only the radius normalizes
              to the app's one control radius (was rounded-sm). */}
          <button
            disabled={responding}
            onClick={() => handleRespond({ decision: { behavior: 'allow' } })}
            className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50`}
          >
            Nevermind, allow once
          </button>
          <button
            disabled={responding}
            onClick={() => handleRespond(alwaysAllowDecision())}
            className={`px-3 ${pad} text-xs font-medium rounded-lg bg-red-400/60 hover:bg-red-400/80 text-red-100 transition-colors disabled:opacity-50`}
          >
            Always allow
          </button>
        </div>
        {unconfirmedNote}
      </div>
    );
  }

  // Card #267: an ask that spends money. Same frame, question and note as the generic ask below; only the buttons differ
  // (flush right; the generic ask's own button pills).
  // Absent `custom.money`, nothing here runs and every other ask is unchanged.
  if (custom?.money) {
    const m = custom.money;
    return (
      <div className={bare ? 'space-y-2' : 'px-3 py-2 border-t border-edge bg-inset/30 space-y-2'}>
        <p className="text-xs font-medium text-fg-2 break-words">{custom.question}</p>
        {custom.body}
        {custom.note && <p className="text-3xs text-fg-muted leading-relaxed">{custom.note}</p>}
        {/* Same row, order and left edge as the generic ask (Yes first, then the chat-wide choice, then No). */}
        <div className={`flex flex-wrap items-center gap-2 ${m.approveVariant === 'primary' ? 'justify-end' : ''}`}>
          {m.approveVariant === 'primary' ? (
            // A step that is not an approval (Connect a provider). WHY the outlined button first and the filled one LAST, flush right: that is
            // the approved picture (design3-media-approval-b-header-chatgpt-only / -no-provider) and the guide's rule that the primary sits at the right end.
            <>
              <Button variant="secondary" size="sm" disabled={responding} onClick={() => handleRespond({ decision: { behavior: 'deny' } })}>{m.decline}</Button>
              <Button variant="primary" size="sm" disabled={responding || m.approveDisabled} onClick={() => handleRespond({ decision: { behavior: 'allow' } })}>{m.approve}</Button>
            </>
          ) : (
            // Destin (2026-11-18): "just use normal approval card styling" - the very pills the generic ask uses
            // (green yes, blue chat-wide choice, red no), in its order, with this ask's words.
            <>
              <button disabled={responding || m.approveDisabled} onClick={() => handleRespond({ decision: { behavior: 'allow' } })}
                className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50`}>{m.approve}</button>
              {m.chat && <button disabled={responding} onClick={() => handleRespond({ decision: { behavior: 'allow' }, allowForChat: true })}
                className={`px-3 ${pad} text-xs font-medium rounded-lg whitespace-nowrap ${BROAD_ALLOW_COLORS} transition-colors disabled:opacity-50`}>{m.chat}</button>}
              <button disabled={responding} onClick={() => handleRespond({ decision: { behavior: 'deny' } })}
                className={`px-3 ${pad} text-xs font-medium rounded-lg bg-red-400/60 hover:bg-red-400/80 text-red-100 transition-colors disabled:opacity-50`}>{m.decline}</button>
            </>
          )}
          {m.lead}
        </div>
        {unconfirmedNote}
      </div>
    );
  }

  if (outsideComments) return (
    <OutsideCommentsAsk inset={bare} responding={responding} focusIdx={focusIdx} buttonsRef={buttonsRef}
      pad={pad} ring={ring} unconfirmedNote={unconfirmedNote} onChoose={(i) => actions.current[i]()} />
  );

  if (confirmingExternal || externalStop || budgetStop || fullAutoStop) return (
    <FullAutoStops
      kind={externalStop || confirmingExternal ? 'external' : budgetStop ? 'budget' : 'danger'}
      inset={bare} confirmingExternal={confirmingExternal} toolName={toolName} command={command}
      floorStop={floorStop} suppressAlwaysAllow={suppressBroadChoice}
      adminOutsideFullAuto={adminStop && permissionMode !== 'full-auto'}
      specialistName={specialistName} folderName={folderName} responding={responding}
      focusIdx={focusIdx} buttonsRef={buttonsRef} pad={pad} ring={ring} unconfirmedNote={unconfirmedNote}
      onAllow={() => handleRespond({ decision: { behavior: 'allow' } })}
      onDeny={() => handleRespond({ decision: { behavior: 'deny' } })}
      onAlways={onAlwaysAllow} onOpenExternal={() => setConfirmingExternal(true)}
      onBackExternal={() => setConfirmingExternal(false)}
      onGrantExternal={() => handleRespond({ decision: { behavior: 'allow' }, allowExternalEditsForSession: true })}
    />
  );

  return (
    // Same §11/change-61 carve-out as the confirm row above: status colors stay,
    // radius normalizes. The `ring` here is NOT a focus ring — it tracks focusIdx,
    // the Arrow Left/Right roving selection. Arrow keys also move real DOM focus
    // (buttonsRef[next].focus()), so adding ui/Button's focus-visible ring would
    // paint an accent ring on top of this one on the selected button. Left alone
    // on purpose; don't "finish the migration" by adding FOCUS_RING here.
    <div className={bare ? 'space-y-1.5' : 'px-3 py-2 border-t border-edge bg-inset/30 space-y-1.5'}>
    {/* Ask first, websites: the question names the site, like the other asks' headings
        ("Always allow this exact command?"), so the person never has to infer it from
        the card's header line. */}
    {siteAsk && <p className="text-xs font-medium text-fg-2 break-all">Visit {site}?</p>}
    {custom && <p className="text-xs font-medium text-fg-2 break-words">{custom.question}</p>}
    {/* WHY flex-wrap: an edit ask has four buttons; at phone width a whole button dropping to the next row reads
        cleaner than a label split in two (same as OutsideCommentsAsk). */}
    <div className="flex flex-wrap items-center gap-2">
      <button
        ref={el => { buttonsRef.current[0] = el; }}
        disabled={responding}
        onClick={() => handleRespond({ decision: { behavior: 'allow' } })}
        className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50 ${focusIdx === 0 ? ring : ''}`}
      >
        Yes
      </button>
      {/* Q-2: edits only. Allows edits until this chat ends; nothing is saved to Settings.
          WHY this label and colour (round-3 deck E-1, "not how we've styled this anywhere else"): it copies the one
          existing chat-long button, OutsideCommentsAsk's "Allow for this chat" — same words, same blue — instead of
          the pale one-off green it had. */}
      {editAsk ? (
        <button
          ref={el => { buttonsRef.current[chatIdx] = el; }}
          disabled={responding}
          onClick={() => handleRespond({ decision: { behavior: 'allow' }, allowEditsForChat: true })}
          className={`px-3 ${pad} text-xs font-medium rounded-lg whitespace-nowrap ${BROAD_ALLOW_COLORS} transition-colors disabled:opacity-50 ${focusIdx === chatIdx ? ring : ''}`}
        >
          Allow for this chat
        </button>
      ) : null}
      {canAlwaysAllow ? (
        <button
          ref={el => { buttonsRef.current[alwaysIdx] = el; }}
          disabled={responding}
          onClick={onAlwaysAllow}
          className={`px-3 ${pad} text-xs font-medium rounded-lg ${BROAD_ALLOW_COLORS} transition-colors disabled:opacity-50 ${focusIdx === alwaysIdx ? ring : ''}`}
        >
          Always allow
        </button>
      ) : null}
      <button
        ref={el => { buttonsRef.current[noIdx] = el; }}
        disabled={responding}
        onClick={() => handleRespond({ decision: { behavior: 'deny' } })}
        className={`px-3 ${pad} text-xs font-medium rounded-lg bg-red-400/60 hover:bg-red-400/80 text-red-100 transition-colors disabled:opacity-50 ${focusIdx === noIdx ? ring : ''}`}
      >
        No
      </button>
    </div>
      {/* Why there is no "Always allow" here. Without it a missing button on a
          command the user runs constantly reads as a bug rather than a decision
          (compare R2·C). Shape-owned copy — see CommandShape.noGrantNote. */}
      {noGrantPossible && noGrantNote && !floorStop && (
        <p className="text-3xs text-fg-muted leading-relaxed">{noGrantNote}</p>
      )}
      {/* A floor below the rules forced this card (rm-target / secret paths):
          say why it has no "Always allow" and will keep asking. Replaces the
          shape note above so the card never gives two reasons. */}
      {floorStop && (
        <p className="text-3xs text-fg-muted leading-relaxed">{floorAskNote(floorStop)}</p>
      )}
      {/* What each answer covers, in words — Yes is per chat (not per page) and
          Always allow is per site and folder, which the buttons alone cannot say. */}
      {siteAsk && (
        <p className="text-3xs text-fg-muted leading-relaxed">
          Yes lets the assistant visit {site} for the rest of this chat.
          {canAlwaysAllow ? ` Always allow remembers ${site}${folderName ? ` in ${folderName}` : ''}.` : ''}
        </p>
      )}
      {custom?.note && <p className="text-3xs text-fg-muted leading-relaxed">{custom.note}</p>}
      {/* D2: the promise "Always allow" is about to make, in the user's words.
          Gated on canAlwaysAllow so it never describes a button that isn't
          rendered — the failure the noGrantNote above exists to avoid. */}
      {editAsk && (
        <p className="text-3xs text-fg-muted leading-relaxed">
          {/* WHY shorter (round-3 E-1): one clause, in the same words as the button, like OutsideCommentsAsk's note. */}
          Allow for this chat covers edits in this project until the chat ends.
        </p>
      )}
      {canAlwaysAllow && alwaysAllowNote && (
        <p className="text-3xs text-fg-muted leading-relaxed">{alwaysAllowNote}</p>
      )}
      {unconfirmedNote}
    </div>
  );
}
