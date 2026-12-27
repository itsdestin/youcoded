// "Continue here" for a chat whose model this device lacks: the app's model chooser is opened and the same call is made again with the pick, instead of a refusal.
// One chooser for every screen that can ask (ContinueAsk.tsx draws it), so no screen words this refusal by itself.
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';
import type { ModelBinding } from '../../../shared/provider-types';

export type ModelPick = { binding: ModelBinding } | { model: string };
type Answer = (pick: ModelPick | null) => void;
let show: ((answer: Answer | null, claude?: boolean) => void) | null = null;
export function setModelChooser(fn: typeof show): void { show = fn; }

type Request = Parameters<NonNullable<NonNullable<Window['claude']['mesh']>['continueHere']>>[0];

// A picked model belongs to one press: it goes with that press's tries and with the question that press leads to, and dies with it. Nothing else remembers it here.
// `press: null` = picked, or handed on by a question, and not sent under a press id yet.
const held = new Map<string, { pick: ModelPick; press: string | null }>();
export function keepModelPick(key: string, pick: ModelPick | null): void { if (pick) held.set(key, { pick, press: null }); else held.delete(key); }
/** The same resume goes on under another name (a watched version turns out to be a chat). */
export function carryPick(from: string, to: string): void { const p = held.get(from); if (p) held.set(to, { ...p, press: null }); }

/** A call that may be refused for the chat's model: the chooser opens and the call is made again with the pick. Closing it answers `cancelled`: nothing happened and nothing is said.
 *  `fallback` is a pick from a box that was about something else (the chat, not this version of it): used only if a model turns out to be needed. */
async function askingForModel(key: string, press: string | undefined, chatId: string | undefined, call: (pick?: ModelPick) => Promise<MeshContinueResult>, fallback?: ModelPick | null): Promise<MeshContinueResult> {
  const mine = held.get(key);
  if (mine && mine.press !== null && mine.press !== press) held.delete(key);
  let pick = held.get(key)?.pick;
  // kept only while this resume goes on: the same press asking again, or the next question it leads to
  const done = (r: MeshContinueResult): MeshContinueResult => {
    const why = r && !r.ok ? r.failure.reason : null;
    if (pick && (why === 'project-missing' || why === 'chat-arriving' || why === 'chat-checking' || why === 'reply-running' || why === 'message-waiting')) held.set(key, { pick, press: why === 'chat-arriving' || why === 'chat-checking' ? press ?? null : null });
    else held.delete(key);
    return r;
  };
  let r = await call(pick);
  if (fallback && r && !r.ok && r.failure.reason === 'model-missing') { pick = fallback; r = await call(fallback); }
  if (!r || r.ok || r.failure.reason !== 'model-missing' || !show) return done(r);
  const claude = r.failure.detail === 'claude-code';
  // (a Claude Code chat refused for its model in any other way has nothing to choose from here)
  if (!claude && chatId?.startsWith('claude-code:')) return done(r);
  const open = show;
  const chosen = await new Promise<ModelPick | null>((resolve) => open((p) => { open(null); resolve(p); }, claude));
  if (!chosen) return done({ ok: false, failure: { reason: 'cancelled' } });
  pick = chosen;
  return done(await call(chosen));
}

export function continueHereAsking(req: Request): Promise<MeshContinueResult> {
  const key = req.chatId ?? req.version ?? '';
  const own = req.binding ? { binding: req.binding } : req.model ? { model: req.model } : null;
  if (own) held.set(key, { pick: own, press: req.press ?? null });
  return askingForModel(key, req.press, req.chatId, (pick) => window.claude.mesh!.continueHere({ ...req, ...pick }));
}

/** "Resume conversation" on another version of a chat. */
export function resumeVersionAsking(chatId: string, version: string, rowPick?: ModelPick | null): Promise<MeshContinueResult> {
  return askingForModel(`${chatId} ${version}`, undefined, chatId, (pick) => (pick ? window.claude.mesh!.resumeSecondVersion!(chatId, version, pick) : window.claude.mesh!.resumeSecondVersion!(chatId, version)), rowPick);
}
