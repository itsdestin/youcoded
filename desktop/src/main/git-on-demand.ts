// Setup can be finished without Git. When someone then presses Install, get Git and carry on rather than asking a
// person who may not know how to install it.

export const GIT_MISSING_MESSAGE = 'Git is not installed on this computer. Install Git, then try again.';

/** Only for something the person just pressed: Git's installer can open a password or Apple window, which must
 *  never appear by itself. `installed` runs after the retried work, so the two never download at once. */
export async function withGitInstalled<T extends object>(run: () => Promise<T>, installed: () => void): Promise<T> {
  const first = await run();
  if (!(first as { error?: string }).error?.includes(GIT_MISSING_MESSAGE)) return first;
  const { installGit } = await import('./prerequisite-installer');
  if (!(await installGit()).success) return first;
  const second = await run();
  installed();
  return second;
}
