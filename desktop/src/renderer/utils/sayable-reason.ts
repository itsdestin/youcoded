// The start checks throw codes, not words for a person. One says nothing the plain sentence does not; the others have their own words.
import { stuckWords } from '../components/mesh/mesh-words';

export const sayableReason = (err: unknown): unknown => {
  const said = (err as { message?: string } | null)?.message;
  if (said?.includes('mesh-start-check-failed')) return null;
  if (said?.includes('mesh-chat-arriving')) return new Error(stuckWords.downloading);
  return said?.includes('project-missing') ? new Error('its project folder is not on this computer') : err;
};
