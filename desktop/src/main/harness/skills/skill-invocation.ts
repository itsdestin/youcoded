/**
* How a user-invoked skill is presented TO THE MODEL. Given bare instructions it
* just acknowledges them, so the wording names the invocation and asks for work.
* The wording is the entire mechanism.
*/
export function frameSkillInvocation(skillId: string, instructions: string, args?: string): string {
  // Echo what the user typed (the bare name, not the namespaced id).
  const bare = skillId.includes(':') ? skillId.split(':').slice(-1)[0] : skillId;
  const parts = [
    `<skill-instructions name="${skillId}">\n${instructions}\n</skill-instructions>`,
    `The user ran /${bare}. Begin following these instructions now — do not summarize them back.`,
  ];
  // The user's own words go LAST so they are freshest.
  if (args) parts.push(args);
  return parts.join('\n\n');
}
