// Every request for a Yes: the card, its answers, what "Always allow" offers, and the box a No opens.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { FloorStop } from '../../../shared/types';
import { alwaysChoices, type AlwaysChoice } from './always-choices';
import { runsWhatComesIn } from '../../../shared/shell-words';
import { bashNoGrantNote } from '../../../shared/bash-grant-shapes';
import { isFileEditTool } from '../../../shared/edit-grants';
import { MAX_NOTE } from '../../../shared/declined-result';
import { bareDocCommentsToolName } from '../../../shared/doc-comments-mcp';
import { isTypingTarget, isInteractiveTarget } from '../../utils/is-typing-target';
import { useCardKeysLive } from '../../state/card-keys-context';
import { useEscClose, usePopupOpen } from '../../hooks/use-esc-close';
import { Menu, MenuItem } from '../ui/Menu';
import { CloseButton, Textarea } from '../ui';
import { AskButton, AskCommand, AskFoot, AskFrame, AskBox } from '../ask-card/AskCard';
import type { Glyph } from '../ask-card/glyphs';
import { dangerOf } from '../ask-card/danger';
import { useAskQueuePlace } from '../ask-card/queue-context';
import { AdminApprovalChoices, type AdminApprovalScope } from '../permissions/AdminApprovalChoices';
import { ScopeChoices } from '../permissions/ScopeChoices';
import { usePermissionRespond, UnconfirmedNote } from './use-permission-respond';

const ALLOW = { decision: { behavior: 'allow' } };
const DENY = { decision: { behavior: 'deny' } };

/** What a No was going to say, kept while an answer sent from a phone may still come back undelivered. */
const drafts = new Map<string, string>();
function keepDraft(id: string, text: string) {
  drafts.delete(id);
  if (text) drafts.set(id, text);
  if (drafts.size > 20) drafts.delete(drafts.keys().next().value!);
}

export interface AskWords { icon: Glyph; title: string; why?: ReactNode; thing?: ReactNode; /** Beside the title, after the count; gone while a confirm shows its Back. */ aside?: ReactNode }

export interface PermissionAskProps {
  requestId: string;
  /** The card around the buttons. Absent inside a helper's own card, which already shows the request. */
  card?: AskWords;
  /** A request that is not a tool call (the browser's, a picture's): its own answer route and button words. */
  custom?: { yes?: string; no?: string; yesDisabled?: boolean; chat?: string; /** Its answer can carry what the person writes with a No. */ note?: boolean; answer: (decision: object) => Promise<unknown> };
  /** Sends a tool call's answer in place of the chat's own route, keeping the card's look. */
  answer?: (decision: object) => Promise<unknown>;
  toolName?: string;
  command?: string;
  /** An outside agent's command: it colours the card, and no rule is ever offered for it. */
  agentCommand?: string;
  filePath?: string;
  site?: string;
  suggestions?: string[];
  denyListed?: boolean;
  floorStop?: FloorStop;
  risk?: FloorStop;
  /** Why Full auto's automatic check asked. */
  checkNote?: string;
  external?: boolean;
  permissionMode?: 'ask' | 'auto-edit' | 'plan' | 'full-auto';
  /** This session's shell reads a joined-up command the way the engine does, so its parts can be remembered. */
  chainsHonoured?: boolean;
  /** Saved rules belong to this folder. */
  folderName?: string;
  specialistName?: string;
  /** A rule could never be used for this request, so none is offered. */
  suppressAlwaysAllow?: boolean;
  /** How wide "Always allow" is, where only the caller knows. */
  alwaysAllowNote?: string;
  /** A Yes could not work (a helper with no model): only No is offered. */
  blocked?: boolean;
  /** Click or tap only: a helper's request beside the main one must not take its Enter. */
  noKeyboard?: boolean;
  /** Nothing would read what the person writes with a No. */
  noNote?: boolean;
  onResponded?: () => void;
  onFailed?: () => void;
  /** On a phone, answers at once and sees it through (state/phone-actions.ts); true when it took it. */
  onAnswerNow?: (decision: object) => boolean;
  answerUnconfirmed?: boolean;
}

/** A confirm opens under the button that asked for it: the second click of a double-click must not agree to it. */
const secondOfDouble = (e: MouseEvent) => e.detail > 1;

type Step = 'ask' | 'note' | 'always' | 'outside';

export function PermissionAsk(props: PermissionAskProps) {
  const {
    requestId, card, custom, toolName, command, agentCommand, filePath, site, suggestions, denyListed, floorStop, risk, checkNote, external, permissionMode,
    chainsHonoured, folderName, specialistName, suppressAlwaysAllow, alwaysAllowNote, blocked = false, noKeyboard = false, noNote = false,
    onResponded, onFailed, onAnswerNow, answerUnconfirmed = false, answer,
  } = props;
  const { responding, failure, respond } = usePermissionRespond(onResponded, onFailed);
  const place = useAskQueuePlace();
  const [step, setStep] = useState<Step>(() => (answerUnconfirmed && drafts.has(requestId) ? 'note' : 'ask'));
  const [note, setNote] = useState(() => drafts.get(requestId) ?? '');
  const [menuOpen, setMenuOpen] = useState(false);

  const isNative = requestId.startsWith('native-');
  const fullAuto = permissionMode === 'full-auto';
  const danger = useMemo(
    () => (custom ? null : dangerOf({ toolName, command: command ?? agentCommand, denyListed, floorStop, risk, checkNote, external, permissionMode })),
    [custom, toolName, command, agentCommand, denyListed, floorStop, risk, checkNote, external, permissionMode],
  );
  // `sudo bash`: no answer about it can be kept.
  const canChooseAdmin = !custom && isNative && (floorStop === 'admin' || (!floorStop && /^\s*sudo\s/.test(command ?? '')))
    && !runsWhatComesIn(command ?? '');
  const outsideEdit = isNative && fullAuto && external === true && !specialistName && isFileEditTool(toolName);
  // A helper can never hold a chat-wide grant.
  const outsideComments = external === true && !specialistName && bareDocCommentsToolName(toolName ?? '') !== null;
  const always = useMemo(
    () => alwaysChoices({ isNative, suggestions, command, filePath, toolName, chainsHonoured, specialistName, external, floorStop, stopped: !!checkNote, folderName }),
    [checkNote, isNative, suggestions, command, filePath, toolName, chainsHonoured, specialistName, external, floorStop, folderName],
  );
  const choices = suppressAlwaysAllow ? [] : always;
  const [scope, setScope] = useState('');
  const chosen = choices.find((c) => c.id === scope) ?? choices[0];
  const [adminScope, setAdminScope] = useState<AdminApprovalScope>('command');
  const noGrantNote = useMemo(
    () => (isNative && !floorStop && typeof command === 'string' ? bashNoGrantNote(command) : null),
    [isNative, floorStop, command],
  );

  const send = useCallback(async (decision: object) => {
    if (performance.now() < place.readyAt) return;
    if (onAnswerNow?.(decision)) return;
    await respond(() => (custom ? custom.answer(decision) : answer ? answer(decision) : window.claude.session.respondToPermission(requestId, decision)));
  }, [place, onAnswerNow, respond, custom, answer, requestId]);
  const yes = () => void send(ALLOW);
  const hasNote = (!custom || custom.note === true) && !noNote && !requestId.startsWith('agy:');
  const no = () => { if (hasNote) setStep('note'); else void send(DENY); };
  const sayNo = () => {
    const said = note.trim();
    keepDraft(requestId, said);
    void send(said ? { decision: { behavior: 'deny', note: said } } : DENY);
  };

  const broad = (choices.length === 1 && choices[0].button) || 'Always allow';
  // The broader answer on the left.
  const lead: { label: string; run: () => void; menu?: AlwaysChoice[] } | null =
    blocked ? null
    : custom?.chat ? { label: custom.chat, run: () => void send({ ...ALLOW, allowForChat: true }) }
    : outsideComments ? { label: 'Allow for this chat', run: () => void send({ ...ALLOW, allowOutsideCommentsForSession: true }) }
    : outsideEdit ? { label: 'Allow for this session', run: () => setStep('outside') }
    : canChooseAdmin ? { label: 'Always allow', run: () => setStep('always') }
    : choices.length === 0 ? null
    : danger ? { label: broad, run: () => setStep('always') }
    : choices.length === 1 ? { label: broad, run: () => void send(choices[0].decision) }
    : { label: 'Always allow', run: () => setMenuOpen((o) => !o), menu: choices };

  // Shown order. A Yes is where the highlight starts: never the broader answer, or a stray Enter saves a rule.
  const actions = blocked ? [no] : [...(lead ? [lead.run] : []), no, yes];
  const yesAt = actions.length - 1;
  // Counted back from Yes: a third button that arrives late (a specialist being looked up) must not move the highlight.
  const [fromYes, setFromYes] = useState(0);
  const at = Math.max(0, yesAt - fromYes);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const act = useRef(actions);
  act.current = actions;

  const keysLive = useCardKeysLive();
  const popupOpen = usePopupOpen();
  const back = useCallback(() => setStep('ask'), []);
  useEscClose(keysLive && step !== 'ask', back, { notPopup: true });
  useEffect(() => {
    // Blocked: a stray Enter, which means Yes on every other card, must not quietly mean No.
    if (responding || step !== 'ask' || !keysLive || noKeyboard || blocked) return;
    const onKey = (e: KeyboardEvent) => {
      // A held key was pressed for whatever was here before. `defaultPrevented`: the message box already sent on it.
      if (e.defaultPrevented || e.repeat || isTypingTarget(e.target as Element) || popupOpen()) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const n = act.current.length;
        const next = (at + (e.key === 'ArrowRight' ? 1 : n - 1)) % n;
        setFromYes(n - 1 - next);
        buttons.current[next]?.focus();
      } else if (e.key === 'Enter') {
        // A focused button gets its own Enter.
        if (isInteractiveTarget(e.target as Element)) return;
        e.preventDefault();
        act.current[at]?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [responding, step, keysLive, noKeyboard, blocked, at, popupOpen]);

  const failed = failure?.refusal
    ? <p role="alert" className="px-1.5 pt-2 text-xs leading-snug text-fg-2">That answer wasn&apos;t accepted: {failure.refusal}. Pick again and send it again.</p>
    : failure || answerUnconfirmed ? <div className="px-1.5 pt-2"><UnconfirmedNote /></div> : null;

  const confirming = step === 'always' || step === 'outside';
  // A finger has no Esc: without this, a confirm has no way back to No.
  const aside = confirming ? <>{place.count}<CloseButton size="icon-sm" label="Back" disabled={responding} onClick={back} /></> : card?.aside ? <>{place.count}{card.aside}</> : place.count;
  const frame = (words: AskWords, isDanger: boolean, body: ReactNode) => (card
    ? <AskFrame icon={words.icon} title={words.title} why={words.why} danger={isDanger} aside={aside}>{words.thing}{body}{failed}</AskFrame>
    : <div className={isDanger ? 'ask-danger-inline' : undefined}>{(isDanger || step !== 'ask') && <div className="flex items-start gap-2"><p className="min-w-0 flex-1 text-xs font-medium text-fg">{words.title}</p>{confirming && <CloseButton size="icon-sm" label="Back" disabled={responding} onClick={back} />}</div>}{words.why && <div className="text-xs leading-snug text-fg-2">{words.why}</div>}{step !== 'ask' && words.thing}{body}{failed}</div>);

  if (step === 'always') {
    const what = command ? <AskCommand command={command} /> : filePath ? <AskBox mono>{filePath}</AskBox> : card?.thing;
    // Claude Code keeps its own rules, some only for the chat: its choice says where.
    const lasting = alwaysAllowNote ? alwaysAllowNote : chosen?.id === 'cc' ? chosen.covers : canChooseAdmin ? "You won't be asked again within the scope you choose. Password entry is still required when needed." : "You won't be asked again in this project.";
    return frame({
      icon: 'terminal',
      title: canChooseAdmin ? 'Always allow admin commands?' : choices.length === 1 && chosen.question ? chosen.question : `Always allow this${folderName && !alwaysAllowNote ? ` in ${folderName}` : ''}?`,
      why: [checkNote ? '' : danger?.note, lasting, checkNote ? 'Full auto will no longer check it first.' : '', !canChooseAdmin && choices.length === 1 && chosen.id !== 'cc' ? chosen.limits : ''].filter(Boolean).join(' '),
      thing: what,
    }, true, (
      <>
        {canChooseAdmin ? <AdminApprovalChoices scope={adminScope} onChange={setAdminScope} responding={responding} />
          : choices.length > 1 && <ScopeChoices options={choices.map((c) => ({ id: c.id, label: c.label, limits: c.limits, parts: c.parts }))} value={chosen.id} onChange={setScope} disabled={responding} />}
        <AskFoot lead={<AskButton tone="always" disabled={responding} onClick={(e) => void (secondOfDouble(e) || send(canChooseAdmin ? { ...ALLOW, adminApprovalScope: adminScope } : chosen.decision))}>{canChooseAdmin ? 'Always allow' : broad}</AskButton>}>
          <AskButton tone="yes" disabled={responding} onClick={yes}>Just this once</AskButton>
        </AskFoot>
      </>
    ));
  }

  if (step === 'outside') {
    return frame({
      icon: 'pencil',
      title: 'Allow outside edits for this session?',
      why: `The main assistant could then edit files in all outside folders, not just this one.${folderName ? ` The project folder is ${folderName}.` : ''} Specialists stay within their assigned work directories. This ends when the session closes and resets if you resume it. Credential and secret files stay blocked.`,
      thing: filePath ? <AskBox mono>{filePath}</AskBox> : undefined,
    }, true, (
      <AskFoot lead={<AskButton tone="always" disabled={responding} onClick={(e) => void (secondOfDouble(e) || send({ ...ALLOW, allowExternalEditsForSession: true }))}>Allow for this session</AskButton>}>
        <AskButton tone="yes" disabled={responding} onClick={yes}>Just this once</AskButton>
      </AskFoot>
    ));
  }

  // One wide choice is described here because pressing it asks nothing more.
  const covers = lead && !lead.menu && !danger && !custom && !outsideComments && !canChooseAdmin ? choices[0]?.covers ?? '' : '';
  const why = [
    danger?.note,
    card?.why,
    specialistName && (fullAuto || checkNote) && danger ? `${specialistName} requested this.` : '',
    site && isNative && toolName === 'WebFetch' ? 'Yes covers this website for the rest of this chat.' : '',
    outsideComments ? "It is outside this chat's project. Allow for this chat covers comments on any outside file until the chat ends. Word and Excel comments are saved inside the file; other files are never changed." : '',
    covers,
    lead && alwaysAllowNote,
    noGrantNote,
  ].filter(Boolean);
  const words: AskWords = {
    icon: card?.icon ?? 'terminal',
    title: danger?.title ?? card?.title ?? '',
    why: why.length > 0 ? why.map((w, i) => <span key={i}>{w}{i < why.length - 1 ? ' ' : ''}</span>) : undefined,
    thing: card?.thing,
  };

  if (step === 'note') {
    return frame(words, !!danger, (
      <div className="ask-foot">
        <Textarea
          autoFocus rows={1} size="sm" className="ask-note" value={note} maxLength={MAX_NOTE} disabled={responding}
          placeholder="Do this instead…" aria-label="What to do instead"
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); sayNo(); } }}
        />
        <div className="ask-foot-pair ask-foot-snug">
          <AskButton tone="quiet" disabled={responding} onClick={back}>Back</AskButton>
          <AskButton tone="no" disabled={responding} onClick={sayNo}>Say no</AskButton>
        </div>
      </div>
    ));
  }

  const offset = lead ? 1 : 0;
  const reg = (i: number) => (el: HTMLButtonElement | null) => { buttons.current[i] = el; };
  const leadButton = lead && (
    <AskButton ref={reg(0)} tone="always" current={!noKeyboard && at === 0} disabled={responding} menu={!!lead.menu} aria-haspopup={lead.menu ? 'menu' : undefined} aria-expanded={lead.menu ? menuOpen : undefined} onClick={lead.run}>{lead.label}</AskButton>
  );
  return frame(words, !!danger, (
    // The highlight follows Tab, so it never points at one button while Enter runs another.
    <div onFocus={(e) => { const i = buttons.current.indexOf(e.target as unknown as HTMLButtonElement); if (i >= 0) setFromYes(yesAt - i); }}>
      <AskFoot lead={lead?.menu ? (
        <div className="ask-lead">
          <Menu open={menuOpen} onOpenChange={setMenuOpen} label="Always allow" className="ask-menu" trigger={leadButton}>
            {lead.menu.map((c) => (
              <MenuItem key={c.id} disabled={responding} onSelect={() => void send(c.decision)}>
                <span className="block text-fg break-words">{c.menu ?? c.label}</span>
                {c.parts?.map((p) => <span key={p} className="block font-mono text-fg-2 break-all">{p}</span>)}
                {c.short && <span className={`block text-2xs leading-snug text-fg-dim line-clamp-2 ${command || c.id === 'exact' ? 'font-mono break-all' : ''}`}>{c.short}</span>}
              </MenuItem>
            ))}
          </Menu>
        </div>
      ) : leadButton}>
        <AskButton ref={reg(blocked ? 0 : offset)} tone="no" current={!noKeyboard && !blocked && at === offset} disabled={responding} onClick={no}>{custom?.no ?? 'No'}</AskButton>
        {!blocked && <AskButton ref={reg(offset + 1)} tone="yes" current={!noKeyboard && at === offset + 1} disabled={responding || custom?.yesDisabled} onClick={yes}>{custom?.yes ?? 'Yes'}</AskButton>}
      </AskFoot>
    </div>
  ));
}
