// Watching, the rules in ONE place (design 2.1 limits, 5.5 peer door, threat model S-1/S-3/S-5/S-11).
// Three things live here and nowhere else, so a reader (or a test) finds each list once:
//   1. PEER_CHANNELS  - the allow-list of what a paired device may ask a host to do. Anything not listed is refused (fails closed).
//   2. WATCHER_LIMITS - what a device that is only watching cannot do (the phone's limits, on a computer too).
//   3. peer context   - who a peer is when the host serves its call.
import { isChatEffort } from '../../../shared/reasoning-types';
import { byKind, isMeshChatKind } from '../../../shared/mesh-chat-kind';
import type { Capabilities } from '../../../shared/capabilities';
import { capabilitiesForChat, type ChatCapabilities } from '../../../shared/watch-limits';
import { isClaudeControlRequest } from '../../../shared/claude-control-types';
import { isClaudeModelAlias } from '../../../shared/claude-models';
import { terminalKeyBytes } from '../../../shared/terminal-keys';
import type { MeshNewChatWish } from '../../../shared/mesh-devices-types';

// ---------------------------------------------------------------- 1. what a peer may call
export type PeerVerdict = { ok: true; payload: unknown } | { ok: false; refusal: string };

/** Peer text may hold newline and tab and nothing else that is a control character. WHY (S-1): raw control bytes
 *  (Escape, Shift+Tab sequences, Ctrl-C) are how terminal input changes permission mode or runs things; typed text never needs them. */
// eslint-disable-next-line no-control-regex
const BAD_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** The app's permission answer: `{ decision: { behavior: 'allow' | 'deny' }, ...optional extras }` (ToolCard.tsx). A closed list: unknown keys or wrong types make it NOT an app answer. Rebuilt, so nothing extra rides along. */
const ANSWER_FLAGS = ['allowOutsideCommentsForSession', 'allowEditsForChat', 'allowExternalEditsForSession'] as const;
const ANSWER_KEYS = ['decision', 'updatedPermissions', 'adminApprovalScope', 'grantScope', ...ANSWER_FLAGS];
/** Yes, or No; a No may carry the person's words (a note, or what to change in a plan). Passed on whole: the running device shortens them as it does its own. */
function answerInner(d: Record<string, unknown>): Record<string, unknown> | null {
  const { behavior, ...words } = d;
  const keys = Object.keys(words);
  if (behavior !== 'allow' && behavior !== 'deny') return null;
  if (!keys.length) return { behavior };
  if (behavior !== 'deny' || keys.length !== 1) return null;
  if (keys[0] === 'note') return text(words.note) ? { behavior, note: words.note } : null;
  const input = words.updatedInput;
  return keys[0] === 'updatedInput' && plain(input) && Object.keys(input).length === 1 && text(input.feedback) ? { behavior, updatedInput: { feedback: input.feedback } } : null;
}
/** An answer carrying a part this build does not know (a newer device sent it). */
const newerAnswer = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some((k) => !(ANSWER_KEYS as readonly string[]).includes(k));
function permissionAnswer(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (newerAnswer(o)) return null;
  const d = o.decision as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const inner = answerInner(d);
  if (!inner) return null;
  const out: Record<string, unknown> = { decision: inner };
  if (o.updatedPermissions !== undefined) {
    // a suggestion list (CC) or the native selector marker: plain JSON, small
    if (!Array.isArray(o.updatedPermissions) || o.updatedPermissions.length > 8 || JSON.stringify(o.updatedPermissions).length > 8192) return null;
    out.updatedPermissions = o.updatedPermissions;
  }
  for (const k of ['adminApprovalScope', 'grantScope'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'string' || (o[k] as string).length > 32) return null;
    out[k] = o[k];
  }
  for (const k of ANSWER_FLAGS) {
    if (o[k] === undefined) continue;
    if (o[k] !== true) return null;
    out[k] = true;
  }
  return out;
}

// ---------------------------------------------------------------- Destin, watching deck W-13, 2026-12-07: full parity
// Everything a person can do in a chat on the device that runs it, they can do the same way from another paired device. Each ability below is a NAMED call with a CLOSED
// schema (the payload is rebuilt, so an extra field never reaches the host), keyed by the chat's own ids; the host puts in its OWN session id (host-port.ts), never one a peer wrote.
// Raw terminal typing (`session:input`) stays never-for-peers: messages that start with "/" or hold "@" or attachments go through these calls instead.
const SEND_ID = /^[A-Za-z0-9._:-]{1,80}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_TEXT = 262144;
const ITEM_ID = /^[^\u0000-\u001f\u007f]{1,256}$/;
type Obj = Record<string, unknown>;
const plain = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
// WHY strict here: these are commands a peer makes THIS computer run. A newer part may limit one, so it is refused, and said as 'update-needed' (checkPeerCall)
let sawUnknown = false;
const onlyKeys = (o: Obj, allowed: readonly string[]): boolean => { const ok = Object.keys(o).every((k) => allowed.includes(k)); if (!ok) sawUnknown = true; return ok; };
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_TEXT && !BAD_CONTROL.test(v);
/** At most 32 absolute-looking paths; WHERE they point is checked on the host after symlinks are resolved (attachment-paths.ts), because only the host's disk can say. */
function paths(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > 32) return null;
  for (const a of v) if (typeof a !== 'string' || a.length < 1 || a.length > 4096 || HAS_CONTROL.test(a)) return null;
  return [...(v as string[])];
}

/** The queue's actions a peer may ask for: the message path (identity, enqueue, lookup), stop, and the waiting-message items (remove, send-now, edit = checkout/ack/cancel, dismiss).
 */
function queueAction(a: unknown): Obj | null {
  if (!plain(a)) return null;
  switch (a.kind) {
    // `clear` (the /clear command) starts a NEW conversation id on the running device; from another device it is allowed (watching deck W-13) and the watching window follows (host-port.ts)
    case 'identity': case 'stop': case 'clear': return onlyKeys(a, ['kind']) ? { kind: a.kind } : null;
    case 'enqueue': {
      if (!onlyKeys(a, ['kind', 'queueId', 'payload']) || typeof a.queueId !== 'string' || !UUID.test(a.queueId) || !plain(a.payload)) return null;
      const p = a.payload;
      if (!onlyKeys(p, ['sendEpoch', 'sendId', 'originalText', 'displayContent', 'attachments'])) return null;
      const att = paths(p.attachments);
      if (typeof p.sendEpoch !== 'string' || !UUID.test(p.sendEpoch) || typeof p.sendId !== 'string' || !SEND_ID.test(p.sendId) || !text(p.originalText) || !text(p.displayContent) || !att) return null;
      return { kind: 'enqueue', queueId: a.queueId, payload: { sendEpoch: p.sendEpoch, sendId: p.sendId, originalText: p.originalText, displayContent: p.displayContent, attachments: att } };
    }
    case 'lookup': return onlyKeys(a, ['kind', 'queueId', 'sendId']) && typeof a.queueId === 'string' && UUID.test(a.queueId) && typeof a.sendId === 'string' && SEND_ID.test(a.sendId) ? { kind: 'lookup', queueId: a.queueId, sendId: a.sendId } : null;
    case 'remove': case 'send-now': case 'dismiss': return onlyKeys(a, ['kind', 'itemId']) && typeof a.itemId === 'string' && ITEM_ID.test(a.itemId) ? { kind: a.kind, itemId: a.itemId } : null;
    case 'checkout': case 'ack': case 'cancel': {
      // the token names the chat; the host puts its own id in (host-port.ts), so only the checkout id and revision are taken from the peer
      const t = a.token;
      if (!plain(t) || !onlyKeys(t, ['checkoutId', 'sessionId', 'draftRevision', 'sendEpoch']) || typeof t.checkoutId !== 'string' || !ITEM_ID.test(t.checkoutId)
        || typeof t.draftRevision !== 'number' || !Number.isSafeInteger(t.draftRevision) || t.draftRevision < 0 || (t.sendEpoch !== undefined && (typeof t.sendEpoch !== 'string' || !UUID.test(t.sendEpoch)))) return null;
      const token = { checkoutId: t.checkoutId, draftRevision: t.draftRevision, ...(t.sendEpoch === undefined ? {} : { sendEpoch: t.sendEpoch }) };
      if (a.kind === 'checkout') return onlyKeys(a, ['kind', 'itemId', 'token']) && typeof a.itemId === 'string' && ITEM_ID.test(a.itemId) ? { kind: 'checkout', itemId: a.itemId, token } : null;
      return onlyKeys(a, ['kind', 'token']) ? { kind: a.kind, token } : null;
    }
    default: return null;
  }
}
/** The pick on a card (shared/prompt-answer-types.ts), rebuilt from a closed list. Only ids and choices: the running device keys everything off ITS OWN card. */
const PROMPT_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const REQUEST_ID = /^(native-)?[A-Za-z0-9_-]{22,128}$/;
const shortText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max && !HAS_CONTROL.test(v);
function planAnswerOf(a: Obj): Obj | null {
  if (a.kind === 'choice' && onlyKeys(a, ['kind', 'number', 'label']) && Number.isSafeInteger(a.number) && (a.number as number) >= 1 && (a.number as number) <= 9 && shortText(a.label, 300)) return { kind: 'choice', number: a.number, label: a.label };
  // feedback follows the same text rules as a peer message (no control characters beyond newline and tab); the driver flattens it to one line
  if (a.kind === 'feedback' && onlyKeys(a, ['kind', 'text']) && text(a.text) && (a.text as string).length >= 1 && (a.text as string).length <= 2000) return { kind: 'feedback', text: a.text };
  if (a.kind === 'reject' && onlyKeys(a, ['kind'])) return { kind: 'reject' };
  return null;
}
function strMapOf(m: unknown): Record<string, string> | null {
  if (!plain(m) || Object.keys(m).length > 8) return null;
  const out: Record<string, string> = {};
  for (const k of Object.keys(m)) { if (!shortText(k, 1000) || !text(m[k]) || (m[k] as string).length > 8000) return null; out[k] = m[k] as string; }
  return out;
}
function orderedOf(v: unknown): Array<{ answer: string; note?: string; picked?: string[]; typed?: string }> | null {
  if (!Array.isArray(v) || v.length > 8) return null;
  const out: Array<{ answer: string; note?: string; picked?: string[]; typed?: string }> = [];
  for (const o of v) {
    if (!plain(o) || !onlyKeys(o, ['answer', 'note', 'picked', 'typed']) || !text(o.answer) || (o.note !== undefined && !text(o.note)) || (o.typed !== undefined && !text(o.typed))) return null;
    // picked / typed: Antigravity's form takes the ticked options and the typed words apart
    if (o.picked !== undefined && (!Array.isArray(o.picked) || o.picked.length > 32 || !o.picked.every(text))) return null;
    out.push({ answer: o.answer, ...(o.note === undefined ? {} : { note: o.note }), ...(o.picked === undefined ? {} : { picked: [...o.picked] as string[] }), ...(o.typed === undefined ? {} : { typed: o.typed }) });
  }
  return out;
}
function questionReplyOf(y: Obj): Obj | null {
  if (y.kind === 'deny') return onlyKeys(y, ['kind']) ? { kind: 'deny' } : null;
  if (y.kind !== 'answers' || !onlyKeys(y, ['kind', 'answers', 'notes', 'orderedAnswers'])) return null;
  const answers = strMapOf(y.answers);
  const notes = y.notes === undefined ? undefined : strMapOf(y.notes);
  const ordered = y.orderedAnswers === undefined ? undefined : orderedOf(y.orderedAnswers);
  if (!answers || notes === null || ordered === null) return null;
  return { kind: 'answers', answers, ...(notes ? { notes } : {}), ...(ordered ? { orderedAnswers: ordered } : {}) };
}
function promptAnswer(p: unknown): Obj | null {
  if (!plain(p) || !onlyKeys(p, ['request']) || !plain(p.request)) return null;
  const r = p.request;
  if (r.kind === 'card') {
    return onlyKeys(r, ['kind', 'promptId', 'instance', 'index', 'label']) && typeof r.promptId === 'string' && PROMPT_ID.test(r.promptId) && (r.instance === undefined || (typeof r.instance === 'string' && /^[0-9a-f]{24}$/.test(r.instance))) && (r.index === undefined || (Number.isSafeInteger(r.index) && (r.index as number) >= 0 && (r.index as number) < 32)) && shortText(r.label, 300)
      ? { request: { kind: 'card', promptId: r.promptId, ...(typeof r.instance === 'string' ? { instance: r.instance } : {}), ...(r.index === undefined ? {} : { index: r.index }), label: r.label } } : null;
  }
  if (r.kind === 'plan') {
    if (!onlyKeys(r, ['kind', 'requestId', 'signature', 'answer']) || typeof r.requestId !== 'string' || !REQUEST_ID.test(r.requestId) || !shortText(r.signature, 1000) || !plain(r.answer)) return null;
    const answer = planAnswerOf(r.answer);
    return answer ? { request: { kind: 'plan', requestId: r.requestId, signature: r.signature, answer } } : null;
  }
  if (r.kind === 'question') {
    if (!onlyKeys(r, ['kind', 'requestId', 'reply']) || typeof r.requestId !== 'string' || !REQUEST_ID.test(r.requestId) || !plain(r.reply)) return null;
    const reply = questionReplyOf(r.reply);
    return reply ? { request: { kind: 'question', requestId: r.requestId, reply } } : null;
  }
  return null;
}
/** A model pick: a provider and a model. An Antigravity chat's screen also changes its thinking level or its mode through this call, with an
 *  EMPTY model and exactly one of the two, as one short word (the running device checks it against what agy offers). */
const AGY_CHOICE = /^[A-Za-z0-9_-]{1,40}$/;
function bindingOf(b: Obj): Obj | null {
  if (!shortText(b.providerId, 128)) return null;
  // WHY one unknown-field check over every field a pick may have: asking it per shape would call a merely wrong pick a newer build's
  if (!onlyKeys(b, ['providerId', 'modelId', 'effort', 'mode'])) return null;
  const has = Object.keys(b);
  if (has.length === 2 && has.includes('modelId')) return shortText(b.modelId, 256) ? { providerId: b.providerId, modelId: b.modelId } : null;
  if (b.providerId !== 'antigravity' || b.modelId !== '' || has.length !== 3) return null;
  for (const key of ['effort', 'mode'] as const) {
    const v = b[key];
    if (typeof v === 'string' && AGY_CHOICE.test(v)) return { providerId: 'antigravity', modelId: '', [key]: v };
  }
  return null;
}
const verdictOf = (v: unknown): PeerVerdict => (v ? { ok: true, payload: v } : { ok: false, refusal: 'bad-request' });
const emptyCall = (p: unknown): PeerVerdict => (plain(p) && Object.keys(p).length === 0 ? { ok: true, payload: {} } : { ok: false, refusal: 'bad-request' });
const idCall = (key: string) => (p: unknown): PeerVerdict => (plain(p) && onlyKeys(p, [key]) && typeof p[key] === 'string' && ITEM_ID.test(p[key] as string) ? { ok: true, payload: { [key]: p[key] } } : { ok: false, refusal: 'bad-request' });

/** The answers a website question's card offers without a browser ("I'm done" and "Download" are pressed at the device that has it). */
const BROWSER_ANSWERS_FOR_PEERS: readonly unknown[] = ['allow_chat', 'allow_always', 'once', 'no', 'cant'];

/** One entry per channel a peer may call. The check REBUILDS the payload from a closed schema, so an extra field a modified watcher adds never
 *  reaches the host's own handler (S-3 spirit). Adding a channel to the app's table never makes it peer-callable; only a line here does. */
const PEER_CHANNELS: Readonly<Record<string, (payload: unknown) => PeerVerdict>> = {
  'session:claude-control': (p) => {
    // typing and stopping (any member that is watching may, no switch); `command` (model, clear, compact) changes host state and is refused for peers
    if (!isClaudeControlRequest(p)) { if (plain(p)) onlyKeys(p, ['kind', 'text', 'sendId', 'command', 'args', 'notice']); return { ok: false, refusal: 'bad-request' }; }   // (the call only notes a part this build does not know)
    if (p.kind === 'stop') return { ok: true, payload: { kind: 'stop' } };
    if (p.kind === 'send-text') {
      if (BAD_CONTROL.test(p.text)) return { ok: false, refusal: 'control-characters' };
      return { ok: true, payload: { kind: 'send-text', text: p.text, sendId: p.sendId } };
    }
    // Destin, watching deck W-13, 2026-12-07: full parity. /model, /clear and /compact from another device, as the closed command the app's own screens send (never as typed text).
    // The model name is checked here against the closed list and again on the running device against ITS own (host-port.ts).
    if (p.kind === 'command') {
      if (p.notice !== undefined && p.notice !== 'model-switch') return { ok: false, refusal: 'bad-request' };
      if (p.command === 'model') return isClaudeModelAlias(p.args) ? { ok: true, payload: { kind: 'command', command: 'model', args: p.args, ...(p.notice ? { notice: p.notice } : {}) } } : { ok: false, refusal: 'model-not-available' };
      if (p.command === 'clear' && p.args === undefined) return { ok: true, payload: { kind: 'command', command: 'clear' } };
      if (p.command === 'compact' && (p.args === undefined || (text(p.args) && p.args.length <= 8192))) return { ok: true, payload: { kind: 'command', command: 'compact', ...(p.args ? { args: p.args } : {}) } };
    }
    return { ok: false, refusal: 'not-for-peers' };
  },
  // ---- Destin, watching deck W-13, 2026-12-07: full parity (see the block above)
  'session:queue-action': (p) => (plain(p) && onlyKeys(p, ['action']) ? verdictOf((() => { const a = queueAction(p.action); return a ? { action: a } : null; })()) : { ok: false, refusal: 'bad-request' }),
  // Answer a question card / plan menu / AskUserQuestion: the pick only; the running device types the keys itself (main/mesh-prompt-answer.ts)
  'prompt:answer': (p) => verdictOf(promptAnswer(p)),
  // ---- model, mode, commands, specialists (Destin, watching deck W-13, 2026-12-07: full parity). Each rebuilt from a closed list; the running device re-checks the choice against ITS OWN lists.
  'models:available': emptyCall,
  // the person closed the chat's tab on a watching device and that tab does not know which open it shows: the running device closes its CURRENT open of the chat (host-port.ts), the same teardown a close mark ends in
  'mesh:close-chat': emptyCall,
  // read-only: the chat's tags, pin, complete and note as the RUNNING device holds them (a watcher has no record of its own to read)
  'session:get-meta': emptyCall,
  // read-only: the files the chat made, as the running device lists them (main/ipc/artifacts.ts takes the folder from ITS session, never from the asker)
  'artifacts:list-session': emptyCall,
  'native:switch-model': (p) => {
    if (!plain(p) || !onlyKeys(p, ['binding', 'summarize']) || !plain(p.binding)) return { ok: false, refusal: 'bad-request' };
    if (p.summarize !== undefined && typeof p.summarize !== 'boolean') return { ok: false, refusal: 'bad-request' };
    const binding = bindingOf(p.binding);
    return binding ? { ok: true, payload: { binding, ...(p.summarize === undefined ? {} : { summarize: p.summarize }) } } : { ok: false, refusal: 'bad-request' };
  },
  'native:set-permission-mode': (p) => (plain(p) && onlyKeys(p, ['mode']) && (p.mode === 'ask' || p.mode === 'auto-edit' || p.mode === 'full-auto') ? { ok: true, payload: { mode: p.mode } } : { ok: false, refusal: 'bad-request' }),
  'native:get-permission-mode': emptyCall,
  'native:set-effort': (p) => (plain(p) && onlyKeys(p, ['effort']) && isChatEffort(p.effort) ? { ok: true, payload: { effort: p.effort } } : { ok: false, refusal: 'bad-request' }),
  // one press of Claude Code's mode cycle (Shift+Tab), done by the running device the way its own screen does: never raw keys from the peer
  'mode:cycle': emptyCall,
  // /fast and /effort of a Claude Code chat: a closed pair (which setting, one of its fixed values). The running device types the command itself, the way its own screen does.
  'mode:set': (p) => (plain(p) && onlyKeys(p, ['setting', 'value']) && ((p.setting === 'fast' && (p.value === 'on' || p.value === 'off')) || (p.setting === 'effort' && typeof p.value === 'string' && ['low', 'medium', 'high', 'max', 'auto'].includes(p.value))) ? { ok: true, payload: { setting: p.setting, value: p.value } } : { ok: false, refusal: 'bad-request' }),
  // One key in the terminal of a watched chat, by name, from a closed list. The running device alone decides what may be pressed right now (main/ipc/peer-actions.ts).
  'session:terminal-key': (p) => (plain(p) && onlyKeys(p, ['key']) && terminalKeyBytes(p.key) !== null ? { ok: true, payload: { key: p.key } } : { ok: false, refusal: 'bad-request' }),
  'native:clear': emptyCall,
  'native:compact': (p) => (plain(p) && onlyKeys(p, ['focus']) && (p.focus === undefined || (text(p.focus) && p.focus.length <= 8192)) ? { ok: true, payload: p.focus === undefined ? {} : { focus: p.focus } } : { ok: false, refusal: 'bad-request' }),
  'native:invoke-skill': (p) => (plain(p) && onlyKeys(p, ['skill', 'args']) && shortText(p.skill, 128) && (p.args === undefined || (text(p.args) && p.args.length <= 8192)) ? { ok: true, payload: { skill: p.skill, ...(p.args === undefined ? {} : { args: p.args }) } } : { ok: false, refusal: 'bad-request' }),
  // helper agents (specialists), keyed by the helper's own id; the running device checks the helper belongs to this chat
  'specialists:steer': (p) => (plain(p) && onlyKeys(p, ['childId', 'text']) && typeof p.childId === 'string' && ITEM_ID.test(p.childId) && text(p.text) && (p.text as string).length >= 1 ? { ok: true, payload: { childId: p.childId, text: p.text } } : { ok: false, refusal: 'bad-request' }),
  'specialists:interrupt': idCall('childId'),
  // ---- the chat's name, flags, tags and note (Destin, watching deck W-13, 2026-12-07: full parity). The running device writes them (and the control log), so every device shows them; this device writes no record of its own.
  'session:set-flag': (p) => (plain(p) && onlyKeys(p, ['flag', 'value']) && (p.flag === 'complete' || p.flag === 'priority') && typeof p.value === 'boolean' ? { ok: true, payload: { flag: p.flag, value: p.value } } : { ok: false, refusal: 'bad-request' }),
  'session:set-tag': (p) => (plain(p) && onlyKeys(p, ['tagId', 'value']) && typeof p.tagId === 'string' && /^tag_[A-Za-z0-9_-]{1,80}$/.test(p.tagId) && typeof p.value === 'boolean' ? { ok: true, payload: { tagId: p.tagId, value: p.value } } : { ok: false, refusal: 'bad-request' }),
  'session:set-note': (p) => (plain(p) && onlyKeys(p, ['note']) && text(p.note) && (p.note as string).length <= 8000 ? { ok: true, payload: { note: p.note } } : { ok: false, refusal: 'bad-request' }),
  'session-naming:rename': (p) => (plain(p) && onlyKeys(p, ['title']) && shortText(p.title, 200) && !/[\u200b-\u200f\u202a-\u202e]/.test(p.title as string) ? { ok: true, payload: { title: p.title } } : { ok: false, refusal: 'bad-request' }),
  // the plan menu as the RUNNING device's screen shows it (a watching device has no terminal to read it from); read-only, keyed by the ask's own id
  'prompt:menu': (p) => (plain(p) && onlyKeys(p, ['requestId']) && typeof p.requestId === 'string' && REQUEST_ID.test(p.requestId) ? { ok: true, payload: { requestId: p.requestId } } : { ok: false, refusal: 'bad-request' }),
  'native:send': (p) => {
    // a native chat's message; the sendId is REQUIRED from a peer so a repeat of the same message is recognised and delivered once (the host checks its record)
    if (!plain(p) || !onlyKeys(p, ['text', 'attachments', 'sendId']) || !text(p.text) || typeof p.sendId !== 'string' || !SEND_ID.test(p.sendId)) return { ok: false, refusal: 'bad-request' };
    const att = paths(p.attachments ?? []);
    return att ? { ok: true, payload: { text: p.text, attachments: att, sendId: p.sendId } } : { ok: false, refusal: 'bad-request' };
  },
  // Stop for a native chat (Claude Code chats stop through the queue's `stop`), retry / continue on an ended step, end a background command, and the native queue's own remove / send-now
  // "Continue when it resets" on a chat stopped by a plan limit: the running device holds the wait and does the sending
  'session:limit-resume': (p) => (plain(p) && onlyKeys(p, ['action']) && (p.action === 'arm' || p.action === 'cancel' || p.action === 'continue') ? { ok: true, payload: { action: p.action } } : { ok: false, refusal: 'bad-request' }),
  'native:interrupt': emptyCall,
  'native:retry': emptyCall,
  'native:continue-turn': emptyCall,
  'native:kill-shell': idCall('shellId'),
  'native:queue-remove': idCall('queueId'),
  'native:queue-send-now': idCall('queueId'),
  // "did the host get my message?" for a send whose answer was lost: read-only, ids only
  'session:send-outcomes': (p) => {
    if (!plain(p) || !onlyKeys(p, ['ids', 'epoch']) || !Array.isArray(p.ids) || p.ids.length > 50 || !p.ids.every((i) => typeof i === 'string' && SEND_ID.test(i)) || (p.epoch !== undefined && (typeof p.epoch !== 'string' || p.epoch.length > 128))) return { ok: false, refusal: 'bad-request' };
    return { ok: true, payload: { ids: p.ids, ...(p.epoch === undefined ? {} : { epoch: p.epoch }) } };
  },
  // the answer to a website question the assistant's browser (on the running device) is waiting on
  'browser:answer': (p) => (plain(p) && onlyKeys(p, ['promptId', 'answer']) && typeof p.promptId === 'string' && ITEM_ID.test(p.promptId) && BROWSER_ANSWERS_FOR_PEERS.includes(p.answer) ? { ok: true, payload: { promptId: p.promptId, answer: p.answer } } : { ok: false, refusal: 'bad-request' }),
  'permission:respond': (p) => {
    // the app's OWN permission answer shapes only (what ToolCard sends), including "Always allow" (owner decision, design 2.1: permission requests can be approved from any device, no extra tap).
    // Anything that is not one of those shapes is refused; the host's own handler still re-derives any rule from the selector, never from text a peer wrote.
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, refusal: 'bad-request' };
    const { requestId, decision, ...rest } = p as Record<string, unknown>;
    // WHY refused and said, not ignored: an extra part of an answer may LIMIT what is allowed; allowing without it would over-grant
    if (Object.keys(rest).length || newerAnswer(decision)) return { ok: false, refusal: 'update-needed' };
    // 128 random bits = 32 hex characters at least; native asks are 'native-' prefixed, so allow that prefix (S-9)
    if (typeof requestId !== 'string' || !/^(native-)?[A-Za-z0-9_-]{22,128}$/.test(requestId)) return { ok: false, refusal: 'bad-request' };
    const answer = permissionAnswer(decision);
    return answer ? { ok: true, payload: { requestId, decision: answer } } : { ok: false, refusal: 'bad-request' };
  },
};

/** The rules for an attachment a watching device uploads to the running device (watch-put). They live here, next to the call list, so the closed list stays in one file.
 *  25 MB is the same cap as a phone's `file:upload` (main/upload-store.ts MAX_UPLOAD_BYTES; a test pins that they match). One piece is 192 KiB. */
export const PUT_LIMITS = { maxBytes: 25 * 1024 * 1024, chunkBytes: 192 * 1024, maxPerPeer: 2, idleMs: 60_000,
  /** Most bytes held for uploads in progress across ALL paired devices at once; past it a new upload is refused as "busy" (a few full-size files, not unbounded memory). */
  maxHeldBytes: 75 * 1024 * 1024 } as const;

/** The channels a peer may CALL (the keys of the list above), and the one a host answers when a watcher opens a chat. The channel table marks exactly these `peerAllowed` (tests/mesh/peer-channels-parity.test.ts). */
// WHY the host-only names are left out: they are answered by the host port itself (host-port.ts), not by a channel of the app's table, so the table has no entry to mark
const HOST_ONLY_CHANNELS: readonly string[] = ['mesh:close-chat'];
export const PEER_CALL_CHANNELS: readonly string[] = Object.keys(PEER_CHANNELS).filter((c) => !HOST_ONLY_CHANNELS.includes(c));
export const PEER_OPEN_CHANNEL = 'session:open';

/** Channels that are raw terminal input or reshape the host: named so a refusal says "never" and a test pins them. */
export const NEVER_FOR_PEERS = ['session:input', 'session:resize', 'terminal-ready', 'session:create', 'settings:set', 'native:submit-admin-password'] as const;

export function checkPeerCall(channel: string, payload: unknown): PeerVerdict {
  const rule = Object.prototype.hasOwnProperty.call(PEER_CHANNELS, channel) ? PEER_CHANNELS[channel] : undefined;
  if (!rule) return { ok: false, refusal: 'not-for-peers' };
  sawUnknown = false;
  const verdict = rule(payload);
  return !verdict.ok && sawUnknown ? { ok: false, refusal: 'update-needed' } : verdict;
}

// ---------------------------------------------------------------- 2. what a watcher cannot do
// WHY these live in shared/watch-limits.ts now: the renderer asks the same question ("what can this chat do from here?") and must not import from main/. Re-exported so the
// mesh code and its tests keep one import path.
export { WATCHER_LIMITS, limitSentence, capabilitiesForChat, type ChatCapabilities } from '../../../shared/watch-limits';

/** A tiny store so screens can follow a chat's capabilities (design 5.5 requirement 3: a subscription, shaped for useSyncExternalStore). */
export class ChatCapabilityStore {
  readonly #by = new Map<string, ChatCapabilities>();
  readonly #subs = new Set<() => void>();
  constructor(private readonly windowCaps: () => Capabilities, private readonly own: () => { office: boolean; imagePaste: boolean; fileDrop: boolean }) {}
  /** What this chat can do right now. A chat never told about is local. */
  get(sessionId: string): ChatCapabilities { return this.#by.get(sessionId) ?? capabilitiesForChat(this.windowCaps(), this.own(), { hostedHere: true }); }
  /** The chat's host changed (or the host's liveness did). Subscribers are told only when something actually changed. */
  set(sessionId: string, state: { hostedHere: boolean; typeHere?: boolean }): void {
    const next = capabilitiesForChat(this.windowCaps(), this.own(), state);
    if (JSON.stringify(this.#by.get(sessionId)) === JSON.stringify(next)) return;
    this.#by.set(sessionId, next);
    for (const cb of [...this.#subs]) cb();
  }
  subscribe(cb: () => void): () => void { this.#subs.add(cb); return () => { this.#subs.delete(cb); }; }
}

// ---------------------------------------------------------------- 3. who a peer is
/** Peers get audience ids in their own range, far below the phones' small negative numbers and the windows' positive ones (design 5.5). */
export const PEER_AUDIENCE_BASE = -1_000_000_000;
export interface PeerContext { door: 'remote'; peer: true; deviceId: string; name: string; audienceId: number }
export class PeerRegistry {
  readonly #ids = new Map<string, number>();
  constructor(private readonly nameOf: (deviceHex: string) => string) {}
  context(deviceHex: string): PeerContext {
    let id = this.#ids.get(deviceHex);
    if (id === undefined) { id = PEER_AUDIENCE_BASE - this.#ids.size; this.#ids.set(deviceHex, id); }
    return { door: 'remote', peer: true, deviceId: deviceHex, name: this.nameOf(deviceHex), audienceId: id };
  }
}

// ---------------------------------------------------------------- a new chat on this device, asked by a paired device (mesh/new-chat.ts)
// Not a call on a watched chat (there is no chat yet), so it is not in PEER_CHANNELS; it is kept here so everything a paired device may ask is read in one place.
// The asker names choices only, never a path of its own, a command, a flag or an id: `project` must equal a folder THIS device offered, and the model, sign-in and
// folder are judged again by the same gate a moved chat passes. `session:create` stays in NEVER_FOR_PEERS.
const NEW_CHAT_KEYS = ['kind', 'project', 'model', 'provider', 'preset', 'effort', 'fast', 'mode'];
const NEW_CHAT_MODES: Record<MeshNewChatWish['kind'], readonly string[]> = {
  'claude-code': ['normal', 'auto-accept', 'plan', 'auto', 'bypass'], native: ['ask', 'auto-edit', 'full-auto'], antigravity: [],
};
export function newChatWish(v: unknown): MeshNewChatWish | null {
  if (!plain(v) || !onlyKeys(v, NEW_CHAT_KEYS)) return null;
  const { kind, project, model, provider, preset, effort, fast, mode } = v as Record<string, unknown>;
  if (!isMeshChatKind(kind)) return null;
  const optional = (x: unknown, re: RegExp): x is string | null => x === null || (typeof x === 'string' && re.test(x));
  if (!(project === null || (typeof project === 'string' && project.length >= 1 && project.length <= 4096 && !project.includes('\0')))) return null;
  // (no leading dash: the value goes on a program's command line)
  if (!optional(model, /^(?!-)[A-Za-z0-9._:/[\] ()-]{1,128}$/) || !optional(provider, /^[A-Za-z0-9._:/-]{1,80}$/) || !optional(preset, /^[A-Za-z0-9_-]{1,60}$/)) return null;
  if (!(effort === null || ['low', 'medium', 'high', 'max', 'auto'].includes(effort as string))) return null;
  if (!(fast === null || typeof fast === 'boolean') || !(mode === null || NEW_CHAT_MODES[kind].includes(mode as string))) return null;
  // What only one kind of chat takes: YouCoded's names its model's provider and may name a preset; Claude Code has effort and fast.
  const own = byKind(kind, { 'claude-code': { providerModel: false, effortAndFast: true }, native: { providerModel: true, effortAndFast: false }, antigravity: { providerModel: false, effortAndFast: false } });
  if (own.providerModel && (!model || !provider)) return null;
  return { kind, project, model, provider, preset: own.providerModel ? preset : null, effort: own.effortAndFast ? effort as MeshNewChatWish['effort'] : null, fast: own.effortAndFast ? fast : null, mode: mode as MeshNewChatWish['mode'] };
}
