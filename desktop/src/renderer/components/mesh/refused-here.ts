// Asked before "Continue here" takes a chat over from a computer that is off.
import type { MeshDeviceRow } from '../../../shared/mesh-devices-types';

/** Why this computer would not run the chat, when that is known before trying. */
export async function refusedHere(chatId: string): Promise<string | null> {
  try {
    const mesh = window.claude.mesh;
    const here = (await mesh?.state?.())?.devices?.find((d: MeshDeviceRow) => d.isThis);
    const facts = here ? await mesh?.moveFacts?.({ chatId, to: here.id }) : null;
    const why = facts?.ok ? facts.facts?.targetRefuses : null;
    return why === 'signed-out' || why === 'claude-missing' || why?.startsWith('agy-') ? why : null;
  } catch { return null; /* benign: a failed check claims nothing; the takeover's own checks still run */ }
}
