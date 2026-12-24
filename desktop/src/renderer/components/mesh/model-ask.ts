// "Continue here" for a chat whose model this device lacks: the app's model chooser is opened and the same call is made again with the pick, instead of a refusal.
// One chooser for every screen that can ask (ContinueAsk.tsx draws it), so no screen words this refusal by itself.
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';
import type { ModelBinding } from '../../../shared/provider-types';

type Answer = (pick: ModelBinding | null) => void;
let show: ((answer: Answer | null) => void) | null = null;
export function setModelChooser(fn: typeof show): void { show = fn; }

type Request = Parameters<NonNullable<NonNullable<Window['claude']['mesh']>['continueHere']>>[0];

/** `continueHere`, asking for a model when that is what is missing. Closing the chooser answers `cancelled`: nothing happened and nothing is said. */
export async function continueHereAsking(req: Request): Promise<MeshContinueResult> {
  const call = window.claude.mesh!.continueHere;
  const r = await call(req);
  if (!r || r.ok || r.failure.reason !== 'model-missing' || req.chatId?.startsWith('claude-code:') || !show) return r;
  const open = show;
  const pick = await new Promise<ModelBinding | null>((resolve) => open((p) => { open(null); resolve(p); }));
  return pick ? call({ ...req, binding: pick }) : { ok: false, failure: { reason: 'cancelled' } };
}
