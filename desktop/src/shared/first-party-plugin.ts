// One definition of "first-party YouCoded plugin" (name starts with 'youcoded') for the scanner's bare-skill-id rule
// (keeps saved favourites resolving), its mirror-skip, and SkillCard's "YC" badge.
export function isFirstPartyPluginName(name: string | undefined): boolean {
  return !!name && name.startsWith('youcoded');
}
