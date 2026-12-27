// The start checks throw codes, not words for a person. One says nothing the plain sentence does not; the other has its own words.
export const sayableReason = (err: unknown): unknown => {
  const said = (err as { message?: string } | null)?.message;
  if (said?.includes('mesh-start-check-failed')) return null;
  return said?.includes('project-missing') ? new Error('its project folder is not on this computer') : err;
};
