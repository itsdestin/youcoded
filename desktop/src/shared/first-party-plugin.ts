// WHY one helper: three places must agree on what counts as a first-party
// YouCoded plugin — the scanner's bare-skill-id rule (keeps saved favourites
// like "journaling-assistant" resolving), its Pass 3 mirror-skip, and the
// "YC" fallback badge on SkillCard. Two hand-copied startsWith('youcoded')
// checks would drift and the badge and the id would then disagree.
// Behaviour is intentionally the old prefix test, unchanged: any plugin whose
// name starts with 'youcoded' (youcoded-encyclopedia, youcoded-food, ...).
export function isFirstPartyPluginName(name: string | undefined): boolean {
  return !!name && name.startsWith('youcoded');
}
