// TWO slug encodings, ON PURPOSE; do not unify (guard: tests/slug-encoding.test.ts, anchored to real CC folders).
// ccProjectSlug mirrors Claude Code's folder naming bug-for-bug: use it for any directory CC created.
// nativeStoreSlug is FROZEN for app-private data: changing it orphans transcripts and Always-allow rules.

export const CC_SLUG_MAX = 200;

// CC's rolling hash. Adding an int32-min guard would make slugs differ from CC's.
export function ccHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

// The drive-uppercase step is ours (our canonicalizer emits `c:/…`), not CC's: without it, project filtering is
// empty on Windows. The hash uses the normalized path.
export function ccProjectSlug(cwd: string): string {
  const p = cwd.replace(/^([a-z]):/, (_m, d: string) => `${d.toUpperCase()}:`);
  const slug = p.replace(/[^a-zA-Z0-9]/g, '-');
  return slug.length <= CC_SLUG_MAX ? slug : `${slug.slice(0, CC_SLUG_MAX)}-${ccHash(p)}`;
}

// ---------------------------------------------------------------------------
// Automation runs on Claude Code save their session under ~/.claude/projects too (so a run cut off by closing
// the app can carry on after a restart). WHY ONE helper: an automation's session must NEVER appear as a chat,
// and about eight places list that folder (chat list reconciler, Resume browser, transcript lookups, memory
// backup...). Every one of them skips these folders through THIS function; tests/automation-projects-guard.test.ts
// scans the source so a new reader cannot forget.
//
// How they are recognised: a run's working folder is always ~/.youcoded/automations/work/<id>, and CC's slug
// turns "/.youcoded/automations/work/" into "--youcoded-automations-work-" whatever the person's home folder
// is called (and on Windows too, where "\\" and ":" also become "-"). Home-independent on purpose, so a test
// pointed at a temp folder and the real thing are judged the same way.
// ---------------------------------------------------------------------------
const AUTOMATION_SLUG_MARKER = '--youcoded-automations-work-';
/** True for a ~/.claude/projects/<slug> folder that belongs to an automation run, never a chat. */
export function isAutomationSlug(slug: string): boolean {
  return slug.includes(AUTOMATION_SLUG_MARKER);
}

// FROZEN. Not CC's rule; never "fix" it to match.
export function nativeStoreSlug(cwd: string): string {
  return cwd
    .replace(/\\/g, '/')
    .replace(/:/g, '-')
    .replace(/\//g, '-')
    .replace(/ /g, '-');
}
