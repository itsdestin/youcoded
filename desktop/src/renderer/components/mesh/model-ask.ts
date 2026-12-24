// "Continue here" for a chat whose model this device lacks: the app's model chooser is opened and the same call is made again with the pick, instead of a refusal.
// One chooser for every screen that can ask (ContinueAsk.tsx draws it), so no screen words this refusal by itself.
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';
import type { ModelBinding } from '../../../shared/provider-types';

export type ModelPick = { binding: ModelBinding } | { model: string };
type Answer = (pick: ModelPick | null) => void;
let show: ((answer: Answer | null, claude?: boolean) => void) | null = null;
export function setModelChooser(fn: typeof show): void { show = fn; }

type Request = Parameters<NonNullable<NonNullable<Window['claude']['mesh']>['continueHere']>>[0];

// The model picked during one resume, so its later questions carry it and nobody is asked twice. Forgotten when the chat starts or the person backs out; the computer saves it only once the chat runs.
const held = new Map<string, ModelPick>();
export function holdPick(key: string, pick: ModelPick | null): void { if (pick) held.set(key, pick); else held.delete(key); }
/** The same resume goes on under another name (a watched version turns out to be a chat). */
export function carryPick(from: string, to: string): void { const p = held.get(from); if (p) held.set(to, p); }

/** A call that may be refused for the chat's model: the chooser opens and the call is made again with the pick. Closing it answers `cancelled`: nothing happened and nothing is said. */
/** `fallback` is a pick from a box that was about something else (the chat, not this version of it): used only if a model turns out to be needed. */
async function askingForModel(key: string, chatId: string | undefined, call: (pick?: ModelPick) => Promise<MeshContinueResult>, fallback?: ModelPick | null): Promise<MeshContinueResult> {
  const done = (r: MeshContinueResult): MeshContinueResult => { if (r?.ok || (r && r.failure.reason === 'cancelled')) held.delete(key); return r; };
  let r = await call(held.get(key));
  if (fallback && r && !r.ok && r.failure.reason === 'model-missing') r = await call(fallback);
  if (!r || r.ok || r.failure.reason !== 'model-missing' || !show) return done(r);
  const claude = r.failure.detail === 'claude-code';
  // (a Claude Code chat refused for its model in any other way has nothing to choose from here)
  if (!claude && chatId?.startsWith('claude-code:')) return r;
  const open = show;
  const pick = await new Promise<ModelPick | null>((resolve) => open((p) => { open(null); resolve(p); }, claude));
  if (!pick) return done({ ok: false, failure: { reason: 'cancelled' } });
  held.set(key, pick);
  return done(await call(pick));
}

export function continueHereAsking(req: Request): Promise<MeshContinueResult> {
  const key = req.chatId ?? req.version ?? '';
  if (req.binding) held.set(key, { binding: req.binding }); else if (req.model) held.set(key, { model: req.model });
  return askingForModel(key, req.chatId, (pick) => window.claude.mesh!.continueHere({ ...req, ...pick }));
}

/** "Resume conversation" on another version of a chat. */
export function resumeVersionAsking(chatId: string, version: string, rowPick?: ModelPick | null): Promise<MeshContinueResult> {
  return askingForModel(`${chatId} ${version}`, chatId, (pick) => (pick ? window.claude.mesh!.resumeSecondVersion!(chatId, version, pick) : window.claude.mesh!.resumeSecondVersion!(chatId, version)), rowPick);
}
